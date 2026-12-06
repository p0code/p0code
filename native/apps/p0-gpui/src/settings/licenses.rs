//! Open source licenses (`/settings/open-source-licenses`): the notices the web page lists, read
//! from the same `third-party-licenses.json` the server serves beside the web app.

use std::collections::HashSet;
use std::rc::Rc;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, Focusable as _, FontWeight,
    InteractiveElement as _, IntoElement as _, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, Subscription, Window, div, px,
};
use p0_client::attachments::StaticFetchError;
use serde::Deserialize;

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

const MANIFEST_PATH: &str = "third-party-licenses.json";

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LicenseEntry {
    pub bundles: Vec<String>,
    pub kind: String,
    pub license: String,
    pub name: String,
    pub notice_text: String,
    pub source_url: Option<String>,
    pub version: Option<String>,
}

impl LicenseEntry {
    /// What tells one notice from another, as the web keys its rows.
    fn key(&self) -> String {
        format!(
            "{}\u{1}{}\u{1}{}",
            self.kind,
            self.name,
            self.version.as_deref().unwrap_or("")
        )
    }
}

/// Why a manifest was refused, worded as the web words it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManifestProblem {
    Unsupported,
    NotAnObject(usize),
    InvalidShape(usize),
    Duplicate(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u64,
    entries: Vec<serde_json::Value>,
}

fn is_http_url(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

pub fn parse_manifest(text: &str) -> Result<Vec<LicenseEntry>, ManifestProblem> {
    let manifest: Manifest =
        serde_json::from_str(text).map_err(|_| ManifestProblem::Unsupported)?;
    if manifest.schema_version != 1 {
        return Err(ManifestProblem::Unsupported);
    }
    let mut entries = Vec::with_capacity(manifest.entries.len());
    let mut keys = HashSet::new();
    for (index, value) in manifest.entries.into_iter().enumerate() {
        if !value.is_object() {
            return Err(ManifestProblem::NotAnObject(index + 1));
        }
        let entry: LicenseEntry =
            serde_json::from_value(value).map_err(|_| ManifestProblem::InvalidShape(index + 1))?;
        let valid = !entry.bundles.is_empty()
            && matches!(entry.kind.as_str(), "custom" | "package")
            && entry.source_url.as_deref().is_none_or(is_http_url);
        if !valid {
            return Err(ManifestProblem::InvalidShape(index + 1));
        }
        if !keys.insert(entry.key()) {
            return Err(ManifestProblem::Duplicate(entry.key()));
        }
        entries.push(entry);
    }
    Ok(entries)
}

/// The notices whose name, version, license or bundle holds every word of `query`.
pub fn filter_entries<'a>(entries: &'a [LicenseEntry], query: &str) -> Vec<&'a LicenseEntry> {
    let terms: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    entries
        .iter()
        .filter(|entry| {
            let searchable = [
                Some(entry.name.as_str()),
                entry.version.as_deref(),
                Some(entry.license.as_str()),
            ]
            .into_iter()
            .flatten()
            .chain(entry.bundles.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
            terms.iter().all(|term| searchable.contains(term.as_str()))
        })
        .collect()
}

#[derive(Default)]
enum Load {
    #[default]
    Idle,
    Loading,
    Ready(Rc<Vec<LicenseEntry>>),
    Failed(String),
}

#[derive(Default)]
pub struct LicensesUiState {
    load: Load,
    generation: u64,
    search_open: bool,
    search: Option<(Entity<InputState>, Subscription)>,
    open: Option<String>,
}

/// The `other` branch of an ICU plural, which every language's catalog entry has, filled in.
fn plural_other(template: &str, count: usize) -> String {
    let Some(start) = template.find("other {") else {
        return template.replace("{count}", &count.to_string());
    };
    let body = &template[start + "other {".len()..];
    let mut depth = 1;
    let mut end = body.len();
    for (index, c) in body.char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    end = index;
                    break;
                }
            }
            _ => {}
        }
    }
    body[..end].replace("{count}", &count.to_string())
}

