//! "Self-hosted relay", folded on Sharing & access and on Environments as the web has it
//! (`SelfRelaySettings.tsx`): status, linking with an account or an enrollment token, and
//! unlinking. The relay is the only way anything outside this machine reaches this server, so
//! guest links and agent sign-ins start here.

use std::time::Duration;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Subscription,
    Task, Window, div, px,
};
use p0_client::RelayCredential;
use p0_protocol::SelfRelayStatus;
use zeroize::Zeroizing;

use crate::a11y::Named as _;
use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The web's placeholder, an example rather than copy.
const RELAY_URL_PLACEHOLDER: &str = "https://relay.yourdomain.com";
/// The web asks again this often while the status is on screen.
const STATUS_INTERVAL: Duration = Duration::from_secs(5);
const INPUT_WIDTH: f32 = 360.0;

#[derive(Default)]
pub struct RelayUiState {
    /// Present while the section is unfolded.
    form: Option<RelayForm>,
    /// Link with an enrollment token instead of an account.
    advanced: bool,
    /// Reads the status again while something on screen shows it.
    poll: Option<Task<()>>,
}

struct RelayForm {
    url: Entity<InputState>,
    username: Entity<InputState>,
    password: Entity<InputState>,
    token: Entity<InputState>,
    _subs: Vec<Subscription>,
}

/// The web's `relayLinkErrorMessage`: the server's known sentences, and one for anything else.
pub(crate) fn link_error_message(message: &str) -> &'static str {
    const KNOWN: [&str; 4] = [
        "Wrong username or password",
        "The relay slug or public key is already linked to another environment.",
        "Enter an HTTPS relay URL (HTTP is allowed only on loopback).",
        "Could not reach the relay. Check the URL and your network connection.",
    ];
    KNOWN
        .into_iter()
        .find(|known| *known == message)
        .unwrap_or("Could not link the relay. Check your relay settings and try again.")
}

impl P0App {
    /// Starts or stops the status poll to match what is on screen; called on every render.
    pub(crate) fn sync_relay_poll(&mut self, wanted: bool, cx: &mut Context<Self>) {
        if !wanted {
            self.settings_ui.relay.poll = None;
            return;
        }
        if self.settings_ui.relay.poll.is_some() || !self.server_capability("selfRelay") {
            return;
        }
        let bridge = self.bridge.clone();
        self.settings_ui.relay.poll = Some(cx.spawn(async move |_, cx| {
            loop {
                bridge.refresh_relay();
                cx.background_executor().timer(STATUS_INTERVAL).await;
            }
        }));
    }

