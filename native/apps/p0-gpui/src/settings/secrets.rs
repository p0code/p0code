//! Secrets settings (`/settings/secrets`): the secret providers a server reads provider
//! variables from, and the old keychain import.
//!
//! A provider is only a pointer (a 1Password account name): no secret value passes through this
//! page, is typed into it or is kept by it. The values stay in the provider and are read by the
//! server when an agent starts.

use std::collections::HashSet;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::InputState;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Entity, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::a11y::Named as _;
use crate::app::P0App;
use crate::motion::Hint as _;
use crate::settings::ui;
use crate::theme::AppPalette;

const NAME_MAX: usize = 64;
const ACCOUNT_MAX: usize = 253;
const ID_MAX: usize = 64;

#[derive(Default)]
pub struct SecretsUiState {
    form: Option<ProviderForm>,
    confirm_remove: Option<String>,
    /// Providers whose account is shown in the clear.
    revealed: HashSet<String>,
    keychain: KeychainState,
}

#[derive(Default)]
struct KeychainState {
    confirming: bool,
    importing: bool,
    /// The last import's outcome: whether it failed, and what to say.
    result: Option<(bool, String)>,
}

struct ProviderForm {
    target: Target,
    name: Entity<InputState>,
    account: Entity<InputState>,
    /// Set once Save was pressed; an invalid draft shows its issues from then on.
    submitted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Add,
    Edit(String),
}

/// What blocks a draft, one issue per field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NameIssue {
    Empty,
    TooLong,
    NoLetterOrDigit,
    Taken,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccountIssue {
    Empty,
    TooLong,
    Format,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Issues {
    pub name: Option<NameIssue>,
    pub account: Option<AccountIssue>,
}

/// What a configured provider is, for the row that shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Classified {
    OnePassword {
        account: String,
    },
    /// Unknown kinds and configs that no longer decode are shown read-only; removal stays.
    Unsupported,
}

/// An account `op --account` accepts: it is passed to the CLI as an argument, so it never starts
/// with `-` (`OnePasswordAccount` in `secret-provider-onepassword`).
pub fn valid_account(account: &str) -> bool {
    let mut chars = account.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub fn classify(provider: &Value) -> Classified {
    if provider.get("kind").and_then(Value::as_str) != Some("one_password") {
        return Classified::Unsupported;
    }
    match provider
        .pointer("/config/account")
        .and_then(Value::as_str)
        .filter(|account| account.len() <= ACCOUNT_MAX && valid_account(account))
    {
        Some(account) => Classified::OnePassword {
            account: account.to_owned(),
        },
        None => Classified::Unsupported,
    }
}

/// Stable and readable in settings.json, so adding a provider under the same name again restores
/// its variables (`secretProviderIdFromName`).
pub fn provider_id_from_name(name: &str) -> Option<String> {
    let mut slug = String::new();
    let mut gap = false;
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !slug.is_empty() {
                slug.push('-');
            }
            gap = false;
            slug.push(c);
        } else {
            gap = true;
        }
    }
    slug.truncate(ID_MAX);
    let slug = slug.trim_end_matches('-').to_owned();
    (!slug.is_empty()).then_some(slug)
}

/// The settings entry a draft adds or replaces, or every field that blocks it.
pub fn provider_from_draft(
    name: &str,
    account: &str,
    existing_ids: &HashSet<String>,
    target: &Target,
) -> Result<(String, Value), Issues> {
    let name = name.trim();
    let account = account.trim();
    let mut issues = Issues::default();
    let mut id = None;
    if name.is_empty() {
        issues.name = Some(NameIssue::Empty);
    } else if name.chars().count() > NAME_MAX {
        issues.name = Some(NameIssue::TooLong);
    } else {
        id = match target {
            Target::Edit(id) => Some(id.clone()),
            Target::Add => provider_id_from_name(name),
        };
        match &id {
            None => issues.name = Some(NameIssue::NoLetterOrDigit),
            Some(id) if *target == Target::Add && existing_ids.contains(id) => {
                issues.name = Some(NameIssue::Taken)
            }
            Some(_) => {}
        }
    }
    if account.is_empty() {
        issues.account = Some(AccountIssue::Empty);
    } else if account.len() > ACCOUNT_MAX {
        issues.account = Some(AccountIssue::TooLong);
    } else if !valid_account(account) {
        issues.account = Some(AccountIssue::Format);
    }
    match id {
        Some(id) if issues == Issues::default() => Ok((
            id,
            json!({
                "kind": "one_password",
                "label": name,
                "config": { "account": account },
            }),
        )),
        _ => Err(issues),
    }
}

