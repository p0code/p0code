//! A thread's own team (`ThreadTeamDialog` in the web app): use the environment's default team,
//! turn the team off for this thread, or give it a custom one. Written to `threadTeams` in the
//! server's settings; changes apply on the next turn.
//!
//! Not here: applying the orchestrator's model to the composer's model picker when a team
//! changes (the web does it from the dialog, even closed), and a team for a draft that has no
//! thread yet.

use gpui_kit::component::Disableable as _;
use gpui_kit::{AnyElement, Context, FontWeight, ParentElement as _, Styled as _, Window, div, px};
use p0_client::EnvKey;
use p0_theme as tokens;
use serde_json::{Value, json};

use super::P0App;
use super::hero::dialog_card;
use super::threads::Dialog;
use crate::settings::teams::{AgentTeam, TeamTarget};
use crate::settings::ui;
use crate::theme::AppPalette;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TeamChoice {
    Default,
    Off,
    Custom,
}

pub(crate) struct ThreadTeamDialog {
    thread_id: String,
    choice: TeamChoice,
    draft: Option<AgentTeam>,
}

/// `resolveAgentTeam`: the thread's saved override, else the default team.
fn saved_choice(settings: &Value, thread_id: &str) -> (TeamChoice, Option<AgentTeam>) {
    let default = AgentTeam::from_settings(settings);
    match settings.get("threadTeams").and_then(|t| t.get(thread_id)) {
        None => (TeamChoice::Default, default),
        Some(Value::String(s)) if s == "default" => (TeamChoice::Default, default),
        Some(Value::Null) => (TeamChoice::Off, None),
        Some(team) => match serde_json::from_value::<AgentTeam>(team.clone()) {
            Ok(team) => (TeamChoice::Custom, Some(team)),
            Err(_) => (TeamChoice::Default, default),
        },
    }
}

impl P0App {
    /// The team being edited in the open thread-team dialog.
    pub(crate) fn set_thread_team_draft(&mut self, team: Option<AgentTeam>) {
        if let Some(Dialog::ThreadTeam(dialog)) = &mut self.dialog {
            dialog.draft = team;
        }
    }

    pub(crate) fn open_thread_team(
        &mut self,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.palette = None;
        let settings = self
            .bridge
            .server_settings()
            .unwrap_or_else(|| serde_json::json!({}));
        let (choice, draft) = saved_choice(&settings, &thread_id);
        self.settings_ui.teams.forget_thread_inputs();
        self.dialog = Some(Dialog::ThreadTeam(Box::new(ThreadTeamDialog {
            thread_id,
            choice,
            draft,
        })));
        window.focus(&self.focus, cx);
        cx.notify();
    }

    fn save_thread_team(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Dialog::ThreadTeam(dialog)) = &self.dialog else {
            return;
        };
        let value = match dialog.choice {
            TeamChoice::Default => json!("default"),
            TeamChoice::Off => Value::Null,
            TeamChoice::Custom => match &dialog.draft {
                Some(team) => serde_json::to_value(team).unwrap_or(Value::Null),
                None => return,
            },
        };
        let patch = json!({ "threadTeams": { dialog.thread_id.clone(): value } });
        self.patch_settings(patch, cx);
        self.close_dialog(window, cx);
    }

    pub(super) fn render_thread_team_dialog(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let Some(Dialog::ThreadTeam(dialog)) = &self.dialog else {
            return None;
        };
        let (choice, draft) = (dialog.choice, dialog.draft.clone());
        let options = vec![
            (TeamChoice::Default, self.text("Use global default")),
            (TeamChoice::Off, self.text("Off")),
            (TeamChoice::Custom, self.text("Custom team")),
        ];
        let select = ui::select(
            palette,
            "thread-team-choice",
            224.0,
            options,
            &choice,
            cx.listener(|this, picked: &TeamChoice, _, cx| {
                if let Some(Dialog::ThreadTeam(d)) = &mut this.dialog {
                    d.choice = *picked;
                    cx.notify();
                }
            }),
        );
        let mut card = dialog_card(palette, 640.0, self.motion.dialog)
            .child(
                div()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.text("Thread team")),
            )
            .child(div().child(select));
        if choice == TeamChoice::Custom {
            card = card.child(self.render_team_editor(
                palette,
                draft.clone(),
                TeamTarget::Thread,
                window,
                cx,
            ));
        }
        card = card
            .child(ui::note(
                palette,
                self.text(
                    "Changes apply on the next turn. Member instructions and model choices guide the orchestrator; they are not enforced by the delegation tool.",
                ),
            ))
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        ui::button(palette, "thread-team-cancel", self.text("Cancel"))
                            .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
                    )
                    .child(
                        ui::button(palette, "thread-team-save", self.text("Save"))
                            .disabled(choice == TeamChoice::Custom && draft.is_none())
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.save_thread_team(window, cx)
                            })),
                    ),
            );
        Some(self.dialog_overlay(card, true, palette, cx))
    }

    /// Whether the thread menu offers a team: the local environment's own threads.
    pub(crate) fn can_set_thread_team(&self, env: &EnvKey) -> bool {
        env.is_local() && self.bridge.read_settings(env, |_| ()).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn team() -> Value {
        json!({
            "orchestrator": {"providerInstanceId": "claude", "model": "opus"},
            "members": [],
        })
    }

    #[test]
    fn a_thread_without_an_override_follows_the_default() {
        let settings = json!({ "defaultTeam": team() });
        let (choice, active) = saved_choice(&settings, "t1");
        assert_eq!(choice, TeamChoice::Default);
        assert!(active.is_some());
        let settings = json!({ "defaultTeam": team(), "threadTeams": { "t1": "default" } });
        assert_eq!(saved_choice(&settings, "t1").0, TeamChoice::Default);
    }

    #[test]
    fn null_turns_the_team_off_and_a_team_is_custom() {
        let settings =
            json!({ "defaultTeam": team(), "threadTeams": { "t1": null, "t2": team() } });
        assert_eq!(saved_choice(&settings, "t1"), (TeamChoice::Off, None));
        let (choice, active) = saved_choice(&settings, "t2");
        assert_eq!(choice, TeamChoice::Custom);
        assert_eq!(active.unwrap().orchestrator.model, "opus");
    }
}
