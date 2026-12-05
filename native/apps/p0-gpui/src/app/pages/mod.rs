//! The web's full-page routes `/pull-requests`, `/issues` and `/workflows`. Each takes the main
//! pane beside the sidebar, in place of the chat, and leaves when a thread or draft is opened.

mod issue_data;
mod issues;
mod kit;
mod pr_data;
mod pr_detail;
mod pull_requests;
mod workflow_data;
mod workflows;

use std::future::Future;

use gpui_kit::component::input::{InputEvent, InputState, TextareaState};
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, FontWeight, InteractiveElement as _,
    IntoElement as _, ParentElement as _, SharedString, Styled as _, Subscription, Window, div, px,
};
use p0_theme as tokens;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::{P0App, View};
use crate::md_view::MdStyle;
use crate::theme::AppPalette;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PageKind {
    PullRequests,
    Issues,
    Workflows,
}

impl PageKind {
    pub(crate) const ALL: [Self; 3] = [Self::PullRequests, Self::Issues, Self::Workflows];

    /// The web's English title, which is also its catalog key.
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::PullRequests => "Pull requests",
            Self::Issues => "Issues",
            Self::Workflows => "Workflows",
        }
    }

    /// The command palette's entry for it.
    pub(crate) fn palette_title(self) -> &'static str {
        match self {
            Self::PullRequests => "Open pull requests",
            Self::Issues => "Open issues",
            Self::Workflows => "Open workflows",
        }
    }

    pub(crate) fn icon(self) -> &'static str {
        match self {
            Self::PullRequests => "git-pull-request-arrow",
            Self::Issues => "circle-dot",
            Self::Workflows => "workflow",
        }
    }
}

/// What each page keeps between visits, as the web keeps its search params and query caches.
#[derive(Default)]
pub(crate) struct Pages {
    /// The page a Settings or Usage modal is open over.
    pub(super) behind: Option<PageKind>,
    pull_requests: pull_requests::State,
    issues: issues::State,
    workflows: workflows::State,
}

/// A text input and the subscription that reports its typing.
pub(super) struct Field {
    pub input: Entity<InputState>,
    _sub: Subscription,
}

/// A multi-line input, for comments.
pub(super) struct AreaField {
    pub input: Entity<TextareaState>,
    _sub: Subscription,
}

impl P0App {
    /// Whether the connected server offers the page: pull requests and issues by capability,
    /// workflows when the server has them switched on (Settings -> Labs).
    pub(crate) fn page_reachable(&self, kind: PageKind) -> bool {
        match kind {
            PageKind::PullRequests => self.server_capability("pullRequests"),
            PageKind::Issues => self.server_capability("issues"),
            PageKind::Workflows => self.workflows_enabled(),
        }
    }

    pub(crate) fn open_page(
        &mut self,
        kind: PageKind,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.view = View::Page(kind);
        self.palette = None;
        self.details_popover = false;
        self.model_picker.close_menus();
        window.focus(&self.focus, cx);
        match kind {
            PageKind::PullRequests => self.enter_pull_requests(window, cx),
            PageKind::Issues => self.enter_issues(window, cx),
            PageKind::Workflows => self.enter_workflows(window, cx),
        }
        cx.notify();
    }

    /// One request, answered into `done` on the UI thread. A page that has moved on since asks
    /// for a generation of its own and drops what is stale there.
    pub(super) fn ask<R, F>(
        &self,
        cx: &mut Context<Self>,
        method: &'static str,
        payload: Value,
        done: F,
    ) where
        R: DeserializeOwned + Send + 'static,
        F: FnOnce(&mut Self, Result<R, String>, &mut Context<Self>) + 'static,
    {
        let fetch = self.bridge.query_local::<_, R>(method, payload);
        spawn_done(cx, fetch, done);
    }

    /// A text field that calls `on_event` for its changes and Enter.
    pub(super) fn page_field(
        &self,
        placeholder: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
        on_event: impl Fn(&mut Self, &InputEvent, &mut Window, &mut Context<Self>) + 'static,
    ) -> Field {
        let placeholder = self.i18n.tr(placeholder).to_owned();
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let sub = cx.subscribe_in(
            &input,
            window,
            move |this, _, event: &InputEvent, window, cx| on_event(this, event, window, cx),
        );
        Field { input, _sub: sub }
    }

