//! Threads settings (`/settings/threads`): new project defaults, usage limits auto-resume/snooze,
//! hidden auto-archive, auto-settle rules, response streaming mode, and thread title instructions
//! via `server.updateSettings`.

use gpui_kit::component::input::InputState;
use gpui_kit::{
    AnyElement, Context, Entity, IntoElement as _, ParentElement as _, SharedString, Window,
};
use p0_protocol::RuntimeMode;
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::{GeneralServerSettings, ui};
use crate::theme::AppPalette;

const DEFAULT_HIDDEN_AUTO_ARCHIVE_DAYS: u64 = 30;
const MAX_HIDDEN_AUTO_ARCHIVE_DAYS: u64 = 365;
const DEFAULT_AUTO_SETTLE_DAYS: u64 = 7;
const MAX_AUTO_SETTLE_DAYS: u64 = 90;

#[derive(Default)]
pub struct ThreadsUiState {
    base_dir_input: Option<Entity<InputState>>,
    hidden_archive_days_input: Option<Entity<InputState>>,
    auto_settle_days_input: Option<Entity<InputState>>,
    title_instructions_input: Option<Entity<InputState>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadsServerSettings {
    pub add_project_base_directory: String,
    pub ghq_clone_layout: bool,
    pub default_thread_env_mode: Option<String>,
    pub auto_resume_limited_threads: bool,
    pub snooze_limited_threads: bool,
    pub hidden_auto_archive_after_days: Option<u64>,
    pub sidebar_auto_settle_on_merge: bool,
    pub sidebar_auto_settle_after_days: Option<u64>,
    pub sidebar_auto_settle_keep_pull_requests: bool,
    pub response_streaming_mode: String,
    pub thread_title_instructions: String,
}

impl ThreadsServerSettings {
    pub fn from_json(settings: &Value) -> Self {
        let bool_or = |key: &str, default: bool| {
            settings
                .get(key)
                .and_then(Value::as_bool)
                .unwrap_or(default)
        };
        let str_or = |key: &str, default: &str| {
            settings
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or(default)
                .to_owned()
        };
        let opt_days = |key: &str, default: Option<u64>| match settings.get(key) {
            Some(Value::Null) => None,
            Some(v) => v.as_u64().or(default),
            None => default,
        };
        Self {
            add_project_base_directory: str_or("addProjectBaseDirectory", ""),
            ghq_clone_layout: bool_or("ghqCloneLayout", false),
            default_thread_env_mode: settings
                .get("defaultThreadEnvMode")
                .and_then(Value::as_str)
                .map(str::to_owned),
            auto_resume_limited_threads: bool_or("autoResumeLimitedThreads", false),
            snooze_limited_threads: bool_or("snoozeLimitedThreads", false),
            hidden_auto_archive_after_days: opt_days(
                "hiddenAutoArchiveAfterDays",
                Some(DEFAULT_HIDDEN_AUTO_ARCHIVE_DAYS),
            ),
            sidebar_auto_settle_on_merge: bool_or("sidebarAutoSettleOnMerge", true),
            sidebar_auto_settle_after_days: opt_days(
                "sidebarAutoSettleAfterDays",
                Some(DEFAULT_AUTO_SETTLE_DAYS),
            ),
            sidebar_auto_settle_keep_pull_requests: bool_or(
                "sidebarAutoSettleKeepPullRequests",
                false,
            ),
            response_streaming_mode: str_or("responseStreamingMode", "paragraph"),
            thread_title_instructions: str_or("threadTitleInstructions", ""),
        }
    }
}

pub fn parse_bounded_days(raw: &str, max: u64) -> Option<u64> {
    let val = raw.trim().parse::<u64>().ok()?;
    (1..=max).contains(&val).then_some(val)
}

impl P0App {
    pub(crate) fn render_threads_settings(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let th = ThreadsServerSettings::from_json(&settings);
        let state = &mut self.settings_ui.threads;
        let base_dir = ui::field(
            &mut state.base_dir_input,
            th.add_project_base_directory.clone(),
            "~/".into(),
            window,
            cx,
        );
        let archive_days = ui::field(
            &mut state.hidden_archive_days_input,
            th.hidden_auto_archive_after_days
                .unwrap_or(DEFAULT_HIDDEN_AUTO_ARCHIVE_DAYS)
                .to_string(),
            "30".into(),
            window,
            cx,
        );
        let settle_days = ui::field(
            &mut state.auto_settle_days_input,
            th.sidebar_auto_settle_after_days
                .unwrap_or(DEFAULT_AUTO_SETTLE_DAYS)
                .to_string(),
            "7".into(),
            window,
            cx,
        );
        let placeholder = self.text("Optional instructions for generated thread titles");
        let title_instructions = ui::field(
            &mut self.settings_ui.threads.title_instructions_input,
            th.thread_title_instructions.clone(),
            placeholder,
            window,
            cx,
        );

        let base_dir_control = self.saved_input(
            palette,
            "threads-basedir-save",
            &base_dir,
            224.0,
            |this, value, cx| this.patch_settings(json!({ "addProjectBaseDirectory": value }), cx),
            cx,
        );
        let ghq = self.server_switch_row(
            palette,
            "ghqCloneLayout",
            "Clone into host folders",
            "Clones go to github.com/owner/repo under the folder above, like ghq.",
            th.ghq_clone_layout,
            cx,
        );
        let new_projects = self
            .section(palette, "New projects")
            .row(
                self.row(
                    palette,
                    "Add project starts in",
                    "Leave empty to use \"~/\" when the Add Project browser opens.",
                )
                .control(base_dir_control),
            )
            .row(ghq);

        let permissions: Vec<_> = crate::composer::RUNTIME_MODES
            .into_iter()
            .map(|mode| {
                let label = crate::composer::runtime_mode_label(mode, &self.i18n);
                (mode, SharedString::from(label))
            })
            .collect();
        let permissions = ui::select(
            palette,
            "threads-permissions",
            176.0,
            permissions,
            &GeneralServerSettings::from_json(&settings).default_runtime_mode,
            cx.listener(|this, mode: &RuntimeMode, _, cx| {
                this.patch_settings(json!({ "defaultRuntimeMode": mode.as_wire_str() }), cx)
            }),
        );
        let workspace = self.select_of(
            palette,
            "threads-env",
            176.0,
            &[
                (None, "Automatic"),
                (Some("local"), "Local"),
                (Some("worktree"), "New worktree"),
            ],
            match th.default_thread_env_mode.as_deref() {
                Some("local") => Some("local"),
                Some("worktree") => Some("worktree"),
                _ => None,
            },
            |this, mode: Option<&str>, _, cx| {
                this.patch_settings(json!({ "defaultThreadEnvMode": mode }), cx)
            },
            cx,
        );
        let new_threads = self
            .section(palette, "New threads")
            .row(
                self.row(
                    palette,
                    "Permissions",
                    "Default permissions for new threads. Projects can override them.",
                )
                .control(permissions),
            )
            .row(
                self.row(
                    palette,
                    "Workspace",
                    "Where new threads start. Projects and their t3.json can override it.",
                )
                .control(workspace),
            );

        let resume = self.server_switch_row(
            palette,
            "autoResumeLimitedThreads",
            "Resume after usage limits",
            "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
            th.auto_resume_limited_threads,
            cx,
        );
        let snooze = self.server_switch_row(
            palette,
            "snoozeLimitedThreads",
            "Snooze until limits reset",
            "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
            th.snooze_limited_threads,
            cx,
        );
        let archive = self.days_control(
            palette,
            "hiddenAutoArchiveAfterDays",
            "Archive hidden threads",
            th.hidden_auto_archive_after_days,
            archive_days,
            DEFAULT_HIDDEN_AUTO_ARCHIVE_DAYS,
            |raw| parse_bounded_days(raw, MAX_HIDDEN_AUTO_ARCHIVE_DAYS),
            |days| json!({ "hiddenAutoArchiveAfterDays": days }),
            cx,
        );
        let usage_limits = self
            .section(palette, "Usage limits")
            .row(resume)
            .row(snooze)
            .row(
                self.row(
                    palette,
                    "Archive hidden threads",
                    "Move hidden threads to the archive after this many days, unless they have an open pull request.",
                )
                .control(archive),
            );

        let merged = self.server_switch_row(
            palette,
            "sidebarAutoSettleOnMerge",
            "Auto-settle merged threads",
            "Settle a thread when its pull request merges. Closed pull requests still settle automatically.",
            th.sidebar_auto_settle_on_merge,
            cx,
        );
        let inactive = self.days_control(
            palette,
            "sidebarAutoSettleAfterDays",
            "Auto-settle inactive threads",
            th.sidebar_auto_settle_after_days,
            settle_days,
            DEFAULT_AUTO_SETTLE_DAYS,
            |raw| parse_bounded_days(raw, MAX_AUTO_SETTLE_DAYS),
            |days| json!({ "sidebarAutoSettleAfterDays": days }),
            cx,
        );
        let mut auto_settle = self.section(palette, "Auto-settle").row(merged).row(
            self.row(
                palette,
                "Auto-settle inactive threads",
                "Sidebar threads with no activity for this long settle automatically.",
            )
            .control(inactive),
        );
        if th.sidebar_auto_settle_after_days.is_some() {
            auto_settle = auto_settle.row(self.server_switch_row(
                palette,
                "sidebarAutoSettleKeepPullRequests",
                "Keep threads with a PR",
                "Inactivity does not settle threads with a pull request. Merge and close still do.",
                th.sidebar_auto_settle_keep_pull_requests,
                cx,
            ));
        }

        let streaming = self.select_of(
            palette,
            "threads-stream",
            176.0,
            &[
                ("paragraph".to_owned(), "Paragraph"),
                ("turn".to_owned(), "Turn"),
            ],
            th.response_streaming_mode.clone(),
            |this, mode, _, cx| this.patch_settings(json!({ "responseStreamingMode": mode }), cx),
            cx,
        );
        let instructions = self.saved_input(
            palette,
            "threads-title-instr-save",
            &title_instructions,
            280.0,
            |this, value, cx| this.patch_settings(json!({ "threadTitleInstructions": value }), cx),
            cx,
        );
        let text_generation = self
            .section(palette, "Text generation")
            .row(
                self.row(palette, "Response streaming", "")
                    .control(streaming),
            )
            .row(
                self.row(palette, "Thread title instructions", "")
                    .control(instructions),
            );

        let team = self.render_team_section(palette, &settings, window, cx);
        let blocked = self.render_blocked_section(palette, &settings, cx);
        ui::page()
            .child(team)
            .child(blocked)
            .child(new_projects)
            .child(new_threads)
            .child(usage_limits)
            .child(auto_settle)
            .child(text_generation)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_threads_settings_and_day_bounds() {
        let defaults = ThreadsServerSettings::from_json(&json!({}));
        assert_eq!(defaults.default_thread_env_mode, None);
        assert_eq!(defaults.hidden_auto_archive_after_days, Some(30));
        assert!(defaults.sidebar_auto_settle_on_merge);
        assert_eq!(defaults.sidebar_auto_settle_after_days, Some(7));
        assert!(!defaults.auto_resume_limited_threads);

        let custom = ThreadsServerSettings::from_json(&json!({
            "addProjectBaseDirectory": "~/code",
            "ghqCloneLayout": true,
            "defaultThreadEnvMode": "worktree",
            "autoResumeLimitedThreads": true,
            "snoozeLimitedThreads": true,
            "hiddenAutoArchiveAfterDays": null,
            "sidebarAutoSettleAfterDays": 14,
            "sidebarAutoSettleKeepPullRequests": true,
            "responseStreamingMode": "turn",
            "threadTitleInstructions": "Keep titles under 6 words"
        }));
        assert_eq!(custom.add_project_base_directory, "~/code");
        assert!(custom.ghq_clone_layout);
        assert_eq!(custom.default_thread_env_mode.as_deref(), Some("worktree"));
        assert!(custom.auto_resume_limited_threads);
        assert!(custom.snooze_limited_threads);
        assert_eq!(custom.hidden_auto_archive_after_days, None);
        assert_eq!(custom.sidebar_auto_settle_after_days, Some(14));
        assert!(custom.sidebar_auto_settle_keep_pull_requests);
        assert_eq!(custom.response_streaming_mode, "turn");
        assert_eq!(
            custom.thread_title_instructions,
            "Keep titles under 6 words"
        );

        assert_eq!(parse_bounded_days("0", 90), None);
        assert_eq!(parse_bounded_days("1", 90), Some(1));
        assert_eq!(parse_bounded_days("90", 90), Some(90));
        assert_eq!(parse_bounded_days("91", 90), None);
    }
}
