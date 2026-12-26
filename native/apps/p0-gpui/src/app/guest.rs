//! The owner's side of a guest link (`GuestShareControls.tsx`): the "Share with guest" dialog, the
//! header's status with Stop sharing, and the guest's messages waiting at the end of the feed.
//! The guest's own page is the web app's, served by the server.

use std::collections::HashSet;
use std::time::Duration;

use chrono::{DateTime, Utc};
use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, ClipboardItem, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, Styled as _, Task, Window, div, px, relative,
};
use p0_client::{ClientError, EnvKey, attachments::StaticFetchError};
use p0_protocol::{
    DispatchMode, GuestMessageStatus, OrchestrationCommand, ThreadGuestMessage, ThreadGuestShare,
};
use p0_theme as tokens;
use uuid::Uuid;

use super::P0App;
use super::hero::dialog_card;
use super::threads::Dialog;
use crate::settings::ui;
use crate::theme::AppPalette;

pub(crate) struct GuestShareDialog {
    env: EnvKey,
    remote_relay: Option<p0_protocol::SelfRelayStatus>,
    thread_id: String,
    state: CreateState,
    /// Whether the server serves the page a guest opens; unknown until it answers.
    page_served: Option<bool>,
    copied: bool,
}

enum CreateState {
    Idle,
    Creating,
    Created(String),
    Failed(String),
}

#[derive(Default)]
pub(crate) struct GuestUi {
    /// Guest messages being sent or dismissed.
    pub(crate) busy: HashSet<String>,
    /// Threads whose link is being closed.
    closing: HashSet<String>,
    /// Repaints when the shown link runs out.
    expiry: Option<(DateTime<Utc>, Task<()>)>,
}

/// The web's `GuestShareCreateError` sentences.
fn create_error(err: &ClientError) -> Option<&'static str> {
    let ClientError::Rpc {
        error: Some(error), ..
    } = err
    else {
        return None;
    };
    Some(match error["reason"].as_str()? {
        "disabled" => "Guest links are off. Turn them on in Settings > Sharing & access.",
        "public_origin_unavailable" => "Guest links need a public HTTPS origin.",
        "thread_unavailable" => "This thread cannot be shared.",
        "read_failed" => "Failed to read the shared thread.",
        "changed" => "The guest link changed while it was being created.",
        _ => return None,
    })
}

fn expired(share: &ThreadGuestShare, now: DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc3339(&share.expires_at).is_ok_and(|at| at <= now)
}

impl P0App {
    /// The web's `canShareWithGuestAtom`: the Guest links beta is on. The desktop session this
    /// app signs in with holds every permission.
    pub(crate) fn can_share_with_guest(&self) -> bool {
        self.can_share_with_guest_in(&self.selected_env)
    }

    pub(crate) fn can_share_with_guest_in(&self, env: &EnvKey) -> bool {
        self.bridge
            .read_settings(env, |s| s["guestSharingEnabled"].as_bool() == Some(true))
            == Some(true)
    }

    /// The share on the thread the chat shows, if that is `thread_id`.
    fn shown_share(&self, thread_id: &str) -> Option<&ThreadGuestShare> {
        self.thread
            .projection
            .as_ref()
            .filter(|p| p.thread.id == thread_id)?
            .thread
            .guest_share
            .as_deref()
    }

    /// Whether the thread has guest messages the owner has not answered, which the server
    /// requires before a new link replaces the old one.
    fn has_waiting_guest(&self, env: &EnvKey, thread_id: &str) -> bool {
        self.shell_of(env)
            .thread_by_id(thread_id)
            .is_some_and(|t| t.pending_guest_message_count > 0)
    }

    pub(crate) fn open_guest_share(
        &mut self,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_guest_share_in(self.selected_env.clone(), thread_id, window, cx);
    }

