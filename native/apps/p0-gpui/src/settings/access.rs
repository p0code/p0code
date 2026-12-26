//! Sharing & access settings (`/settings/access`): device approval, guest links, preview tunnels,
//! and public tunnel controls via `server.updateSettings`, plus auth policy summary.

use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _};
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::connections::wire_name;
use crate::settings::{ui, web_url};
use crate::theme::AppPalette;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessServerSettings {
    pub require_connect_device_approval: bool,
    pub guest_sharing_enabled: bool,
    pub enable_preview_tunnel: bool,
    pub public_tunnels_enabled: bool,
    pub public_tunnels_agent_publishing: String,
}

impl AccessServerSettings {
    pub fn from_json(settings: &Value) -> Self {
        let bool_or = |key: &str, default: bool| {
            settings
                .get(key)
                .and_then(Value::as_bool)
                .unwrap_or(default)
        };
        let pt = settings.get("publicTunnels");
        Self {
            require_connect_device_approval: bool_or("requireConnectDeviceApproval", false),
            guest_sharing_enabled: bool_or("guestSharingEnabled", false),
            enable_preview_tunnel: bool_or("enablePreviewTunnel", true),
            public_tunnels_enabled: pt
                .and_then(|v| v.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            public_tunnels_agent_publishing: pt
                .and_then(|v| v.get("agentPublishing"))
                .and_then(Value::as_str)
                .unwrap_or("ask")
                .to_owned(),
        }
    }
}

impl P0App {
    pub(crate) fn render_access_settings(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let acc = AccessServerSettings::from_json(&settings);
        let web_access_url = web_url(self.bridge.server(), "/settings/access");
        let auth_policy = self
            .bridge
            .server_config()
            .map(|c| wire_name(&c.auth.policy))
            .unwrap_or_default();

        let approval = self.server_switch_row(
            palette,
            "requireConnectDeviceApproval",
            "Require device approval for Connect",
            "",
            acc.require_connect_device_approval,
            cx,
        );
        let guests = self.server_switch_row(
            palette,
            "guestSharingEnabled",
            "Guest links",
            "Share individual threads with guests. Guests can watch live and send messages you approve. Turning this off pauses all guest links.",
            acc.guest_sharing_enabled,
            cx,
        );
        let mut access = self
            .section(palette, "Access & sharing")
            .row(ui::row(palette, self.text("Auth policy")).description(auth_policy))
            .row(approval)
            .row(guests);
        if self.server_capability("peerLinks") {
            access = access.row(self.server_switch_row(
                palette,
                "linkedEnvironmentsEnabled",
                "Allow linked environments",
                "Let agents work across machines you link in Connections. Turning this off blocks new work over links. Running tasks finish.",
                settings["linkedEnvironmentsEnabled"].as_bool().unwrap_or(false),
                cx,
            ));
        }

        let preview = self.server_switch_row(
            palette,
            "enablePreviewTunnel",
            "Preview tunnel",
            "Lets other devices open this machine's local servers: browser tabs loaded on the device, Open on this device, and port forwarding. Off: browser tabs stream from this machine.",
            acc.enable_preview_tunnel,
            cx,
        );
        let public = self.switch_of(
            palette,
            "access-public-tunnels",
            "Public tunnels",
            acc.public_tunnels_enabled,
            |this, on, _, cx| {
                this.patch_settings(json!({ "publicTunnels": { "enabled": on } }), cx)
            },
            cx,
        );
        let mut tunnels = self
            .section(palette, "Tunnels")
            .row(preview)
            .row(self.row(palette, "Public tunnels", "").control(public));
        if acc.public_tunnels_enabled {
            let publishing = self.select_of(
                palette,
                "access-publishing",
                192.0,
                &[
                    ("off".to_owned(), "Off"),
                    ("ask".to_owned(), "Ask"),
                    ("allow-full-access".to_owned(), "Allow in full access"),
                ],
                acc.public_tunnels_agent_publishing.clone(),
                |this, mode, _, cx| {
                    this.patch_settings(json!({ "publicTunnels": { "agentPublishing": mode } }), cx)
                },
                cx,
            );
            tunnels = tunnels.row(
                self.row(palette, "Agent publishing", "")
                    .control(publishing),
            );
        }

        let sessions = web_access_url.map(|url| {
            let open_web = ui::button(palette, "access-open-web", self.text("Open in browser"))
                .on_click(move |_, _, cx| crate::external::open(&url, cx));
            self.section(palette, "Pairing & sessions").row(
                self.row(
                    palette,
                    "Devices & pairing",
                    "Pair phones and browsers in the web app.",
                )
                .control(open_web),
            )
        });

        let clients = self.clients_section(palette, cx);
        ui::page()
            .child(access)
            .child(clients)
            .child(tunnels)
            .children(sessions)
            .children(self.relay_section(palette, cx))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_access_settings() {
        let acc = AccessServerSettings::from_json(&json!({
            "requireConnectDeviceApproval": true,
            "guestSharingEnabled": true,
            "enablePreviewTunnel": false,
            "publicTunnels": {
                "enabled": true,
                "agentPublishing": "off"
            }
        }));
        assert!(acc.require_connect_device_approval);
        assert!(acc.guest_sharing_enabled);
        assert!(!acc.enable_preview_tunnel);
        assert!(acc.public_tunnels_enabled);
        assert_eq!(acc.public_tunnels_agent_publishing, "off");
    }
}
