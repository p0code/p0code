//! Minimal i18n catalog loader backed by `apps/web/src/i18n/translations/*.json`.
//!
//! Only the keys actively referenced by `p0-gpui` are retained in memory at runtime,
//! with `en` as fallback and automatic system locale resolution.

use std::collections::HashMap;

const EN_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/en.json");
const DE_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/de.json");
const ES_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/es.json");
const FR_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/fr.json");
const JA_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/ja.json");
const KO_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/ko.json");
const PT_BR_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/pt-BR.json");
const RU_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/ru.json");
const SV_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/sv.json");
const ZH_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/zh.json");
const ZH_TW_JSON: &str = include_str!("../../../../apps/web/src/i18n/translations/zh-TW.json");

macro_rules! define_keys {
    ($($variant:ident => $id:literal),* $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum Key {
            $($variant),*
        }

        impl Key {
            pub const ALL: &'static [Key] = &[$(Key::$variant),*];

            pub const fn id(self) -> &'static str {
                match self {
                    $(Key::$variant => $id),*
                }
            }
        }
    };
}

define_keys! {
    Send => "653405e4ed498d9f",
    Stop => "4bf9327818b58241",
    Accept => "94097f426322e936",
    Decline => "a5d211c810f56b07",
    Connected => "3f7a4f552eb9ee75",
    Connecting => "81637e5d81ca080e",
    Reconnecting => "290697130e4e1406",
    NotConnected => "db330a304b3c7a17",
    Offline => "5b2287f7b10cfa2f",
    Reconnect => "0f8bee1d8602ddf7",
    Retry => "403ea72058c9e917",
    Projects => "ecba5df38e97ffdd",
    Threads => "3d57efc5e941cd4b",
    Thread => "1f8bf7d711574275",
    NewThread => "27a6b1d0f7d6626c",
    NoProjectsYet => "6392f9e0f61ae70c",
    NoThreadsFound => "783b07af89f80cc1",
    UntitledThread => "d35e15e79ab8b8eb",
    AskAnything => "409d88c5c6a1eabc",
    Thinking => "087a8b438583ce99",
    Reasoning => "58d130323d1dea57",
    Plan => "21fbd82ecb2862c7",
    Model => "8257030da7a4ad4e",
    Tools => "196f10d90dcf0729",
    Command => "23cc5aaa9124554a",
    ApprovalNeeded => "641b628eee739c41",
    ApprovalRequested => "9e804a6f336ca577",
    WaitingForApproval => "9c65d76ca030950f",
    NeedsApproval => "8f87dd57633cf866",
    Supervised => "bd992b8d589981a8",
    AutoAcceptEdits => "1d90e83ff6260ec8",
    Auto => "575aecafdb7dbe30",
    FullAccess => "5574c20e473ddb5b",
    Pending => "374dac09151d4578",
    Running => "00fa39796ba143d1",
    Working => "8f12754030c723ca",
    Completed => "3dd89098d00a2a94",
    Done => "0a85b907cb9dc873",
    Failed => "0868ef671189f03c",
    Cancelled => "381cb077d77f652c",
    Waiting => "014fa4b777e09303",
    Idle => "552052a11ae4c14c",
    Queued => "02f1544098540869",
    Error => "921e608e5fef7ef6",
    Loading => "5a0125dd9241cdec",
    LoadingMessages => "19b2e495ea84d16a",
    ShowDetails => "97040363f1f62ee7",
    HideDetails => "88520f583bd9918c",
    You => "282ea8ade30077e7",
    System => "0462710704f77d56",
    Permissions => "f0d4573b2e03e2a7",
    Settings => "5c9546c1890c92e4",
    AskForSecret => "426e688beafeafb5",
    Declined => "9438f05ee269d191",
}

/// What the native client calls itself, so it is not taken for the Electron app.
pub const APP_NAME: &str = "p0Code (GPUI)";

/// Names the app [`APP_NAME`] where the shared catalogs say the product's name. Paths, protocol
/// names and file names (`~/.p0code`, `p0code://`, `p0code.json`) are left alone.
fn brand(text: &str) -> String {
    const PRODUCT: &str = "p0code";
    let part_of_name = |c: char| c.is_ascii_alphanumeric() || "./\\_-@:".contains(c);
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for (start, _) in text.match_indices(PRODUCT) {
        let end = start + PRODUCT.len();
        let before = text[..start].chars().next_back();
        let mut after = text[end..].chars();
        let identifier = before.is_some_and(part_of_name)
            || match after.next() {
                // A sentence may end here; `p0code.json` goes on.
                Some('.') => after.next().is_some_and(|c| c.is_ascii_alphanumeric()),
                Some(':') => after.next() == Some('/'),
                Some(c) => part_of_name(c),
                None => false,
            };
        if !identifier {
            out.push_str(&text[copied..start]);
            out.push_str(APP_NAME);
            copied = end;
        }
    }
    out.push_str(&text[copied..]);
    out
}

