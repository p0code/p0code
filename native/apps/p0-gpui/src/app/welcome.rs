//! The first-run Welcome page (`apps/web/src/components/onboarding/WelcomePage.tsx`): shown in
//! place of the no-projects page on a home that has never had a project or thread, it lists the
//! agents found on the machine and offers to bring over the projects and threads the Claude Code,
//! Codex and Pi histories hold.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, img, px, svg,
};
use p0_protocol::{
    ProjectMutation, RPC_AGENT_SESSIONS_IMPORT, RPC_AGENT_SESSIONS_SCAN, RPC_PROJECTS_MUTATE,
    ServerProvider, ServerProviderState,
};
use p0_theme as tokens;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::toasts::{Kind, Spec};
use super::{P0App, hero};
use crate::settings::{providers::build_provider_instance_patch, ui};
use crate::theme::AppPalette;

const RECENT_DAYS: i64 = 30;
const DEFAULT_MIN_THREADS: u32 = 3;
const SOURCES: [(&str, &str); 3] = [
    ("claudeAgent", "Claude Code"),
    ("codex", "Codex"),
    ("pi", "Pi"),
];

fn double_option<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

/// A project the history scan found (`AgentSessionProjectCandidate`).
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Candidate {
    path: String,
    title: String,
    #[serde(rename = "projectId", default)]
    project_id: Option<String>,
    #[serde(default)]
    sources: Vec<String>,
    #[serde(rename = "threadCount", default)]
    thread_count: u32,
    #[serde(rename = "lastActiveAt", default)]
    last_active_at: Option<String>,
    /// Absent from servers that predate git scans, which count as repositories; `null` is a
    /// folder that is not one.
    #[serde(default, deserialize_with = "double_option")]
    git: Option<Option<Value>>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct ScanResult {
    candidates: Vec<Candidate>,
    #[serde(default)]
    truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct ImportResult {
    #[serde(rename = "importedCount", default)]
    imported: u32,
    #[serde(rename = "skippedCount", default)]
    skipped: u32,
}

#[derive(Default)]
enum Scan {
    #[default]
    Idle,
    Pending,
    Done(ScanResult),
    Failed(String),
}

/// What the page keeps between frames.
#[derive(Default)]
pub(crate) struct Welcome {
    scan: Scan,
    /// Folders the user picked; the defaults stand in until they pick.
    chosen: Option<HashSet<String>>,
    reviewing: bool,
    importing: bool,
    error: Option<String>,
}

/// The web's `welcomeAgentState`, without the project overrides that only exist there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentState {
    Checking,
    Disabled,
    Install,
    SignIn,
    Ready,
    Attention,
}

pub(crate) fn agent_state(provider: &ServerProvider) -> AgentState {
    if !provider.enabled || provider.status == ServerProviderState::Disabled {
        return AgentState::Disabled;
    }
    if provider.availability.as_deref() == Some("unavailable") {
        return AgentState::Attention;
    }
    let auth = provider.auth.as_ref().map(|a| a.status.as_str());
    if !provider.installed {
        return if provider.status == ServerProviderState::Warning
            && matches!(auth, None | Some("unknown"))
        {
            AgentState::Checking
        } else {
            AgentState::Install
        };
    }
    if auth == Some("unauthenticated") {
        AgentState::SignIn
    } else if provider.status == ServerProviderState::Ready {
        AgentState::Ready
    } else {
        AgentState::Attention
    }
}

fn is_found(state: AgentState) -> bool {
    matches!(
        state,
        AgentState::Ready | AgentState::SignIn | AgentState::Attention
    )
}

/// Agents already on this machine, ready ones first, then by name; the rest are listed apart.
pub(crate) fn group_agents(
    providers: &[ServerProvider],
) -> (Vec<(ServerProvider, AgentState)>, usize) {
    let mut found: Vec<(ServerProvider, AgentState)> = providers
        .iter()
        .map(|p| (p.clone(), agent_state(p)))
        .filter(|(_, state)| is_found(*state))
        .collect();
    let rank = |state: AgentState| match state {
        AgentState::Ready => 0,
        AgentState::SignIn => 1,
        _ => 2,
    };
    found.sort_by(|(a, sa), (b, sb)| {
        rank(*sa)
            .cmp(&rank(*sb))
            .then_with(|| a.label().to_lowercase().cmp(&b.label().to_lowercase()))
    });
    let ready = found
        .iter()
        .filter(|(_, state)| *state == AgentState::Ready)
        .count();
    (found, ready)
}

fn is_recent(candidate: &Candidate, now: DateTime<Utc>) -> bool {
    let Some(at) = candidate
        .last_active_at
        .as_deref()
        .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
    else {
        return false;
    };
    let at = at.with_timezone(&Utc);
    // `git == null` is a plain folder; a missing field is an older server that never said.
    !matches!(candidate.git, Some(None))
        && candidate.thread_count >= DEFAULT_MIN_THREADS
        && at <= now
        && now - at <= chrono::Duration::days(RECENT_DAYS)
}

/// What checking the box picks: recent projects, else new ones, else everything listed.
pub(crate) fn default_paths(candidates: &[Candidate], now: DateTime<Utc>) -> HashSet<String> {
    let recent: Vec<_> = candidates.iter().filter(|c| is_recent(c, now)).collect();
    let fresh: Vec<_> = candidates
        .iter()
        .filter(|c| c.project_id.is_none())
        .collect();
    let pick = if !recent.is_empty() {
        recent
    } else if !fresh.is_empty() {
        fresh
    } else {
        candidates.iter().collect()
    };
    pick.into_iter().map(|c| c.path.clone()).collect()
}

fn sources_label(sources: &[&str]) -> String {
    match sources {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [first, last] => format!("{first} and {last}"),
        [init @ .., last] => format!("{}, and {last}", init.join(", ")),
    }
}

impl P0App {
    /// Whether the Welcome page stands in for the no-projects page: a home that never had a
    /// project or thread and has not finished setup.
    pub(super) fn welcome_visible(&self) -> bool {
        self.prefs.onboarding_completed_at.is_none()
            && self.shell.synchronized
            && self.shell.projects.is_empty()
            && self.shell.threads.is_empty()
    }

    /// A home that already has a workspace has nothing to set up; it is marked, so deleting
    /// everything later does not bring the page back.
    pub(super) fn settle_onboarding(&mut self) {
        if self.prefs.onboarding_completed_at.is_none()
            && self.shell.synchronized
            && !(self.shell.projects.is_empty() && self.shell.threads.is_empty())
        {
            self.complete_onboarding();
        }
    }

    fn complete_onboarding(&mut self) {
        self.prefs.onboarding_completed_at = Some(Utc::now().to_rfc3339());
        self.prefs.save();
    }

    fn scan_history(&mut self, cx: &mut Context<Self>) {
        if !matches!(self.welcome.scan, Scan::Idle | Scan::Failed(_)) {
            return;
        }
        self.welcome.scan = Scan::Pending;
        let fetch = self
            .bridge
            .query_local::<_, ScanResult>(RPC_AGENT_SESSIONS_SCAN, json!({}));
        cx.spawn(async move |this, cx| {
            let result = fetch.await;
            this.update(cx, |app, cx| {
                app.welcome.scan = match result {
                    Ok(done) => Scan::Done(done),
                    Err(err) => Scan::Failed(err),
                };
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn selected_paths(&self) -> HashSet<String> {
        match (&self.welcome.chosen, &self.welcome.scan) {
            (Some(chosen), _) => chosen.clone(),
            (None, Scan::Done(done)) => default_paths(&done.candidates, Utc::now()),
            _ => HashSet::new(),
        }
    }

    /// Leaves setup. The projects imported first open a draft, like the web's landing.
    fn finish_welcome(
        &mut self,
        landing: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.complete_onboarding();
        self.welcome = Welcome::default();
        if let Some(project_id) = landing {
            self.open_draft(project_id, window, cx);
        }
        cx.notify();
    }

    fn run_import(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Scan::Done(done) = &self.welcome.scan else {
            return;
        };
        let chosen = self.selected_paths();
        let picked: Vec<Candidate> = done
            .candidates
            .iter()
            .filter(|c| chosen.contains(&c.path))
            .cloned()
            .collect();
        if picked.is_empty() || self.welcome.importing {
            return;
        }
        self.welcome.importing = true;
        self.welcome.error = None;
        let bridge = self.bridge.clone();
        cx.spawn_in(window, async move |this, cx| {
            let mut threads = 0;
            let mut skipped = 0;
            let mut failed: Option<String> = None;
            let mut landing: Option<(String, u32)> = None;
            for candidate in picked {
                let project_id = match candidate.project_id.clone() {
                    Some(id) => id,
                    None => {
                        let id = Uuid::new_v4().to_string();
                        let create = bridge.query_local::<_, Value>(
                            RPC_PROJECTS_MUTATE,
                            ProjectMutation::Create {
                                command_id: Uuid::new_v4().to_string(),
                                project_id: id.clone(),
                                title: candidate.title.clone(),
                                workspace_root: candidate.path.clone(),
                            },
                        );
                        if let Err(err) = create.await {
                            failed.get_or_insert(err);
                            continue;
                        }
                        id
                    }
                };
                let imported = bridge
                    .query_local::<_, ImportResult>(
                        RPC_AGENT_SESSIONS_IMPORT,
                        json!({ "projectId": project_id, "expectedWorkspaceRoot": candidate.path }),
                    )
                    .await;
                match imported {
                    Ok(result) => {
                        threads += result.imported;
                        skipped += result.skipped;
                        if landing.as_ref().is_none_or(|(_, n)| *n == 0) && result.imported > 0 {
                            landing = Some((project_id, result.imported));
                        } else if landing.is_none() {
                            landing = Some((project_id, 0));
                        }
                    }
                    Err(err) => {
                        failed.get_or_insert(err);
                        landing.get_or_insert((project_id, 0));
                    }
                }
            }
            this.update_in(cx, |app, window, cx| {
                app.welcome.importing = false;
                let warning = (skipped > 0 || failed.is_some()).then(|| {
                    failed
                        .clone()
                        .unwrap_or_else(|| app.tr("Some history was not imported"))
                });
                app.finish_welcome(landing.map(|(id, _)| id), window, cx);
                if let Some(description) = warning {
                    let mut spec =
                        Spec::new(Kind::Warning, app.tr("Some history was not imported"));
                    spec.description = Some(description);
                    spec.timeout = None;
                    app.toast(spec, cx);
                } else if threads > 0 {
                    let title = if threads == 1 {
                        "Imported 1 thread".to_owned()
                    } else {
                        format!("Imported {threads} threads")
                    };
                    app.toast(Spec::new(Kind::Success, title), cx);
                }
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn turn_on_provider(&mut self, provider: &ServerProvider, cx: &mut Context<Self>) {
        let Some(settings) = self.bridge.server_settings() else {
            return;
        };
        let patch = build_provider_instance_patch(&settings, provider, |entry| {
            entry.insert("enabled".to_owned(), Value::Bool(true));
            if let Some(config) = entry.get_mut("config").and_then(Value::as_object_mut) {
                config.remove("enabled");
            }
        });
        self.patch_settings(patch, cx);
        self.bridge.refresh_providers("Turn on");
    }

    pub(super) fn render_welcome(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.scan_history(cx);
        let providers = self
            .bridge
            .server_config()
            .map(|c| c.providers.clone())
            .unwrap_or_default();
        let (found, ready) = group_agents(&providers);
        let loaded = self.bridge.server_config().is_some();
        let candidates: Vec<Candidate> = match &self.welcome.scan {
            Scan::Done(done) => done.candidates.clone(),
            _ => Vec::new(),
        };
        let chosen = self.selected_paths();
        let selected = candidates
            .iter()
            .filter(|c| chosen.contains(&c.path))
            .count();
        let busy = self.welcome.importing;

        let header = div()
            .flex()
            .flex_col()
            .child(
                div()
                    .text_size(px(tokens::TEXT_X2XL.size))
                    .line_height(px(tokens::TEXT_X2XL.line_height))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(palette.foreground)
                    .child(SharedString::from(self.tr("Welcome to p0code"))),
            )
            .child(
                div()
                    .mt(px(8.0))
                    .text_size(px(tokens::TEXT_SM.size))
                    .text_color(palette.foreground.opacity(0.8))
                    .child(SharedString::from(self.tr(
                        "One place to run your coding agents, side by side, and keep their threads.",
                    ))),
            )
            .child(
                div()
                    .mt(px(4.0))
                    .text_size(px(tokens::TEXT_SM.size))
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(format!(
                        "{} {}.",
                        self.tr("Setting up"),
                        self.tr("this computer")
                    ))),
            );

        let mut sections = div().flex().flex_col().gap(px(40.0)).mt(px(40.0));
        if !candidates.is_empty() || matches!(self.welcome.scan, Scan::Pending | Scan::Failed(_)) {
            sections = sections.child(self.welcome_section(
                palette,
                "Bring your stuff over",
                self.render_import_card(palette, &candidates, &chosen, selected, cx),
            ));
        }
        sections = sections.child(self.welcome_section(
            palette,
            "Your agents",
            self.render_agents_card(palette, &found, loaded, cx),
        ));

        let ready_any = ready > 0;
        let start_label = if busy {
            if selected > 0 {
                "Importing…"
            } else {
                "Starting…"
            }
        } else if selected > 0 {
            "Import and start"
        } else {
            "Start"
        };
        let left = if !ready_any {
            Some(("welcome-skip", "Start without an agent"))
        } else if selected > 0 {
            Some(("welcome-fresh", "Start fresh"))
        } else {
            None
        };
        let footer = div()
            .mt(px(32.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .child(div().children(left.map(|(id, label)| {
                div()
                    .id(id)
                    .h(px(32.0))
                    .px(px(12.0))
                    .flex()
                    .items_center()
                    .rounded(px(tokens::CONTROL_RADIUS))
                    .cursor_pointer()
                    .text_size(px(tokens::TEXT_SM.size))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.muted_foreground)
                    .hover(|s| s.bg(palette.row_hover).text_color(palette.foreground))
                    .child(SharedString::from(self.tr(label)))
                    .on_click(cx.listener(|this, _, window, cx| {
                        if !this.welcome.importing {
                            this.finish_welcome(None, window, cx);
                        }
                    }))
            })))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .children((!ready_any).then(|| {
                        div()
                            .text_size(px(tokens::TEXT_XS.size))
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(self.tr("Set up one agent to start.")))
                    }))
                    .child(
                        hero::action_button(
                            palette,
                            "welcome-start",
                            None,
                            self.tr(start_label),
                            true,
                        )
                        .when(!ready_any || busy, |d| d.opacity(0.5).cursor_default())
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                if !ready_any || this.welcome.importing {
                                    return;
                                }
                                if selected > 0 {
                                    this.run_import(window, cx);
                                } else {
                                    this.finish_welcome(None, window, cx);
                                }
                            },
                        )),
                    ),
            );

        div()
            .id("welcome-scroll")
            .size_full()
            .overflow_y_scroll()
            .child(
                div()
                    .mx_auto()
                    .w_full()
                    .max_w(px(672.0))
                    .px(px(24.0))
                    .pt(px(64.0))
                    .pb(px(32.0))
                    .flex()
                    .flex_col()
                    .child(header)
                    .child(sections)
                    .child(footer),
            )
            .into_any_element()
    }

    fn welcome_section(&self, palette: &AppPalette, title: &str, card: AnyElement) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .text_size(px(tokens::TEXT_SM.size))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.foreground)
                    .child(SharedString::from(self.tr(title))),
            )
            .child(card)
            .into_any_element()
    }

    fn checkbox(&self, palette: &AppPalette, state: Option<bool>) -> AnyElement {
        let on = state.is_some();
        div()
            .size(px(16.0))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(4.0))
            .border_1()
            .border_color(if on { palette.primary } else { palette.input })
            .when(on, |d| d.bg(palette.primary))
            .children(state.map(|all| {
                svg()
                    .path(SharedString::from(if all {
                        "icons/check.svg"
                    } else {
                        "icons/minus.svg"
                    }))
                    .size(px(12.0))
                    .text_color(palette.primary_foreground)
            }))
            .into_any_element()
    }

    fn render_import_card(
        &self,
        palette: &AppPalette,
        candidates: &[Candidate],
        chosen: &HashSet<String>,
        selected: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let present: Vec<&str> = SOURCES.iter().map(|(_, name)| *name).collect();
        let label = sources_label(&present);
        if let Scan::Failed(error) = &self.welcome.scan {
            let line = div()
                .min_h(px(40.0))
                .flex()
                .items_center()
                .justify_between()
                .gap(px(12.0))
                .text_size(px(tokens::TEXT_SM.size))
                .text_color(palette.muted_foreground)
                .child(SharedString::from(format!(
                    "{} {error}",
                    self.tr("Could not check projects.")
                )))
                .child(
                    ui::button(palette, "welcome-scan-retry", self.tr("Retry")).on_click(
                        cx.listener(|this, _, _, cx| {
                            this.scan_history(cx);
                            cx.notify();
                        }),
                    ),
                );
            return self.welcome_card(palette, vec![line.into_any_element()]);
        }
        if candidates.is_empty() {
            let text = format!("Looking for projects in your {label} history…");
            return self.welcome_card(palette, vec![self.muted_line(palette, text)]);
        }
        let total = candidates.len();
        let defaults = default_paths(candidates, Utc::now());
        let partial = selected > 0
            && selected < total
            && !(selected == defaults.len() && defaults.iter().all(|p| chosen.contains(p)));
        let summary = if selected > 0 {
            if selected == 1 {
                "Import 1 project and their threads".to_owned()
            } else {
                format!("Import {selected} projects and their threads")
            }
        } else {
            self.tr("Import projects and their threads")
        };
        let toggle_defaults = defaults.clone();
        let head = div()
            .min_h(px(40.0))
            .py(px(4.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(
                div()
                    .id("welcome-import-all")
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .cursor_pointer()
                    .child(self.checkbox(palette, (selected > 0).then_some(!partial)))
                    .child(
                        div()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .text_size(px(tokens::TEXT_SM.size))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(palette.foreground)
                                    .child(SharedString::from(format!(
                                        "Import projects from {label} history"
                                    ))),
                            )
                            .child(ui::note(palette, summary)),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if this.welcome.importing {
                            return;
                        }
                        let any = !this.selected_paths().is_empty();
                        this.welcome.chosen = Some(if any {
                            HashSet::new()
                        } else {
                            toggle_defaults.clone()
                        });
                        cx.notify();
                    })),
            )
            .child(
                ui::button(
                    palette,
                    "welcome-review",
                    if self.welcome.reviewing {
                        self.tr("Hide")
                    } else {
                        format!("Review all {total}")
                    },
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    this.welcome.reviewing = !this.welcome.reviewing;
                    cx.notify();
                })),
            );
        let mut rows: Vec<AnyElement> = vec![head.into_any_element()];
        if self.welcome.reviewing {
            let all: HashSet<String> = candidates.iter().map(|c| c.path.clone()).collect();
            let controls = div()
                .flex()
                .items_center()
                .justify_between()
                .child(ui::note(palette, format!("{selected} of {total} selected")))
                .child(
                    div()
                        .flex()
                        .gap(px(4.0))
                        .child(
                            ui::button(palette, "welcome-all", self.tr("Select all")).on_click(
                                cx.listener(move |this, _, _, cx| {
                                    this.welcome.chosen = Some(all.clone());
                                    cx.notify();
                                }),
                            ),
                        )
                        .child(
                            ui::button(palette, "welcome-none", self.tr("Select none")).on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.welcome.chosen = Some(HashSet::new());
                                    cx.notify();
                                }),
                            ),
                        ),
                );
            let list = div()
                .id("welcome-candidates")
                .max_h(px(320.0))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .children(candidates.iter().enumerate().map(|(ix, candidate)| {
                    self.candidate_row(palette, ix, candidate, chosen.contains(&candidate.path), cx)
                }));
            rows.push(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .pb(px(8.0))
                    .child(controls)
                    .child(list)
                    .into_any_element(),
            );
        }
        if let Scan::Done(done) = &self.welcome.scan
            && done.truncated
        {
            rows.push(self.muted_line(
                palette,
                self.tr("Scan limit reached. Some projects or conversations may be missing."),
            ));
        }
        self.welcome_card(palette, rows)
    }

    fn candidate_row(
        &self,
        palette: &AppPalette,
        ix: usize,
        candidate: &Candidate,
        checked: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let path = candidate.path.clone();
        let age = candidate
            .last_active_at
            .as_deref()
            .map(|at| super::sidebar::relative_time(at, &self.i18n))
            .unwrap_or_default();
        div()
            .id(SharedString::from(format!("welcome-candidate-{ix}")))
            .px(px(8.0))
            .py(px(6.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .hover(|s| s.bg(palette.row_hover))
            .child(self.checkbox(palette, checked.then_some(true)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_baseline()
                    .gap(px(8.0))
                    .overflow_hidden()
                    .child(
                        div()
                            .flex_none()
                            .text_size(px(tokens::TEXT_SM.size))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(palette.foreground)
                            .child(SharedString::from(candidate.title.clone())),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(tokens::TEXT_X2XS.size))
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(candidate.path.clone())),
                    ),
            )
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(palette.muted_foreground)
                    .children(
                        SOURCES
                            .iter()
                            .filter(|(key, _)| candidate.sources.iter().any(|s| s == key))
                            .map(|(key, _)| {
                                match crate::assets::provider_logo(key, palette.dark) {
                                    Some(logo) => img(logo).size(px(12.0)).into_any_element(),
                                    None => div().size(px(12.0)).into_any_element(),
                                }
                            }),
                    )
                    .child(
                        div()
                            .w(px(28.0))
                            .flex()
                            .justify_end()
                            .child(SharedString::from(candidate.thread_count.to_string())),
                    )
                    .child(
                        div()
                            .w(px(36.0))
                            .flex()
                            .justify_end()
                            .child(SharedString::from(age)),
                    ),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                if this.welcome.importing {
                    return;
                }
                let mut next = this.selected_paths();
                if !next.remove(&path) {
                    next.insert(path.clone());
                }
                this.welcome.chosen = Some(next);
                cx.notify();
            }))
            .into_any_element()
    }

    fn render_agents_card(
        &self,
        palette: &AppPalette,
        found: &[(ServerProvider, AgentState)],
        loaded: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut rows: Vec<AnyElement> = Vec::new();
        if !loaded {
            rows.push(self.muted_line(palette, self.tr("Checking…")));
        }
        for (provider, state) in found {
            rows.push(self.agent_row(palette, provider, *state, cx));
        }
        let label = if found.is_empty() {
            self.tr("Set up an agent")
        } else {
            self.tr("Add more agents")
        };
        rows.push(
            div()
                .min_h(px(40.0))
                .py(px(4.0))
                .flex()
                .items_center()
                .justify_between()
                .child(ui::note(palette, ""))
                .child(ui::button(palette, "welcome-more-agents", label).on_click(
                    cx.listener(|this, _, _, cx| this.open_settings("/settings/providers", cx)),
                ))
                .into_any_element(),
        );
        self.welcome_card(palette, rows)
    }

    fn agent_row(
        &self,
        palette: &AppPalette,
        provider: &ServerProvider,
        state: AgentState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = provider.instance_id.clone();
        let detail = match state {
            AgentState::SignIn | AgentState::Attention => provider
                .message
                .clone()
                .filter(|m| !m.trim().is_empty())
                .or_else(|| (state == AgentState::SignIn).then(|| self.tr("Not authenticated"))),
            _ => None,
        };
        let action: AnyElement = match state {
            AgentState::Ready => div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .text_size(px(tokens::TEXT_XS.size))
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.success)
                .child(
                    svg()
                        .path(SharedString::from("icons/check.svg"))
                        .size(px(14.0))
                        .text_color(palette.success),
                )
                .child(SharedString::from(self.tr("Ready")))
                .into_any_element(),
            AgentState::Checking => ui::note(palette, self.tr("Checking…")).into_any_element(),
            AgentState::Disabled => {
                let provider = provider.clone();
                ui::button(
                    palette,
                    SharedString::from(format!("welcome-on-{id}")),
                    self.tr("Turn on"),
                )
                .on_click(cx.listener(move |this, _, _, cx| this.turn_on_provider(&provider, cx)))
                .into_any_element()
            }
            _ => {
                let label = if state == AgentState::SignIn {
                    "Sign in"
                } else {
                    "Details"
                };
                ui::button(
                    palette,
                    SharedString::from(format!("welcome-open-{id}")),
                    self.tr(label),
                )
                .on_click(
                    cx.listener(|this, _, _, cx| this.open_settings("/settings/providers", cx)),
                )
                .into_any_element()
            }
        };
        div()
            .min_h(px(40.0))
            .py(px(4.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(
                div()
                    .w(px(20.0))
                    .flex_none()
                    .flex()
                    .justify_center()
                    .child(self.driver_logo(palette, provider)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .truncate()
                            .text_size(px(tokens::TEXT_SM.size))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(palette.foreground)
                            .child(SharedString::from(provider.label().to_owned())),
                    )
                    .children(detail.map(|d| ui::note(palette, d))),
            )
            .child(div().flex_none().child(action))
            .into_any_element()
    }

    fn driver_logo(&self, palette: &AppPalette, provider: &ServerProvider) -> AnyElement {
        match crate::assets::provider_logo(&provider.driver, palette.dark) {
            Some(path) => img(path).size(px(18.0)).flex_none().into_any_element(),
            None => div()
                .text_size(px(tokens::TEXT_X3XS.size))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(palette.muted_foreground)
                .child(SharedString::from(
                    provider
                        .label()
                        .chars()
                        .take(2)
                        .collect::<String>()
                        .to_uppercase(),
                ))
                .into_any_element(),
        }
    }

    fn muted_line(&self, palette: &AppPalette, text: String) -> AnyElement {
        div()
            .min_h(px(40.0))
            .flex()
            .items_center()
            .text_size(px(tokens::TEXT_SM.size))
            .text_color(palette.muted_foreground)
            .child(SharedString::from(text))
            .into_any_element()
    }

    /// The settings groups' card: rows apart by hairlines.
    fn welcome_card(&self, palette: &AppPalette, rows: Vec<AnyElement>) -> AnyElement {
        div()
            .w_full()
            .px(px(16.0))
            .py(px(8.0))
            .rounded(px(tokens::RADIUS_XL))
            .border_1()
            .border_color(palette.border.opacity(0.6))
            .bg(palette.card.opacity(0.4))
            .flex()
            .flex_col()
            .children(rows)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(path: &str, threads: u32, days_ago: i64, git: Option<Option<Value>>) -> Candidate {
        let at = Utc::now() - chrono::Duration::days(days_ago);
        Candidate {
            path: path.to_owned(),
            title: path.to_owned(),
            project_id: None,
            sources: vec!["codex".to_owned()],
            thread_count: threads,
            last_active_at: Some(at.to_rfc3339()),
            git,
        }
    }

    #[test]
    fn checking_the_box_picks_recent_repositories_first() {
        let repo = Some(Some(json!({})));
        let list = vec![
            candidate("/a", 5, 2, repo.clone()),
            candidate("/b", 1, 2, repo.clone()),
            candidate("/c", 9, 90, repo.clone()),
            candidate("/d", 9, 2, Some(None)),
        ];
        let picked = default_paths(&list, Utc::now());
        assert_eq!(picked, HashSet::from(["/a".to_owned()]));
    }

    #[test]
    fn with_nothing_recent_new_projects_then_everything_are_picked() {
        let list = vec![candidate("/c", 9, 90, None), candidate("/d", 1, 90, None)];
        assert_eq!(default_paths(&list, Utc::now()).len(), 2);
        let mut known = list.clone();
        known[0].project_id = Some("p".to_owned());
        assert_eq!(
            default_paths(&known, Utc::now()),
            HashSet::from(["/d".to_owned()])
        );
    }

    #[test]
    fn a_scan_without_git_fields_still_reads() {
        let raw = r#"{"candidates":[{"path":"/x","title":"x","sources":["codex"],"threadCount":4,
            "lastActiveAt":null,"alreadyImported":false}]}"#;
        let done: ScanResult = serde_json::from_str(raw).unwrap();
        assert!(done.candidates[0].git.is_none());
        let raw = raw.replace("\"alreadyImported\"", "\"git\":null,\"alreadyImported\"");
        let done: ScanResult = serde_json::from_str(&raw).unwrap();
        assert!(matches!(done.candidates[0].git, Some(None)));
    }

    #[test]
    fn lists_sources_the_way_a_sentence_does() {
        assert_eq!(
            sources_label(&["Claude Code", "Codex", "Pi"]),
            "Claude Code, Codex, and Pi"
        );
        assert_eq!(sources_label(&["Codex", "Pi"]), "Codex and Pi");
    }
}
