//! Messages waiting for the running turn, listed over the composer (`QueuedRunsControl` in the
//! web app): send one now, reorder them, rewrite one in the composer, or take one out.

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, InteractiveElement as _, IntoElement, ParentElement as _,
    Render, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px, relative,
};
use p0_client::{ClientError, EnvKey};
use p0_protocol::{
    ChatAttachment, ConversationMessage, MessageRole, ModelSelection, OrchestrationCommand,
    OrchestrationRun, ProviderSession, ThreadProjection, ThreadStatus, TurnItem, TurnItemStatus,
};
use p0_theme as tokens;
use uuid::Uuid;

use super::threads::Outcome;
use super::toasts::{Kind, Spec};
use super::{ComposerKey, P0App};
use crate::a11y::Named as _;
use crate::attachments::{
    map_context_references, restore_attachment_only_prompt, strip_attachment_only_prompt,
};
use crate::md_view::icon_button;
use crate::motion::Hint as _;
use crate::settings::ui;
use crate::theme::AppPalette;

/// A longer queue shows its first messages and a button that shows the rest.
const VISIBLE_ROWS: usize = 3;

#[derive(Debug, Clone, PartialEq)]
pub(super) struct QueuedMessage {
    pub run_id: String,
    pub text: String,
    files: Vec<ChatAttachment>,
    /// A guest's words can be taken out, not rewritten.
    guest: bool,
    model: ModelSelection,
    edit_held: bool,
    can_send: bool,
    /// Sending it now only moves it first; a goal command may stop the turn instead.
    moves_first: bool,
}

#[derive(Debug, Default, PartialEq)]
pub(super) struct Queue {
    active_run: Option<String>,
    can_send_now: bool,
    skips_compaction: bool,
    pub messages: Vec<QueuedMessage>,
}

/// What is known of the server's hold on a message that is being rewritten. The server lets go
/// of it when the connection drops.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Hold {
    /// Granted or asked for again; the thread does not show it yet.
    Asked,
    Shown,
    /// Another client has the message, so its hold is not ours to release.
    Lost,
}

type HoldOutcome = fn(ComposerKey, Result<(), ClientError>) -> Outcome;

impl Hold {
    /// The hold after the thread showed the message as `held`, and whether to ask for it again.
    fn seen(self, held: bool) -> (Self, bool) {
        match (self, held) {
            (Self::Asked, true) => (Self::Shown, false),
            (Self::Shown, false) => (Self::Asked, true),
            _ => (self, false),
        }
    }
}

pub(crate) struct QueuedEdit {
    env: EnvKey,
    thread_id: String,
    run_id: String,
    text: String,
    /// What the message holds already; a save that adds a file sends these along.
    files: Vec<ChatAttachment>,
    model: ModelSelection,
    hold: Hold,
}

impl QueuedEdit {
    fn new(env: EnvKey, thread_id: String, message: QueuedMessage) -> Self {
        Self {
            env,
            thread_id,
            run_id: message.run_id,
            text: message.text,
            files: message.files,
            model: message.model,
            hold: Hold::Asked,
        }
    }

    fn is_in(&self, env: &EnvKey, thread_id: &str) -> bool {
        self.env == *env && self.thread_id == thread_id
    }

    fn key(&self) -> ComposerKey {
        ComposerKey::Queued(
            self.env.clone(),
            self.thread_id.clone(),
            self.run_id.clone(),
        )
    }

    fn thread_key(&self) -> ComposerKey {
        ComposerKey::Thread(self.env.clone(), self.thread_id.clone())
    }
}

#[derive(Default)]
pub(super) struct QueueUi {
    show_all: bool,
    /// A command about the queue is on its way.
    busy: bool,
    /// A drop shows at once, until the server's order (`.0`) changes.
    dropped: Option<(Vec<String>, Vec<String>)>,
    /// Open rewrites, at most one per thread. Each waits while the user is in another thread.
    editing: Vec<QueuedEdit>,
}

/// `isSlashCommand`: the whole message is a command, with nothing attached.
fn is_slash_command(message: &ConversationMessage) -> bool {
    message.attachments.is_empty()
        && message.text.trim().strip_prefix('/').is_some_and(|rest| {
            let name = rest.split_whitespace().next().unwrap_or_default();
            !rest.starts_with(char::is_whitespace)
                && !name.is_empty()
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '-'))
        })
}

