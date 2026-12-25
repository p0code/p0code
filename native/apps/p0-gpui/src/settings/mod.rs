//! Settings: the section list mirrors `apps/web/src/components/settings/settingsSearch.ts`
//! (same order, groups and English labels, so the web translations apply). Each native section
//! lives in its own module under `settings/`.

pub mod about;
pub mod access;
pub mod agent_storage;
pub mod appearance;
pub mod archived;
pub mod browser;
pub mod chat;
pub mod clients;
pub mod connections;
pub mod deploy;
pub mod devices;
pub mod diagnostics;
pub mod diffs;
pub mod environments;
pub mod general;
pub mod keybindings;
pub mod labs;
pub mod licenses;
pub mod maintenance;
pub mod plugin_installer;
pub mod plugins;
pub mod projects;
pub mod providers;
pub mod relay;
pub mod scheduled_tasks;
mod search;
mod search_index;
pub mod secrets;
mod shell;
pub mod snap_shot;
pub mod source_control;
pub mod teams;
pub mod threads;
pub mod tools;
pub mod ui;
pub mod voice;
pub mod worktrees;

pub(crate) use shell::icon_path as section_icon_path;

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use gpui_kit::{AnyElement, Empty, IntoElement};
use p0_client::ServerAddress;
use p0_protocol::RuntimeMode;
use serde::{Deserialize, Serialize};

use crate::theme::{ThemeChoice, ThemePreference};

#[derive(Default)]
pub struct SettingsUiState {
    pub(crate) shell: shell::ShellUiState,
    pub archived: archived::ArchivedUiState,
    pub clients: clients::ClientsUiState,
    pub connections: connections::ConnectionsUiState,
    pub devices: devices::DevicesUiState,
    pub deploy: deploy::DeployUiState,
    pub environments: environments::EnvironmentsUiState,
    pub diagnostics: diagnostics::DiagnosticsUiState,
    pub keybindings: keybindings::KeybindingsUiState,
    pub labs: labs::LabsUiState,
    pub licenses: licenses::LicensesUiState,
    pub maintenance: maintenance::MaintenanceUiState,
    pub agent_storage: agent_storage::AgentStorageUiState,
    pub plugins: plugin_installer::PluginsUiState,
    pub providers: providers::ProvidersUiState,
    pub relay: relay::RelayUiState,
    pub scheduled_tasks: scheduled_tasks::ScheduledTasksUiState,
    pub secrets: secrets::SecretsUiState,
    pub source_control: source_control::SourceControlUiState,
    pub teams: teams::TeamsUiState,
    pub threads: threads::ThreadsUiState,
    pub tools: tools::ToolsUiState,
    pub voice: voice::VoiceUiState,
    pub worktrees: worktrees::WorktreesUiState,
}

pub struct Section {
    pub path: &'static str,
    pub label: &'static str,
    /// Heading shown above the section's group; `None` when the web app hides it.
    pub group: Option<&'static str>,
}

const fn section(path: &'static str, label: &'static str, group: Option<&'static str>) -> Section {
    Section { path, label, group }
}

pub const SECTIONS: [Section; 26] = [
    section("/settings/general", "General", None),
    section("/settings/appearance", "Appearance", None),
    section("/settings/chat", "Chat", None),
    section("/settings/diffs", "Diffs & pull requests", None),
    section("/settings/keybindings", "Keybindings", None),
    section("/settings/voice", "Voice", None),
    section("/settings/snap-shot", "SnapShots", None),
    section("/settings/providers", "Providers", Some("Agents")),
    section("/settings/tools", "Tools", Some("Agents")),
    section("/settings/threads", "Threads", Some("Agents")),
    section("/settings/browser", "Browser", Some("Agents")),
    section("/settings/devices", "Devices", Some("Agents")),
    section(
        "/settings/scheduled-tasks",
        "Scheduled tasks",
        Some("Agents"),
    ),
    section("/settings/projects", "Projects", Some("Code")),
    section(
        "/settings/source-control",
        "Source control & issues",
        Some("Code"),
    ),
    section("/settings/worktrees", "Worktrees", Some("Code")),
    section("/settings/deploy", "Deploy", Some("Code")),
    section("/settings/connections", "Environments", Some("Connections")),
    section("/settings/access", "Sharing & access", Some("Connections")),
    section("/settings/secrets", "Secrets", Some("Connections")),
    section("/settings/plugins", "Plugins", Some("Connections")),
    section("/settings/maintenance", "Maintenance", None),
    section("/settings/labs", "Labs", None),
    section("/settings/about", "About", None),
    section("/settings/archived", "Archive", None),
    section("/settings/diagnostics", "Diagnostics", None),
];