/// A placeholder with the account's shape that says nothing about it: the same letters for the
/// same text, `@ . - _` kept (`redactedPlaceholder`, FNV-1a and a murmur finalizer).
pub fn redacted_placeholder(value: &str) -> String {
    const ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let mut state: u32 = 0x811c_9dc5;
    for unit in value.encode_utf16() {
        state ^= u32::from(unit);
        state = state.wrapping_mul(0x0100_0193);
    }
    value
        .chars()
        .map(|c| {
            if matches!(c, '@' | '.' | '-' | '_') {
                return c;
            }
            state = (state ^ (state >> 13)).wrapping_mul(0x85eb_ca6b);
            state = (state ^ (state >> 16)).wrapping_mul(0xc2b2_ae35);
            let index = i64::from(state as i32).unsigned_abs() as usize % ALPHABET.len();
            char::from(ALPHABET[index])
        })
        .collect()
}

fn is_secret_reference(value: &Value) -> bool {
    value.get("provider").is_some_and(Value::is_string)
        && value.get("reference").is_some_and(Value::is_string)
}

/// The fields of a settings object that point at secret provider `provider`: a field that is a
/// reference, or a record of them (one value per host). Returns the name to show for each.
fn references_to(owner: &Value, provider: &str) -> Vec<String> {
    let Some(fields) = owner.as_object() else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for (field, value) in fields {
        if is_secret_reference(value) {
            if value["provider"] == provider {
                names.push(field.clone());
            }
        } else if let Some(record) = value.as_object() {
            for (key, entry) in record {
                if is_secret_reference(entry) && entry["provider"] == provider {
                    names.push(key.clone());
                }
            }
        }
    }
    names
}

/// What reads from secret provider `provider`, one readable name each, in settings order
/// (`secretProviderUses`). The field names are the settings' own: the web labels them from forms
/// this client does not have. `voice` words "Voice · {provider}" in the active language.
pub fn secret_provider_uses(
    settings: &Value,
    provider: &str,
    voice: &dyn Fn(&str) -> String,
) -> Vec<String> {
    let mut uses = Vec::new();
    let mut owned = |owner: &str, fields: Vec<String>| {
        uses.extend(fields.into_iter().map(|f| format!("{owner} · {f}")));
    };
    let text = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);

    if let Some(instances) = settings.get("providerInstances").and_then(Value::as_object) {
        for (id, instance) in instances {
            let owner = text(instance, "displayName")
                .or_else(|| text(instance, "driver"))
                .unwrap_or_else(|| id.clone());
            if let Some(config) = instance.get("config") {
                owned(&owner, references_to(config, provider));
            }
            let variables = instance
                .get("environment")
                .and_then(Value::as_array)
                .into_iter()
                .flatten();
            for variable in variables {
                let reference = variable.get("value").filter(|v| is_secret_reference(v));
                if reference.is_some_and(|v| v["provider"] == provider)
                    && let Some(name) = text(variable, "name")
                {
                    owned(&owner, vec![name]);
                }
            }
        }
    }
    if let Some(hosts) = settings
        .get("sourceControlHosts")
        .and_then(Value::as_object)
    {
        for (kind, host) in hosts {
            owned(kind, references_to(host, provider));
        }
    }
    for (key, fallback) in [("usageLimitSources", "url"), ("textGenerators", "baseUrl")] {
        if let Some(entries) = settings.get(key).and_then(Value::as_object) {
            for (id, entry) in entries {
                let owner = text(entry, "label")
                    .or_else(|| text(entry, fallback))
                    .unwrap_or_else(|| id.clone());
                owned(&owner, references_to(entry, provider));
            }
        }
    }
    for key in ["easDeviceHosts", "simlockDeviceHosts"] {
        for host in settings
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let owner = text(host, "label")
                .or_else(|| text(host, "id"))
                .unwrap_or_default();
            owned(&owner, references_to(host, provider));
        }
    }
    for (speech, label) in [
        ("openai", "OpenAI"),
        ("xai", "Grok Voice Transcribe"),
        ("openrouter", "OpenRouter"),
    ] {
        let credential = settings.pointer(&format!("/cloudSpeechCredentials/{speech}"));
        if credential.is_some_and(|c| is_secret_reference(c) && c["provider"] == provider) {
            uses.push(voice(label));
        }
    }
    uses
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeychainImport {
    moved: u64,
    already_present: u64,
    left_behind: u64,
    failed: u64,
}