    pub(crate) fn open_guest_share_in(
        &mut self,
        env: EnvKey,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.palette = None;
        self.dialog = Some(Dialog::GuestShare(Box::new(GuestShareDialog {
            env: env.clone(),
            remote_relay: None,
            thread_id: thread_id.clone(),
            state: CreateState::Idle,
            page_served: None,
            copied: false,
        })));
        // Nothing here takes the keyboard, and Esc must still reach the dialog.
        window.focus(&self.focus, cx);
        let relay = if env.is_local() {
            self.bridge.refresh_relay();
            None
        } else {
            Some(self.bridge.call_in(
                &env,
                |client| async move { client.relay_status(None).await },
            ))
        };
        let page = self.bridge.fetch_static_text(&env, "/guest");
        cx.spawn(async move |this, cx| {
            let served = match page.await {
                Ok(_) => Some(true),
                Err(StaticFetchError::Status(_)) => Some(false),
                Err(StaticFetchError::Transport(_)) => None,
            };
            let remote_relay = match relay {
                Some(relay) => relay.await.ok(),
                None => None,
            };
            let _ = this.update(cx, |this, cx| {
                if let Some(Dialog::GuestShare(dialog)) = &mut this.dialog
                    && dialog.env == env
                    && dialog.thread_id == thread_id
                {
                    dialog.page_served = served;
                    dialog.remote_relay = remote_relay;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn create_guest_link(&mut self, cx: &mut Context<Self>) {
        let Some(Dialog::GuestShare(dialog)) = &mut self.dialog else {
            return;
        };
        if matches!(dialog.state, CreateState::Creating) {
            return;
        }
        dialog.state = CreateState::Creating;
        let thread_id = dialog.thread_id.clone();
        let env = dialog.env.clone();
        let request = self.bridge.call_in(&env, {
            let thread_id = thread_id.clone();
            move |client| async move { client.create_guest_share(&thread_id).await }
        });
        cx.spawn(async move |this, cx| {
            let result = request.await;
            let _ = this.update(cx, |this, cx| {
                let state = match result {
                    Ok(created) => CreateState::Created(created.url),
                    Err(err) => CreateState::Failed(create_error(&err).map_or_else(
                        || this.tr("Could not create a guest link."),
                        |known| this.tr(known),
                    )),
                };
                if let Some(Dialog::GuestShare(dialog)) = &mut this.dialog
                    && dialog.env == env
                    && dialog.thread_id == thread_id
                {
                    dialog.state = state;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    /// What stands between this thread and a link a guest can open, in the order to fix it.
    /// The second value stops Create link.
    fn guest_share_blockers(&self, dialog: &GuestShareDialog) -> (Vec<(String, bool)>, bool) {
        let mut notes = Vec::new();
        let local_relay = self.bridge.relay();
        let relay = if dialog.env.is_local() {
            local_relay.status.as_ref()
        } else {
            dialog.remote_relay.as_ref()
        };
        match relay {
            Some(status) if status.public_origin.is_none() => {
                notes.push((self.tr("Guest links need a public HTTPS origin."), true));
            }
            Some(status) if status.linked && !status.connected => notes.push((
                self.tr("The relay is reconnecting. Guests can open a link once it is connected."),
                false,
            )),
            Some(status) if status.linked && status.certificate != "ready" => notes.push((
                self.tr(
                    "The relay has no certificate yet. Guests can open a link once it has one.",
                ),
                false,
            )),
            Some(_) => {}
            // The server says for itself whether it has somewhere to point a link.
            None => {}
        }
        if self.has_waiting_guest(&dialog.env, &dialog.thread_id) {
            notes.push((
                self.tr("Answer or dismiss waiting guest messages before replacing this link."),
                true,
            ));
        }
        if dialog.page_served == Some(false) {
            notes.push((
                self.tr("This server has no web app, so a guest would see an error. Build it with `vp run --filter p0 build` and restart."),
                false,
            ));
        }
        let blocked = notes.iter().any(|(_, blocks)| *blocks);
        (notes, blocked)
    }

    pub(super) fn render_guest_dialog(
        &self,
        dialog: &GuestShareDialog,
        interactive: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let needs_origin = dialog.env.is_local()
            && self
                .bridge
                .relay()
                .status
                .is_some_and(|s| s.public_origin.is_none());
        // Once a link is made, what would stop making another is not news.
        let (notes, blocked) = if matches!(dialog.state, CreateState::Created(_)) {
            (Vec::new(), false)
        } else {
            self.guest_share_blockers(dialog)
        };
        let mut card = dialog_card(palette, 512.0, self.motion.dialog)
            .child(
                div()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.text("Share with guest")),
            )
            .child(ui::text_sm(div()).text_color(palette.muted_foreground).child(
                self.text("The guest sees the thread as you do, including command output and the agent's reasoning. Each message they send waits for you."),
            ));

        card = match &dialog.state {
            CreateState::Created(url) => {
                let copy = url.clone();
                card.child(
                    div()
                        .flex()
                        .items_start()
                        .gap(px(8.0))
                        .child(
                            ui::text_sm(div())
                                .flex_1()
                                .min_w_0()
                                .px(px(10.0))
                                .py(px(6.0))
                                .rounded(px(tokens::CONTROL_RADIUS))
                                .border_1()
                                .border_color(palette.input)
                                .font_family(crate::theme::mono_family())
                                .child(SharedString::from(url.clone())),
                        )
                        .child(
                            ui::icon_label_button(
                                palette,
                                "guest-copy",
                                if dialog.copied { "check" } else { "copy" },
                                self.text(if dialog.copied { "Copied" } else { "Copy" }),
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()));
                                    if let Some(Dialog::GuestShare(dialog)) = &mut this.dialog {
                                        dialog.copied = true;
                                    }
                                    cx.notify();
                                },
                            )),
                        ),
                )
            }
            _ => card.child(
                ui::text_sm(div())
                    .text_color(palette.muted_foreground)
                    .child(self.text(
                        if dialog.env == self.selected_env
                            && self.shown_share(&dialog.thread_id).is_some()
                        {
                            "A new link ends the current one."
                        } else {
                            "The link works once and expires in 24 hours."
                        },
                    )),
            ),
        };
        for (note, blocks) in notes {
            let color = if blocks {
                palette.error
            } else {
                palette.warning
            };
            card = card.child(ui::note(palette, note).text_color(color));
        }
        if needs_origin && !matches!(dialog.state, CreateState::Created(_)) {
            card = card.child(
                div()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap(px(8.0))
                    .child(ui::note(
                        palette,
                        self.text("Link a self-hosted relay in Settings → Sharing & access."),
                    ))
                    .child(
                        ui::button(palette, "guest-open-relay", self.text("Open settings"))
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.open_relay_settings(window, cx)
                            })),
                    ),
            );
        }
        if let CreateState::Failed(message) = &dialog.state {
            card = card.child(ui::note(palette, message.clone()).text_color(palette.error));
        }

        let creating = matches!(dialog.state, CreateState::Creating);
        let footer = div().flex().justify_end().gap(px(8.0));
        let footer = if matches!(dialog.state, CreateState::Created(_)) {
            footer.child(
                Button::new("guest-done")
                    .label(self.text("Done"))
                    .h(px(28.0))
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
            )
        } else {
            footer
                .child(
                    ui::button(palette, "guest-cancel", self.text("Cancel"))
                        .disabled(creating)
                        .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
                )
                .child(
                    Button::new("guest-create")
                        .label(self.text(if creating {
                            "Creating..."
                        } else {
                            "Create link"
                        }))
                        .h(px(28.0))
                        .primary()
                        .disabled(creating || blocked)
                        .on_click(cx.listener(|this, _, _, cx| this.create_guest_link(cx))),
                )
        };
        self.dialog_overlay(card.child(footer), interactive, palette, cx)
    }

    /// Sharing & access with the relay section open.
    pub(crate) fn open_relay_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_dialog(window, cx);
        self.open_settings("/settings/access", cx);
        self.unfold_relay_section(window, cx);
    }

    fn close_guest_share(&mut self, thread_id: String, cx: &mut Context<Self>) {
        if !self.guest.closing.insert(thread_id.clone()) {
            return;
        }
        let command = OrchestrationCommand::GuestShareClose {
            command_id: Uuid::new_v4().to_string(),
            thread_id: thread_id.clone(),
        };
        self.run_guest_command("Stop sharing", command, cx, move |this| {
            this.guest.closing.remove(&thread_id);
        });
    }

    /// Send runs the guest's text as a normal turn; the server supplies the text.
    fn resolve_guest_message(&mut self, message_id: String, send: bool, cx: &mut Context<Self>) {
        let Some(thread_id) = self.thread.thread_id.clone() else {
            return;
        };
        if !self.guest.busy.insert(message_id.clone()) {
            return;
        }
        let command_id = Uuid::new_v4().to_string();
        let command = if send {
            OrchestrationCommand::MessageDispatch {
                created_by: "user".to_owned(),
                creation_source: "web".to_owned(),
                message_id: command_id.clone(),
                command_id,
                thread_id,
                text: String::new(),
                attachments: Vec::new(),
                model_selection: None,
                dispatch_mode: DispatchMode::QueueAfterActive,
                guest_message_id: Some(message_id.clone()),
            }
        } else {
            OrchestrationCommand::GuestMessageDismiss {
                command_id,
                thread_id,
                guest_message_id: message_id.clone(),
            }
        };
        self.run_guest_command(
            if send { "Send" } else { "Dismiss" },
            command,
            cx,
            move |this| {
                this.guest.busy.remove(&message_id);
            },
        );
    }

    fn run_guest_command(
        &mut self,
        label: &'static str,
        command: OrchestrationCommand,
        cx: &mut Context<Self>,
        done: impl FnOnce(&mut Self) + 'static,
    ) {
        let request = self
            .bridge
            .call_in(&self.selected_env, move |client| async move {
                client.dispatch_command(&command).await
            });
        cx.spawn(async move |this, cx| {
            let result = request.await;
            let _ = this.update(cx, |this, cx| {
                done(this);
                if let Err(err) = result {
                    let said = super::readable_rpc_error(&err.to_string());
                    let label = this.tr(label);
                    this.bridge.set_notice(format!("{label}: {said}"));
                }
                this.sync_feed(cx);
                cx.notify();
            });
        })
        .detach();
        self.sync_feed(cx);
        cx.notify();
    }

    /// Wakes the header when the shown link runs out; nothing else would repaint it then.
    pub(super) fn sync_guest_expiry(&mut self, cx: &mut Context<Self>) {
        let share = self
            .thread
            .projection
            .as_ref()
            .and_then(|p| p.thread.guest_share.as_deref());
        let Some(Ok(at)) = share.map(|s| DateTime::parse_from_rfc3339(&s.expires_at)) else {
            return;
        };
        let at = at.with_timezone(&Utc);
        let Ok(left) = (at - Utc::now()).to_std() else {
            return;
        };
        if self
            .guest
            .expiry
            .as_ref()
            .is_some_and(|(set, _)| *set == at)
        {
            return;
        }
        let task = cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(left + Duration::from_millis(100))
                .await;
            let _ = this.update(cx, |_, cx| cx.notify());
        });
        self.guest.expiry = Some((at, task));
    }

    /// The header's "Guest link active" with Stop sharing, for a shared thread.
    pub(super) fn render_guest_indicator(
        &self,
        thread_id: &str,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let share = self.shown_share(thread_id)?;
        let status = if expired(share, Utc::now()) {
            self.tr("Guest link expired")
        } else {
            match &share.guest_name {
                Some(name) => self
                    .i18n
                    .tr_format("{guestName} is a guest", &[("guestName", name)]),
                None => self.tr("Guest link active"),
            }
        };
        let closing = self.guest.closing.contains(thread_id);
        let id = thread_id.to_owned();
        Some(
            ui::text_xs(div())
                .flex_none()
                .flex()
                .items_center()
                .gap(px(4.0))
                .text_color(palette.muted_foreground)
                // The title row moves the window; a press here must not.
                .on_mouse_down(gpui_kit::MouseButton::Left, |_, _, cx| {
                    cx.stop_propagation()
                })
                .child(ui::icon("user", 14.0, palette.muted_foreground))
                .child(
                    div()
                        .max_w(px(200.0))
                        .truncate()
                        .child(SharedString::from(status)),
                )
                .child(
                    ui::ghost_label_button(palette, "guest-stop", self.text("Stop sharing"))
                        .disabled(closing)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.close_guest_share(id.clone(), cx)
                        })),
                )
                .into_any_element(),
        )
    }

    /// One waiting message with Dismiss and Send under it.
    pub(crate) fn render_guest_pending(
        &mut self,
        message_id: &str,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(share) = self
            .thread
            .projection
            .as_ref()
            .and_then(|p| p.thread.guest_share.as_ref())
        else {
            return div().into_any_element();
        };
        let name = share.guest_name.clone().unwrap_or_else(|| self.tr("Guest"));
        let Some(message) = share
            .messages
            .iter()
            .find(|m| m.id == message_id && m.status == GuestMessageStatus::Pending)
            .cloned()
        else {
            return div().into_any_element();
        };
        let ThreadGuestMessage {
            text, attachments, ..
        } = message;
        let busy = self.guest.busy.contains(message_id);
        let mut bubble = div()
            .max_w(relative(0.8))
            .min_w_0()
            .p(px(12.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .rounded(px(tokens::RADIUS_X2XL))
            .border_1()
            .border_dashed()
            .border_color(palette.guest.opacity(0.5));
        if !attachments.is_empty() {
            let key = format!("guest-{message_id}");
            bubble = bubble.child(self.render_user_attachments(&key, &attachments, palette, cx));
        }
        if !text.is_empty() {
            // Shown as typed: a guest's Markdown is not rendered before the owner sends it.
            bubble = bubble.child(ui::text_sm(div()).child(SharedString::from(text)));
        }
        let (send_id, dismiss_id) = (message_id.to_owned(), message_id.to_owned());
        div()
            .w_full()
            .flex()
            .flex_col()
            .items_end()
            .gap(px(4.0))
            .child(
                ui::text_xs(div())
                    .pr(px(4.0))
                    .text_color(palette.guest_foreground)
                    .child(SharedString::from(name)),
            )
            .child(bubble)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .pr(px(4.0))
                    .child(
                        ui::ghost_label_button(
                            palette,
                            SharedString::from(format!("guest-dismiss-{message_id}")),
                            self.text("Dismiss"),
                        )
                        .when(busy, |b| b.disabled(true))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.resolve_guest_message(dismiss_id.clone(), false, cx)
                        })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("guest-send-{message_id}")))
                            .label(self.text("Send"))
                            .h(px(24.0))
                            .primary()
                            .disabled(busy)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.resolve_guest_message(send_id.clone(), true, cx)
                            })),
                    ),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_refusal_reads_as_on_the_web() {
        let refused = |reason: &str| ClientError::Rpc {
            message: "x".to_owned(),
            error: Some(json!({ "_tag": "GuestShareCreateError", "reason": reason })),
        };
        assert_eq!(
            create_error(&refused("public_origin_unavailable")),
            Some("Guest links need a public HTTPS origin.")
        );
        assert_eq!(create_error(&refused("later")), None);
        assert_eq!(create_error(&ClientError::Timeout), None);
    }

    #[test]
    fn a_link_runs_out_at_its_expiry() {
        let share: ThreadGuestShare = serde_json::from_value(json!({
            "id": "s", "host": "h", "expiresAt": "2026-01-02T00:00:00.000Z",
        }))
        .unwrap();
        let at = |t: &str| DateTime::parse_from_rfc3339(t).unwrap().with_timezone(&Utc);
        assert!(!expired(&share, at("2026-01-01T23:59:59Z")));
        assert!(expired(&share, at("2026-01-02T00:00:00Z")));
    }
}