/// Open source licenses: a page of its own, reached from About and left out of the navigation,
/// as the web leaves it out of its search list.
pub const LICENSES_PATH: &str = "/settings/open-source-licenses";
static LICENSES: Section = section(LICENSES_PATH, "Open source licenses", None);

pub fn find_section(path: &str) -> Option<&'static Section> {
    if path == LICENSES_PATH {
        return Some(&LICENSES);
    }
    SECTIONS.iter().find(|s| s.path == path)
}

/// The web app's page for a section, served by the same `p0d`. `None` when that `p0d` is on a
/// filesystem socket, which a browser cannot open: pages leave their web links out.
pub fn web_url(server: &ServerAddress, path: &str) -> Option<String> {
    match server {
        ServerAddress::Url(_) => Some(server.http_url(path)),
        ServerAddress::Socket(_) => None,
    }
}

/// The control `make` builds for a web link, or nothing without one.
pub fn web_control<E: IntoElement>(
    url: Option<String>,
    make: impl FnOnce(String) -> E,
) -> AnyElement {
    match url {
        Some(url) => make(url).into_any_element(),
        None => Empty.into_any_element(),
    }
}

fn default_true() -> bool {
    true
}
fn default_grouping() -> String {
    "repository".to_owned()
}
fn default_project_order() -> String {
    "updated_at".to_owned()
}
fn default_off() -> String {
    "off".to_owned()
}
fn default_locale() -> String {
    "locale".to_owned()
}
fn default_left() -> String {
    "left".to_owned()
}
fn default_enter() -> String {
    "enter".to_owned()
}
fn default_steer() -> String {
    "steer".to_owned()
}
fn default_show_all() -> String {
    "showAll".to_owned()
}
fn default_stacked() -> String {
    "stacked".to_owned()
}
fn default_red_green() -> String {
    "red-green".to_owned()
}

const PREFS_FILE: &str = "native-client.json";

/// Preferences the web app keeps per client (its `ClientSettings`); the native client keeps them
/// in the home it runs on, as the desktop app keeps `client-settings.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LocalPrefs {
    /// The color scheme.
    pub theme: ThemePreference,
    pub themes: ThemeChoice,
    /// The server's default theme and color scheme already taken up, so each set applies once.
    pub applied_default_theme: Option<String>,
    pub applied_default_appearance: Option<String>,
    /// A supported locale code; `None` follows the system.
    pub language: Option<String>,
    pub sidebar_hidden: bool,
    pub(crate) usage_tab: crate::usage::UsageTab,
    pub(crate) usage_period: u16,
    pub(crate) usage_filter: crate::usage::ProviderFilter,
    /// The thread details card is closed where it would dock.
    pub details_card_hidden: bool,
    /// The sidebar's Settled, Snoozed and Hidden shelves are open.
    pub settled_expanded: bool,
    pub snoozed_expanded: bool,
    pub hidden_expanded: bool,
    /// The Working section is open (it shows only the open thread while shut).
    pub working_expanded: bool,
    /// The web's `sidebarProjectGroupingMode`: `repository`, `repository_path` or `separate`.
    #[serde(default = "default_grouping")]
    pub sidebar_project_grouping_mode: String,
    pub project_grouping_overrides: BTreeMap<String, String>,
    /// The grouping the switch returns to when turned back on (the web keeps it in browser
    /// storage).
    #[serde(default = "default_grouping")]
    pub last_enabled_project_grouping_mode: String,
    /// The web's `sidebarProjectSortOrder`: `updated_at`, `created_at` or `manual`.
    #[serde(default = "default_project_order")]
    pub sidebar_project_sort_order: String,
    /// The web's `sidebarWorkingShelfEnabled`.
    #[serde(default = "default_true")]
    pub sidebar_working_shelf_enabled: bool,
    /// When first-run setup finished or was found unnecessary (the web's `onboardingCompletedAt`).
    pub onboarding_completed_at: Option<String>,
    /// The thread open when the app last closed, opened again at the next start.
    pub last_thread_id: Option<String>,
    /// The model last picked, which a new thread starts with.
    pub last_model: Option<p0_protocol::ModelSelection>,
    #[serde(default = "default_off")]
    pub notification_mode: String,
    pub in_app_notifications_enabled: bool,
    #[serde(default = "default_locale")]
    pub timestamp_format: String,
    #[serde(default = "default_left")]
    pub usage_display_mode: String,
    pub confirm_thread_unpin: bool,
    pub confirm_thread_archive: bool,
    #[serde(default = "default_true")]
    pub confirm_thread_delete: bool,
    #[serde(default = "default_true")]
    pub confirm_terminal_close: bool,
    #[serde(default = "default_enter")]
    pub send_shortcut: String,
    #[serde(default = "default_steer")]
    pub follow_up_behavior: String,
    #[serde(default = "default_show_all")]
    pub tool_call_visibility: String,
    #[serde(default = "default_true")]
    pub show_skills_in_slash_menu: bool,
    #[serde(default = "default_stacked")]
    pub diff_layout: String,
    pub diff_ignore_whitespace: bool,
    pub diff_files_collapsed: bool,
    #[serde(default = "default_red_green")]
    pub diff_color_scheme: String,
    /// The web's `wordWrap`; the diff toolbar overrides it until the app closes.
    pub word_wrap: bool,
    /// The file tree beside a diff is open (the web keeps it in browser storage).
    pub diff_file_tree_open: bool,
    #[serde(default = "default_true")]
    pub proactive_panels_enabled: bool,
    #[serde(default = "default_true")]
    pub pull_request_links_open_in_app: bool,
    /// The web's `panelAnimationDurationMs`; `None` until set here, which takes the desktop
    /// app's value for this home, or 0.
    pub panel_animation_duration_ms: Option<u32>,
    /// Where [`LocalPrefs::save`] writes.
    #[serde(skip)]
    pub file: Option<PathBuf>,
}

