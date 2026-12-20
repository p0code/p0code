//! Reading a thread of a linked environment through this one, as the web's
//! `_chat.linked.$viaEnvironmentId.$linkedEnvironmentId.$linkedThreadId` route: the feed every
//! thread uses, no composer, and a bar saying which machine is read. Also how thread links, task
//! cards and workflow steps resolve to a thread here, a linked one, or nothing.

use gpui_kit::component::message_scroller::MessageScroller;
use gpui_kit::component::{IconName, Sizable as _};
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, StyleRefinement, Styled as _, Window, div, px,
    svg,
};
use p0_client::{LinkedFailure, LinkedStreamState};
use p0_i18n::Catalog;
use p0_theme as tokens;

use super::{P0App, View};
use crate::composer::ComposerColors;
use crate::markdown::{MdBlock, ThreadLinkLook, show_thread_links};
use crate::settings::ui;
use crate::theme::AppPalette;
use crate::thread_links::{Resolved, ThreadLink, parse_thread_link, resolve};

/// A linked environment's thread being read. Two targets are the same thread whatever they are
/// called.
#[derive(Debug, Clone)]
pub(crate) struct LinkedTarget {
    pub environment_id: String,
    pub thread_id: String,
    /// What to call the environment and the thread until it answers.
    pub label: String,
    pub title: Option<String>,
}

impl PartialEq for LinkedTarget {
    fn eq(&self, other: &Self) -> bool {
        self.environment_id == other.environment_id && self.thread_id == other.thread_id
    }
}

impl Eq for LinkedTarget {}

/// A failed read in the user's words: `linkedThreadFailure` in `packages/client-runtime`.
fn failure_copy(
    i18n: &Catalog,
    failure: &LinkedFailure,
    via: &str,
    label: &str,
) -> (String, String) {
    let label = failure.label.as_deref().unwrap_or(label);
    let both = [("via", via), ("label", label)];
    let text = |english: &str| i18n.tr_format(english, &both);
    let said = failure.message.clone();
    match failure.reason.as_str() {
        // An environment from before this read answers with an unknown method.
        "" => (
            text("Could not read this thread through {via}"),
            if said.is_empty() {
                text("{via} may need an update before it can read linked threads.")
            } else {
                said
            },
        ),
        "disabled" => (
            text("Linked environments is off on {via}"),
            text(
                "Turn it on in {via}'s Settings → Sharing & access to read threads on the machines it links to.",
            ),
        ),
        "unknown_link" => (
            text("{via} is no longer linked to {label}"),
            text("Link it again in {via}'s Settings → Connections to read its threads from here."),
        ),
        "expired" => (
            text("The link from {via} to {label} expired"),
            text("Link it again in {via}'s Settings → Connections with a new pairing code."),
        ),
        "rejected" => (text("{label} refused the read"), said),
        "thread_not_found" => (
            text("This thread is no longer on {label}"),
            text("It may have been deleted there."),
        ),
        "incompatible" => (text("{label} needs an update"), said),
        _ => (text("{label} is not answering {via}"), said),
    }
}

impl P0App {
    /// Whether the chat pane is a linked environment's thread, which takes nothing from here.
    pub(crate) fn reading_linked(&self) -> bool {
        let chat_pane = match self.view {
            View::Chat => true,
            View::Page(_) | View::Project => false,
            // A modal draws over whatever was there.
            View::Settings(_) | View::Usage => self.pages.behind.is_none(),
        };
        self.linked.is_some() && chat_pane
    }

    fn local_environment(&self) -> Option<String> {
        Some(
            self.bridge
                .server_config()?
                .environment
                .environment_id
                .clone(),
        )
    }

    /// What this environment calls itself in "On {label} via {via}".
    fn via_label(&self) -> String {
        self.bridge.server_config().map_or_else(
            || self.i18n.tr("this environment").to_owned(),
            |c| c.environment.label.clone(),
        )
    }