    fn toggle_relay_section(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings_ui.relay.form.take().is_some() {
            // Typed secrets go with the form.
            self.settings_ui.relay.advanced = false;
            self.bridge.clear_relay_error();
            cx.notify();
            return;
        }
        let mut subs = Vec::new();
        let mut input = |placeholder: String, masked: bool, this: &mut Self| {
            let state = cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(placeholder)
                    .masked(masked)
            });
            subs.push(cx.subscribe_in(
                &state,
                window,
                |this: &mut P0App, _, event: &InputEvent, window, cx| match event {
                    InputEvent::PressEnter { .. } => this.submit_relay_link(window, cx),
                    // The button follows what is typed.
                    InputEvent::Change => cx.notify(),
                    InputEvent::Blur => this.ask_typed_relay(cx),
                    InputEvent::Focus => {}
                },
            ));
            let _ = this;
            state
        };
        let url = input(RELAY_URL_PLACEHOLDER.to_owned(), false, self);
        let username = input(String::new(), false, self);
        let password = input(String::new(), true, self);
        let token = input(String::new(), true, self);
        self.settings_ui.relay.form = Some(RelayForm {
            url,
            username,
            password,
            token,
            _subs: subs,
        });
        self.bridge.set_relay_query(None);
        cx.notify();
    }

    /// Unfolds the section, for a "link a relay first" button elsewhere.
    pub(crate) fn unfold_relay_section(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings_ui.relay.form.is_none() {
            self.toggle_relay_section(window, cx);
        }
    }

    fn ask_typed_relay(&mut self, cx: &mut Context<Self>) {
        if let Some(form) = &self.settings_ui.relay.form {
            let url = form.url.read(cx).value().trim().to_owned();
            self.bridge
                .set_relay_query((!url.is_empty()).then_some(url));
        }
    }

    /// The typed relay and credential, once enough is filled in.
    fn relay_input(&self, cx: &Context<Self>) -> Option<(String, RelayCredential)> {
        let form = self.settings_ui.relay.form.as_ref()?;
        let read = |input: &Entity<InputState>| Zeroizing::new(input.read(cx).value().to_string());
        let url = form.url.read(cx).value().trim().to_owned();
        let credential = if self.settings_ui.relay.advanced {
            let token = read(&form.token);
            (!token.is_empty()).then_some(RelayCredential::Token(token))?
        } else {
            let username = form.username.read(cx).value().trim().to_owned();
            let password = read(&form.password);
            (!username.is_empty() && !password.is_empty())
                .then_some(RelayCredential::Account { username, password })?
        };
        (!url.is_empty()).then_some((url, credential))
    }

    /// Empties the secret fields, as the web does the moment a link is sent.
    fn clear_relay_secrets(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(form) = &self.settings_ui.relay.form {
            for input in [&form.password, &form.token] {
                input.update(cx, |state, cx| state.set_value("", window, cx));
            }
        }
    }

    fn submit_relay_link(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let linked = self.bridge.relay().status.is_some_and(|s| s.linked);
        let Some((url, credential)) = self.relay_input(cx).filter(|_| !linked) else {
            return;
        };
        if self.bridge.link_relay(url, credential) {
            self.clear_relay_secrets(window, cx);
        }
        cx.notify();
    }

    /// Nothing for a server without the relay.
    pub(crate) fn relay_section(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.server_capability("selfRelay") {
            return None;
        }
        let view = self.bridge.relay();
        let open = self.settings_ui.relay.form.is_some();
        let title = self.text("Self-hosted relay");
        let slug = view
            .status
            .as_ref()
            .filter(|s| s.linked)
            .and_then(|s| s.slug.clone());
        let header = div()
            .id("relay-fold")
            .button_named(title.clone())
            .w_full()
            .min_h(px(44.0))
            .px(px(16.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .cursor_pointer()
            .on_click(cx.listener(|this, _, window, cx| this.toggle_relay_section(window, cx)))
            .child(ui::icon(
                if open {
                    "chevron-down"
                } else {
                    "chevron-right"
                },
                16.0,
                palette.muted_foreground,
            ))
            .child(
                ui::text_sm(div())
                    .flex_none()
                    .font_weight(FontWeight::MEDIUM)
                    .child(title),
            )
            .children(slug.map(|slug| ui::note(palette, slug).min_w_0().truncate()));

        let mut rows = vec![header.into_any_element()];
        if open {
            rows.push(self.relay_intro(palette, view.status.as_ref(), cx));
            if let Some(error) = view.status_error {
                rows.push(
                    div()
                        .w_full()
                        .px(px(16.0))
                        .py(px(12.0))
                        .child(ui::note(palette, error).text_color(palette.error))
                        .into_any_element(),
                );
            }
            rows.push(match &view.status {
                None => ui::muted_row(palette, self.text("Loading…")),
                Some(status) if status.linked => {
                    self.relay_linked(palette, status, view.busy, view.error, cx)
                }
                Some(status) => self.relay_form(palette, status, view.busy, view.error, cx),
            });
        }
        Some(ui::group(palette, rows).flex_none().into_any_element())
    }

    fn relay_intro(
        &self,
        palette: &AppPalette,
        status: Option<&SelfRelayStatus>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let records = status.map(|s| s.caa_records.clone()).unwrap_or_default();
        let mut block = div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(ui::note(
                palette,
                self.text("Pin the ACME account with CAA to protect traffic from a relay without DNS control. A DNS operator can remove the pin; Certificate Transparency reveals issuance. Run your own relay to avoid a third party."),
            ));
        for (ix, record) in records.into_iter().enumerate() {
            let copied = record.clone();
            let key = format!("relay-caa-{ix}");
            let done = self.feed.copied.as_deref() == Some(key.as_str());
            let label = self.text(if done { "Copied" } else { "Copy" });
            block = block.child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(8.0))
                    .child(
                        ui::text_xs(div())
                            .flex_1()
                            .min_w_0()
                            .font_family(crate::theme::mono_family())
                            .child(SharedString::from(record)),
                    )
                    .child(
                        ui::ghost_label_button(palette, SharedString::from(key.clone()), label)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.copy_with_feedback(key.clone(), copied.clone(), cx);
                                cx.notify();
                            })),
                    ),
            );
        }
        block.into_any_element()
    }

    fn relay_linked(
        &self,
        palette: &AppPalette,
        status: &SelfRelayStatus,
        busy: bool,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = format!(
            "{} · {}",
            status.slug.as_deref().unwrap_or_default(),
            status.relay_url.as_deref().unwrap_or_default()
        );
        let connection = format!(
            "{} · {}: {}",
            self.text(if status.connected {
                "Connected"
            } else {
                "Reconnecting"
            }),
            self.text("Certificate"),
            status.certificate
        );
        let dot = if status.connected && status.certificate == "ready" {
            palette.success
        } else if status.certificate == "error" {
            palette.error
        } else {
            palette.warning
        };
        let unlink = Button::new("relay-unlink")
            .label(self.text("Unlink relay"))
            .h(px(28.0))
            .danger()
            .disabled(busy)
            .on_click(cx.listener(|this, _, _, cx| {
                this.bridge.unlink_relay();
                cx.notify();
            }));
        let origin = status.public_origin.clone();
        ui::row(palette, name)
            .title_extra(div().flex_none().size(px(8.0)).rounded_full().bg(dot))
            .detail(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .children(origin.map(|origin| ui::note(palette, origin)))
                    .child(ui::note(palette, connection))
                    // The web has no unlink error line; a refusal would otherwise be silent.
                    .children(error.map(|e| ui::note(palette, e).text_color(palette.error))),
            )
            .control(unlink)
            .into_any_element()
    }

    fn relay_form(
        &self,
        palette: &AppPalette,
        status: &SelfRelayStatus,
        busy: bool,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(form) = &self.settings_ui.relay.form else {
            return div().into_any_element();
        };
        let advanced = self.settings_ui.relay.advanced;
        // A public origin set by hand still shows, though no relay is linked.
        let origin = status.public_origin.clone();
        let field = |title: &str, input: &Entity<InputState>| {
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(ui::text_sm(div()).child(self.text(title)))
                .child(ui::input(input, INPUT_WIDTH))
        };
        let fields = if advanced {
            div()
                .flex()
                .flex_col()
                .gap(px(12.0))
                .child(ui::note(
                    palette,
                    self.text("Use an enrollment token for agents, CI, or automated setup."),
                ))
                .child(field("Enrollment token", &form.token))
        } else {
            div()
                .flex()
                .flex_col()
                .gap(px(12.0))
                .child(field("Username", &form.username))
                .child(field("Password", &form.password))
        };
        let submit = self.text(if busy {
            "Linking…"
        } else if advanced {
            "Link relay"
        } else {
            "Sign in and link"
        });
        let ready = !busy && self.relay_input(cx).is_some();
        let signup = status.signup_url.clone().filter(|_| !advanced);
        div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .children(origin.map(|origin| ui::note(palette, origin)))
            .child(ui::note(
                palette,
                self.text("The relay only forwards encrypted traffic. Your password is sent to your relay once to link this environment and is never saved."),
            ))
            .child(field("Relay URL", &form.url))
            .child(fields)
            .children(error.map(|e| {
                ui::note(palette, self.text(link_error_message(&e))).text_color(palette.error)
            }))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        Button::new("relay-link")
                            .label(submit)
                            .h(px(28.0))
                            .primary()
                            .disabled(!ready)
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.submit_relay_link(window, cx)
                            })),
                    )
                    .when_some(signup, |d, url| {
                        d.child(
                            ui::ghost_label_button(
                                palette,
                                "relay-signup",
                                self.text("Create account"),
                            )
                            // The relay's own page, so the system browser can open it.
                            .on_click(move |_, _, cx| crate::external::open(&url, cx)),
                        )
                    })
                    .child(
                        ui::ghost_label_button(palette, "relay-advanced", self.text("Advanced"))
                            .disabled(busy)
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.settings_ui.relay.advanced = !this.settings_ui.relay.advanced;
                                this.clear_relay_secrets(window, cx);
                                this.bridge.clear_relay_error();
                                cx.notify();
                            })),
                    ),
            )
            .into_any_element()
    }

    /// Where the server can be reached from outside, if it can.
    pub(crate) fn public_origin(&self) -> Option<String> {
        self.bridge.relay().status?.public_origin
    }
}

#[cfg(test)]
mod tests {
    use super::link_error_message;

    #[test]
    fn a_link_failure_reads_as_on_the_web() {
        assert_eq!(
            link_error_message("Wrong username or password"),
            "Wrong username or password"
        );
        assert_eq!(
            link_error_message("The relay could not enroll this environment."),
            "Could not link the relay. Check your relay settings and try again."
        );
    }
}