impl Default for LocalPrefs {
    fn default() -> Self {
        Self {
            theme: ThemePreference::default(),
            themes: ThemeChoice::default(),
            applied_default_theme: None,
            applied_default_appearance: None,
            language: None,
            sidebar_hidden: false,
            usage_tab: Default::default(),
            usage_filter: Default::default(),
            usage_period: crate::usage::DEFAULT_PERIOD,
            details_card_hidden: false,
            settled_expanded: false,
            snoozed_expanded: false,
            hidden_expanded: false,
            working_expanded: false,
            sidebar_project_grouping_mode: default_grouping(),
            project_grouping_overrides: BTreeMap::new(),
            last_enabled_project_grouping_mode: default_grouping(),
            sidebar_project_sort_order: default_project_order(),
            sidebar_working_shelf_enabled: true,
            onboarding_completed_at: None,
            last_thread_id: None,
            last_model: None,
            notification_mode: default_off(),
            in_app_notifications_enabled: false,
            timestamp_format: default_locale(),
            usage_display_mode: default_left(),
            confirm_thread_unpin: false,
            confirm_thread_archive: false,
            confirm_thread_delete: true,
            confirm_terminal_close: true,
            send_shortcut: default_enter(),
            follow_up_behavior: default_steer(),
            tool_call_visibility: default_show_all(),
            show_skills_in_slash_menu: true,
            diff_layout: default_stacked(),
            diff_ignore_whitespace: true,
            diff_files_collapsed: true,
            diff_color_scheme: default_red_green(),
            word_wrap: true,
            diff_file_tree_open: false,
            proactive_panels_enabled: true,
            pull_request_links_open_in_app: true,
            panel_animation_duration_ms: None,
            file: None,
        }
    }
}

impl LocalPrefs {
    pub fn load(home: &Path) -> Self {
        // Where every home's preferences were kept before each home had its own.
        let shared = dirs::config_dir().map(|d| d.join("p0code").join(PREFS_FILE));
        Self::load_from(home.join(PREFS_FILE), shared)
    }

    fn load_from(file: PathBuf, shared: Option<PathBuf>) -> Self {
        let read = |path: &Path| {
            let raw = std::fs::read_to_string(path).ok()?;
            serde_json::from_str::<Self>(&raw).ok()
        };
        let mut prefs = if file.exists() {
            read(&file).unwrap_or_default()
        } else {
            shared
                .and_then(|path| read(&path))
                .map(Self::for_a_new_home)
                .unwrap_or_default()
        };
        if !crate::usage::PERIODS
            .iter()
            .any(|&(days, _)| days == prefs.usage_period)
        {
            prefs.usage_period = crate::usage::DEFAULT_PERIOD;
        }
        prefs.file = Some(file);
        prefs
    }

