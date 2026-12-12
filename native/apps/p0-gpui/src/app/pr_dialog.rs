//! The web's `PullRequestThreadDialog`: resolve a pull request from a URL, a forge's checkout
//! command or `#123`, then check it out into the project folder (Local) or a worktree of its own
//! (Worktree) and put that branch on the draft thread.

use std::time::Duration;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, Focusable as _, FontWeight, IntoElement as _,
    ParentElement as _, SharedString, Styled as _, Subscription, Window, div, px,
};
use p0_protocol::ResolvedPullRequest;
use p0_theme as tokens;

use super::P0App;
use super::pull_request::{capitalize, icu_select, parse_reference, readable_rpc_error};
use super::threads::Dialog;
use crate::theme::AppPalette;

/// How long typing pauses before the reference is looked up (the web's `wait: 450`).
const RESOLVE_DELAY: Duration = Duration::from_millis(450);

pub struct PullRequestDialog {
    pub input: Entity<InputState>,
    cwd: String,
    /// Something was typed, so a bad reference is worth saying so.
    dirty: bool,
    /// The last pull request that resolved, with the reference it was resolved for.
    resolved: Option<(String, ResolvedPullRequest)>,
    /// The last lookup that failed, with its reference.
    resolve_error: Option<(String, String)>,
    resolving: bool,
    /// `local` or `worktree` while a checkout runs.
    pub preparing: Option<&'static str>,
    /// A failed checkout, with the reference it was for.
    prepare_error: Option<(String, String)>,
    /// Lookups older than this one are dropped.
    generation: u64,
    pub _sub: Subscription,
}

impl PullRequestDialog {
    fn reference(&self, cx: &gpui_kit::App) -> Option<String> {
        parse_reference(&self.input.read(cx).value())
    }

    /// The pull request resolved for what is typed now.
    fn resolved_now(&self, cx: &gpui_kit::App) -> Option<&ResolvedPullRequest> {
        let reference = self.reference(cx)?;
        self.resolved
            .as_ref()
            .filter(|(r, _)| *r == reference)
            .map(|(_, pr)| pr)
    }

    /// Whether a lookup is pending for what is typed now.
    fn resolving_now(&self, cx: &gpui_kit::App) -> bool {
        self.resolving && self.resolved_now(cx).is_none()
    }

    pub fn can_check_out(&self, cx: &gpui_kit::App) -> bool {
        self.preparing.is_none() && !self.resolving_now(cx) && self.resolved_now(cx).is_some()
    }
}

impl P0App {
    /// The web's `changeRequestTermKind`: this client does not read the forge from the project,
    /// so the wording is the pull request's (`other`) everywhere.
    fn pr_text(&self, english: &str) -> String {
        icu_select(self.i18n.tr(english), "term", "other")
    }