fn is_goal_command(message: &ConversationMessage) -> bool {
    message
        .text
        .trim()
        .strip_prefix("/goal")
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
}

fn is_compaction(message: &ConversationMessage) -> bool {
    message.role == MessageRole::User
        && message.attachments.is_empty()
        && message.text.trim().eq_ignore_ascii_case("/compact")
}

/// The run the agent is on; a queued one has not started.
pub(super) fn active_run(proj: &ThreadProjection) -> Option<&OrchestrationRun> {
    proj.runs
        .iter()
        .rev()
        .find(|run| run.status.is_active() && run.status != ThreadStatus::Queued)
}

/// The session behind the thread's agent (`resolveThreadProviderSession`).
pub(super) fn provider_session(proj: &ThreadProjection) -> Option<&ProviderSession> {
    let id = active_run(proj)
        .and_then(|run| run.provider_thread_id.as_ref())
        .or(proj.thread.active_provider_thread_id.as_ref());
    let session = proj
        .provider_threads
        .iter()
        .find(|t| Some(&t.id) == id)
        .or_else(|| {
            proj.provider_threads.iter().find(|t| {
                t.app_thread_id.as_ref() == Some(&proj.thread.id) && t.provider_session_id.is_some()
            })
        })
        .and_then(|t| t.provider_session_id.as_ref());
    match session {
        Some(id) => proj.provider_sessions.iter().find(|s| &s.id == id),
        None => proj
            .provider_sessions
            .iter()
            .rev()
            .find(|s| s.status != "stopped" && s.status != "error"),
    }
}

/// `deriveThreadQueueWorkflowState`: what waits, in order, and what may be sent now.
pub(super) fn thread_queue(proj: &ThreadProjection) -> Queue {
    let message_of = |run: &OrchestrationRun| {
        proj.messages
            .iter()
            .rev()
            .find(|m| m.id == run.user_message_id)
    };
    let mut queued: Vec<&OrchestrationRun> = proj
        .runs
        .iter()
        .filter(|run| run.status == ThreadStatus::Queued)
        .filter(|run| {
            // The server's own wakes wait in the same queue and are not the user's to manage.
            message_of(run)
                .is_none_or(|m| m.delegated_completion.is_none() && m.notification.is_none())
        })
        .collect();
    if queued.is_empty() {
        return Queue::default();
    }
    queued.sort_by_key(|run| (run.queue_position.unwrap_or(run.ordinal), run.ordinal));

    let active = active_run(proj);
    let turns = provider_session(proj).map(|s| &s.capabilities.turns);
    let can_steer = turns.is_some_and(|t| t.can_steer());
    let skips_compaction = active.and_then(message_of).is_some_and(is_compaction);
    let steerable_turn = active.is_some_and(|run| {
        run.status == ThreadStatus::Running
            && run.active_attempt_id.is_some()
            && proj
                .provider_turns
                .iter()
                .any(|t| t.run_attempt_id == run.active_attempt_id && t.status == "running")
    });
    let starting = active
        .is_some_and(|run| matches!(run.status, ThreadStatus::Preparing | ThreadStatus::Starting));
    let can_promote = skips_compaction
        || (starting && (turns.is_none() || can_steer))
        || (steerable_turn && can_steer);
    let can_send_now =
        active.is_none() && proj.thread.archived_at.is_none() && proj.thread.deleted_at.is_none();
    let stopping = !skips_compaction
        && active.is_some_and(|active| {
            proj.turn_items.iter().any(|item| {
                matches!(item, TurnItem::RunInterruptRequest { run_id, status, .. }
                    if run_id.as_ref() == Some(&active.id) && *status != TurnItemStatus::Cancelled)
            })
        });
    let messages = queued
        .into_iter()
        .map(|run| {
            let message = message_of(run);
            let guest = message.and_then(|m| m.context.as_ref()?.guest.as_ref());
            let command = message.is_some_and(is_slash_command);
            let own_turn = run.fresh_context == Some(true) || run.output_schema.is_some();
            QueuedMessage {
                run_id: run.id.clone(),
                text: guest
                    .map(|g| g.text.as_str())
                    .or_else(|| message.map(|m| strip_attachment_only_prompt(&m.text)))
                    .unwrap_or_default()
                    .to_owned(),
                files: message.map(|m| m.attachments.clone()).unwrap_or_default(),
                guest: guest.is_some(),
                // One queued without a pick of its own goes out with whatever the thread is on.
                model: if message.is_some_and(|m| m.follows_thread_selection) {
                    proj.thread.model_selection.clone()
                } else {
                    run.model_selection.clone()
                },
                edit_held: run.edit_held == Some(true),
                can_send: can_send_now
                    || (can_promote && (!stopping || command) && (!own_turn || skips_compaction)),
                moves_first: command && !message.is_some_and(is_goal_command),
            }
        })
        .collect();
    Queue {
        active_run: active.map(|run| run.id.clone()),
        can_send_now,
        skips_compaction,
        messages,
    }
}