    pub(super) fn page_area(
        &self,
        placeholder: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
        on_event: impl Fn(&mut Self, &InputEvent, &mut Window, &mut Context<Self>) + 'static,
    ) -> AreaField {
        let placeholder = self.i18n.tr(placeholder).to_owned();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder(placeholder)
                .auto_grow(2, 8)
        });
        let sub = cx.subscribe_in(
            &input,
            window,
            move |this, _, event: &InputEvent, window, cx| on_event(this, event, window, cx),
        );
        AreaField { input, _sub: sub }
    }

    /// Markdown as the chat renders it, for a body or a comment.
    pub(super) fn page_markdown(
        &mut self,
        id: &str,
        source: &str,
        palette: &AppPalette,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let blocks = self.md_cache.get_or_parse(id, source);
        self.render_markdown(
            id,
            &blocks,
            MdStyle::assistant(palette),
            palette,
            window,
            cx,
        )
    }

    pub(super) fn render_page(
        &mut self,
        kind: PageKind,
        palette: AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (controls, body) = match kind {
            PageKind::PullRequests => self.render_pull_requests(&palette, window, cx),
            PageKind::Issues => self.render_issues(&palette, window, cx),
            PageKind::Workflows => self.render_workflows(&palette, window, cx),
        };
        let title = SharedString::from(self.i18n.tr(kind.title()).to_owned());
        let sidebar_hidden = self.sidebar_width() <= 0.0;
        let header = div()
            .id("page-header")
            .relative()
            .w_full()
            .flex_none()
            .h(px(tokens::WORKSPACE_TOPBAR_HEIGHT))
            .flex()
            .items_center()
            .gap(px(8.0))
            .pl(px(if sidebar_hidden {
                self.titlebar_inset(window)
            } else {
                20.0
            }))
            .pr(px(tokens::WORKSPACE_GUTTER))
            .bg(palette.background)
            .when(sidebar_hidden, |d| {
                d.child(self.render_titlebar_controls(&palette, window, cx))
            });
        let header = self
            .drag_region(header, cx)
            .border_b_1()
            .border_color(palette.border)
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(px(tokens::TEXT_SM.size))
                    .line_height(px(tokens::TEXT_SM.line_height))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.foreground)
                    .child(title),
            )
            .child(div().flex_1().min_w_0())
            .children(controls);
        div()
            .relative()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(palette.background)
            .child(header)
            .child(div().flex_1().min_h_0().w_full().flex().child(body))
            .into_any_element()
    }
}

use gpui_kit::prelude::FluentBuilder as _;

/// Runs `fetch`, then hands its answer to `done` and repaints.
fn spawn_done<R, F>(
    cx: &mut Context<P0App>,
    fetch: impl Future<Output = Result<R, String>> + 'static,
    done: F,
) where
    R: 'static,
    F: FnOnce(&mut P0App, Result<R, String>, &mut Context<P0App>) + 'static,
{
    cx.spawn(async move |this, cx| {
        let result = fetch.await;
        this.update(cx, |app, cx| {
            done(app, result, cx);
            cx.notify();
        })
        .ok();
    })
    .detach();
}

/// The sentence in a failed pull request, issue or workflow call. The server's errors are tagged:
/// `PullRequestUnavailableError` carries a reason and `PullRequestOperationError` a detail (the
/// messages are those the server's error classes give).
pub(super) fn readable_error(raw: &str) -> String {
    let body = raw.strip_prefix("rpc failure: ").unwrap_or(raw);
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return raw.to_owned();
    };
    let text = |key: &str| value.get(key).and_then(Value::as_str);
    match (text("_tag"), text("reason")) {
        (Some("PullRequestUnavailableError"), Some(reason)) => match reason {
            "cli-missing" => text("requirement")
                .unwrap_or("The tool this host is read through is not installed or set up.")
                .to_owned(),
            "cli-unauthenticated" => text("requirement")
                .unwrap_or("This host has no working credentials.")
                .to_owned(),
            "provider-unsupported" => {
                "Change requests cannot be browsed for this project's host yet.".to_owned()
            }
            "repository-without-project" => match (text("host"), text("repository")) {
                (Some(host), _) => format!(
                    "No project in p0code is on {host}. Add any {host} project to read its change requests."
                ),
                (None, repository) => format!(
                    "{} is not a project in p0code. Add it as a project to read its change requests.",
                    repository.unwrap_or("This repository")
                ),
            },
            other => other.to_owned(),
        },
        _ => ["detail", "message", "reason"]
            .iter()
            .find_map(|key| text(key))
            .map_or_else(|| raw.to_owned(), str::to_owned),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailable_errors_read_as_the_servers_sentences() {
        let missing = r#"rpc failure: {"_tag":"PullRequestUnavailableError","reason":"repository-without-project","repository":"acme/app"}"#;
        assert_eq!(
            readable_error(missing),
            "acme/app is not a project in p0code. Add it as a project to read its change requests."
        );
        let signed_out = r#"{"_tag":"PullRequestUnavailableError","reason":"cli-unauthenticated","requirement":"Run gh auth login."}"#;
        assert_eq!(readable_error(signed_out), "Run gh auth login.");
        let operation =
            r#"{"_tag":"PullRequestOperationError","operation":"merge","detail":"Not mergeable"}"#;
        assert_eq!(readable_error(operation), "Not mergeable");
        assert_eq!(readable_error("connection closed"), "connection closed");
    }
}
