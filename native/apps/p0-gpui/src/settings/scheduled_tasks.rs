//! Scheduled tasks settings (`/settings/scheduled-tasks`): streams tasks via
//! `scheduledTasks.subscribe` and toggles enablement (`scheduledTasks.setEnabled`), runs tasks
//! immediately (`scheduledTasks.runNow`), and deletes tasks (`scheduledTasks.delete`).

use std::collections::HashMap;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, div, px,
};
use serde_json::Value;

use crate::app::P0App;
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

#[derive(Default)]
pub struct ScheduledTasksUiState {
    confirm_delete_id: Option<String>,
}

pub fn describe_schedule(schedule: &Value) -> String {
    match schedule.get("type").and_then(Value::as_str) {
        Some("interval") => {
            let ms = schedule.get("everyMs").and_then(Value::as_u64).unwrap_or(0);
            if ms >= 3_600_000 && ms.is_multiple_of(3_600_000) {
                format!("Every {}h", ms / 3_600_000)
            } else if ms >= 60_000 {
                format!("Every {}m", ms / 60_000)
            } else {
                format!("Every {}s", ms / 1000)
            }
        }
        Some("fixed_time") => {
            let tod = schedule
                .get("timeOfDay")
                .and_then(Value::as_str)
                .unwrap_or("??:??");
            let weekdays = schedule
                .get("weekdays")
                .and_then(Value::as_array)
                .filter(|a| !a.is_empty());
            match weekdays {
                None => format!("Daily at {tod}"),
                Some(days) => {
                    let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
                    let list: Vec<&str> = days
                        .iter()
                        .filter_map(Value::as_u64)
                        .filter_map(|d| names.get(d as usize).copied())
                        .collect();
                    format!("{} at {tod}", list.join(", "))
                }
            }
        }
        Some("once") => {
            let at = schedule
                .get("runAt")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            format!("Once at {at}")
        }
        Some("webhook") => "Webhook".to_owned(),
        Some(other) => other.to_owned(),
        None => "Scheduled".to_owned(),
    }
}

impl P0App {
    pub(crate) fn render_scheduled_tasks(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.bridge.ensure_scheduled_tasks_subscribed();
        let web_tasks_url = web_url(self.bridge.server(), "/settings/scheduled-tasks");
        let Some(list) = self.bridge.scheduled_tasks() else {
            return self.loading_note(palette);
        };

        let shell = self.bridge.shell_state();
        let project_titles: HashMap<&str, &str> = shell
            .projects
            .iter()
            .map(|p| (p.id.as_str(), p.title.as_str()))
            .collect();

        let edit = web_control(web_tasks_url, |url| {
            ui::ghost_button(
                palette,
                "sched-open-web",
                "external-link",
                self.text("Create / edit in browser"),
            )
            .on_click(move |_, _, cx| crate::external::open(&url, cx))
        });
        let mut section = self.section(palette, "Scheduled tasks").action(edit);
        if list.tasks.is_empty() {
            section = section.row(self.row(
                palette,
                "No scheduled tasks",
                "No scheduled tasks configured on this environment.",
            ));
        }

        for task in &list.tasks {
            let toggled = task.id.clone();
            let run = task.id.clone();
            let ask = task.id.clone();
            let confirmed = task.id.clone();
            let confirming = self
                .settings_ui
                .scheduled_tasks
                .confirm_delete_id
                .as_deref()
                == Some(task.id.as_str());
            let project = project_titles
                .get(task.project_id.as_str())
                .copied()
                .unwrap_or(&task.project_id);
            let color = match task.last_run_status.as_str() {
                "succeeded" => palette.success,
                "running" => palette.warning,
                "failed" => palette.error,
                _ => palette.muted_foreground,
            };

            let mut meta = vec![
                describe_schedule(&task.schedule),
                project.to_owned(),
                format!("Runs: {} (last: {})", task.run_count, task.last_run_status),
            ];
            meta.extend(task.next_run_at.iter().map(|next| format!("Next: {next}")));
            meta.extend(task.last_run_at.iter().map(|last| format!("Last: {last}")));

            let id = |kind: &str| SharedString::from(format!("sched-{kind}-{}", task.id));
            let mut actions = div().flex().items_center().gap(px(8.0)).child(
                ui::button(palette, id("run"), self.text("Run now")).on_click(cx.listener(
                    move |this, _, _, _| this.bridge.run_scheduled_task_now(run.clone()),
                )),
            );
            if confirming {
                actions = actions
                    .child(
                        Button::new(id("del-yes"))
                            .label(self.text("Confirm delete"))
                            .h(px(28.0))
                            .danger()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.settings_ui.scheduled_tasks.confirm_delete_id = None;
                                this.bridge.delete_scheduled_task(confirmed.clone());
                                cx.notify();
                            })),
                    )
                    .child(
                        ui::button(palette, id("del-no"), self.text("Cancel")).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.settings_ui.scheduled_tasks.confirm_delete_id = None;
                                cx.notify();
                            }),
                        ),
                    );
            } else {
                actions = actions.child(
                    ui::button(palette, id("del"), self.text("Delete")).on_click(cx.listener(
                        move |this, _, _, cx| {
                            this.settings_ui.scheduled_tasks.confirm_delete_id = Some(ask.clone());
                            cx.notify();
                        },
                    )),
                );
            }
            actions = actions.child(ui::switch(
                palette,
                id("en"),
                task.enabled,
                SharedString::from(task.title.clone()),
                cx.listener(move |this, on: &bool, _, cx| {
                    this.bridge.set_scheduled_task_enabled(toggled.clone(), *on);
                    cx.notify();
                }),
            ));

            let mut row = ui::row(palette, task.title.clone())
                .title_extra(div().flex_none().size(px(8.0)).rounded_full().bg(color))
                .description(task.prompt.clone())
                .control(actions)
                .below(ui::note(palette, meta.join(" · ")));
            if let Some(error) = &task.last_run_error {
                row = row.below(
                    ui::note(palette, format!("Last error: {error}")).text_color(palette.error),
                );
            }
            if let Some(reason) = &task.blocked_by_policy {
                row = row.below(
                    ui::note(palette, format!("Blocked by policy: {reason}"))
                        .text_color(palette.warning),
                );
            }
            section = section.row(row);
        }

        let mut page = ui::page().child(section);
        if let Some(time_zone) = list.time_zone {
            page = page.child(ui::note(palette, time_zone).px(px(16.0)));
        }
        page.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn describes_scheduled_task_triggers() {
        assert_eq!(
            describe_schedule(&json!({"type": "interval", "everyMs": 900_000})),
            "Every 15m"
        );
        assert_eq!(
            describe_schedule(&json!({"type": "interval", "everyMs": 7_200_000})),
            "Every 2h"
        );
        assert_eq!(
            describe_schedule(&json!({"type": "fixed_time", "timeOfDay": "09:30"})),
            "Daily at 09:30"
        );
        assert_eq!(
            describe_schedule(
                &json!({"type": "fixed_time", "timeOfDay": "08:00", "weekdays": [1, 3, 5]})
            ),
            "Mon, Wed, Fri at 08:00"
        );
        assert_eq!(describe_schedule(&json!({"type": "webhook"})), "Webhook");
    }
}
