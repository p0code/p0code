use gpui_kit::{Context, Div, ParentElement as _, Styled as _, div, px};
use p0_protocol::{RPC_SERVER_UPDATE_SETTINGS, UsageAccessRequest};
use serde_json::{Value, json};

use crate::app::{P0App, readable_rpc_error};
use crate::settings::ui;
use crate::theme::AppPalette;

fn usage_locked(config: &p0_protocol::ServerConfig, id: &str) -> bool {
    let path = format!("providerInstances.{id}.usageAccess");
    config.managed_policy["lockedSettings"]
        .as_array()
        .is_some_and(|locked| {
            locked.iter().filter_map(Value::as_str).any(|key| {
                key == path
                    || path
                        .strip_prefix(key)
                        .is_some_and(|rest| rest.starts_with('.'))
            })
        })
}

fn reads_label(driver: &str) -> &'static str {
    match driver {
        "claudeAgent" | "grok" | "antigravity" => "Session history and sign-in",
        "opencode" => "Usage database and Go key",
        "cursor" => "Account usage from Cursor",
        _ => "Session history",
    }
}

impl P0App {
    pub(crate) fn usage_access_row(
        &self,
        provider: &p0_protocol::ServerProvider,
        settings: &Value,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<gpui_kit::AnyElement> {
        use gpui_kit::IntoElement as _;
        let config = self.bridge.server_config()?;
        if !self.bridge.can_manage_providers()
            || usage_locked(&config, &provider.instance_id)
            || !provider.enabled
            || !super::totals::PROVIDERS
                .iter()
                .any(|source| source.driver == provider.driver)
        {
            return None;
        }
        let id = provider.instance_id.clone();
        let driver = provider.driver.clone();
        let checked = settings["providerInstances"][&id]["usageAccess"] == "allowed";
        let toggle = self.switch_of(
            palette,
            gpui_kit::SharedString::from(format!("usage-access-{id}")),
            "Usage access",
            checked,
            move |app, allow, _, cx| {
                app.answer_usage_access(id.clone(), driver.clone(), allow, false, cx)
            },
            cx,
        );
        Some(
            self.row(palette, "Usage access", reads_label(&provider.driver))
                .control(toggle)
                .into_any_element(),
        )
    }

    pub(super) fn usage_access(
        &self,
        requests: &[UsageAccessRequest],
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        if !self.bridge.can_manage_providers() {
            return None;
        }
        let config = self.bridge.server_config()?;
        let mut section = self.section(palette, "Show agent usage?");
        let mut any = false;
        for (i, request) in requests.iter().enumerate() {
            let id = &request.instance_id;
            let Some(provider) = config
                .providers
                .iter()
                .find(|p| p.enabled && p.instance_id == *id && p.driver == request.driver)
            else {
                continue;
            };
            if usage_locked(&config, id)
                || !config.settings["providerInstances"][id]["usageAccess"].is_null()
            {
                continue;
            }
            any = true;
            let label = provider.display_name.as_deref().unwrap_or(id);
            let reads = reads_label(&request.driver);
            let mut row = ui::row(palette, label.to_owned()).description(self.text(reads));
            if !request.paths.is_empty() {
                row = row.below(ui::note(palette, request.paths.join("\n")));
            }
            if !self.usage_ui.saving_access {
                let subject = self.text("Usage access");
                let mut actions = div().flex().gap(px(6.0));
                for (allow, title) in [(false, "Don't allow"), (true, "Allow")] {
                    let title = self.text(title);
                    let accessible = format!("{title}, {subject}, {label}");
                    let request = request.clone();
                    actions = actions.child(
                        ui::button(palette, ("usage-choice", i * 2 + usize::from(allow)), title)
                            .accessibility_label(accessible)
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.answer_usage_access(
                                    request.instance_id.clone(),
                                    request.driver.clone(),
                                    allow,
                                    true,
                                    cx,
                                )
                            })),
                    );
                }
                row = row.control(actions);
            }
            section = section.row(row);
        }
        any.then(|| div().w_full().child(section))
    }

    fn answer_usage_access(
        &mut self,
        id: String,
        driver: String,
        allow: bool,
        unanswered_only: bool,
        cx: &mut Context<Self>,
    ) {
        if self.usage_ui.saving_access || !self.bridge.can_manage_providers() {
            return;
        }
        self.usage_ui.saving_access = true;
        let save = self.bridge.call(move |client| async move {
            if !client.settings_permissions().await?.manage_providers {
                return Err(p0_client::ClientError::Auth(
                    "This connection cannot change provider settings.".into(),
                ));
            }
            let config = client.get_config().await?;
            if usage_locked(&config, &id) {
                return Ok(());
            }
            let saved = &config.settings["providerInstances"][&id];
            if config
                .providers
                .iter()
                .any(|p| p.enabled && p.instance_id == id && p.driver == driver)
                && (!unanswered_only || saved["usageAccess"].is_null())
            {
                let mut instance = if saved.is_null() {
                    json!({"driver":driver})
                } else {
                    saved.clone()
                };
                instance["usageAccess"] = json!(if allow { "allowed" } else { "denied" });
                let input = json!({
                    "patch": {},
                    "providerInstanceMutation": {
                        "operation": "upsert",
                        "instanceId": id,
                        "instance": instance,
                    }
                });
                client
                    .request::<_, Value>(RPC_SERVER_UPDATE_SETTINGS, &input)
                    .await?;
            }
            Ok(())
        });
        cx.spawn(async move |this, cx| {
            let result = save.await;
            this.update(cx, |app, cx| {
                app.usage_ui.saving_access = false;
                match result {
                    Ok(()) => {
                        let costs = &mut app.usage_ui.costs;
                        costs.loaded.clear();
                        costs.shown = None;
                        costs.loading = false;
                        costs.generation += 1;
                        if app.view == crate::app::View::Usage && app.prefs.usage_tab.charted() {
                            app.load_usage(true, cx);
                        }
                    }
                    Err(err) => {
                        let message = readable_rpc_error(&err.to_string());
                        if unanswered_only {
                            app.usage_ui.costs.error = Some(message);
                        } else {
                            app.bridge.set_notice(message);
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }
}
