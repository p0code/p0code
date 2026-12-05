//! Devices settings (`/settings/devices`): the device hub and the agents' access to simulators
//! and emulators, the tools' versions, and the sources the devices come from.
//!
//! The simulator panel itself is not part of this client, so hub and agent access matter to what
//! agents on the server can do. Adding or editing a source (an SSH machine, Expo, a Simlock
//! pool) has forms of its own on the web and is left to the browser.

use gpui_kit::component::Disableable as _;
use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, Window,
    div, px,
};
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

#[derive(Default)]
pub struct DevicesUiState {
    requested: bool,
    pending: Option<Pending>,
    error: Option<String>,
    confirm_remove: Option<String>,
}

/// What the page is waiting on the server for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pending {
    Hub,
    Agent,
    Check,
    UpdateHub,
    UpdateAgent,
    Retry,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Tool {
    pub required: String,
    pub installed: Vec<String>,
    pub running: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Platform {
    pub platform: String,
    pub available: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Host {
    pub id: String,
    pub label: String,
    /// `local`, `ssh`, `eas` or `simlock`.
    pub kind: String,
    pub platforms: Vec<Platform>,
    pub hub: Option<Tool>,
    pub agent: Option<Tool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HostStatus {
    pub id: String,
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DeviceState {
    pub host_status: String,
    pub host_statuses: Vec<HostStatus>,
    pub hosts: Vec<Host>,
    pub supports_tool_update: bool,
    pub supports_tool_inspection: bool,
    pub supports_host_retry: bool,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn tool(value: Option<&Value>) -> Option<Tool> {
    let value = value?;
    Some(Tool {
        required: text(value, "requiredVersion").unwrap_or_default(),
        installed: value
            .get("installedVersions")
            .and_then(Value::as_array)
            .map(|v| {
                v.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
        running: text(value, "runningVersion"),
    })
}

/// `DeviceServiceState` as the wire carries it: local and SSH machines in `hosts`, Expo and
/// Simlock ones beside them.
pub fn parse_state(state: &Value) -> DeviceState {
    let flag = |key: &str| state.get(key).and_then(Value::as_bool).unwrap_or(false);
    let hosts = ["hosts", "easHosts", "simlockHosts"]
        .into_iter()
        .filter_map(|key| state.get(key).and_then(Value::as_array))
        .flatten()
        .filter_map(|host| {
            Some(Host {
                id: text(host, "id")?,
                label: text(host, "label")?,
                kind: text(host, "kind")?,
                platforms: host
                    .get("platforms")
                    .and_then(Value::as_array)
                    .map(|list| {
                        list.iter()
                            .filter_map(|p| {
                                Some(Platform {
                                    platform: text(p, "platform")?,
                                    available: p.get("available")?.as_bool()?,
                                    reason: text(p, "reason"),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                hub: tool(host.pointer("/tools/hub")),
                agent: tool(host.pointer("/tools/agent")),
            })
        })
        .collect();
    let mut host_statuses: Vec<HostStatus> = state
        .get("hostStatuses")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(id, entry)| {
                    Some(HostStatus {
                        id: id.clone(),
                        status: text(entry, "status")?,
                        detail: text(entry, "detail"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    host_statuses.sort_by(|a, b| a.id.cmp(&b.id));
    DeviceState {
        host_status: text(state, "hostStatus").unwrap_or_default(),
        host_statuses,
        hosts,
        supports_tool_update: flag("supportsToolUpdate"),
        supports_tool_inspection: flag("supportsToolInspection"),
        supports_host_retry: flag("supportsHostRetry"),
    }
}

/// Whether a hub is up, and whether one is on its way up (`deviceHubReadiness`).
pub fn hub_readiness(state: &DeviceState) -> (bool, bool) {
    let ready =
        state.host_status == "ready" || state.host_statuses.iter().any(|h| h.status == "ready");
    let busy = !ready
        && std::iter::once(state.host_status.as_str())
            .chain(state.host_statuses.iter().map(|h| h.status.as_str()))
            .any(|s| s == "installing" || s == "starting");
    (ready, busy)
}

/// Numbers inside a version compare as numbers (`localeCompare` with `numeric`).
fn numeric_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    fn chunks(text: &str) -> Vec<(bool, &str)> {
        let mut out = Vec::new();
        let mut start = 0;
        let mut digit = None;
        for (i, c) in text.char_indices() {
            let is_digit = c.is_ascii_digit();
            if digit.is_some_and(|d| d != is_digit) {
                out.push((digit.unwrap(), &text[start..i]));
                start = i;
            }
            digit = Some(is_digit);
        }
        if let Some(d) = digit {
            out.push((d, &text[start..]));
        }
        out
    }
    for (x, y) in chunks(a).into_iter().zip(chunks(b)) {
        let order = match (x, y) {
            ((true, x), (true, y)) => {
                let (x, y) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
                x.len().cmp(&y.len()).then_with(|| x.cmp(y))
            }
            ((_, x), (_, y)) => x.to_lowercase().cmp(&y.to_lowercase()),
        };
        if order.is_ne() {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

/// The version a tool shows: the one running, else the required one when installed, else the
/// newest installed.
pub fn tool_version(tool: &Tool) -> Option<String> {
    tool.running.clone().or_else(|| {
        if tool.installed.contains(&tool.required) {
            Some(tool.required.clone())
        } else {
            tool.installed
                .iter()
                .max_by(|a, b| numeric_cmp(a, b))
                .cloned()
        }
    })
}

pub fn needs_update(tool: &Tool) -> bool {
    !tool.installed.contains(&tool.required)
}

impl P0App {
    fn device_call(
        &mut self,
        pending: Pending,
        method: &'static str,
        input: Value,
        cx: &mut Context<Self>,
    ) {
        let state = &mut self.settings_ui.devices;
        if state.pending.is_some() {
            return;
        }
        state.pending = Some(pending);
        state.error = None;
        let run = self.bridge.query_local::<_, Value>(method, input);
        cx.spawn(async move |this, cx| {
            let result = run.await;
            this.update(cx, |app, cx| {
                app.settings_ui.devices.pending = None;
                match result {
                    Ok(state) => app.bridge.set_device_state(state),
                    Err(error) => {
                        app.settings_ui.devices.error =
                            Some(crate::app::readable_rpc_error(&error));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn device_tool_actions(
        &self,
        palette: &AppPalette,
        state: &DeviceState,
        which: Option<&Tool>,
        update: Pending,
        busy: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let pending = self.settings_ui.devices.pending;
        let idle = pending.is_none() && !busy;
        let mut actions = div().flex().flex_wrap().gap(px(8.0));
        if state.supports_tool_update && which.is_some_and(needs_update) {
            let tool = if update == Pending::UpdateHub {
                "hub"
            } else {
                "agent"
            };
            let label = if pending == Some(update) {
                "Updating…"
            } else {
                "Update"
            };
            actions = actions.child(
                ui::button(
                    palette,
                    SharedString::from(format!("device-update-{tool}")),
                    self.text(label),
                )
                .disabled(!idle)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.device_call(update, "device.list", json!({ "updateTool": tool }), cx)
                })),
            );
        }
        if state.supports_tool_inspection {
            let label = if pending == Some(Pending::Check) {
                "Checking…"
            } else {
                "Check versions"
            };
            actions = actions.child(
                ui::button(
                    palette,
                    SharedString::from(format!("device-check-{}", update == Pending::UpdateHub)),
                    self.text(label),
                )
                .disabled(!idle)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.device_call(
                        Pending::Check,
                        "device.list",
                        json!({ "inspectOnly": true }),
                        cx,
                    )
                })),
            );
        }
        actions.into_any_element()
    }

    fn setup_status(&self, state: &DeviceState, pending: Option<Pending>) -> Option<String> {
        let working = matches!(pending, Some(Pending::Hub | Pending::Agent));
        if !working {
            return None;
        }
        let words = match state.host_status.as_str() {
            "installing" => "Installing…",
            "starting" => "Starting…",
            _ => "Updating…",
        };
        Some(self.text(words).to_string())
    }

    pub(crate) fn render_devices(
        &mut self,
        palette: &AppPalette,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.settings_ui.devices.requested {
            self.settings_ui.devices.requested = true;
            self.bridge.ensure_device_state_subscribed();
        }
        let (Some(settings), Some(raw)) =
            (self.bridge.server_settings(), self.bridge.device_state())
        else {
            return self.loading_note(palette);
        };
        let state = parse_state(&raw);
        let hub_on = settings["enableDeviceSupport"].as_bool().unwrap_or(false);
        let agent_on = settings["enableAgentDeviceAccess"]
            .as_bool()
            .unwrap_or(false);
        let (_, busy) = hub_readiness(&state);
        let pending = self.settings_ui.devices.pending;
        let local = state.hosts.iter().find(|h| h.kind == "local");
        let version = |tool: Option<&Tool>| match tool {
            Some(tool) => tool_version(tool).map_or_else(
                || self.text("Not installed").to_string(),
                |v| format!("v{v}"),
            ),
            None => self.text("Version unknown").to_string(),
        };

        let hub_status = self.setup_status(&state, pending);
        let hub_switch = self.switch_of(
            palette,
            "device-hub",
            "Device hub",
            hub_on,
            move |this, on, _, cx| {
                let input = if on {
                    json!({ "enabled": true, "onboardingCompleted": true })
                } else {
                    json!({ "enabled": false, "agentAccessEnabled": false })
                };
                this.device_call(Pending::Hub, "device.configure", input, cx)
            },
            cx,
        );
        let hub_actions = self.device_tool_actions(
            palette,
            &state,
            local.and_then(|h| h.hub.as_ref()),
            Pending::UpdateHub,
            busy,
            cx,
        );
        let hub_row = ui::row(palette, self.text("Device hub"))
            .description(format!(
                "Open simulators and emulators in the Device panel. Hub: {}",
                version(local.and_then(|h| h.hub.as_ref()))
            ))
            .control(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .children(hub_status.map(|s| ui::note(palette, s)))
                    .child(hub_switch),
            )
            .below(hub_actions);

        let agent_status = self.setup_status(&state, pending);
        let agent_switch = self.switch_of(
            palette,
            "device-agent-access",
            "Agent device access",
            agent_on,
            move |this, on, _, cx| {
                this.device_call(
                    Pending::Agent,
                    "device.configure",
                    json!({ "agentAccessEnabled": on }),
                    cx,
                )
            },
            cx,
        );
        let agent_actions = self.device_tool_actions(
            palette,
            &state,
            local.and_then(|h| h.agent.as_ref()),
            Pending::UpdateAgent,
            busy,
            cx,
        );
        let agent_row = ui::row(palette, self.text("Agent device access"))
            .description(format!(
                "New agent sessions can open and drive these devices. agent-device: {}",
                version(local.and_then(|h| h.agent.as_ref()))
            ))
            .control(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .children(agent_status.map(|s| ui::note(palette, s)))
                    .child(agent_switch),
            )
            .below(agent_actions);

        let mut devices = self.section(palette, "Devices").row(hub_row).row(agent_row);
        if let Some(error) = &self.settings_ui.devices.error {
            devices = devices.row(ui::muted_row(palette, error.clone()));
        }

        let web = web_url(self.bridge.server(), "/settings/devices");
        let add = web_control(web, |url| {
            ui::ghost_button(
                palette,
                "devices-add-source",
                "external-link",
                self.text("Add source"),
            )
            .on_click(move |_, _, cx| crate::external::open(&url, cx))
        });
        let mut sources = self.section(palette, "Device sources").action(add);
        sources = sources.row(self.local_source_row(palette, local, &state, cx));
        for (index, (kind, host)) in configured_hosts(&settings).into_iter().enumerate() {
            sources =
                sources.row(self.configured_source_row(palette, index, &kind, &host, &state, cx));
        }
        ui::page().child(devices).child(sources).into_any_element()
    }

    fn platform_line(&self, host: Option<&Host>) -> String {
        let Some(host) = host else {
            return String::new();
        };
        host.platforms
            .iter()
            .map(|p| {
                let name = if p.platform == "ios" {
                    "iOS"
                } else {
                    "Android"
                };
                let status = if p.available {
                    self.text("Available").to_string()
                } else {
                    p.reason
                        .clone()
                        .unwrap_or_else(|| self.text("Not available").to_string())
                };
                format!("{name}: {status}")
            })
            .collect::<Vec<_>>()
            .join(" · ")
    }

    fn local_source_row(
        &self,
        palette: &AppPalette,
        local: Option<&Host>,
        state: &DeviceState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut row = self
            .row(
                palette,
                "Local simulators",
                "Simulators and emulators installed on this environment's machine.",
            )
            .below(ui::note(palette, self.platform_line(local)));
        if let Some(status) = local
            .and_then(|h| state.host_statuses.iter().find(|s| s.id == h.id))
            .filter(|s| s.status == "failed")
        {
            let refresh = ui::button(palette, "device-local-refresh", self.text("Refresh"))
                .disabled(self.settings_ui.devices.pending.is_some())
                .on_click(cx.listener(|this, _, _, cx| {
                    this.device_call(Pending::Retry, "device.list", json!({}), cx)
                }));
            row = row.control(refresh).below(
                ui::note(palette, status.detail.clone().unwrap_or_default())
                    .text_color(palette.error),
            );
        }
        row.into_any_element()
    }

    fn configured_source_row(
        &self,
        palette: &AppPalette,
        index: usize,
        kind: &str,
        host: &Value,
        state: &DeviceState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = text(host, "id").unwrap_or_default();
        let label = text(host, "label").unwrap_or_else(|| id.clone());
        let live = state.hosts.iter().find(|h| h.id == id);
        let status = state.host_statuses.iter().find(|s| s.id == id);
        let description = match kind {
            "ssh" => text(host, "target").unwrap_or_default(),
            "eas" => "Expo".to_owned(),
            _ => "Simlock".to_owned(),
        };
        let confirming = self.settings_ui.devices.confirm_remove.as_deref() == Some(id.as_str());
        let remove_id = id.clone();
        let retry_id = id.clone();
        let mut controls = div().flex().items_center().gap(px(4.0));
        if status.is_some_and(|s| s.status == "failed") && state.supports_host_retry {
            controls = controls.child(
                ui::ghost_label_button(
                    palette,
                    SharedString::from(format!("device-retry-{index}")),
                    self.text("Retry"),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.device_call(
                        Pending::Retry,
                        "device.list",
                        json!({ "retryHostId": retry_id }),
                        cx,
                    )
                })),
            );
        }
        controls = controls.child(
            ui::ghost_label_button(
                palette,
                SharedString::from(format!("device-remove-{index}")),
                self.text("Remove"),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.settings_ui.devices.confirm_remove = Some(remove_id.clone());
                cx.notify();
            })),
        );
        let mut row = ui::row(palette, SharedString::from(label.clone()))
            .description(description)
            .control(controls);
        let platforms = self.platform_line(live);
        if !platforms.is_empty() {
            row = row.below(ui::note(palette, platforms));
        }
        if let Some(status) = status.filter(|s| s.status == "failed") {
            row = row.below(
                ui::note(
                    palette,
                    status
                        .detail
                        .clone()
                        .unwrap_or_else(|| self.text("Can't connect").to_string()),
                )
                .text_color(palette.error),
            );
        }
        if confirming {
            let kind = kind.to_owned();
            let confirmed = id.clone();
            row =
                row.below(
                    div()
                        .flex()
                        .gap(px(8.0))
                        .child(
                            ui::button(palette, "device-remove-confirm", self.text("Remove"))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.settings_ui.devices.confirm_remove = None;
                                    this.remove_device_source(&kind, &confirmed, cx);
                                })),
                        )
                        .child(
                            ui::button(palette, "device-remove-cancel", self.text("Cancel"))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.settings_ui.devices.confirm_remove = None;
                                    cx.notify();
                                })),
                        ),
                );
        }
        row.into_any_element()
    }

    /// Removes a source from the setting that lists its kind, leaving the others as they are.
    fn remove_device_source(&mut self, kind: &str, id: &str, cx: &mut Context<Self>) {
        let key = settings_key(kind);
        let Some(settings) = self.bridge.server_settings() else {
            return;
        };
        let kept: Vec<Value> = settings
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|host| host.get("id").and_then(Value::as_str) != Some(id))
            .cloned()
            .collect();
        self.patch_settings(json!({ key: kept }), cx);
    }
}

fn settings_key(kind: &str) -> &'static str {
    match kind {
        "ssh" => "deviceHosts",
        "eas" => "easDeviceHosts",
        _ => "simlockDeviceHosts",
    }
}

/// The sources the settings list, each with its kind, in the web's order.
fn configured_hosts(settings: &Value) -> Vec<(String, Value)> {
    let simlock = settings["simlockDeviceHostsEnabled"]
        .as_bool()
        .unwrap_or(false);
    [
        ("ssh", "deviceHosts"),
        ("eas", "easDeviceHosts"),
        ("simlock", "simlockDeviceHosts"),
    ]
    .into_iter()
    .filter(|(kind, _)| *kind != "simlock" || simlock)
    .flat_map(|(kind, key)| {
        settings
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(move |host| (kind.to_owned(), host.clone()))
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool_json(running: Option<&str>, installed: &[&str]) -> Value {
        json!({"requiredVersion": "1.10.0", "installedVersions": installed, "runningVersion": running})
    }

    #[test]
    fn the_state_merges_every_kind_of_host() {
        let state = parse_state(&json!({
            "hostStatus": "idle",
            "hostStatuses": {"b": {"status": "failed", "detail": "no route"}, "a": {"status": "ready"}},
            "supportsToolUpdate": true,
            "hosts": [
                {"id": "local", "kind": "local", "label": "This machine",
                 "platforms": [{"platform": "ios", "available": true}, {"platform": "android", "available": false, "reason": "No SDK"}],
                 "tools": {"hub": tool_json(Some("1.9.0"), &["1.9.0"]), "agent": tool_json(None, &[])}},
                {"id": "b", "kind": "ssh", "label": "Build box", "platforms": []},
            ],
            "easHosts": [{"id": "e", "kind": "eas", "label": "Expo", "platforms": []}],
            "simlockHosts": [{"id": "s", "kind": "simlock", "label": "Pool", "platforms": []}],
        }));
        let kinds: Vec<_> = state.hosts.iter().map(|h| h.kind.as_str()).collect();
        assert_eq!(kinds, ["local", "ssh", "eas", "simlock"]);
        assert!(state.supports_tool_update && !state.supports_tool_inspection);
        assert_eq!(state.host_statuses[0].id, "a");
        let local = &state.hosts[0];
        assert_eq!(local.platforms[1].reason.as_deref(), Some("No SDK"));
        assert!(local.hub.as_ref().is_some_and(needs_update));
        assert_eq!(
            tool_version(local.hub.as_ref().unwrap()).as_deref(),
            Some("1.9.0")
        );
        assert_eq!(tool_version(local.agent.as_ref().unwrap()), None);
    }

    #[test]
    fn a_hub_is_busy_only_while_it_comes_up() {
        let mut state = DeviceState {
            host_status: "installing".into(),
            ..Default::default()
        };
        assert_eq!(hub_readiness(&state), (false, true));
        state.host_statuses.push(HostStatus {
            id: "x".into(),
            status: "ready".into(),
            detail: None,
        });
        assert_eq!(hub_readiness(&state), (true, false));
        state = DeviceState {
            host_status: "failed".into(),
            ..Default::default()
        };
        assert_eq!(hub_readiness(&state), (false, false));
    }

    #[test]
    fn versions_compare_by_number_and_the_required_one_wins_when_installed() {
        let tool = Tool {
            required: "1.2.0".into(),
            installed: vec!["1.10.0".into(), "1.2.0".into(), "1.9.0".into()],
            running: None,
        };
        assert_eq!(tool_version(&tool).as_deref(), Some("1.2.0"));
        let tool = Tool {
            required: "2.0.0".into(),
            ..tool
        };
        assert_eq!(tool_version(&tool).as_deref(), Some("1.10.0"));
        assert!(needs_update(&tool));
        assert!(numeric_cmp("1.9", "1.10").is_lt());
        assert!(numeric_cmp("1.2.0", "1.2.0").is_eq());
    }

    #[test]
    fn sources_come_from_the_settings_and_simlock_only_when_on() {
        let settings = json!({
            "deviceHosts": [{"id": "a", "label": "A", "target": "me@a"}],
            "easDeviceHosts": [{"id": "e", "label": "E"}],
            "simlockDeviceHosts": [{"id": "s", "label": "S"}],
            "simlockDeviceHostsEnabled": false,
        });
        let kinds: Vec<_> = configured_hosts(&settings)
            .into_iter()
            .map(|(k, _)| k)
            .collect();
        assert_eq!(kinds, ["ssh", "eas"]);
        let on = json!({"simlockDeviceHosts": [{"id": "s"}], "simlockDeviceHostsEnabled": true});
        assert_eq!(configured_hosts(&on).len(), 1);
        assert_eq!(settings_key("ssh"), "deviceHosts");
    }
}
