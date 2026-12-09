//! The Team and Blocked for subagents sections of Threads settings (`TeamSettingsSection`,
//! `TeamEditor` and `BlockedSubagentsSettingsSection` in the web app), written through
//! `server.updateSettings` as `defaultTeam` and `blockedSubagentModels`.
//!
//! Not here: a thread's own team (`ThreadTeamDialog`), and the effort and options picker beside
//! each team model (a model's options are kept as they were).

use std::collections::HashMap;

use gpui_kit::AppContext as _;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::{InputState, Textarea, TextareaState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Entity, FontWeight, IntoElement as _, ParentElement as _, SharedString,
    Styled as _, Window, div, px,
};
use p0_theme as tokens;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::app::P0App;
use crate::model_picker::{PickerProvider, picker_providers};
use crate::settings::providers::ProviderModelPrefs;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The separator between an account's id and a model in a select's value.
const SEP: char = '\u{1f}';

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamAgent {
    pub provider_instance_id: String,
    pub model: String,
    /// Kept as the server sent it; this client does not edit a model's options.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
    pub id: String,
    pub name: String,
    pub when_to_use: String,
    pub instructions: String,
    pub runtime_mode: String,
    pub provider_instance_id: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentTeam {
    pub orchestrator: TeamAgent,
    #[serde(default)]
    pub members: Vec<TeamMember>,
}

impl AgentTeam {
    pub fn from_settings(settings: &Value) -> Option<Self> {
        serde_json::from_value(settings.get("defaultTeam")?.clone()).ok()
    }
}

impl TeamMember {
    fn blank(agent: &TeamAgent) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: String::new(),
            when_to_use: String::new(),
            instructions: String::new(),
            runtime_mode: "inherit".into(),
            provider_instance_id: agent.provider_instance_id.clone(),
            model: agent.model.clone(),
            options: None,
        }
    }
}

/// An account, or one model on it, that agents may not start delegated tasks on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedModel {
    pub provider_instance_id: String,
    /// Omitted blocks every model on the account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

pub fn blocked_from_settings(settings: &Value) -> Vec<BlockedModel> {
    settings
        .get("blockedSubagentModels")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default()
}

/// `isBlockedForSubagents`: the account, or the account's model.
pub fn is_blocked(blocked: &[BlockedModel], instance: &str, model: Option<&str>) -> bool {
    blocked.iter().any(|b| {
        b.provider_instance_id == instance
            && (b.model.is_none() || (model.is_some() && b.model.as_deref() == model))
    })
}

/// Unblocks `entry` if it is blocked exactly, else blocks it.
pub fn toggled(blocked: &[BlockedModel], entry: BlockedModel) -> Vec<BlockedModel> {
    if blocked.contains(&entry) {
        blocked.iter().filter(|b| **b != entry).cloned().collect()
    } else {
        let mut next = blocked.to_vec();
        next.push(entry);
        next
    }
}