/// Where a moved run lands: the order to show, and the run the server puts it before.
fn move_queued(order: &[String], run: &str, over: &str) -> Option<(Vec<String>, Option<String>)> {
    let from = order.iter().position(|id| id == run)?;
    let to = order.iter().position(|id| id == over)?;
    if from == to {
        return None;
    }
    let mut next = order.to_vec();
    let moved = next.remove(from);
    next.insert(to, moved);
    let before = next.get(to + 1).cloned();
    Some((next, before))
}

#[derive(Clone)]
struct DraggedMessage(String);

struct DragGhost {
    text: SharedString,
    palette: AppPalette,
}

impl Render for DragGhost {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .max_w(px(320.0))
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(tokens::RADIUS_X2XL))
            .border_1()
            .border_color(self.palette.border)
            .bg(self.palette.popover)
            .text_size(px(tokens::TEXT_SM.size))
            .text_color(self.palette.foreground)
            .truncate()
            .child(self.text.clone())
    }
}

impl P0App {
    /// The composer's key while a queued message of the open thread is being rewritten.
    pub(super) fn queued_edit_key(&self) -> Option<ComposerKey> {
        self.open_queued_edit().map(QueuedEdit::key)
    }

    fn open_queued_edit(&self) -> Option<&QueuedEdit> {
        let thread_id = self.selected_thread_id.as_ref()?;
        self.queue
            .editing
            .iter()
            .find(|edit| edit.is_in(&self.selected_env, thread_id))
    }

    fn hold_queued(
        &self,
        env: &EnvKey,
        thread_id: &str,
        run_id: &str,
        held: bool,
        tell: Option<HoldOutcome>,
    ) {
        let command = OrchestrationCommand::QueuedRunEditHold {
            command_id: Uuid::new_v4().to_string(),
            thread_id: thread_id.to_owned(),
            run_id: run_id.to_owned(),
            held,
        };
        let outcomes = self.outcomes.clone();
        let key = ComposerKey::Queued(env.clone(), thread_id.to_owned(), run_id.to_owned());
        self.bridge.command("Queue", env, command, move |result| {
            if let Some(outcome) = tell {
                outcomes.lock().unwrap().push(outcome(key, result));
            }
        });
    }

    /// Asks the server to hold a message; the composer opens it once the server agrees, so the
    /// queue cannot send it from under the edit.
    fn begin_queued_edit(&mut self, run_id: String, cx: &mut Context<Self>) {
        let Some(proj) = self.thread.projection.as_ref() else {
            return;
        };
        let queued = thread_queue(proj).messages;
        if !queued.iter().any(|m| m.run_id == run_id) {
            return;
        }
        let thread_id = proj.thread.id.clone();
        self.queue.busy = true;
        self.hold_queued(
            &self.selected_env,
            &thread_id,
            &run_id,
            true,
            Some(Outcome::QueueHeld),
        );
        cx.notify();
    }

    pub(super) fn queued_edit_held(
        &mut self,
        key: ComposerKey,
        result: Result<(), ClientError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.queue.busy = false;
        let ComposerKey::Queued(env, thread_id, run_id) = &key else {
            return;
        };
        if let Err(error) = result {
            self.bridge.set_notice(error.to_string());
            return;
        }
        let here = *env == self.selected_env && self.selected_thread_id.as_ref() == Some(thread_id);
        let message = self
            .thread
            .projection
            .as_ref()
            .filter(|proj| here && proj.thread.id == *thread_id)
            .and_then(|proj| {
                thread_queue(proj)
                    .messages
                    .into_iter()
                    .find(|m| &m.run_id == run_id)
            });
        let Some(message) = message else {
            // The user went elsewhere, or the message was sent before the hold.
            self.hold_queued(env, thread_id, run_id, false, None);
            return;
        };
        let edit = QueuedEdit::new(env.clone(), thread_id.clone(), message);
        if let Some(open) = self.queued_edit_key() {
            self.end_queued_edit(&open, true);
        }
        self.seed_queued_edit(key, edit.text.clone(), edit.model.clone());
        self.queue.editing.push(edit);
        self.sync_composer_draft(window, cx);
        self.focus_composer(window, cx);
    }

