//! "Authorized clients" on Sharing & access: who is signed in to this server (agents, browsers,
//! phones, linked environments and this app) and unused pairing links, each with Revoke. It is
//! also where "Use p0code in another app (MCP)" starts, as on the web.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, div, px,
};
use p0_client::ClientError;
use p0_protocol::{
    AuthAccessEvent, AuthAccessSnapshot, AuthClientSession, RPC_SUBSCRIBE_AUTH_ACCESS,
};

use crate::app::{P0App, readable_rpc_error};
use crate::bridge::StreamTask;
use crate::settings::ui;
use crate::theme::AppPalette;

#[derive(Default)]
pub struct ClientsUiState {
    /// Kept while the page is on screen.
    stream: Option<StreamTask>,
    list: Arc<Mutex<Option<AuthAccessSnapshot>>>,
    /// Sessions and pairing links being revoked, and "others".
    revoking: HashSet<String>,
}

const OTHERS: &str = "others";

#[derive(Debug, Clone)]
enum Revoke {
    Session(String),
    PairingLink(String),
    Others,
}

/// The web's row title: the client's label, else its system and browser, else the subject.
fn client_name(session: &AuthClientSession) -> String {
    let client = &session.client;
    client.label.clone().unwrap_or_else(|| {
        let parts: Vec<&str> = [client.os.as_deref(), client.browser.as_deref()]
            .into_iter()
            .flatten()
            .collect();
        if parts.is_empty() {
            session.subject.clone()
        } else {
            parts.join(" · ")
        }
    })
}

