//! The selected pull request (`PullRequestDetailPanel`): its header, the actions the host
//! allows with their reverse states, a Summary of checks, reviewers, labels and description, and
//! a Timeline of comments, reviews and commits with a comment form.

use gpui_kit::component::Sizable as _;
use gpui_kit::component::input::{InputEvent, Textarea};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use p0_theme as tokens;
use serde_json::{Value, json};

use super::kit::{self, Load, Tone};
use super::pr_data::{Activity, Check, Comment, Detail, first_line};
use super::pull_requests::{Selection, Tab, provider_name, state_look};
use super::readable_error;
use crate::app::P0App;
use crate::app::pull_request::icu_select;
use crate::app::sidebar::relative_time;
use crate::settings::ui::{self, icon, text_sm, text_xs};
use crate::theme::AppPalette;

/// One button of the action bar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Act {
    pub action: &'static str,
    pub label: &'static str,
    pub icon: &'static str,
    pub tone: Tone,
    /// Pressed twice, as the web's inline confirm: the first press asks "Confirm …?".
    pub confirm: Option<&'static str>,
    pub enabled: bool,
}

const MERGE_METHODS: [(&str, &str); 4] = [
    ("merge", "Merge"),
    ("squash", "Squash and merge"),
    ("rebase", "Rebase and merge"),
    ("fast-forward", "Fast-forward merge"),
];

/// The merge methods the host and the repository both allow, in the web's order.
pub(super) fn merge_methods(detail: &Detail) -> Vec<&'static str> {
    let caps = &detail.merge_capabilities;
    MERGE_METHODS
        .iter()
        .filter(|(method, _)| {
            detail
                .capabilities
                .merge_methods
                .iter()
                .any(|m| m == method)
                && match *method {
                    "merge" => caps.merge,
                    "squash" => caps.squash,
                    "rebase" => caps.rebase,
                    _ => caps.fast_forward,
                }
        })
        .map(|(method, _)| *method)
        .collect()
}

/// What the viewer can do with this pull request now, in the order the action bar lists it. An
/// action the host or the viewer's permissions leave out is not offered; the ones that undo
/// another (Reopen after Close, Ready after Draft, Disable after Enable auto-merge) follow state.
pub(super) fn actions(detail: &Detail) -> Vec<Act> {
    let allowed = |action: &str| {
        detail.capabilities.actions.iter().any(|a| a == action)
            && detail
                .viewer_permissions
                .actions
                .iter()
                .any(|a| a == action)
    };
    let act = |action, label, icon, tone, confirm, enabled| Act {
        action,
        label,
        icon,
        tone,
        confirm,
        enabled,
    };
    let mut out = Vec::new();
    let open = detail.state == "open";
    if open {
        if detail.is_draft {
            if allowed("ready") {
                out.push(act(
                    "ready",
                    "Ready for review",
                    "check",
                    Tone::Primary,
                    None,
                    true,
                ));
            }
        } else {
            if allowed("merge") && !merge_methods(detail).is_empty() {
                out.push(act(
                    "merge",
                    "Merge",
                    "git-merge",
                    Tone::Primary,
                    Some("Confirm merge?"),
                    detail.mergeability != "conflicting",
                ));
            }
            match detail.auto_merge_enabled {
                Some(true) if allowed("disable-auto-merge") => out.push(act(
                    "disable-auto-merge",
                    "Disable auto-merge",
                    "x",
                    Tone::Outline,
                    None,
                    true,
                )),
                Some(false) | None if allowed("enable-auto-merge") => out.push(act(
                    "enable-auto-merge",
                    "Enable auto-merge",
                    "clock",
                    Tone::Outline,
                    Some("Confirm auto-merge?"),
                    true,
                )),
                _ => {}
            }
            if allowed("draft") {
                out.push(act(
                    "draft",
                    "Convert to draft",
                    "git-pull-request-draft",
                    Tone::Outline,
                    None,
                    true,
                ));
            }
        }
        if detail.base_comparison.as_deref() == Some("behind") && allowed("update-branch") {
            out.push(act(
                "update-branch",
                "Update branch",
                "refresh-cw",
                Tone::Outline,
                None,
                true,
            ));
        }
        if detail.workflow_approvals_required.unwrap_or(0) > 0 && allowed("approve-workflows") {
            out.push(act(
                "approve-workflows",
                "Approve workflows",
                "play",
                Tone::Outline,
                None,
                true,
            ));
        }
        if allowed("close") {
            out.push(act(
                "close",
                "Close",
                "git-pull-request-closed",
                Tone::Danger,
                Some("Confirm close?"),
                true,
            ));
        }
    } else {
        if detail.state == "closed" && allowed("reopen") {
            out.push(act(
                "reopen",
                "Reopen",
                "rotate-ccw",
                Tone::Outline,
                None,
                true,
            ));
        }
        if allowed("delete-branch") {
            out.push(act(
                "delete-branch",
                "Delete branch",
                "trash",
                Tone::Outline,
                Some("Confirm delete?"),
                true,
            ));
        }
    }
    out
}