    pub(super) fn queued_edit_held_again(
        &mut self,
        key: ComposerKey,
        result: Result<(), ClientError>,
    ) {
        let open = self.queue.editing.iter_mut().find(|e| e.key() == key);
        match (open, result) {
            (Some(edit), Err(error)) => {
                edit.hold = Hold::Lost;
                self.bridge.set_notice(error.to_string());
            }
            // Cancelled while the server was asked.
            (None, Ok(())) => {
                if let ComposerKey::Queued(env, thread_id, run_id) = &key {
                    self.hold_queued(env, thread_id, run_id, false, None);
                }
            }
            (Some(_), Ok(())) | (None, Err(_)) => {}
        }
    }

    /// Closes a rewrite; `release` lets its queue go on past the message.
    fn end_queued_edit(&mut self, key: &ComposerKey, release: bool) {
        let Some(at) = self.queue.editing.iter().position(|e| e.key() == *key) else {
            return;
        };
        let edit = self.queue.editing.remove(at);
        if release && edit.hold != Hold::Lost {
            self.hold_queued(&edit.env, &edit.thread_id, &edit.run_id, false, None);
        }
        self.consume_composer(edit.key());
    }

    pub(super) fn save_queued_edit(&mut self, text: String, cx: &mut Context<Self>) {
        let Some(edit) = self.open_queued_edit() else {
            return;
        };
        let key = edit.key();
        let model = self
            .queued_edit(&key)
            .and_then(|(_, model)| model)
            .filter(|model| *model != edit.model);
        let added = self.attachments.ready();
        // The thread may still be loading, so what the edit started from fills in for it.
        let held = self
            .thread
            .projection
            .as_ref()
            .filter(|proj| proj.thread.id == edit.thread_id)
            .and_then(|proj| {
                let run = proj.runs.iter().find(|run| run.id == edit.run_id)?;
                proj.messages.iter().find(|m| m.id == run.user_message_id)
            })
            .map_or(&edit.files, |m| &m.attachments);
        let text = restore_attachment_only_prompt(text, !held.is_empty() || !added.is_empty());
        if text.is_empty() {
            return;
        }
        let attachments = (!added.is_empty()).then(|| {
            held.iter()
                .filter_map(|a| serde_json::to_value(a).ok())
                .chain(added)
                .collect()
        });
        let command = OrchestrationCommand::QueuedRunEdit {
            command_id: Uuid::new_v4().to_string(),
            thread_id: edit.thread_id.clone(),
            run_id: edit.run_id.clone(),
            text,
            model_selection: model,
            attachments,
        };
        let env = edit.env.clone();
        self.sending.insert(key.clone());
        let outcomes = self.outcomes.clone();
        self.bridge.command("Queue", &env, command, move |result| {
            outcomes
                .lock()
                .unwrap()
                .push(Outcome::QueueSaved(key, result));
        });
        cx.notify();
    }

    pub(super) fn queued_edit_saved(
        &mut self,
        key: ComposerKey,
        result: Result<(), ClientError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sending.remove(&key);
        match result {
            Ok(()) => {
                // The save released the hold.
                self.end_queued_edit(&key, false);
                self.sync_composer_draft(window, cx);
            }
            Err(error) => {
                let mut toast = Spec::new(
                    Kind::Error,
                    self.tr("Could not save the edited queued message."),
                );
                toast.description = Some(error.to_string());
                self.toast(toast, cx);
            }
        }
    }

