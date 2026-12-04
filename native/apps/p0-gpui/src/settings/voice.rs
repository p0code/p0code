//! Voice settings (`/settings/voice`): what the server keeps for dictation, which is the cloud
//! transcription API keys and the shared dictionary.
//!
//! This client has no microphone capture, so it cannot dictate and has nothing to say about the
//! microphone, the shortcut, the models run on a machine or a transcript. The page says so, and
//! manages what the web and desktop apps read from the server.
//!
//! An API key goes to the server in the settings patch its own secret storage reads, from a
//! masked input emptied on Save; the server keeps it and sends clients only a redacted value. The
//! page never shows, stores or logs a key.

use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, Window, div, px,
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The web's `SECRET_REDACTED`: what the server sends in place of a saved key.
const REDACTED: &str = "\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}";
const TERM_MAX: usize = 50;
const WORDS_MAX: usize = 100;

/// `(settings key, name the web shows)` of each cloud transcription provider.
const PROVIDERS: [(&str, &str); 3] = [
    ("openai", "OpenAI"),
    ("xai", "Grok Voice Transcribe"),
    ("openrouter", "OpenRouter"),
];

#[derive(Default)]
pub struct VoiceUiState {
    key_form: Option<KeyForm>,
    confirm_remove: Option<&'static str>,
    dictionary_input: Option<Entity<InputState>>,
}

struct KeyForm {
    provider: &'static str,
    input: Entity<InputState>,
    invalid: bool,
}

/// What the server says of a provider's credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Credential {
    None,
    /// A key the server holds; clients never see it.
    Saved,
    /// A secret provider reference, read when dictating.
    Reference {
        provider: String,
    },
}

pub fn credential(settings: &Value, provider: &str) -> Credential {
    match settings.pointer(&format!("/cloudSpeechCredentials/{provider}")) {
        Some(Value::String(text)) if text == REDACTED => Credential::Saved,
        Some(Value::String(text)) if !text.is_empty() => Credential::Saved,
        Some(Value::Object(reference)) => Credential::Reference {
            provider: reference
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        },
        _ => Credential::None,
    }
}

/// An API key the server accepts (`CloudSpeechApiKey`): visible ASCII without spaces, not a URL.
pub fn valid_api_key(key: &str) -> bool {
    let has_scheme = key.find("://").is_some_and(|at| {
        let scheme = &key[..at];
        scheme
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    });
    !key.is_empty() && key.len() <= 4096 && key.chars().all(|c| c.is_ascii_graphic()) && !has_scheme
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Word {
    pub term: String,
    pub aliases: Vec<String>,
}

pub fn dictionary(settings: &Value) -> Vec<Word> {
    settings
        .get("speechProjectCustomWords")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            Some(Word {
                term: entry.get("term")?.as_str()?.to_owned(),
                aliases: entry
                    .get("aliases")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default(),
            })
        })
        .collect()
}

fn words_json(words: &[Word]) -> Value {
    Value::Array(
        words
            .iter()
            .map(|w| json!({ "term": w.term, "aliases": w.aliases }))
            .collect(),
    )
}

/// The terms a draft adds: split on commas and line breaks, spaces collapsed, those already
/// spelled in the dictionary (any case) or repeated left out. `None` when one is too long or the
/// dictionary would pass its limit, so Add stays off as on the web.
pub fn terms_to_add(draft: &str, words: &[Word]) -> Option<Vec<String>> {
    let mut seen: std::collections::HashSet<String> = words
        .iter()
        .flat_map(|w| std::iter::once(&w.term).chain(&w.aliases))
        .map(|s| s.to_lowercase())
        .collect();
    let terms: Vec<String> = draft
        .split([',', '\n'])
        .map(|t| t.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|t| !t.is_empty() && seen.insert(t.to_lowercase()))
        .collect();
    if terms.is_empty() || terms.iter().any(|t| t.chars().count() > TERM_MAX) {
        return None;
    }
    (words.len() + terms.len() <= WORDS_MAX).then_some(terms)
}

impl P0App {
    fn open_key_form(
        &mut self,
        provider: &'static str,
        window: &mut Window,
        cx: &mut Context<P0App>,
    ) {
        let placeholder = self.text("Enter API key");
        let input = cx.new(|cx| {
            InputState::new(window, cx)
                .masked(true)
                .placeholder(placeholder)
        });
        let state = &mut self.settings_ui.voice;
        state.confirm_remove = None;
        state.key_form = Some(KeyForm {
            provider,
            input,
            invalid: false,
        });
        cx.notify();
    }

    fn save_key_form(&mut self, window: &mut Window, cx: &mut Context<P0App>) {
        let Some(form) = self.settings_ui.voice.key_form.as_mut() else {
            return;
        };
        let key = Zeroizing::new(form.input.read(cx).value().trim().to_owned());
        if !valid_api_key(&key) {
            form.invalid = true;
            cx.notify();
            return;
        }
        let provider = form.provider;
        form.input
            .update(cx, |state, cx| state.set_value("", window, cx));
        self.settings_ui.voice.key_form = None;
        self.bridge.save_speech_key(provider, key);
        cx.notify();
    }