impl P0App {
    fn load_licenses(&mut self, cx: &mut Context<Self>) {
        let state = &mut self.settings_ui.licenses;
        state.load = Load::Loading;
        state.generation += 1;
        let generation = state.generation;
        let fetch = self
            .bridge
            .fetch_static_text(&p0_client::EnvKey::Local, MANIFEST_PATH);
        cx.spawn(async move |this, cx| {
            let result = fetch.await;
            this.update(cx, |app, cx| {
                if app.settings_ui.licenses.generation != generation {
                    return;
                }
                let i18n = &app.i18n;
                let load = match result {
                    Ok(text) => match parse_manifest(&text) {
                        Ok(entries) => Load::Ready(Rc::new(entries)),
                        Err(ManifestProblem::Unsupported) => Load::Failed(
                            i18n.tr("The open-source license manifest has an unsupported format.")
                                .to_owned(),
                        ),
                        Err(ManifestProblem::NotAnObject(number)) => Load::Failed(i18n.tr_format(
                            "License entry {number} is not an object.",
                            &[("number", &number.to_string())],
                        )),
                        Err(ManifestProblem::InvalidShape(number)) => Load::Failed(i18n.tr_format(
                            "License entry {number} has an invalid shape.",
                            &[("number", &number.to_string())],
                        )),
                        Err(ManifestProblem::Duplicate(key)) => Load::Failed(i18n.tr_format(
                            "The open-source license manifest contains a duplicate entry: {key}",
                            &[("key", &key.replace('\u{1}', " "))],
                        )),
                    },
                    Err(StaticFetchError::Status(status)) => Load::Failed(i18n.tr_format(
                        "The license manifest request failed with status {status}.",
                        &[("status", &status.to_string())],
                    )),
                    Err(StaticFetchError::Transport(message)) => Load::Failed(message),
                };
                app.settings_ui.licenses.load = load;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn license_search(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some((input, _)) = &self.settings_ui.licenses.search {
            return input.clone();
        }
        let placeholder = self.i18n.tr("Search licenses").to_owned();
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let sub = cx.subscribe_in(&input, window, |_, _, event: &InputEvent, _, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        });
        self.settings_ui.licenses.search = Some((input.clone(), sub));
        input
    }

    fn bundle_labels(&self, bundles: &[String]) -> String {
        bundles
            .iter()
            .map(|bundle| match bundle.as_str() {
                "assets" => self.i18n.tr("Assets").to_owned(),
                "desktop" => self.i18n.tr("Desktop").to_owned(),
                "device-tools" => self.i18n.tr("Device tools").to_owned(),
                "mobile" => self.i18n.tr("Mobile").to_owned(),
                "server" => self.i18n.tr("Server").to_owned(),
                "web" => self.i18n.tr("Web").to_owned(),
                "android" => "Android".to_owned(),
                "ios" => "iOS".to_owned(),
                other => other.to_owned(),
            })
            .collect::<Vec<_>>()
            .join(", ")
    }

    pub(crate) fn render_licenses(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if matches!(self.settings_ui.licenses.load, Load::Idle) {
            self.load_licenses(cx);
        }
        let title = self.text("Third-party notices");
        let section = match &self.settings_ui.licenses.load {
            Load::Idle | Load::Loading => ui::section(palette, title).row(ui::muted_row(
                palette,
                self.text("Loading open-source notices…"),
            )),
            Load::Failed(message) => {
                let retry = ui::button(palette, "licenses-retry", self.text("Try again"))
                    .on_click(cx.listener(|this, _, _, cx| this.load_licenses(cx)));
                ui::section(palette, title).row(
                    ui::row(palette, self.text("Open-source notices are unavailable"))
                        .description(message.clone())
                        .control(retry),
                )
            }
            Load::Ready(entries) => {
                let entries = entries.clone();
                self.licenses_section(palette, title, &entries, window, cx)
            }
        };
        ui::page().child(section).into_any_element()
    }

    fn licenses_section(
        &mut self,
        palette: &AppPalette,
        title: SharedString,
        entries: &Rc<Vec<LicenseEntry>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> ui::Section {
        let search = self.license_search(window, cx);
        let query = search.read(cx).value().to_string();
        let shown = filter_entries(entries, &query);
        let count = if shown.len() == entries.len() {
            plural_other(
                self.i18n
                    .tr("{count, plural, one {{count} notices} other {{count} notices}}"),
                entries.len(),
            )
        } else {
            self.i18n.tr_format(
                "{filtered} of {total}",
                &[
                    ("filtered", &shown.len().to_string()),
                    ("total", &entries.len().to_string()),
                ],
            )
        };
        let open = self.settings_ui.licenses.search_open;
        let toggle = ui::ghost_icon_button(
            palette,
            "licenses-search",
            "search",
            self.text("Search open-source licenses"),
        )
        .on_click(cx.listener(|this, _, window, cx| {
            let state = &mut this.settings_ui.licenses;
            state.search_open = !state.search_open;
            if state.search_open
                && let Some((input, _)) = &state.search
            {
                let handle = input.read(cx).focus_handle(cx);
                window.focus(&handle, cx);
            }
            cx.notify();
        }));
        let action = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(ui::note(palette, count))
            .when(open, |d| {
                d.child(div().w(px(176.0)).child(ui::input_fill(&search)))
            })
            .child(toggle);

        let mut rows: Vec<AnyElement> = Vec::new();
        if shown.is_empty() {
            rows.push(ui::muted_row(
                palette,
                self.text("No licenses match that search."),
            ));
        }
        for entry in shown {
            rows.push(self.license_row(palette, entry, cx));
        }
        ui::section(palette, title).action(action).rows(rows)
    }

    fn license_row(
        &self,
        palette: &AppPalette,
        entry: &LicenseEntry,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let key = entry.key();
        let open = self.settings_ui.licenses.open.as_deref() == Some(key.as_str());
        let toggle_key = key.clone();
        let summary = format!("{} · {}", entry.license, self.bundle_labels(&entry.bundles));
        let head = div()
            .id(SharedString::from(format!("license-{key}")))
            .w_full()
            .min_h(px(36.0))
            .px(px(12.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .cursor_pointer()
            .hover(|d| d.bg(palette.row_hover))
            .on_click(cx.listener(move |this, _, _, cx| {
                let state = &mut this.settings_ui.licenses;
                state.open = if state.open.as_deref() == Some(toggle_key.as_str()) {
                    None
                } else {
                    Some(toggle_key.clone())
                };
                cx.notify();
            }))
            .child(ui::icon(
                if open {
                    "chevron-down"
                } else {
                    "chevron-right"
                },
                14.0,
                palette.icon_muted,
            ))
            .child(
                ui::text_sm(div())
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_baseline()
                    .gap(px(8.0))
                    .child(
                        div()
                            .truncate()
                            .font_weight(FontWeight::MEDIUM)
                            .child(SharedString::from(entry.name.clone())),
                    )
                    .children(entry.version.clone().map(|version| {
                        ui::text_xs(div())
                            .flex_none()
                            .font_family(crate::theme::mono_family())
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(version))
                    })),
            )
            .child(
                ui::text_xs(div())
                    .max_w(px(260.0))
                    .truncate()
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(summary)),
            );
        let source = entry.source_url.clone().map(|url| {
            ui::ghost_icon_button(
                palette,
                SharedString::from(format!("license-source-{key}")),
                "external-link",
                self.text("Project source"),
            )
            .on_click(move |_, _, cx| crate::external::open(&url, cx))
        });
        let mut row = div().w_full().flex().flex_col().child(
            div()
                .w_full()
                .flex()
                .items_center()
                .child(div().flex_1().min_w_0().child(head))
                .children(source.map(|button| div().mr(px(12.0)).child(button))),
        );
        if open {
            row = row.child(
                div().w_full().px(px(38.0)).pt(px(4.0)).pb(px(16.0)).child(
                    ui::text_xs(div())
                        .max_w(px(640.0))
                        .font_family(crate::theme::mono_family())
                        .text_color(palette.foreground.opacity(0.8))
                        .child(SharedString::from(entry.notice_text.clone())),
                ),
            );
        }
        row.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(entries: &str) -> String {
        format!(r#"{{"schemaVersion":1,"entries":[{entries}]}}"#)
    }

    fn entry(name: &str, version: Option<&str>) -> String {
        let version = version.map_or("null".to_owned(), |v| format!("\"{v}\""));
        format!(
            r#"{{"bundles":["web","server"],"kind":"package","license":"MIT","name":"{name}","noticeText":"text","sourceUrl":"https://example.com","version":{version}}}"#
        )
    }

    #[test]
    fn reads_the_web_manifest_and_refuses_what_the_web_refuses() {
        let entries = parse_manifest(&manifest(&entry("left-pad", Some("1.0.0")))).unwrap();
        assert_eq!(entries[0].name, "left-pad");
        assert_eq!(entries[0].bundles, ["web", "server"]);

        assert_eq!(
            parse_manifest("{\"schemaVersion\":2,\"entries\":[]}"),
            Err(ManifestProblem::Unsupported)
        );
        assert_eq!(parse_manifest("nope"), Err(ManifestProblem::Unsupported));
        assert_eq!(
            parse_manifest(&manifest("1")),
            Err(ManifestProblem::NotAnObject(1))
        );
        let ftp = entry("a", None).replace("https://example.com", "ftp://example.com");
        assert_eq!(
            parse_manifest(&manifest(&ftp)),
            Err(ManifestProblem::InvalidShape(1))
        );
        let no_bundles = entry("a", None).replace(r#"["web","server"]"#, "[]");
        assert_eq!(
            parse_manifest(&manifest(&no_bundles)),
            Err(ManifestProblem::InvalidShape(1))
        );
        let twice = format!("{},{}", entry("a", Some("1")), entry("a", Some("1")));
        assert!(matches!(
            parse_manifest(&manifest(&twice)),
            Err(ManifestProblem::Duplicate(_))
        ));
        let versions = format!("{},{}", entry("a", Some("1")), entry("a", Some("2")));
        assert_eq!(parse_manifest(&manifest(&versions)).unwrap().len(), 2);
    }

    #[test]
    fn a_search_needs_every_word() {
        let entries = parse_manifest(&manifest(&format!(
            "{},{}",
            entry("left-pad", Some("1.0.0")),
            entry("serde", Some("1.2.3"))
        )))
        .unwrap();
        assert_eq!(filter_entries(&entries, "").len(), 2);
        assert_eq!(filter_entries(&entries, " LEFT mit ").len(), 1);
        assert_eq!(filter_entries(&entries, "serde 1.2").len(), 1);
        assert_eq!(filter_entries(&entries, "serde 9").len(), 0);
        assert_eq!(filter_entries(&entries, "server").len(), 2);
    }

    #[test]
    fn counts_use_the_catalogs_plural() {
        assert_eq!(
            plural_other(
                "{count, plural, one {{count} notices} other {{count} notices}}",
                7
            ),
            "7 notices"
        );
        assert_eq!(
            plural_other("{count, plural, other {{count} 件の通知}}", 3),
            "3 件の通知"
        );
    }
}
