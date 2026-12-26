//! Experimental server settings.

use gpui_kit::component::input::InputState;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, IntoElement as _, ParentElement as _,
    Styled as _, Window, div, px,
};
use serde_json::{Value, json};

use crate::app::P0App;
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

const DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT: u64 = 500;
const MAX_WORKFLOW_SKIPPED_RUNS_KEPT: u64 = 10_000;

#[derive(Default)]
pub struct LabsUiState {
    skipped_runs_input: Option<Entity<InputState>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabsServerSettings {
    pub background_compaction_enabled: bool,
    pub workflows_enabled: bool,
    pub workflow_skipped_runs_kept: u64,
    pub prompt_suggestions_enabled: bool,
    pub simlock_device_hosts_enabled: bool,
    pub fast_worktree_checkout: bool,
}

impl LabsServerSettings {
    pub fn from_json(settings: &Value) -> Self {
        let flag = |key: &str| settings.get(key).and_then(Value::as_bool).unwrap_or(false);
        Self {
            background_compaction_enabled: flag("backgroundCompactionEnabled"),
            workflows_enabled: flag("workflowsEnabled"),
            workflow_skipped_runs_kept: settings
                .get("workflowSkippedRunsKept")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT),
            prompt_suggestions_enabled: flag("promptSuggestionsEnabled"),
            simlock_device_hosts_enabled: flag("simlockDeviceHostsEnabled"),
            fast_worktree_checkout: flag("fastWorktreeCheckout"),
        }
    }
}

pub fn parse_skipped_runs(raw: &str) -> Option<u64> {
    let val = raw.trim().parse::<u64>().ok()?;
    (val <= MAX_WORKFLOW_SKIPPED_RUNS_KEPT).then_some(val)
}

impl P0App {
    pub(crate) fn render_labs(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(settings) = self.bridge.server_settings() else {
            return self.loading_note(palette);
        };
        let labs = LabsServerSettings::from_json(&settings);
        let mut rows = vec![
            self.server_switch_row(
                palette,
                "agentAccountSwitchingEnabled",
                "Agent account switching",
                "Allow all local full-access agents to switch the account of other idle threads, including unrelated threads in the same profile. The model and options stay the same. The new account may receive conversation history and incur charges.",
                settings["agentAccountSwitchingEnabled"].as_bool().unwrap_or(false),
                cx,
            ),
            self.server_switch_row(
                palette,
                "agentAccountSwitchingForOutsideClientsEnabled",
                "Agent account switching for outside clients",
                "Also allow directly connected full-access MCP clients outside p0code to switch the account of other idle local threads in the same profile. Requires Agent account switching. The model and options stay the same. The new account may receive conversation history and incur charges.",
                settings["agentAccountSwitchingForOutsideClientsEnabled"].as_bool().unwrap_or(false),
                cx,
            ),
            self.server_switch_row(
                palette,
                "screenShareEnabled",
                "Screen sharing",
                "Let signed-in desktop clients pair from View → Share computer… through this environment. You still approve each viewer; manual codes still work. Turning it off ends active pairings.",
                settings["screenShareEnabled"].as_bool().unwrap_or(false),
                cx,
            ),
            self.server_switch_row(
                palette,
                "mcpGatewayEnabled",
                "MCP gateway",
                "Agents reach HTTP MCP servers through p0code, which signs them in and keeps the sign-in out of the agent's config. Servers signed in elsewhere sign in again here. Open threads switch over when their agent restarts.",
                settings["mcpGatewayEnabled"].as_bool().unwrap_or(false),
                cx,
            ),
            self.server_switch_row(
                palette,
                "workflowsEnabled",
                "Workflows",
                "Run multi-step workflows from files in the workflows folder of this server's T3 home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.",
                labs.workflows_enabled,
                cx,
            ),
        ];

        if labs.workflows_enabled {
            let kept = labs.workflow_skipped_runs_kept.to_string();
            let input = self
                .settings_ui
                .labs
                .skipped_runs_input
                .get_or_insert_with(|| {
                    cx.new(|cx| {
                        let mut state = InputState::new(window, cx).placeholder("500");
                        state.set_value(kept, window, cx);
                        state
                    })
                })
                .clone();
            let saved = input.clone();
            let workflows_url = web_url(self.bridge.server(), "/workflows");
            let control = div()
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(ui::input(&input, 96.0))
                .child(
                    ui::button(palette, "labs-skipped-save", self.text("Save")).on_click(
                        cx.listener(move |this, _, _, cx| {
                            let raw = saved.read(cx).value().to_string();
                            if let Some(count) = parse_skipped_runs(&raw) {
                                this.patch_settings(
                                    json!({ "workflowSkippedRunsKept": count }),
                                    cx,
                                );
                            }
                        }),
                    ),
                )
                .child(web_control(workflows_url, |url| {
                    ui::button(
                        palette,
                        "labs-workflows-open",
                        self.text("Open Workflows in browser"),
                    )
                    .on_click(move |_, _, cx| crate::external::open(&url, cx))
                }));
            rows.push(self.row(palette, "Skipped runs kept", "").control(control));
        }

        rows.push(self.server_switch_row(
            palette,
            "promptSuggestionsEnabled",
            "Suggest next prompt",
            "Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.",
            labs.prompt_suggestions_enabled,
            cx,
        ));
        rows.push(self.server_switch_row(
            palette,
            "backgroundCompactionEnabled",
            "Background compaction",
            &self.i18n.tr_format(
                "Prepare context while the agent works with {providers}. Summaries can use tokens even if you never need them. For {openCode}, changes apply the next time p0code starts the server. Codex requires remote compaction v2 and applies changes on the next turn.",
                &[("providers", "Codex, Claude, Pi, OpenCode 1.x"), ("openCode", "OpenCode 2.3.1+")],
            ),
            labs.background_compaction_enabled,
            cx,
        ));
        rows.push(self.server_switch_row(
            palette,
            "simlockDeviceHostsEnabled",
            "Simlock device hosts",
            "Let the Device panel lease simulators and emulators from your own Simlock pool, added in Devices. An alpha that may change or break. p0code never installs Simlock.",
            labs.simlock_device_hosts_enabled,
            cx,
        ));

        let supports_fast_checkout = self
            .bridge
            .server_config()
            .and_then(|c| {
                c.environment
                    .capabilities
                    .get("fastWorktreeCheckout")
                    .cloned()
            })
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if supports_fast_checkout {
            rows.push(self.server_switch_row(
                palette,
                "fastWorktreeCheckout",
                "Fast worktree checkout",
                "",
                labs.fast_worktree_checkout,
                cx,
            ));
        }

        ui::page()
            .child(self.section(palette, "Beta").rows(rows))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_labs_settings_and_validates_skipped_runs() {
        let labs = LabsServerSettings::from_json(&json!({
            "workflowsEnabled": true,
            "workflowSkippedRunsKept": 25,
            "promptSuggestionsEnabled": true
        }));
        assert!(labs.workflows_enabled);
        assert_eq!(labs.workflow_skipped_runs_kept, 25);
        assert!(labs.prompt_suggestions_enabled);
        assert!(!labs.background_compaction_enabled);

        assert_eq!(parse_skipped_runs("0"), Some(0));
        assert_eq!(parse_skipped_runs("10000"), Some(10_000));
        assert_eq!(parse_skipped_runs("10001"), None);
        assert_eq!(parse_skipped_runs("-1"), None);
    }
}
