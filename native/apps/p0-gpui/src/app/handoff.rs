//! Moving a thread to another linked machine (`ThreadHandoffDialog`, `ThreadHandoffBanner` and
//! `HandoffRequestCard` in the web app): the thread menu's "Continue on another machine…", the
//! notice above the composer while it moves, and an agent's request to move.
//!
//! Not here: linking a machine from the request card (Settings → Connections does that), and
//! adding the project to the machine that lacks it ("Add project and move").

use std::collections::HashSet;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use p0_client::{ClientError, EnvKey, EnvironmentId};
use p0_protocol::{
    HandoffOption, HandoffRequestStatus, ProjectedTurnItem, ThreadHandoff, ThreadShell, TurnItem,
    awaits_adoption, can_start_handoff, default_handoff_target,
};
use p0_theme as tokens;

use super::P0App;
use super::hero::dialog_card;
use super::threads::Dialog;
use crate::settings::ui;
use crate::theme::AppPalette;

enum Targets {
    Loading,
    Ready(Vec<HandoffOption>),
    Failed(String),
}

pub(crate) struct HandoffDialog {
    env: EnvKey,
    thread_id: String,
    /// The agent's request this answers, if it came from one.
    turn_item_id: Option<String>,
    targets: Targets,
    picked: Option<String>,
    /// The project on the target that takes the thread, when the machine has several.
    project: Option<String>,
}

#[derive(Default)]
pub(crate) struct HandoffUi {
    /// Failed moves whose notice the user closed. The thread keeps the failure until it moves
    /// again.
    dismissed: HashSet<String>,
    /// Threads with a cancel, adopt or decline in flight.
    busy: HashSet<String>,
}

/// What an agent's move card shows (`handoffRequestDisplay`).
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RequestDisplay {
    Pending,
    /// Inherited by a fork: only the thread that asked can move.
    PendingElsewhere,
    Answered {
        accepted: bool,
        label: String,
    },
}

pub(crate) fn request_display(
    status: HandoffRequestStatus,
    accepted_label: Option<&str>,
    visibility: &str,
    tr: impl Fn(&str) -> String,
    format: impl Fn(&str, &str) -> String,
) -> RequestDisplay {
    match status {
        HandoffRequestStatus::Pending if visibility == "local" => RequestDisplay::Pending,
        HandoffRequestStatus::Pending | HandoffRequestStatus::Unknown => {
            RequestDisplay::PendingElsewhere
        }
        HandoffRequestStatus::Accepted => RequestDisplay::Answered {
            accepted: true,
            label: match accepted_label {
                Some(machine) => format("Accepted for {machine}", machine),
                None => tr("Accepted"),
            },
        },
        HandoffRequestStatus::Declined => RequestDisplay::Answered {
            accepted: false,
            label: tr("Declined"),
        },
        HandoffRequestStatus::Cancelled => RequestDisplay::Answered {
            accepted: false,
            label: tr("Closed"),
        },
    }
}

/// The server's own sentence for a refused move, which says why and what to do.
fn failure_text(err: &ClientError) -> Option<String> {
    match err {
        ClientError::Rpc { message, error } => error
            .as_ref()
            .and_then(|e| e["message"].as_str())
            .map(str::to_owned)
            .or_else(|| (!message.is_empty()).then(|| message.clone())),
        _ => None,
    }
}

impl P0App {
    /// The web's `canMoveThreadsAtom`: the environment offers links and the Linked environments
    /// setting is on. The session this app signs in with holds every permission.
    pub(crate) fn can_move_threads_in(&self, env: &EnvKey) -> bool {
        let offers = self
            .bridge
            .server_config_for(env)
            .is_some_and(|c| c.environment.capabilities["peerLinks"].as_bool() == Some(true));
        offers
            && self
                .bridge
                .server_settings_for(env)
                .is_some_and(|s| s["linkedEnvironmentsEnabled"].as_bool() == Some(true))
    }

    /// Whether the thread menu offers the move: nothing under way, and not while a turn runs
    /// (the server refuses one).
    pub(crate) fn can_continue_elsewhere(&self, env: &EnvKey, thread: &ThreadShell) -> bool {
        self.can_move_threads_in(env) && can_start_handoff(thread.handoff.as_ref())
    }