    /// Ends a rewrite whose message left the queue: sent, or removed on another client. One that
    /// lost its hold to a reconnect asks for it again.
    pub(super) fn sync_queued_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(key) = self
            .queued_edit_key()
            .filter(|key| !self.sending.contains(key))
        else {
            return;
        };
        let (Some(edit), Some(proj)) = (self.open_queued_edit(), &self.thread.projection) else {
            return;
        };
        if proj.thread.id != edit.thread_id {
            return;
        }
        let waiting = proj
            .runs
            .iter()
            .find(|run| run.id == edit.run_id && run.status == ThreadStatus::Queued);
        if let Some(run) = waiting {
            let (hold, ask) = edit.hold.seen(run.edit_held == Some(true));
            if ask {
                self.hold_queued(
                    &edit.env,
                    &edit.thread_id,
                    &edit.run_id,
                    true,
                    Some(Outcome::QueueHeldAgain),
                );
            }
            if let Some(edit) = self.queue.editing.iter_mut().find(|e| e.key() == key) {
                edit.hold = hold;
            }
            return;
        }
        let thread = edit.thread_key();
        let rewritten = self
            .queued_edit(&key)
            .is_some_and(|(text, _)| text.trim() != edit.text.trim());
        // The composer may still show the thread the user came from.
        let changed = rewritten
            || self
                .attachment_tray_for(&key)
                .is_some_and(|tray| tray.has_items());
        self.queue.editing.retain(|edit| edit.key() != key);
        let kept = changed && self.keep_queued_edit(&key, &thread);
        self.sync_composer_draft(window, cx);
        if !kept {
            self.consume_composer(key);
        }
        if changed {
            let mut toast = Spec::new(Kind::Info, self.tr("Queued message is no longer queued"));
            toast.description = Some(self.tr(if kept {
                "Your unsaved edit was kept in the composer."
            } else {
                "Your unsaved edit was discarded."
            }));
            self.toast(toast, cx);
        }
    }

    /// `failure` titles the error toast.
    fn queue_command(
        &mut self,
        failure: &'static str,
        command: OrchestrationCommand,
        cx: &mut Context<Self>,
    ) {
        self.queue.busy = true;
        let outcomes = self.outcomes.clone();
        self.bridge
            .command("Queue", &self.selected_env, command, move |result| {
                outcomes
                    .lock()
                    .unwrap()
                    .push(Outcome::QueueDone(failure, result));
            });
        cx.notify();
    }

    pub(super) fn queue_done(
        &mut self,
        failure: &'static str,
        result: Result<(), ClientError>,
        cx: &mut Context<Self>,
    ) {
        self.queue.busy = false;
        if let Err(error) = result {
            self.queue.dropped = None;
            let mut toast = Spec::new(Kind::Error, self.tr(failure));
            toast.description = Some(error.to_string());
            self.toast(toast, cx);
        }
    }

    fn send_queued(&mut self, run_id: String, cx: &mut Context<Self>) {
        let Some(proj) = self.thread.projection.as_ref().filter(|_| !self.queue.busy) else {
            return;
        };
        let queue = thread_queue(proj);
        let (command_id, thread_id) = (Uuid::new_v4().to_string(), proj.thread.id.clone());
        let command = match queue.active_run {
            _ if queue.can_send_now => OrchestrationCommand::QueuedRunStart {
                command_id,
                thread_id,
                run_id,
            },
            Some(target_run_id) => OrchestrationCommand::QueuedMessagePromote {
                command_id,
                thread_id,
                queued_run_id: run_id,
                target_run_id,
            },
            None => return,
        };
        self.queue_command("Could not send queued message", command, cx);
    }

    fn remove_queued(&mut self, run_id: String, cx: &mut Context<Self>) {
        let Some(proj) = &self.thread.projection else {
            return;
        };
        let command = OrchestrationCommand::QueuedRunCancel {
            command_id: Uuid::new_v4().to_string(),
            thread_id: proj.thread.id.clone(),
            run_id,
        };
        self.queue_command("Could not remove queued message", command, cx);
    }

    fn drop_queued(&mut self, run: &str, over: &str, cx: &mut Context<Self>) {
        let Some(proj) = self.thread.projection.as_ref().filter(|_| !self.queue.busy) else {
            return;
        };
        let order: Vec<String> = thread_queue(proj)
            .messages
            .into_iter()
            .map(|m| m.run_id)
            .collect();
        let Some((next, before_run_id)) = move_queued(&order, run, over) else {
            return;
        };
        let command = OrchestrationCommand::QueuedRunReorder {
            command_id: Uuid::new_v4().to_string(),
            thread_id: proj.thread.id.clone(),
            run_id: run.to_owned(),
            before_run_id,
        };
        self.queue.dropped = Some((order, next));
        self.queue_command("Could not reorder the queue", command, cx);
    }

    pub(super) fn render_queue(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let mut queue = thread_queue(self.thread.projection.as_ref()?);
        if queue.messages.is_empty() {
            return None;
        }
        if let Some((base, order)) = &self.queue.dropped
            && queue.messages.iter().map(|m| &m.run_id).eq(base)
        {
            queue
                .messages
                .sort_by_key(|m| order.iter().position(|id| *id == m.run_id));
        }
        let count = queue.messages.len();
        let shown = if count > VISIBLE_ROWS && !self.queue.show_all {
            VISIBLE_ROWS - 1
        } else {
            count
        };
        let mut list = div()
            .id("queued-messages")
            .w_full()
            .max_h(px(280.0))
            .overflow_y_scroll()
            .px(px(16.0))
            .pb(px(12.0))
            .flex()
            .flex_col()
            .items_end()
            .gap(px(12.0));
        for message in &queue.messages[..shown] {
            list = list.child(self.render_queued(&queue, message, palette, cx));
        }
        if count > VISIBLE_ROWS {
            let label = if self.queue.show_all {
                self.tr("Show fewer")
            } else {
                self.i18n
                    .tr_format("Show all {count} queued", &[("count", &count.to_string())])
            };
            list = list.child(
                queue_button("queue-show-all", palette, &label)
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.queue.show_all = !this.queue.show_all;
                        cx.notify();
                    }))
                    .child(SharedString::from(label)),
            );
        }
        Some(list.into_any_element())
    }

    fn render_queued(
        &self,
        queue: &Queue,
        message: &QueuedMessage,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = message.run_id.clone();
        let busy = self.queue.busy;
        let muted = palette.muted_foreground;
        let editing = self
            .open_queued_edit()
            .is_some_and(|edit| edit.run_id == id);
        let text = if message.text.is_empty() && message.files.is_empty() {
            self.tr("Queued message")
        } else {
            map_context_references(message.text.trim(), |_, label| label.to_owned())
        };
        let mut bubble = div()
            .max_w(relative(0.8))
            .min_w_0()
            .p(px(12.0))
            .flex()
            .flex_col()
            .gap(px(4.0))
            .rounded(px(tokens::RADIUS_X2XL))
            .border_1()
            .border_dashed()
            .border_color(if editing {
                palette.primary
            } else {
                palette.border
            })
            .text_size(px(tokens::TEXT_SM.size))
            .line_height(px(tokens::TEXT_SM.line_height))
            .text_color(muted);
        if !text.is_empty() {
            bubble = bubble.child(
                div()
                    .min_w_0()
                    .line_clamp(6)
                    .child(SharedString::from(text.clone())),
            );
        }
        for file in &message.files {
            bubble = bubble.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(ui::icon("paperclip", 12.0, muted))
                    .child(
                        ui::text_xs(div())
                            .min_w_0()
                            .truncate()
                            .child(SharedString::from(file.name.clone())),
                    ),
            );
        }

        let mut actions = div()
            .flex()
            .items_center()
            .gap(px(2.0))
            .text_size(px(tokens::TEXT_XS.size))
            .text_color(muted);
        if editing {
            let cancel = self.tr("Cancel editing queued message");
            actions = actions
                .child(
                    div()
                        .px(px(4.0))
                        .text_color(palette.foreground)
                        .child(SharedString::from(self.tr("Editing in the composer"))),
                )
                .child(
                    queue_button("queue-edit-cancel", palette, &cancel)
                        .on_click(cx.listener(|this, _, window, cx| {
                            if this.is_launching() {
                                return;
                            }
                            if let Some(key) = this.queued_edit_key() {
                                this.end_queued_edit(&key, true);
                            }
                            this.sync_composer_draft(window, cx);
                            cx.notify();
                        }))
                        .child(SharedString::from(self.tr("Cancel"))),
                );
        } else {
            if message.can_send && !message.edit_held {
                let hint = self.tr(if queue.can_send_now {
                    "Start a turn with this message"
                } else if queue.skips_compaction {
                    "Skip compaction and send this message"
                } else if message.moves_first {
                    "Move this command to the front of the queue"
                } else {
                    "Send into the current turn"
                });
                let run = id.clone();
                let label = self.tr("Send now");
                actions = actions.child(
                    queue_button(format!("queue-send-{id}"), palette, &label)
                        .hint(hint)
                        .when(busy, |b| b.opacity(0.64))
                        .on_click(
                            cx.listener(move |this, _, _, cx| this.send_queued(run.clone(), cx)),
                        )
                        .child(ui::icon("arrow-up", 12.0, muted))
                        .child(SharedString::from(label)),
                );
            }
            if message.edit_held {
                actions = actions.child(
                    div()
                        .px(px(4.0))
                        .child(SharedString::from(self.tr("Held for editing"))),
                );
            }
            if queue.messages.len() > 1 {
                let ghost = SharedString::from(text);
                let ghost_palette = *palette;
                let label = self.tr("Drag to reorder queued message");
                actions = actions.child(
                    icon_button(
                        format!("queue-grip-{id}"),
                        "grip-vertical",
                        false,
                        muted,
                        palette,
                    )
                    .button_named(label.clone())
                    .hint(label)
                    .cursor_grab()
                    .when(!busy, |grip| {
                        grip.on_drag(DraggedMessage(id.clone()), move |_, _, _, cx| {
                            cx.new(|_| DragGhost {
                                text: ghost.clone(),
                                palette: ghost_palette,
                            })
                        })
                    }),
                );
            }
            // An open question takes the user's attention, and its answer the composer's place.
            let question = self.question_open();
            let can_edit = !busy && !message.guest && !question;
            let run = id.clone();
            actions = actions.child(
                icon_button(format!("queue-edit-{id}"), "pencil", false, muted, palette)
                    .button_named(self.tr("Edit queued message"))
                    .hint(self.tr(if question {
                        "Answer the question to edit queued messages"
                    } else {
                        "Edit in the composer"
                    }))
                    .when(!can_edit, |b| b.opacity(0.4))
                    .when(can_edit, |b| {
                        b.on_click(cx.listener(move |this, _, _, cx| {
                            this.begin_queued_edit(run.clone(), cx)
                        }))
                    }),
            );
            let run = id.clone();
            actions = actions.child(
                icon_button(format!("queue-remove-{id}"), "x", false, muted, palette)
                    .button_named(self.tr("Remove queued message"))
                    .hint(self.tr("Remove from queue"))
                    .when(busy, |b| b.opacity(0.4))
                    .when(!busy, |b| {
                        b.on_click(
                            cx.listener(move |this, _, _, cx| this.remove_queued(run.clone(), cx)),
                        )
                    }),
            );
        }
        let over = id.clone();
        let target = palette.primary;
        div()
            .id(SharedString::from(format!("queued-{id}")))
            .w_full()
            .flex_none()
            .flex()
            .flex_col()
            .items_end()
            .gap(px(4.0))
            .rounded(px(tokens::RADIUS_LG))
            .drag_over::<DraggedMessage>(move |s, _, _, _| s.bg(target.opacity(0.08)))
            .on_drop(cx.listener(move |this, dragged: &DraggedMessage, _, cx| {
                this.drop_queued(&dragged.0, &over, cx)
            }))
            .child(bubble)
            .child(actions)
            .into_any_element()
    }
}