/// Locales the web catalogs ship, with their own names for the Language setting.
pub const SUPPORTED_LOCALES: &[(&str, &str)] = &[
    ("en", "English"),
    ("de", "Deutsch"),
    ("es", "Español"),
    ("fr", "Français"),
    ("ja", "日本語"),
    ("ko", "한국어"),
    ("pt-BR", "Português (Brasil)"),
    ("ru", "Русский"),
    ("sv", "Svenska"),
    ("zh", "简体中文"),
    ("zh-TW", "繁體中文"),
];

#[derive(Debug)]
struct Inner {
    /// Catalog id -> text in the active locale (English where it has no translation).
    by_id: HashMap<String, String>,
    /// English text -> catalog id, so native code can look strings up by their English.
    id_by_english: HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct Catalog {
    locale: String,
    inner: std::sync::Arc<Inner>,
}

impl Catalog {
    /// Load translations for the active system locale, falling back to `en`.
    pub fn for_system() -> Self {
        let locale = sys_locale::get_locale().unwrap_or_else(|| "en".to_owned());
        Self::for_locale(&locale)
    }

    /// Load translations for a BCP-47 locale tag (e.g. `"en-US"`, `"zh-TW"`, `"ja"`).
    pub fn for_locale(locale: &str) -> Self {
        let normalized = resolve_supported_locale(locale);
        let mut by_id = parse_catalog(EN_JSON);
        let mut id_by_english = HashMap::with_capacity(by_id.len());
        for (id, text) in &by_id {
            // Several ids can share English text (different `$context`); keep a stable one.
            id_by_english
                .entry(text.clone())
                .and_modify(|existing: &mut String| {
                    if id < existing {
                        existing.clone_from(id);
                    }
                })
                .or_insert_with(|| id.clone());
        }
        if let Some(raw) = locale_json(normalized) {
            by_id.extend(parse_catalog(raw));
        }
        // After indexing by English, which callers look up unbranded.
        for text in by_id.values_mut() {
            if text.contains("p0code") {
                *text = brand(text);
            }
        }
        Self {
            locale: normalized.to_owned(),
            inner: std::sync::Arc::new(Inner {
                by_id,
                id_by_english,
            }),
        }
    }

    pub fn locale(&self) -> &str {
        &self.locale
    }

    pub fn get(&self, key: Key) -> &str {
        self.inner
            .by_id
            .get(key.id())
            .map(String::as_str)
            .unwrap_or_else(|| key.id())
    }

    /// The translation of a string the web app also shows, by its English text; the English
    /// itself when the catalogs do not have it.
    pub fn tr<'a>(&'a self, english: &'a str) -> &'a str {
        self.inner
            .id_by_english
            .get(english)
            .and_then(|id| self.inner.by_id.get(id))
            .map_or(english, String::as_str)
    }

    /// Like [`Self::tr`], then substitutes `{name}` placeholders.
    pub fn tr_format(&self, english: &str, vars: &[(&str, &str)]) -> String {
        substitute(self.tr(english), vars)
    }

