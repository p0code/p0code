//! Worktrees settings (`/settings/worktrees`): worktree directory, start-from-remote, submodules,
//! branch naming (mode/prefix/instructions), and automatic worktree cleanup rules via
//! `server.updateSettings`.

use gpui_kit::component::input::InputState;
use gpui_kit::{AnyElement, Context, Entity, IntoElement as _, ParentElement as _, Window};
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

const MAX_RETENTION_DAYS: u64 = 3650;
const DEFAULT_RETENTION_DAYS: u64 = 8;

#[derive(Default)]
pub struct WorktreesUiState {
    dir_input: Option<Entity<InputState>>,
    branch_prefix_input: Option<Entity<InputState>>,
    branch_instructions_input: Option<Entity<InputState>>,
    inactive_days_input: Option<Entity<InputState>>,
    settled_days_input: Option<Entity<InputState>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreesServerSettings {
    pub worktrees_directory: String,
    pub new_worktrees_start_from_origin: bool,
    pub worktree_submodules: Option<String>,
    pub branch_naming_mode: String,
    pub branch_name_prefix: String,
    pub branch_name_instructions: String,
    pub worktree_on_delete: bool,
    pub worktree_on_merge: bool,
    pub worktree_after_days: Option<u64>,
    pub worktree_settled_after_days: Option<u64>,
    pub worktree_unchanged: bool,
    pub worktree_keep_when: String,
}

impl WorktreesServerSettings {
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
        let sc = settings.get("storageCleanup");
        let sc_bool = |key: &str| {
            sc.and_then(|v| v.get(key))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        };
        Self {
            worktrees_directory: str_or("worktreesDirectory", ""),
            new_worktrees_start_from_origin: bool_or("newWorktreesStartFromOrigin", true),
            worktree_submodules: settings
                .get("worktreeSubmodules")
                .and_then(Value::as_str)
                .map(str::to_owned),
            branch_naming_mode: str_or("branchNamingMode", "static"),
            branch_name_prefix: str_or("branchNamePrefix", "t3"),
            branch_name_instructions: str_or("branchNameInstructions", ""),
            worktree_on_delete: sc_bool("worktreeOnDelete"),
            worktree_on_merge: sc_bool("worktreeOnMerge"),
            worktree_after_days: sc
                .and_then(|v| v.get("worktreeAfterDays"))
                .and_then(Value::as_u64),
            worktree_settled_after_days: sc
                .and_then(|v| v.get("worktreeSettledAfterDays"))
                .and_then(Value::as_u64),
            worktree_unchanged: sc_bool("worktreeUnchanged"),
            worktree_keep_when: sc
                .and_then(|v| v.get("worktreeKeepWhen"))
                .and_then(Value::as_str)
                .unwrap_or("uncommitted-changes")
                .to_owned(),
        }
    }
}

pub fn parse_worktree_days(raw: &str, min: u64) -> Option<u64> {
    let val = raw.trim().parse::<u64>().ok()?;
    (min..=MAX_RETENTION_DAYS).contains(&val).then_some(val)
}

impl P0App {
    #[allow(clippy::too_many_arguments)]
    fn cleanup_switch_row(
        &self,
        palette: &AppPalette,
        key: &'static str,
        title: &str,
        description: &str,
        checked: bool,
        cx: &mut Context<Self>,
    ) -> ui::Row {
        let control = self.switch_of(
            palette,
            key,
            title,
            checked,
            move |this, on, _, cx| {
                this.patch_settings(json!({ "storageCleanup": { key: on } }), cx)
            },
            cx,
        );
        self.row(palette, title, description).control(control)
    }

