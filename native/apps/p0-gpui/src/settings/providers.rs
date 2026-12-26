//! Providers & models settings (`/settings/providers`): reads live provider state from
//! `server.getConfig` and instance/model preferences from `server.getSettings`, writing updates
//! through `server.updateSettings` and `server.refreshProviders`.

use std::collections::{HashMap, HashSet};

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Subscription,
    Window, div, img, px,
};
use p0_protocol::{ServerProvider, ServerProviderState};
use p0_theme as tokens;
use serde_json::{Map, Value, json};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

#[derive(Default)]
pub struct ProvidersUiState {
    /// The instance whose details show under the list; the first one until one is picked.
    selected: Option<String>,
    fields: HashMap<(String, InstanceField), (Entity<InputState>, Subscription)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum InstanceField {
    DisplayName,
    BinaryPath,
    CustomModel,
}

const IDLE_COMPACTION_MODES: [(&str, &str); 3] = [
    ("onReturn", "When you return"),
    ("beforeCacheExpires", "Before the cache expires (beta)"),
    ("off", "Never"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderModelPrefs {
    pub favorites: HashSet<(String, String)>,
    pub hidden: HashMap<String, HashSet<String>>,
    pub default_model: Option<(String, String)>,
    pub idle_compaction: String,
    pub usage_limit_sources: Vec<(String, String, String, bool)>,
}

impl ProviderModelPrefs {
    pub fn from_settings(settings: &Value) -> Self {
        let mut favorites = HashSet::new();
        if let Some(arr) = settings.get("favorites").and_then(Value::as_array) {
            for item in arr {
                if let (Some(p), Some(m)) = (
                    item.get("provider").and_then(Value::as_str),
                    item.get("model").and_then(Value::as_str),
                ) {
                    favorites.insert((p.to_owned(), m.to_owned()));
                }
            }
        }
        let mut hidden: HashMap<String, HashSet<String>> = HashMap::new();
        if let Some(map) = settings
            .get("providerModelPreferences")
            .and_then(Value::as_object)
        {
            for (provider_id, entry) in map {
                if let Some(arr) = entry.get("hiddenModels").and_then(Value::as_array) {
                    let set: HashSet<String> = arr
                        .iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect();
                    if !set.is_empty() {
                        hidden.insert(provider_id.clone(), set);
                    }
                }
            }
        }
        let default_model = settings
            .get("defaultModelSelection")
            .and_then(Value::as_object)
            .and_then(|obj| {
                Some((
                    obj.get("instanceId")?.as_str()?.to_owned(),
                    obj.get("model")?.as_str()?.to_owned(),
                ))
            });
        let idle_compaction = settings
            .get("idleCompaction")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                if settings
                    .get("compactIdleThreads")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    "onReturn".to_owned()
                } else {
                    "off".to_owned()
                }
            });
        let mut usage_limit_sources = Vec::new();
        if let Some(sources) = settings.get("usageLimitSources").and_then(Value::as_object) {
            for (id, entry) in sources {
                let url = entry
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let label = entry
                    .get("label")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(url.as_str())
                    .to_owned();
                let enabled = entry
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                usage_limit_sources.push((id.clone(), label, url, enabled));
            }
            usage_limit_sources.sort_by(|a, b| a.0.cmp(&b.0));
        }
        Self {
            favorites,
            hidden,
            default_model,
            idle_compaction,
            usage_limit_sources,
        }
    }

    pub fn is_favorite(&self, instance_id: &str, slug: &str) -> bool {
        self.favorites
            .contains(&(instance_id.to_owned(), slug.to_owned()))
    }

    pub fn is_hidden(&self, instance_id: &str, slug: &str) -> bool {
        self.hidden
            .get(instance_id)
            .is_some_and(|set| set.contains(slug))
    }

    pub fn is_default(&self, instance_id: &str, slug: &str) -> bool {
        self.default_model
            .as_ref()
            .is_some_and(|(p, m)| p == instance_id && m == slug)
    }
}