    /// The name of a linked environment, while this one offers links.
    fn linked_name(&self, environment_id: &str) -> Option<String> {
        let offers = self.server_capability("peerLinks")
            && self.bridge.server_settings().is_some_and(|s| {
                s.get("linkedEnvironmentsEnabled")
                    .and_then(serde_json::Value::as_bool)
                    == Some(true)
            });
        if !offers {
            return None;
        }
        let name = self.bridge.peer_link_names().and_then(|names| {
            names
                .into_iter()
                .find(|n| n.environment_id == environment_id)
        });
        if name.is_none() {
            self.bridge.want_peer_link_names();
        }
        name.map(|n| n.label)
    }

    pub(crate) fn resolve_thread(&self, link: &ThreadLink) -> Resolved {
        resolve(
            link,
            self.local_environment().as_deref(),
            |id| {
                self.shell
                    .thread_by_id(id)
                    .is_some_and(super::flow::is_live)
            },
            |environment| self.linked_name(environment),
        )
    }

    /// How a task or step on `environment_id` opens from here, if it can.
    pub(crate) fn resolve_remote_thread(
        &self,
        environment_id: &str,
        thread_id: &str,
    ) -> Option<Resolved> {
        let resolved = self.resolve_thread(&ThreadLink {
            environment_id: Some(environment_id.to_owned()),
            thread_id: thread_id.to_owned(),
        });
        matches!(resolved, Resolved::Local { .. } | Resolved::Linked { .. }).then_some(resolved)
    }

    /// Opens where `resolve_thread` said; `title` is what is known of a linked one.
    pub(crate) fn open_resolved(
        &mut self,
        resolved: Resolved,
        title: Option<String>,
        cx: &mut Context<Self>,
    ) {
        match resolved {
            Resolved::Local { thread_id } => self.open_thread(thread_id, cx),
            Resolved::Linked {
                environment_id,
                thread_id,
                label,
            } => self.open_linked(
                LinkedTarget {
                    environment_id,
                    thread_id,
                    label,
                    title,
                },
                cx,
            ),
            Resolved::Missing | Resolved::Elsewhere => {}
        }
    }

    pub(crate) fn open_thread_link(&mut self, href: &str, cx: &mut Context<Self>) {
        // A linked thread's own links name threads this client cannot place.
        if self.reading_linked() {
            return;
        }
        if let Some(link) = parse_thread_link(href) {
            let resolved = self.resolve_thread(&link);
            self.open_resolved(resolved, None, cx);
        }
    }

    /// A link from outside the window (a launch argument). False while the thread is not known
    /// yet, so the caller can ask again as the lists arrive.
    pub(crate) fn open_outside_link(&mut self, href: &str, cx: &mut Context<Self>) -> bool {
        let Some(link) = parse_thread_link(href) else {
            return true;
        };
        let resolved = self.resolve_thread(&link);
        if matches!(resolved, Resolved::Local { .. } | Resolved::Linked { .. }) {
            self.open_resolved(resolved, None, cx);
            true
        } else {
            false
        }
    }

    pub(crate) fn open_linked(&mut self, target: LinkedTarget, cx: &mut Context<Self>) {
        self.view = View::Chat;
        self.dialog = None;
        self.palette = None;
        let reading = self.linked.as_ref() == Some(&target)
            && self.bridge.linked_state() == LinkedStreamState::Reading;
        if reading {
            cx.notify();
            return;
        }
        self.sync_workspace_environment(&p0_client::EnvKey::Local);
        self.selected_thread_id = None;
        self.selected_env = p0_client::EnvKey::Local;
        self.selected_project_id = None;
        self.draft_project_id = None;
        self.leave_draft();
        self.visit_pending = None;
        self.selected_model = None;
        self.selected_runtime_mode = None;
        self.model_picker.open = false;
        self.details_popover = false;
        self.expanded_items.clear();
        self.bridge
            .select_linked_thread(target.environment_id.clone(), target.thread_id.clone());
        self.linked = Some(target);
        self.thread = self.bridge.thread_state();
        // Opening the same thread again starts its read over, which the feed must see.
        self.feed.forget_thread();
        self.sync_feed(cx);
        cx.notify();
    }

