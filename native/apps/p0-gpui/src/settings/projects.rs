//! Projects settings (`/settings/projects`): lists registered projects from the shell snapshot,
//! toggles global `defaultAutoPull` and per-project `projectAutoPullOverrides` via
//! `server.updateSettings`, and links to the web app for scripts, icons, and checkouts.

use std::collections::HashMap;

use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _, SharedString};
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectsServerSettings {
    pub default_auto_pull: bool,
    pub auto_pull_overrides: HashMap<String, bool>,
}

impl ProjectsServerSettings {
    pub fn from_json(settings: &Value) -> Self {
        let default_auto_pull = settings
            .get("defaultAutoPull")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut auto_pull_overrides = HashMap::new();
        if let Some(obj) = settings
            .get("projectAutoPullOverrides")
            .and_then(Value::as_object)
        {
            for (k, v) in obj {
                if let Some(b) = v.as_bool() {
                    auto_pull_overrides.insert(k.clone(), b);
                }
            }
        }
        Self {
            default_auto_pull,
            auto_pull_overrides,
        }
    }
}

impl P0App {
    pub(crate) fn render_projects_settings(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let ps = ProjectsServerSettings::from_json(&settings);
        let shell = self.bridge.shell_state();
        let web_projects_url = web_url(self.bridge.server(), "/settings/projects");

        let mut thread_counts: HashMap<&str, usize> = HashMap::new();
        for t in &shell.threads {
            *thread_counts.entry(t.project_id.as_str()).or_default() += 1;
        }

        let default_pull = self.server_switch_row(
            palette,
            "defaultAutoPull",
            "Automatically pull",
            "Keeps the default branch current when the checkout has no local changes or commits. Projects can override it.",
            ps.default_auto_pull,
            cx,
        );
        let edit = web_control(web_projects_url, |url| {
            ui::ghost_button(
                palette,
                "proj-open-web",
                "external-link",
                self.text("Edit scripts & icons in browser"),
            )
            .on_click(move |_, _, cx| crate::external::open(&url, cx))
        });

        let mut projects = self.section(palette, "Projects").action(edit);
        if shell.projects.is_empty() {
            projects = projects.row(ui::muted_row(
                palette,
                self.text("No projects registered on this environment."),
            ));
        }
        for project in &shell.projects {
            let count = thread_counts.get(project.id.as_str()).copied().unwrap_or(0);
            let id = project.id.clone();
            let pull = self.select_of(
                palette,
                SharedString::from(format!("proj-ap-{}", project.id)),
                128.0,
                &[(None, "Inherit"), (Some(true), "On"), (Some(false), "Off")],
                ps.auto_pull_overrides.get(&project.id).copied(),
                move |this, value: Option<bool>, _, cx| {
                    this.patch_settings(
                        json!({ "projectAutoPullOverrides": { id.clone(): value } }),
                        cx,
                    )
                },
                cx,
            );
            projects = projects.row(
                ui::row(palette, project.title.clone())
                    .description(format!("{} · {count} thread(s)", project.workspace_root))
                    .control(pull),
            );
        }

        ui::page()
            .child(self.section(palette, "Defaults").row(default_pull))
            .child(projects)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_project_auto_pull_settings() {
        let ps = ProjectsServerSettings::from_json(&json!({
            "defaultAutoPull": true,
            "projectAutoPullOverrides": {
                "proj-1": false,
                "proj-2": null
            }
        }));
        assert!(ps.default_auto_pull);
        assert_eq!(ps.auto_pull_overrides.get("proj-1"), Some(&false));
        assert_eq!(ps.auto_pull_overrides.get("proj-2"), None);
    }
}