/// The web's `ghost-muted` button, size `xs`.
fn queue_button(
    id: impl Into<SharedString>,
    palette: &AppPalette,
    label: &str,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let (hover, foreground) = (palette.row_hover, palette.foreground);
    div()
        .id(id.into())
        .button_named(label.to_owned())
        .h(px(24.0))
        .px(px(6.0))
        .flex()
        .flex_none()
        .items_center()
        .gap(px(4.0))
        .rounded(px(tokens::RADIUS_MD))
        .cursor_pointer()
        .text_size(px(tokens::TEXT_XS.size))
        .text_color(palette.muted_foreground)
        .hover(move |s| s.bg(hover).text_color(foreground))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use serde_json::{Value, json};

    pub(crate) fn projection(extra: Value) -> ThreadProjection {
        let mut value = json!({
            "thread": {
                "id": "t", "projectId": "p", "title": "T", "providerInstanceId": "codex",
                "modelSelection": { "instanceId": "codex", "model": "m" },
                "runtimeMode": "full-access", "interactionMode": "default",
                "activeProviderThreadId": "pt",
                "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
            },
            "providerSessions": [{
                "id": "s", "providerInstanceId": "codex", "status": "running",
                "capabilities": { "turns": { "supportsActiveSteering": true } },
            }],
            "providerThreads": [{
                "id": "pt", "providerInstanceId": "codex", "providerSessionId": "s",
                "appThreadId": "t", "updatedAt": "2026-01-01T00:00:00.000Z",
            }],
            "updatedAt": "2026-01-01T00:00:00.000Z",
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    pub(crate) fn run(id: &str, ordinal: u64, status: &str, extra: Value) -> Value {
        let mut value = json!({
            "id": id, "threadId": "t", "ordinal": ordinal, "providerInstanceId": "codex",
            "modelSelection": { "instanceId": "codex", "model": "m" }, "status": status,
            "requestedAt": "2026-01-01T00:00:00.000Z", "userMessageId": format!("m-{id}"),
            "activeAttemptId": format!("a-{id}"),
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        value
    }

    fn message(run: &str, text: &str, extra: Value) -> Value {
        let mut value = json!({
            "id": format!("m-{run}"), "threadId": "t", "runId": run, "role": "user", "text": text,
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        value
    }

    fn ids(queue: &Queue) -> Vec<&str> {
        queue.messages.iter().map(|m| m.run_id.as_str()).collect()
    }

    fn sendable(queue: &Queue) -> Vec<bool> {
        queue.messages.iter().map(|m| m.can_send).collect()
    }

    #[test]
    fn a_hold_lost_to_a_reconnect_is_asked_for_once() {
        // Granted, but the thread has not caught up.
        assert_eq!(Hold::Asked.seen(false), (Hold::Asked, false));
        assert_eq!(Hold::Asked.seen(true), (Hold::Shown, false));
        assert_eq!(Hold::Shown.seen(false), (Hold::Asked, true));
        assert_eq!(Hold::Lost.seen(true), (Hold::Lost, false));
        assert_eq!(Hold::Lost.seen(false), (Hold::Lost, false));
    }

    #[test]
    fn the_queue_follows_its_positions_and_leaves_out_the_servers_wakes() {
        let queue = thread_queue(&projection(json!({
            "runs": [
                run("r1", 1, "running", json!({})),
                run("r2", 2, "queued", json!({ "queuePosition": 4 })),
                run("r3", 3, "queued", json!({})),
                run("wake", 4, "queued", json!({ "queuePosition": 1 })),
            ],
            "messages": [
                message("r2", "second", json!({})),
                message("r3", "sent as", json!({ "context": { "guest": { "name": "Sam", "text": "hi" } } })),
                message("wake", "", json!({ "notification": { "kind": "monitor" } })),
            ],
        })));
        assert_eq!(ids(&queue), ["r3", "r2"]);
        assert_eq!(queue.messages[0].text, "hi");
        assert!(queue.messages[0].guest);
    }

    #[test]
    fn a_message_goes_out_only_when_the_turn_can_take_it() {
        let runs = |status: &str| {
            json!([
                run("r1", 1, status, json!({})),
                run("r2", 2, "queued", json!({})),
                run("r3", 3, "queued", json!({ "freshContext": true })),
            ])
        };
        let messages = json!([
            message("r2", "go on", json!({})),
            message("r3", "/x", json!({}))
        ]);
        // Nothing runs: either may start a turn.
        let idle = thread_queue(&projection(
            json!({ "runs": runs("completed"), "messages": messages }),
        ));
        assert!(idle.can_send_now);
        assert_eq!(sendable(&idle), [true, true]);
        // Running, but its provider turn is not up yet.
        let early = thread_queue(&projection(
            json!({ "runs": runs("running"), "messages": messages }),
        ));
        assert_eq!(sendable(&early), [false, false]);
        let turns = json!([{ "id": "pt1", "providerThreadId": "pt", "runAttemptId": "a-r1", "status": "running" }]);
        let live = thread_queue(&projection(
            json!({ "runs": runs("running"), "messages": messages, "providerTurns": turns }),
        ));
        // A message that asked for its own turn does not steer this one.
        assert_eq!(sendable(&live), [true, false]);
        let stopping = thread_queue(&projection(json!({
            "runs": runs("running"), "messages": messages, "providerTurns": turns,
            "turnItems": [{
                "type": "run_interrupt_request", "id": "i", "threadId": "t", "runId": "r1",
                "ordinal": 1, "status": "running", "updatedAt": "2026-01-01T00:00:00.000Z",
            }],
        })));
        assert_eq!(sendable(&stopping), [false, false]);
    }

    #[test]
    fn a_moved_message_lands_where_it_was_dropped() {
        let order = ["a", "b", "c"].map(str::to_owned);
        assert_eq!(
            move_queued(&order, "a", "c"),
            Some((["b", "c", "a"].map(str::to_owned).to_vec(), None))
        );
        assert_eq!(
            move_queued(&order, "c", "a"),
            Some((
                ["c", "a", "b"].map(str::to_owned).to_vec(),
                Some("a".to_owned())
            ))
        );
        assert_eq!(move_queued(&order, "b", "b"), None);
    }
}