impl P0App {
    fn secret_providers(&self) -> Vec<(String, Value)> {
        self.bridge
            .server_settings()
            .and_then(|settings| settings.get("secretProviders").cloned())
            .and_then(|providers| match providers {
                Value::Object(map) => Some(map.into_iter().collect()),
                _ => None,
            })
            .unwrap_or_default()
    }

    fn open_provider_form(&mut self, target: Target, window: &mut Window, cx: &mut Context<P0App>) {
        let providers = self.secret_providers();
        let (name, account) = match &target {
            Target::Add => (String::new(), String::new()),
            Target::Edit(id) => {
                let provider = providers.iter().find(|(key, _)| key == id).map(|(_, p)| p);
                (
                    provider
                        .and_then(|p| p.get("label")?.as_str())
                        .unwrap_or_default()
                        .to_owned(),
                    match provider.map(classify) {
                        Some(Classified::OnePassword { account }) => account,
                        _ => String::new(),
                    },
                )
            }
        };
        let name_placeholder = self.text("Personal");
        let mut name_slot = None;
        let name = ui::field(&mut name_slot, name, name_placeholder, window, cx);
        let mut account_slot = None;
        let account = ui::field(
            &mut account_slot,
            account,
            "my.1password.com".into(),
            window,
            cx,
        );
        self.settings_ui.secrets.confirm_remove = None;
        self.settings_ui.secrets.form = Some(ProviderForm {
            target,
            name,
            account,
            submitted: false,
        });
        cx.notify();
    }

    fn save_provider_form(&mut self, cx: &mut Context<P0App>) {
        let existing: HashSet<String> = self
            .secret_providers()
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        let Some(form) = self.settings_ui.secrets.form.as_mut() else {
            return;
        };
        form.submitted = true;
        let name = form.name.read(cx).value().to_string();
        let account = form.account.read(cx).value().to_string();
        let result = provider_from_draft(&name, &account, &existing, &form.target);
        if let Ok((id, config)) = result {
            self.settings_ui.secrets.form = None;
            self.patch_settings(json!({ "secretProviders": { id: config } }), cx);
        } else {
            cx.notify();
        }
    }

