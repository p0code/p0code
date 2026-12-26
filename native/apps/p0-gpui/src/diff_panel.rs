//! Changes of the open thread: a turn's checkpoint diff, all turns, the uncommitted working
//! tree, the whole branch or one commit, as `apps/web/src/components/DiffPanel.tsx` reads them.
//! Rendering, syntax colors and virtualization, stacked and split, come from gpui-component's
//! `Diff`.

mod fetch;
pub(crate) mod toolbar;
mod tree;

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use gpui_kit::component::diff::{Diff, DiffEvent, DiffFile, DiffMode, DiffState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, AppContext as _, Context, Entity, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, div, px,
};
use p0_client::EnvKey;
use p0_protocol::Checkpoint;

use crate::app::P0App;
use crate::settings::LocalPrefs;
use crate::theme::AppPalette;
use fetch::LoadError;
use tree::TreeRow;

/// What the user asked to see.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum DiffSource {
    /// The newest turn as turns finish, or the working tree when there is none.
    Latest,
    /// The checkpoint diff of one turn, by its thread-wide turn count.
    Turn(u64),
    /// Every turn up to the latest checkpoint.
    AllTurns,
    /// Uncommitted changes in the thread's folder.
    WorkingTree,
    /// The thread's branch against its base.
    #[default]
    Branch,
    /// One commit, by its id.
    Commit(String),
}

/// What a [`DiffSource`] stands for right now.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Request {
    Turn(u64),
    AllTurns,
    WorkingTree,
    Branch { base: Option<String> },
    Commit { sha: String },
}

impl Request {
    fn reads_checkpoints(&self) -> bool {
        matches!(self, Self::Turn(_) | Self::AllTurns)
    }
}

