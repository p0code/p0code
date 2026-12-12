//! Browser settings (`/settings/browser`): whether agents may use the shared browser, which the
//! server decides, and the desktop app's own browser options.
//!
//! This client previews pages in the system web view with an address bar. Profiles, where links
//! open, zoom, viewport, appearance, the search engine and recordings belong to the desktop app's
//! browser, so they are listed as the web lists them on a page that is not the desktop app: with
//! "Only available in the desktop app." and no control, rather than as controls that change
//! nothing here.

use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The desktop app's browser options: title, description (the web's English).
const DESKTOP_ONLY: &[(&str, &str, &str)] = &[
    (
        "Browsing",
        "Browser profiles",
        "Profiles separate cookies and logins. Incognito data is cleared when the app closes.",
    ),
    (
        "Browsing",
        "Open links in",
        "Where links in the chat and terminal open. Hold ⌘ or Ctrl while clicking a link to open it in your default browser either way.",
    ),
    (
        "Browsing",
        "Auto-show floating preview",
        "Show the floating preview when an agent opens a browser or device unless the agent says otherwise.",
    ),
    (
        "Browsing",
        "Search engine",
        "What the address bar searches when you type something that isn't a URL.",
    ),
    (
        "Browsing",
        "Default browser viewport",
        "Tab size for you and agents. Fill fits the panel; other sizes show the device toolbar.",
    ),
    (
        "Browsing",
        "Default browser zoom",
        "Page zoom applied to new browser tabs.",
    ),
    (
        "Browsing",
        "Default browser appearance",
        "The color scheme pages are told to prefer. System follows your OS setting.",
    ),
    (
        "Recordings",
        "Browser recording frame rate",
        "Maximum recording rate. 30 fps saves CPU and storage; 60 fps is smoother.",
    ),
    (
        "Recordings",
        "Show key presses in recordings",
        "Show pressed keys and shortcuts in new recordings. Password fields are excluded.",
    ),
    (
        "Recordings",
        "Show mouse presses in recordings",
        "Highlight mouse presses and held buttons in new recordings.",
    ),
];

impl P0App {
    pub(crate) fn render_browser_settings(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let access = self.server_switch_row(
            palette,
            "enableAgentBrowserAccess",
            "Agent browser access",
            "Allow agents to use the shared browser. Projects can override it.",
            settings["enableAgentBrowserAccess"]
                .as_bool()
                .unwrap_or(true),
            cx,
        );
        let mut page = ui::page().child(self.section(palette, "Agent access").row(access));
        for heading in ["Browsing", "Recordings"] {
            let mut section = self.section(palette, heading);
            for (_, title, description) in DESKTOP_ONLY.iter().filter(|(h, ..)| *h == heading) {
                section = section.row(self.row(palette, title, description).control(ui::note(
                    palette,
                    self.text("Only available in the desktop app."),
                )));
            }
            page = page.child(section);
        }
        page.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_desktop_only_row_is_one_the_web_search_knows() {
        for (_, title, _) in DESKTOP_ONLY {
            assert!(
                super::super::search_index::ENTRIES
                    .iter()
                    .any(|e| e.path == "/settings/browser" && e.title == *title),
                "{title} is not a setting of the Browser page"
            );
        }
    }
}
