//! Connections / Environments settings (`/settings/connections`): shows this environment's
//! connection & endpoints from `server.getConfig` and linked peer environments via
//! `peerLinks.list` / `peerLinks.unlink`.

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{
    AnyElement, Context, Entity, IntoElement as _, ParentElement as _, SharedString, Styled as _,
    Window, div, px,
};
use p0_client::ConnectionState;
use p0_protocol::ServerAuthPolicy;
use serde_json::Value;

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The web's access levels for a link, in its order.
const LINK_ACCESS: [&str; 5] = [
    "read-only",
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
];

struct LinkForm {
    address: Entity<InputState>,
    code: Entity<InputState>,
    /// The paired environment to link without typing a code for it; empty is "Another address".
    machine: String,
    access: &'static str,
    also_link_back: bool,
    back: LinkBack,
    _address_sub: gpui_kit::Subscription,
    submitted: bool,
}

/// What the web's `linkBackOffer` decides: offered, blocked with one line, or not shown.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LinkBack {
    Hidden,
    Offered,
    TargetLinksOff,
    SourceNoAddress,
}

#[derive(Default)]
pub struct ConnectionsUiState {
    peer_links_requested: bool,
    link_form: Option<LinkForm>,
}

/// What the web's `LinkAccessPicker` shows for an access level: its label and one line.
fn link_access_copy(access: &str) -> (&'static str, &'static str) {
    match access {
        "read-only" => (
            "Read only",
            "Read projects and threads. Cannot start, message or change anything.",
        ),
        "approval-required" => ("Supervised", "Ask before commands and file changes."),
        "auto-accept-edits" => (
            "Auto-accept edits",
            "Auto-approve edits, ask before other actions.",
        ),
        "auto" => (
            "Auto",
            "Supported providers approve routine actions; others still ask.",
        ),
        _ => ("Full access", "Allow commands and edits without prompts."),
    }
}

/// The policy as the server writes it (`loopback-browser`).
pub(super) fn wire_name(policy: &ServerAuthPolicy) -> String {
    serde_json::to_value(policy)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// The address field accepts what a person pastes: surrounding space and a trailing slash go.
fn clean_address(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_owned()
}

fn link_address_ok(address: &str) -> bool {
    !address.contains(char::is_whitespace)
        && url::Url::parse(address).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
        })
}