fn resolve(source: &DiffSource, base: Option<&str>, turns: &[TurnSummary]) -> Option<Request> {
    let latest = turns.first().map(|t| t.turn);
    Some(match source {
        DiffSource::Latest => latest.map_or(Request::WorkingTree, Request::Turn),
        // A rewind can take the picked turn away. No turns at all means they are still loading.
        DiffSource::Turn(turn) => Request::Turn(match latest {
            Some(latest) if !turns.iter().any(|t| t.turn == *turn) => latest,
            _ => *turn,
        }),
        DiffSource::AllTurns => {
            latest?;
            Request::AllTurns
        }
        DiffSource::WorkingTree => Request::WorkingTree,
        DiffSource::Branch => Request::Branch {
            base: base.map(ToOwned::to_owned),
        },
        DiffSource::Commit(sha) => Request::Commit { sha: sha.clone() },
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnSummary {
    pub turn: u64,
    pub additions: u64,
    pub deletions: u64,
}

/// Turns with a checkpoint, newest first.
pub fn turn_summaries(checkpoints: &[Checkpoint]) -> Vec<TurnSummary> {
    let mut out: Vec<TurnSummary> = checkpoints
        .iter()
        // A rewind leaves the checkpoints it undid behind as stale.
        .filter(|c| c.run_id.is_some() && c.status != "stale")
        .filter_map(|c| {
            let (_, additions, deletions) = c.totals();
            Some(TurnSummary {
                turn: c.app_run_ordinal?,
                additions,
                deletions,
            })
        })
        .collect();
    out.sort_by_key(|t| std::cmp::Reverse(t.turn));
    out.dedup_by_key(|t| t.turn);
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Status {
    Idle,
    Loading,
    Ready,
    Failed(String),
    /// The thread's folder has no git history, so there are no diffs to show.
    NotRepository,
}

/// One diff the user can come back to. Its folds are remembered under it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Scope {
    env: EnvKey,
    thread_id: String,
    cwd: Option<String>,
    request: Request,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Key {
    scope: Scope,
    ignore_whitespace: bool,
    /// Reads the diff again when a turn finishes. A single turn or commit does not change.
    latest_turn: Option<u64>,
}

#[derive(Debug, Default)]
struct Folds {
    collapsed: HashSet<SharedString>,
    /// Every file there when a fold last changed; one outside it follows the setting.
    known: HashSet<SharedString>,
}

#[derive(Debug, Default)]
struct Pick {
    source: DiffSource,
    base: Option<String>,
}

pub struct DiffPanel {
    state: Entity<DiffState>,
    env: EnvKey,
    thread_id: Option<String>,
    cwd: Option<String>,
    turns: Vec<TurnSummary>,
    /// What each thread last showed.
    picks: HashMap<(EnvKey, String), Pick>,
    folds: HashMap<Scope, Folds>,
    shown: Option<Key>,
    /// The panel was shown again, and the folder may have changed since.
    stale: bool,
    /// The diff `state` holds, and the hash of its patch.
    content: Option<(Scope, u64)>,
    status: Status,
    loading: bool,
    /// Counts loads, so an answer that a later load overtook is dropped.
    load: u64,
    truncated: bool,
    totals: (u64, u64),
    base_ref: Option<String>,
    commit_subject: Option<String>,
    files: Vec<DiffFile>,
    /// The setting the unfolded files were last folded by.
    collapsed_by_default: bool,
    tree: Rc<Vec<TreeRow>>,
    closed_folders: HashSet<SharedString>,
    /// The file last jumped to.
    revealed: Option<SharedString>,
    /// The toolbar's choices, which last until the app closes; `None` follows the setting.
    ignore_whitespace: Option<bool>,
    word_wrap: Option<bool>,
}

impl DiffPanel {
    pub fn new(cx: &mut Context<P0App>) -> Self {
        let state = cx.new(|cx| DiffState::new(Vec::new(), cx));
        cx.subscribe(&state, |app, _, event: &DiffEvent, cx| {
            if matches!(
                event,
                DiffEvent::FileCollapsed(_) | DiffEvent::FileExpanded(_)
            ) {
                app.right_panel.diff.remember_folds(cx);
                cx.notify();
            }
        })
        .detach();
        Self {
            state,
            env: EnvKey::Local,
            thread_id: None,
            cwd: None,
            turns: Vec::new(),
            picks: HashMap::new(),
            folds: HashMap::new(),
            shown: None,
            stale: false,
            content: None,
            status: Status::Idle,
            loading: false,
            load: 0,
            truncated: false,
            totals: (0, 0),
            base_ref: None,
            commit_subject: None,
            files: Vec::new(),
            collapsed_by_default: false,
            tree: Rc::default(),
            closed_folders: HashSet::new(),
            revealed: None,
            ignore_whitespace: None,
            word_wrap: None,
        }
    }

    /// Follows the open thread. A new checkpoint moves "latest turn" along with it.
    pub fn sync(
        &mut self,
        env: &EnvKey,
        thread_id: Option<&str>,
        cwd: Option<&str>,
        checkpoints: &[Checkpoint],
    ) {
        self.env = env.clone();
        self.thread_id = thread_id.map(ToOwned::to_owned);
        self.cwd = cwd.map(ToOwned::to_owned);
        self.turns = turn_summaries(checkpoints);
    }

    /// Reads a folder's diff again the next time it shows; a turn's never changes.
    pub fn reopened(&mut self) {
        self.stale = self
            .request()
            .is_some_and(|request| !request.reads_checkpoints());
    }

    fn latest_turn(&self) -> Option<u64> {
        self.turns.first().map(|t| t.turn)
    }

    fn pick(&self) -> Option<&Pick> {
        self.picks.get(&(self.env.clone(), self.thread_id.clone()?))
    }

    fn pick_mut(&mut self) -> Option<&mut Pick> {
        let key = (self.env.clone(), self.thread_id.clone()?);
        Some(self.picks.entry(key).or_default())
    }

    fn base_pick(&self) -> Option<String> {
        self.pick()?.base.clone()
    }

    fn request(&self) -> Option<Request> {
        let (source, base) = match self.pick() {
            Some(pick) => (pick.source.clone(), pick.base.as_deref()),
            None => (DiffSource::default(), None),
        };
        resolve(&source, base, &self.turns)
    }

    fn ignores_whitespace(&self, prefs: &LocalPrefs) -> bool {
        self.ignore_whitespace
            .unwrap_or(prefs.diff_ignore_whitespace)
    }

    fn wraps(&self, prefs: &LocalPrefs) -> bool {
        self.word_wrap.unwrap_or(prefs.word_wrap)
    }

    fn wanted(&self, prefs: &LocalPrefs) -> Option<Key> {
        let request = self.request()?;
        let cwd = if request.reads_checkpoints() {
            None
        } else {
            Some(self.cwd.clone()?)
        };
        let latest_turn = match request {
            Request::Turn(_) | Request::Commit { .. } => None,
            _ => self.latest_turn(),
        };
        Some(Key {
            scope: Scope {
                env: self.env.clone(),
                thread_id: self.thread_id.clone()?,
                cwd,
                request,
            },
            ignore_whitespace: self.ignores_whitespace(prefs),
            latest_turn,
        })
    }

    fn all_folded(&self, cx: &App) -> bool {
        let state = self.state.read(cx);
        !self.files.is_empty()
            && self
                .files
                .iter()
                .all(|file| state.is_file_collapsed(file.path()))
    }

    fn remember_folds(&mut self, cx: &App) {
        let Some((scope, _)) = &self.content else {
            return;
        };
        let state = self.state.read(cx);
        let folds = self.folds.entry(scope.clone()).or_default();
        for path in self.files.iter().map(DiffFile::path) {
            folds.known.insert(path.clone());
            if state.is_file_collapsed(path) {
                folds.collapsed.insert(path.clone());
            } else {
                folds.collapsed.remove(path);
            }
        }
    }

    fn apply_folds(&mut self, cx: &mut Context<P0App>) {
        let kept = self
            .content
            .as_ref()
            .and_then(|(scope, _)| self.folds.get(scope));
        let folded = fetch::folded_paths(&self.files, kept, self.collapsed_by_default);
        let open: Vec<_> = self
            .files
            .iter()
            .map(|file| file.path().clone())
            .filter(|path| !folded.contains(path))
            .collect();
        self.state.update(cx, |state, cx| {
            state.set_files_collapsed(open, false, cx);
            state.set_files_collapsed(folded, true, cx);
        });
    }

    fn set_files(&mut self, files: Vec<DiffFile>, cx: &mut Context<P0App>) {
        self.state
            .update(cx, |state, cx| state.set_files(files.iter().cloned(), cx));
        self.files = files;
        self.apply_folds(cx);
        if let Some(first) = self.files.first().map(|file| file.path().clone()) {
            // Folding keeps a source line in view, which is not the first header.
            self.state
                .update(cx, |state, cx| state.scroll_to_file(&first, cx));
        }
        self.rebuild_tree();
    }

    fn rebuild_tree(&mut self) {
        let paths = self.files.iter().map(|file| file.path().as_ref());
        self.tree = Rc::new(tree::tree_rows(paths, &self.closed_folders));
    }

    fn clear(&mut self, cx: &mut Context<P0App>) {
        self.content = None;
        self.truncated = false;
        self.totals = (0, 0);
        self.base_ref = None;
        self.commit_subject = None;
        self.closed_folders.clear();
        self.revealed = None;
        if !self.files.is_empty() {
            self.set_files(Vec::new(), cx);
        }
    }

    /// Shows the diff the way the settings and the toolbar say.
    fn apply_prefs(&mut self, prefs: &LocalPrefs, cx: &mut Context<P0App>) {
        let mode = if prefs.diff_layout == "split" {
            DiffMode::Split
        } else {
            DiffMode::Unified
        };
        if self.state.read(cx).mode() != mode {
            self.state.update(cx, |state, cx| state.set_mode(mode, cx));
        }
        if self.collapsed_by_default != prefs.diff_files_collapsed {
            self.collapsed_by_default = prefs.diff_files_collapsed;
            self.apply_folds(cx);
        }
    }
}

impl P0App {
    /// Starts a fetch when what the panel should show differs from what it shows.
    pub(crate) fn load_diff(&mut self, refresh: bool, cx: &mut Context<Self>) {
        let panel = &mut self.right_panel.diff;
        panel.apply_prefs(&self.prefs, cx);
        let key = panel.wanted(&self.prefs);
        if !refresh && !panel.stale && panel.shown == key {
            return;
        }
        panel.stale = false;
        panel.shown = key.clone();
        panel.load += 1;
        let load = panel.load;
        let same =
            matches!((&key, &panel.content), (Some(key), Some((scope, _))) if key.scope == *scope);
        if !same {
            panel.clear(cx);
        }
        let Some(key) = key else {
            panel.status = Status::Idle;
            panel.loading = false;
            return;
        };
        // The same diff read again stays on screen until the answer is here.
        if !same {
            panel.status = Status::Loading;
        }
        panel.loading = true;
        let scope = key.scope.clone();
        let answer = fetch::load(
            self.bridge.clone(),
            key,
            panel.cwd.clone(),
            cx.background_executor().clone(),
        );
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            this.update(cx, |app, cx| {
                let panel = &mut app.right_panel.diff;
                if panel.load != load {
                    return;
                }
                panel.loading = false;
                match answer {
                    Ok(loaded) => {
                        panel.status = Status::Ready;
                        panel.truncated = loaded.truncated;
                        panel.totals = loaded.totals;
                        panel.base_ref = loaded.base_ref;
                        panel.commit_subject = loaded.commit_subject;
                        // Setting the files scrolls to the top, so an unchanged diff is left be.
                        let content = Some((scope, loaded.hash));
                        if panel.content != content {
                            panel.content = content;
                            panel.set_files(loaded.files, cx);
                        }
                    }
                    Err(err) => {
                        panel.clear(cx);
                        panel.status = match err {
                            LoadError::Failed(err) => Status::Failed(err),
                            LoadError::NotRepository => Status::NotRepository,
                        };
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn pick_diff_source(&mut self, source: DiffSource, cx: &mut Context<Self>) {
        if let Some(pick) = self.right_panel.diff.pick_mut() {
            pick.source = source;
        }
        self.load_diff(false, cx);
        cx.notify();
    }

    fn pick_diff_base(&mut self, base: Option<String>, cx: &mut Context<Self>) {
        if let Some(pick) = self.right_panel.diff.pick_mut() {
            pick.base = base;
        }
        self.pick_diff_source(DiffSource::Branch, cx);
    }

    fn fold_all_diff_files(&mut self, folded: bool, cx: &mut Context<Self>) {
        let panel = &mut self.right_panel.diff;
        panel
            .state
            .update(cx, |state, cx| state.set_all_files_collapsed(folded, cx));
        panel.remember_folds(cx);
        cx.notify();
    }

    /// Unfolds a file and scrolls to it.
    fn reveal_diff_file(&mut self, path: SharedString, cx: &mut Context<Self>) {
        let panel = &mut self.right_panel.diff;
        panel.state.update(cx, |state, cx| {
            state.set_file_collapsed(&path, false, cx);
            state.scroll_to_file(&path, cx);
        });
        panel.revealed = Some(path);
        panel.remember_folds(cx);
        cx.notify();
    }

    pub(crate) fn render_diff_panel(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        self.load_diff(false, cx);
        let toolbar = self.render_diff_toolbar(palette, cx);
        let panel = &self.right_panel.diff;
        let notice = |text: SharedString| {
            div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .p(px(16.0))
                .text_sm()
                .text_color(palette.muted_foreground)
                .child(text)
                .into_any_element()
        };
        let body = match &panel.status {
            Status::Idle => notice(self.text("Loading changes...")),
            // Only while a load is under way: the bars redraw the window as they breathe.
            Status::Loading => div()
                .id("diff-loading")
                .flex_1()
                .aria_label(self.text("Loading changes..."))
                .child(crate::motion::skeleton_rows(
                    "diff-loading",
                    palette.muted_foreground,
                ))
                .into_any_element(),
            Status::Failed(err) => notice(err.clone().into()),
            Status::NotRepository => {
                notice(self.text(
                    "Turn diffs are unavailable because this project is not a git repository.",
                ))
            }
            Status::Ready if panel.files.is_empty() && !panel.truncated => {
                notice(self.text("No net changes in this selection."))
            }
            Status::Ready => {
                let checkpoints = panel
                    .request()
                    .is_none_or(|request| request.reads_checkpoints());
                let cut = if checkpoints {
                    "This preview exceeds the size limit. Changes shown are incomplete."
                } else {
                    "This preview exceeds the size limit. Changes shown are incomplete. Totals include all changes."
                };
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .flex_col()
                    .when(panel.truncated, |d| {
                        d.child(
                            div()
                                .flex_none()
                                .px(px(10.0))
                                .py(px(4.0))
                                .text_xs()
                                .bg(palette.warning_surface)
                                .text_color(palette.warning)
                                .child(self.text(cut)),
                        )
                    })
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .flex()
                            .child(
                                div().flex_1().min_w_0().h_full().child(
                                    Diff::new(&panel.state)
                                        .soft_wrap(panel.wraps(&self.prefs))
                                        .size_full(),
                                ),
                            )
                            .when(self.prefs.diff_file_tree_open, |d| {
                                d.child(self.render_diff_tree(palette, cx))
                            }),
                    )
                    .into_any_element()
            }
        };

        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(toolbar)
            .child(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkpoint(turn: Option<u64>, run: Option<&str>, adds: u64) -> Checkpoint {
        Checkpoint {
            id: format!("cp-{turn:?}-{run:?}"),
            run_id: run.map(ToOwned::to_owned),
            app_run_ordinal: turn,
            status: "ready".into(),
            files: vec![p0_protocol::CheckpointFileSummary {
                path: "a".into(),
                kind: "modified".into(),
                additions: adds,
                deletions: 0,
            }],
            files_total: None,
            captured_at: String::new(),
        }
    }

    #[test]
    fn summaries_are_newest_first_and_skip_baselines_and_undone_turns() {
        let mut undone = checkpoint(Some(3), Some("r3"), 7);
        undone.status = "stale".into();
        let turns = turn_summaries(&[
            checkpoint(Some(1), Some("r1"), 2),
            checkpoint(None, None, 9),
            checkpoint(Some(2), Some("r2"), 5),
            undone,
        ]);
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].turn, 2);
        assert_eq!(turns[0].additions, 5);
    }

    #[test]
    fn a_source_follows_the_turns_there_are() {
        let turns = turn_summaries(&[
            checkpoint(Some(1), Some("r1"), 2),
            checkpoint(Some(2), Some("r2"), 5),
        ]);
        let of = |source: DiffSource, turns: &[TurnSummary]| resolve(&source, Some("dev"), turns);
        assert_eq!(of(DiffSource::Latest, &turns), Some(Request::Turn(2)));
        assert_eq!(of(DiffSource::Latest, &[]), Some(Request::WorkingTree));
        assert_eq!(of(DiffSource::Turn(1), &turns), Some(Request::Turn(1)));
        assert_eq!(of(DiffSource::Turn(7), &turns), Some(Request::Turn(2)));
        assert_eq!(of(DiffSource::Turn(7), &[]), Some(Request::Turn(7)));
        assert_eq!(of(DiffSource::AllTurns, &[]), None);
        assert_eq!(
            of(DiffSource::Branch, &turns),
            Some(Request::Branch {
                base: Some("dev".into())
            })
        );
    }
}
