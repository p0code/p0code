//! Going back in a thread (`useTimelineRewind` in the web app): take a message back to edit it,
//! drop it and everything after it, or fork a new thread from an answer.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, ParentElement as _, Styled as _, Task, Window, div, px,
};
use p0_client::{ClientError, EnvKey};
use p0_protocol::checkpoint::{Checkpoint, CheckpointPlace};
use p0_protocol::{
    ChatAttachment, ForkPoint, OrchestrationCommand, ProjectedTurnItem, ThreadProjection,
    ThreadStatus, TurnItem, TurnItemStatus,
};
use p0_theme as tokens;
use uuid::Uuid;

use super::hero::dialog_card;
use super::threads::{Dialog, Outcome};
use super::toasts::{Kind, Spec};
use super::{ComposerKey, P0App};
use crate::attachments::{map_context_references, strip_attachment_only_prompt};
use crate::settings::ui;
use crate::theme::AppPalette;

/// `PROVIDER_SEND_TURN_MAX_ATTACHMENTS`.
const MAX_ATTACHMENTS: usize = 100;
/// How long the web waits for the thread to show the rewind.
const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RewindIntent {
    /// The prompt goes back to the composer.
    Edit,
    /// The prompt goes with the rest.
    Rollback,
}

#[derive(Clone)]
pub(crate) struct RewindDialog {
    env: EnvKey,
    thread_id: String,
    item_id: String,
    turn_count: u64,
    intent: RewindIntent,
}

struct Prompt {
    text: String,
    files: Vec<(ChatAttachment, Vec<u8>)>,
}

/// A rewind on its way. The server first accepts it, then the thread changes.
struct Rewinding {
    env: EnvKey,
    thread_id: String,
    command_id: String,
    before: Before,
    accepted: bool,
    prompt: Option<Prompt>,
    _timeout: Task<()>,
}

/// What `waitForRevertedMessage` compares the thread with.
#[derive(Debug, Clone, PartialEq)]
struct Before {
    turn_count: u64,
    /// The last run that goes; the server rolls all of them back at once.
    witness: String,
    provider_thread: Option<String>,
    provider_instance: Option<String>,
    first_run_ordinal: Option<u64>,
    provider_threads: HashSet<String>,
}

#[derive(Default)]
pub(crate) struct RewindUi {
    /// The turn count to go back to, by the item id of the user message that would go.
    targets: HashMap<String, u64>,
    /// At most one for each thread.
    active: Vec<Rewinding>,
    /// The answer a fork was asked from.
    forking: Option<String>,
}

/// `findRevertCheckpoint`: the thread's own checkpoint that closes `turn_count` turns.
fn revert_checkpoint(
    proj: &ThreadProjection,
    turn_count: u64,
) -> Option<(&Checkpoint, &CheckpointPlace)> {
    proj.checkpoints.placed().rev().find(|(c, place)| {
        !proj
            .checkpoint_scopes
            .iter()
            .any(|s| s.id == place.scope_id && s.repository_path.is_some())
            && c.status != "stale"
            && match c.app_run_ordinal {
                Some(ordinal) => ordinal == turn_count,
                None => {
                    place.ordinal_within_scope == turn_count
                        && (turn_count == 0 || place.conversation_only)
                }
            }
    })
}

/// `deriveAvailableRevertTurnCounts`: the runs whose end the live agent session can return to,
/// or `None` when it can return to none, not even the start.
fn available_turn_counts(proj: &ThreadProjection) -> Option<HashMap<&str, u64>> {
    let active = proj.thread.active_provider_thread_id.as_ref()?;
    let provider_thread = proj.provider_threads.iter().find(|t| &t.id == active)?;
    if provider_thread.provider_session_id.is_none()
        || provider_thread.provider_instance_id != proj.thread.model_selection.instance_id
    {
        return None;
    }
    let captured: HashSet<&str> = proj
        .checkpoints
        .iter()
        .filter(|c| c.app_run_ordinal.is_some() && c.status != "stale")
        .filter_map(|c| c.run_id.as_deref())
        .collect();
    let mut available = HashMap::new();
    for run in &proj.runs {
        let Some(attempt) = run.active_attempt_id.as_deref() else {
            continue;
        };
        if !captured.contains(run.id.as_str()) {
            continue;
        }
        let turn = proj
            .provider_turns
            .iter()
            .filter(|t| t.run_attempt_id.as_deref() == Some(attempt))
            .max_by_key(|t| t.ordinal)
            .or_else(|| {
                let named = proj.attempts.iter().find(|a| a.id == attempt)?;
                let turn = named.provider_turn_id.as_ref()?;
                proj.provider_turns.iter().find(|t| &t.id == turn)
            });
        // A file checkpoint alone cannot take the agent's own conversation back.
        if turn.is_some_and(|t| t.provider_thread_id == provider_thread.id) {
            available.insert(run.id.as_str(), run.ordinal);
        }
    }
    Some(available)
}