fn address_is_local(address: &str) -> bool {
    url::Url::parse(address)
        .ok()
        .is_some_and(|url| match url.host() {
            Some(url::Host::Ipv4(ip)) => {
                ip.is_loopback()
                    || ip.is_private()
                    || ip.is_link_local()
                    || (ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1]))
            }
            Some(url::Host::Ipv6(ip)) => {
                ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
            }
            Some(url::Host::Domain(host)) => {
                let host = host.trim_end_matches('.');
                crate::preview::policy::is_loopback_host(host)
                    || host.ends_with(".local")
                    || host.ends_with(".localdomain")
                    || host == "home.arpa"
                    || host.ends_with(".home.arpa")
                    || !host.contains('.')
            }
            None => false,
        })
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
            ConnectionState::AuthFailed(message) | ConnectionState::Mismatch(message) => {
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
                format!("Auth: {}", wire_name(&c.auth.policy)),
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
            "",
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
        let link_button = Button::new("conn-link")
            .label(self.text("Link"))
            .h(px(28.0))
            .primary()
            .on_click(cx.listener(|this, _, window, cx| this.open_link_form(window, cx)));
        if self.bridge.take_peer_link_done() {
            self.settings_ui.connections.link_form = None;
        }
        let mut linked = self
            .section(palette, "Linked environments")
            // A section has one action slot, so the two share a row.
            .action(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(refresh)
                    .child(link_button),
            )
            .row(toggle);
        if self.settings_ui.connections.link_form.is_some() {
            linked = linked.row(self.link_form(palette, cx));
        }
        match self.bridge.peer_links() {
            None => {
                linked = linked.row(ui::muted_row(
                    palette,
                    self.text("Loading linked environments…"),
                ));
            }
            Some(links) if links.is_empty() => {
                linked = linked.row(self.row(
                    palette,
                    "No linked environments",
                    "Link another machine running p0code, such as a VPS, so agents here can launch and drive threads there.",
                ));
            }
            Some(links) => {
                for link in links {
                    let error = link.last_error.clone().filter(|e| !e.is_empty());
                    // The web's `peerLinkStatusText`, less its days-until-expiry warning.
                    let (color, status) = match link.status.as_str() {
                        "expired" => (
                            palette.error,
                            self.text("Expired. Link it again with a new pairing code."),
                        ),
                        "unreachable" => (
                            palette.muted_foreground.opacity(0.3),
                            error.map_or_else(
                                || self.text("Not answering right now."),
                                SharedString::from,
                            ),
                        ),
                        _ => match error {
                            Some(error) => (palette.error, error.into()),
                            None => (palette.success, self.text("Reachable")),
                        },
                    };
                    let unlink = link.environment_id.clone();
                    let access = self.text(link_access_copy(&link.access).0);
                    let description = format!("{access} · {status} · {}", link.urls.join(", "));
                    linked =
                        linked.row(
                            ui::row(palette, link.label.clone())
                                .title_extra(status_dot(color))
                                .description(description)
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

        let environments = self.environments_section(palette, cx);
        ui::page()
            .child(this_machine)
            .child(environments)
            .child(linked)
            .children(self.relay_section(palette, cx))
            .into_any_element()
    }
}

impl P0App {
    fn open_link_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mut address = None;
        let address = ui::field(
            &mut address,
            String::new(),
            "https://box.example.ts.net".into(),
            window,
            cx,
        );
        let mut code = None;
        let placeholder = self.text("From Sharing & access there, or p0 pair");
        let code = ui::field(&mut code, String::new(), placeholder, window, cx);
        let address_sub = cx.subscribe(&address, |_, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        });
        self.settings_ui.connections.link_form = Some(LinkForm {
            address,
            code,
            machine: String::new(),
            access: "approval-required",
            submitted: false,
            also_link_back: false,
            back: LinkBack::Hidden,
            _address_sub: address_sub,
        });
        cx.notify();
    }

    fn submit_link_form(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.settings_ui.connections.link_form.as_mut() else {
            return;
        };
        form.submitted = true;
        let address = clean_address(form.address.read(cx).value().as_ref());
        let code = form.code.read(cx).value().trim().to_owned();
        if form.machine.is_empty() {
            if link_address_ok(&address) && !code.is_empty() {
                self.bridge.link_peer(address, code, form.access.to_owned());
            }
        } else {
            let machine = p0_client::EnvironmentId::new(form.machine.clone());
            self.bridge
                .link_peer_via(&machine, form.access.to_owned(), form.also_link_back);
        }
        cx.notify();
    }

    fn check_link_back(&mut self, machine: &str, cx: &mut Context<Self>) {
        let Some(source) = self.bridge.peer_link_source() else {
            return;
        };
        let env = p0_client::EnvKey::Remote(p0_client::EnvironmentId::new(machine));
        let Some(config) = self.bridge.server_config_for(&env) else {
            return;
        };
        let machine = machine.to_owned();
        if config.environment.capabilities["peerLinks"].as_bool() != Some(true)
            || config.settings["linkedEnvironmentsEnabled"].as_bool() != Some(true)
        {
            set_link_back(self, &machine, LinkBack::TargetLinksOff, cx);
            return;
        }
        if source.urls.is_empty() {
            set_link_back(self, &machine, LinkBack::SourceNoAddress, cx);
            return;
        }
        let request = self
            .bridge
            .call_in(&env, |client| async move { client.list_peer_links().await });
        cx.spawn(async move |this, cx| {
            let back = match request.await {
                Ok(result)
                    if !result.links.iter().any(|link| {
                        link.environment_id == source.id && link.status != "expired"
                    }) =>
                {
                    LinkBack::Offered
                }
                _ => LinkBack::Hidden,
            };
            let _ = this.update(cx, |app, cx| set_link_back(app, &machine, back, cx));
        })
        .detach();
    }

    fn link_form(&self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let Some(form) = self.settings_ui.connections.link_form.as_ref() else {
            return div().into_any_element();
        };
        let busy = self.bridge.peer_link_busy();
        let address = clean_address(form.address.read(cx).value().as_ref());
        let code = form.code.read(cx).value().trim().to_owned();
        let address_error = (form.submitted && !link_address_ok(&address))
            .then(|| self.text("Enter an https or Tailscale address."));
        let by_machine = !form.machine.is_empty();
        let code_error = (form.submitted && code.is_empty() && !by_machine)
            .then(|| self.text("Paste the pairing code."));
        // The paired environments, whose codes this app can make itself.
        let machines = self.bridge.remote_environments();
        let machine_picker = (!machines.is_empty()).then(|| {
            let mut options = vec![(String::new(), self.text("Another address"))];
            options.extend(
                machines
                    .iter()
                    .map(|view| (view.id.to_string(), SharedString::from(view.label.clone()))),
            );
            let urls: Vec<(String, String)> = machines
                .iter()
                .map(|view| {
                    (
                        view.id.to_string(),
                        view.url.trim_end_matches('/').to_owned(),
                    )
                })
                .collect();
            ui::select(
                palette,
                "conn-link-machine",
                320.0,
                options,
                &form.machine,
                cx.listener(move |this, machine: &String, window, cx| {
                    if let Some(form) = this.settings_ui.connections.link_form.as_mut() {
                        form.machine.clone_from(machine);
                        form.also_link_back = false;
                        form.back = LinkBack::Hidden;
                        // Its address is the one this app reaches it at.
                        let url = urls
                            .iter()
                            .find(|(id, _)| id == machine)
                            .map(|(_, url)| url.clone());
                        if let Some(url) = url {
                            form.address
                                .update(cx, |state, cx| state.set_value(url, window, cx));
                        }
                    }
                    this.check_link_back(machine, cx);
                    cx.notify();
                }),
            )
        });
        let (_, description) = link_access_copy(form.access);
        let options = LINK_ACCESS
            .iter()
            .map(|access| (*access, self.text(link_access_copy(access).0)))
            .collect();
        let access = ui::select(
            palette,
            "conn-link-access",
            320.0,
            options,
            &form.access,
            cx.listener(|this, access: &&'static str, _, cx| {
                if let Some(form) = this.settings_ui.connections.link_form.as_mut() {
                    form.access = access;
                }
                cx.notify();
            }),
        );
        let field = |title: &str, input: &Entity<InputState>, error: Option<SharedString>| {
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(ui::text_sm(div()).child(self.text(title)))
                .child(ui::input(input, 320.0))
                .children(error.map(|e| ui::note(palette, e).text_color(palette.error)))
        };
        let submit_label = if busy {
            self.text("Linking…")
        } else {
            self.text("Link")
        };
        div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(ui::text_sm(div()).child(self.text("Link an environment")))
            .children(machine_picker.map(|picker| {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(ui::text_sm(div()).child(self.text("Machine")))
                    .child(picker)
            }))
            .children((!by_machine).then(|| field("Address", &form.address, address_error)))
            .children((!by_machine && !address.is_empty()).then(|| {
                let destination = url::Url::parse(&address).ok().map_or_else(
                    || address.clone(), |url| url.origin().ascii_serialization(),
                );
                let mut warning = div().flex().flex_col().gap(px(4.0))
                    .child(ui::text_sm(div()).text_color(palette.warning).child(self.text("Check this address")))
                    .child(ui::note(palette, self.text(
                        "This app cannot confirm it is one of your machines. The pairing code you paste is sent there.",
                    )))
                    .child(ui::note(palette, destination));
                if address_is_local(&address) {
                    warning = warning.child(ui::note(palette, self.text(
                        "The linking server must be able to reach this address.",
                    )));
                }
                warning
            }))
            .children((!by_machine).then(|| field("Pairing code", &form.code, code_error)))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(ui::text_sm(div()).child(self.text("What agents here may do there")))
                    .child(access)
                    .child(ui::note(palette, self.text(description)))
                    .child(ui::note(
                        palette,
                        self.text(
                            "An agent never gets more access there than its own mode here. Below full access, it can change only threads this link started, not that machine's own threads, projects or settings.",
                        ),
                    )),
            )
            .children(by_machine.then(|| self.link_back_row(palette, form, cx)))
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(
                        Button::new("conn-link-submit")
                            .label(submit_label)
                            .h(px(28.0))
                            .primary()
                            .disabled(busy)
                            .on_click(cx.listener(|this, _, _, cx| this.submit_link_form(cx))),
                    )
                    .child(
                        ui::button(palette, "conn-link-cancel", self.text("Cancel"))
                            .disabled(busy)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.settings_ui.connections.link_form = None;
                                cx.notify();
                            })),
                    ),
            )
            .into_any_element()
    }
}

