use std::collections::HashSet;

use gpui_kit::component::input::{InputState, Textarea, TextareaState};
use gpui_kit::{AppContext as _, Context, Entity, ParentElement as _, Window};
use serde_json::{Value, json};

use super::{Action, AppPalette, P0App, array, buttons, string, ui, valid_name};

type Field = Entity<InputState>;

pub(super) struct Form {
    previous: Option<Value>,
    fixed_transport: bool,
    changed: bool,
    name: Field,
    http: bool,
    command: Field,
    args: Entity<TextareaState>,
    original_args: Vec<String>,
    url: Field,
    vars: Vec<Variable>,
    manual: bool,
    client: Field,
    secret: Field,
    saved_secret: bool,
    issuer: Field,
    endpoint: Field,
}

struct Variable {
    name: Field,
    value: Field,
    saved: Option<String>,
    sensitive: bool,
}

fn field(value: &str, masked: bool, window: &mut Window, cx: &mut Context<P0App>) -> Field {
    cx.new(|cx| {
        let mut input = InputState::new(window, cx).masked(masked);
        input.set_value(value.to_owned(), window, cx);
        input
    })
}

impl Variable {
    fn new(v: &Value, window: &mut Window, cx: &mut Context<P0App>) -> Self {
        let sensitive = v["sensitive"].as_bool().unwrap_or(true);
        let name = string(&v["name"]);
        Self {
            name: field(name, false, window, cx),
            value: field(string(&v["value"]), sensitive, window, cx),
            saved: (v["valueRedacted"] == true).then(|| name.to_owned()),
            sensitive,
        }
    }
}

fn web_url(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
}

// The server expands environment references, including ones used in the port.
fn server_url(mut raw: &str) -> bool {
    let mut filled = String::new();
    while let Some((prefix, rest)) = raw.split_once("${") {
        let Some((reference, tail)) = rest.split_once('}') else {
            return false;
        };
        let key = reference
            .strip_prefix("env:")
            .unwrap_or(reference)
            .split(":-")
            .next()
            .unwrap_or_default();
        if key.is_empty()
            || key.as_bytes()[0].is_ascii_digit()
            || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return false;
        }
        if filled.is_empty() && prefix.is_empty() {
            return true;
        }
        filled.push_str(prefix);
        filled.push(
            if filled
                .trim_end_matches(|c: char| c.is_ascii_digit())
                .ends_with(':')
            {
                '0'
            } else {
                'x'
            },
        );
        raw = tail;
    }
    filled.push_str(raw);
    web_url(&filled)
}

impl Form {
    pub(super) fn check_current(&mut self, configs: &Value, cx: &Context<P0App>) {
        if let Some(previous) = &self.previous {
            self.changed |= configs.get(self.name.read(cx).value().as_str()) != Some(previous);
        }
    }

