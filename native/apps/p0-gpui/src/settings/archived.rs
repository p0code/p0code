//! Archived threads settings (`/settings/archived`): fetches archived threads via
//! `orchestration.getArchivedShellSnapshot` and dispatches `thread.unarchive` / `thread.delete`.

use std::collections::BTreeMap;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, div, px,
};
use p0_protocol::{ProjectShell, ThreadShell};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

#[derive(Default)]
pub struct ArchivedUiState {
    requested: bool,
    /// How many live threads there were when the list was last fetched: one more or fewer means a
    /// thread was archived, restored or deleted, and the list is out of date.
    live_threads: usize,
    confirm_delete_id: Option<String>,
}

impl ArchivedUiState {
    /// The list is fetched again the next time the page draws.
    pub fn mark_stale(&mut self) {
        self.requested = false;
    }
}

pub fn group_archived_threads<'a>(
    projects: &'a [ProjectShell],
    threads: &'a [ThreadShell],
) -> Vec<(String, Vec<&'a ThreadShell>)> {
    let project_titles: BTreeMap<&str, &str> = projects
        .iter()
        .map(|p| (p.id.as_str(), p.title.as_str()))
        .collect();
    let mut grouped: BTreeMap<String, Vec<&'a ThreadShell>> = BTreeMap::new();
    for thread in threads.iter().filter(|t| t.deleted_at.is_none()) {
        let title = project_titles
            .get(thread.project_id.as_str())
            .copied()
            .filter(|s| !s.is_empty())
            .unwrap_or("No project")
            .to_owned();
        grouped.entry(title).or_default().push(thread);
    }
    for list in grouped.values_mut() {
        list.sort_by(|a, b| {
            let a_key = a.archived_at.as_deref().unwrap_or(&a.created_at);
            let b_key = b.archived_at.as_deref().unwrap_or(&b.created_at);
            b_key.cmp(a_key).then_with(|| b.id.cmp(&a.id))
        });
    }
    grouped.into_iter().collect()
}

fn short_iso_date(ts: &str) -> &str {
    ts.get(..10).unwrap_or(ts)
}