/// `deriveRevertTurnCountByUserMessageId`, by item id. `whole` says the thread's first turn is
/// loaded, so the first message seen is the thread's first.
fn rewind_targets(proj: &ThreadProjection, whole: bool) -> HashMap<String, u64> {
    let Some(available) = available_turn_counts(proj) else {
        return HashMap::new();
    };
    let start = (whole && revert_checkpoint(proj, 0).is_some()).then_some(0);
    let unsettled = super::queue::active_run(proj).map(|run| run.id.as_str());
    let mut by_run: HashMap<&str, Option<u64>> = HashMap::new();
    let mut previous: Option<&str> = None;
    let mut targets = HashMap::new();
    for row in &proj.visible_turn_items {
        // Turns from before a fork belong to the thread it came from.
        if row.visibility == "inherited"
            || !matches!(
                row.item,
                TurnItem::UserMessage { .. }
                    | TurnItem::AssistantMessage { .. }
                    | TurnItem::Notification { .. }
            )
        {
            continue;
        }
        let Some(run) = crate::timeline::run_id(&row.item) else {
            continue;
        };
        let target = *by_run.entry(run).or_insert_with(|| {
            let target = match previous {
                Some(before) => available.get(before).copied(),
                None => start,
            };
            previous = Some(run);
            target
        });
        if let TurnItem::UserMessage { input_intent, .. } = &row.item
            && matches!(input_intent.as_str(), "turn_start" | "queued_turn")
            && unsettled != Some(run)
            && let Some(target) = target
        {
            targets.insert(row.source_item_id.clone(), target);
        }
    }
    targets
}

fn before_rewind(proj: &ThreadProjection, turn_count: u64) -> Option<Before> {
    let witness = proj
        .runs
        .iter()
        .filter(|run| {
            run.ordinal > turn_count
                && matches!(
                    run.status,
                    ThreadStatus::Completed
                        | ThreadStatus::Interrupted
                        | ThreadStatus::Failed
                        | ThreadStatus::Cancelled
                )
        })
        .max_by_key(|run| run.ordinal)?;
    let id = proj.thread.active_provider_thread_id.clone();
    let thread = proj
        .provider_threads
        .iter()
        .find(|t| Some(&t.id) == id.as_ref());
    Some(Before {
        turn_count,
        witness: witness.id.clone(),
        provider_instance: thread.map(|t| t.provider_instance_id.clone()),
        first_run_ordinal: thread.and_then(|t| t.first_run_ordinal),
        provider_thread: id,
        provider_threads: proj.provider_threads.iter().map(|t| t.id.clone()).collect(),
    })
}

/// Whether both the agent's conversation and the thread are where the rewind takes them.
fn has_rewound(proj: &ThreadProjection, before: &Before) -> bool {
    let turns = before.turn_count;
    let last = (turns > 0).then_some(turns);
    // Going back to where a session started can give the thread a new one.
    let may_restart = turns == 0 || before.first_run_ordinal == Some(turns + 1);
    proj.runs
        .iter()
        .any(|run| run.id == before.witness && run.status == ThreadStatus::RolledBack)
        && proj.provider_threads.iter().any(|t| {
            t.last_run_ordinal == last
                && (Some(&t.id) == before.provider_thread.as_ref()
                    || (may_restart
                        && t.owner_node_id.is_none()
                        && t.app_thread_id.as_ref() == Some(&proj.thread.id)
                        && Some(&t.provider_instance_id) == before.provider_instance.as_ref()
                        && !before.provider_threads.contains(&t.id)))
        })
}

