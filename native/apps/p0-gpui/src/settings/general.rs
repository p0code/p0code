//! General settings (`/settings/general`): notifications, confirmations and display preferences,
//! all kept in `LocalPrefs`. Sections and copy follow the web's `GeneralSettingsPanel`.

use gpui_kit::{Context, IntoElement, ParentElement as _, SharedString};
use p0_i18n::SUPPORTED_LOCALES;

use crate::app::P0App;
use crate::settings::{LocalPrefs, ui};
use crate::theme::AppPalette;

pub const NOTIFICATION_MODES: [(&str, &str); 4] = [
    ("off", "Off"),
    ("notifications", "Notifications only"),
    ("sound", "Sound only"),
    ("notifications-and-sound", "Notifications with sound"),
];

pub const TIMESTAMP_FORMATS: [(&str, &str); 3] = [
    ("locale", "System default"),
    ("12-hour", "12-hour"),
    ("24-hour", "24-hour"),
];

/// The web's `SIDEBAR_PROJECT_SORT_ORDER_LABELS`.
pub const PROJECT_ORDERS: [(&str, &str); 3] = [
    ("updated_at", "Last user message"),
    ("created_at", "Created at"),
    ("manual", "Manual"),
];

pub const USAGE_DISPLAY_MODES: [(&str, &str); 2] = [("left", "Left"), ("used", "Used")];

/// A boolean preference of this device and the web's copy for it.
type Toggle = (
    &'static str,
    &'static str,
    &'static str,
    fn(&mut LocalPrefs) -> &mut bool,
);

const IN_APP: [Toggle; 1] = [(
    "setting-in-app-notifications",
    "In-app notifications",
    "Show a toast when another thread finishes, fails, or needs input or approval while this app has focus.",
    |p| &mut p.in_app_notifications_enabled,
)];

const CONFIRMATIONS: [Toggle; 4] = [
    (
        "setting-confirm-unpin",
        "Unpin confirmation",
        "Ask before unpinning a thread from the pinned section.",
        |p| &mut p.confirm_thread_unpin,
    ),
    (
        "setting-confirm-archive",
        "Archive confirmation",
        "Require a second click on the inline archive action before a thread is archived.",
        |p| &mut p.confirm_thread_archive,
    ),
    (
        "setting-confirm-delete",
        "Delete confirmation",
        "Ask before deleting a thread and its chat history.",
        |p| &mut p.confirm_thread_delete,
    ),
    (
        "setting-confirm-terminal-close",
        "Terminal close confirmation",
        "Ask before closing terminals and stopping their running processes.",
        |p| &mut p.confirm_terminal_close,
    ),
];

impl P0App {
    /// Switch rows for booleans of `LocalPrefs`.
    fn toggle_rows(
        &self,
        palette: &AppPalette,
        toggles: &[Toggle],
        cx: &mut Context<Self>,
    ) -> Vec<ui::Row> {
        let mut prefs = self.prefs.clone();
        toggles
            .iter()
            .map(|&(id, title, description, field)| {
                let checked = *field(&mut prefs);
                self.row(palette, title, description)
                    .control(self.switch_of(
                        palette,
                        id,
                        title,
                        checked,
                        move |this, on, window, cx| {
                            this.update_prefs(|p| *field(p) = on, window, cx)
                        },
                        cx,
                    ))
            })
            .collect()
    }