/// `summarizePullRequestChecks`: one line for the checks.
fn checks_summary(checks: &[Check], i18n: &p0_i18n::Catalog) -> String {
    let real: Vec<&Check> = checks.iter().filter(|c| !c.placeholder).collect();
    if real.is_empty() {
        return i18n.tr("No checks reported").to_owned();
    }
    let total = real.len().to_string();
    let count = |statuses: &[&str]| {
        real.iter()
            .filter(|c| statuses.contains(&c.status.as_str()))
            .count()
    };
    let failed = count(&["failure", "cancelled"]);
    if failed > 0 {
        return i18n.tr_format(
            "{failed} of {total} failing",
            &[("failed", &failed.to_string()), ("total", &total)],
        );
    }
    let pending = count(&["pending", "action-required"]);
    if pending > 0 {
        return i18n.tr_format(
            "{pending} of {total} running",
            &[("pending", &pending.to_string()), ("total", &total)],
        );
    }
    let passed = count(&["success"]);
    if passed == real.len() {
        i18n.tr("All checks passed").to_owned()
    } else {
        i18n.tr_format(
            "{passed} of {total} passing",
            &[("passed", &passed.to_string()), ("total", &total)],
        )
    }
}

fn check_look(palette: &AppPalette, status: &str) -> (&'static str, gpui_kit::Hsla, &'static str) {
    match status {
        "success" => ("circle-check", palette.success, "Passed"),
        "failure" => ("circle-x", palette.error, "Failed"),
        "pending" => ("circle-dashed", palette.warning, "Running"),
        "action-required" => ("circle-alert", palette.warning, "Awaiting action"),
        "cancelled" => ("circle-slash", palette.muted_foreground, "Cancelled"),
        "skipped" => ("circle-slash", palette.muted_foreground, "Skipped"),
        _ => ("circle-dashed", palette.muted_foreground, "Neutral"),
    }
}

