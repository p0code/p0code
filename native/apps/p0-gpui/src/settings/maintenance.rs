//! Maintenance settings (`/settings/maintenance`): updates, background activity profile,
//! storage retention rules, manual storage cleanup (`server.getStorageCleanupReport` /
//! `server.runStorageCleanup`), and database storage (`server.getDatabaseStorage` /
//! `server.reclaimDatabaseSpace`).

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::InputState;
use gpui_kit::{
    AnyElement, Context, Entity, IntoElement as _, ParentElement as _, Styled as _, Window, div, px,
};
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

const MAX_RETENTION_DAYS: u64 = 3650;
const DEFAULT_RETENTION_DAYS: u64 = 8;

#[derive(Default)]
pub struct MaintenanceUiState {
    storage_requested: bool,
    artifacts_days_input: Option<Entity<InputState>>,
    logs_days_input: Option<Entity<InputState>>,
    confirm_reclaim: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaintenanceServerSettings {
    pub enable_provider_update_checks: bool,
    pub continue_threads_after_server_update: bool,
    pub keep_awake_while_agents_work: bool,
    pub background_profile: String,
    pub has_background_overrides: bool,
    pub browser_artifacts_after_days: Option<u64>,
    pub logs_after_days: Option<u64>,
    pub has_any_cleanup_rule: bool,
}

impl MaintenanceServerSettings {
    pub fn from_json(settings: &Value) -> Self {
        let bool_or = |key: &str, default: bool| {
            settings
                .get(key)
                .and_then(Value::as_bool)
                .unwrap_or(default)
        };
        let bg = settings.get("backgroundActivity");
        let background_profile = bg
            .and_then(|v| v.get("profile"))
            .and_then(Value::as_str)
            .unwrap_or("balanced")
            .to_owned();
        let has_background_overrides = bg
            .and_then(|v| v.get("overrides"))
            .and_then(Value::as_object)
            .is_some_and(|m| !m.is_empty());

        let sc = settings.get("storageCleanup");
        let browser_artifacts_after_days = sc
            .and_then(|v| v.get("browserArtifactsAfterDays"))
            .and_then(Value::as_u64);
        let logs_after_days = sc
            .and_then(|v| v.get("logsAfterDays"))
            .and_then(Value::as_u64);
        let worktree_rules = sc.is_some_and(|v| {
            v.get("worktreeAfterDays").and_then(Value::as_u64).is_some()
                || v.get("worktreeSettledAfterDays")
                    .and_then(Value::as_u64)
                    .is_some()
                || v.get("worktreeOnMerge")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                || v.get("worktreeOnDelete")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                || v.get("worktreeUnchanged")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
        });
        let has_any_cleanup_rule =
            browser_artifacts_after_days.is_some() || logs_after_days.is_some() || worktree_rules;

        Self {
            enable_provider_update_checks: bool_or("enableProviderUpdateChecks", true),
            continue_threads_after_server_update: bool_or("continueThreadsAfterServerUpdate", true),
            keep_awake_while_agents_work: bool_or("keepAwakeWhileAgentsWork", true),
            background_profile,
            has_background_overrides,
            browser_artifacts_after_days,
            logs_after_days,
            has_any_cleanup_rule,
        }
    }
}

pub fn parse_retention_days(raw: &str) -> Option<u64> {
    let val = raw.trim().parse::<u64>().ok()?;
    (1..=MAX_RETENTION_DAYS).contains(&val).then_some(val)
}

pub fn format_bytes(bytes: f64) -> String {
    if bytes < 1024.0 {
        format!("{} B", bytes.max(0.0).round() as u64)
    } else if bytes < 1024.0 * 1024.0 {
        format!("{:.1} KiB", bytes / 1024.0)
    } else if bytes < 1024.0 * 1024.0 * 1024.0 {
        format!("{:.1} MiB", bytes / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GiB", bytes / (1024.0 * 1024.0 * 1024.0))
    }
}

impl P0App {
    pub(crate) fn render_maintenance(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.settings_ui.maintenance.storage_requested {
            self.settings_ui.maintenance.storage_requested = true;
            self.bridge.ensure_storage_subscribed();
        }
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let maint = MaintenanceServerSettings::from_json(&settings);

        let checks = self.server_switch_row(
            palette,
            "enableProviderUpdateChecks",
            "Provider update checks",
            "Check installed provider CLIs for newer available versions and fetch model catalog updates. When off, new models may not appear.",
            maint.enable_provider_update_checks,
            cx,
        );
        let resume = self.server_switch_row(
            palette,
            "continueThreadsAfterServerUpdate",
            "Continue threads after restarts",
            "Automatically resume interrupted threads after an update, crash, or machine restart on the selected environments.",
            maint.continue_threads_after_server_update,
            cx,
        );
        let updates = self.section(palette, "Updates").row(checks).row(resume);

        // Custom interval overrides match no profile; picking one resets them.
        let profile = if maint.has_background_overrides {
            String::new()
        } else {
            maint.background_profile.clone()
        };
        let profile = self.select_of(
            palette,
            "maint-bg",
            176.0,
            &[
                ("balanced".to_owned(), "Balanced"),
                ("performance".to_owned(), "Performance"),
                ("battery-saver".to_owned(), "Battery saver"),
            ],
            profile,
            |this, profile, _, cx| {
                this.patch_settings(
                    json!({ "backgroundActivity": {
                        "schemaVersion": 1, "profile": profile, "overrides": {}
                    }}),
                    cx,
                )
            },
            cx,
        );
        let mut profile_row = self
            .row(palette, "Background activity", "")
            .control(profile);
        if maint.has_background_overrides {
            profile_row = profile_row.description(format!(
                "Custom interval overrides active (base: {}). Selecting a profile resets overrides.",
                maint.background_profile
            ));
        }
        let keep_awake = self.server_switch_row(
            palette,
            "keepAwakeWhileAgentsWork",
            "Keep awake while agents work",
            "Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep.",
            maint.keep_awake_while_agents_work,
            cx,
        );
        let background = self
            .section(palette, "Background activity")
            .row(profile_row)
            .row(keep_awake);

        let artifacts_input = ui::field(
            &mut self.settings_ui.maintenance.artifacts_days_input,
            maint
                .browser_artifacts_after_days
                .unwrap_or(DEFAULT_RETENTION_DAYS)
                .to_string(),
            "8".into(),
            window,
            cx,
        );
        let logs_input = ui::field(
            &mut self.settings_ui.maintenance.logs_days_input,
            maint
                .logs_after_days
                .unwrap_or(DEFAULT_RETENTION_DAYS)
                .to_string(),
            "8".into(),
            window,
            cx,
        );
        let artifacts = self.days_control(
            palette,
            "browserArtifactsAfterDays",
            "Delete old browser artifacts",
            maint.browser_artifacts_after_days,
            artifacts_input,
            DEFAULT_RETENTION_DAYS,
            parse_retention_days,
            |days| json!({ "storageCleanup": { "browserArtifactsAfterDays": days } }),
            cx,
        );
        let logs = self.days_control(
            palette,
            "logsAfterDays",
            "Delete old rotated logs",
            maint.logs_after_days,
            logs_input,
            DEFAULT_RETENTION_DAYS,
            parse_retention_days,
            |days| json!({ "storageCleanup": { "logsAfterDays": days } }),
            cx,
        );
        let files = self
            .section(palette, "Artifacts and logs")
            .row(
                self.row(
                    palette,
                    "Delete old browser artifacts",
                    "Delete saved browser captures after this many days. Older capture links will no longer open.",
                )
                .control(artifacts),
            )
            .row(
                self.row(
                    palette,
                    "Delete old rotated logs",
                    "Delete inactive rotated log files after this many days. Current logs are kept.",
                )
                .control(logs),
            );

        let report = self.bridge.storage_cleanup_report();
        let summary = match &report {
            None => self.i18n.tr("Loading last run…").to_owned(),
            Some(None) if maint.has_any_cleanup_rule => {
                self.i18n.tr("Cleanup hasn't run yet.").to_owned()
            }
            Some(None) => self
                .i18n
                .tr("Turn on a cleanup rule to use this.")
                .to_owned(),
            Some(Some(r)) => format!(
                "Last {} run finished {}: {} recovered ({} removed, {} kept, {} failed).",
                r.trigger,
                r.finished_at,
                format_bytes(r.bytes_freed),
                r.counts.removed,
                r.counts.kept,
                r.counts.failed
            ),
        };
        let run = ui::button(palette, "maint-cleanup-run", self.text("Delete now"))
            .disabled(!maint.has_any_cleanup_rule)
            .on_click(cx.listener(|this, _, _, _| this.bridge.run_storage_cleanup()));
        let mut run_row = ui::row(palette, self.text("Delete now"))
            .description(summary)
            .control(run);
        if let Some(Some(report)) = &report {
            for entry in report.entries.iter().take(10) {
                let bytes = entry
                    .bytes
                    .map(|b| format!(" · {}", format_bytes(b)))
                    .unwrap_or_default();
                let line = ui::note(
                    palette,
                    format!(
                        "[{} / {}] {}{bytes}",
                        entry.kind, entry.outcome, entry.reason
                    ),
                );
                run_row = run_row.below(if entry.outcome == "failed" {
                    line.text_color(palette.error)
                } else {
                    line
                });
            }
            let extra = report.entries.len().saturating_sub(10) as u64 + report.omitted_count;
            if extra > 0 {
                run_row = run_row.below(ui::note(palette, format!("+{extra} more results")));
            }
        }
        let cleanup = self.section(palette, "Cleanup").row(run_row);

        let database = self.database_section(palette, cx);

        let open = ui::button(
            palette,
            "maint-open-diagnostics",
            self.text("View diagnostics"),
        )
        .on_click(cx.listener(|this, _, _, cx| {
            this.open_settings("/settings/diagnostics", cx);
        }));
        let diagnostics = self.section(palette, "Diagnostics").row(
            self.row(
                palette,
                "Diagnostics",
                "Inspect processes, resource use, and logs on this environment.",
            )
            .control(open),
        );

        ui::page()
            .child(updates)
            .child(background)
            .child(files)
            .child(cleanup)
            .child(database)
            .child(diagnostics)
            .into_any_element()
    }

    fn database_section(&mut self, palette: &AppPalette, cx: &mut Context<Self>) -> ui::Section {
        let section = self.section(palette, "Database");
        let db = match self.bridge.database_storage() {
            None => {
                return section.row(ui::muted_row(
                    palette,
                    self.i18n.get(p0_i18n::Key::Loading).to_owned(),
                ));
            }
            Some(None) => {
                return section.row(ui::muted_row(
                    palette,
                    self.text("Database storage metrics are unavailable on this server."),
                ));
            }
            Some(Some(db)) => db,
        };
        let vacuum = self.i18n.tr(if db.incremental_vacuum_enabled {
            "Incremental vacuum: on"
        } else {
            "Incremental vacuum: off"
        });
        let mut row = ui::row(
            palette,
            format!(
                "Size: {} · Reclaimable: {}",
                format_bytes(db.database_bytes),
                format_bytes(db.reclaimable_bytes)
            ),
        )
        .description(vacuum.to_owned())
        .below(ui::note(
            palette,
            format!("Offline compact: {}", db.compact_command),
        ));
        if let Some(failure) = &db.reclaim_failure {
            row = row.below(
                ui::note(palette, format!("Last reclaim failed: {failure}"))
                    .text_color(palette.error),
            );
        }
        if db.can_reclaim == Some(true) && db.reclaimable_bytes > 0.0 {
            if self.settings_ui.maintenance.confirm_reclaim {
                row = row
                    .below(
                        ui::note(
                            palette,
                            self.text("This restarts the server to reclaim free pages."),
                        )
                        .text_color(palette.warning),
                    )
                    .control(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(palette, "maint-reclaim-cancel", self.text("Cancel"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.settings_ui.maintenance.confirm_reclaim = false;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("maint-reclaim-confirm")
                                    .label(self.text("Restart and reclaim"))
                                    .h(px(28.0))
                                    .danger()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.settings_ui.maintenance.confirm_reclaim = false;
                                        this.bridge.reclaim_database_space();
                                        cx.notify();
                                    })),
                            ),
                    );
            } else {
                row = row.control(
                    ui::button(
                        palette,
                        "maint-reclaim-start",
                        self.text("Reclaim freed database space"),
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.settings_ui.maintenance.confirm_reclaim = true;
                        cx.notify();
                    })),
                );
            }
        }
        section.row(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_maintenance_settings_and_retention_days() {
        let defaults = MaintenanceServerSettings::from_json(&json!({}));
        assert!(defaults.enable_provider_update_checks);
        assert!(defaults.continue_threads_after_server_update);
        assert!(defaults.keep_awake_while_agents_work);
        assert_eq!(defaults.background_profile, "balanced");
        assert!(!defaults.has_background_overrides);
        assert_eq!(defaults.browser_artifacts_after_days, None);
        assert_eq!(defaults.logs_after_days, None);
        assert!(!defaults.has_any_cleanup_rule);

        let custom = MaintenanceServerSettings::from_json(&json!({
            "enableProviderUpdateChecks": false,
            "backgroundActivity": {
                "schemaVersion": 1,
                "profile": "battery-saver",
                "overrides": { "pauseWhenOnBattery": true }
            },
            "storageCleanup": {
                "logsAfterDays": 14,
                "browserArtifactsAfterDays": null
            }
        }));
        assert!(!custom.enable_provider_update_checks);
        assert_eq!(custom.background_profile, "battery-saver");
        assert!(custom.has_background_overrides);
        assert_eq!(custom.logs_after_days, Some(14));
        assert!(custom.has_any_cleanup_rule);

        assert_eq!(parse_retention_days("0"), None);
        assert_eq!(parse_retention_days("1"), Some(1));
        assert_eq!(parse_retention_days("3650"), Some(3650));
        assert_eq!(parse_retention_days("3651"), None);
        assert_eq!(format_bytes(512.0), "512 B");
        assert_eq!(format_bytes(2048.0), "2.0 KiB");
        assert_eq!(format_bytes(5.0 * 1024.0 * 1024.0), "5.0 MiB");
    }
}