fn set_link_back(app: &mut P0App, machine: &str, back: LinkBack, cx: &mut Context<P0App>) {
    if let Some(form) = app.settings_ui.connections.link_form.as_mut()
        && form.machine == machine
    {
        form.back = back;
        cx.notify();
    }
}

impl P0App {
    fn link_back_row(
        &self,
        palette: &AppPalette,
        form: &LinkForm,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let names = |template: String| {
            let source = self
                .bridge
                .peer_link_source()
                .map(|source| source.label)
                .unwrap_or_default();
            let target = self
                .environment_label(&p0_client::EnvKey::Remote(p0_client::EnvironmentId::new(
                    form.machine.clone(),
                )))
                .unwrap_or_default();
            template
                .replace("{source}", &source)
                .replace("{target}", &target)
        };
        match form.back {
            LinkBack::Hidden => div().into_any_element(),
            LinkBack::TargetLinksOff => ui::note(
                palette,
                names(self.text("{target} cannot link back: Linked environments is off there.").to_string()),
            )
            .into_any_element(),
            LinkBack::SourceNoAddress => ui::note(
                palette,
                names(
                    self.text("{target} cannot link back: this app has no address for {source} it can reach.")
                        .to_string(),
                ),
            )
            .into_any_element(),
            LinkBack::Offered => {
                let label = SharedString::from(names(self.text("Also link {target} back to {source}").to_string()));
                let toggle = ui::switch(
                    palette,
                    "conn-link-back",
                    form.also_link_back,
                    label.clone(),
                    cx.listener(|this, checked: &bool, _, cx| {
                        if !this.bridge.peer_link_busy()
                            && let Some(form) = this.settings_ui.connections.link_form.as_mut()
                        {
                            form.also_link_back = *checked;
                            cx.notify();
                        }
                    }),
                );
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(toggle)
                            .child(ui::text_sm(div()).child(label)),
                    )
                    .child(ui::note(
                        palette,
                        names(self.text("Agents on {target} can then work on {source} too.").to_string()),
                    ))
                    .into_any_element()
            }
        }
    }
}

fn status_dot(color: gpui_kit::Hsla) -> gpui_kit::Div {
    div().flex_none().size(px(8.0)).rounded_full().bg(color)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_cleaned_and_checked() {
        assert_eq!(
            clean_address("  https://box.example.ts.net/ "),
            "https://box.example.ts.net"
        );
        assert!(link_address_ok("https://box.example.ts.net"));
        assert!(link_address_ok("http://127.0.0.1:3773"));
        assert!(!link_address_ok("box.example.ts.net"));
        assert!(!link_address_ok("https://"));
        assert!(!link_address_ok("https://a b"));
        assert!(!link_address_ok("https://user:secret@box.example"));
        assert!(address_is_local("http://127.0.0.1:3773"));
        assert!(address_is_local("http://192.168.1.10:3773"));
        assert!(address_is_local("http://[fd00::1]:3773"));
        assert!(!address_is_local("https://box.example"));
    }

    #[test]
    fn every_access_level_has_copy() {
        for access in LINK_ACCESS {
            assert!(!link_access_copy(access).1.is_empty());
        }
        assert_eq!(link_access_copy("approval-required").0, "Supervised");
    }
}