/// Builds a full `providerInstances` map patch updating one provider instance while preserving all
/// existing sibling instances and config keys.
pub fn build_provider_instance_patch(
    settings: &Value,
    provider: &ServerProvider,
    mutate: impl FnOnce(&mut Map<String, Value>),
) -> Value {
    let mut instances = settings
        .get("providerInstances")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut entry = instances
        .get(&provider.instance_id)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| {
            let mut m = Map::new();
            m.insert("driver".to_owned(), Value::String(provider.driver.clone()));
            m.insert("enabled".to_owned(), Value::Bool(provider.enabled));
            m
        });
    entry
        .entry("driver".to_owned())
        .or_insert_with(|| Value::String(provider.driver.clone()));
    mutate(&mut entry);
    instances.insert(provider.instance_id.clone(), Value::Object(entry));
    json!({ "providerInstances": Value::Object(instances) })
}

fn read_instance_config_str(settings: &Value, instance_id: &str, key: &str) -> String {
    settings
        .get("providerInstances")
        .and_then(|m| m.get(instance_id))
        .and_then(|inst| inst.get("config"))
        .and_then(|cfg| cfg.get(key))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn read_instance_display_name(settings: &Value, provider: &ServerProvider) -> String {
    settings
        .get("providerInstances")
        .and_then(|m| m.get(&provider.instance_id))
        .and_then(|inst| inst.get("displayName"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or_else(|| provider.display_name.clone())
        .unwrap_or_default()
}

fn read_custom_models(settings: &Value, instance_id: &str) -> Vec<String> {
    settings
        .get("providerInstances")
        .and_then(|m| m.get(instance_id))
        .and_then(|inst| inst.get("config"))
        .and_then(|cfg| cfg.get("customModels"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.as_str()
                        .or_else(|| item.get("slug").and_then(Value::as_str))
                        .map(ToOwned::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Writes a committed text field into the instance's settings.
fn commit_field(entry: &mut Map<String, Value>, field: InstanceField, value: &str) {
    match field {
        InstanceField::DisplayName => {
            if value.is_empty() {
                entry.remove("displayName");
            } else {
                entry.insert("displayName".to_owned(), json!(value));
            }
        }
        InstanceField::BinaryPath => {
            let mut config = entry
                .get("config")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if value.is_empty() {
                config.remove("binaryPath");
            } else {
                config.insert("binaryPath".to_owned(), json!(value));
            }
            entry.insert("config".to_owned(), Value::Object(config));
        }
        InstanceField::CustomModel => {}
    }
}

/// Replaces the instance's custom model list.
fn custom_models_patch(settings: &Value, provider: &ServerProvider, slugs: Vec<String>) -> Value {
    build_provider_instance_patch(settings, provider, |entry| {
        let mut config = entry
            .get("config")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let models = slugs
            .into_iter()
            .map(|slug| json!({ "slug": slug, "name": slug }))
            .collect();
        config.insert("customModels".to_owned(), Value::Array(models));
        entry.insert("config".to_owned(), Value::Object(config));
    })
}

/// The driver's logo as the web draws it, or two initials where it has none.
/// The web lists a built-in driver's default instance only once it matters: Codex and Claude
/// always, the others when enabled or configured. Added instances are always listed.
fn is_listed(provider: &ServerProvider, settings: &Value) -> bool {
    provider.instance_id != provider.driver
        || matches!(provider.driver.as_str(), "codex" | "claudeAgent")
        || provider.enabled
        || settings["providerInstances"]
            .get(&provider.instance_id)
            .is_some()
}

fn driver_mark(provider: &ServerProvider, palette: &AppPalette) -> AnyElement {
    match crate::assets::provider_logo(&provider.driver, palette.dark) {
        Some(path) => img(path).size(px(16.0)).flex_none().into_any_element(),
        None => {
            let initials: String = provider.label().chars().take(2).collect();
            div()
                .w(px(16.0))
                .flex_none()
                .text_size(px(tokens::TEXT_X3XS.size))
                .line_height(px(16.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(palette.muted_foreground)
                .child(SharedString::from(initials.to_uppercase()))
                .into_any_element()
        }
    }
}

/// A flat heading inside the provider card.
fn subheading(title: SharedString) -> gpui_kit::Div {
    div()
        .px(px(16.0))
        .pt(px(8.0))
        .pb(px(4.0))
        .text_size(px(tokens::TEXT_BASE.size))
        .line_height(px(tokens::TEXT_BASE.line_height))
        .font_weight(FontWeight::SEMIBOLD)
        .child(title)
}

/// Rows separated by hairlines, without a card of their own.
fn divided(palette: &AppPalette, rows: Vec<AnyElement>) -> gpui_kit::Div {
    let mut list = div().w_full().flex().flex_col();
    for (ix, row) in rows.into_iter().enumerate() {
        list = list.child(
            div()
                .w_full()
                .when(ix > 0, |d| {
                    d.border_t_1().border_color(palette.border.opacity(0.5))
                })
                .child(row),
        );
    }
    list
}

impl P0App {
    pub(crate) fn render_providers(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(config) = self.bridge.server_config() else {
            return self.loading_note(palette);
        };
        let settings = self.bridge.server_settings().unwrap_or_else(|| json!({}));
        let prefs = ProviderModelPrefs::from_settings(&settings);
        let listed: Vec<&ServerProvider> = config
            .providers
            .iter()
            .filter(|p| is_listed(p, &settings))
            .collect();
        let selected = self
            .settings_ui
            .providers
            .selected
            .as_deref()
            .and_then(|id| listed.iter().find(|p| p.instance_id == id))
            .or_else(|| listed.first())
            .copied();

        let refresh = ui::refresh_button(
            palette,
            "providers-refresh",
            self.text("Refresh"),
            self.bridge.providers_refreshing(),
        )
        .on_click(cx.listener(|this, _, _, cx| {
            this.bridge.refresh_providers("Providers");
            cx.notify();
        }));

        let rows: Vec<AnyElement> = listed
            .iter()
            .map(|provider| {
                let active = selected.is_some_and(|s| s.instance_id == provider.instance_id);
                self.provider_list_row(provider, &settings, active, palette, cx)
            })
            .collect();
        let mut card = div()
            .w_full()
            .flex()
            .flex_col()
            .rounded(px(tokens::RADIUS_XL))
            .border_1()
            .border_color(palette.border.opacity(0.6))
            .bg(palette.card.opacity(0.4))
            .overflow_hidden()
            .child(divided(palette, rows));
        if let Some(provider) = selected {
            card = card.child(
                div()
                    .w_full()
                    .py(px(12.0))
                    .border_t_1()
                    .border_color(palette.border.opacity(0.6))
                    .flex()
                    .flex_col()
                    .gap(px(12.0))
                    .child(self.provider_details(provider, &settings, &prefs, palette, window, cx)),
            );
        }
        let providers = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(self.section(palette, "Providers").action(refresh))
            .child(card);

        let mut page = ui::page().child(providers);

        if !prefs.usage_limit_sources.is_empty() {
            let rows = prefs
                .usage_limit_sources
                .iter()
                .map(|(id, label, url, enabled)| {
                    let remove_id = id.clone();
                    let detail = if *enabled {
                        url.clone()
                    } else {
                        format!("{url} · {}", self.i18n.tr("Disabled"))
                    };
                    ui::row(palette, label.clone()).description(detail).control(
                        ui::button(
                            palette,
                            SharedString::from(format!("usage-src-rm-{id}")),
                            self.text("Remove"),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.patch_settings(
                                json!({ "usageLimitSources": { remove_id.clone(): Value::Null } }),
                                cx,
                            )
                        })),
                    )
                });
            let rows: Vec<_> = rows.collect();
            page = page.child(self.section(palette, "Usage providers").rows(rows));
        }

        let compaction = self.select_of(
            palette,
            "idle-compaction",
            224.0,
            &IDLE_COMPACTION_MODES.map(|(value, label)| (value.to_owned(), label)),
            prefs.idle_compaction.clone(),
            |this, value, _, cx| this.patch_settings(json!({ "idleCompaction": value }), cx),
            cx,
        );
        page.child(
            self.section(palette, "Advanced").row(
                self.row(
                    palette,
                    "Compact idle threads",
                    "When to compact an idle Claude thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Each Claude provider can override this.",
                )
                .control(compaction),
            ),
        )
        .into_any_element()
    }

    /// The web's list line (`getProviderSummary` and the signed-in account).
    fn provider_status(&self, provider: &ServerProvider) -> SharedString {
        let auth = provider.auth.as_ref();
        let method = auth.and_then(|a| a.label.as_deref().or(a.kind.as_deref()));
        let signed = auth.map(|a| a.status.as_str());
        let with_method = |plain: &str, templated: &str| match method {
            Some(method) => self.i18n.tr_format(templated, &[("method", method)]),
            None => self.i18n.tr(plain).to_owned(),
        };
        let headline = if !provider.enabled || provider.status == ServerProviderState::Disabled {
            self.i18n.tr("Disabled").to_owned()
        } else if !provider.installed {
            self.i18n.tr("Not found").to_owned()
        } else if signed == Some("unauthenticated") {
            with_method("Not authenticated", "Not authenticated · {method}")
        } else if provider.status == ServerProviderState::Warning {
            self.i18n.tr("Needs attention").to_owned()
        } else if provider.status == ServerProviderState::Error {
            self.i18n.tr("Unavailable").to_owned()
        } else if signed == Some("authenticated") {
            with_method("Authenticated", "Authenticated · {method}")
        } else {
            self.i18n.tr("Available").to_owned()
        };
        let email = auth
            .filter(|a| provider.enabled && a.status == "authenticated")
            .and_then(|a| a.email.as_deref())
            .filter(|e| !e.trim().is_empty());
        SharedString::from(match email {
            Some(email) => format!("{headline} · {email}"),
            None => headline,
        })
    }

    fn provider_list_row(
        &mut self,
        provider: &ServerProvider,
        settings: &Value,
        active: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = provider.instance_id.clone();
        let select_id = id.clone();
        let toggled = provider.clone();
        let toggled_settings = settings.clone();
        // The web fades a disabled provider unless its details are open.
        let fade = if provider.enabled || active { 1.0 } else { 0.6 };
        let name_color = if provider.enabled {
            palette.foreground
        } else {
            palette.muted_foreground
        };
        div()
            .w_full()
            .px(px(16.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            // `bg-foreground/[0.06]` when picked; a fainter fill under the pointer.
            .when(active, |d| d.bg(palette.foreground.opacity(0.06)))
            .when(!active, |d| {
                d.hover(|s| s.bg(palette.foreground.opacity(0.025)))
            })
            .child(
                div()
                    .id(SharedString::from(format!("prov-select-{id}")))
                    .flex_1()
                    .min_w_0()
                    .py(px(18.0))
                    .opacity(fade)
                    .flex()
                    .items_start()
                    .gap(px(12.0))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.settings_ui.providers.selected = Some(select_id.clone());
                        cx.notify();
                    }))
                    .child(div().pt(px(2.0)).child(driver_mark(provider, palette)))
                    .child(
                        div()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        ui::text_sm(div())
                                            .min_w_0()
                                            .truncate()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(name_color)
                                            .child(SharedString::from(provider.label().to_owned())),
                                    )
                                    .children(provider.version.clone().map(|version| {
                                        ui::text_xs(div())
                                            .font_family(crate::theme::mono_family())
                                            .text_color(palette.muted_foreground)
                                            .child(SharedString::from(format!(
                                                "v{}",
                                                version.trim_start_matches('v')
                                            )))
                                    })),
                            )
                            .child(
                                ui::text_xs(div())
                                    .truncate()
                                    .text_color(palette.muted_foreground)
                                    .child(self.provider_status(provider)),
                            ),
                    ),
            )
            .child(ui::switch(
                palette,
                SharedString::from(format!("prov-enable-{id}")),
                provider.enabled,
                SharedString::from(provider.label().to_owned()),
                cx.listener(move |this, checked: &bool, _, cx| {
                    let patch =
                        build_provider_instance_patch(&toggled_settings, &toggled, |entry| {
                            entry.insert("enabled".to_owned(), Value::Bool(*checked));
                        });
                    this.bridge.update_settings_and_refresh_config(patch);
                    cx.notify();
                }),
            ))
            .into_any_element()
    }

    /// The input of one instance field, saved on Enter or when it loses focus.
    fn provider_field(
        &mut self,
        provider: &ServerProvider,
        field: InstanceField,
        initial: String,
        placeholder: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        let key = (provider.instance_id.clone(), field);
        if let Some((input, _)) = self.settings_ui.providers.fields.get(&key) {
            return input.clone();
        }
        let placeholder = self.text(placeholder);
        let input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(placeholder);
            state.set_value(initial, window, cx);
            state
        });
        let instance = provider.instance_id.clone();
        let sub = cx.subscribe_in(
            &input,
            window,
            move |this, input, event: &InputEvent, window, cx| {
                let enter = matches!(event, InputEvent::PressEnter { .. });
                // A new model is only added on Enter or the button, never by leaving the field.
                let commit = enter
                    || matches!(event, InputEvent::Blur) && field != InstanceField::CustomModel;
                if !commit {
                    return;
                }
                if field == InstanceField::CustomModel {
                    this.add_custom_model(&instance, input.clone(), window, cx);
                    return;
                }
                let value = input.read(cx).value().trim().to_owned();
                let Some(provider) = this.provider(&instance) else {
                    return;
                };
                let settings = this.bridge.server_settings().unwrap_or_else(|| json!({}));
                let unchanged = match field {
                    InstanceField::DisplayName => {
                        read_instance_display_name(&settings, &provider) == value
                    }
                    _ => read_instance_config_str(&settings, &instance, "binaryPath") == value,
                };
                if !unchanged {
                    let patch = build_provider_instance_patch(&settings, &provider, |entry| {
                        commit_field(entry, field, &value)
                    });
                    this.bridge.update_settings_and_refresh_config(patch);
                    cx.notify();
                }
            },
        );
        self.settings_ui
            .providers
            .fields
            .insert(key, (input.clone(), sub));
        input
    }

    fn provider(&self, instance_id: &str) -> Option<ServerProvider> {
        self.bridge
            .server_config()?
            .providers
            .iter()
            .find(|p| p.instance_id == instance_id)
            .cloned()
    }

    fn add_custom_model(
        &mut self,
        instance_id: &str,
        input: Entity<InputState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let slug = input.read(cx).value().trim().to_owned();
        let Some(provider) = self.provider(instance_id) else {
            return;
        };
        if slug.is_empty() {
            return;
        }
        let settings = self.bridge.server_settings().unwrap_or_else(|| json!({}));
        let mut slugs = read_custom_models(&settings, instance_id);
        if !slugs.contains(&slug) {
            slugs.push(slug);
        }
        input.update(cx, |state, cx| state.set_value("", window, cx));
        self.bridge
            .update_settings_and_refresh_config(custom_models_patch(&settings, &provider, slugs));
        cx.notify();
    }

    fn provider_details(
        &mut self,
        provider: &ServerProvider,
        settings: &Value,
        prefs: &ProviderModelPrefs,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let instance_id = provider.instance_id.clone();
        let name = self.provider_field(
            provider,
            InstanceField::DisplayName,
            read_instance_display_name(settings, provider),
            "Display name",
            window,
            cx,
        );
        let binary = self.provider_field(
            provider,
            InstanceField::BinaryPath,
            read_instance_config_str(settings, &instance_id, "binaryPath"),
            "Binary path (optional)",
            window,
            cx,
        );

        let mut status = self.provider_status(provider).to_string();
        if let Some(message) = provider.message.as_deref().filter(|m| !m.is_empty()) {
            status = format!("{status} · {message}");
        }
        let identity = divided(
            palette,
            vec![
                self.row(palette, "Status", "")
                    .description(status)
                    .into_any_element(),
                self.row(palette, "Display name", "")
                    .control(ui::input(&name, 224.0))
                    .into_any_element(),
            ],
        );
        let mut runtime_rows = vec![
            self.row(palette, "Binary path", "")
                .control(ui::input(&binary, 224.0))
                .into_any_element(),
        ];
        runtime_rows.extend(self.usage_access_row(provider, settings, palette, cx));
        let runtime = divided(palette, runtime_rows);

        let mut models: Vec<AnyElement> = provider
            .models
            .iter()
            .enumerate()
            .map(|(ix, model)| self.model_row(provider, settings, prefs, ix, model, palette, cx))
            .collect();
        if provider.driver != "antigravity" {
            let input = self.provider_field(
                provider,
                InstanceField::CustomModel,
                String::new(),
                "Add custom model",
                window,
                cx,
            );
            let add_input = input.clone();
            let add_instance = instance_id.clone();
            models.push(
                div()
                    .w_full()
                    .px(px(16.0))
                    .py(px(12.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(ui::input_fill(&input))
                    .child(
                        ui::button(
                            palette,
                            SharedString::from(format!("prov-add-model-{instance_id}")),
                            self.text("Add"),
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.add_custom_model(&add_instance, add_input.clone(), window, cx)
                            },
                        )),
                    )
                    .into_any_element(),
            );
        }

        div()
            .w_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(16.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(driver_mark(provider, palette))
                    .child(
                        subheading(SharedString::from(provider.label().to_owned()))
                            .px_0()
                            .min_w_0()
                            .truncate(),
                    ),
            )
            .child(identity)
            .child(subheading(self.text("Runtime")).pt(px(16.0)))
            .child(runtime)
            .child(subheading(self.text("Models")).pt(px(16.0)))
            .child(divided(palette, models))
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn model_row(
        &mut self,
        provider: &ServerProvider,
        settings: &Value,
        prefs: &ProviderModelPrefs,
        ix: usize,
        model: &p0_protocol::ServerProviderModel,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let instance_id = provider.instance_id.clone();
        let favorite = prefs.is_favorite(&instance_id, &model.slug);
        let hidden = prefs.is_hidden(&instance_id, &model.slug);
        let is_default = prefs.is_default(&instance_id, &model.slug);
        let label = model.short_name.as_deref().unwrap_or(&model.name);
        let id = |kind: &str| SharedString::from(format!("model-{kind}-{instance_id}-{ix}"));
        let target = (instance_id.clone(), model.slug.clone());

        let (instance, slug) = target.clone();
        let star = ui::icon_button(palette, id("fav"), "star", self.text("Favorites"))
            .when(favorite, |b| b.bg(palette.warning_accent.opacity(0.16)))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.patch_settings(
                    json!({ "setModelFavorites": [{
                        "provider": instance.clone(), "model": slug.clone(), "favorite": !favorite,
                    }]}),
                    cx,
                )
            }));
        let (instance, slug) = target.clone();
        let default = ui::button(
            palette,
            id("def"),
            self.text(if is_default { "Default" } else { "Set default" }),
        )
        .on_click(cx.listener(move |this, _, _, cx| {
            let next = if is_default {
                Value::Null
            } else {
                json!({ "instanceId": instance.clone(), "model": slug.clone() })
            };
            this.patch_settings(json!({ "defaultModelSelection": next }), cx)
        }));
        let last = if model.is_custom {
            let removed = provider.clone();
            let removed_settings = settings.clone();
            let slug = model.slug.clone();
            ui::icon_button(palette, id("rm"), "trash-2", self.text("Remove")).on_click(
                cx.listener(move |this, _, _, cx| {
                    let mut slugs = read_custom_models(&removed_settings, &removed.instance_id);
                    slugs.retain(|s| s != &slug);
                    this.bridge
                        .update_settings_and_refresh_config(custom_models_patch(
                            &removed_settings,
                            &removed,
                            slugs,
                        ));
                    cx.notify();
                }),
            )
        } else {
            let (instance, slug) = target;
            ui::icon_button(
                palette,
                id("hide"),
                if hidden { "eye-off" } else { "eye" },
                self.text(if hidden { "Hidden" } else { "Visible" }),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.patch_settings(
                    json!({ "setModelsHidden": [{
                        "provider": instance.clone(), "model": slug.clone(), "hidden": !hidden,
                    }]}),
                    cx,
                )
            }))
        };

        div()
            .w_full()
            .px(px(16.0))
            .py(px(8.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(
                        ui::text_sm(div())
                            .truncate()
                            .text_color(if hidden {
                                palette.muted_foreground
                            } else {
                                palette.foreground
                            })
                            .child(SharedString::from(label.to_owned())),
                    )
                    .child(
                        ui::text_xs(div())
                            .truncate()
                            .font_family(crate::theme::mono_family())
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(model.slug.clone())),
                    ),
            )
            .child(star)
            .child(default)
            .child(last)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_provider() -> ServerProvider {
        serde_json::from_value(json!({
            "instanceId": "codex",
            "driver": "codex",
            "displayName": "Codex",
            "enabled": true,
            "installed": true,
            "status": "ready",
            "models": []
        }))
        .unwrap()
    }

    #[test]
    fn never_configured_disabled_drivers_are_not_listed() {
        let provider = |instance: &str, driver: &str, enabled: bool| ServerProvider {
            instance_id: instance.into(),
            driver: driver.into(),
            enabled,
            ..sample_provider()
        };
        let settings = json!({"providerInstances": {"pi": {"driver": "pi"}}});
        let listed = |p: ServerProvider| is_listed(&p, &settings);
        assert!(listed(provider("codex", "codex", false)));
        assert!(!listed(provider("cursor", "cursor", false)));
        assert!(listed(provider("cursor", "cursor", true)));
        assert!(listed(provider("pi", "pi", false)));
        assert!(listed(provider("devReplay", "acpRegistry", false)));
    }

    #[test]
    fn parses_model_preferences_favorites_and_hidden() {
        let settings = json!({
            "favorites": [{"provider": "codex", "model": "gpt-5"}],
            "providerModelPreferences": {
                "codex": {"hiddenModels": ["gpt-4"], "modelOrder": []}
            },
            "defaultModelSelection": {"instanceId": "codex", "model": "gpt-5"},
            "idleCompaction": "beforeCacheExpires"
        });
        let prefs = ProviderModelPrefs::from_settings(&settings);
        assert!(prefs.is_favorite("codex", "gpt-5"));
        assert!(!prefs.is_favorite("codex", "gpt-4"));
        assert!(prefs.is_hidden("codex", "gpt-4"));
        assert!(prefs.is_default("codex", "gpt-5"));
        assert_eq!(prefs.idle_compaction, "beforeCacheExpires");
    }

    #[test]
    fn provider_instance_patch_preserves_siblings() {
        let settings = json!({
            "providerInstances": {
                "claudeAgent": {"driver": "claudeAgent", "enabled": true}
            }
        });
        let patch = build_provider_instance_patch(&settings, &sample_provider(), |entry| {
            entry.insert("enabled".to_owned(), Value::Bool(false));
        });
        assert_eq!(patch["providerInstances"]["claudeAgent"]["enabled"], true);
        assert_eq!(patch["providerInstances"]["codex"]["enabled"], false);
        assert_eq!(patch["providerInstances"]["codex"]["driver"], "codex");
    }
}