    pub(super) fn open_pull_request_dialog(
        &mut self,
        reference: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(cwd) = self.checkout_root() else {
            return;
        };
        let placeholder = self.pr_text(
            "{term, select, mr {MR} cr {change request} other {PR}} URL, checkout command, or #42",
        );
        let input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(placeholder);
            state.set_value(reference, window, cx);
            state
        });
        let sub =
            cx.subscribe_in(
                &input,
                window,
                |this, _, event: &InputEvent, window, cx| match event {
                    InputEvent::Change => this.pull_request_input_changed(cx),
                    InputEvent::PressEnter { .. } => {
                        this.check_out_pull_request("worktree", window, cx)
                    }
                    _ => {}
                },
            );
        let focus = input.focus_handle(cx);
        window.focus(&focus, cx);
        self.palette = None;
        self.dialog = Some(Dialog::CheckoutPullRequest(Box::new(PullRequestDialog {
            input,
            cwd,
            dirty: false,
            resolved: None,
            resolve_error: None,
            resolving: false,
            preparing: None,
            prepare_error: None,
            generation: 0,
            _sub: sub,
        })));
        // The first reference may be typed already, as when the picker's row opened this.
        self.pull_request_input_changed(cx);
        if let Some(Dialog::CheckoutPullRequest(d)) = &mut self.dialog {
            d.dirty = false;
        }
        cx.notify();
    }

    fn pull_request_input_changed(&mut self, cx: &mut Context<Self>) {
        let Some(Dialog::CheckoutPullRequest(d)) = &mut self.dialog else {
            return;
        };
        d.dirty = true;
        d.generation += 1;
        let generation = d.generation;
        let cwd = d.cwd.clone();
        let reference = d.reference(cx);
        d.resolving = reference.is_some()
            && d.resolved.as_ref().map(|(r, _)| Some(r)) != Some(reference.as_ref());
        let resolving = d.resolving;
        cx.notify();
        let Some(reference) = reference.filter(|_| resolving) else {
            return;
        };
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(RESOLVE_DELAY).await;
            let fetch = this
                .update(cx, |app, _| {
                    let current = matches!(
                        &app.dialog,
                        Some(Dialog::CheckoutPullRequest(d)) if d.generation == generation
                    );
                    current.then(|| app.bridge.resolve_pull_request(cwd, reference.clone()))
                })
                .ok()
                .flatten();
            let Some(fetch) = fetch else {
                return;
            };
            let result = fetch.await;
            this.update(cx, |app, cx| {
                let Some(Dialog::CheckoutPullRequest(d)) = &mut app.dialog else {
                    return;
                };
                if d.generation != generation {
                    return;
                }
                d.resolving = false;
                match result {
                    Ok(pull_request) => d.resolved = Some((reference, pull_request)),
                    Err(error) => d.resolve_error = Some((reference, readable_rpc_error(&error))),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Checks the resolved pull request out (`mode` is `local` or `worktree`), then puts its
    /// branch on the draft.
    pub(super) fn check_out_pull_request(
        &mut self,
        mode: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(Dialog::CheckoutPullRequest(d)) = &mut self.dialog else {
            return;
        };
        let Some(reference) = d.reference(cx) else {
            d.dirty = true;
            cx.notify();
            return;
        };
        if !d.can_check_out(cx) {
            return;
        }
        d.preparing = Some(mode);
        d.prepare_error = None;
        let fetch = self
            .bridge
            .prepare_pull_request(d.cwd.clone(), reference.clone(), mode);
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = fetch.await;
            this.update_in(cx, |app, window, cx| {
                let Some(Dialog::CheckoutPullRequest(d)) = &mut app.dialog else {
                    return;
                };
                d.preparing = None;
                match result {
                    Err(message) => {
                        d.prepare_error = Some((reference, readable_rpc_error(&message)));
                        cx.notify();
                    }
                    Ok(prepared) => {
                        if !prepared.is_on_pull_request_head {
                            let note = app.pr_text(
                                "This checkout could not be confirmed at the {term, select, mr {merge request} cr {change request} other {pull request}}'s latest commit, so its code may differ. Local commits or uncommitted work keep a checkout where it is.",
                            );
                            let title = app
                                .i18n
                                .tr("Checked out, but not confirmed on the latest commit")
                                .to_owned();
                            app.bridge.set_notice(format!("{title}. {note}"));
                        }
                        app.use_pull_request_checkout(prepared.branch, prepared.worktree_path, cx);
                        app.close_dialog(window, cx);
                    }
                }
            })
            .ok();
        })
        .detach();
    }

    /// The dialog's body under its title: the field label, the pull request found, and why a
    /// lookup or checkout failed.
    pub(super) fn render_pull_request_body(
        &self,
        d: &PullRequestDialog,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let small = |text: String, color| {
            div()
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(color)
                .child(SharedString::from(text))
        };
        let mut out = Vec::new();
        let typed = d.input.read(cx).value().to_string();
        let reference = parse_reference(&typed);
        if let Some(pull_request) = d.resolved_now(cx) {
            let tone = match pull_request.state.as_str() {
                "merged" => palette.info,
                "closed" => palette.muted_foreground,
                "open" => palette.success,
                _ => palette.muted_foreground,
            };
            let state = icu_select(
                self.i18n.tr(
                    "{state, select, open {open} closed {closed} merged {merged} other {{state}}}",
                ),
                "state",
                &pull_request.state,
            )
            .replace("{state}", &pull_request.state);
            let detail = format!(
                "#{} · {} {} {}",
                pull_request.number,
                pull_request.head_branch,
                self.i18n.tr("to"),
                pull_request.base_branch
            );
            out.push(
                div()
                    .flex()
                    .items_start()
                    .justify_between()
                    .gap(px(12.0))
                    .p(px(12.0))
                    .rounded(px(tokens::RADIUS_XL))
                    .border_1()
                    .border_color(palette.border.opacity(0.7))
                    .bg(palette.row_hover)
                    .child(
                        div()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(tokens::TEXT_SM.size))
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(SharedString::from(pull_request.title.clone())),
                            )
                            .child(small(detail, palette.muted_foreground).truncate()),
                    )
                    .child(small(capitalize(&state), tone).flex_none())
                    .into_any_element(),
            );
        }
        if d.resolving_now(cx) {
            out.push(
                small(
                    self.pr_text("Resolving {term, select, mr {merge request} cr {change request} other {pull request}}..."),
                    palette.muted_foreground,
                )
                .into_any_element(),
            );
        }
        let validation = (d.dirty)
            .then(|| {
                if typed.trim().is_empty() {
                    Some(self.pr_text("Paste a {term, select, mr {merge request} cr {change request} other {pull request}} URL, checkout command, or enter 123 / #123."))
                } else if reference.is_none() {
                    Some(self.pr_text("Use a {term, select, mr {merge request} cr {change request} other {pull request}} URL, checkout command, 123, or #123."))
                } else {
                    None
                }
            })
            .flatten();
        let for_now = |entry: &Option<(String, String)>| {
            entry
                .as_ref()
                .filter(|(r, _)| Some(r) == reference.as_ref())
                .map(|(_, message)| message.clone())
        };
        let message = validation
            .or_else(|| for_now(&d.prepare_error))
            .or_else(|| {
                d.resolved_now(cx)
                    .is_none()
                    .then(|| for_now(&d.resolve_error))
                    .flatten()
            });
        if let Some(message) = message {
            out.push(small(message, palette.error).into_any_element());
        }
        out
    }

    /// The Local and Worktree buttons' labels while a checkout runs.
    pub(super) fn pull_request_button_label(
        &self,
        d: &PullRequestDialog,
        mode: &'static str,
    ) -> String {
        match (d.preparing, mode) {
            (Some("local"), "local") => self.tr("Preparing local..."),
            (Some("worktree"), "worktree") => self.tr("Preparing worktree..."),
            (_, "local") => self.tr("Local"),
            _ => self.tr("Worktree"),
        }
    }

    pub(super) fn pull_request_heading(&self) -> String {
        self.pr_text(
            "Checkout {term, select, mr {merge request} cr {change request} other {pull request}}",
        )
    }

    pub(super) fn pull_request_field_label(&self) -> String {
        capitalize(
            &self.pr_text(
                "{term, select, mr {merge request} cr {change request} other {pull request}}",
            ),
        )
    }
}