    /// What a thread link reads as where it is written, and whether it opens.
    fn thread_link_look(&self, href: &str) -> ThreadLinkLook {
        let closed = |label: &str| ThreadLinkLook {
            label: self.i18n.tr(label).to_owned(),
            open: false,
        };
        let Some(link) = parse_thread_link(href) else {
            return closed("Thread no longer available");
        };
        if self.reading_linked() {
            return closed(match link.environment_id {
                Some(_) => "Thread on another machine",
                None => "Thread no longer available",
            });
        }
        match self.resolve_thread(&link) {
            Resolved::Local { thread_id } => ThreadLinkLook {
                label: self
                    .shell
                    .thread_by_id(&thread_id)
                    .map(|t| t.title.trim().to_owned())
                    .filter(|title| !title.is_empty())
                    .unwrap_or_else(|| self.i18n.tr("Thread").to_owned()),
                open: true,
            },
            Resolved::Linked { label, .. } => ThreadLinkLook {
                label: self
                    .i18n
                    .tr_format("Thread on {label}", &[("label", &label)]),
                open: true,
            },
            Resolved::Missing => closed("Thread no longer available"),
            Resolved::Elsewhere => closed("Thread on another machine"),
        }
    }

    pub(crate) fn thread_link_blocks(&self, blocks: &[MdBlock]) -> Option<Vec<MdBlock>> {
        show_thread_links(blocks, &|href| self.thread_link_look(href))
    }

    /// The tooltip of a link that reads a thread of a linked environment.
    pub(crate) fn thread_link_hint(&self, href: &str) -> Option<String> {
        match self.resolve_thread(&parse_thread_link(href)?) {
            Resolved::Linked { label, .. } => Some(
                self.i18n
                    .tr_format("Read the thread on {label}", &[("label", &label)]),
            ),
            _ => None,
        }
    }

    /// "Load earlier turns", above the first row of a linked thread read as a window.
    pub(crate) fn render_load_earlier(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.reading_linked() || self.thread.history_cursor.is_none() {
            return None;
        }
        let loading = self.thread.history_loading;
        let label = self.i18n.tr(if loading {
            "Loading earlier turns…"
        } else {
            "Load earlier turns"
        });
        let rule = || div().h(px(1.0)).flex_1().bg(palette.border.opacity(0.7));
        let hover = palette.foreground;
        let mut button = div()
            .id("linked-load-earlier")
            .w_full()
            .flex()
            .items_center()
            .gap(px(12.0))
            .py(px(6.0))
            .text_size(px(tokens::TEXT_XS.size))
            .text_color(palette.muted_foreground)
            .child(rule())
            .child(SharedString::from(label.to_owned()))
            .child(rule());
        if !loading {
            button = button
                .cursor_pointer()
                .hover(move |s| s.text_color(hover))
                .on_click(cx.listener(|this, _, _, _| this.bridge.load_earlier_linked()));
        }
        let mut out = div().w_full().pb(px(8.0)).flex().flex_col().child(button);
        if self.thread.history_failed {
            out = out.child(
                div()
                    .text_center()
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(palette.error)
                    .child(SharedString::from(
                        self.i18n
                            .tr("Could not load earlier turns. Try again.")
                            .to_owned(),
                    )),
            );
        }
        Some(out.into_any_element())
    }