    fn build(
        &self,
        configs: &Value,
        cx: &Context<P0App>,
    ) -> Result<(String, Action), &'static str> {
        let read = |field: &Field| field.read(cx).value().trim().to_owned();
        let name = read(&self.name);
        if !valid_name(&name) {
            return Err(
                "Use up to 48 lowercase letters, digits, - and _, starting with a letter. t3-code and t3-code-direct are reserved.",
            );
        }
        if self.changed || self.previous.as_ref() != configs.get(name.as_str()) {
            return Err(if self.previous.is_some() {
                "This server changed or was removed. Close the editor and try again."
            } else {
                "p0code already has a server with this name."
            });
        }
        let mut vars = Vec::new();
        let mut seen = HashSet::new();
        for v in &self.vars {
            let key = read(&v.name);
            if key.is_empty()
                || key
                    .chars()
                    .any(|c| c.is_whitespace() || c == '=' || c == ':')
            {
                return Err("Give each variable or header a name without spaces, = or :");
            }
            if !seen.insert(if self.http {
                key.to_lowercase()
            } else {
                key.clone()
            }) {
                return Err("This name is already used above.");
            }
            let value = v.value.read(cx).value().to_string();
            let mut entry = json!({"name":key,"value":value,"sensitive":v.sensitive});
            if value.is_empty() {
                if let Some(old) = &v.saved {
                    entry["sensitive"] = json!(true);
                    entry["valueRedacted"] = json!(true);
                    if old != &key {
                        entry["storedAs"] = json!({"server":name,"variable":old});
                    }
                } else if v.sensitive {
                    return Err("Enter a value, or remove it.");
                }
            }
            vars.push(entry);
        }
        let transport = if self.http {
            let url = read(&self.url);
            if !server_url(&url) {
                return Err("Enter an http:// or https:// URL.");
            }
            let mut t = json!({"type":"http","url":url,"headers":vars});
            if self.manual {
                let id = read(&self.client);
                if id.is_empty() {
                    return Err("Enter the client ID you registered.");
                }
                let mut oauth = json!({"clientId":id});
                for (key, value) in [
                    ("issuer", read(&self.issuer)),
                    ("tokenEndpoint", read(&self.endpoint)),
                ] {
                    if !value.is_empty() {
                        if !web_url(&value) {
                            return Err("Enter an http:// or https:// URL.");
                        }
                        oauth[key] = json!(value);
                    }
                }
                let secret = self.secret.read(cx).value().to_string();
                if !secret.is_empty() {
                    oauth["clientSecret"] = json!({"sensitive":true,"value":secret});
                } else if self.saved_secret {
                    oauth["clientSecret"] =
                        json!({"sensitive":true,"value":"","valueRedacted":true});
                }
                t["oauth"] = oauth;
            }
            t
        } else {
            let command = read(&self.command);
            if command.is_empty() {
                return Err("Enter the command that starts the server.");
            }
            let text = self.args.read(cx).value();
            let args = if text.as_str() == self.original_args.join("\n") {
                self.original_args.clone()
            } else {
                text.split('\n')
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .collect()
            };
            json!({"type":"stdio","command":command,"args":args,"env":vars})
        };
        let enabled = self
            .previous
            .as_ref()
            .and_then(|c| c["enabled"].as_bool())
            .unwrap_or(true);
        let revoke = self.previous.as_ref().is_some_and(|c| {
            c["transport"]["type"] == "http" && c["transport"]["url"] != transport["url"]
        });
        Ok((
            name,
            Action::Save {
                config: json!({"enabled":enabled,"transport":transport}),
                revoke,
                added: self.previous.is_none(),
            },
        ))
    }
}

impl P0App {
    pub(super) fn edit_tool(
        &mut self,
        name: String,
        config: Value,
        edit: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let t = &config["transport"];
        let http = t["type"] == "http";
        let oauth = &t["oauth"];
        let original_args = array(&t["args"])
            .iter()
            .map(|a| string(a).to_owned())
            .collect::<Vec<_>>();
        let args = cx.new(|cx| {
            let mut state = TextareaState::new(window, cx).auto_grow(2, 8);
            state.set_value(original_args.join("\n"), window, cx);
            state
        });
        let state = &mut self.settings_ui.tools;
        state.error = None;
        state.form = Some(Form {
            previous: edit.then(|| config.clone()),
            fixed_transport: !t.is_null(),
            changed: false,
            name: field(&name, false, window, cx),
            http,
            command: field(string(&t["command"]), false, window, cx),
            args,
            original_args,
            url: field(string(&t["url"]), false, window, cx),
            vars: array(&t[if http { "headers" } else { "env" }])
                .iter()
                .map(|v| Variable::new(v, window, cx))
                .collect(),
            manual: !oauth.is_null(),
            client: field(string(&oauth["clientId"]), false, window, cx),
            secret: field(string(&oauth["clientSecret"]["value"]), true, window, cx),
            saved_secret: oauth["clientSecret"]["valueRedacted"] == true,
            issuer: field(string(&oauth["issuer"]), false, window, cx),
            endpoint: field(string(&oauth["tokenEndpoint"]), false, window, cx),
        });
        cx.notify();
    }

