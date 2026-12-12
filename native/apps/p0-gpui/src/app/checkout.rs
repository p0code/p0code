//! Where a new thread works, under its composer: the current checkout or a new worktree, and
//! the branch (`BranchToolbar` and `BranchToolbar.logic.ts` in the web app).

use gpui_kit::AppContext as _;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Escape, Input, InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Anchor, AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Subscription,
    Window, anchored, deferred, div, point, px, svg,
};
use p0_client::EnvKey;
use p0_protocol::{VcsListRefsResult, VcsRef, WorkspaceStrategy};
use p0_theme as tokens;

use super::pull_request::parse_reference;
use super::{P0App, flow};
use crate::theme::AppPalette;
use gpui_kit::Entity;

/// `GIT_LIST_BRANCHES_MAX_LIMIT`.
pub(crate) const REF_LIMIT: u32 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(super) enum EnvMode {
    Local,
    Worktree,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct CheckoutChoice {
    mode: Option<EnvMode>,
    base: Option<String>,
    root_ref: Option<String>,
    worktree: Option<(String, String)>,
    start_from_origin: Option<bool>,
}

/// The draft's checkout choice, for one project at a time.
#[derive(Default)]
pub(super) struct Checkout {
    key: Option<(EnvKey, String, String)>,
    /// `None` until the refs arrive.
    refs: Option<VcsListRefsResult>,
    /// A listing or a branch switch is on its way.
    pending: bool,
    mode: Option<EnvMode>,
    /// The base picked for a new worktree.
    base: Option<String>,
    root_ref: Option<String>,
    /// An existing worktree picked with its branch.
    worktree: Option<(String, String)>,
    start_from_origin: Option<bool>,
    /// Dropped refs from before this are stale.
    generation: u64,
    /// The branch picker's search box while the picker is open.
    picker: Option<(Entity<InputState>, Subscription)>,
}

/// The web's `shouldIncludeBranchPickerItem` for a ref: the query as typed, or with its
/// whitespace turned into dashes, as a new ref's name would be.
fn matches_query(name: &str, query: &str) -> bool {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return true;
    }
    let name = name.to_lowercase();
    name.contains(&query) || name.contains(&sanitize_new_ref_name(&query))
}