    pub fn format(&self, key: Key, vars: &[(&str, &str)]) -> String {
        substitute(self.get(key), vars)
    }
}

fn substitute(template: &str, vars: &[(&str, &str)]) -> String {
    let mut out = template.to_owned();
    for (name, value) in vars {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

pub fn resolve_supported_locale(raw: &str) -> &'static str {
    let lower = raw.trim().replace('_', "-").to_ascii_lowercase();
    if lower.starts_with("zh-tw") || lower.starts_with("zh-hk") || lower.starts_with("zh-hant") {
        return "zh-TW";
    }
    if lower.starts_with("zh") {
        return "zh";
    }
    if lower.starts_with("pt") {
        return "pt-BR";
    }
    if lower.starts_with("de") {
        return "de";
    }
    if lower.starts_with("es") {
        return "es";
    }
    if lower.starts_with("fr") {
        return "fr";
    }
    if lower.starts_with("ja") {
        return "ja";
    }
    if lower.starts_with("ko") {
        return "ko";
    }
    if lower.starts_with("ru") {
        return "ru";
    }
    if lower.starts_with("sv") {
        return "sv";
    }
    "en"
}

fn locale_json(locale: &str) -> Option<&'static str> {
    match locale {
        "en" => None,
        "de" => Some(DE_JSON),
        "es" => Some(ES_JSON),
        "fr" => Some(FR_JSON),
        "ja" => Some(JA_JSON),
        "ko" => Some(KO_JSON),
        "pt-BR" => Some(PT_BR_JSON),
        "ru" => Some(RU_JSON),
        "sv" => Some(SV_JSON),
        "zh" => Some(ZH_JSON),
        "zh-TW" => Some(ZH_TW_JSON),
        _ => None,
    }
}

fn parse_catalog(raw: &str) -> HashMap<String, String> {
    let parsed: HashMap<String, serde_json::Value> = serde_json::from_str(raw).unwrap_or_default();
    parsed
        .into_iter()
        .filter_map(|(id, value)| Some((id, template(&value)?)))
        .collect()
}

/// A catalog entry as text. JSX entries (`<T>Create "<Var>name</Var>"</T>`) are arrays of text and
/// variables; they read as `Create "{_gt_value_1}"` so native code can fill them with
/// [`Catalog::tr_format`]. Entries that wrap elements (`<span>`) have no plain-text form.
fn template(value: &serde_json::Value) -> Option<String> {
    let parts = match value {
        serde_json::Value::String(text) => return Some(text.clone()),
        serde_json::Value::Array(parts) => parts,
        _ => return None,
    };
    parts
        .iter()
        .map(|part| match part {
            serde_json::Value::String(text) => Some(text.clone()),
            // A tagged-template value: `gt`Thread on ${{ machine }}`` stores `["machine"]`.
            serde_json::Value::Array(name) if name.len() == 1 => {
                Some(format!("{{{}}}", name[0].as_str()?))
            }
            // A JSX `<Var>`, named by its position as gt names it in source.
            serde_json::Value::Object(map) if map.get("v")?.as_str() == Some("v") => {
                Some(match map.get("k").and_then(serde_json::Value::as_str) {
                    Some(name) => format!("{{{name}}}"),
                    None => format!("{{_gt_value_{}}}", map.get("i")?.as_u64()?),
                })
            }
            _ => None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_used_key_exists_in_en_json() {
        let en: HashMap<String, serde_json::Value> =
            serde_json::from_str(EN_JSON).expect("en.json must parse as JSON object");
        let missing: Vec<_> = Key::ALL
            .iter()
            .filter(|k| en.get(k.id()).and_then(serde_json::Value::as_str).is_none())
            .map(|k| format!("{k:?} ({})", k.id()))
            .collect();
        assert!(
            missing.is_empty(),
            "keys missing from apps/web/src/i18n/translations/en.json: {missing:?}"
        );
    }

    #[test]
    fn jsx_entries_with_variables_read_as_templates() {
        let en = Catalog::for_locale("en");
        assert_eq!(
            en.tr_format(
                "Create new ref \"{_gt_value_1}\"",
                &[("_gt_value_1", "topic")]
            ),
            "Create new ref \"topic\""
        );
    }

    #[test]
    fn resolves_english_and_non_english_locales() {
        let en = Catalog::for_locale("en-US");
        assert_eq!(en.locale(), "en");
        assert_eq!(en.get(Key::Send), "Send");
        assert_eq!(en.get(Key::Accept), "Accept");

        let ja = Catalog::for_locale("ja_JP.UTF-8");
        assert_eq!(ja.locale(), "ja");
        assert!(!ja.get(Key::Send).is_empty());

        let zh_tw = Catalog::for_locale("zh-Hant-TW");
        assert_eq!(zh_tw.locale(), "zh-TW");
        assert!(!zh_tw.get(Key::Projects).is_empty());
    }

    #[test]
    fn the_catalogs_name_this_client_and_leave_paths_alone() {
        let sentence = "Open pull requests in p0code";
        assert_eq!(
            Catalog::for_locale("en").tr(sentence),
            "Open pull requests in p0Code (GPUI)"
        );
        assert!(Catalog::for_locale("zh-TW").tr(sentence).contains(APP_NAME));
        assert_eq!(brand("used by p0code."), "used by p0Code (GPUI).");
        assert_eq!(brand("p0code's own"), "p0Code (GPUI)'s own");
        for kept in [
            "~/.p0code/scratch",
            "p0code://thread/1",
            "p0code.json",
            "p0code-server",
            "me@p0code",
        ] {
            assert_eq!(brand(kept), kept);
        }
    }

    #[test]
    fn looks_up_by_english_text() {
        let zh_tw = Catalog::for_locale("zh-TW");
        assert_ne!(zh_tw.tr("Settings"), "Settings");
        assert_eq!(zh_tw.tr("Settings"), zh_tw.get(Key::Settings));
        for native_key in [
            "All turns",
            "Path to a file",
            "Uploading…",
            "Access & sharing",
            "Host resources",
        ] {
            assert_ne!(
                zh_tw.tr(native_key),
                native_key,
                "expected zh-TW translation for {native_key:?}"
            );
        }
        assert_eq!(
            zh_tw.tr("A string the web app never shows"),
            "A string the web app never shows"
        );
        assert_eq!(Catalog::for_locale("en").tr("Appearance"), "Appearance");
    }
}