/// Every model an agent could be, as `(value, label)`; OpenRouter's catalog is left out, as on the web.
pub fn model_choices(providers: &[PickerProvider]) -> Vec<(String, String)> {
    providers
        .iter()
        .filter(|p| !p.driver.to_lowercase().contains("openrouter"))
        .flat_map(|p| {
            p.models
                .iter()
                .filter(|m| !m.hidden && !m.slug.to_lowercase().contains("openrouter/"))
                .map(|m| {
                    (
                        format!("{}{SEP}{}", p.instance_id, m.slug),
                        format!("{} · {}", p.label, m.display_name),
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

fn split_choice(value: &str) -> Option<(String, String)> {
    let (instance, model) = value.split_once(SEP)?;
    Some((instance.to_owned(), model.to_owned()))
}

/// Where an edit to a team goes: the environment's default team, or the draft a thread's own
/// team dialog holds until Save.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TeamTarget {
    Default,
    Thread,
}

#[derive(Default)]
struct MemberInputs {
    name: Option<Entity<InputState>>,
    when: Option<Entity<InputState>>,
    instructions: Option<Entity<TextareaState>>,
}

#[derive(Default)]
pub struct TeamsUiState {
    members: HashMap<String, MemberInputs>,
}

/// A member copied from the default into a thread's team keeps its id, so the inputs are kept per
/// target; otherwise text typed in one editor would show up in, and save into, the other.
fn member_key(target: TeamTarget, id: &str) -> String {
    format!("{target:?}/{id}")
}

impl TeamsUiState {
    /// A thread team dialog opens with its saved text, not what an earlier one left typed.
    pub(crate) fn forget_thread_inputs(&mut self) {
        self.members.retain(|key, _| !key.starts_with("Thread/"));
    }
}

impl P0App {
    fn model_select(
        &self,
        palette: &AppPalette,
        id: SharedString,
        current: Option<(&str, &str)>,
        choices: &[(String, String)],
        pick: impl Fn(&mut P0App, String, String, &mut Context<P0App>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut options: Vec<(String, SharedString)> = choices
            .iter()
            .map(|(value, label)| (value.clone(), SharedString::from(label.clone())))
            .collect();
        let value = current.map(|(instance, model)| format!("{instance}{SEP}{model}"));
        // A model the catalog no longer lists stays visible as what it is.
        if let (Some(value), Some((_, model))) = (&value, current)
            && !options.iter().any(|(v, _)| v == value)
        {
            options.insert(0, (value.clone(), SharedString::from(model.to_owned())));
        }
        ui::select(
            palette,
            id,
            320.0,
            options,
            &value.unwrap_or_default(),
            cx.listener(move |this, value: &String, _, cx| {
                if let Some((instance, model)) = split_choice(value) {
                    pick(this, instance, model, cx);
                }
            }),
        )
    }

    fn team_choices(&self) -> Vec<(String, String)> {
        let Some(config) = self.bridge.server_config() else {
            return Vec::new();
        };
        let settings = self.bridge.server_settings().unwrap_or_else(|| json!({}));
        let prefs = ProviderModelPrefs::from_settings(&settings);
        model_choices(&picker_providers(&config.providers, &prefs))
    }

    pub(crate) fn render_team_section(
        &mut self,
        palette: &AppPalette,
        settings: &Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let team = AgentTeam::from_settings(settings);
        let body = self.render_team_editor(palette, team, TeamTarget::Default, window, cx);
        self.section(palette, "Team").row(body).into_any_element()
    }

    /// Applies an edit: saved at once for the default team, held in the dialog for a thread's.
    fn commit_team(
        &mut self,
        target: TeamTarget,
        team: Option<&AgentTeam>,
        cx: &mut Context<Self>,
    ) {
        match target {
            TeamTarget::Default => self.save_default_team(team, cx),
            TeamTarget::Thread => {
                self.set_thread_team_draft(team.cloned());
                cx.notify();
            }
        }
    }

    /// The orchestrator and members of `team`, with the controls to change them.
    pub(crate) fn render_team_editor(
        &mut self,
        palette: &AppPalette,
        team: Option<AgentTeam>,
        target: TeamTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let choices = self.team_choices();
        let mut body = div().w_full().flex().flex_col().gap(px(12.0)).p(px(16.0));
        if target == TeamTarget::Default {
            body = body.child(
                ui::text_xs(div()).text_color(palette.muted_foreground).child(self.text(
                    "Default team for threads in this environment. Each thread can use its own team or turn it off.",
                )),
            );
        }
        let Some(team) = team else {
            let first = choices.first().and_then(|(v, _)| split_choice(v));
            body = body.child(
                div().child(
                    ui::button(palette, "team-create", self.text("Create team"))
                        .disabled(first.is_none())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if let Some((instance, model)) = first.clone() {
                                let team = AgentTeam {
                                    orchestrator: TeamAgent {
                                        provider_instance_id: instance,
                                        model,
                                        options: None,
                                    },
                                    members: Vec::new(),
                                };
                                this.commit_team(target, Some(&team), cx);
                            }
                        })),
                ),
            );
            return body.into_any_element();
        };

        body = body
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .text_size(px(tokens::TEXT_SM.size))
                    .child(self.text("Orchestrator")),
            )
            .child({
                let base = team.clone();
                self.model_select(
                    palette,
                    SharedString::from("team-orchestrator"),
                    Some((
                        &team.orchestrator.provider_instance_id,
                        &team.orchestrator.model,
                    )),
                    &choices,
                    move |this, instance, model, cx| {
                        let mut next = base.clone();
                        next.orchestrator = TeamAgent {
                            provider_instance_id: instance,
                            model,
                            options: None,
                        };
                        this.commit_team(target, Some(&next), cx);
                    },
                    cx,
                )
            })
            .child(ui::text_xs(div()).text_color(palette.muted_foreground).child(self.text(
                "The orchestrator delegates hard work to members and combines their results. Independent tasks run in parallel.",
            )));

        for member in &team.members {
            body = body.child(self.render_team_member(palette, &team, member, target, window, cx));
        }
        let first = choices.first().and_then(|(v, _)| split_choice(v));
        let add_base = team.clone();
        body = body.child(
            div()
                .flex()
                .gap(px(8.0))
                .child(
                    ui::button(palette, "team-add-member", self.text("Add member"))
                        .disabled(first.is_none())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if let Some((instance, model)) = first.clone() {
                                let mut next = add_base.clone();
                                next.members.push(TeamMember::blank(&TeamAgent {
                                    provider_instance_id: instance,
                                    model,
                                    options: None,
                                }));
                                this.commit_team(target, Some(&next), cx);
                            }
                        })),
                )
                .when(target == TeamTarget::Default, |row| {
                    row.child(
                        ui::button(palette, "team-off", self.text("Turn off default team"))
                            .on_click(
                                cx.listener(|this, _, _, cx| this.save_default_team(None, cx)),
                            ),
                    )
                }),
        );
        body.into_any_element()
    }

    fn save_default_team(&mut self, team: Option<&AgentTeam>, cx: &mut Context<Self>) {
        let value = team.map_or(Value::Null, |t| {
            serde_json::to_value(t).unwrap_or(Value::Null)
        });
        self.patch_settings(json!({ "defaultTeam": value }), cx);
    }

    fn render_team_member(
        &mut self,
        palette: &AppPalette,
        team: &AgentTeam,
        member: &TeamMember,
        target: TeamTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let choices = self.team_choices();
        let choices = choices.as_slice();
        let name_hint: SharedString = self.i18n.tr("Member name").to_owned().into();
        let when_hint: SharedString = self.i18n.tr("When to use").to_owned().into();
        let instructions_hint = self.i18n.tr("Member instructions").to_owned();
        let inputs = self
            .settings_ui
            .teams
            .members
            .entry(member_key(target, &member.id))
            .or_default();
        let name = ui::field(&mut inputs.name, member.name.clone(), name_hint, window, cx);
        let when = ui::field(
            &mut inputs.when,
            member.when_to_use.clone(),
            when_hint,
            window,
            cx,
        );
        let initial = member.instructions.clone();
        let instructions = inputs
            .instructions
            .get_or_insert_with(|| {
                cx.new(|cx| {
                    let mut state = TextareaState::new(window, cx)
                        .placeholder(instructions_hint)
                        .auto_grow(2, 8);
                    state.set_value(initial, window, cx);
                    state
                })
            })
            .clone();

        let id = member.id.clone();
        let (save_team, save_id) = (team.clone(), member.id.clone());
        let (save_name, save_when, save_instr) = (name.clone(), when.clone(), instructions.clone());
        let model_team = team.clone();
        let model_id = member.id.clone();
        let mode_team = team.clone();
        let mode_id = member.id.clone();
        let remove_team = team.clone();
        let remove_id = member.id.clone();
        let select = self.model_select(
            palette,
            SharedString::from(format!("team-member-model-{id}")),
            Some((&member.provider_instance_id, &member.model)),
            choices,
            move |this, instance, model, cx| {
                let mut next = model_team.clone();
                if let Some(m) = next.members.iter_mut().find(|m| m.id == model_id) {
                    m.provider_instance_id = instance;
                    m.model = model;
                    m.options = None;
                }
                this.commit_team(target, Some(&next), cx);
            },
            cx,
        );
        let access = self.select_of(
            palette,
            SharedString::from(format!("team-member-access-{id}")),
            224.0,
            &[
                ("inherit".to_owned(), "Inherit thread access"),
                ("approval-required".to_owned(), "Pause for human approval"),
            ],
            member.runtime_mode.clone(),
            move |this, mode, _, cx| {
                let mut next = mode_team.clone();
                if let Some(m) = next.members.iter_mut().find(|m| m.id == mode_id) {
                    m.runtime_mode = mode;
                }
                this.commit_team(target, Some(&next), cx);
            },
            cx,
        );
        div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.border.opacity(0.6))
            .child(ui::input_fill(&name))
            .child(select)
            .child(ui::input_fill(&when))
            .child(Textarea::new(&instructions))
            .child(access)
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(
                        ui::button(
                            palette,
                            SharedString::from(format!("team-member-save-{id}")),
                            self.text("Save member"),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let mut next = save_team.clone();
                            if let Some(m) = next.members.iter_mut().find(|m| m.id == save_id) {
                                m.name = save_name.read(cx).value().trim().to_owned();
                                m.when_to_use = save_when.read(cx).value().trim().to_owned();
                                m.instructions = save_instr.read(cx).value().trim().to_owned();
                            }
                            this.commit_team(target, Some(&next), cx);
                        })),
                    )
                    .child(
                        ui::button(
                            palette,
                            SharedString::from(format!("team-member-remove-{id}")),
                            self.text("Remove member"),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let mut next = remove_team.clone();
                            next.members.retain(|m| m.id != remove_id);
                            this.settings_ui
                                .teams
                                .members
                                .remove(&member_key(target, &remove_id));
                            this.commit_team(target, Some(&next), cx);
                        })),
                    ),
            )
            .into_any_element()
    }

    fn save_blocked(&mut self, next: Vec<BlockedModel>, cx: &mut Context<Self>) {
        self.patch_settings(json!({ "blockedSubagentModels": next }), cx);
    }

    pub(crate) fn render_blocked_section(
        &mut self,
        palette: &AppPalette,
        settings: &Value,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let blocked = blocked_from_settings(settings);
        let config = self.bridge.server_config();
        let prefs = ProviderModelPrefs::from_settings(settings);
        let providers = config
            .as_ref()
            .map(|c| picker_providers(&c.providers, &prefs))
            .unwrap_or_default();
        let name_of = |instance: &str| {
            providers
                .iter()
                .find(|p| p.instance_id == instance)
                .map_or_else(|| instance.to_owned(), |p| p.label.clone())
        };
        let model_name = |instance: &str, slug: &str| {
            providers
                .iter()
                .find(|p| p.instance_id == instance)
                .and_then(|p| p.models.iter().find(|m| m.slug == slug))
                .map(|m| m.display_name.clone())
        };

        let mut body = div().w_full().flex().flex_col().gap(px(12.0)).p(px(16.0)).child(
            ui::text_xs(div()).text_color(palette.muted_foreground).child(self.text(
                "Agents cannot start delegated tasks, judges or new threads on a blocked account or model. A provider's own built-in subagents are not affected.",
            )),
        );

        let choices: Vec<(String, SharedString)> = model_choices(&providers)
            .into_iter()
            .filter(|(value, _)| {
                split_choice(value)
                    .is_some_and(|(instance, model)| !is_blocked(&blocked, &instance, Some(&model)))
            })
            .map(|(value, label)| (value, SharedString::from(label)))
            .collect();
        let block_base = blocked.clone();
        body = body.child(ui::select(
            palette,
            "blocked-add-model",
            320.0,
            choices
                .into_iter()
                .chain([(String::new(), self.text("Block a model"))])
                .collect(),
            &String::new(),
            cx.listener(move |this, value: &String, _, cx| {
                if let Some((instance, model)) = split_choice(value) {
                    let mut next = block_base.clone();
                    next.push(BlockedModel {
                        provider_instance_id: instance,
                        model: Some(model),
                    });
                    this.save_blocked(next, cx);
                }
            }),
        ));

        if blocked.is_empty() {
            body = body.child(ui::note(
                palette,
                self.text("Nothing blocked. Agents can use any account or model."),
            ));
        } else {
            for item in &blocked {
                let account = name_of(&item.provider_instance_id);
                let (title, detail, badge) = match &item.model {
                    None => (
                        account.clone(),
                        self.i18n.tr("All models").to_owned(),
                        self.i18n.tr("Whole account").to_owned(),
                    ),
                    Some(slug) => match model_name(&item.provider_instance_id, slug) {
                        Some(name) => (name, account.clone(), self.i18n.tr("Model").to_owned()),
                        None => (
                            slug.clone(),
                            account.clone(),
                            self.i18n.tr("Not in catalog").to_owned(),
                        ),
                    },
                };
                let entry = item.clone();
                let base = blocked.clone();
                let key = format!(
                    "{}{SEP}{}",
                    item.provider_instance_id,
                    item.model.clone().unwrap_or_default()
                );
                body = body.child(
                    div()
                        .w_full()
                        .flex()
                        .items_center()
                        .gap(px(10.0))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .flex()
                                .flex_col()
                                .child(
                                    ui::text_sm(div())
                                        .flex()
                                        .gap(px(6.0))
                                        .child(SharedString::from(title))
                                        .child(
                                            ui::text_xs(div())
                                                .text_color(palette.muted_foreground)
                                                .child(SharedString::from(badge)),
                                        ),
                                )
                                .child(
                                    ui::text_xs(div())
                                        .text_color(palette.muted_foreground)
                                        .child(SharedString::from(detail)),
                                ),
                        )
                        .child(
                            ui::button(
                                palette,
                                SharedString::from(format!("blocked-unblock-{key}")),
                                self.text("Unblock"),
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    let next = toggled(&base, entry.clone());
                                    this.save_blocked(next, cx);
                                },
                            )),
                        ),
                );
            }
        }

        let mut accounts = div().w_full().flex().flex_col().gap(px(8.0)).child(
            div()
                .font_weight(FontWeight::MEDIUM)
                .text_size(px(tokens::TEXT_SM.size))
                .child(self.text("Block whole accounts")),
        );
        if providers.is_empty() {
            accounts = accounts.child(ui::note(palette, self.text("No enabled accounts.")));
        }
        for provider in &providers {
            let instance = provider.instance_id.clone();
            let checked = blocked
                .iter()
                .any(|b| b.provider_instance_id == instance && b.model.is_none());
            let base = blocked.clone();
            let name = provider.label.clone();
            accounts = accounts.child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .child(ui::text_sm(div()).child(SharedString::from(name.clone())))
                    .child(
                        self.switch_of(
                            palette,
                            SharedString::from(format!("blocked-account-{instance}")),
                            &self
                                .i18n
                                .tr_format("Block {name} for subagents", &[("name", &name)]),
                            checked,
                            move |this, _, _, cx| {
                                let next = toggled(
                                    &base,
                                    BlockedModel {
                                        provider_instance_id: instance.clone(),
                                        model: None,
                                    },
                                );
                                this.save_blocked(next, cx);
                            },
                            cx,
                        ),
                    ),
            );
        }
        body = body.child(accounts);
        self.section(palette, "Blocked for subagents")
            .row(body)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copied_member_has_separate_inputs_per_editor() {
        assert_ne!(
            member_key(TeamTarget::Default, "m1"),
            member_key(TeamTarget::Thread, "m1")
        );
        let mut state = TeamsUiState::default();
        state.members.insert(
            member_key(TeamTarget::Thread, "m1"),
            MemberInputs::default(),
        );
        state.members.insert(
            member_key(TeamTarget::Default, "m1"),
            MemberInputs::default(),
        );
        state.forget_thread_inputs();
        assert_eq!(state.members.len(), 1);
        assert!(
            state
                .members
                .contains_key(&member_key(TeamTarget::Default, "m1"))
        );
    }

    fn entry(instance: &str, model: Option<&str>) -> BlockedModel {
        BlockedModel {
            provider_instance_id: instance.into(),
            model: model.map(str::to_owned),
        }
    }

    #[test]
    fn a_blocked_account_blocks_every_model_on_it() {
        let blocked = [entry("claude", None), entry("codex", Some("gpt-6"))];
        assert!(is_blocked(&blocked, "claude", Some("any")));
        assert!(is_blocked(&blocked, "claude", None));
        assert!(is_blocked(&blocked, "codex", Some("gpt-6")));
        assert!(!is_blocked(&blocked, "codex", Some("gpt-5")));
        assert!(!is_blocked(&blocked, "codex", None));
        assert!(!is_blocked(&blocked, "other", Some("x")));
    }

    #[test]
    fn toggling_blocks_then_unblocks_exactly_that_entry() {
        let both = vec![entry("a", None), entry("a", Some("m"))];
        let without = toggled(&both, entry("a", Some("m")));
        assert_eq!(without, vec![entry("a", None)]);
        assert_eq!(toggled(&without, entry("a", Some("m"))), both);
    }

    #[test]
    fn the_team_round_trips_and_keeps_options() {
        let settings = json!({ "defaultTeam": {
            "orchestrator": { "providerInstanceId": "claude", "model": "opus",
                "options": [{ "id": "effort", "value": "high" }] },
            "members": [{
                "id": "m1", "name": "Reviewer", "whenToUse": "reviews", "instructions": "be kind",
                "runtimeMode": "inherit", "providerInstanceId": "codex", "model": "gpt-6"
            }]
        }});
        let team = AgentTeam::from_settings(&settings).unwrap();
        assert_eq!(team.members[0].name, "Reviewer");
        let again = serde_json::to_value(&team).unwrap();
        assert_eq!(again, settings["defaultTeam"]);
        assert!(AgentTeam::from_settings(&json!({ "defaultTeam": null })).is_none());
    }
}