/// `canForkProjectedAssistantItem`: the answer's run, when a thread can start from it.
fn fork_run<'a>(proj: &ThreadProjection, row: &'a ProjectedTurnItem) -> Option<&'a str> {
    let TurnItem::AssistantMessage {
        run_id: Some(run),
        status: TurnItemStatus::Completed,
        ..
    } = &row.item
    else {
        return None;
    };
    let session = proj
        .runs
        .iter()
        .find(|r| &r.id == run)
        .and_then(|r| r.provider_thread_id.as_ref())
        .and_then(|id| proj.provider_threads.iter().find(|t| &t.id == id))
        .and_then(|t| t.provider_session_id.as_ref())
        .and_then(|id| proj.provider_sessions.iter().find(|s| &s.id == id));
    // An older answer can outlive its session's record; the server then hands the text over.
    let able = session.is_none_or(|s| {
        let c = &s.capabilities;
        (c.threads.can_fork_thread
            && c.threads.can_fork_from_turn
            && c.identity.native_thread_ids == "strong")
            || c.context.supports_full_thread_handoff
    });
    able.then_some(run.as_str())
}

impl P0App {
    /// Works out which messages can be taken back. A running turn blocks that, so it costs
    /// nothing while an answer streams.
    pub(crate) fn sync_rewind_targets(&mut self, switched: bool) {
        if switched {
            self.rewind.targets.clear();
        } else if self.thread.active_run().is_some() {
            return;
        }
        let Some(proj) = self
            .thread
            .projection
            .as_ref()
            .filter(|_| !self.reading_linked())
        else {
            self.rewind.targets.clear();
            return;
        };
        let instance = super::queue::active_run(proj)
            .or(proj.runs.last())
            .map_or(&proj.thread.model_selection.instance_id, |run| {
                &run.provider_instance_id
            });
        let supported = self
            .bridge
            .server_config_for(&self.selected_env)
            .and_then(|config| {
                let known = config
                    .providers
                    .iter()
                    .find(|p| &p.instance_id == instance)?;
                Some(known.supports_conversation_rollback != Some(false))
            })
            .unwrap_or(false);
        let targets = if supported {
            rewind_targets(proj, self.thread.history_cursor.is_none())
        } else {
            HashMap::new()
        };
        self.rewind.targets = targets;
    }

    pub(crate) fn rewind_target(&self, item_id: &str) -> Option<u64> {
        self.rewind.targets.get(item_id).copied()
    }

    /// A turn is running or a rewind is on its way, so the thread cannot go back now.
    pub(crate) fn rewind_blocked(&self) -> bool {
        self.thread.active_run().is_some() || self.rewinding_here() || self.is_launching()
    }

    fn is_rewind_here(&self, r: &Rewinding) -> bool {
        r.env == self.selected_env && self.selected_thread_id.as_ref() == Some(&r.thread_id)
    }

    /// Gives up on a rewind that took too long. One whose thread is not open cannot be seen to
    /// finish, so it waits with its prompt until the user is back.
    fn expire_rewind(&mut self, command_id: &str, cx: &mut Context<Self>) -> bool {
        let Some(active) = self
            .rewind
            .active
            .iter()
            .find(|r| r.command_id == command_id)
        else {
            return true;
        };
        let open = self.is_rewind_here(active)
            && self
                .thread
                .projection
                .as_ref()
                .is_some_and(|p| p.thread.id == active.thread_id);
        if active.accepted && !open {
            return false;
        }
        let message = self.tr("Timed out waiting for the thread to rewind.");
        self.fail_rewind(command_id, message, cx);
        true
    }

    pub(crate) fn rewinding_here(&self) -> bool {
        self.rewind.active.iter().any(|r| self.is_rewind_here(r))
    }

    pub(crate) fn open_rewind(
        &mut self,
        item_id: String,
        intent: RewindIntent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.rewind_blocked() {
            return;
        }
        let (Some(turn_count), Some(thread_id)) = (
            self.rewind_target(&item_id),
            self.selected_thread_id.clone(),
        ) else {
            return;
        };
        self.palette = None;
        self.dialog = Some(Dialog::Rewind(RewindDialog {
            env: self.selected_env.clone(),
            thread_id,
            item_id,
            turn_count,
            intent,
        }));
        window.focus(&self.focus, cx);
        cx.notify();
    }