    /// Settings follow the user to a home that has none; what the window showed does not, so a
    /// new home starts with its sidebar showing.
    fn for_a_new_home(self) -> Self {
        let fresh = Self::default();
        Self {
            sidebar_hidden: fresh.sidebar_hidden,
            usage_tab: fresh.usage_tab,
            usage_filter: fresh.usage_filter,
            usage_period: fresh.usage_period,
            details_card_hidden: fresh.details_card_hidden,
            settled_expanded: fresh.settled_expanded,
            snoozed_expanded: fresh.snoozed_expanded,
            hidden_expanded: fresh.hidden_expanded,
            working_expanded: fresh.working_expanded,
            diff_file_tree_open: fresh.diff_file_tree_open,
            onboarding_completed_at: fresh.onboarding_completed_at,
            last_thread_id: fresh.last_thread_id,
            // These count what this home's server set.
            applied_default_theme: fresh.applied_default_theme,
            applied_default_appearance: fresh.applied_default_appearance,
            ..self
        }
    }

    /// The web's `useDefaultTheme`: the server's default theme and color scheme each apply once
    /// per time they are set, after which local choices win. Returns whether anything changed.
    /// A published theme the native client cannot paint is left for a later build.
    pub fn adopt_server_theme(&mut self, settings: &serde_json::Value) -> bool {
        let text = |key: &str| settings[key].as_str().unwrap_or_default();
        let generation = |value: &str, set_at: &str| match (value, set_at) {
            ("", "") => None,
            (value, "") => Some(value.to_owned()),
            (value, set_at) => Some(format!("{value}@{set_at}")),
        };
        let mut changed = false;
        let id = text("defaultTheme");
        if let Some(next) = generation(id, text("defaultThemeSetAt"))
            && self.applied_default_theme.as_ref() != Some(&next)
            && (id.is_empty() || p0_theme::THEMES.iter().any(|t| t.id == id))
        {
            // An empty default that was set puts the built-in default theme back.
            self.themes = if id.is_empty() {
                ThemeChoice::default()
            } else {
                ThemeChoice::of(id)
            };
            self.applied_default_theme = Some(next);
            changed = true;
        }
        let mode = text("defaultAppearance");
        let scheme = match mode {
            "light" => Some(ThemePreference::Light),
            "dark" => Some(ThemePreference::Dark),
            "system" => Some(ThemePreference::System),
            _ => None,
        };
        if let Some(scheme) = scheme
            && let Some(next) = generation(mode, text("defaultAppearanceSetAt"))
            && self.applied_default_appearance.as_ref() != Some(&next)
        {
            self.theme = scheme;
            self.applied_default_appearance = Some(next);
            changed = true;
        }
        changed
    }

    pub fn save(&self) {
        let Some(path) = &self.file else {
            return;
        };
        let result = serde_json::to_vec_pretty(self)
            .map_err(std::io::Error::from)
            .and_then(|raw| crate::home::replace_file(path, &raw));
        if let Err(error) = result {
            tracing::warn!(%error, "Cannot save preferences");
        }
    }
}

/// The server settings the composer needs (`server.getSettings`).
#[derive(Debug, Clone, PartialEq)]
pub struct GeneralServerSettings {
    pub default_runtime_mode: RuntimeMode,
}

