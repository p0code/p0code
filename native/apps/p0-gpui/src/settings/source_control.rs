//! Source control & issues settings (`/settings/source-control`): commit/PR writing style,
//! PR merge method, agent credits removal, and review guides via `server.updateSettings`.

use gpui_kit::component::input::InputState;
use gpui_kit::{AnyElement, Context, Entity, IntoElement as _, ParentElement as _, Window};
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::{ui, web_url};
use crate::theme::AppPalette;

#[derive(Default)]
pub struct SourceControlUiState {
    writing_instructions_input: Option<Entity<InputState>>,
    review_guide_instructions_input: Option<Entity<InputState>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceControlServerSettings {
    pub writing_mode: String,
    pub writing_custom_instructions: String,
    pub follow_change_request_templates: bool,
    pub pull_request_merge_method: Option<String>,
    pub remove_agent_credits_on_merge: bool,
    pub review_guides_enabled: bool,
    pub review_guide_instructions: String,
}

impl SourceControlServerSettings {
    pub fn from_json(settings: &Value) -> Self {
        let style = settings.get("sourceControlWritingStyle");
        let writing_mode = style
            .and_then(|v| v.get("mode"))
            .and_then(Value::as_str)
            .unwrap_or("repo_conventions")
            .to_owned();
        let writing_custom_instructions = style
            .and_then(|v| v.get("customInstructions"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let follow_change_request_templates = style
            .and_then(|v| v.get("followChangeRequestTemplates"))
            .and_then(Value::as_bool)
            .unwrap_or(true);

        Self {
            writing_mode,
            writing_custom_instructions,
            follow_change_request_templates,
            pull_request_merge_method: settings
                .get("pullRequestMergeMethod")
                .and_then(Value::as_str)
                .map(str::to_owned),
            remove_agent_credits_on_merge: settings
                .get("removeAgentCreditsOnMerge")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            review_guides_enabled: settings
                .get("reviewGuidesEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            review_guide_instructions: settings
                .get("reviewGuideInstructions")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        }
    }
}

impl P0App {
    pub(crate) fn render_source_control_settings(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let sc = SourceControlServerSettings::from_json(&settings);
        let web_sc_url = web_url(self.bridge.server(), "/settings/source-control");

        let merge_method = self.select_of(
            palette,
            "sc-merge",
            176.0,
            &[
                (None, "Last selected"),
                (Some("merge"), "Merge"),
                (Some("squash"), "Squash"),
                (Some("rebase"), "Rebase"),
                (Some("fast-forward"), "Fast-forward"),
            ],
            ["merge", "squash", "rebase", "fast-forward"]
                .into_iter()
                .find(|m| sc.pull_request_merge_method.as_deref() == Some(*m)),
            |this, method: Option<&str>, _, cx| {
                this.patch_settings(json!({ "pullRequestMergeMethod": method }), cx)
            },
            cx,
        );
        let credits = self.server_switch_row(
            palette,
            "removeAgentCreditsOnMerge",
            "Remove agent credits when merging",
            "Remove recognized agent credit lines from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.",
            sc.remove_agent_credits_on_merge,
            cx,
        );
        let repositories = self
            .section(palette, "Repositories")
            .row(credits)
            .row(
                self.row(
                    palette,
                    "Default merge method",
                    "Pull requests start with this method. Last selected reuses whatever you chose most recently on this device.",
                )
                .control(merge_method),
            );

        let writing = self.select_of(
            palette,
            "sc-mode",
            224.0,
            &[
                ("repo_conventions".to_owned(), "Repository conventions"),
                ("conventional_commits".to_owned(), "Conventional Commits"),
                ("custom".to_owned(), "Custom instructions"),
            ],
            sc.writing_mode.clone(),
            |this, mode, _, cx| {
                this.patch_settings(json!({ "sourceControlWritingStyle": { "mode": mode } }), cx)
            },
            cx,
        );
        let writing_description = if sc.writing_mode == "repo_conventions" {
            "Commit messages and pull request titles and descriptions match each project's history."
        } else {
            ""
        };
        let mut commits = self.section(palette, "Commits & pull requests").row(
            self.row(
                palette,
                "Commit and pull request writing",
                writing_description,
            )
            .control(writing),
        );
        if sc.writing_mode == "custom" {
            let placeholder = self.text("Custom commit/PR writing instructions");
            let input = ui::field(
                &mut self.settings_ui.source_control.writing_instructions_input,
                sc.writing_custom_instructions.clone(),
                placeholder,
                window,
                cx,
            );
            let control = self.saved_input(
                palette,
                "sc-writing-save",
                &input,
                280.0,
                |this, value, cx| {
                    this.patch_settings(
                        json!({ "sourceControlWritingStyle": { "customInstructions": value } }),
                        cx,
                    )
                },
                cx,
            );
            commits = commits.row(
                self.row(palette, "Writing instructions", "")
                    .control(control),
            );
        }
        let templates = self.switch_of(
            palette,
            "sc-pr-templates",
            "Follow pull request templates",
            sc.follow_change_request_templates,
            |this, on, _, cx| {
                this.patch_settings(
                    json!({ "sourceControlWritingStyle": { "followChangeRequestTemplates": on } }),
                    cx,
                )
            },
            cx,
        );
        commits = commits.row(
            self.row(palette, "Follow pull request templates", "")
                .control(templates),
        );
        commits = commits.row(self.server_switch_row(
            palette,
            "reviewGuidesEnabled",
            "Review guides (beta)",
            "Add a Guide tab to pull requests. An agent explains the changes and points out decisions that need review.",
            sc.review_guides_enabled,
            cx,
        ));
        if sc.review_guides_enabled {
            let placeholder = self.text("Optional instructions for PR review guides");
            let input = ui::field(
                &mut self
                    .settings_ui
                    .source_control
                    .review_guide_instructions_input,
                sc.review_guide_instructions.clone(),
                placeholder,
                window,
                cx,
            );
            let control = self.saved_input(
                palette,
                "sc-rg-save",
                &input,
                280.0,
                |this, value, cx| {
                    this.patch_settings(json!({ "reviewGuideInstructions": value }), cx)
                },
                cx,
            );
            commits = commits.row(
                self.row(palette, "Review guide instructions", "")
                    .control(control),
            );
        }

        // Host accounts and tokens stay in the browser.
        let hosts = web_sc_url.map(|url| {
            let open_web = ui::button(palette, "sc-open-web", self.text("Open in browser"))
                .on_click(move |_, _, cx| crate::external::open(&url, cx));
            self.section(palette, "Hosts & issue trackers").row(
                self.row(
                    palette,
                    "GitHub, GitLab & trackers",
                    "Manage host CLI discovery, OAuth sign-ins, and personal access tokens in the web app.",
                )
                .control(open_web),
            )
        });

        ui::page()
            .child(repositories)
            .child(commits)
            .children(hosts)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_source_control_settings() {
        let sc = SourceControlServerSettings::from_json(&json!({
            "sourceControlWritingStyle": {
                "mode": "conventional_commits",
                "customInstructions": "Use scope",
                "followChangeRequestTemplates": false
            },
            "pullRequestMergeMethod": "squash",
            "removeAgentCreditsOnMerge": true,
            "reviewGuidesEnabled": true,
            "reviewGuideInstructions": "Focus on API changes"
        }));
        assert_eq!(sc.writing_mode, "conventional_commits");
        assert_eq!(sc.writing_custom_instructions, "Use scope");
        assert!(!sc.follow_change_request_templates);
        assert_eq!(sc.pull_request_merge_method.as_deref(), Some("squash"));
        assert!(sc.remove_agent_credits_on_merge);
        assert!(sc.review_guides_enabled);
        assert_eq!(sc.review_guide_instructions, "Focus on API changes");
    }
}