    /// Whether the dialog may offer files: only a thread in its own worktree with a snapshot.
    fn can_restore_files(&self, dialog: &RewindDialog) -> bool {
        self.thread.projection.as_ref().is_some_and(|proj| {
            proj.thread.id == dialog.thread_id
                && proj.thread.worktree_path.is_some()
                && revert_checkpoint(proj, dialog.turn_count)
                    .is_some_and(|(c, place)| c.status == "ready" && !place.conversation_only)
        })
    }

    pub(super) fn render_rewind_dialog(
        &self,
        dialog: &RewindDialog,
        interactive: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let files = self.can_restore_files(dialog);
        let edit = dialog.intent == RewindIntent::Edit;
        let body = if edit {
            self.tr("Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert files too” also undoes your own edits.")
        } else {
            format!(
                "{} {}",
                self.tr("This message and every message and reply after it are removed from the chat. Use Edit from here if you want to keep this prompt in the composer."),
                self.tr(if files {
                    "“Roll back files too” discards file edits since this message, including your own."
                } else {
                    "Files can’t be rolled back here, so they stay as they are."
                })
            )
        };
        let mut buttons = div().flex().flex_wrap().justify_end().gap(px(8.0)).child(
            ui::button(palette, "rewind-cancel", self.tr("Cancel"))
                .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
        );
        // As on the web, an edit always names the choice its text explains.
        if files || edit {
            let label = self.tr(if edit {
                "Revert files too"
            } else {
                "Roll back files too"
            });
            buttons = buttons.child(
                ui::button(palette, "rewind-files", label)
                    .danger()
                    .disabled(!files)
                    .on_click(
                        cx.listener(|this, _, window, cx| this.confirm_rewind(true, window, cx)),
                    ),
            );
        }
        let label = self.tr(if edit {
            "Revert and keep changes"
        } else {
            "Roll back chat only"
        });
        buttons =
            buttons.child(ui::button(palette, "rewind-chat", label).on_click(
                cx.listener(|this, _, window, cx| this.confirm_rewind(false, window, cx)),
            ));
        let card = dialog_card(palette, 480.0, self.motion.dialog)
            .child(
                div()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.tr(if edit {
                        "Edit from here?"
                    } else {
                        "Roll back to before this message?"
                    })),
            )
            .child(
                ui::text_sm(div())
                    .text_color(palette.muted_foreground)
                    .child(body),
            )
            .child(buttons);
        self.dialog_overlay(card, interactive, palette, cx)
    }

    fn rewind_error(&mut self, message: String, cx: &mut Context<Self>) {
        self.toast(Spec::new(Kind::Error, message), cx);
        cx.notify();
    }

    fn confirm_rewind(&mut self, restore_files: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Dialog::Rewind(dialog)) = &self.dialog else {
            return;
        };
        let dialog = dialog.clone();
        self.close_dialog(window, cx);
        if dialog.env != self.selected_env
            || self.selected_thread_id.as_ref() != Some(&dialog.thread_id)
        {
            return;
        }
        if self.rewind_blocked() {
            let message = self.tr("Interrupt the current turn before reverting checkpoints.");
            return self.rewind_error(message, cx);
        }
        let found = self.thread.projection.as_ref().and_then(|proj| {
            let (checkpoint, place) = revert_checkpoint(proj, dialog.turn_count)?;
            let before = before_rewind(proj, dialog.turn_count)?;
            let row = proj
                .visible_turn_items
                .iter()
                .find(|row| row.source_item_id == dialog.item_id)?;
            let TurnItem::UserMessage {
                text,
                attachments,
                context,
                ..
            } = &row.item
            else {
                return None;
            };
            let guest = context.as_ref().and_then(|c| c.guest.as_ref());
            let text = guest.map_or(strip_attachment_only_prompt(text), |g| g.text.as_str());
            Some((
                checkpoint.id.clone(),
                place.scope_id.clone(),
                before,
                rewound_prompt(text),
                attachments.clone(),
            ))
        });
        let Some((checkpoint_id, scope_id, before, text, attachments)) = found else {
            let message = self.tr("The thread has changed. Select a message to rewind again.");
            return self.rewind_error(message, cx);
        };
        let edit = dialog.intent == RewindIntent::Edit;
        // They go to the thread's own draft, which an open queued edit hides.
        let own = ComposerKey::Thread(dialog.env.clone(), dialog.thread_id.clone());
        if edit {
            self.open_tray(&own, cx);
        }
        let (busy, held) = self
            .attachment_tray_for(&own)
            .map_or((false, 0), |tray| (tray.blocks_send(), tray.ready().len()));
        if edit && busy {
            let message = self.tr("Wait for attachments to finish preparing before rewinding.");
            return self.rewind_error(message, cx);
        }
        if edit && held + attachments.len() > MAX_ATTACHMENTS {
            let message = self
                .tr("Make room for this message's attachments in the composer before rewinding.");
            return self.rewind_error(message, cx);
        }
        let command_id = Uuid::new_v4().to_string();
        let timeout = cx.spawn({
            let command_id = command_id.clone();
            async move |this, cx| {
                loop {
                    cx.background_executor().timer(TIMEOUT).await;
                    let ended = this.update(cx, |this, cx| this.expire_rewind(&command_id, cx));
                    if ended.unwrap_or(true) {
                        break;
                    }
                }
            }
        });
        self.rewind.active.push(Rewinding {
            env: dialog.env.clone(),
            thread_id: dialog.thread_id.clone(),
            command_id: command_id.clone(),
            before,
            accepted: false,
            prompt: None,
            _timeout: timeout,
        });
        let command = OrchestrationCommand::CheckpointRollback {
            command_id: command_id.clone(),
            thread_id: dialog.thread_id,
            scope_id,
            checkpoint_id,
            restore_files,
        };
        // The files are read first: a rewind that cannot give them back must not happen.
        let fetches: Vec<_> = attachments
            .into_iter()
            .filter(|_| edit)
            .map(|a| {
                let bytes = self.bridge.fetch_attachment_bytes(&dialog.env, a.clone());
                async move { bytes.await.map(|bytes| (a, bytes)) }
            })
            .collect();
        cx.spawn(async move |this, cx| {
            let mut files = Vec::with_capacity(fetches.len());
            let mut failure = None;
            for fetch in fetches {
                match fetch.await {
                    Ok(file) => files.push(file),
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                }
            }
            let _ = this.update(cx, |this, cx| {
                if let Some(error) = failure {
                    return this.fail_rewind(&command_id, error, cx);
                }
                let Some(active) = this
                    .rewind
                    .active
                    .iter_mut()
                    .find(|r| r.command_id == command_id)
                else {
                    return;
                };
                active.prompt = edit.then_some(Prompt { text, files });
                let outcomes = this.outcomes.clone();
                this.bridge
                    .command("Rewind", &dialog.env, command, move |result| {
                        outcomes
                            .lock()
                            .unwrap()
                            .push(Outcome::RewindAccepted(command_id, result));
                    });
            });
        })
        .detach();
        cx.notify();
    }

    fn fail_rewind(&mut self, command_id: &str, message: String, cx: &mut Context<Self>) {
        let before = self.rewind.active.len();
        self.rewind.active.retain(|r| r.command_id != command_id);
        if self.rewind.active.len() < before {
            self.rewind_error(message, cx);
        }
    }

    pub(super) fn rewind_accepted(
        &mut self,
        command_id: String,
        result: Result<(), ClientError>,
        cx: &mut Context<Self>,
    ) {
        match result {
            Ok(()) => {
                let mut sent = self.rewind.active.iter_mut();
                if let Some(active) = sent.find(|r| r.command_id == command_id) {
                    active.accepted = true;
                }
            }
            Err(error) => self.fail_rewind(&command_id, error.to_string(), cx),
        }
    }

    /// Finishes a rewind once its thread shows it. The user may be elsewhere until then.
    pub(super) fn sync_rewind(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(at) = self
            .rewind
            .active
            .iter()
            .position(|r| self.is_rewind_here(r))
        else {
            return;
        };
        let active = &self.rewind.active[at];
        let Some(proj) = self
            .thread
            .projection
            .as_ref()
            .filter(|p| p.thread.id == active.thread_id)
        else {
            return;
        };
        if let Some(failure) = &proj.thread.rollback_failure
            && failure.request_id == active.command_id
        {
            let (id, message) = (active.command_id.clone(), failure.message.clone());
            return self.fail_rewind(&id, message, cx);
        }
        if !active.accepted || !has_rewound(proj, &active.before) {
            return;
        }
        let unrestored = proj
            .thread
            .rollback_unrestored
            .as_ref()
            .filter(|u| u.request_id == active.command_id && !u.repositories.is_empty())
            .map(|u| u.repositories.join(", "));
        let done = self.rewind.active.remove(at);
        if let Some(repositories) = unrestored {
            let mut toast = Spec::new(Kind::Warning, self.tr("Some repositories were not rewound"));
            toast.description = Some(repositories);
            self.toast(toast, cx);
        }
        let Some(prompt) = done.prompt else {
            return;
        };
        self.sync_composer_draft(window, cx);
        // The thread's own draft, also while a queued message is open in the composer.
        let key = ComposerKey::Thread(done.env, done.thread_id);
        if !prompt.text.is_empty() {
            self.append_to_draft(&key, &prompt.text, window, cx);
        }
        for (attachment, bytes) in prompt.files {
            self.add_attachment_bytes(&key, &attachment, bytes, cx);
        }
        self.focus_composer(window, cx);
    }

    /// The run a new thread can start from, for the button under an answer.
    pub(crate) fn fork_source(&self, row: &ProjectedTurnItem) -> Option<String> {
        if self.reading_linked() {
            return None;
        }
        fork_run(self.thread.projection.as_ref()?, row).map(str::to_owned)
    }

    pub(crate) fn forking(&self, item_id: &str) -> bool {
        self.rewind.forking.as_deref() == Some(item_id)
    }

    pub(crate) fn fork_from(
        &mut self,
        item_id: String,
        source_thread_id: String,
        run_id: String,
        cx: &mut Context<Self>,
    ) {
        let Some(proj) = self
            .thread
            .projection
            .as_ref()
            .filter(|_| self.rewind.forking.is_none())
        else {
            return;
        };
        let title = self
            .i18n
            .tr_format("{title} fork", &[("title", &proj.thread.title)]);
        let target = Uuid::new_v4().to_string();
        let command = OrchestrationCommand::ThreadFork {
            created_by: "user".to_owned(),
            creation_source: "web".to_owned(),
            command_id: Uuid::new_v4().to_string(),
            source_thread_id,
            target_thread_id: target.clone(),
            source_point: ForkPoint::Run { run_id },
            title,
        };
        self.rewind.forking = Some(item_id);
        let (env, source) = (self.selected_env.clone(), proj.thread.id.clone());
        let outcomes = self.outcomes.clone();
        self.bridge
            .command("Fork", &self.selected_env, command, move |result| {
                outcomes.lock().unwrap().push(Outcome::Forked {
                    env,
                    source,
                    result: result.map(|()| target),
                });
            });
        cx.notify();
    }

    pub(super) fn forked(
        &mut self,
        env: EnvKey,
        source: &str,
        result: Result<String, ClientError>,
        cx: &mut Context<Self>,
    ) {
        self.rewind.forking = None;
        match result {
            // Only from the chat it was asked in: the user may have gone on to another.
            Ok(target) => {
                if self.view == super::View::Chat
                    && self.selected_env == env
                    && self.selected_thread_id.as_deref() == Some(source)
                {
                    self.open_thread_in(env, target, cx);
                }
            }
            Err(error) => {
                let mut toast = Spec::new(Kind::Error, self.tr("Failed to fork this response."));
                toast.description = Some(error.to_string());
                self.toast(toast, cx);
            }
        }
    }
}