/// The web's `sanitizeNewRefName`: only whitespace Git rejects becomes a dash.
fn sanitize_new_ref_name(raw: &str) -> String {
    raw.trim()
        .split([' ', '\t', '\n', '\r', '\x0c', '\x0b'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

fn current_ref(refs: &[VcsRef]) -> Option<&VcsRef> {
    refs.iter().find(|r| r.current)
}

/// The web's `resolveDefaultWorktreeBaseBranch`.
fn default_base(refs: &[VcsRef]) -> Option<&str> {
    refs.iter()
        .find(|r| r.is_default)
        .or_else(|| current_ref(refs))
        .map(|r| r.name.as_str())
}

/// What picking `branch` in the current checkout does.
#[derive(Debug, PartialEq, Eq)]
enum Pick {
    /// The branch is checked out in a worktree of its own: the thread works there.
    Worktree(String),
    /// Already checked out in the project.
    Keep,
    Switch,
}

fn local_pick(branch: &VcsRef, root: &str) -> Pick {
    match &branch.worktree_path {
        Some(path) if !flow::same_folder(path, root) => Pick::Worktree(path.clone()),
        _ if branch.current => Pick::Keep,
        _ => Pick::Switch,
    }
}

/// The launch request for a choice, or `None` while a new worktree still lacks its base.
fn strategy(
    mode: EnvMode,
    listed: Option<&VcsListRefsResult>,
    base: Option<&str>,
    worktree: Option<&(String, String)>,
    start_from_origin: bool,
) -> Option<WorkspaceStrategy> {
    let root = WorkspaceStrategy::Root { branch: None };
    let Some(listed) = listed else {
        // Nothing listed yet: only a new worktree has to wait.
        return (mode == EnvMode::Local).then_some(root);
    };
    // A folder without git has no worktrees to make, whatever the default says.
    if !listed.is_repo {
        return Some(root);
    }
    let refs = listed.refs.as_slice();
    Some(match (mode, worktree) {
        (EnvMode::Worktree, _) => WorkspaceStrategy::Worktree {
            base_ref: base.or_else(|| default_base(refs))?.to_owned(),
            branch: None,
            start_from_origin: Some(start_from_origin),
        },
        (EnvMode::Local, Some((path, branch))) => WorkspaceStrategy::ExistingWorktree {
            worktree_path: path.clone(),
            branch: Some(branch.clone()),
        },
        (EnvMode::Local, None) => WorkspaceStrategy::Root {
            branch: current_ref(refs).map(|r| r.name.clone()),
        },
    })
}

impl Checkout {
    pub(super) fn choice(&self) -> CheckoutChoice {
        CheckoutChoice {
            mode: self.mode,
            base: self.base.clone(),
            root_ref: self.root_ref.clone(),
            worktree: self.worktree.clone(),
            start_from_origin: self.start_from_origin,
        }
    }
}

impl P0App {
    /// The folder the draft's project works in, when it has git to check a pull request out in.
    fn checkout_env(&self) -> &EnvKey {
        self.composer_env()
    }

    fn remote_checkout(&self) -> Option<&p0_protocol::ThreadShell> {
        if self.selected_env.is_local() {
            return None;
        }
        self.selected_shell()
            .thread_by_id(self.selected_thread_id.as_deref()?)
    }

    pub(super) fn checkout_root(&self) -> Option<String> {
        self.draft_env
            .is_local()
            .then(|| self.checkout_project().map(|(_, root)| root))
            .flatten()
    }

    /// Puts a checked-out pull request's branch on the draft: the project folder when it was
    /// checked out there, else the worktree it got.
    pub(super) fn use_pull_request_checkout(
        &mut self,
        branch: String,
        worktree_path: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.checkout.mode = Some(EnvMode::Local);
        self.checkout.root_ref = Some(branch.clone());
        match worktree_path {
            Some(path) => self.checkout.worktree = Some((path, branch)),
            None => {
                self.checkout.worktree = None;
                if let Some(root) = self.checkout_root() {
                    self.list_refs(root, cx);
                }
            }
        }
        self.save_draft_checkout();
        cx.notify();
    }

    /// The project a draft is in, unless it is the scratch project, which has no git.
    fn checkout_project(&self) -> Option<(String, String)> {
        if self.selected_thread_id.is_some() {
            let thread = self.remote_checkout()?;
            return Some((thread.id.clone(), self.thread_cwd(&thread.id)?));
        }
        let project = self.draft_project()?;
        let scratch = self
            .bridge
            .server_config_for(&self.draft_env)
            .and_then(|config| config.scratch_workspace_root.clone());
        (!scratch.is_some_and(|root| flow::same_folder(&root, &project.workspace_root)))
            .then(|| (project.id.clone(), project.workspace_root.clone()))
    }

    /// Lists the draft's refs afresh, keeping the count that marks late answers as stale.
    pub(super) fn refresh_checkout(&mut self, cx: &mut Context<Self>) {
        self.checkout.key = None;
        self.sync_checkout(cx);
    }

    /// Starts over when the draft moves to another project, and lists its refs.
    pub(super) fn sync_checkout(&mut self, cx: &mut Context<Self>) {
        let project = self.checkout_project();
        let key = project
            .as_ref()
            .map(|(id, root)| (self.checkout_env().clone(), id.clone(), root.clone()));
        if key == self.checkout.key {
            return;
        }
        let choice = self.draft_checkout();
        self.checkout = Checkout {
            key,
            mode: choice.mode,
            base: choice.base,
            root_ref: choice.root_ref,
            worktree: choice.worktree,
            start_from_origin: choice.start_from_origin,
            generation: self.checkout.generation + 1,
            ..Checkout::default()
        };
        if let Some((_, root)) = project {
            self.list_refs(root, cx);
        }
    }

    fn list_refs(&mut self, root: String, cx: &mut Context<Self>) {
        self.checkout.pending = true;
        let generation = self.checkout.generation;
        let fetch = self.bridge.list_refs(self.checkout_env(), root, REF_LIMIT);
        cx.spawn(async move |this, cx| {
            let result = fetch.await;
            this.update(cx, |app, cx| {
                if app.checkout.generation != generation {
                    return;
                }
                app.checkout.pending = false;
                match result {
                    Ok(refs) => app.checkout.refs = Some(refs),
                    // Without refs the strip stays away and a send uses the project folder.
                    Err(err) => tracing::warn!(error = %err, "vcs.listRefs failed"),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn env_mode(&self) -> EnvMode {
        if self.selected_thread_id.is_some() {
            return EnvMode::Local;
        }
        if let Some(mode) = self.checkout.mode {
            return mode;
        }
        let project = self
            .draft_project()
            .and_then(|p| p.default_thread_env_mode.clone());
        let default = project.or_else(|| {
            self.bridge
                .server_settings_for(&self.draft_env)?
                .get("defaultThreadEnvMode")?
                .as_str()
                .map(str::to_owned)
        });
        match default.as_deref() {
            Some("worktree") => EnvMode::Worktree,
            _ => EnvMode::Local,
        }
    }

    fn start_from_origin(&self) -> bool {
        self.checkout.start_from_origin.unwrap_or_else(|| {
            self.bridge
                .server_settings_for(&self.draft_env)
                .and_then(|s| s.get("newWorktreesStartFromOrigin")?.as_bool())
                .unwrap_or(true)
        })
    }

    fn repo_refs(&self) -> Option<&[VcsRef]> {
        self.checkout
            .refs
            .as_ref()
            .filter(|r| r.is_repo)
            .map(|r| r.refs.as_slice())
    }

    /// Where the draft's first message launches; `None` while that is still being worked out.
    pub(crate) fn launch_strategy(&self) -> Option<WorkspaceStrategy> {
        if self.checkout_project().is_none() {
            return Some(WorkspaceStrategy::Root { branch: None });
        }
        let mode = self.env_mode();
        // A switch in flight would launch on the branch being left.
        if self.checkout.pending && (mode == EnvMode::Worktree || self.checkout.refs.is_some()) {
            return None;
        }
        let strategy = strategy(
            mode,
            self.checkout.refs.as_ref(),
            self.checkout.base.as_deref(),
            self.checkout.worktree.as_ref(),
            self.start_from_origin(),
        )?;
        match strategy {
            WorkspaceStrategy::Root { branch } => Some(WorkspaceStrategy::Root {
                branch: self.checkout.root_ref.clone().or(branch),
            }),
            _ => Some(strategy),
        }
    }

    /// Says why a send did nothing, unless it only has to wait, and lists the refs again.
    pub(crate) fn report_blocked_launch(&mut self, cx: &mut Context<Self>) {
        if self.checkout.pending {
            return;
        }
        let message = "Select a base branch before sending in New worktree mode.";
        self.bridge.set_notice(self.i18n.tr(message).to_owned());
        if let Some((_, root)) = self.checkout_project() {
            self.list_refs(root, cx);
        }
    }

    fn pick_ref(&mut self, branch: VcsRef, cx: &mut Context<Self>) {
        let Some((_, root)) = self.checkout_project() else {
            return;
        };
        if self.remote_checkout().is_some() {
            self.change_remote_checkout(root, branch.name.clone(), Some(branch), cx);
            return;
        }
        if self.env_mode() == EnvMode::Worktree {
            self.checkout.base = Some(branch.name);
            self.save_draft_checkout();
            cx.notify();
            return;
        }
        match local_pick(&branch, &root) {
            Pick::Worktree(path) => self.checkout.worktree = Some((path, branch.name)),
            Pick::Keep => {
                self.checkout.worktree = None;
                self.checkout.root_ref = Some(branch.name);
            }
            Pick::Switch => {
                self.checkout.worktree = None;
                self.checkout.pending = true;
                let generation = self.checkout.generation;
                let branch = branch.name;
                let switch = self
                    .bridge
                    .switch_ref(&self.draft_env, root.clone(), branch.clone());
                cx.spawn(async move |this, cx| {
                    let result = switch.await;
                    this.update(cx, |app, cx| {
                        if app.checkout.generation != generation {
                            return;
                        }
                        if let Err(err) = result {
                            app.bridge.set_notice(format!(
                                "{} {err}",
                                app.i18n.tr("Failed to switch ref.")
                            ));
                        } else {
                            app.checkout.root_ref = Some(branch);
                            app.save_draft_checkout();
                        }
                        app.list_refs(root, cx);
                        cx.notify();
                    })
                    .ok();
                })
                .detach();
            }
        }
        cx.notify();
    }

    /// The branch control's text (`resolveBranchTriggerLabel`).
    fn branch_query(&self, cx: &Context<Self>) -> String {
        self.checkout
            .picker
            .as_ref()
            .map(|(input, _)| input.read(cx).value().to_string())
            .unwrap_or_default()
    }

    fn toggle_branch_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.checkout.picker.is_some() {
            self.close_branch_picker(window, cx);
            return;
        }
        let placeholder = self.i18n.tr("Search refs...").to_owned();
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let sub =
            cx.subscribe_in(
                &input,
                window,
                |this, _, event: &InputEvent, window, cx| match event {
                    InputEvent::Change => cx.notify(),
                    InputEvent::PressEnter { .. } => this.pick_first_ref(window, cx),
                    _ => {}
                },
            );
        window.focus(&gpui_kit::Focusable::focus_handle(&input, cx), cx);
        self.checkout.picker = Some((input, sub));
        cx.notify();
    }

    fn close_branch_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.checkout.picker.take().is_some() {
            self.focus_composer_input(window, cx);
            cx.notify();
        }
    }

    /// What the web's picker offers beside the matching refs: a new ref named by the query, unless
    /// that name exists or the choice is a worktree's base.
    fn new_ref_name(&self, refs: &[VcsRef], query: &str) -> Option<String> {
        let name = sanitize_new_ref_name(query);
        (self.env_mode() == EnvMode::Local
            && !name.is_empty()
            && !refs.iter().any(|r| r.name == name))
        .then_some(name)
    }

    fn pick_first_ref(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let query = self.branch_query(cx);
        // The pull request row leads the list, so Enter takes it.
        if self.checkout_env().is_local()
            && let Some(reference) = parse_reference(&query)
        {
            self.close_branch_picker(window, cx);
            self.open_pull_request_dialog(reference, window, cx);
            return;
        }
        let Some(refs) = self.repo_refs().map(<[VcsRef]>::to_vec) else {
            return;
        };
        let first = refs
            .iter()
            .find(|r| matches_query(&r.name, &query))
            .cloned();
        match (first, self.new_ref_name(&refs, &query)) {
            (Some(branch), _) => {
                self.pick_ref(branch, cx);
                self.close_branch_picker(window, cx);
            }
            (None, Some(name)) => self.create_ref(name, window, cx),
            (None, None) => {}
        }
    }

    fn create_ref(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some((_, root)) = self.checkout_project() else {
            return;
        };
        self.close_branch_picker(window, cx);
        if self.remote_checkout().is_some() {
            self.change_remote_checkout(root, name, None, cx);
            return;
        }
        self.checkout.worktree = None;
        self.checkout.pending = true;
        let generation = self.checkout.generation;
        let create = self
            .bridge
            .create_ref(&self.draft_env, root.clone(), name.clone());
        cx.spawn(async move |this, cx| {
            let result = create.await;
            this.update(cx, |app, cx| {
                if app.checkout.generation != generation {
                    return;
                }
                if let Err(err) = result {
                    app.bridge.set_notice(format!(
                        "{} {err}",
                        app.i18n.tr("Failed to create and switch ref.")
                    ));
                } else {
                    app.checkout.root_ref = Some(name);
                    app.save_draft_checkout();
                }
                app.list_refs(root, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn change_remote_checkout(
        &mut self,
        cwd: String,
        name: String,
        picked: Option<VcsRef>,
        cx: &mut Context<Self>,
    ) {
        let Some(thread) = self.remote_checkout() else {
            return;
        };
        if self.checkout.pending || self.thread.active_run_id().is_some() {
            return;
        }
        let thread_id = thread.id.clone();
        let previous_worktree = thread.worktree_path.clone();
        let previous_branch = thread.branch.clone();
        let project_root = self
            .selected_shell()
            .projects
            .iter()
            .find(|p| p.id == thread.project_id)
            .map(|p| p.workspace_root.clone());
        let worktree = match picked.as_ref().map(|branch| local_pick(branch, &cwd)) {
            Some(Pick::Worktree(path)) => Some(path).filter(|path| {
                !project_root
                    .as_ref()
                    .is_some_and(|root| flow::same_folder(root, path))
            }),
            _ => previous_worktree.clone(),
        };
        let env = self.selected_env.clone();
        let bridge = self.bridge.clone();
        self.checkout.pending = true;
        let generation = self.checkout.generation;
        cx.spawn(async move |this, cx| {
            let result = async {
                let branch = match picked.as_ref().map(|branch| local_pick(branch, &cwd)) {
                    Some(Pick::Switch) => bridge
                        .query_in::<_, serde_json::Value>(
                            &env,
                            p0_protocol::RPC_VCS_SWITCH_REF,
                            p0_protocol::VcsSwitchRefInput {
                                cwd: cwd.clone(),
                                ref_name: name.clone(),
                            },
                        )
                        .await?["refName"]
                        .as_str()
                        .unwrap_or(&name)
                        .to_owned(),
                    None => bridge
                        .query_in::<_, serde_json::Value>(
                            &env,
                            p0_protocol::RPC_VCS_CREATE_REF,
                            p0_protocol::VcsCreateRefInput {
                                cwd: cwd.clone(),
                                ref_name: name.clone(),
                                switch_ref: true,
                            },
                        )
                        .await?["refName"]
                        .as_str()
                        .unwrap_or(&name)
                        .to_owned(),
                    _ => name,
                };
                bridge
                    .query_in::<_, serde_json::Value>(
                        &env,
                        p0_protocol::RPC_ORCHESTRATION_DISPATCH_COMMAND,
                        serde_json::json!({
                            "type": "thread.metadata.update",
                            "commandId": uuid::Uuid::new_v4().to_string(),
                            "threadId": thread_id,
                            "branch": branch,
                            "worktreePath": worktree,
                            "expectedWorktreePath": previous_worktree,
                            "expectedBranch": previous_branch,
                        }),
                    )
                    .await
            }
            .await;
            let _ = this.update(cx, |app, cx| {
                if app.checkout.generation != generation {
                    return;
                }
                if let Err(err) = result {
                    app.bridge
                        .set_notice(format!("{} {err}", app.i18n.tr("Failed to switch ref.")));
                }
                if let Some((_, root)) = app.checkout_project() {
                    app.list_refs(root, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn render_branch_panel(
        &self,
        refs: &[VcsRef],
        mode: EnvMode,
        picked: Option<String>,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some((input, _)) = &self.checkout.picker else {
            return div().into_any_element();
        };
        let query = self.branch_query(cx);
        let shown: Vec<&VcsRef> = refs
            .iter()
            .filter(|r| matches_query(&r.name, &query))
            .collect();
        let create = self.new_ref_name(refs, &query);
        let row = |id: SharedString| {
            div()
                .id(id)
                .w_full()
                .min_h(px(32.0))
                .px(px(8.0))
                .flex()
                .items_center()
                .gap(px(8.0))
                .rounded(px(tokens::RADIUS_MD))
                .cursor_pointer()
                .text_size(px(tokens::TEXT_SM.size))
                .text_color(palette.foreground)
                .hover(|s| s.bg(palette.row_hover))
        };
        let check = |on: bool| {
            div().w(px(14.0)).flex_none().children(on.then(|| {
                svg()
                    .path(SharedString::from("icons/check.svg"))
                    .size(px(14.0))
                    .text_color(palette.foreground)
            }))
        };
        let mut list = div()
            .id("branch-list")
            .max_h(px(224.0))
            .overflow_y_scroll()
            .p(px(4.0))
            .flex()
            .flex_col();
        if mode == EnvMode::Worktree {
            let on = self.start_from_origin();
            list = list.child(
                row(SharedString::from("branch-from-origin"))
                    .child(check(on))
                    .child(SharedString::from(
                        self.i18n.tr("Start from remote").to_owned(),
                    ))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.checkout.start_from_origin = Some(!on);
                        this.save_draft_checkout();
                        cx.notify();
                    })),
            );
        }
        if self.checkout_env().is_local()
            && let Some(reference) = parse_reference(&query)
        {
            list = list.child(
                row(SharedString::from("branch-checkout-pull-request"))
                    .child(
                        svg()
                            .path(SharedString::from("icons/git-pull-request.svg"))
                            .flex_none()
                            .size(px(14.0))
                            .text_color(palette.muted_foreground),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .py(px(4.0))
                            .child(
                                div()
                                    .truncate()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(SharedString::from(self.pull_request_heading())),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(tokens::TEXT_XS.size))
                                    .text_color(palette.muted_foreground)
                                    .child(SharedString::from(reference.clone())),
                            ),
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.close_branch_picker(window, cx);
                        this.open_pull_request_dialog(reference.clone(), window, cx);
                    })),
            );
        }
        for (ix, branch) in shown.iter().enumerate() {
            let tag = if branch.current {
                Some("current")
            } else if branch.worktree_path.is_some() {
                Some("worktree")
            } else if branch.is_remote {
                Some("remote")
            } else {
                branch.is_default.then_some("default")
            };
            let on = picked.as_deref() == Some(branch.name.as_str());
            let target = (*branch).clone();
            list = list.child(
                row(SharedString::from(format!("branch-ref-{ix}")))
                    .child(check(on))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(SharedString::from(branch.name.clone())),
                    )
                    .children(tag.map(|tag| {
                        div()
                            .flex_none()
                            .text_size(px(tokens::TEXT_XS.size))
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(self.i18n.tr(tag).to_owned()))
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.pick_ref(target.clone(), cx);
                        this.close_branch_picker(window, cx);
                    })),
            );
        }
        if let Some(name) = create {
            let label = self.i18n.tr_format(
                "Create new ref \"{_gt_value_1}\"",
                &[("_gt_value_1", &name)],
            );
            list = list.child(
                row(SharedString::from("branch-create"))
                    .child(SharedString::from(label))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.create_ref(name.clone(), window, cx)
                    })),
            );
        } else if shown.is_empty() {
            list = list.child(
                div()
                    .py(px(12.0))
                    .flex()
                    .justify_center()
                    .text_size(px(tokens::TEXT_SM.size))
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(
                        self.i18n.tr("No refs found.").to_owned(),
                    )),
            );
        }
        let panel = div()
            .id("branch-picker")
            .occlude()
            .w(px(280.0))
            .flex()
            .flex_col()
            .rounded(px(tokens::RADIUS_LG))
            .bg(palette.popover)
            .border_1()
            .border_color(palette.border)
            .shadow(crate::model_picker::popup_shadow(palette.dark))
            .on_mouse_down_out(
                cx.listener(|this, _, window, cx| this.close_branch_picker(window, cx)),
            )
            .capture_action(cx.listener(|this, _: &Escape, window, cx| {
                cx.stop_propagation();
                this.close_branch_picker(window, cx);
            }))
            .child(
                div()
                    .p(px(4.0))
                    .border_b_1()
                    .border_color(palette.border.opacity(0.7))
                    .font_weight(FontWeight::NORMAL)
                    .child(Input::new(input)),
            )
            .child(list);
        div()
            .absolute()
            .top_0()
            .left_0()
            .child(deferred(
                anchored()
                    .anchor(Anchor::TopLeft)
                    .offset(point(px(0.0), px(32.0)))
                    .snap_to_window_with_margin(px(8.0))
                    .child(panel),
            ))
            .into_any_element()
    }

    fn branch_label(&self, mode: EnvMode, refs: &[VcsRef]) -> String {
        let current = current_ref(refs).map(|r| r.name.as_str());
        match mode {
            EnvMode::Local => self
                .checkout
                .worktree
                .as_ref()
                .map(|(_, branch)| branch.as_str())
                .or(self.checkout.root_ref.as_deref())
                .or(current)
                .map_or_else(|| self.i18n.tr("Select ref").to_owned(), str::to_owned),
            EnvMode::Worktree => {
                let Some(base) = self.checkout.base.as_deref().or_else(|| default_base(refs))
                else {
                    return self.i18n.tr("Select ref").to_owned();
                };
                let local = refs.iter().any(|r| r.name == base && !r.is_remote);
                let message = if self.start_from_origin() && local {
                    "From {branch} (remote)"
                } else {
                    "From {branch}"
                };
                self.i18n.tr_format(message, &[("branch", base)])
            }
        }
    }

    /// The workspace and branch pickers, for a draft in a git repository.
    pub(crate) fn render_checkout(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        self.checkout_project()?;
        let refs = self.repo_refs()?.to_vec();
        let mode = self.env_mode();
        let muted = palette.muted_foreground;
        let glyph = |name: &str| {
            svg()
                .path(SharedString::from(format!("icons/{name}.svg")))
                .flex_none()
                .size(px(14.0))
                .text_color(muted)
        };
        let trigger = |id: &'static str, icon: &str, label: String| {
            Button::new(id).ghost().h(px(28.0)).child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .min_w_0()
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(muted)
                    .child(glyph(icon))
                    .child(
                        div()
                            .max_w(px(220.0))
                            .truncate()
                            .child(SharedString::from(label)),
                    )
                    .child(glyph("chevron-down")),
            )
        };

        let draft = self.selected_thread_id.is_none();
        let in_worktree = self.checkout.worktree.is_some();
        let local_label = if mode == EnvMode::Local && in_worktree {
            "Current worktree"
        } else {
            "Current checkout"
        };
        let modes = [
            (EnvMode::Local, self.i18n.tr(local_label).to_owned()),
            (EnvMode::Worktree, self.i18n.tr("New worktree").to_owned()),
        ];
        let mode_label = modes[usize::from(mode == EnvMode::Worktree)].1.clone();
        let mode_icon = match mode {
            EnvMode::Local if in_worktree => "folder-git",
            EnvMode::Local => "folder",
            EnvMode::Worktree => "folder-git-2",
        };
        let view = cx.entity();
        let mode_menu = trigger("checkout-mode", mode_icon, mode_label).dropdown_menu_with_anchor(
            Anchor::BottomLeft,
            move |mut menu, _, _| {
                menu = menu.min_w(px(200.0));
                for (value, label) in &modes {
                    let (value, view) = (*value, view.clone());
                    menu = menu.item(
                        PopupMenuItem::new(SharedString::from(label.clone()))
                            .checked(value == mode)
                            .on_click(move |_, _, cx| {
                                view.update(cx, |app, cx| {
                                    app.checkout.mode = Some(value);
                                    app.save_draft_checkout();
                                    cx.notify();
                                });
                            }),
                    );
                }
                menu
            },
        );

        let label = self.branch_label(mode, &refs);
        let picked = match mode {
            EnvMode::Local => self
                .checkout
                .worktree
                .as_ref()
                .map(|(_, branch)| branch.clone())
                .or_else(|| self.checkout.root_ref.clone())
                .or_else(|| current_ref(&refs).map(|r| r.name.clone())),
            EnvMode::Worktree => self
                .checkout
                .base
                .clone()
                .or_else(|| default_base(&refs).map(str::to_owned)),
        };
        let picker_open = self.checkout.picker.is_some();
        let branch_button = trigger("checkout-branch", "git-branch", label)
            .disabled(!draft && (self.checkout.pending || self.thread.active_run_id().is_some()))
            .on_click(cx.listener(|this, _, window, cx| this.toggle_branch_picker(window, cx)));
        let branch_menu = div()
            .relative()
            .child(branch_button)
            .when(picker_open, |d| {
                d.child(self.render_branch_panel(&refs, mode, picked, palette, cx))
            });

        Some(
            div()
                .flex()
                .items_center()
                .gap(px(4.0))
                .min_w_0()
                .children(draft.then_some(mode_menu))
                .child(branch_menu)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn branch(name: &str, current: bool, default: bool, worktree: Option<&str>) -> VcsRef {
        VcsRef {
            name: name.to_owned(),
            is_remote: false,
            current,
            is_default: default,
            worktree_path: worktree.map(str::to_owned),
        }
    }

    #[test]
    fn the_choice_becomes_the_web_launch_strategy() {
        let refs = VcsListRefsResult {
            refs: vec![
                branch("main", false, true, None),
                branch("topic", true, false, Some("/repo")),
            ],
            is_repo: true,
        };
        let local = strategy(EnvMode::Local, Some(&refs), None, None, true);
        assert_eq!(
            local,
            Some(WorkspaceStrategy::Root {
                branch: Some("topic".to_owned())
            })
        );
        // A new worktree starts from the default branch until another is picked.
        assert_eq!(
            strategy(EnvMode::Worktree, Some(&refs), None, None, true),
            Some(WorkspaceStrategy::Worktree {
                base_ref: "main".to_owned(),
                branch: None,
                start_from_origin: Some(true),
            })
        );
        let existing = ("/wt".to_owned(), "side".to_owned());
        assert_eq!(
            strategy(EnvMode::Local, Some(&refs), None, Some(&existing), true),
            Some(WorkspaceStrategy::ExistingWorktree {
                worktree_path: "/wt".to_owned(),
                branch: Some("side".to_owned()),
            })
        );
        // Without refs the current checkout still launches; a new worktree waits.
        assert!(strategy(EnvMode::Local, None, None, None, true).is_some());
        assert_eq!(strategy(EnvMode::Worktree, None, None, None, true), None);
        let folder = VcsListRefsResult {
            refs: Vec::new(),
            is_repo: false,
        };
        assert_eq!(
            strategy(EnvMode::Worktree, Some(&folder), None, None, true),
            Some(WorkspaceStrategy::Root { branch: None })
        );
    }

    #[test]
    fn the_search_matches_names_as_typed_or_as_a_new_ref_would_be_spelled() {
        assert!(matches_query("feature/login", ""));
        assert!(matches_query("feature/login", "LOGIN"));
        assert!(matches_query("feature/new-login", "new login"));
        assert!(!matches_query("main", "feature"));
        assert_eq!(
            sanitize_new_ref_name("  my  topic\tbranch "),
            "my-topic-branch"
        );
        assert_eq!(sanitize_new_ref_name("a b"), "a-b");
    }

    #[test]
    fn a_branch_checked_out_elsewhere_is_not_switched_to() {
        assert_eq!(
            local_pick(&branch("side", false, false, Some("/wt")), "/repo"),
            Pick::Worktree("/wt".to_owned())
        );
        assert_eq!(
            local_pick(&branch("topic", true, false, Some("/repo/")), "/repo"),
            Pick::Keep
        );
        assert_eq!(
            local_pick(&branch("main", false, true, None), "/repo"),
            Pick::Switch
        );
    }
}
