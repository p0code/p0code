//! Environment-wide MCP servers and gateway grants. Agent configs are read only.
mod form;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::InputState;
use gpui_kit::{
    AnyElement, ClipboardItem, Context, Entity, IntoElement as _, ParentElement as _, Styled as _,
    Window, div, px,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

use crate::app::{P0App, readable_rpc_error};
use crate::settings::ui;
use crate::theme::AppPalette;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Server {
    name: String,
    summary: String,
    sign_in: String,
    unavailable: Option<String>,
}

impl Server {
    fn rank(&self) -> (usize, usize) {
        let reason = self.unavailable.as_deref();
        let available = matches!(reason, None | Some("labs-off"));
        match self.sign_in.as_str() {
            "signed-in" => (0, usize::from(!available)),
            "signed-out" if available => (1, 0),
            _ => (
                2,
                match reason {
                    Some("turned-off") => 3,
                    Some("insecure-address") => 2,
                    Some("runs-locally") => 1,
                    _ if self.sign_in == "unreachable" => 0,
                    _ => 1,
                },
            ),
        }
    }

    fn note(&self, config: &Value) -> &'static str {
        match self.unavailable.as_deref() {
            Some("turned-off") => "Turned off",
            Some("runs-locally") => "Local",
            Some("insecure-address") => "Plain HTTP",
            _ if self.sign_in == "unreachable" => "Unreachable",
            _ if self.sign_in == "no-sign-in"
                && !array(&config["transport"]["headers"]).is_empty() =>
            {
                "Headers"
            }
            _ if self.sign_in == "no-sign-in" => "No sign-in",
            _ => "",
        }
    }
}

#[derive(Deserialize)]
struct Gateway {
    enabled: bool,
    servers: Vec<Server>,
}
#[derive(Deserialize)]
struct Agents {
    servers: Vec<Value>,
}

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

#[derive(Default)]
pub struct ToolsUiState {
    generation: u64,
    active: bool,
    gateway: Option<Result<Gateway, String>>,
    agents: Option<Result<Agents, String>>,
    manage: bool,
    write: bool,
    sign_in_next: Option<String>,
    filter: String,
    busy: bool,
    error: Option<String>,
    form: Option<form::Form>,
    removing: Option<String>,
    login: Option<(String, String, Option<Entity<InputState>>)>,
    snapshot: Value,
    gateway_enabled: bool,
}

impl ToolsUiState {
    pub(crate) fn leave(&mut self) {
        if self.active {
            *self = Self {
                generation: self.generation + 1,
                ..Self::default()
            };
        }
    }
}

enum Action {
    Start,
    Finish(String),
    SignOut,
    Save {
        config: Value,
        revoke: bool,
        added: bool,
    },
}

fn buttons() -> gpui_kit::Div {
    div().flex().flex_wrap().items_center().gap(px(6.0))
}

impl P0App {
    fn tools_locked(&self, name: Option<&str>) -> bool {
        let Some(config) = self.bridge.server_config() else {
            return true;
        };
        array(&config.managed_policy["lockedSettings"])
            .iter()
            .any(|v| {
                let key = string(v);
                key == "mcpServers"
                    || name.is_some_and(|name| {
                        key.strip_prefix("mcpServers.")
                            .is_some_and(|path| path.split('.').next() == Some(name))
                    })
            })
    }