/// A sent prompt as the composer takes it back: its files come back as attachments, and what
/// else it mentioned keeps its name.
fn rewound_prompt(text: &str) -> String {
    map_context_references(text, |kind, label| match kind {
        "image" | "file" => String::new(),
        _ => label.to_owned(),
    })
    .trim()
    .to_owned()
}

#[cfg(test)]
mod tests {
    use super::super::queue::tests::{projection, run};
    use super::*;
    use serde_json::{Value, json};

    fn user(run: &str, ordinal: u64, intent: &str) -> Value {
        json!({ "position": ordinal, "visibility": "local", "sourceThreadId": "t",
            "sourceItemId": format!("u-{run}-{ordinal}"),
            "item": { "type": "user_message", "id": format!("u-{run}-{ordinal}"), "threadId": "t",
                "runId": run, "ordinal": ordinal, "status": "completed", "messageId": "m",
                "text": "hi", "inputIntent": intent, "updatedAt": "2026-01-01T00:00:00.000Z" } })
    }

    fn checkpoint(run: Option<&str>, ordinal: u64, status: &str) -> Value {
        json!({ "id": format!("c{ordinal}"), "scopeId": "root", "runId": run,
            "appRunOrdinal": run.map(|_| ordinal), "ordinalWithinScope": ordinal,
            "status": status, "files": [], "capturedAt": "2026-01-01T00:00:00.000Z" })
    }