    pub(crate) fn render_worktrees_settings(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let wt = WorktreesServerSettings::from_json(&settings);

        let placeholder = self.text("Default (T3 home)");
        let location = ui::field(
            &mut self.settings_ui.worktrees.dir_input,
            wt.worktrees_directory.clone(),
            placeholder,
            window,
            cx,
        );
        let location = self.saved_input(
            palette,
            "wt-dir-save",
            &location,
            224.0,
            |this, value, cx| this.patch_settings(json!({ "worktreesDirectory": value }), cx),
            cx,
        );
        let from_remote = self.server_switch_row(
            palette,
            "newWorktreesStartFromOrigin",
            "Start from remote",
            "Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.",
            wt.new_worktrees_start_from_origin,
            cx,
        );
        let submodules = self.select_of(
            palette,
            "wt-sub",
            176.0,
            &[
                (None, "Default"),
                (Some("recursive"), "Recursive"),
                (Some("top-level"), "Top-level"),
                (Some("none"), "None"),
            ],
            ["recursive", "top-level", "none"]
                .into_iter()
                .find(|m| wt.worktree_submodules.as_deref() == Some(*m)),
            |this, mode: Option<&str>, _, cx| {
                this.patch_settings(json!({ "worktreeSubmodules": mode }), cx)
            },
            cx,
        );
        let creation = self
            .section(palette, "Creation")
            .row(
                self.row(
                    palette,
                    "Worktree location",
                    "Folder where new worktrees are created, on any drive, such as D:\\worktrees or ~/worktrees. Existing worktrees stay where they are. Leave empty to use the T3 home folder.",
                )
                .control(location),
            )
            .row(from_remote)
            .row(
                self.row(palette, "Worktree submodules", "")
                    .control(submodules),
            );

        let naming = self.select_of(
            palette,
            "wt-branch-mode",
            192.0,
            &[
                ("static".to_owned(), "Static prefix"),
                ("semantic".to_owned(), "Semantic prefix"),
                ("custom".to_owned(), "Custom instructions"),
            ],
            wt.branch_naming_mode.clone(),
            |this, mode, _, cx| this.patch_settings(json!({ "branchNamingMode": mode }), cx),
            cx,
        );
        let mut branches = self.section(palette, "Branches").row(
            self.row(
                palette,
                "Worktree branch naming",
                "Choose how new worktree branches are named from your first message.",
            )
            .control(naming),
        );
        if wt.branch_naming_mode == "static" {
            let placeholder = self.text("No prefix");
            let input = ui::field(
                &mut self.settings_ui.worktrees.branch_prefix_input,
                wt.branch_name_prefix.clone(),
                placeholder,
                window,
                cx,
            );
            let control = self.saved_input(
                palette,
                "wt-prefix-save",
                &input,
                176.0,
                |this, value, cx| this.patch_settings(json!({ "branchNamePrefix": value }), cx),
                cx,
            );
            branches = branches.row(
                self.row(
                    palette,
                    "Branch prefix",
                    "For example, t3 or t3/ produces t3/add-search. Leave empty for no prefix.",
                )
                .control(control),
            );
        } else if wt.branch_naming_mode == "custom" {
            let placeholder = self.text("Instructions for branch naming");
            let input = ui::field(
                &mut self.settings_ui.worktrees.branch_instructions_input,
                wt.branch_name_instructions.clone(),
                placeholder,
                window,
                cx,
            );
            let control = self.saved_input(
                palette,
                "wt-instr-save",
                &input,
                280.0,
                |this, value, cx| {
                    this.patch_settings(json!({ "branchNameInstructions": value }), cx)
                },
                cx,
            );
            branches = branches.row(
                self.row(palette, "Branch naming instructions", "")
                    .control(control),
            );
        }

        let inactive = ui::field(
            &mut self.settings_ui.worktrees.inactive_days_input,
            wt.worktree_after_days
                .unwrap_or(DEFAULT_RETENTION_DAYS)
                .to_string(),
            "8".into(),
            window,
            cx,
        );
        let settled = ui::field(
            &mut self.settings_ui.worktrees.settled_days_input,
            wt.worktree_settled_after_days
                .unwrap_or(DEFAULT_RETENTION_DAYS)
                .to_string(),
            "8".into(),
            window,
            cx,
        );
        let inactive = self.days_control(
            palette,
            "worktreeAfterDays",
            "Delete inactive worktrees",
            wt.worktree_after_days,
            inactive,
            DEFAULT_RETENTION_DAYS,
            |raw| parse_worktree_days(raw, 1),
            |days| json!({ "storageCleanup": { "worktreeAfterDays": days } }),
            cx,
        );
        let settled = self.days_control(
            palette,
            "worktreeSettledAfterDays",
            "Delete settled worktrees",
            wt.worktree_settled_after_days,
            settled,
            DEFAULT_RETENTION_DAYS,
            |raw| parse_worktree_days(raw, 0),
            |days| json!({ "storageCleanup": { "worktreeSettledAfterDays": days } }),
            cx,
        );
        let keep = self.select_of(
            palette,
            "wt-keep",
            192.0,
            &[
                ("any-local-files".to_owned(), "Any local files"),
                ("uncommitted-changes".to_owned(), "Uncommitted changes"),
                ("tracked-changes".to_owned(), "Edited tracked files"),
            ],
            wt.worktree_keep_when.clone(),
            |this, value, _, cx| {
                this.patch_settings(
                    json!({ "storageCleanup": { "worktreeKeepWhen": value } }),
                    cx,
                )
            },
            cx,
        );
        let on_delete = self.cleanup_switch_row(
            palette,
            "worktreeOnDelete",
            "Delete worktrees with deleted threads",
            "Remove unused worktrees when active or archived threads are deleted. Worktrees with local changes are kept.",
            wt.worktree_on_delete,
            cx,
        );
        let on_merge = self.cleanup_switch_row(
            palette,
            "worktreeOnMerge",
            "Delete merged worktrees",
            "Remove worktrees whose pull request is merged and whose commits are included in the default branch.",
            wt.worktree_on_merge,
            cx,
        );
        let unchanged = self.cleanup_switch_row(
            palette,
            "worktreeUnchanged",
            "Delete unchanged worktrees",
            "",
            wt.worktree_unchanged,
            cx,
        );
        let cleanup = self
            .section(palette, "Cleanup")
            .row(on_delete)
            .row(on_merge)
            .row(unchanged)
            .row(
                self.row(
                    palette,
                    "Delete inactive worktrees",
                    "Remove worktrees after their threads have been inactive for this many days. Branches and thread history are kept.",
                )
                .control(inactive),
            )
            .row(
                self.row(palette, "Delete settled worktrees", "")
                    .control(settled),
            )
            .row(
                self.row(palette, "Keep worktrees with local changes", "")
                    .control(keep),
            );

        ui::page()
            .child(creation)
            .child(branches)
            .child(cleanup)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_worktree_settings_and_cleanup_days() {
        let defaults = WorktreesServerSettings::from_json(&json!({}));
        assert!(defaults.new_worktrees_start_from_origin);
        assert_eq!(defaults.branch_naming_mode, "static");
        assert_eq!(defaults.branch_name_prefix, "t3");
        assert_eq!(defaults.worktree_keep_when, "uncommitted-changes");

        let custom = WorktreesServerSettings::from_json(&json!({
            "worktreesDirectory": "/tmp/wt",
            "newWorktreesStartFromOrigin": false,
            "worktreeSubmodules": "recursive",
            "branchNamingMode": "semantic",
            "storageCleanup": {
                "worktreeOnDelete": true,
                "worktreeOnMerge": true,
                "worktreeAfterDays": 14,
                "worktreeSettledAfterDays": 0,
                "worktreeUnchanged": true,
                "worktreeKeepWhen": "tracked-changes"
            }
        }));
        assert_eq!(custom.worktrees_directory, "/tmp/wt");
        assert!(!custom.new_worktrees_start_from_origin);
        assert_eq!(custom.worktree_submodules.as_deref(), Some("recursive"));
        assert_eq!(custom.branch_naming_mode, "semantic");
        assert!(custom.worktree_on_delete);
        assert!(custom.worktree_on_merge);
        assert_eq!(custom.worktree_after_days, Some(14));
        assert_eq!(custom.worktree_settled_after_days, Some(0));
        assert!(custom.worktree_unchanged);
        assert_eq!(custom.worktree_keep_when, "tracked-changes");

        assert_eq!(parse_worktree_days("0", 1), None);
        assert_eq!(parse_worktree_days("0", 0), Some(0));
        assert_eq!(parse_worktree_days("3650", 1), Some(3650));
        assert_eq!(parse_worktree_days("3651", 1), None);
    }
}