    fn import_old_keychain(&mut self, cx: &mut Context<P0App>) {
        let state = &mut self.settings_ui.secrets.keychain;
        if state.importing {
            return;
        }
        state.importing = true;
        state.confirming = false;
        state.result = None;
        let run = self
            .bridge
            .query_local::<_, KeychainImport>("server.importLegacyKeychain", json!({}));
        cx.spawn(async move |this, cx| {
            let result = run.await;
            this.update(cx, |app, cx| {
                let message = match result {
                    Ok(counts) => {
                        let total =
                            counts.moved + counts.already_present + counts.left_behind + counts.failed;
                        let vars = [
                            ("moved", counts.moved.to_string()),
                            ("alreadyPresent", counts.already_present.to_string()),
                            ("leftBehind", counts.left_behind.to_string()),
                            ("failed", counts.failed.to_string()),
                        ];
                        let vars: Vec<(&str, &str)> =
                            vars.iter().map(|(k, v)| (*k, v.as_str())).collect();
                        let tr = &app.i18n;
                        if total == 0 {
                            (
                                false,
                                format!(
                                    "{} {}",
                                    tr.tr("Nothing to import"),
                                    tr.tr("No old keychain items were found.")
                                ),
                            )
                        } else if counts.failed > 0 {
                            (
                                true,
                                format!(
                                    "{} {}",
                                    tr.tr("Some old keychain items could not be imported"),
                                    tr.tr_format(
                                        "{moved} moved, {alreadyPresent} already present, {leftBehind} left behind, {failed} failed. Unlock the keychain and try again.",
                                        &vars
                                    )
                                ),
                            )
                        } else {
                            (
                                false,
                                format!(
                                    "{} {}",
                                    tr.tr("Old keychain items imported"),
                                    tr.tr_format(
                                        "{moved} moved, {alreadyPresent} already present, {leftBehind} left behind.",
                                        &vars
                                    )
                                ),
                            )
                        }
                    }
                    Err(error) => (
                        true,
                        format!(
                            "{} {}",
                            app.i18n.tr("Could not import old keychain items"),
                            crate::app::readable_rpc_error(&error)
                        ),
                    ),
                };
                let state = &mut app.settings_ui.secrets.keychain;
                state.importing = false;
                state.result = Some(message);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn render_secrets(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(config) = self.bridge.server_config() else {
            return self.loading_note(palette);
        };
        let environment = config.environment.label.clone();
        let mut page = ui::page();

        if let Some(storage) = config.credential_storage.as_ref() {
            page = page.child(ui::note(
                palette,
                self.i18n.tr_format(
                    "Credentials: {_gt_value_1}",
                    &[("_gt_value_1", &storage.label)],
                ),
            ));
            if storage.backend == "keychain" {
                page = page.child(self.keychain_section(palette, cx));
            }
        }

        let section = self.section(palette, "Secret providers");
        let manages = config.secret_provider_settings == Some(true);
        if !manages {
            let note = self.i18n.tr_format(
                "Update p0code on {_gt_value_1} to manage its secret providers.",
                &[("_gt_value_1", &environment)],
            );
            return page
                .child(section.row(ui::muted_row(palette, note)))
                .into_any_element();
        }

        let add = ui::icon_label_button(palette, "secrets-add", "plus", self.text("Add provider"))
            .on_click(
                cx.listener(|this, _, window, cx| this.open_provider_form(Target::Add, window, cx)),
            );
        let mut section = section.action(add);
        let providers = self.secret_providers();
        if providers.is_empty() {
            section = section.row(self.row(
                palette,
                "No secret providers configured.",
                "Add a 1Password account, then pick it as the source of a provider variable.",
            ));
        }
        for (id, provider) in &providers {
            section = section.row(self.provider_row(palette, id, provider, cx));
        }
        if self.settings_ui.secrets.form.is_some() {
            section = section.row(self.provider_form(palette, &environment, &providers, cx));
        }
        let _ = window;
        page.child(section).into_any_element()
    }

    fn keychain_section(&mut self, palette: &AppPalette, cx: &mut Context<Self>) -> ui::Section {
        let state = &self.settings_ui.secrets.keychain;
        let (importing, confirming) = (state.importing, state.confirming);
        let mut row = self.row(
            palette,
            "Import old keychain items",
            "Move credentials saved under the old keychain service into p0code. Nothing happens until you choose to import.",
        );
        let button = ui::button(
            palette,
            "keychain-import",
            self.text(if importing {
                "Importing…"
            } else {
                "Import…"
            }),
        )
        .disabled(importing)
        .on_click(cx.listener(|this, _, _, cx| {
            this.settings_ui.secrets.keychain.confirming = true;
            cx.notify();
        }));
        row = row.control(button);
        if confirming {
            row = row.below(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(ui::note(
                        palette,
                        self.text("macOS will ask for permission for each old keychain item."),
                    ))
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(palette, "keychain-confirm", self.text("Import"))
                                    .on_click(
                                        cx.listener(|this, _, _, cx| this.import_old_keychain(cx)),
                                    ),
                            )
                            .child(
                                ui::button(palette, "keychain-cancel", self.text("Cancel"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.settings_ui.secrets.keychain.confirming = false;
                                        cx.notify();
                                    })),
                            ),
                    ),
            );
        }
        if let Some((failed, message)) = &self.settings_ui.secrets.keychain.result {
            let note = ui::note(palette, message.clone());
            row = row.below(if *failed {
                note.text_color(palette.error)
            } else {
                note
            });
        }
        self.section(palette, "Keychain").row(row)
    }

    fn provider_row(
        &self,
        palette: &AppPalette,
        id: &str,
        provider: &Value,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let label = provider
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_owned();
        let classified = classify(provider);
        let confirming = self.settings_ui.secrets.confirm_remove.as_deref() == Some(id);
        let mut row = ui::row(palette, SharedString::from(label.clone()));
        row = match &classified {
            Classified::OnePassword { account } => {
                let revealed = self.settings_ui.secrets.revealed.contains(id);
                let shown = if revealed {
                    account.clone()
                } else {
                    redacted_placeholder(account)
                };
                let toggled = id.to_owned();
                let tip = if revealed {
                    "Click to hide account"
                } else {
                    "Click to reveal account"
                };
                row.detail(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(ui::note(palette, "1Password ·"))
                        .child(
                            ui::text_xs(div())
                                .id(SharedString::from(format!("secret-account-{id}")))
                                .cursor_pointer()
                                .font_family(crate::theme::mono_family())
                                .text_color(palette.muted_foreground)
                                .hover(|d| d.text_color(palette.foreground))
                                .when(!revealed, |d| d.opacity(0.7))
                                .button_named(self.text("Toggle account visibility"))
                                .hint(self.text(tip))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    let revealed = &mut this.settings_ui.secrets.revealed;
                                    if !revealed.remove(&toggled) {
                                        revealed.insert(toggled.clone());
                                    }
                                    cx.notify();
                                }))
                                .child(SharedString::from(shown)),
                        ),
                )
            }
            Classified::Unsupported => row.description(self.i18n.tr_format(
                "Unsupported provider ({kind})",
                &[(
                    "kind",
                    provider.get("kind").and_then(Value::as_str).unwrap_or(""),
                )],
            )),
        };