    fn refresh_tools(&mut self, next: Option<String>, cx: &mut Context<Self>) {
        let state = &mut self.settings_ui.tools;
        state.generation += 1;
        let generation = state.generation;
        state.active = true;
        if next.is_some() {
            state.sign_in_next = next;
        }
        state.gateway = None;
        state.agents = None;
        let gateway = self
            .bridge
            .query_local::<_, Gateway>("mcpGateway.servers", json!({}));
        let agents = self.bridge.call(|client| async move {
            let (manage, write) = if client.server_address().socket().is_some() {
                (true, true)
            } else {
                let session = client.settings_session().await?;
                let grants = |scope: &str| {
                    let permissions = session["permissions"].as_array();
                    let scopes = permissions
                        .map(Vec::as_slice)
                        .unwrap_or_else(|| array(&session["scopes"]));
                    session["authenticated"] == true
                        && (scopes.iter().any(|s| s == scope)
                            || (permissions.is_none()
                                && session["auth"]["serverUpdateScope"].is_null()
                                && scopes.iter().any(|s| s == "orchestration:operate")))
                };
                (grants("providers:manage"), grants("settings:write"))
            };
            let list = if manage {
                client
                    .request::<_, Agents>("tools.agentMcpServers", &json!({}))
                    .await
                    .map_err(|e| readable_rpc_error(&e.to_string()))
            } else {
                Ok(Agents { servers: vec![] })
            };
            Ok((manage, write, list))
        });
        cx.spawn(async move |this, cx| {
            let result = gateway.await.map_err(|e| readable_rpc_error(&e));
            this.update(cx, |app, cx| {
                let state = &mut app.settings_ui.tools;
                if state.generation != generation {
                    return;
                }
                let mut result = result;
                let mut start = None;
                if let Ok(list) = &mut result {
                    list.servers
                        .sort_by(|a, b| a.rank().cmp(&b.rank()).then_with(|| a.name.cmp(&b.name)));
                    start = state.sign_in_next.take().filter(|name| {
                        list.servers.iter().any(|s| {
                            &s.name == name && s.sign_in == "signed-out" && s.unavailable.is_none()
                        })
                    });
                }
                state.gateway = Some(result);
                if let Some(name) = start {
                    app.tool_action(name, Action::Start, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.spawn(async move |this, cx| {
            let result = agents.await;
            this.update(cx, |app, cx| {
                let state = &mut app.settings_ui.tools;
                if state.generation == generation {
                    let (manage, write, list) = result.unwrap_or_else(|e| {
                        (false, false, Err(readable_rpc_error(&e.to_string())))
                    });
                    state.manage = manage;
                    state.write = write;
                    state.agents = Some(list);
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    fn tool_action(&mut self, name: String, action: Action, cx: &mut Context<Self>) {
        if self.settings_ui.tools.busy {
            return;
        }
        if !self.settings_ui.tools.manage
            || (matches!(&action, Action::Save { .. })
                && (!self.settings_ui.tools.write || self.tools_locked(Some(&name))))
        {
            self.settings_ui.tools.error =
                Some("This connection cannot change this server.".into());
            cx.notify();
            return;
        }
        let state = &mut self.settings_ui.tools;
        state.busy = true;
        state.error = None;
        let generation = state.generation;
        let next = match &action {
            Action::Save {
                config,
                added: true,
                ..
            } if config["transport"]["type"] == "http" => Some(name.clone()),
            _ => None,
        };
        let server = name.clone();
        let run = self.bridge.call(move |client| async move {
            let input = json!({"server":server});
            if matches!(&action, Action::SignOut | Action::Save { revoke: true, .. }) {
                client
                    .request::<_, Value>("mcpGateway.signOut", &input)
                    .await?;
            }
            match action {
                Action::Start => {
                    let result: Value = client.request("mcpGateway.signIn.start", &input).await?;
                    return Ok(result["authorizationUrl"].as_str().map(str::to_owned));
                }
                Action::Finish(callback) => {
                    client
                        .request::<_, Value>(
                            "mcpGateway.signIn.complete",
                            &json!({"server":server,"callbackUrl":callback}),
                        )
                        .await?;
                }
                Action::Save { config, .. } => {
                    client
                        .update_settings(&json!({"mcpServers":{(server):config}}))
                        .await?;
                }
                Action::SignOut => {}
            }
            Ok(None)
        });
        cx.spawn(async move |this, cx| {
            let result = run.await;
            this.update(cx, |app, cx| {
                let state = &mut app.settings_ui.tools;
                if state.generation != generation {
                    return;
                }
                state.busy = false;
                match result {
                    Err(e) => state.error = Some(readable_rpc_error(&e.to_string())),
                    Ok(Some(url)) => state.login = Some((name, url, None)),
                    Ok(None) => {
                        state.form = None;
                        state.removing = None;
                        state.login = None;
                        if let Some(configs) = app
                            .bridge
                            .read_settings(&p0_client::EnvKey::Local, |s| s["mcpServers"].clone())
                        {
                            state.snapshot = configs;
                        }
                        app.refresh_tools(next, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn cancel_tool(&mut self, cx: &mut Context<Self>) {
        let state = &mut self.settings_ui.tools;
        state.form = None;
        state.login = None;
        state.removing = None;
        state.error = None;
        cx.notify();
    }

    pub(crate) fn render_tools(
        &mut self,
        p: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some((configs, enabled)) = self.bridge.read_settings(&p0_client::EnvKey::Local, |s| {
            (s["mcpServers"].clone(), s["mcpGatewayEnabled"] == true)
        }) else {
            return self.loading_note(p);
        };
        let state = &mut self.settings_ui.tools;
        if !state.active
            || (!state.busy && (state.snapshot != configs || state.gateway_enabled != enabled))
        {
            state.snapshot = configs.clone();
            state.gateway_enabled = enabled;
            self.refresh_tools(None, cx);
        }
        let mut page = ui::page();
        let state = &mut self.settings_ui.tools;
        if let Some(error) = &state.error {
            page = page.child(ui::note(p, error.clone()).text_color(p.error));
        }
        if state.busy {
            return page.child(self.loading_note(p)).into_any_element();
        }
        if let Some(form) = &mut state.form {
            form.check_current(&configs, cx);
            return page.child(self.tool_form(p, cx)).into_any_element();
        }
        let cancel = ui::button(p, "tools-cancel", self.text("Cancel"))
            .on_click(cx.listener(|app, _, _, cx| app.cancel_tool(cx)));
        if let Some(name) = self.settings_ui.tools.removing.clone() {
            let title = format!("Remove {name}?");
            let revoke = configs[&name]["transport"]["type"] == "http";
            let confirm = ui::button(p, "tools-confirm", self.text("Remove"))
                .disabled(self.tools_locked(Some(&name)) || configs[&name].is_null())
                .on_click(cx.listener(move |app, _, _, cx| {
                    app.tool_action(
                        name.clone(),
                        Action::Save {
                            config: Value::Null,
                            revoke,
                            added: false,
                        },
                        cx,
                    )
                }));
            let row = ui::row(p, title)
                .description("This removes the server for every agent in this environment and clears its HTTP sign-in.")
                .below(buttons().child(confirm).child(cancel));
            return page
                .child(self.section(p, "MCP servers").row(row))
                .into_any_element();
        }
        if let Some((server, url, slot)) = &mut self.settings_ui.tools.login {
            let title = format!("Sign in to {server}");
            let name = server.clone();
            let open = url.clone();
            let copy = url.clone();
            let field = ui::field(slot, String::new(), "http://localhost/…".into(), window, cx);
            let input = ui::input(&field, 640.0);
            let actions = buttons()
                .child(
                    ui::button(p, "tools-open", self.text("Open sign-in page"))
                        .on_click(move |_, _, cx| crate::external::open(&open, cx)),
                )
                .child(
                    ui::button(p, "tools-copy", self.text("Copy link")).on_click(
                        move |_, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))
                        },
                    ),
                )
                .child(
                    ui::button(p, "tools-finish", self.text("Finish sign-in")).on_click(
                        cx.listener(move |app, _, _, cx| {
                            let callback = field.read(cx).value().trim().to_owned();
                            if callback.is_empty() || callback.len() > 16384 {
                                app.settings_ui.tools.error =
                                    Some("Paste the address your browser opened.".into());
                                cx.notify();
                                return;
                            }
                            app.tool_action(name.clone(), Action::Finish(callback), cx);
                        }),
                    ),
                )
                .child(cancel);
            let instruction = self.text("Approve access in your browser. It then opens a page that may not load: copy that page's address and paste it here.");
            let row = ui::row(p, title)
                .description(instruction)
                .below(input)
                .below(actions);
            return page
                .child(self.section(p, "MCP servers").row(row))
                .into_any_element();
        }
        let state = &self.settings_ui.tools;
        let manage =
            state.manage && (state.sign_in_next.is_none() || matches!(state.gateway, Some(Err(_))));
        let add = manage && state.write && !self.tools_locked(None);
        let mut actions = buttons().child(
            ui::button(p, "tools-refresh", self.text("Check again")).on_click(cx.listener(
                |app, _, _, cx| {
                    app.settings_ui.tools.error = None;
                    app.refresh_tools(None, cx);
                    cx.notify();
                },
            )),
        );
        if add {
            actions = actions.child(
                ui::button(p, "tools-add", self.text("Add server")).on_click(cx.listener(
                    |app, _, window, cx| {
                        app.edit_tool(String::new(), Value::Null, false, window, cx)
                    },
                )),
            );
        }
        let mut section = self.section(p, "MCP servers").action(actions);
        if manage && !state.write {
            section = section.row(ui::muted_row(p,self.text("This connection lacks permission to change settings on the selected environment.")));
        }
        match &state.gateway {
            None => section = section.row(self.loading_note(p)),
            Some(Err(e)) => section = section.row(ui::muted_row(p, e.clone())),
            Some(Ok(list)) => {
                if list.servers.is_empty() {
                    section = section.row(self.row(
                        p,
                        "No MCP servers",
                        "No MCP servers configured on this environment.",
                    ));
                }
                if !list.enabled
                    && list.servers.iter().any(|s| {
                        s.unavailable.as_deref() == Some("labs-off")
                            && matches!(s.sign_in.as_str(), "signed-in" | "signed-out")
                    })
                {
                    section = section.row(
                        self.row(
                            p,
                            "MCP gateway",
                            "The MCP gateway is off. Turn it on in Labs to use sign-ins here.",
                        )
                        .control(
                            ui::button(p, "tools-labs", self.text("Labs")).on_click(cx.listener(
                                |app, _, _, cx| app.select_settings_section("/settings/labs", cx),
                            )),
                        ),
                    );
                }
                let mut group = None;
                for (i, s) in list.servers.iter().enumerate() {
                    let rank = s.rank().0;
                    if group != Some(rank) && (rank != 2 || group.is_some()) {
                        section = section.row(ui::muted_row(
                            p,
                            self.text(["Signed in", "Needs sign-in", "Other servers"][rank]),
                        ));
                    }
                    group = Some(rank);
                    let config = &configs[&s.name];
                    let mut row = ui::row(p, s.name.clone()).description(s.summary.clone());
                    let mut controls = buttons();
                    let note = s.note(config);
                    if !note.is_empty() {
                        controls = controls.child(ui::note(p, self.text(note)));
                    }
                    if manage && (rank == 0 || rank == 1) {
                        let server = s.name.clone();
                        controls = controls.child(
                            ui::button(
                                p,
                                ("tools-auth", i),
                                self.text(if rank == 0 { "Sign out" } else { "Sign in" }),
                            )
                            .disabled(rank == 1 && s.unavailable.is_some())
                            .on_click(cx.listener(
                                move |app, _, _, cx| {
                                    app.tool_action(
                                        server.clone(),
                                        if rank == 0 {
                                            Action::SignOut
                                        } else {
                                            Action::Start
                                        },
                                        cx,
                                    )
                                },
                            )),
                        );
                    }
                    if self.tools_locked(Some(&s.name)) {
                        controls = controls.child(ui::note(p, self.text("Managed")));
                    } else if manage && state.write && !config.is_null() {
                        let edit = s.name.clone();
                        let remove = edit.clone();
                        let saved = config.clone();
                        controls = controls
                            .child(
                                ui::button(p, ("tools-edit", i), self.text("Edit")).on_click(
                                    cx.listener(move |app, _, window, cx| {
                                        app.edit_tool(edit.clone(), saved.clone(), true, window, cx)
                                    }),
                                ),
                            )
                            .child(
                                ui::button(p, ("tools-remove", i), self.text("Remove")).on_click(
                                    cx.listener(move |app, _, _, cx| {
                                        app.settings_ui.tools.removing = Some(remove.clone());
                                        cx.notify();
                                    }),
                                ),
                            );
                    }
                    row = row.control(controls);
                    section = section.row(row);
                }
            }
        }
        page = page.child(section);
        if manage || !matches!(state.agents, Some(Ok(_))) {
            page = page.child(self.agent_tools(p, &configs, add, cx));
        }
        page.into_any_element()
    }

    fn agent_tools(
        &self,
        p: &AppPalette,
        configs: &Value,
        add: bool,
        cx: &mut Context<Self>,
    ) -> ui::Section {
        let state = &self.settings_ui.tools;
        let mut section = self.section(p, "Found in your agents");
        let agents = match &state.agents {
            None => return section.row(self.loading_note(p)),
            Some(Err(e)) => return section.row(ui::muted_row(p, e.clone())),
            Some(Ok(list)) => &list.servers,
        };
        let drivers: BTreeMap<_, _> = agents
            .iter()
            .flat_map(|s| array(&s["sources"]))
            .map(|s| (string(&s["driver"]).to_owned(), string(&s["agent"])))
            .collect();
        let filter = if drivers.contains_key(&state.filter) {
            state.filter.clone()
        } else {
            String::new()
        };
        if drivers.len() > 1 {
            let options = std::iter::once((String::new(), "All agents"))
                .chain(drivers)
                .collect::<Vec<_>>();
            section = section.action(self.select_of(
                p,
                "tools-agent",
                168.,
                &options,
                filter.clone(),
                |app, value, _, cx| {
                    app.settings_ui.tools.filter = value;
                    cx.notify();
                },
                cx,
            ));
        }
        if agents.is_empty() {
            return section.row(ui::muted_row(p, self.text("No MCP servers found.")));
        }
        let description = self.text("Servers from your agents' own configs. Adding one copies it to p0code without changing their files.");
        section = section.row(ui::muted_row(p, description));
        let mut rows = Vec::new();
        for server in agents {
            let sources = array(&server["sources"]);
            if !filter.is_empty() && !sources.iter().any(|s| s["driver"] == filter) {
                continue;
            }
            let name = string(&server["name"]);
            let transport = &server["transport"];
            let base = name_base(name);
            let added = configs.as_object().is_some_and(|map| {
                map.iter().any(|(key, c)| {
                    suggested(&base, key) && same_transport(transport, &c["transport"])
                })
            });
            let rank = if transport.is_null() {
                2
            } else if added {
                1
            } else {
                0
            };
            rows.push((rank, name, server, base));
        }
        rows.sort_by_key(|(rank, name, ..)| (*rank, *name));
        for (i, (rank, name, server, base)) in rows.into_iter().enumerate() {
            let t = &server["transport"];
            let mut details = vec![match string(&t["type"]) {
                "http" => string(&t["url"]).to_owned(),
                "stdio" => std::iter::once(string(&t["command"]))
                    .chain(array(&t["args"]).iter().map(string))
                    .collect::<Vec<_>>()
                    .join(" "),
                _ if server["unsupported"] == "sse" => "SSE is not supported.".into(),
                _ => "Unsupported configuration".into(),
            }];
            for source in array(&server["sources"]) {
                let mut label = string(&source["agent"]).to_owned();
                if let Some(project) = source["project"].as_str() {
                    label.push_str(&format!(" · {project}"));
                }
                if source["disabled"] == true {
                    label.push_str(" · Disabled");
                }
                details.push(format!("{label} ({})", string(&source["file"])));
            }
            for (key, label) in [
                ("dropped", "Not imported"),
                ("valuesToEnter", "Enter again"),
            ] {
                let items = array(&server[key]);
                if !items.is_empty() {
                    details.push(format!(
                        "{label}: {}",
                        items.iter().map(string).collect::<Vec<_>>().join(", ")
                    ));
                }
            }
            let mut row = ui::row(p, name.to_owned()).description(details.join("\n"));
            if rank == 1 {
                row = row.control(ui::note(p, self.text("Added")));
            } else if rank == 0 && add {
                let key = (1usize..)
                    .map(|n| numbered(&base, n))
                    .find(|k| valid_name(k) && configs.get(k.as_str()).is_none())
                    .unwrap();
                let config = json!({"transport":t});
                row = row.control(
                    ui::button(p, ("tools-import", i), self.text("Add")).on_click(cx.listener(
                        move |app, _, window, cx| {
                            app.edit_tool(key.clone(), config.clone(), false, window, cx)
                        },
                    )),
                );
            }
            section = section.row(row);
        }
        section
    }
}

fn valid_name(s: &str) -> bool {
    s.len() <= 48
        && !matches!(s, "t3-code" | "t3-code-direct")
        && s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_'))
}

fn name_base(name: &str) -> String {
    let mut base = String::new();
    let mut gap = false;
    for c in name.to_ascii_lowercase().chars() {
        if base.is_empty() && !c.is_ascii_lowercase() {
            continue;
        }
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
            if gap {
                base.push('-');
                gap = false;
            }
            base.push(c);
        } else {
            gap = true;
        }
    }
    base.truncate(base.trim_end_matches('-').len().min(48));
    if base.is_empty() {
        "server".into()
    } else {
        base
    }
}

fn numbered(base: &str, n: usize) -> String {
    if n == 1 {
        return base.to_owned();
    }
    let suffix = format!("-{n}");
    format!("{}{suffix}", &base[..base.len().min(48 - suffix.len())])
}

fn suggested(base: &str, name: &str) -> bool {
    base == name
        || name
            .rsplit_once('-')
            .and_then(|(_, n)| n.parse::<usize>().ok())
            .is_some_and(|n| n >= 2 && name == numbered(base, n))
}

fn same_transport(found: &Value, saved: &Value) -> bool {
    if found.is_null() || found["type"] != saved["type"] {
        return false;
    }
    let http = found["type"] == "http";
    if http && found["url"] != saved["url"]
        || !http && (found["command"] != saved["command"] || found["args"] != saved["args"])
    {
        return false;
    }
    let key = if http { "headers" } else { "env" };
    let vars = array(&found[key]);
    let ours = array(&saved[key]);
    vars.len() == ours.len()
        && vars.iter().all(|v| {
            ours.iter().any(|o| {
                v["name"] == o["name"] && (v["sensitive"] == true || v["value"] == o["value"])
            })
        })
}