impl P0App {
    pub(crate) fn render_archived(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let live = self
            .shell
            .threads
            .iter()
            .filter(|t| t.archived_at.is_none() && t.deleted_at.is_none())
            .count();
        let state = &mut self.settings_ui.archived;
        if !state.requested || state.live_threads != live {
            state.requested = true;
            state.live_threads = live;
            self.bridge.refresh_archived_threads();
        }

        let refresh = ui::ghost_button(
            palette,
            "archived-refresh",
            "refresh-cw",
            self.text("Refresh"),
        )
        .on_click(cx.listener(|this, _, _, cx| {
            this.bridge.refresh_archived_threads();
            cx.notify();
        }));

        let snap = self.bridge.archived_snapshot();
        let (projects, threads) = match snap.as_ref() {
            Some(s) => (s.projects.as_slice(), s.threads.as_slice()),
            None => (
                self.shell.projects.as_slice(),
                self.shell.archived_threads.as_slice(),
            ),
        };
        let groups = group_archived_threads(projects, threads);
        if groups.is_empty() {
            let empty = if snap.is_none() {
                ui::muted_row(palette, self.text("Loading archived threads"))
            } else {
                self.row(
                    palette,
                    "No archived threads",
                    "Archived threads will appear here.",
                )
                .into_any_element()
            };
            return ui::page()
                .child(
                    self.section(palette, "Archived threads")
                        .action(refresh)
                        .row(empty),
                )
                .into_any_element();
        }

        let confirm_delete_id = self.settings_ui.archived.confirm_delete_id.clone();
        let require_confirm = self.prefs.confirm_thread_delete;
        let mut refresh = Some(refresh);
        let mut page = ui::page();

        for (project_title, project_threads) in groups {
            let heading = if project_title == "No project" {
                self.i18n.tr("No project").to_owned()
            } else {
                project_title
            };
            let mut section = ui::section(palette, heading);
            if let Some(refresh) = refresh.take() {
                section = section.action(refresh);
            }
            for thread in project_threads {
                let tid = thread.id.clone();
                let unarchive_id = tid.clone();
                let delete_id = tid.clone();
                let confirm_id = tid.clone();
                let title = if thread.title.trim().is_empty() {
                    self.i18n.get(p0_i18n::Key::UntitledThread).to_owned()
                } else {
                    thread.title.clone()
                };
                let archived_date =
                    short_iso_date(thread.archived_at.as_deref().unwrap_or(&thread.created_at));
                let created_date = short_iso_date(&thread.created_at);
                let confirming = confirm_delete_id.as_deref() == Some(tid.as_str());
                let id = |kind: &str| SharedString::from(format!("arch-{kind}-{tid}"));

                let mut controls = div().flex().items_center().gap(px(8.0)).flex_none();
                if confirming {
                    controls = controls
                        .child(
                            ui::button(palette, id("del-cancel"), self.text("Cancel")).on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.settings_ui.archived.confirm_delete_id = None;
                                    cx.notify();
                                }),
                            ),
                        )
                        .child(
                            Button::new(id("del-ok"))
                                .label(self.text("Delete"))
                                .h(px(28.0))
                                .danger()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.settings_ui.archived.confirm_delete_id = None;
                                    this.bridge.delete_thread(delete_id.clone());
                                    cx.notify();
                                })),
                        );
                } else {
                    controls = controls
                        .child(
                            ui::button(palette, id("restore"), self.text("Unarchive")).on_click(
                                cx.listener(move |this, _, _, cx| {
                                    this.bridge.unarchive_thread(unarchive_id.clone());
                                    cx.notify();
                                }),
                            ),
                        )
                        .child(
                            ui::icon_button(palette, id("del"), "trash-2", self.text("Delete"))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if require_confirm {
                                        this.settings_ui.archived.confirm_delete_id =
                                            Some(confirm_id.clone());
                                    } else {
                                        this.bridge.delete_thread(confirm_id.clone());
                                    }
                                    cx.notify();
                                })),
                        );
                }
                section = section.row(
                    ui::row(palette, title)
                        .description(format!("Archived {archived_date} · Created {created_date}"))
                        .control(controls),
                );
            }
            page = page.child(section);
        }
        page.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_project(id: &str, title: &str) -> ProjectShell {
        serde_json::from_value(json!({
            "id": id,
            "title": title,
            "workspaceRoot": "/tmp/p",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }))
        .unwrap()
    }

    fn sample_thread(id: &str, project_id: &str, archived_at: &str) -> ThreadShell {
        serde_json::from_value(json!({
            "id": id,
            "projectId": project_id,
            "title": id,
            "providerInstanceId": "replay",
            "modelSelection": {"instanceId": "replay", "model": "m"},
            "runtimeMode": "full-access",
            "interactionMode": "default",
            "status": "idle",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z",
            "archivedAt": archived_at
        }))
        .unwrap()
    }

    #[test]
    fn groups_by_project_and_sorts_newest_archived_first() {
        let projects = vec![sample_project("p1", "Alpha")];
        let threads = vec![
            sample_thread("t-old", "p1", "2026-01-02T00:00:00.000Z"),
            sample_thread("t-new", "p1", "2026-01-05T00:00:00.000Z"),
            sample_thread("t-orphan", "missing", "2026-01-03T00:00:00.000Z"),
        ];
        let grouped = group_archived_threads(&projects, &threads);
        assert_eq!(grouped.len(), 2);
        assert_eq!(grouped[0].0, "Alpha");
        assert_eq!(grouped[0].1[0].id, "t-new");
        assert_eq!(grouped[0].1[1].id, "t-old");
        assert_eq!(grouped[1].0, "No project");
    }
}