    pub(crate) fn render_voice(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (Some(settings), Some(config)) =
            (self.bridge.server_settings(), self.bridge.server_config())
        else {
            return self.loading_note(palette);
        };
        let environment = config.environment.label.clone();
        let labels: std::collections::HashMap<String, String> = settings
            .get("secretProviders")
            .and_then(Value::as_object)
            .map(|map| {
                map.iter()
                    .filter_map(|(id, p)| Some((id.clone(), p.get("label")?.as_str()?.to_owned())))
                    .collect()
            })
            .unwrap_or_default();

        let notice = ui::callout(palette.muted_foreground, palette.card).child(
            "Dictation is not available in this client: it has no microphone capture yet. Cloud transcription keys and the shared dictionary are kept on the server, so you can manage them here and the web and desktop apps use them.",
        );

        let mut transcription = self.section(palette, "Transcription");
        for (provider, name) in PROVIDERS {
            let credential = credential(&settings, provider);
            transcription = transcription.row(self.provider_key_row(
                palette,
                provider,
                name,
                &credential,
                &labels,
                &environment,
                window,
                cx,
            ));
        }

        let words = dictionary(&settings);
        let dictionary_section = self.dictionary_section(palette, &words, window, cx);
        ui::page()
            .child(notice)
            .child(transcription)
            .child(dictionary_section)
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn provider_key_row(
        &self,
        palette: &AppPalette,
        provider: &'static str,
        name: &str,
        credential: &Credential,
        labels: &std::collections::HashMap<String, String>,
        environment: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let state = &self.settings_ui.voice;
        let description = match credential {
            Credential::None => "No API key".to_owned(),
            Credential::Saved => "API key saved".to_owned(),
            Credential::Reference { provider } => format!(
                "API key read from {}",
                labels
                    .get(provider)
                    .map_or(provider.as_str(), String::as_str)
            ),
        };
        let mut row =
            ui::row(palette, SharedString::from(name.to_owned())).description(description);
        let editing = state
            .key_form
            .as_ref()
            .is_some_and(|f| f.provider == provider);
        let manage = ui::button(
            palette,
            SharedString::from(format!("voice-manage-{provider}")),
            self.text(if provider == "openrouter" {
                "Manage OpenRouter"
            } else {
                "Manage key"
            }),
        )
        .disabled(editing)
        .on_click(cx.listener(move |this, _, window, cx| this.open_key_form(provider, window, cx)));
        row = row.control(manage);
        if let Some(form) = state.key_form.as_ref().filter(|f| f.provider == provider) {
            let message = if form.invalid {
                self.text("Enter an API key, not a URL or secret reference.")
            } else {
                self.i18n
                    .tr_format(
                        "Anyone with dictation access to {environment} can bill this key.",
                        &[("environment", environment)],
                    )
                    .into()
            };
            let label = self
                .i18n
                .tr_format("{company} API key", &[("company", name)]);
            row = row.below(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(ui::text_sm(div()).child(SharedString::from(
                        if matches!(credential, Credential::Saved) && provider == "openrouter" {
                            self.text("Replace API key").to_string()
                        } else {
                            label
                        },
                    )))
                    .child(
                        div()
                            .w(px(360.0))
                            .max_w_full()
                            .child(Input::new(&form.input).mask_toggle()),
                    )
                    .child({
                        let note = ui::note(palette, message);
                        if form.invalid {
                            note.text_color(palette.error)
                        } else {
                            note
                        }
                    })
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(palette, "voice-key-save", self.text("Save key"))
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.save_key_form(window, cx)
                                    })),
                            )
                            .child(
                                ui::button(palette, "voice-key-cancel", self.text("Cancel"))
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        if let Some(form) = this.settings_ui.voice.key_form.take() {
                                            form.input
                                                .update(cx, |s, cx| s.set_value("", window, cx));
                                        }
                                        cx.notify();
                                    })),
                            )
                            .when(matches!(credential, Credential::Saved), |d| {
                                d.child(
                                    ui::ghost_label_button(
                                        palette,
                                        "voice-key-remove",
                                        self.text("Remove key…"),
                                    )
                                    .on_click(cx.listener(
                                        move |this, _, _, cx| {
                                            let state = &mut this.settings_ui.voice;
                                            state.key_form = None;
                                            state.confirm_remove = Some(provider);
                                            cx.notify();
                                        },
                                    )),
                                )
                            }),
                    ),
            );
        }
        if state.confirm_remove == Some(provider) {
            let sentence = self.i18n.tr_format(
                "Everyone using {name} for dictation on {environment} will lose access.",
                &[("name", name), ("environment", environment)],
            );
            let title = self
                .i18n
                .tr_format("Remove the {company} key?", &[("company", name)]);
            row = row.below(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(ui::text_sm(div()).child(SharedString::from(title)))
                    .child(ui::note(palette, sentence))
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(
                                    palette,
                                    "voice-remove-confirm",
                                    self.text("Remove key"),
                                )
                                .on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        this.settings_ui.voice.confirm_remove = None;
                                        this.patch_settings(
                                            json!({ "cloudSpeechCredentials": { provider: "" } }),
                                            cx,
                                        );
                                    },
                                )),
                            )
                            .child(
                                ui::button(palette, "voice-remove-cancel", self.text("Cancel"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.settings_ui.voice.confirm_remove = None;
                                        cx.notify();
                                    })),
                            ),
                    ),
            );
        }
        row.into_any_element()
    }

    fn dictionary_section(
        &mut self,
        palette: &AppPalette,
        words: &[Word],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> ui::Section {
        let input = ui::field(
            &mut self.settings_ui.voice.dictionary_input,
            String::new(),
            "Add a word or name".into(),
            window,
            cx,
        );
        let draft = input.read(cx).value().to_string();
        let to_add = terms_to_add(&draft, words);
        let add_input = input.clone();
        let current = words.to_vec();
        let add = ui::button(palette, "voice-dictionary-add", self.text("Add"))
            .disabled(to_add.is_none())
            .on_click(cx.listener(move |this, _, window, cx| {
                let draft = add_input.read(cx).value().to_string();
                let Some(terms) = terms_to_add(&draft, &current) else {
                    return;
                };
                let mut next = current.clone();
                next.extend(terms.into_iter().map(|term| Word {
                    term,
                    aliases: Vec::new(),
                }));
                add_input.update(cx, |state, cx| state.set_value("", window, cx));
                this.patch_settings(json!({ "speechProjectCustomWords": words_json(&next) }), cx);
            }));
        let mut row = self
            .row(
                palette,
                "Shared dictionary",
                "Used by everyone who dictates on this environment.",
            )
            .below(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(ui::input(&input, 320.0))
                    .child(add),
            );
        for (index, word) in words.iter().enumerate() {
            let rest: Vec<Word> = words
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != index)
                .map(|(_, w)| w.clone())
                .collect();
            let spelled = if word.aliases.is_empty() {
                word.term.clone()
            } else {
                format!("{} · {}", word.term, word.aliases.join(", "))
            };
            row = row.below(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        ui::text_sm(div())
                            .min_w_0()
                            .child(SharedString::from(spelled)),
                    )
                    .child(
                        ui::ghost_label_button(
                            palette,
                            SharedString::from(format!("voice-word-remove-{index}")),
                            self.text("Remove"),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.patch_settings(
                                json!({ "speechProjectCustomWords": words_json(&rest) }),
                                cx,
                            );
                        })),
                    ),
            );
        }
        self.section(palette, "Dictionary").row(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_sends_a_redacted_key_or_a_reference_and_never_the_key() {
        let settings = json!({"cloudSpeechCredentials": {
            "openai": REDACTED, "xai": "", "openrouter": {"provider": "vault", "reference": "op://a/b/c"},
        }});
        assert_eq!(credential(&settings, "openai"), Credential::Saved);
        assert_eq!(credential(&settings, "xai"), Credential::None);
        assert_eq!(
            credential(&settings, "openrouter"),
            Credential::Reference {
                provider: "vault".into()
            }
        );
        assert_eq!(credential(&Value::Null, "openai"), Credential::None);
    }

    #[test]
    fn an_api_key_is_a_token_not_a_url() {
        assert!(valid_api_key("sk-abc_123.XYZ"));
        assert!(!valid_api_key(""));
        assert!(!valid_api_key("two words"));
        assert!(!valid_api_key("https://api.example.com/key"));
        assert!(!valid_api_key("op://vault/item/field"));
        assert!(!valid_api_key("clé"));
        assert!(!valid_api_key(&"k".repeat(4097)));
        assert!(valid_api_key(&"k".repeat(4096)));
    }

    #[test]
    fn terms_are_split_deduplicated_and_limited() {
        let words = vec![Word {
            term: "Kubernetes".into(),
            aliases: vec!["k8s".into()],
        }];
        assert_eq!(
            terms_to_add("p0code,  Ping   Code\nkubernetes, K8S, p0CODE", &words),
            Some(vec!["p0code".into(), "Ping Code".into()])
        );
        assert_eq!(terms_to_add(" , \n", &words), None);
        assert_eq!(terms_to_add(&"x".repeat(51), &words), None);
        assert!(terms_to_add(&"x".repeat(50), &words).is_some());
        let full: Vec<Word> = (0..100)
            .map(|i| Word {
                term: format!("w{i}"),
                aliases: vec![],
            })
            .collect();
        assert_eq!(terms_to_add("one more", &full), None);
        assert_eq!(
            dictionary(&json!({"speechProjectCustomWords": [{"term": "a", "aliases": ["b"]}]})),
            vec![Word {
                term: "a".into(),
                aliases: vec!["b".into()]
            }]
        );
    }
}