    pub(super) fn tool_form(&self, p: &AppPalette, cx: &mut Context<Self>) -> ui::Section {
        let form = self.settings_ui.tools.form.as_ref().unwrap();
        let edit = form.previous.is_some();
        let mut section = self.section(
            p,
            if edit {
                "Edit MCP server"
            } else {
                "Add an MCP server"
            },
        );
        let input =
            |label: &str, f: &Field| ui::row(p, self.text(label)).below(ui::input(f, 640.0));
        if edit {
            section = section.row(ui::row(p, form.name.read(cx).value()));
        } else {
            section = section.row(input("Name", &form.name));
        }
        if !form.fixed_transport {
            section = section.row(ui::row(p, self.text("How p0code reaches it")).control(
                self.select_of(
                    p,
                    "tools-kind",
                    150.,
                    &[(false, "Command"), (true, "URL")],
                    form.http,
                    |app, http, _, cx| {
                        if let Some(f) = &mut app.settings_ui.tools.form {
                            f.http = http;
                            cx.notify();
                        }
                    },
                    cx,
                ),
            ));
        }
        if form.http {
            section = section.row(input("URL", &form.url));
        } else {
            section = section.row(input("Command", &form.command)).row(
                ui::row(p, self.text("Arguments, one per line")).below(Textarea::new(&form.args)),
            );
        }
        let add = if form.http {
            "Add header"
        } else {
            "Add variable"
        };
        section =
            section.row(
                ui::row(
                    p,
                    self.text(if form.http {
                        "Headers"
                    } else {
                        "Environment variables"
                    }),
                )
                .control(ui::button(p, "tools-var", self.text(add)).on_click(
                    cx.listener(|app, _, window, cx| {
                        if let Some(f) = &mut app.settings_ui.tools.form {
                            f.vars.push(Variable::new(&Value::Null, window, cx));
                            cx.notify();
                        }
                    }),
                )),
            );
        for (i, v) in form.vars.iter().enumerate() {
            let mut row = ui::row(
                p,
                self.text(if form.http {
                    "Header name"
                } else {
                    "Variable name"
                }),
            )
            .below(ui::input(&v.name, 640.0))
            .below(ui::note(
                p,
                self.text(if v.saved.is_some() {
                    "Leave blank to keep the saved value."
                } else {
                    "Value"
                }),
            ))
            .below(ui::input(&v.value, 640.0));
            let mut controls = buttons();
            if v.saved.is_none() {
                controls = controls
                    .child(ui::note(p, self.text("Secret")))
                    .child(self.switch_of(
                        p,
                        ("tools-mask", i),
                        "Secret",
                        v.sensitive,
                        move |app, masked, window, cx| {
                            if let Some(v) = app
                                .settings_ui
                                .tools
                                .form
                                .as_mut()
                                .and_then(|f| f.vars.get_mut(i))
                            {
                                v.sensitive = masked;
                                v.value
                                    .update(cx, |field, cx| field.set_masked(masked, window, cx));
                                cx.notify();
                            }
                        },
                        cx,
                    ));
            }
            row = row.control(controls.child(
                ui::button(p, ("tools-delete", i), self.text("Remove")).on_click(cx.listener(
                    move |app, _, _, cx| {
                        if let Some(f) = &mut app.settings_ui.tools.form
                            && i < f.vars.len()
                        {
                            f.vars.remove(i);
                            cx.notify();
                        }
                    },
                )),
            ));
            section = section.row(row);
        }
        if form.http {
            section = section.row(ui::row(p, self.text("Client registration")).control(
                self.select_of(
                    p,
                    "tools-oauth",
                    150.,
                    &[(false, "Automatic"), (true, "Manual")],
                    form.manual,
                    |app, manual, _, cx| {
                        if let Some(f) = &mut app.settings_ui.tools.form {
                            f.manual = manual;
                            cx.notify();
                        }
                    },
                    cx,
                ),
            ));
            if form.manual {
                let mut secret = input("Client secret", &form.secret);
                if form.saved_secret {
                    secret = secret.description(self.text("Leave blank to keep the saved value."));
                }
                section = section
                    .row(input("Client ID", &form.client))
                    .row(secret)
                    .row(input("Issuer, if not the server's own", &form.issuer))
                    .row(input(
                        "Token endpoint, if not on the issuer's address",
                        &form.endpoint,
                    ));
            }
        }

        let save = ui::button(
            p,
            "tools-save",
            self.text(if edit { "Save" } else { "Add server" }),
        )
        .on_click(cx.listener(move |app, _, _, cx| {
            let Some(form) = &app.settings_ui.tools.form else {
                return;
            };
            let Some(result) = app
                .bridge
                .read_settings(&p0_client::EnvKey::Local, |settings| {
                    form.build(&settings["mcpServers"], cx)
                })
            else {
                return;
            };
            match result {
                Ok((name, action)) if !app.tools_locked(Some(&name)) => {
                    app.tool_action(name, action, cx)
                }
                result => {
                    app.settings_ui.tools.error =
                        Some(app.text(result.err().unwrap_or("Managed")).to_string());
                    cx.notify();
                }
            }
        }));
        section.row(
            ui::row(p, self.text("Every agent in this environment gets it.")).control(
                buttons().child(save).child(
                    ui::button(p, "tools-dismiss", self.text("Cancel"))
                        .on_click(cx.listener(|app, _, _, cx| app.cancel_tool(cx))),
                ),
            ),
        )
    }
}