impl GeneralServerSettings {
    pub fn from_json(settings: &serde_json::Value) -> Self {
        Self {
            default_runtime_mode: settings
                .get("defaultRuntimeMode")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or(RuntimeMode::FullAccess),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sections_match_the_web_settings_paths() {
        let web = include_str!("../../../../../apps/web/src/components/settings/settingsSearch.ts");
        let union = &web[web.find("export type SettingsPath =").unwrap()..];
        let union = &union[..union.find(';').unwrap()];
        let mut web_paths: Vec<&str> = union
            .split('"')
            .filter(|s| s.starts_with("/settings/"))
            .collect();
        let mut ours: Vec<&str> = SECTIONS.iter().map(|s| s.path).collect();
        web_paths.sort_unstable();
        ours.sort_unstable();
        assert_eq!(ours, web_paths);
        for s in &SECTIONS {
            assert!(
                web.contains(&format!("\"{}\": msg(\"{}\")", s.path, s.label)),
                "label of {} differs from the web app",
                s.path
            );
        }
    }

    #[test]
    fn reads_general_settings_with_web_defaults() {
        let parsed = GeneralServerSettings::from_json(&serde_json::json!({
            "defaultRuntimeMode": "approval-required"
        }));
        assert_eq!(parsed.default_runtime_mode, RuntimeMode::ApprovalRequired);
    }

    #[test]
    fn prefs_round_trip_and_tolerate_unknown_fields() {
        let prefs = LocalPrefs {
            theme: ThemePreference::Dark,
            language: Some("zh-TW".to_owned()),
            sidebar_hidden: true,
            notification_mode: "notifications-and-sound".to_owned(),
            in_app_notifications_enabled: true,
            ..LocalPrefs::default()
        };
        let raw = serde_json::to_string(&prefs).unwrap();
        assert_eq!(serde_json::from_str::<LocalPrefs>(&raw).unwrap(), prefs);
        let partial: LocalPrefs = serde_json::from_str(r#"{"theme":"light","future":1}"#).unwrap();
        assert_eq!(partial.theme, ThemePreference::Light);
        assert_eq!(partial.language, None);
        assert_eq!(partial.notification_mode, "off");
        assert!(partial.confirm_thread_delete);
    }

    #[test]
    fn a_new_home_starts_with_its_sidebar_showing() {
        let dir = std::env::temp_dir().join(format!("p0-prefs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let shared = dir.join("shared.json");
        let load = |home: &str| {
            LocalPrefs::load_from(dir.join(home).join(PREFS_FILE), Some(shared.clone()))
        };
        assert!(!load("first").sidebar_hidden);

        // An earlier session hid the sidebar, in the file every home used to share.
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            &shared,
            r#"{"theme":"dark","sidebarHidden":true,"lastThreadId":"t"}"#,
        )
        .unwrap();
        let mut fresh = load("fresh");
        assert!(!fresh.sidebar_hidden);
        assert_eq!(fresh.last_thread_id, None);
        assert_eq!(fresh.theme, ThemePreference::Dark);

        // Hiding it in one home keeps it hidden there, and only there.
        fresh.sidebar_hidden = true;
        fresh.save();
        assert!(load("fresh").sidebar_hidden);
        assert!(!load("other").sidebar_hidden);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preferences_are_replaced_whole_not_rewritten_in_place() {
        use std::io::Read as _;

        let dir = std::env::temp_dir().join(format!("p0-prefs-whole-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join(PREFS_FILE);
        let mut prefs = LocalPrefs::load_from(file.clone(), None);
        prefs.save();
        let before = std::fs::read_to_string(&file).unwrap();
        let mut old = std::fs::File::open(&file).unwrap();

        prefs.sidebar_hidden = true;
        prefs.save();
        let mut kept = String::new();
        old.read_to_string(&mut kept).unwrap();
        assert_eq!(kept, before);
        assert!(LocalPrefs::load_from(file, None).sidebar_hidden);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_server_theme_applies_once_per_set() {
        let set = |theme: &str, at: &str, mode: &str| {
            serde_json::json!({
                "defaultTheme": theme, "defaultThemeSetAt": at,
                "defaultAppearance": mode, "defaultAppearanceSetAt": at,
            })
        };
        let mut prefs = LocalPrefs::default();
        assert!(!prefs.adopt_server_theme(&set("", "", "")));

        assert!(prefs.adopt_server_theme(&set("ocean", "1", "dark")));
        assert_eq!(prefs.themes, ThemeChoice::of("ocean"));
        assert_eq!(prefs.theme, ThemePreference::Dark);

        // A local pick after it stays.
        prefs.themes = ThemeChoice::of("iris");
        prefs.theme = ThemePreference::Light;
        assert!(!prefs.adopt_server_theme(&set("ocean", "1", "dark")));
        assert_eq!(prefs.themes, ThemeChoice::of("iris"));

        // Setting it again applies again; a published theme this build cannot paint does not.
        assert!(prefs.adopt_server_theme(&set("ocean", "2", "")));
        assert_eq!(prefs.themes, ThemeChoice::of("ocean"));
        assert!(!prefs.adopt_server_theme(&set("published", "3", "")));
        assert!(prefs.adopt_server_theme(&set("", "4", "")));
        assert_eq!(prefs.themes, ThemeChoice::default());
        assert_eq!(prefs.theme, ThemePreference::Light);
    }

    #[test]
    fn web_url_joins_without_double_slash() {
        assert_eq!(
            web_url(&"http://127.0.0.1:3773/".into(), "/settings/labs").as_deref(),
            Some("http://127.0.0.1:3773/settings/labs")
        );
    }
}