    fn linked_alert(
        &self,
        failure: &LinkedFailure,
        label: &str,
        kept: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (title, mut detail) = failure_copy(&self.i18n, failure, &self.via_label(), label);
        if kept {
            detail = format!("{detail} {}", self.i18n.tr("Showing what was read before."));
        }
        // Without a thread to show the failure is the page; with one it is a warning over it.
        let (color, surface) = if kept {
            (palette.warning, palette.warning_surface)
        } else {
            (palette.error, palette.error_surface)
        };
        let mut alert = ui::callout(color, surface)
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .child(SharedString::from(title)),
            )
            .child(SharedString::from(detail.trim().to_owned()));
        if failure.retryable {
            alert = alert.child(
                div().flex().pt(px(4.0)).child(
                    ui::button(
                        palette,
                        "linked-retry",
                        SharedString::from(self.i18n.tr("Try again").to_owned()),
                    )
                    .on_click(cx.listener(|this, _, _, _| this.bridge.retry_linked())),
                ),
            );
        }
        alert.into_any_element()
    }

    pub(super) fn render_linked(
        &mut self,
        palette: AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(target) = self.linked.clone() else {
            return div().into_any_element();
        };
        let failure = match self.bridge.linked_state() {
            LinkedStreamState::Reading => None,
            LinkedStreamState::Failed(failure) => Some(failure),
        };
        let label = target.label.as_str();
        let title = self
            .thread
            .projection
            .as_ref()
            .map(|p| p.thread.title.clone())
            .filter(|t| !t.trim().is_empty())
            .or_else(|| target.title.clone())
            .unwrap_or_else(|| {
                self.i18n
                    .tr_format("Thread on {label}", &[("label", label)])
            });

        let sidebar_hidden = self.sidebar_width() <= 0.0;
        let mut header = div()
            .id("linked-header")
            .relative()
            .w_full()
            .flex_none()
            .h(px(tokens::WORKSPACE_TOPBAR_HEIGHT))
            .flex()
            .items_center()
            .pl(px(if sidebar_hidden {
                self.titlebar_inset(window)
            } else {
                20.0
            }))
            .pr(px(tokens::WORKSPACE_GUTTER));
        if sidebar_hidden {
            header = header.child(self.render_titlebar_controls(&palette, window, cx));
        }
        let header = self.drag_region(header, cx).child(
            div()
                .min_w_0()
                .truncate()
                .text_size(px(tokens::TEXT_SM.size))
                .line_height(px(tokens::TEXT_SM.line_height))
                .font_weight(FontWeight::MEDIUM)
                .child(SharedString::from(title)),
        );

        let (left, lane) = self.lane(window);
        let in_lane = |child: AnyElement| {
            div()
                .w_full()
                .flex_none()
                .pl(px(left))
                .child(div().w(px(lane)).child(child))
        };
        let read = self.thread.projection.is_some();
        let body = if read {
            let main = f32::from(window.viewport_size().width) - self.sidebar_width();
            let off_center = main / 2.0 - (left + lane / 2.0);
            let view = cx.entity();
            let scroll_label = SharedString::from(self.i18n.tr("Scroll to end").to_owned());
            MessageScroller::new(
                "linked-feed",
                self.feed.state.clone(),
                move |ix, window, cx| {
                    view.update(cx, |this, cx| this.render_feed_row(ix, palette, window, cx))
                },
            )
            .with_jump_button_label(scroll_label.clone())
            .with_jump_button_renderer(move |button| {
                button
                    .label(scroll_label)
                    .icon(IconName::ChevronDown)
                    .xsmall()
            })
            .with_jump_button_style(StyleRefinement::default().mr(px(off_center * 2.0)))
            .with_row_style(
                StyleRefinement::default()
                    .pl(px(0.0))
                    .pr(px(0.0))
                    .pb(px(0.0)),
            )
            .with_list_style(
                StyleRefinement::default()
                    .pt(px(crate::feed::TOP_PADDING))
                    .pb(px(0.0)),
            )
            .size_full()
            .into_any_element()
        } else {
            let content = match &failure {
                Some(failure) => self.linked_alert(failure, label, false, &palette, cx),
                None => div()
                    .text_sm()
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(self.i18n.tr_format(
                        "Reading from {_gt_value_1}…",
                        &[("_gt_value_1", label)],
                    )))
                    .into_any_element(),
            };
            div()
                .size_full()
                .pt(px(12.0))
                .child(in_lane(content))
                .into_any_element()
        };

        let alert = failure
            .as_ref()
            .filter(|_| read)
            .map(|failure| self.linked_alert(failure, label, true, &palette, cx));
        let status = if self.thread.active_run_id().is_some() {
            "On {label} via {via} · Working"
        } else {
            "On {label} via {via}"
        };
        let status = self
            .i18n
            .tr_format(status, &[("label", label), ("via", &self.via_label())]);
        let colors = ComposerColors::new(&palette);
        // Where the composer would be: the thread takes no messages from here.
        let bar = div()
            .w_full()
            .min_h(px(48.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .pl(px(20.0))
            .pr(px(12.0))
            .py(px(8.0))
            .rounded(px(tokens::RADIUS_X2XL))
            .bg(colors.surface)
            .border_1()
            .border_color(colors.outline)
            .text_sm()
            .child(
                svg()
                    .path("icons/eye.svg")
                    .flex_none()
                    .size(px(16.0))
                    .text_color(palette.muted_foreground),
            )
            .child(
                div()
                    .flex_none()
                    .font_weight(FontWeight::MEDIUM)
                    .child(SharedString::from(self.i18n.tr("Read-only").to_owned())),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(status)),
            )
            .child(self.connect_to_interact(&target, &palette, cx))
            .into_any_element();

        let mut pane = div()
            .relative()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(palette.background)
            .child(header)
            .child(div().flex_1().min_h_0().w_full().child(body));
        if let Some(alert) = alert {
            pane = pane.child(in_lane(alert).pb(px(8.0)));
        }
        pane.child(in_lane(bar).pt(px(8.0)).pb(px(20.0)))
            .into_any_element()
    }
}