impl P0App {
    pub(super) fn render_pr_detail(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(selection) = self.pages.pull_requests.selected.clone() else {
            return div().into_any_element();
        };
        let detail = match &self.pages.pull_requests.detail {
            Load::Ready(detail) => (**detail).clone(),
            Load::Failed(error) => {
                let retry = kit::action(
                    palette,
                    "pr-detail-retry",
                    Some("refresh-cw"),
                    self.text("Retry"),
                    Tone::Outline,
                    true,
                );
                let again = selection.clone();
                let close = kit::action(
                    palette,
                    "pr-detail-close",
                    Some("x"),
                    self.text("Close"),
                    Tone::Outline,
                    true,
                );
                return kit::empty_state(
                    palette,
                    "git-pull-request",
                    self.text("Could not load this pull request"),
                    Some(SharedString::from(error.clone())),
                    vec![
                        retry
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.pages.pull_requests.detail = Load::Loading;
                                this.read_pull_request(again.clone(), cx);
                            }))
                            .into_any_element(),
                        close
                            .on_click(cx.listener(|this, _, _, cx| this.close_pull_request(cx)))
                            .into_any_element(),
                    ],
                );
            }
            Load::Idle | Load::Loading => {
                return div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .flex_none()
                            .h(px(40.0))
                            .px(px(16.0))
                            .flex()
                            .items_center()
                            .child(
                                ui::icon_button(
                                    palette,
                                    "pr-detail-close",
                                    "x",
                                    self.text("Close"),
                                )
                                .on_click(
                                    cx.listener(|this, _, _, cx| this.close_pull_request(cx)),
                                ),
                            ),
                    )
                    .child(kit::ghost_rows(
                        palette,
                        3,
                        Some(self.text("Loading pull requests…")),
                    ))
                    .into_any_element();
            }
        };

        let (glyph, state_label, tone) = state_look(palette, &detail.state, detail.is_draft);
        let provider = self
            .pages
            .pull_requests
            .list
            .ready()
            .and_then(|data| {
                data.providers
                    .iter()
                    .find(|p| detail.url.contains(&p.host))
                    .map(|p| p.kind.clone())
            })
            .unwrap_or_default();

        let open_url = detail.url.clone();
        let host_name = if provider.is_empty() {
            url::Url::parse(&detail.url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_default()
        } else {
            provider_name(&provider)
        };
        let top = div()
            .w_full()
            .flex_none()
            .px(px(16.0))
            .py(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(kit::badge(palette, glyph, self.text(state_label), tone))
            .child(
                text_xs(div())
                    .min_w_0()
                    .truncate()
                    .font_family("monospace")
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(format!(
                        "{} #{}",
                        detail.repository, detail.number
                    ))),
            )
            .child(div().flex_1())
            .child(
                ui::icon_label_button(
                    palette,
                    "pr-open-host",
                    "external-link",
                    SharedString::from(
                        self.i18n
                            .tr_format("Open on {provider}", &[("provider", &host_name)]),
                    ),
                )
                .on_click(move |_, _, cx| crate::external::open(&open_url, cx)),
            )
            .child(
                ui::icon_button(palette, "pr-detail-close", "x", self.text("Close"))
                    .on_click(cx.listener(|this, _, _, cx| this.close_pull_request(cx))),
            );

        let author = detail
            .author
            .as_ref()
            .map_or("ghost".to_owned(), |a| a.login.clone());
        let updated = self.i18n.tr_format(
            "updated {time}",
            &[("time", &relative_time(&detail.updated_at, &self.i18n))],
        );
        let header = div()
            .w_full()
            .px(px(16.0))
            .pb(px(12.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .line_height(px(tokens::TEXT_BASE.line_height))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(palette.foreground)
                    .child(SharedString::from(detail.title.clone())),
            )
            .child(
                text_xs(div())
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(8.0))
                    .text_color(palette.muted_foreground)
                    .child(kit::avatar(palette, &author, 14.0))
                    .child(SharedString::from(author))
                    .child(SharedString::from(updated)),
            )
            .child(
                text_xs(div())
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(6.0))
                    .font_family("monospace")
                    .text_color(palette.muted_foreground)
                    .child(icon("git-branch", 12.0, palette.muted_foreground))
                    .child(SharedString::from(detail.base_branch.clone()))
                    .child(icon("arrow-left", 12.0, palette.muted_foreground))
                    .child(SharedString::from(detail.head_branch.clone()))
                    .child(div().w(px(8.0)))
                    .child(icon("file-diff", 12.0, palette.muted_foreground))
                    .child(SharedString::from(detail.changed_files.to_string()))
                    .child(
                        div()
                            .text_color(palette.success)
                            .child(SharedString::from(format!("+{}", detail.additions))),
                    )
                    .child(
                        div()
                            .text_color(palette.error)
                            .child(SharedString::from(format!("−{}", detail.deletions))),
                    ),
            )
            .children(
                (detail.mergeability == "conflicting" && detail.state == "open").then(|| {
                    kit::banner(palette, palette.warning, palette.warning_surface).child(
                        SharedString::from(self.i18n.tr_format(
                            "Conflicts with {baseBranch}",
                            &[("baseBranch", &detail.base_branch)],
                        )),
                    )
                }),
            );

        let bar = self.render_pr_action_bar(palette, &detail, cx);
        let notice = self
            .pages
            .pull_requests
            .notice
            .clone()
            .map(|(failed, text)| {
                let (color, surface) = if failed {
                    (palette.error, palette.error_surface)
                } else {
                    (palette.success, palette.card)
                };
                div()
                    .w_full()
                    .px(px(16.0))
                    .pb(px(8.0))
                    .child(kit::banner(palette, color, surface).child(SharedString::from(text)))
            });

        let tabs = self.render_pr_tabs(palette, &detail, cx);
        let content = match self.pages.pull_requests.tab {
            Tab::Summary => self.render_pr_summary(palette, &detail, window, cx),
            Tab::Timeline => self.render_pr_timeline(palette, window, cx),
        };
        let composer = (self.pages.pull_requests.tab == Tab::Timeline
            && detail.capabilities.comment
            && detail.viewer_permissions.comment)
            .then(|| self.render_pr_comment_form(palette, window, cx));

        div()
            .id("pr-detail")
            .size_full()
            .flex()
            .flex_col()
            .bg(palette.background)
            .child(top)
            .child(
                div()
                    .id("pr-detail-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(header)
                    .child(bar)
                    .children(notice)
                    .child(tabs)
                    .child(div().w_full().px(px(16.0)).py(px(12.0)).child(content)),
            )
            .children(composer)
            .into_any_element()
    }

    fn render_pr_action_bar(
        &mut self,
        palette: &AppPalette,
        detail: &Detail,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let list = actions(detail);
        let s = &self.pages.pull_requests;
        let methods = merge_methods(detail);
        let method = s
            .merge_method
            .clone()
            .filter(|m| methods.contains(&m.as_str()))
            .or_else(|| methods.first().map(|m| (*m).to_owned()))
            .unwrap_or_else(|| "merge".to_owned());
        let busy = s.acting_here().is_some();
        let mut bar = div()
            .w_full()
            .px(px(16.0))
            .pb(px(12.0))
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.0));
        let head_sha = detail.head_sha.clone();
        for act in list {
            let armed = s.armed == Some(act.action);
            let pending = s.acting_here() == Some(act.action);
            let method_label = MERGE_METHODS
                .iter()
                .find(|(m, _)| *m == method)
                .map_or("Merge", |(_, label)| *label);
            let label = if pending {
                self.text(match act.action {
                    "merge" => "Merging...",
                    _ => "Working…",
                })
            } else if armed {
                self.text(act.confirm.unwrap_or(act.label))
            } else if act.action == "merge" {
                self.text(method_label)
            } else {
                self.text(act.label)
            };
            if act.action == "merge" && methods.len() > 1 {
                let view = cx.entity();
                let options = MERGE_METHODS
                    .iter()
                    .filter(|(m, _)| methods.contains(m))
                    .map(|(m, l)| ((*m).to_owned(), self.text(l)))
                    .collect();
                bar = bar.child(ui::select(
                    palette,
                    "pr-merge-method",
                    168.0,
                    options,
                    &method,
                    move |value, _, cx| {
                        let value = value.clone();
                        view.update(cx, |this, cx| {
                            this.pages.pull_requests.merge_method = Some(value);
                            cx.notify();
                        })
                    },
                ));
            }
            let enabled = act.enabled && !busy;
            let mut button = kit::action(
                palette,
                SharedString::from(format!("pr-action-{}", act.action)),
                Some(if armed { "check" } else { act.icon }),
                label,
                act.tone,
                enabled,
            );
            if enabled {
                let (name, confirm) = (act.action, act.confirm.is_some());
                let (method, head_sha) = (method.clone(), head_sha.clone());
                button = button.on_click(cx.listener(move |this, _, _, cx| {
                    if confirm && this.pages.pull_requests.armed != Some(name) {
                        this.pages.pull_requests.armed = Some(name);
                        cx.notify();
                        return;
                    }
                    let method = (name == "merge").then(|| method.clone());
                    this.run_pull_request_action(name, method, head_sha.clone(), cx);
                }));
            }
            bar = bar.child(button);
        }
        let starting = s.starting;
        let start_enabled = !starting && !busy;
        bar = bar.child(
            kit::action(
                palette,
                "pr-start-agent",
                Some("bot"),
                if starting {
                    self.text("Checking out...")
                } else {
                    self.text("Start agent on this branch")
                },
                Tone::Outline,
                start_enabled,
            )
            .when(start_enabled, |d| {
                d.on_click(
                    cx.listener(|this, _, window, cx| this.start_agent_on_pull_request(window, cx)),
                )
            }),
        );
        bar.into_any_element()
    }

    /// Checks the branch out into a worktree of its own and opens a draft thread on it, as the
    /// web's Start agent on this branch does.
    fn start_agent_on_pull_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Load::Ready(detail) = &self.pages.pull_requests.detail else {
            return;
        };
        if self.pages.pull_requests.starting {
            return;
        }
        let (project_id, cwd, url) = (
            detail.project_id.clone(),
            detail.workspace_root.clone(),
            detail.url.clone(),
        );
        self.pages.pull_requests.starting = true;
        self.pages.pull_requests.notice = None;
        let fetch = self.bridge.prepare_pull_request(cwd, url, "worktree");
        let failed = self
            .i18n
            .tr("Could not open a thread for the checkout")
            .to_owned();
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = fetch.await;
            this.update_in(cx, |app, window, cx| {
                app.pages.pull_requests.starting = false;
                match result {
                    Ok(prepared) => {
                        app.open_draft(project_id, window, cx);
                        app.sync_checkout(cx);
                        app.use_pull_request_checkout(prepared.branch, prepared.worktree_path, cx);
                    }
                    Err(error) => {
                        app.pages.pull_requests.notice = Some((
                            true,
                            format!(
                                "{failed}: {}",
                                crate::app::pull_request::readable_rpc_error(&error)
                            ),
                        ));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Runs one host action, then reads the pull request and the list again.
    fn run_pull_request_action(
        &mut self,
        action: &'static str,
        merge_method: Option<String>,
        head_sha: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let Some(selection) = self.pages.pull_requests.selected.clone() else {
            return;
        };
        let s = &mut self.pages.pull_requests;
        if !s.begin_action(&selection, action) {
            return;
        }
        s.armed = None;
        s.notice = None;
        let mut payload = selection.wire();
        let map = payload.as_object_mut().expect("an object");
        map.insert("action".into(), action.into());
        if let Some(method) = merge_method {
            map.insert("mergeMethod".into(), method.into());
        }
        if action == "merge"
            && let Some(sha) = head_sha
        {
            map.insert("expectedHeadSha".into(), sha.into());
        }
        let succeeded = match action {
            "merge" => "Merge requested",
            "ready" => "Marked ready for review",
            "draft" => "Converted to draft",
            "close" => {
                "{term, select, mr {Merge request} cr {Change request} other {Pull request}} closed"
            }
            "reopen" => {
                "{term, select, mr {Merge request} cr {Change request} other {Pull request}} reopened"
            }
            "update-branch" => "Branch updated with the base branch",
            "enable-auto-merge" => "Auto-merge enabled",
            "disable-auto-merge" => "Auto-merge disabled",
            "delete-branch" => "Branch deleted",
            _ => "Workflows approved",
        };
        let failed = match action {
            "merge" => {
                "Could not merge this {term, select, mr {merge request} cr {change request} other {pull request}}"
            }
            "ready" => "Could not mark this ready for review",
            "draft" => "Could not convert this to a draft",
            "close" => {
                "Could not close this {term, select, mr {merge request} cr {change request} other {pull request}}"
            }
            "reopen" => {
                "Could not reopen this {term, select, mr {merge request} cr {change request} other {pull request}}"
            }
            "update-branch" => "Could not update this branch",
            "enable-auto-merge" => "Could not enable auto-merge",
            "disable-auto-merge" => "Could not disable auto-merge",
            "delete-branch" => "Could not delete this branch",
            _ => "Could not approve workflows",
        };
        let (succeeded, failed) = (
            icu_select(self.i18n.tr(succeeded), "term", "other"),
            icu_select(self.i18n.tr(failed), "term", "other"),
        );
        cx.notify();
        self.ask::<Value, _>(
            cx,
            "pullRequests.runAction",
            payload,
            move |app, result, cx| {
                let s = &mut app.pages.pull_requests;
                // The user may have moved on; an answer must not pull the page back.
                let open = s.finish_action(&selection);
                match result {
                    Ok(_) if !open => app.load_pull_requests(false, cx),
                    Err(error) if !open => {
                        s.list_error = Some(format!("{failed}: {}", readable_error(&error)));
                    }
                    Ok(_) => {
                        s.notice = Some((false, succeeded));
                        s.detail = Load::Idle;
                        app.read_pull_request(selection.clone(), cx);
                        // The row changes state or leaves the list; the host answers for it.
                        app.load_pull_requests(false, cx);
                    }
                    Err(error) => {
                        s.notice = Some((true, format!("{failed}: {}", readable_error(&error))));
                    }
                }
            },
        );
    }

    fn render_pr_tabs(
        &self,
        palette: &AppPalette,
        detail: &Detail,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let current = self.pages.pull_requests.tab;
        let comments = match &self.pages.pull_requests.activity {
            Load::Ready(a) => Some(a.comment_count),
            _ => None,
        };
        let tab = |id: &'static str, tab: Tab, label: String| {
            let selected = current == tab;
            text_sm(div())
                .id(id)
                .h(px(32.0))
                .px(px(12.0))
                .flex()
                .items_center()
                .gap(px(6.0))
                .cursor_pointer()
                .font_weight(FontWeight::MEDIUM)
                .text_color(if selected {
                    palette.foreground
                } else {
                    palette.muted_foreground
                })
                .border_b_2()
                .border_color(if selected {
                    palette.foreground
                } else {
                    gpui_kit::transparent_black()
                })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.pages.pull_requests.tab = tab;
                    cx.notify();
                }))
                .child(SharedString::from(label))
        };
        let timeline_label = match comments {
            Some(n) => format!("{} ({n})", self.i18n.tr("Timeline")),
            None => self.i18n.tr("Timeline").to_owned(),
        };
        let _ = detail;
        div()
            .w_full()
            .px(px(8.0))
            .flex()
            .items_center()
            .border_b_1()
            .border_color(palette.border)
            .child(tab(
                "pr-tab-summary",
                Tab::Summary,
                self.i18n.tr("Summary").to_owned(),
            ))
            .child(tab("pr-tab-timeline", Tab::Timeline, timeline_label))
            .into_any_element()
    }

    fn render_pr_summary(
        &mut self,
        palette: &AppPalette,
        detail: &Detail,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut column = div().w_full().flex().flex_col().gap(px(16.0));
        let section = |title: String| {
            text_xs(div())
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.muted_foreground)
                .child(SharedString::from(title))
        };

        // Checks.
        let mut checks = div().w_full().flex().flex_col().gap(px(6.0)).child(
            div()
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(section(self.i18n.tr("Checks").to_owned()))
                .child(text_xs(div()).text_color(palette.muted_foreground).child(
                    SharedString::from(checks_summary(&detail.checks, &self.i18n)),
                )),
        );
        for check in detail.checks.iter().filter(|c| !c.placeholder) {
            let (name, color, label) = check_look(palette, &check.status);
            let url = check.url.clone();
            let mut row = text_sm(div())
                .id(SharedString::from(format!("pr-check-{}", check.name)))
                .w_full()
                .px(px(10.0))
                .py(px(6.0))
                .rounded(px(tokens::RADIUS_MD))
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(icon(name, 14.0, color))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .text_color(palette.foreground)
                        .child(SharedString::from(check.name.clone())),
                )
                .child(
                    text_xs(div())
                        .flex_none()
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(
                            check
                                .description
                                .as_deref()
                                .map(first_line)
                                .filter(|d| !d.is_empty())
                                .map_or_else(|| self.i18n.tr(label).to_owned(), str::to_owned),
                        )),
                );
            if let Some(url) = url {
                row = row
                    .cursor_pointer()
                    .hover(|s| s.bg(palette.row_hover))
                    .on_click(move |_, _, cx| crate::external::open(&url, cx));
            }
            checks = checks.child(row);
        }
        column = column.child(checks);

        // Reviewers and labels.
        if !detail.reviewers.is_empty() {
            column = column.child(
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(section(self.i18n.tr("Reviewers").to_owned()))
                    .child(div().flex().flex_wrap().gap(px(8.0)).children(
                        detail.reviewers.iter().map(|a| {
                            text_xs(div())
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .child(kit::avatar(palette, &a.login, 16.0))
                                .child(SharedString::from(a.login.clone()))
                        }),
                    )),
            );
        }
        if !detail.labels.is_empty() {
            column = column.child(
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(section(self.i18n.tr("Labels").to_owned()))
                    .child(
                        div().flex().flex_wrap().gap(px(6.0)).children(
                            detail
                                .labels
                                .iter()
                                .map(|l| kit::label_chip(palette, &l.name, l.color.as_deref())),
                        ),
                    ),
            );
        }

        if !self.pages.pull_requests.linked_threads.is_empty() {
            let mut block = div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(section(self.i18n.tr("Linked threads").to_owned()));
            for (ix, (id, title)) in self.pages.pull_requests.linked_threads.iter().enumerate() {
                let id = id.clone();
                block = block.child(
                    text_sm(div())
                        .id(SharedString::from(format!("pr-linked-thread-{ix}")))
                        .w_full()
                        .px(px(8.0))
                        .py(px(6.0))
                        .rounded(px(tokens::RADIUS_MD))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .cursor_pointer()
                        .hover(|s| s.bg(palette.row_hover))
                        .on_click(
                            cx.listener(move |this, _, _, cx| this.open_thread(id.clone(), cx)),
                        )
                        .child(icon("message-square", 14.0, palette.muted_foreground))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .child(SharedString::from(title.clone())),
                        ),
                );
            }
            column = column.child(block);
        }

        // The description.
        let id = format!("pr-body-{}-{}", detail.project_id, detail.number);
        let body = if detail.body.trim().is_empty() {
            text_sm(div())
                .italic()
                .text_color(palette.muted_foreground)
                .child(self.text("No description provided."))
                .into_any_element()
        } else {
            self.page_markdown(&id, &detail.body, palette, window, cx)
        };
        column = column.child(
            div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(section(self.i18n.tr("Description").to_owned()))
                .child(body),
        );
        column.into_any_element()
    }

    fn render_pr_timeline(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let activity = match &self.pages.pull_requests.activity {
            Load::Ready(activity) => (**activity).clone(),
            Load::Failed(error) => {
                return kit::banner(palette, palette.error, palette.error_surface)
                    .child(SharedString::from(format!(
                        "{}: {error}",
                        self.i18n.tr("Comments unavailable")
                    )))
                    .into_any_element();
            }
            _ => {
                return kit::ghost_rows(palette, 3, None);
            }
        };
        let mut events = timeline(&activity);
        events.sort_by(|a, b| a.at.cmp(&b.at));
        if events.is_empty() {
            return text_sm(div())
                .text_color(palette.muted_foreground)
                .child(self.text("Nothing has happened here yet."))
                .into_any_element();
        }
        let selection = self.pages.pull_requests.selected.clone();
        let key = selection
            .as_ref()
            .map_or(String::new(), |s| format!("{}-{}", s.project_id, s.number));
        let mut column = div().w_full().flex().flex_col().gap(px(12.0));
        for (ix, event) in events.into_iter().enumerate() {
            column = column.child(match event.kind {
                Event::Comment(comment) => {
                    let id = format!("pr-comment-{key}-{ix}");
                    let who = comment
                        .author
                        .as_ref()
                        .map_or("ghost".to_owned(), |a| a.login.clone());
                    let verb = match (comment.kind.as_str(), comment.review_state.as_deref()) {
                        ("review", Some("APPROVED")) | ("review", Some("approved")) => {
                            Some(("check", palette.success, "Approved"))
                        }
                        ("review", Some("CHANGES_REQUESTED"))
                        | ("review", Some("changes_requested")) => {
                            Some(("message-square-warning", palette.error, "Changes requested"))
                        }
                        ("review", _) => {
                            Some(("message-square", palette.muted_foreground, "Reviewed"))
                        }
                        _ => None,
                    };
                    let body = if comment.body.trim().is_empty() {
                        None
                    } else {
                        Some(self.page_markdown(&id, &comment.body, palette, window, cx))
                    };
                    div()
                        .w_full()
                        .rounded(px(tokens::RADIUS_LG))
                        .border_1()
                        .border_color(palette.border.opacity(0.7))
                        .flex()
                        .flex_col()
                        .child(
                            text_xs(div())
                                .w_full()
                                .px(px(12.0))
                                .py(px(8.0))
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .bg(palette.card.opacity(0.4))
                                .text_color(palette.muted_foreground)
                                .child(kit::avatar(palette, &who, 16.0))
                                .child(
                                    div()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(palette.foreground)
                                        .child(SharedString::from(who)),
                                )
                                .children(verb.map(|(name, color, label)| {
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(4.0))
                                        .text_color(color)
                                        .child(icon(name, 13.0, color))
                                        .child(self.text(label))
                                }))
                                .children(comment.path.clone().map(|p| {
                                    div()
                                        .font_family("monospace")
                                        .truncate()
                                        .child(SharedString::from(p))
                                }))
                                .child(div().flex_1())
                                .child(SharedString::from(relative_time(
                                    &comment.created_at,
                                    &self.i18n,
                                ))),
                        )
                        .children(
                            body.map(|body| div().w_full().px(px(12.0)).py(px(8.0)).child(body)),
                        )
                        .into_any_element()
                }
                Event::Thread(thread) => {
                    let place = match (&thread.path, thread.line) {
                        (Some(path), Some(line)) => format!("{path}:{line}"),
                        (Some(path), None) => path.clone(),
                        _ => self.i18n.tr("Conversation").to_owned(),
                    };
                    let status = if thread.is_resolved {
                        Some(self.i18n.tr("Resolved").to_owned())
                    } else if thread.is_outdated {
                        Some(self.i18n.tr("Outdated").to_owned())
                    } else {
                        None
                    };
                    let mut card = div()
                        .w_full()
                        .rounded(px(tokens::RADIUS_LG))
                        .border_1()
                        .border_color(palette.border.opacity(0.7))
                        .flex()
                        .flex_col()
                        .child(
                            text_xs(div())
                                .w_full()
                                .px(px(12.0))
                                .py(px(8.0))
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .bg(palette.card.opacity(0.4))
                                .text_color(palette.muted_foreground)
                                .child(icon("message-square", 13.0, palette.muted_foreground))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .font_family("monospace")
                                        .child(SharedString::from(place)),
                                )
                                .children(status.map(SharedString::from)),
                        );
                    for (cix, comment) in thread.comments.iter().enumerate() {
                        let id = format!("pr-thread-{key}-{ix}-{cix}");
                        let who = comment
                            .author
                            .as_ref()
                            .map_or("ghost".to_owned(), |a| a.login.clone());
                        let body = self.page_markdown(&id, &comment.body, palette, window, cx);
                        card = card.child(
                            div()
                                .w_full()
                                .px(px(12.0))
                                .py(px(8.0))
                                .flex()
                                .flex_col()
                                .gap(px(4.0))
                                .child(
                                    text_xs(div())
                                        .flex()
                                        .items_center()
                                        .gap(px(6.0))
                                        .text_color(palette.muted_foreground)
                                        .child(kit::avatar(palette, &who, 14.0))
                                        .child(
                                            div()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(palette.foreground)
                                                .child(SharedString::from(who)),
                                        )
                                        .child(SharedString::from(relative_time(
                                            &comment.created_at,
                                            &self.i18n,
                                        ))),
                                )
                                .child(body),
                        );
                    }
                    card.into_any_element()
                }
                Event::Commit(commit) => {
                    text_xs(div())
                        .w_full()
                        .px(px(4.0))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .text_color(palette.muted_foreground)
                        .child(icon(
                            "git-commit-horizontal",
                            14.0,
                            palette.muted_foreground,
                        ))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .text_color(palette.foreground)
                                .child(SharedString::from(commit.message_headline.clone())),
                        )
                        .child(div().flex_none().font_family("monospace").child(
                            SharedString::from(commit.oid.chars().take(7).collect::<String>()),
                        ))
                        .child(div().flex_none().child(SharedString::from(relative_time(
                            &commit.committed_date,
                            &self.i18n,
                        ))))
                        .into_any_element()
                }
            });
        }
        if activity.comments_truncated {
            column = column.child(
                text_xs(div())
                    .text_color(palette.muted_foreground)
                    .child(self.text("Older comments could not be read")),
            );
        }
        column.into_any_element()
    }

    fn render_pr_comment_form(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.pages.pull_requests.comment.is_none() {
            let field = self.page_area("Leave a comment", window, cx, |this, event, _, cx| {
                if let InputEvent::PressEnter {
                    secondary: true, ..
                } = event
                {
                    this.submit_pull_request_comment(cx);
                }
            });
            self.pages.pull_requests.comment = Some(field);
        }
        let field = self.pages.pull_requests.comment.as_ref().expect("a field");
        let empty = field.input.read(cx).value().trim().is_empty();
        let posting = self.pages.pull_requests.commenting;
        div()
            .flex_none()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .border_t_1()
            .border_color(palette.border)
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .w_full()
                    .px(px(10.0))
                    .py(px(6.0))
                    .rounded(px(tokens::RADIUS_LG))
                    .border_1()
                    .border_color(palette.input)
                    .bg(palette.card.opacity(0.4))
                    .child(Textarea::new(&field.input).appearance(false).xsmall()),
            )
            .child(
                div().flex().justify_end().child(
                    kit::action(
                        palette,
                        "pr-comment-post",
                        Some("send"),
                        if posting {
                            self.text("Posting comment")
                        } else {
                            self.text("Comment")
                        },
                        Tone::Primary,
                        !empty && !posting,
                    )
                    .when(!empty && !posting, |d| {
                        d.on_click(
                            cx.listener(|this, _, _, cx| this.submit_pull_request_comment(cx)),
                        )
                    }),
                ),
            )
            .into_any_element()
    }

    fn submit_pull_request_comment(&mut self, cx: &mut Context<Self>) {
        let s = &self.pages.pull_requests;
        let (Some(field), Some(selection)) = (s.comment.as_ref(), s.selected.clone()) else {
            return;
        };
        let body = field.input.read(cx).value().to_string();
        if body.trim().is_empty() || s.commenting {
            return;
        }
        self.pages.pull_requests.commenting = true;
        let mut payload = selection.wire();
        payload
            .as_object_mut()
            .expect("an object")
            .insert("body".into(), body.into());
        let failed = self.i18n.tr("The comment could not be posted").to_owned();
        cx.notify();
        self.ask::<Value, _>(
            cx,
            "pullRequests.comment",
            payload,
            move |app, result, cx| {
                app.pages.pull_requests.commenting = false;
                match result {
                    Ok(_) => {
                        // A new field takes the form's place, empty.
                        app.pages.pull_requests.comment = None;
                        app.pages.pull_requests.notice = None;
                        app.refresh_pull_request_activity(selection, cx);
                    }
                    Err(error) => {
                        app.pages.pull_requests.notice =
                            Some((true, format!("{failed}: {}", readable_error(&error))));
                    }
                }
            },
        );
    }

    /// Reads the activity again, after a comment.
    fn refresh_pull_request_activity(&mut self, selection: Selection, cx: &mut Context<Self>) {
        self.ask::<Activity, _>(
            cx,
            "pullRequests.activity",
            json!({
                "projectId": selection.project_id,
                "host": selection.host,
                "repository": selection.repository,
                "number": selection.number,
            }),
            move |app, result, _| {
                if app.pages.pull_requests.selected.as_ref() != Some(&selection) {
                    return;
                }
                if let Ok(activity) = result {
                    app.pages.pull_requests.activity = Load::Ready(Box::new(activity));
                }
            },
        );
    }
}