    fn turn(run: &str, thread: &str) -> Value {
        json!({ "id": format!("turn-{run}"), "providerThreadId": thread,
            "runAttemptId": format!("a-{run}"), "status": "completed" })
    }

    fn thread(statuses: [&str; 3], second_turn_in: &str) -> ThreadProjection {
        projection(json!({
            "runs": [
                run("r1", 1, statuses[0], json!({})),
                run("r2", 2, statuses[1], json!({})),
                run("r3", 3, statuses[2], json!({})),
            ],
            "providerTurns": [turn("r1", "pt"), turn("r2", second_turn_in), turn("r3", "pt")],
            "checkpointScopes": [{ "id": "root" }, { "id": "repo", "repositoryPath": "lib" }],
            "checkpoints": [
                checkpoint(None, 0, "ready"),
                checkpoint(Some("r1"), 1, "ready"),
                checkpoint(Some("r2"), 2, "missing"),
            ],
            "visibleTurnItems": [
                user("r1", 1, "turn_start"), user("r1", 2, "steer"),
                user("r2", 3, "queued_turn"), user("r3", 4, "turn_start"),
            ],
        }))
    }

    #[test]
    fn a_message_goes_back_to_the_end_of_the_turn_before_it() {
        let done = ["completed"; 3];
        let all = rewind_targets(&thread(done, "pt"), true);
        assert_eq!(
            all,
            HashMap::from([
                ("u-r1-1".to_owned(), 0),
                ("u-r2-3".to_owned(), 1),
                ("u-r3-4".to_owned(), 2),
            ])
        );
        // With earlier turns not loaded, the first message seen may not be the first.
        assert!(!rewind_targets(&thread(done, "pt"), false).contains_key("u-r1-1"));
        // The second turn ran in a session that is gone.
        assert!(!rewind_targets(&thread(done, "old"), true).contains_key("u-r3-4"));
        // A running turn cannot be taken back.
        let live = rewind_targets(&thread(["completed", "completed", "running"], "pt"), true);
        assert!(!live.contains_key("u-r3-4") && live.contains_key("u-r2-3"));
    }

    #[test]
    fn a_rewind_is_done_when_the_runs_and_the_session_are_both_back() {
        let mut proj = thread(["completed"; 3], "pt");
        let before = before_rewind(&proj, 1).unwrap();
        assert_eq!(before.witness, "r3");
        for run in &mut proj.runs[1..] {
            run.status = ThreadStatus::RolledBack;
        }
        assert!(!has_rewound(&proj, &before));
        proj.provider_threads[0].last_run_ordinal = Some(1);
        assert!(has_rewound(&proj, &before));
        // Everything is already gone, so there is nothing to wait for.
        assert_eq!(before_rewind(&proj, 1), None);
    }

    #[test]
    fn a_prompt_comes_back_without_the_references_its_files_had() {
        assert_eq!(
            rewound_prompt(
                "![shot](t3-context://v1/image/a1) fix [Old thread](t3-context://v1/thread/t) [x](y)"
            ),
            "fix Old thread [x](y)"
        );
    }
}