        let edit_id = id.to_owned();
        let remove_id = id.to_owned();
        let mut controls = div().flex().items_center().gap(px(4.0));
        if matches!(classified, Classified::OnePassword { .. }) {
            controls = controls.child(
                ui::ghost_label_button(
                    palette,
                    SharedString::from(format!("secret-edit-{id}")),
                    self.text("Edit"),
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.open_provider_form(Target::Edit(edit_id.clone()), window, cx)
                })),
            );
        }
        controls = controls.child(
            ui::ghost_label_button(
                palette,
                SharedString::from(format!("secret-remove-{id}")),
                self.text("Remove"),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                let state = &mut this.settings_ui.secrets;
                state.confirm_remove = Some(remove_id.clone());
                state.form = None;
                cx.notify();
            })),
        );
        row = row.control(controls);

        if confirming {
            row = row.below(self.remove_confirmation(palette, id, &label, cx));
        }
        row.into_any_element()
    }

    fn remove_confirmation(
        &self,
        palette: &AppPalette,
        id: &str,
        label: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let settings = self.bridge.server_settings().unwrap_or(Value::Null);
        let voice = |provider: &str| {
            self.i18n
                .tr_format("Voice · {provider}", &[("provider", provider)])
        };
        let uses = secret_provider_uses(&settings, id, &voice);
        let sentence = self.i18n.tr_format(
            if uses.is_empty() {
                "Nothing reads from {_gt_value_1}. The secrets themselves are untouched."
            } else {
                "These read from {_gt_value_1} and will be unset. The secrets themselves are untouched."
            },
            &[("_gt_value_1", label)],
        );
        let confirmed = id.to_owned();
        let title = self
            .i18n
            .tr_format("Remove {_gt_value_1}?", &[("_gt_value_1", label)]);
        div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(ui::text_sm(div()).child(SharedString::from(title)))
            .child(ui::note(palette, sentence))
            .children(
                uses.into_iter()
                    .map(|name| ui::note(palette, format!("• {name}"))),
            )
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(
                        ui::button(
                            palette,
                            "secret-remove-confirm",
                            self.text("Remove provider"),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.settings_ui.secrets.confirm_remove = None;
                            this.settings_ui.secrets.revealed.remove(&confirmed);
                            this.patch_settings(
                                json!({ "secretProviders": { confirmed.clone(): null } }),
                                cx,
                            );
                        })),
                    )
                    .child(
                        ui::button(palette, "secret-remove-cancel", self.text("Cancel")).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.settings_ui.secrets.confirm_remove = None;
                                cx.notify();
                            }),
                        ),
                    ),
            )
            .into_any_element()
    }

    fn provider_form(
        &self,
        palette: &AppPalette,
        environment: &str,
        providers: &[(String, Value)],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(form) = self.settings_ui.secrets.form.as_ref() else {
            return div().into_any_element();
        };
        let existing: HashSet<String> = providers.iter().map(|(id, _)| id.clone()).collect();
        let name = form.name.read(cx).value().to_string();
        let account = form.account.read(cx).value().to_string();
        let issues = match provider_from_draft(&name, &account, &existing, &form.target) {
            Ok(_) => Issues::default(),
            Err(issues) => issues,
        };
        let shown = |issue: bool| form.submitted && issue;
        let name_error = shown(issues.name.is_some()).then(|| match issues.name {
            Some(NameIssue::Empty) => self.text("Enter a name."),
            Some(NameIssue::TooLong) => "The name can be at most 64 characters.".into(),
            Some(NameIssue::NoLetterOrDigit) => {
                self.text("The name needs at least one letter or digit.")
            }
            Some(NameIssue::Taken) => self.text("A secret provider with this name exists."),
            None => SharedString::default(),
        });
        let account_error = shown(issues.account.is_some()).then(|| match issues.account {
            Some(AccountIssue::Empty) => self.text("Enter the 1Password account."),
            Some(AccountIssue::TooLong) => "The account can be at most 253 characters.".into(),
            Some(AccountIssue::Format) => {
                "1Password account must be a shorthand, sign-in address, or ID with no spaces."
                    .into()
            }
            None => SharedString::default(),
        });
        let title = match &form.target {
            Target::Add => self.text("Add a 1Password provider").to_string(),
            Target::Edit(id) => {
                let label = providers
                    .iter()
                    .find(|(key, _)| key == id)
                    .and_then(|(_, p)| p.get("label")?.as_str())
                    .unwrap_or(id);
                self.i18n.tr_format("Edit {label}", &[("label", label)])
            }
        };
        let save_label = match form.target {
            Target::Add => "Add provider",
            Target::Edit(_) => "Save changes",
        };
        let field = |label: &str, input: &Entity<InputState>, error: Option<SharedString>| {
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(ui::text_sm(div()).child(self.text(label)))
                .child(ui::input(input, 320.0))
                .children(error.map(|e| ui::note(palette, e).text_color(palette.error)))
        };
        div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(ui::text_sm(div()).child(SharedString::from(title)))
            .child(ui::note(
                palette,
                self.i18n.tr_format(
                    "Provider variables on {_gt_value_1} can read values from it by name. Values are read with the op CLI on that server when a provider starts.",
                    &[("_gt_value_1", environment)],
                ),
            ))
            .child(field("Name", &form.name, name_error))
            .child(field("Account", &form.account, account_error))
            .child(ui::note(
                palette,
                self.text("The account shorthand, sign-in address without https://, or ID that op account list shows."),
            ))
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(
                        ui::button(palette, "secret-form-save", self.text(save_label)).on_click(
                            cx.listener(|this, _, _, cx| this.save_provider_form(cx)),
                        ),
                    )
                    .child(
                        ui::button(palette, "secret-form-cancel", self.text("Cancel")).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.settings_ui.secrets.form = None;
                                cx.notify();
                            }),
                        ),
                    ),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(list: &[&str]) -> HashSet<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn a_name_becomes_a_stable_readable_id() {
        assert_eq!(provider_id_from_name("Personal"), Some("personal".into()));
        assert_eq!(
            provider_id_from_name("  Work — Team 1Password! "),
            Some("work-team-1password".into())
        );
        assert_eq!(provider_id_from_name("***"), None);
        assert_eq!(provider_id_from_name("é"), None);
        let long = "a".repeat(100);
        assert_eq!(provider_id_from_name(&long).unwrap().len(), 64);
        let cut = format!("{} b", "a".repeat(63));
        assert_eq!(provider_id_from_name(&cut), Some("a".repeat(63)));
    }

    #[test]
    fn a_draft_is_checked_field_by_field() {
        let add = Target::Add;
        let ok = provider_from_draft(" Personal ", " my.1password.com ", &ids(&[]), &add).unwrap();
        assert_eq!(ok.0, "personal");
        assert_eq!(
            ok.1,
            json!({"kind": "one_password", "label": "Personal", "config": {"account": "my.1password.com"}})
        );

        let both = provider_from_draft("", "", &ids(&[]), &add).unwrap_err();
        assert_eq!(both.name, Some(NameIssue::Empty));
        assert_eq!(both.account, Some(AccountIssue::Empty));
        assert_eq!(
            provider_from_draft("!!", "a", &ids(&[]), &add)
                .unwrap_err()
                .name,
            Some(NameIssue::NoLetterOrDigit)
        );
        assert_eq!(
            provider_from_draft("Personal", "a", &ids(&["personal"]), &add)
                .unwrap_err()
                .name,
            Some(NameIssue::Taken)
        );
        for bad in ["-flag", "two words", "https://my.1password.com/"] {
            assert_eq!(
                provider_from_draft("P", bad, &ids(&[]), &add)
                    .unwrap_err()
                    .account,
                Some(AccountIssue::Format),
                "{bad}"
            );
        }
        // Editing keeps the id, so its own name is not taken.
        let edit = Target::Edit("personal".into());
        let (id, config) =
            provider_from_draft("Renamed", "me.example", &ids(&["personal"]), &edit).unwrap();
        assert_eq!(id, "personal");
        assert_eq!(config["label"], "Renamed");
        assert_eq!(
            provider_from_draft(&"n".repeat(65), "a", &ids(&[]), &add)
                .unwrap_err()
                .name,
            Some(NameIssue::TooLong)
        );
    }

    #[test]
    fn unknown_providers_are_shown_but_not_edited() {
        let known = json!({"kind": "one_password", "label": "P", "config": {"account": "my.1password.com"}});
        assert_eq!(
            classify(&known),
            Classified::OnePassword {
                account: "my.1password.com".into()
            }
        );
        assert_eq!(
            classify(&json!({"kind": "vault", "label": "V", "config": {}})),
            Classified::Unsupported
        );
        assert_eq!(
            classify(&json!({"kind": "one_password", "label": "P", "config": {"account": "-x"}})),
            Classified::Unsupported
        );
    }

    #[test]
    fn the_placeholder_matches_the_web() {
        // Computed with the web's `redactedPlaceholder` in Node.
        assert_eq!(redacted_placeholder(""), "");
        assert_eq!(redacted_placeholder("my.1password.com"), "9u.xknfjcab9.sde");
        assert_eq!(redacted_placeholder("me@example.com"), "bm@wgxgqxd.gm8");
        assert_eq!(redacted_placeholder("ünï-x"), "7z4-2");
        let shown = redacted_placeholder("my.1password.com");
        assert_eq!(shown.len(), "my.1password.com".len());
        assert_eq!(shown.chars().filter(|c| *c == '.').count(), 2);
        assert_eq!(shown, redacted_placeholder("my.1password.com"));
        assert_ne!(shown, redacted_placeholder("my.1password.org"));
        assert!(
            shown
                .chars()
                .all(|c| c == '.' || "abcdefghjkmnpqrstuvwxyz23456789".contains(c))
        );
    }

    #[test]
    fn it_finds_what_reads_from_a_provider() {
        let reference = |provider: &str| json!({"provider": provider, "reference": "op://v/i/f"});
        let settings = json!({
            "providerInstances": {
                "codex-work": {
                    "driver": "codex", "displayName": "Work",
                    "config": {"apiKey": reference("p"), "other": "plain", "headers": {"x-key": reference("p"), "y": reference("q")}},
                    "environment": [
                        {"name": "TOKEN", "value": reference("p")},
                        {"name": "KEPT", "value": "literal"},
                        {"name": "OTHER", "value": reference("q")},
                    ],
                },
                "plain": {"driver": "claude", "config": {"token": reference("q")}},
            },
            "sourceControlHosts": {"github": {"token": reference("p")}},
            "usageLimitSources": {"u1": {"url": "https://u.example", "label": "Hub", "token": reference("p")}},
            "textGenerators": {"t1": {"baseUrl": "https://t.example", "apiKey": reference("p")}},
            "easDeviceHosts": [{"id": "e1", "label": "Mac mini", "token": reference("p")}],
            "simlockDeviceHosts": [{"id": "s1", "token": reference("p")}],
            "cloudSpeechCredentials": {"openai": reference("p"), "xai": "literal", "openrouter": reference("q")},
        });
        let voice = |provider: &str| format!("Voice · {provider}");
        assert_eq!(
            secret_provider_uses(&settings, "p", &voice),
            [
                "Work · apiKey",
                "Work · x-key",
                "Work · TOKEN",
                "github · token",
                "Hub · token",
                "https://t.example · apiKey",
                "Mac mini · token",
                "s1 · token",
                "Voice · OpenAI",
            ]
        );
        assert!(secret_provider_uses(&settings, "nobody", &voice).is_empty());
        assert!(secret_provider_uses(&Value::Null, "p", &voice).is_empty());
    }
}