impl P0App {
    /// The web's "Connect to interact": a paired environment opens this thread for real; one
    /// that is not paired asks for its pairing code first, in Settings > Environments.
    fn connect_to_interact(
        &self,
        target: &LinkedTarget,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        let paired = self
            .bridge
            .remote_environments()
            .into_iter()
            .find(|view| view.id.as_str() == target.environment_id);
        let url = self
            .bridge
            .peer_links()
            .and_then(|links| {
                links
                    .into_iter()
                    .find(|link| link.environment_id == target.environment_id)
            })
            .and_then(|link| link.urls.first().cloned())
            .unwrap_or_default();
        let (id, thread_id, label) = (
            p0_client::EnvironmentId::new(target.environment_id.clone()),
            target.thread_id.clone(),
            target.label.clone(),
        );
        ui::button(
            palette,
            "linked-connect",
            self.i18n.tr("Connect to interact").to_owned(),
        )
        .on_click(cx.listener(move |this, _, window, cx| {
            if paired.as_ref().is_some_and(|view| view.enabled) {
                this.open_thread_in(p0_client::EnvKey::Remote(id.clone()), thread_id.clone(), cx);
            } else {
                this.open_settings("/settings/connections", cx);
                this.open_pair_with(id.clone(), label.clone(), url.clone(), window, cx);
            }
        }))
        .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failure(reason: &str, label: Option<&str>, message: &str) -> LinkedFailure {
        LinkedFailure {
            reason: reason.to_owned(),
            label: label.map(str::to_owned),
            message: message.to_owned(),
            retryable: false,
        }
    }

    #[test]
    fn failures_read_as_the_web_words_them() {
        let en = Catalog::for_locale("en");
        let copy = |f: LinkedFailure| failure_copy(&en, &f, "Laptop", "Box");
        assert_eq!(
            copy(failure("unreachable", Some("Studio"), "No answer.")),
            (
                "Studio is not answering Laptop".to_owned(),
                "No answer.".to_owned()
            )
        );
        assert_eq!(
            copy(failure("thread_not_found", None, "gone")),
            (
                "This thread is no longer on Box".to_owned(),
                "It may have been deleted there.".to_owned()
            )
        );
        assert_eq!(
            copy(failure("", None, "")),
            (
                "Could not read this thread through Laptop".to_owned(),
                "Laptop may need an update before it can read linked threads.".to_owned()
            )
        );
        // Every reason has its words in the catalogs, not only in English.
        let de = Catalog::for_locale("de");
        for reason in [
            "",
            "disabled",
            "unknown_link",
            "expired",
            "rejected",
            "unreachable",
            "thread_not_found",
            "incompatible",
        ] {
            let said = failure(reason, None, "");
            assert_ne!(
                failure_copy(&de, &said, "Laptop", "Box").0,
                failure_copy(&en, &said, "Laptop", "Box").0,
                "{reason}"
            );
        }
    }
}
