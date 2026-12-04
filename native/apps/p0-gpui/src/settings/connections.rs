//! Connections / Environments settings (`/settings/connections`): shows this environment's
//! connection & endpoints from `server.getConfig` and linked peer environments via
//! `peerLinks.list` / `peerLinks.unlink`.

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, div, px,
};
use p0_client::ConnectionState;
use serde_json::Value;

use crate::app::P0App;
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

#[derive(Default)]
pub struct ConnectionsUiState {
    peer_links_requested: bool,
}

impl P0App {
    pub(crate) fn render_connections(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.settings_ui.connections.peer_links_requested {
            self.settings_ui.connections.peer_links_requested = true;
            self.bridge.refresh_peer_links();
        }

        let (dot, state) = match self.bridge.connection_state() {
            ConnectionState::Connected => (palette.success, self.i18n.tr("Connected").to_owned()),
            ConnectionState::Connecting => (palette.warning, self.i18n.tr("Connecting").to_owned()),
            ConnectionState::Reconnecting { attempt, .. } => (
                palette.warning,
                format!("{} (#{attempt})", self.i18n.tr("Reconnecting")),
            ),
            ConnectionState::SignedOutElsewhere { .. } => (
                palette.warning,
                self.i18n.tr("Signed in elsewhere").to_owned(),
            ),
            ConnectionState::Disconnected => (
                palette.muted_foreground,
                self.i18n.tr("Not connected").to_owned(),
            ),
            ConnectionState::AuthFailed(message) => {
                (palette.error, format!("Auth failed: {message}"))
            }
        };

        let config = self.bridge.server_config();
        let label = config
            .as_ref()
            .map(|c| c.environment.label.clone())
            .unwrap_or_else(|| self.i18n.tr("Local environment").to_owned());
        let mut details = vec![state, self.bridge.server().to_string()];
        if let Some(c) = &config {
            details.extend([
                format!(
                    "{}/{}",
                    c.environment.platform.os, c.environment.platform.arch
                ),
                format!("v{}", c.environment.server_version),
                format!("Auth: {:?}", c.auth.policy),
            ]);
            details.extend(c.direct_endpoints.iter().map(|e| e.url.clone()));
        }
        let reconnect = ui::button(palette, "conn-reconnect", self.text("Reconnect"))
            .on_click(cx.listener(|this, _, _, _| this.bridge.reconnect_now()));
        let this_machine = self.section(palette, "This machine").row(
            ui::row(palette, label)
                .title_extra(status_dot(dot))
                .description(details.join(" · "))
                .control(reconnect),
        );

        let enabled = self
            .bridge
            .server_settings()
            .and_then(|s| s.get("linkedEnvironmentsEnabled").and_then(Value::as_bool))
            .unwrap_or(false);
        let toggle = self.server_switch_row(
            palette,
            "linkedEnvironmentsEnabled",
            "Linked environments",
            if self.bridge.server().socket().is_none() {
                "Remote DPoP pairing and adding new peer links are managed in the web app."
            } else {
                ""
            },
            enabled,
            cx,
        );
        let refresh = ui::ghost_button(
            palette,
            "conn-links-refresh",
            "refresh-cw",
            self.text("Refresh"),
        )
        .on_click(cx.listener(|this, _, _, cx| {
            this.bridge.refresh_peer_links();
            cx.notify();
        }));
        let web = web_url(self.bridge.server(), "/settings/connections");
        let open_web = web_control(web, |url| {
            ui::button(palette, "conn-open-web", self.text("Open in browser"))
                .on_click(move |_, _, cx| crate::external::open(&url, cx))
        });
        let mut linked = self
            .section(palette, "Linked environments")
            .action(refresh)
            .row(toggle);
        match self.bridge.peer_links() {
            None => {
                linked = linked.row(ui::muted_row(
                    palette,
                    self.text("Loading linked environments…"),
                ));
            }
            Some(links) if links.is_empty() => {
                linked = linked.row(
                    self.row(palette, "No linked environments", "")
                        .control(open_web),
                );
            }
            Some(links) => {
                for link in links {
                    let color = match link.status.as_str() {
                        "reachable" => palette.success,
                        "expired" => palette.error,
                        _ => palette.warning,
                    };
                    let unlink = link.environment_id.clone();
                    let mut description = vec![link.access.clone(), link.status.clone()];
                    description.extend(link.urls.iter().cloned());
                    description.extend(link.last_error.iter().filter(|e| !e.is_empty()).cloned());
                    linked =
                        linked.row(
                            ui::row(palette, link.label.clone())
                                .title_extra(status_dot(color))
                                .description(description.join(" · "))
                                .control(
                                    Button::new(SharedString::from(format!(
                                        "peer-forget-{}",
                                        link.environment_id
                                    )))
                                    .label(self.text("Forget"))
                                    .h(px(28.0))
                                    .danger()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.bridge.unlink_peer(unlink.clone());
                                        cx.notify();
                                    })),
                                ),
                        );
                }
            }
        }

        ui::page()
            .child(this_machine)
            .child(linked)
            .into_any_element()
    }
}

fn status_dot(color: gpui_kit::Hsla) -> gpui_kit::Div {
    div().flex_none().size(px(8.0)).rounded_full().bg(color)
}