    pub(crate) fn open_handoff_dialog(
        &mut self,
        env: EnvKey,
        thread_id: String,
        request: Option<(String, Option<String>)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.palette = None;
        let (turn_item_id, preferred) = match request {
            Some((id, preferred)) => (Some(id), preferred),
            None => (None, None),
        };
        self.dialog = Some(Dialog::Handoff(Box::new(HandoffDialog {
            env: env.clone(),
            thread_id: thread_id.clone(),
            turn_item_id,
            targets: Targets::Loading,
            picked: None,
            project: None,
        })));
        window.focus(&self.focus, cx);
        let asked = self.bridge.call_in(&env, {
            let thread_id = thread_id.clone();
            move |client| async move { client.thread_handoff_options(&thread_id).await }
        });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                let failure = match &result {
                    Err(err) => Some(
                        failure_text(err)
                            .unwrap_or_else(|| this.tr("Could not ask the linked machines.")),
                    ),
                    Ok(_) => None,
                };
                let Some(Dialog::Handoff(dialog)) = &mut this.dialog else {
                    return;
                };
                if dialog.env != env || dialog.thread_id != thread_id {
                    return;
                }
                dialog.targets = match (result, failure) {
                    (Ok(found), _) => {
                        dialog.picked =
                            default_handoff_target(&found.options, preferred.as_deref())
                                .map(|o| o.environment_id.clone());
                        Targets::Ready(found.options)
                    }
                    (Err(_), failure) => Targets::Failed(failure.unwrap_or_default()),
                };
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn chosen_option(dialog: &HandoffDialog) -> Option<&HandoffOption> {
        let Targets::Ready(options) = &dialog.targets else {
            return None;
        };
        let picked = dialog.picked.as_deref()?;
        options.iter().find(|o| o.environment_id == picked)
    }

    fn start_handoff(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Dialog::Handoff(dialog)) = &self.dialog else {
            return;
        };
        let Some(chosen) = Self::chosen_option(dialog) else {
            return;
        };
        if chosen.project_selection_required && dialog.project.is_none() {
            return;
        }
        let (env, thread_id) = (dialog.env.clone(), dialog.thread_id.clone());
        let target = chosen.environment_id.clone();
        let machine = chosen.label.clone();
        let project = dialog.project.clone();
        let turn_item_id = dialog.turn_item_id.clone();
        // The move outlasts the dialog: the thread's own notice shows how it goes.
        self.close_dialog(window, cx);
        let started = self.bridge.call_in(&env, {
            let (thread_id, target) = (thread_id.clone(), target.clone());
            move |client| async move {
                client
                    .thread_handoff_start(
                        &thread_id,
                        &target,
                        project.as_deref(),
                        turn_item_id.as_deref(),
                    )
                    .await
            }
        });
        cx.spawn(async move |this, cx| {
            let result = started.await;
            let adopt = match &result {
                Ok(ThreadHandoff::Departed {
                    environment_id,
                    thread_id,
                    ..
                }) => Some((environment_id.clone(), thread_id.clone())),
                _ => None,
            };
            // The user who moved the thread makes it theirs where it landed, when this app has
            // its own connection there. Otherwise the thread offers that itself once opened.
            let adopted = this
                .update(cx, |this, _| {
                    let (id, moved) = adopt?;
                    Some(this.bridge.call_in(&EnvKey::Remote(EnvironmentId::new(id)), {
                        move |client| async move { client.thread_handoff_adopt(&moved).await }
                    }))
                })
                .ok()
                .flatten();
            if let Some(adopted) = adopted {
                let _ = adopted.await;
            }
            if let Err(err) = result {
                let _ = this.update(cx, |this, cx| {
                    let title = this.i18n.tr_format(
                        "Could not move the thread to {machine}",
                        &[("machine", &machine)],
                    );
                    let notice = match failure_text(&err) {
                        Some(why) => format!("{title}: {why}"),
                        None => title,
                    };
                    this.bridge.set_notice(notice);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Cancels a move waiting on its turn, or (with `turn_item_id`) declines an agent's request.
    pub(crate) fn cancel_handoff(
        &mut self,
        env: EnvKey,
        thread_id: String,
        turn_item_id: Option<String>,
        failure: &'static str,
        cx: &mut Context<Self>,
    ) {
        let key = format!("{thread_id}:{}", turn_item_id.as_deref().unwrap_or(""));
        if !self.handoff.busy.insert(key.clone()) {
            return;
        }
        let asked = self.bridge.call_in(&env, {
            move |client| async move {
                client
                    .thread_handoff_cancel(&thread_id, turn_item_id.as_deref())
                    .await
            }
        });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                this.handoff.busy.remove(&key);
                if let Err(err) = result {
                    let title = this.tr(failure);
                    this.bridge.set_notice(match failure_text(&err) {
                        Some(why) => format!("{title}: {why}"),
                        None => title,
                    });
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn adopt_thread(&mut self, env: EnvKey, thread_id: String, cx: &mut Context<Self>) {
        let key = format!("{thread_id}:adopt");
        if !self.handoff.busy.insert(key.clone()) {
            return;
        }
        let asked = self.bridge.call_in(&env, {
            move |client| async move { client.thread_handoff_adopt(&thread_id).await }
        });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                this.handoff.busy.remove(&key);
                if let Err(err) = result {
                    let title = this.tr("Could not make it a normal thread");
                    this.bridge.set_notice(match failure_text(&err) {
                        Some(why) => format!("{title}: {why}"),
                        None => title,
                    });
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Why the composer takes no message while a thread moves away (`threadHandoffSendBlockReason`).
    pub(crate) fn handoff_send_block(&self) -> Option<String> {
        let thread = self
            .selected_shell()
            .thread_by_id(self.selected_thread_id()?)?;
        let handoff = thread.handoff.as_ref().filter(|h| h.closes_composer())?;
        let machine = [("machine", handoff.label())];
        Some(match handoff {
            ThreadHandoff::Departing { .. } => self.i18n.tr_format("Moving to {machine}", &machine),
            _ => self.i18n.tr_format("Continues on {machine}", &machine),
        })
    }

    fn banner_card(&self, palette: &AppPalette, error: bool) -> gpui_kit::Div {
        let tint = if error { palette.error } else { palette.info };
        div()
            .w_full()
            .flex()
            .items_center()
            .gap(px(12.0))
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(tokens::RADIUS_XL))
            .bg(palette.card)
            .border_1()
            .border_color(tint.opacity(0.35))
            .text_size(px(tokens::TEXT_SM.size))
    }

    /// The notice for the open thread's move: waiting (with a way to keep it here), under way,
    /// moved (with a way to open it there), failed (with a way to try again), or moved here over
    /// a limited link (with a way to take it over).
    pub(crate) fn render_handoff_banner(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let env = self.selected_env.clone();
        let thread = self
            .selected_shell()
            .thread_by_id(self.selected_thread_id()?)?
            .clone();
        let id = thread.id.clone();
        let can_move = self.can_move_threads_in(&env);
        let named =
            |english: &str, machine: &str| self.i18n.tr_format(english, &[("machine", machine)]);

        let Some(handoff) = thread.handoff.clone() else {
            if !awaits_adoption(&thread.id, thread.link_origin.as_ref()) {
                return None;
            }
            let origin = thread
                .link_origin
                .as_ref()
                .map(|o| o.label.clone())
                .unwrap_or_default();
            let busy = self.handoff.busy.contains(&format!("{id}:adopt"));
            let (adopt_env, adopt_id) = (env.clone(), id.clone());
            let card = self
                .banner_card(palette, false)
                .child(ui::icon("monitor-up", 16.0, palette.info))
                .child(self.banner_text(
                    palette,
                    self.tr("This thread was moved here over a limited link"),
                    Some(self.i18n.tr_format(
                        "Its agent can change only what {origin} started here and cannot use this machine's links, until you make it a normal thread.",
                        &[("origin", &origin)],
                    )),
                ))
                .child(
                    ui::button(
                        palette,
                        "handoff-adopt",
                        self.text("Make it a normal thread"),
                    )
                    .disabled(busy)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.adopt_thread(adopt_env.clone(), adopt_id.clone(), cx)
                    })),
                );
            return Some(self.banner_row(card));
        };

        let machine = handoff.label().to_owned();
        let card = match &handoff {
            ThreadHandoff::Pending { .. } => {
                let busy = self.handoff.busy.contains(&format!("{id}:"));
                let (cancel_env, cancel_id) = (env.clone(), id.clone());
                self.banner_card(palette, false)
                    .child(ui::icon("monitor-up", 16.0, palette.info))
                    .child(self.banner_text(
                        palette,
                        named("Moving to {machine} when this turn ends", &machine),
                        Some(self.tr("Sending a message keeps it here instead.")),
                    ))
                    .child(
                        ui::button(palette, "handoff-keep", self.text("Keep it here"))
                            .disabled(busy || !can_move)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.cancel_handoff(
                                    cancel_env.clone(),
                                    cancel_id.clone(),
                                    None,
                                    "Could not cancel the move",
                                    cx,
                                )
                            })),
                    )
            }
            ThreadHandoff::Departing { .. } => self
                .banner_card(palette, false)
                .child(ui::icon("monitor-up", 16.0, palette.info))
                .child(self.banner_text(palette, named("Moving to {machine}…", &machine), None)),
            ThreadHandoff::Departed {
                environment_id,
                thread_id,
                ..
            } => {
                let resolved = self.resolve_remote_thread(environment_id, thread_id);
                let title = thread.title.clone();
                let mut card = self
                    .banner_card(palette, false)
                    .child(ui::icon("monitor-up", 16.0, palette.info))
                    .child(self.banner_text(
                        palette,
                        named("This thread continues on {machine}", &machine),
                        Some(self.tr("This copy is read-only.")),
                    ));
                if let Some(resolved) = resolved {
                    card = card.child(
                        Button::new("handoff-open")
                            .label(named("Open on {machine}", &machine))
                            .h(px(28.0))
                            .outline()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_resolved(resolved.clone(), Some(title.clone()), cx)
                            })),
                    );
                }
                card
            }
            ThreadHandoff::Failed { last_error, .. } => {
                if self.handoff.dismissed.contains(handoff.handoff_id()) {
                    return None;
                }
                let (retry_env, retry_id) = (env.clone(), id.clone());
                let dismissed = handoff.handoff_id().to_owned();
                let mut card = self
                    .banner_card(palette, true)
                    .child(ui::icon("triangle-alert", 16.0, palette.error))
                    .child(self.banner_text(
                        palette,
                        named("Could not move to {machine}", &machine),
                        Some(last_error.clone()),
                    ));
                if can_move {
                    card = card.child(
                        ui::button(palette, "handoff-retry", self.text("Try again")).on_click(
                            cx.listener(move |this, _, window, cx| {
                                this.open_handoff_dialog(
                                    retry_env.clone(),
                                    retry_id.clone(),
                                    None,
                                    window,
                                    cx,
                                )
                            }),
                        ),
                    );
                }
                card.child(
                    ui::button(palette, "handoff-dismiss", self.text("Dismiss")).on_click(
                        cx.listener(move |this, _, _, cx| {
                            this.handoff.dismissed.insert(dismissed.clone());
                            cx.notify();
                        }),
                    ),
                )
            }
            ThreadHandoff::Unknown => return None,
        };
        Some(self.banner_row(card))
    }