fn client_details(session: &AuthClientSession) -> String {
    let client = &session.client;
    let device = Some(client.device_type.as_str())
        .filter(|kind| !kind.is_empty() && *kind != "unknown")
        .map(|kind| {
            let mut chars = kind.chars();
            chars.next().map_or_else(String::new, |first| {
                first.to_uppercase().chain(chars).collect()
            })
        });
    [
        device,
        client.os.clone(),
        client.browser.clone(),
        client.ip_address.clone(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ")
}

impl P0App {
    /// Starts or stops the list's stream to match what is on screen; called on every render.
    pub(crate) fn sync_clients_stream(&mut self, wanted: bool) {
        if !wanted {
            self.settings_ui.clients.stream = None;
            return;
        }
        if self.settings_ui.clients.stream.is_some() {
            return;
        }
        let list = self.settings_ui.clients.list.clone();
        self.settings_ui.clients.stream = Some(self.bridge.subscribe_stream(
            RPC_SUBSCRIBE_AUTH_ACCESS,
            serde_json::json!({}),
            move |event: AuthAccessEvent| {
                list.lock()
                    .unwrap()
                    .get_or_insert_with(Default::default)
                    .apply(event);
            },
        ));
    }

    fn revoke(&mut self, what: Revoke, cx: &mut Context<Self>) {
        let (key, title) = match &what {
            Revoke::Session(id) => (id.clone(), "Could not revoke client access"),
            Revoke::PairingLink(id) => (id.clone(), "Could not revoke pairing link"),
            Revoke::Others => (OTHERS.to_owned(), "Could not revoke other clients"),
        };
        if !self.settings_ui.clients.revoking.insert(key.clone()) {
            return;
        }
        let request = self.bridge.call(move |client| async move {
            match what {
                Revoke::Session(id) => client.revoke_client(&id).await,
                Revoke::PairingLink(id) => client.revoke_pairing_link(&id).await,
                Revoke::Others => client.revoke_other_clients().await,
            }
        });
        cx.spawn(async move |this, cx| {
            let result: Result<(), ClientError> = request.await;
            let _ = this.update(cx, |this, cx| {
                this.settings_ui.clients.revoking.remove(&key);
                if let Err(err) = result {
                    let said = readable_rpc_error(&err.to_string());
                    let title = this.i18n.tr(title).to_owned();
                    this.bridge.set_notice(format!("{title}: {said}"));
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(crate) fn clients_section(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let list = self.settings_ui.clients.list.lock().unwrap().clone();
        let revoking = &self.settings_ui.clients.revoking;
        let others = list
            .as_ref()
            .is_some_and(|l| l.client_sessions.iter().any(|c| !c.current));
        let actions = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                ui::icon_label_button(
                    palette,
                    "clients-mcp",
                    "plug",
                    self.text("Use in another app (MCP)"),
                )
                .on_click(
                    cx.listener(|this, _, window, cx| this.open_use_in_another_app(window, cx)),
                ),
            )
            .child(
                Button::new("clients-revoke-others")
                    .label(self.text(if revoking.contains(OTHERS) {
                        "Revoking…"
                    } else {
                        "Revoke others"
                    }))
                    .h(px(28.0))
                    .danger()
                    .disabled(!others || revoking.contains(OTHERS))
                    .on_click(cx.listener(|this, _, _, cx| this.revoke(Revoke::Others, cx))),
            );
        let mut section = self.section(palette, "Authorized clients").action(actions);
        let Some(list) = list else {
            return section
                .row(ui::muted_row(palette, self.text("Loading…")))
                .into_any_element();
        };

        let revoke_button = |id: String, key: &str, what: Revoke, cx: &mut Context<Self>| {
            let busy = revoking.contains(key);
            Button::new(SharedString::from(id))
                .label(self.text(if busy { "Revoking…" } else { "Revoke" }))
                .h(px(28.0))
                .danger()
                .disabled(busy)
                .on_click(cx.listener(move |this, _, _, cx| this.revoke(what.clone(), cx)))
        };
        for link in &list.pairing_links {
            let title = link
                .label
                .clone()
                .map_or_else(|| self.text("Pairing link"), SharedString::from);
            let expires = format!(
                "{} · {}",
                self.text("Pairing link"),
                self.i18n.tr_format(
                    "Expires {time}",
                    &[(
                        "time",
                        &crate::feed::format_time(
                            &link.expires_at,
                            &self.prefs.timestamp_format,
                            &self.i18n
                        )
                    )]
                )
            );
            let button = revoke_button(
                format!("clients-link-{}", link.id),
                &link.id,
                Revoke::PairingLink(link.id.clone()),
                cx,
            );
            section = section.row(ui::row(palette, title).description(expires).control(button));
        }
        for session in &list.client_sessions {
            let live = session.current || session.connected;
            let dot = div().flex_none().size(px(8.0)).rounded_full().bg(if live {
                palette.success
            } else {
                palette.muted_foreground.opacity(0.3)
            });
            let mut title = div().flex().items_center().gap(px(6.0)).child(dot);
            if session.current {
                title = title.child(
                    ui::note(palette, self.text("This device"))
                        .px(px(4.0))
                        .rounded(px(p0_theme::RADIUS_SM))
                        .border_1()
                        .border_color(palette.border),
                );
            }
            let mut row = ui::row(palette, client_name(session))
                .title_extra(title)
                .description(client_details(session));
            if !session.current {
                row = row.control(revoke_button(
                    format!("clients-session-{}", session.session_id),
                    &session.session_id,
                    Revoke::Session(session.session_id.clone()),
                    cx,
                ));
            }
            section = section.row(row);
        }
        section.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(client: serde_json::Value) -> AuthClientSession {
        serde_json::from_value(serde_json::json!({
            "sessionId": "s", "subject": "one-time-token", "client": client,
        }))
        .unwrap()
    }

    #[test]
    fn a_client_is_named_as_the_web_names_it() {
        let agent = session(serde_json::json!({ "label": "Claude", "deviceType": "bot" }));
        assert_eq!(client_name(&agent), "Claude");
        assert_eq!(client_details(&agent), "Bot");
        let browser = session(serde_json::json!({
            "deviceType": "desktop", "os": "Linux", "browser": "Chrome", "ipAddress": "10.0.0.2",
        }));
        assert_eq!(client_name(&browser), "Linux · Chrome");
        assert_eq!(
            client_details(&browser),
            "Desktop · Linux · Chrome · 10.0.0.2"
        );
        let bare = session(serde_json::json!({ "deviceType": "unknown" }));
        assert_eq!(client_name(&bare), "one-time-token");
        assert_eq!(client_details(&bare), "");
    }
}