enum Event {
    Comment(Comment),
    Thread(super::pr_data::ReviewThread),
    Commit(super::pr_data::Commit),
}

struct Dated {
    at: String,
    kind: Event,
}

/// Comments, reviews, review threads and commits as one run of events.
fn timeline(activity: &Activity) -> Vec<Dated> {
    let mut out = Vec::new();
    for comment in &activity.comments {
        // A review's own line comments come through its threads.
        if comment.kind == "review-comment" {
            continue;
        }
        out.push(Dated {
            at: comment.created_at.clone(),
            kind: Event::Comment(comment.clone()),
        });
    }
    for thread in activity
        .review_threads
        .iter()
        .chain(activity.overview_threads.iter())
    {
        let at = thread
            .comments
            .first()
            .map(|c| c.created_at.clone())
            .unwrap_or_default();
        out.push(Dated {
            at,
            kind: Event::Thread(thread.clone()),
        });
    }
    for commit in &activity.commits {
        out.push(Dated {
            at: commit.committed_date.clone(),
            kind: Event::Commit(commit.clone()),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn detail(extra: Value) -> Detail {
        let mut value = json!({
            "capabilities": {"actions": ["merge", "ready", "draft", "close", "reopen",
                "delete-branch", "update-branch", "enable-auto-merge", "disable-auto-merge"],
                "mergeMethods": ["merge", "squash"], "comment": true},
            "viewerPermissions": {"actions": ["merge", "ready", "draft", "close", "reopen",
                "delete-branch", "update-branch", "enable-auto-merge", "disable-auto-merge"],
                "comment": true},
            "mergeCapabilities": {"merge": true, "squash": true, "rebase": false},
            "state": "open", "isDraft": false, "mergeability": "mergeable",
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn names(detail: &Detail) -> Vec<&'static str> {
        actions(detail).iter().map(|a| a.action).collect()
    }

    #[test]
    fn an_open_pull_request_offers_merge_then_its_alternatives() {
        assert_eq!(
            names(&detail(json!({}))),
            vec!["merge", "enable-auto-merge", "draft", "close"]
        );
    }

    #[test]
    fn each_action_has_a_way_back() {
        // Draft and Ready, Close and Reopen, Enable and Disable auto-merge.
        assert_eq!(
            names(&detail(json!({"isDraft": true}))),
            vec!["ready", "close"]
        );
        assert_eq!(
            names(&detail(json!({"state": "closed"}))),
            vec!["reopen", "delete-branch"]
        );
        assert_eq!(
            names(&detail(json!({"autoMergeEnabled": true}))),
            vec!["merge", "disable-auto-merge", "draft", "close"]
        );
        // A merged pull request cannot be reopened, only its branch removed.
        assert_eq!(
            names(&detail(json!({"state": "merged"}))),
            vec!["delete-branch"]
        );
    }

    #[test]
    fn what_the_host_or_the_viewer_does_not_allow_is_not_offered() {
        let limited = detail(json!({
            "viewerPermissions": {"actions": ["close"], "comment": false},
        }));
        assert_eq!(names(&limited), vec!["close"]);
        let behind = detail(json!({"baseComparison": "behind"}));
        assert!(names(&behind).contains(&"update-branch"));
        // A host with no merge method left cannot merge.
        let none = detail(json!({"mergeCapabilities": {"merge": false, "squash": false}}));
        assert!(!names(&none).contains(&"merge"));
    }

    #[test]
    fn a_conflicting_pull_request_shows_merge_disabled() {
        let conflicting = detail(json!({"mergeability": "conflicting"}));
        let merge = actions(&conflicting)
            .into_iter()
            .find(|a| a.action == "merge")
            .unwrap();
        assert!(!merge.enabled);
        assert_eq!(merge.confirm, Some("Confirm merge?"));
    }

    #[test]
    fn merge_methods_follow_the_host_and_the_repository() {
        assert_eq!(merge_methods(&detail(json!({}))), vec!["merge", "squash"]);
    }

    #[test]
    fn the_checks_line_counts_what_failed_first() {
        let i18n = p0_i18n::Catalog::for_locale("en");
        let check = |status: &str| Check {
            name: "ci".into(),
            status: status.into(),
            ..Check::default()
        };
        assert_eq!(checks_summary(&[], &i18n), "No checks reported");
        assert_eq!(
            checks_summary(&[check("success"), check("success")], &i18n),
            "All checks passed"
        );
        assert_eq!(
            checks_summary(&[check("success"), check("failure")], &i18n),
            "1 of 2 failing"
        );
        assert_eq!(
            checks_summary(&[check("success"), check("pending")], &i18n),
            "1 of 2 running"
        );
    }
}