    fn banner_row(&self, card: gpui_kit::Div) -> AnyElement {
        div()
            .px(px(16.0))
            .pb(px(8.0))
            .child(card)
            .into_any_element()
    }

    fn banner_text(
        &self,
        palette: &AppPalette,
        title: String,
        description: Option<String>,
    ) -> gpui_kit::Div {
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.foreground)
                    .child(SharedString::from(title)),
            )
            .children(description.map(|text| {
                ui::text_xs(div())
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(text))
            }))
    }

    /// An agent's ask to move its thread: the user picks the machine and moves it, or declines.
    pub(crate) fn render_handoff_request(
        &mut self,
        row: &ProjectedTurnItem,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let TurnItem::HandoffRequest {
            id,
            thread_id,
            environment_id,
            handoff_status,
            accepted_label,
            ..
        } = &row.item
        else {
            return div().into_any_element();
        };
        let display = request_display(
            *handoff_status,
            accepted_label.as_deref(),
            &row.visibility,
            |s| self.tr(s),
            |s, machine| self.i18n.tr_format(s, &[("machine", machine)]),
        );
        let env = self.selected_env.clone();
        let read_only = self.reading_linked();
        let head = div()
            .font_weight(FontWeight::MEDIUM)
            .text_color(palette.foreground)
            .child(self.text("Move this thread"));
        let frame = div()
            .w_full()
            .p(px(16.0))
            .rounded(px(tokens::RADIUS_XL))
            .bg(palette.card)
            .border_1()
            .border_color(palette.border.opacity(0.6))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .text_size(px(tokens::TEXT_SM.size));
        let status = |text: String| {
            ui::text_xs(div())
                .text_color(palette.muted_foreground)
                .child(SharedString::from(text))
        };
        match display {
            RequestDisplay::PendingElsewhere => frame
                .child(head)
                .child(status(self.tr("Waiting in the original thread")))
                .into_any_element(),
            RequestDisplay::Answered { label, .. } => {
                frame.child(head).child(status(label)).into_any_element()
            }
            RequestDisplay::Pending => {
                let (item_id, source_thread) = (id.clone(), thread_id.clone());
                let suggestion = environment_id.clone();
                let can_move = self.can_move_threads_in(&env) && !read_only;
                let busy = self
                    .handoff
                    .busy
                    .contains(&format!("{source_thread}:{item_id}"));
                let (decline_env, decline_thread, decline_item) =
                    (env.clone(), source_thread.clone(), item_id.clone());
                frame
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(palette.foreground)
                                    .child(self.text("Move this thread to another machine?")),
                            )
                            .child(ui::text_xs(div()).text_color(palette.muted_foreground).child(
                                self.text("It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only."),
                            )),
                    )
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap(px(8.0))
                            .child(
                                ui::button(
                                    palette,
                                    SharedString::from(format!("handoff-decline-{item_id}")),
                                    self.text("Not now"),
                                )
                                .disabled(busy || !can_move)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.cancel_handoff(
                                        decline_env.clone(),
                                        decline_thread.clone(),
                                        Some(decline_item.clone()),
                                        "Could not close the request",
                                        cx,
                                    )
                                })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("handoff-pick-{item_id}")))
                                    .label(self.text("Choose a machine"))
                                    .h(px(28.0))
                                    .primary()
                                    .disabled(busy || !can_move)
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.open_handoff_dialog(
                                            env.clone(),
                                            source_thread.clone(),
                                            Some((item_id.clone(), suggestion.clone())),
                                            window,
                                            cx,
                                        )
                                    })),
                            ),
                    )
                    .into_any_element()
            }
        }
    }

    pub(super) fn render_handoff_dialog(
        &self,
        dialog: &HandoffDialog,
        interactive: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut card = dialog_card(palette, 512.0, self.motion.dialog)
            .child(
                div()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.text("Continue on another machine")),
            )
            .child(ui::text_sm(div()).text_color(palette.muted_foreground).child(self.text(
                "The thread moves with its conversation and its code, including commits you have not pushed and uncommitted changes. This copy becomes read-only.",
            )));
        match &dialog.targets {
            Targets::Loading => {
                card = card.child(
                    ui::text_sm(div())
                        .text_color(palette.muted_foreground)
                        .child(self.text("Asking linked machines…")),
                );
            }
            Targets::Failed(message) => {
                card = card.child(ui::note(palette, message.clone()).text_color(palette.error));
            }
            Targets::Ready(options) if options.is_empty() => {
                card = card
                    .child(
                        ui::text_sm(div())
                            .text_color(palette.muted_foreground)
                            .child(self.text("This machine has no linked machines.")),
                    )
                    .child(
                        ui::button(palette, "handoff-link", self.text("Link one in Settings"))
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.close_dialog(window, cx);
                                this.open_settings("/settings/connections", cx);
                            })),
                    );
            }
            Targets::Ready(options) => {
                let mut list = div().flex().flex_col().gap(px(10.0));
                for option in options {
                    let selected = dialog.picked.as_deref() == Some(option.environment_id.as_str());
                    let movable = option.movable();
                    let target = option.environment_id.clone();
                    let mut row = div()
                        .id(SharedString::from(format!("handoff-option-{target}")))
                        .flex()
                        .items_start()
                        .gap(px(10.0))
                        .when(!movable, |d| d.opacity(0.6))
                        .when(movable, |d| d.cursor_pointer())
                        .child(crate::cards::option_mark(false, selected, palette))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(2.0))
                                .min_w_0()
                                .child(
                                    ui::text_sm(div())
                                        .font_weight(FontWeight::MEDIUM)
                                        .child(SharedString::from(option.label.clone())),
                                )
                                .children(option.reason.clone().map(|reason| {
                                    ui::text_xs(div())
                                        .text_color(palette.muted_foreground)
                                        .child(SharedString::from(reason))
                                })),
                        );
                    if movable {
                        row = row.on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(Dialog::Handoff(dialog)) = &mut this.dialog {
                                dialog.picked = Some(target.clone());
                                dialog.project = None;
                                cx.notify();
                            }
                        }));
                    }
                    list = list.child(row);
                }
                card = card.child(list);
                if let Some(chosen) = Self::chosen_option(dialog)
                    .filter(|o| o.project_selection_required && !o.project_choices.is_empty())
                {
                    let mut projects = div().flex().flex_col().gap(px(8.0)).child(
                        ui::text_xs(div())
                            .text_color(palette.muted_foreground)
                            .child(self.text("Project on that machine")),
                    );
                    for project in &chosen.project_choices {
                        let selected = dialog.project.as_deref() == Some(project.id.as_str());
                        let id = project.id.clone();
                        projects = projects.child(
                            div()
                                .id(SharedString::from(format!("handoff-project-{id}")))
                                .flex()
                                .items_start()
                                .gap(px(10.0))
                                .cursor_pointer()
                                .child(crate::cards::option_mark(false, selected, palette))
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .min_w_0()
                                        .child(
                                            ui::text_sm(div())
                                                .font_weight(FontWeight::MEDIUM)
                                                .child(SharedString::from(project.title.clone())),
                                        )
                                        .child(
                                            ui::text_xs(div())
                                                .text_color(palette.muted_foreground)
                                                .font_family(crate::theme::mono_family())
                                                .child(SharedString::from(
                                                    project.workspace_root.clone(),
                                                )),
                                        ),
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if let Some(Dialog::Handoff(dialog)) = &mut this.dialog {
                                        dialog.project = Some(id.clone());
                                        cx.notify();
                                    }
                                })),
                        );
                    }
                    card = card.child(projects);
                } else if let Some(reason) = Self::chosen_option(dialog).and_then(|o| {
                    (o.reason.is_some() && !o.project_selection_required).then(|| o.reason.clone())
                }) {
                    card = card.child(ui::note(palette, reason.unwrap_or_default()));
                }
            }
        }
        let chosen = Self::chosen_option(dialog);
        let ready =
            chosen.is_some_and(|o| !o.project_selection_required || dialog.project.is_some());
        let label = match chosen {
            Some(option) => self
                .i18n
                .tr_format("Move to {machine}", &[("machine", &option.label)]),
            None => self.tr("Move thread"),
        };
        card = card.child(
            div()
                .flex()
                .justify_end()
                .gap(px(8.0))
                .child(
                    ui::button(palette, "handoff-cancel", self.text("Cancel"))
                        .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
                )
                .child(
                    Button::new("handoff-start")
                        .label(SharedString::from(label))
                        .h(px(28.0))
                        .primary()
                        .disabled(!ready)
                        .on_click(
                            cx.listener(|this, _, window, cx| this.start_handoff(window, cx)),
                        ),
                ),
        );
        self.dialog_overlay(card, interactive, palette, cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn display(
        status: HandoffRequestStatus,
        label: Option<&str>,
        visibility: &str,
    ) -> RequestDisplay {
        request_display(status, label, visibility, str::to_owned, |s, machine| {
            s.replace("{machine}", machine)
        })
    }

    #[test]
    fn a_request_is_answerable_only_in_the_thread_that_asked() {
        use HandoffRequestStatus::*;
        assert_eq!(display(Pending, None, "local"), RequestDisplay::Pending);
        assert_eq!(
            display(Pending, None, "inherited"),
            RequestDisplay::PendingElsewhere
        );
        assert_eq!(
            display(Accepted, Some("VPS"), "local"),
            RequestDisplay::Answered {
                accepted: true,
                label: "Accepted for VPS".into()
            }
        );
        assert_eq!(
            display(Accepted, None, "local"),
            RequestDisplay::Answered {
                accepted: true,
                label: "Accepted".into()
            }
        );
        assert_eq!(
            display(Declined, None, "inherited"),
            RequestDisplay::Answered {
                accepted: false,
                label: "Declined".into()
            }
        );
        assert_eq!(
            display(Cancelled, None, "local"),
            RequestDisplay::Answered {
                accepted: false,
                label: "Closed".into()
            }
        );
    }
}