    pub(crate) fn render_general(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mode = self.select_of(
            palette,
            "notification-mode",
            224.0,
            &NOTIFICATION_MODES.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.notification_mode.clone(),
            |this, value, window, cx| {
                this.update_prefs(|p| p.notification_mode = value, window, cx)
            },
            cx,
        );
        let notifications = self
            .section(palette, "Notifications")
            .row(
                self.row(
                    palette,
                    "Thread notifications",
                    "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while p0code is open.",
                )
                .control(mode),
            )
            .rows(self.toggle_rows(palette, &IN_APP, cx));

        let grouped = self.prefs.sidebar_project_grouping_mode != "separate";
        let grouping = self.switch_of(
            palette,
            "setting-project-grouping",
            "Project grouping",
            grouped,
            |this, on, window, cx| {
                this.update_prefs(
                    |p| {
                        if !on && p.sidebar_project_grouping_mode != "separate" {
                            p.last_enabled_project_grouping_mode =
                                p.sidebar_project_grouping_mode.clone();
                        }
                        // Turning it back on returns to the mode it was last on in.
                        p.sidebar_project_grouping_mode = if !on {
                            "separate".to_owned()
                        } else if p.last_enabled_project_grouping_mode == "repository_path" {
                            "repository_path".to_owned()
                        } else {
                            "repository".to_owned()
                        };
                    },
                    window,
                    cx,
                )
            },
            cx,
        );
        let order = self.select_of(
            palette,
            "project-order",
            176.0,
            &PROJECT_ORDERS.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.sidebar_project_sort_order.clone(),
            |this, value, window, cx| {
                this.update_prefs(|p| p.sidebar_project_sort_order = value, window, cx)
            },
            cx,
        );
        let working = self.switch_of(
            palette,
            "setting-working-shelf",
            "Working section",
            self.prefs.sidebar_working_shelf_enabled,
            |this, on, window, cx| {
                this.update_prefs(|p| p.sidebar_working_shelf_enabled = on, window, cx)
            },
            cx,
        );
        let sidebar = self
            .section(palette, "Sidebar")
            .row(
                self.row(
                    palette,
                    "Project grouping",
                    "Combine matching repositories across environments.",
                )
                .control(grouping),
            )
            .row(
                self.row(
                    palette,
                    "Project order",
                    "Order of projects in the sidebar project picker and command palette.",
                )
                .control(order),
            )
            .row(
                self.row(
                    palette,
                    "Working section",
                    "Fold working and monitoring threads into a Working section. They return to the top of the inbox when they need you. The boring sidebar in Labs has no Working section.",
                )
                .control(working),
            );

        let confirmations = self
            .section(palette, "Confirmations")
            .rows(self.toggle_rows(palette, &CONFIRMATIONS, cx));

        let languages = std::iter::once((String::new(), self.text("System default")))
            .chain(
                SUPPORTED_LOCALES
                    .iter()
                    .map(|(code, name)| (code.to_string(), SharedString::from(*name))),
            )
            .collect();
        let language = ui::select(
            palette,
            "language",
            176.0,
            languages,
            &self.prefs.language.clone().unwrap_or_default(),
            cx.listener(|this, code: &String, window, cx| {
                let code = (!code.is_empty()).then(|| code.clone());
                this.update_prefs(|p| p.language = code, window, cx)
            }),
        );
        let time_format = self.select_of(
            palette,
            "time-format",
            176.0,
            &TIMESTAMP_FORMATS.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.timestamp_format.clone(),
            |this, value, window, cx| this.update_prefs(|p| p.timestamp_format = value, window, cx),
            cx,
        );
        let usage = self.select_of(
            palette,
            "usage-display-mode",
            176.0,
            &USAGE_DISPLAY_MODES.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.usage_display_mode.clone(),
            |this, value, window, cx| {
                this.update_prefs(|p| p.usage_display_mode = value, window, cx)
            },
            cx,
        );
        let display = self
            .section(palette, "Display")
            .row(
                self.row(
                    palette,
                    "Language",
                    "System default follows your browser or OS language.",
                )
                .control(language),
            )
            .row(
                self.row(
                    palette,
                    "Time format",
                    "System default follows your browser or OS clock preference.",
                )
                .control(time_format),
            )
            .row(
                self.row(
                    palette,
                    "Show usage as",
                    "Show usage limits and context windows as what is left or what has been used.",
                )
                .control(usage),
            );

        ui::page()
            .child(notifications)
            .child(sidebar)
            .child(confirmations)
            .child(display)
    }
}
