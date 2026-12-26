//! Reactive `ShellStore` and `ThreadStore` applying snapshots and incremental deltas.

use p0_protocol::{
    DomainEvent, OrchestrationRun, ProjectShell, ProjectedTurnItem, ProviderThread, ProviderTurn,
    RuntimeRequest, RuntimeRequestStatus, ShellSnapshot, ShellStreamItem, ShellThreadLocation,
    ThreadHistoryPage, ThreadProjection, ThreadShell, ThreadStatus, ThreadStreamItem, TurnItem,
};
use std::collections::{HashMap, HashSet};
use tokio::sync::watch;

/// Snapshot of the shell sidebar state.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShellState {
    pub projects: Vec<ProjectShell>,
    pub threads: Vec<ThreadShell>,
    pub archived_threads: Vec<ThreadShell>,
    pub last_sequence: u64,
    pub synchronized: bool,
    pub snapshot_required: bool,
}

impl ShellState {
    /// Returns active (non-deleted, non-archived) threads for `project_id`, sorted with
    /// pinned threads first and newest `updated_at` first.
    pub fn threads_for_project(&self, project_id: &str) -> Vec<&ThreadShell> {
        let mut out: Vec<&ThreadShell> = self
            .threads
            .iter()
            .filter(|t| {
                t.project_id == project_id && t.deleted_at.is_none() && t.archived_at.is_none()
            })
            .collect();
        out.sort_by(|a, b| {
            let a_pin = a.pinned_at.is_some();
            let b_pin = b.pinned_at.is_some();
            b_pin
                .cmp(&a_pin)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        out
    }

    pub fn thread_by_id(&self, thread_id: &str) -> Option<&ThreadShell> {
        self.threads
            .iter()
            .chain(self.archived_threads.iter())
            .find(|t| t.id == thread_id)
    }
}

/// Applies `orchestration.subscribeShell` items and broadcasts updates to UI listeners.
#[derive(Debug)]
pub struct ShellStore {
    tx: watch::Sender<ShellState>,
}

impl Default for ShellStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ShellStore {
    pub fn new() -> Self {
        let (tx, _) = watch::channel(ShellState::default());
        Self { tx }
    }

    pub fn subscribe(&self) -> watch::Receiver<ShellState> {
        self.tx.subscribe()
    }

    pub fn snapshot(&self) -> ShellState {
        self.tx.borrow().clone()
    }

    /// Applies one stream item. Deltas at or below the current cursor are replays after a resume
    /// and are skipped.
    pub fn apply(&self, item: ShellStreamItem) {
        if let Some(sequence) = item.sequence()
            && self.tx.borrow().synchronized
            && sequence <= self.tx.borrow().last_sequence
        {
            return;
        }
        self.tx.send_modify(|state| match item {
            ShellStreamItem::Synchronized => {
                state.synchronized = true;
            }
            ShellStreamItem::SnapshotRequired => {
                state.snapshot_required = true;
            }
            ShellStreamItem::Snapshot {
                snapshot,
                resolved_repository_identity_roots: None,
            } => {
                apply_shell_snapshot(state, snapshot);
            }
            // A project identity refresh: replaces those projects, keeps everything else.
            ShellStreamItem::Snapshot {
                snapshot,
                resolved_repository_identity_roots: Some(_),
            } => {
                for project in snapshot.projects {
                    upsert_by_id(&mut state.projects, project, |p| p.id.as_str());
                }
            }
            ShellStreamItem::ProjectUpdated { sequence, project } => {
                state.last_sequence = state.last_sequence.max(sequence);
                upsert_by_id(&mut state.projects, *project, |p| p.id.as_str());
            }
            ShellStreamItem::ProjectRemoved {
                sequence,
                project_id,
            } => {
                state.last_sequence = state.last_sequence.max(sequence);
                state.projects.retain(|p| p.id != project_id);
            }
            ShellStreamItem::ThreadUpdated {
                sequence,
                location,
                thread,
            } => {
                let thread = *thread;
                state.last_sequence = state.last_sequence.max(sequence);
                match location {
                    ShellThreadLocation::Active => {
                        state.archived_threads.retain(|t| t.id != thread.id);
                        upsert_by_id(&mut state.threads, thread, |t| t.id.as_str());
                    }
                    ShellThreadLocation::Archive => {
                        state.threads.retain(|t| t.id != thread.id);
                        upsert_by_id(&mut state.archived_threads, thread, |t| t.id.as_str());
                    }
                    ShellThreadLocation::Unknown => {}
                }
            }
            ShellStreamItem::ThreadRemoved {
                sequence,
                location,
                thread_id,
            } => {
                state.last_sequence = state.last_sequence.max(sequence);
                match location {
                    ShellThreadLocation::Active => {
                        state.threads.retain(|t| t.id != thread_id);
                    }
                    ShellThreadLocation::Archive => {
                        state.archived_threads.retain(|t| t.id != thread_id);
                    }
                    ShellThreadLocation::Unknown => {
                        state.threads.retain(|t| t.id != thread_id);
                        state.archived_threads.retain(|t| t.id != thread_id);
                    }
                }
            }
            ShellStreamItem::Unknown => {}
        });
    }
}

fn apply_shell_snapshot(state: &mut ShellState, snapshot: ShellSnapshot) {
    state.projects = snapshot.projects;
    state.threads = snapshot.threads;
    state.archived_threads = snapshot.archived_threads;
    state.last_sequence = snapshot.snapshot_sequence;
    state.snapshot_required = false;
    state.synchronized = true;
}

/// Snapshot of a single open thread's projection and revision.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ThreadState {
    pub thread_id: Option<String>,
    pub projection: Option<ThreadProjection>,
    pub last_sequence: u64,
    pub synchronized: bool,
    pub revision: u64,
    /// Where "Load earlier turns" continues; `None` once the whole thread is held. Only a
    /// snapshot that is a window of a longer history sets it.
    pub history_cursor: Option<String>,
    pub history_loading: bool,
    pub history_failed: bool,
    /// Older turns were paged in, so a new snapshot that overlaps them keeps them.
    pub history_loaded: bool,
}

impl ThreadState {
    pub fn pending_approvals(&self) -> Vec<&RuntimeRequest> {
        let Some(proj) = &self.projection else {
            return Vec::new();
        };
        proj.runtime_requests
            .iter()
            .filter(|req| req.status == RuntimeRequestStatus::Pending)
            .collect()
    }

    /// The cursor to resume this thread's stream from, once a snapshot has been applied.
    pub fn resume_cursor(&self) -> Option<u64> {
        self.projection.as_ref().map(|_| self.last_sequence)
    }

    /// The run the agent is on. A queued run behind it is not it, so a stop or a steer never
    /// names one that has not started.
    pub fn active_run(&self) -> Option<&OrchestrationRun> {
        self.projection
            .as_ref()?
            .runs
            .iter()
            .rev()
            .find(|r| r.status.is_active() && r.status != ThreadStatus::Queued)
    }

    pub fn active_run_id(&self) -> Option<&str> {
        self.active_run().map(|r| r.id.as_str())
    }
}

/// Applies `orchestration.subscribeThread` snapshots and domain events, broadcasting changes.
#[derive(Debug)]
pub struct ThreadStore {
    tx: watch::Sender<ThreadState>,
}

impl Default for ThreadStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ThreadStore {
    pub fn new() -> Self {
        let (tx, _) = watch::channel(ThreadState::default());
        Self { tx }
    }

    pub fn subscribe(&self) -> watch::Receiver<ThreadState> {
        self.tx.subscribe()
    }

    pub fn snapshot(&self) -> ThreadState {
        self.tx.borrow().clone()
    }

    pub fn reset(&self, thread_id: Option<String>) {
        self.tx.send_modify(|state| {
            state.thread_id = thread_id;
            state.projection = None;
            state.last_sequence = 0;
            state.synchronized = false;
            state.history_cursor = None;
            state.history_loading = false;
            state.history_failed = false;
            state.history_loaded = false;
            state.revision = state.revision.wrapping_add(1);
        });
    }

    /// Marks the page after `cursor` as being fetched. False when `cursor` is no longer where the
    /// thread continues, or a page is already on its way.
    pub fn begin_history(&self, thread_id: &str, cursor: &str) -> bool {
        self.tx.send_if_modified(|state| {
            if state.thread_id.as_deref() != Some(thread_id)
                || state.history_cursor.as_deref() != Some(cursor)
                || state.history_loading
            {
                return false;
            }
            state.history_loading = true;
            state.history_failed = false;
            true
        })
    }

    /// Adds the page fetched from `cursor` in front of the turns held. A snapshot that arrived
    /// since replaced the cursor, and the page is dropped.
    pub fn apply_history_page(
        &self,
        thread_id: &str,
        cursor: &str,
        page: Result<ThreadHistoryPage, ()>,
    ) -> bool {
        self.tx.send_if_modified(|state| {
            if state.thread_id.as_deref() != Some(thread_id)
                || state.history_cursor.as_deref() != Some(cursor)
            {
                return false;
            }
            state.history_loading = false;
            let (Some(proj), Ok(page)) = (state.projection.as_mut(), page) else {
                state.history_failed = true;
                return true;
            };
            // A page that stands still would ask for itself again.
            if page.has_more_history && page.next_cursor.as_deref() == Some(cursor) {
                state.history_failed = true;
                return true;
            }
            merge_older_history(proj, page.items);
            state.history_cursor = page.next_cursor.filter(|_| page.has_more_history);
            state.history_loaded = true;
            state.revision = state.revision.wrapping_add(1);
            true
        })
    }

    /// Applies one item of `thread_id`'s stream. Items of any other thread (a stream that was
    /// still delivering when the user switched threads) and replayed events are ignored.
    /// Returns whether the state changed.
    pub fn apply_for(&self, thread_id: &str, item: ThreadStreamItem) -> bool {
        self.tx.send_if_modified(|state| {
            if state.thread_id.as_deref() != Some(thread_id) {
                return false;
            }
            match item {
                ThreadStreamItem::Synchronized => {
                    let changed = !state.synchronized;
                    state.synchronized = true;
                    changed
                }
                ThreadStreamItem::Snapshot {
                    snapshot_sequence,
                    projection,
                    history_cursor,
                    has_more_history,
                } => {
                    if projection.thread.id != thread_id {
                        return false;
                    }
                    let mut projection = *projection;
                    let mut cursor = history_cursor.filter(|_| has_more_history == Some(true));
                    if state.history_loaded
                        && let Some(held) = state.projection.as_ref()
                        && keep_loaded_history(held, &mut projection)
                    {
                        cursor = state.history_cursor.take();
                    } else {
                        state.history_loaded = false;
                    }
                    state.projection = Some(projection);
                    state.history_cursor = cursor;
                    state.history_loading = false;
                    state.history_failed = false;
                    state.last_sequence = snapshot_sequence;
                    state.synchronized = true;
                    state.revision = state.revision.wrapping_add(1);
                    true
                }
                ThreadStreamItem::Event { sequence, event } => {
                    let Some(proj) = state.projection.as_mut() else {
                        return false;
                    };
                    if sequence <= state.last_sequence {
                        return false;
                    }
                    apply_domain_event(proj, *event);
                    state.last_sequence = sequence;
                    state.revision = state.revision.wrapping_add(1);
                    true
                }
                ThreadStreamItem::UnknownEvent { sequence, .. } => {
                    if state.projection.is_some() {
                        state.last_sequence = state.last_sequence.max(sequence);
                    }
                    false
                }
                ThreadStreamItem::Unknown => false,
            }
        })
    }
}

fn row_key(row: &ProjectedTurnItem) -> (&str, &str) {
    (row.source_thread_id.as_str(), row.source_item_id.as_str())
}

fn renumber(rows: &mut [ProjectedTurnItem]) {
    for (position, row) in rows.iter_mut().enumerate() {
        row.position = position as u64;
    }
}

/// Puts the older turns `held` had paged in in front of a new snapshot's window, when the window
/// still starts inside what was held; otherwise the held turns are not contiguous with it and go.
fn keep_loaded_history(held: &ThreadProjection, fresh: &mut ThreadProjection) -> bool {
    let Some(first) = fresh.visible_turn_items.first() else {
        return false;
    };
    let Some(at) = held
        .visible_turn_items
        .iter()
        .position(|row| row_key(row) == row_key(first))
    else {
        return false;
    };
    if at == 0 {
        return false;
    }
    let mut rows: Vec<ProjectedTurnItem> = held.visible_turn_items[..at].to_vec();
    rows.append(&mut fresh.visible_turn_items);
    renumber(&mut rows);
    fresh.visible_turn_items = rows;
    let known: HashSet<String> = fresh
        .turn_items
        .iter()
        .filter_map(|item| item.id().map(str::to_owned))
        .collect();
    let thread_id = fresh.thread.id.clone();
    for item in &held.turn_items {
        if item.thread_id() == Some(thread_id.as_str())
            && item.id().is_some_and(|id| !known.contains(id))
        {
            fresh.turn_items.push(item.clone());
        }
    }
    true
}

/// Adds a page of older rows before the rows held, as the web's `mergeOlderHistoryIntoProjection`:
/// a page is a contiguous range of history, so new rows sit just before the next row both lists
/// share. A local row whose item is already held but not shown stays hidden.
fn merge_older_history(proj: &mut ThreadProjection, older: Vec<ProjectedTurnItem>) {
    let current_index: HashMap<(String, String), usize> = proj
        .visible_turn_items
        .iter()
        .enumerate()
        .map(|(ix, row)| {
            (
                (row.source_thread_id.clone(), row.source_item_id.clone()),
                ix,
            )
        })
        .collect();
    let mut held_items: HashSet<String> = proj
        .turn_items
        .iter()
        .filter_map(|item| item.id().map(str::to_owned))
        .collect();
    let thread_id = proj.thread.id.clone();
    let mut page_keys: HashSet<(String, String)> = HashSet::new();
    let mut page: Vec<ProjectedTurnItem> = Vec::new();
    for row in older {
        let key = (row.source_thread_id.clone(), row.source_item_id.clone());
        if page_keys.contains(&key) {
            continue;
        }
        let local = row.visibility == "local" || row.source_thread_id == thread_id;
        let row = match current_index.get(&key) {
            Some(ix) => proj.visible_turn_items[*ix].clone(),
            None if local && held_items.contains(&row.source_item_id) => continue,
            None => row,
        };
        if local && held_items.insert(row.source_item_id.clone()) {
            proj.turn_items.push(row.item.clone());
        }
        page_keys.insert(key);
        page.push(row);
    }
    if page.is_empty() {
        return;
    }
    let current = std::mem::take(&mut proj.visible_turn_items);
    let mut merged: Vec<ProjectedTurnItem> = Vec::with_capacity(current.len() + page.len());
    let mut pending: Vec<ProjectedTurnItem> = Vec::new();
    let mut next = 0;
    let mut emit_current_through = |end: usize, merged: &mut Vec<ProjectedTurnItem>| {
        while next < end {
            let row = &current[next];
            if !page_keys.contains(&(row.source_thread_id.clone(), row.source_item_id.clone())) {
                merged.push(row.clone());
            }
            next += 1;
        }
    };
    for row in page {
        match current_index.get(&(row.source_thread_id.clone(), row.source_item_id.clone())) {
            None => pending.push(row),
            Some(ix) => {
                emit_current_through(ix + 1, &mut merged);
                merged.append(&mut pending);
                merged.push(row);
            }
        }
    }
    merged.append(&mut pending);
    emit_current_through(current.len(), &mut merged);
    renumber(&mut merged);
    proj.visible_turn_items = merged;
}

fn apply_domain_event(proj: &mut ThreadProjection, event: DomainEvent) {
    match event {
        DomainEvent::ThreadUpdated {
            occurred_at,
            payload,
        } => {
            proj.thread = *payload;
            proj.updated_at = occurred_at;
        }
        DomainEvent::RunUpdated {
            occurred_at,
            payload,
        } => {
            apply_run(proj, payload);
            proj.updated_at = occurred_at;
        }
        DomainEvent::RuntimeRequestUpdated {
            occurred_at,
            payload,
        } => {
            upsert_by_id(&mut proj.runtime_requests, payload, |r| r.id.as_str());
            proj.updated_at = occurred_at;
        }
        DomainEvent::MessageUpdated {
            occurred_at,
            payload,
        } => {
            upsert_by_id(&mut proj.messages, payload, |m| m.id.as_str());
            proj.updated_at = occurred_at;
        }
        DomainEvent::TurnItemUpdated {
            occurred_at,
            payload,
        } => {
            if let Some(item_id) = payload.id().map(ToOwned::to_owned) {
                let thread_id = payload
                    .thread_id()
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| proj.thread.id.clone());
                upsert_turn_item(&mut proj.turn_items, payload.clone(), &item_id);
                if shows_in_timeline(&proj.runs, &payload) {
                    upsert_visible_turn_item(
                        &mut proj.visible_turn_items,
                        payload,
                        &thread_id,
                        &item_id,
                    );
                } else {
                    proj.visible_turn_items
                        .retain(|row| row.source_item_id != item_id);
                }
            }
            proj.updated_at = occurred_at;
        }
        DomainEvent::CheckpointCaptured {
            occurred_at,
            payload,
        } => {
            proj.checkpoints.upsert(payload);
            proj.updated_at = occurred_at;
        }
        DomainEvent::CheckpointScopeCreated {
            occurred_at,
            payload,
        } => {
            upsert_by_id(&mut proj.checkpoint_scopes, payload, |s| s.id.as_str());
            proj.updated_at = occurred_at;
        }
        DomainEvent::RunAttemptUpdated {
            occurred_at,
            payload,
        } => {
            upsert_by_id(&mut proj.attempts, payload, |a| a.id.as_str());
            proj.updated_at = occurred_at;
        }
        // A session coming and going is not activity, as on the server.
        DomainEvent::ProviderSessionUpdated { payload } => {
            upsert_by_id(&mut proj.provider_sessions, payload, |s| s.id.as_str());
        }
        DomainEvent::ProviderSessionDetached { payload } => {
            proj.provider_sessions
                .retain(|s| s.id != payload.provider_session_id);
        }
        DomainEvent::ProviderThreadUpdated {
            occurred_at,
            payload,
        } => {
            if payload.app_thread_id.as_deref() == Some(proj.thread.id.as_str())
                && !is_queued_placeholder(&payload)
            {
                proj.thread.active_provider_thread_id = Some(payload.id.clone());
            }
            upsert_by_id(&mut proj.provider_threads, payload, |t| t.id.as_str());
            proj.updated_at = occurred_at;
        }
        DomainEvent::ProviderTurnUpdated {
            occurred_at,
            mut payload,
        } => {
            keep_reported_usage(&proj.provider_turns, &mut payload);
            upsert_by_id(&mut proj.provider_turns, payload, |t| t.id.as_str());
            proj.updated_at = occurred_at;
        }
        DomainEvent::ContextTransferUpdated {
            occurred_at,
            payload,
        } => {
            upsert_by_id(&mut proj.context_transfers, payload, |t| t.id.as_str());
            proj.updated_at = occurred_at;
        }
        DomainEvent::PlanUpdated {
            occurred_at,
            payload,
        } => {
            let plan_id = match &payload {
                p0_protocol::PlanArtifact::ProposedPlan { id, .. }
                | p0_protocol::PlanArtifact::TodoList { id, .. } => Some(id.clone()),
                p0_protocol::PlanArtifact::Unknown => None,
            };
            if let Some(id) = plan_id {
                if let Some(existing) = proj.plans.iter_mut().find(|p| match p {
                    p0_protocol::PlanArtifact::ProposedPlan { id: pid, .. }
                    | p0_protocol::PlanArtifact::TodoList { id: pid, .. } => pid == &id,
                    p0_protocol::PlanArtifact::Unknown => false,
                }) {
                    *existing = payload;
                } else {
                    proj.plans.push(payload);
                }
            }
            proj.updated_at = occurred_at;
        }
        DomainEvent::Unknown => {}
    }
}

/// A rolled back run leaves the conversation, and a queued message joins it once its run starts.
fn shows_in_timeline(runs: &[OrchestrationRun], item: &TurnItem) -> bool {
    let run_id = match item {
        TurnItem::UserMessage { run_id, .. }
        | TurnItem::AssistantMessage { run_id, .. }
        | TurnItem::Reasoning { run_id, .. }
        | TurnItem::ProposedPlan { run_id, .. }
        | TurnItem::TodoList { run_id, .. }
        | TurnItem::CommandExecution { run_id, .. }
        | TurnItem::FileChange { run_id, .. }
        | TurnItem::FileSearch { run_id, .. }
        | TurnItem::WebSearch { run_id, .. }
        | TurnItem::DynamicTool { run_id, .. }
        | TurnItem::ApprovalRequest { run_id, .. }
        | TurnItem::UserInputRequest { run_id, .. }
        | TurnItem::SecretRequest { run_id, .. }
        | TurnItem::SystemNotice { run_id, .. }
        | TurnItem::Error { run_id, .. }
        | TurnItem::Notification { run_id, .. }
        | TurnItem::Subagent { run_id, .. }
        | TurnItem::HandoffRequest { run_id, .. }
        | TurnItem::Compaction { run_id, .. }
        | TurnItem::RunInterruptRequest { run_id, .. } => run_id.as_deref(),
        TurnItem::Unknown => None,
    };
    // Runs are in order, so a streaming item's run is usually the last one.
    let Some(run) = run_id.and_then(|id| runs.iter().rev().find(|run| run.id == id)) else {
        return true;
    };
    if run.status == ThreadStatus::RolledBack {
        return false;
    }
    let queued =
        matches!(item, TurnItem::UserMessage { input_intent, .. } if input_intent == "queued_turn");
    !(queued && run.holds_queued_message())
}

fn apply_run(proj: &mut ThreadProjection, run: OrchestrationRun) {
    let id = run.id.clone();
    let was_queued = proj
        .runs
        .iter()
        .any(|r| r.id == id && r.status == ThreadStatus::Queued);
    let starts = was_queued && run.status != ThreadStatus::Queued;
    let hides = run.status == ThreadStatus::RolledBack || run.holds_queued_message();
    upsert_by_id(&mut proj.runs, run, |r| r.id.as_str());
    if hides {
        let runs = &proj.runs;
        proj.visible_turn_items
            .retain(|row| row.visibility != "local" || shows_in_timeline(runs, &row.item));
        renumber(&mut proj.visible_turn_items);
    } else if starts {
        let started: Vec<TurnItem> = proj
            .turn_items
            .iter()
            .filter(|item| {
                matches!(item, TurnItem::UserMessage { run_id, input_intent, .. }
                    if run_id.as_deref() == Some(id.as_str()) && input_intent == "queued_turn")
            })
            .cloned()
            .collect();
        let thread_id = proj.thread.id.clone();
        for item in started {
            if let Some(item_id) = item.id().map(ToOwned::to_owned) {
                upsert_visible_turn_item(&mut proj.visible_turn_items, item, &thread_id, &item_id);
            }
        }
    }
}

/// The empty provider thread a queued run holds until it starts is not the active one.
fn is_queued_placeholder(thread: &ProviderThread) -> bool {
    thread.status == "not_loaded"
        && thread.first_run_ordinal.is_none()
        && thread.native_thread_ref.is_none()
        && thread.provider_session_id.is_none()
}

/// An update that leaves the context size out keeps the one reported before, as
/// `withPreviousProviderTurnUsage` does.
fn keep_reported_usage(turns: &[ProviderTurn], next: &mut ProviderTurn) {
    // OpenCode's final report leaves it out when the session compacted after that step.
    let compacted = next
        .native_turn_ref
        .as_ref()
        .is_some_and(|r| r.driver == "opencode")
        && next.completed_at.is_some()
        && next.turn_token_usage.is_some();
    if next.token_usage.is_none() && !compacted {
        next.token_usage = turns
            .iter()
            .find(|turn| turn.id == next.id)
            .and_then(|turn| turn.token_usage.clone());
    }
}

fn upsert_by_id<T>(items: &mut Vec<T>, item: T, id_fn: impl Fn(&T) -> &str) {
    let target = id_fn(&item).to_owned();
    if let Some(existing) = items.iter_mut().find(|cand| id_fn(cand) == target) {
        *existing = item;
    } else {
        items.push(item);
    }
}

fn upsert_turn_item(items: &mut Vec<TurnItem>, item: TurnItem, id: &str) {
    if let Some(existing) = items.iter_mut().find(|cand| cand.id() == Some(id)) {
        *existing = item;
    } else {
        items.push(item);
    }
}

fn upsert_visible_turn_item(
    rows: &mut Vec<ProjectedTurnItem>,
    item: TurnItem,
    thread_id: &str,
    item_id: &str,
) {
    // Fast path: streaming updates usually touch the newest rows at the tail.
    if let Some(existing) = rows.iter_mut().rev().find(|r| r.source_item_id == item_id)
        && existing.item.ordinal() == item.ordinal()
    {
        existing.item = item;
        return;
    }

    rows.retain(|r| r.source_item_id != item_id);
    let ordinal = item.ordinal();
    let insert_idx = rows
        .iter()
        .position(|r| {
            r.visibility == "local"
                // A kind this client does not read has no ordinal to compare with.
                && r.item.id().is_some()
                && (r.item.ordinal() > ordinal
                    || (r.item.ordinal() == ordinal && r.source_item_id.as_str() > item_id))
        })
        .unwrap_or(rows.len());

    rows.insert(
        insert_idx,
        ProjectedTurnItem {
            position: insert_idx as u64,
            visibility: "local".to_owned(),
            source_thread_id: thread_id.to_owned(),
            source_item_id: item_id.to_owned(),
            item,
        },
    );
    for (idx, row) in rows.iter_mut().enumerate() {
        row.position = idx as u64;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientError;
    use serde_json::json;

    fn thread_json(id: &str) -> serde_json::Value {
        json!({
            "id": id, "projectId": "p", "title": id, "providerInstanceId": "replay",
            "modelSelection": {"instanceId": "replay", "model": "m"},
            "runtimeMode": "full-access", "interactionMode": "default",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"
        })
    }

    fn snapshot(id: &str, seq: u64) -> ThreadStreamItem {
        serde_json::from_value(json!({
            "kind": "snapshot", "snapshotSequence": seq,
            "projection": {"thread": thread_json(id), "updatedAt": "2026-01-01T00:00:00.000Z"}
        }))
        .unwrap()
    }

    fn message_event(thread: &str, seq: u64, text: &str) -> ThreadStreamItem {
        serde_json::from_value(json!({
            "kind": "event", "sequence": seq,
            "event": {"type": "turn-item.updated", "occurredAt": "2026-01-01T00:00:01.000Z",
                "payload": {"type": "assistant_message", "id": "i1", "threadId": thread, "ordinal": 0,
                    "status": "running", "updatedAt": "2026-01-01T00:00:01.000Z",
                    "messageId": "m1", "text": text, "streaming": true}}
        }))
        .unwrap()
    }

    fn assistant_text(state: &ThreadState) -> Option<String> {
        state
            .projection
            .as_ref()?
            .visible_turn_items
            .iter()
            .find_map(|row| match &row.item {
                TurnItem::AssistantMessage { text, .. } => Some(text.clone()),
                _ => None,
            })
    }

    #[test]
    fn late_items_from_previous_thread_are_ignored() {
        let store = ThreadStore::new();
        store.reset(Some("a".to_owned()));
        assert!(store.apply_for("a", snapshot("a", 10)));
        store.reset(Some("b".to_owned()));
        // The old stream was still delivering when the user switched.
        assert!(!store.apply_for("a", message_event("a", 11, "stale")));
        assert!(!store.apply_for("a", snapshot("a", 12)));
        assert!(store.snapshot().projection.is_none());
        assert!(store.apply_for("b", snapshot("b", 5)));
        assert_eq!(store.snapshot().projection.unwrap().thread.id, "b");
    }

    #[test]
    fn replayed_thread_events_apply_once() {
        let store = ThreadStore::new();
        store.reset(Some("a".to_owned()));
        assert!(!store.apply_for("a", message_event("a", 9, "before snapshot")));
        store.apply_for("a", snapshot("a", 10));
        assert!(store.apply_for("a", message_event("a", 11, "one")));
        assert!(store.apply_for("a", message_event("a", 12, "one two")));
        let rev = store.snapshot().revision;
        // A resume from an older cursor replays 11 and 12.
        assert!(!store.apply_for("a", message_event("a", 11, "one")));
        assert!(!store.apply_for("a", message_event("a", 12, "one two")));
        assert_eq!(store.snapshot().revision, rev);
        assert_eq!(
            assistant_text(&store.snapshot()).as_deref(),
            Some("one two")
        );
        assert_eq!(store.snapshot().resume_cursor(), Some(12));
    }

    fn row(id: &str, ordinal: u64) -> serde_json::Value {
        json!({"position": 0, "visibility": "local", "sourceThreadId": "a", "sourceItemId": id,
            "item": {"type": "assistant_message", "id": id, "threadId": "a", "ordinal": ordinal,
                "status": "completed", "updatedAt": "2026-01-01T00:00:00.000Z",
                "messageId": id, "text": id, "streaming": false}})
    }

    fn window_snapshot(seq: u64, rows: &[(&str, u64)], cursor: Option<&str>) -> ThreadStreamItem {
        let rows: Vec<_> = rows.iter().map(|(id, ord)| row(id, *ord)).collect();
        let items: Vec<_> = rows.iter().map(|r| r["item"].clone()).collect();
        serde_json::from_value(json!({
            "kind": "snapshot", "snapshotSequence": seq,
            "historyCursor": cursor, "hasMoreHistory": cursor.is_some(),
            "projection": {"thread": thread_json("a"), "updatedAt": "2026-01-01T00:00:00.000Z",
                "turnItems": items, "visibleTurnItems": rows}
        }))
        .unwrap()
    }

    fn page(rows: &[(&str, u64)], next: Option<&str>) -> ThreadHistoryPage {
        serde_json::from_value(json!({
            "snapshotSequence": 10,
            "items": rows.iter().map(|(id, ord)| row(id, *ord)).collect::<Vec<_>>(),
            "nextCursor": next, "hasMoreHistory": next.is_some()
        }))
        .unwrap()
    }

    fn shown(store: &ThreadStore) -> Vec<String> {
        store
            .snapshot()
            .projection
            .unwrap()
            .visible_turn_items
            .iter()
            .map(|r| r.source_item_id.clone())
            .collect()
    }

    #[test]
    fn earlier_turns_page_in_front_and_survive_an_overlapping_snapshot() {
        let store = ThreadStore::new();
        store.reset(Some("a".to_owned()));
        store.apply_for("a", window_snapshot(10, &[("c", 3), ("d", 4)], Some("k1")));
        assert_eq!(store.snapshot().history_cursor.as_deref(), Some("k1"));
        assert!(store.begin_history("a", "k1"));
        // One page at a time, and not for a cursor the thread no longer continues from.
        assert!(!store.begin_history("a", "k1"));
        assert!(store.apply_history_page("a", "k1", Ok(page(&[("a", 1), ("b", 2)], Some("k0")))));
        assert_eq!(shown(&store), ["a", "b", "c", "d"]);
        assert_eq!(store.snapshot().history_cursor.as_deref(), Some("k0"));
        let positions: Vec<u64> = store
            .snapshot()
            .projection
            .unwrap()
            .visible_turn_items
            .iter()
            .map(|r| r.position)
            .collect();
        assert_eq!(positions, [0, 1, 2, 3]);

        // The stream was opened again: its snapshot starts at a row already held.
        store.apply_for("a", window_snapshot(12, &[("d", 4), ("e", 5)], Some("k1")));
        assert_eq!(shown(&store), ["a", "b", "c", "d", "e"]);
        assert_eq!(store.snapshot().history_cursor.as_deref(), Some("k0"));

        // A snapshot that starts past everything held cannot join it.
        store.apply_for("a", window_snapshot(30, &[("z", 26)], Some("k9")));
        assert_eq!(shown(&store), ["z"]);
        assert_eq!(store.snapshot().history_cursor.as_deref(), Some("k9"));
    }

    #[test]
    fn a_page_that_cannot_be_read_can_be_asked_for_again() {
        let store = ThreadStore::new();
        store.reset(Some("a".to_owned()));
        store.apply_for("a", window_snapshot(10, &[("b", 2)], Some("k1")));
        assert!(store.begin_history("a", "k1"));
        store.apply_history_page("a", "k1", Err(()));
        let state = store.snapshot();
        assert!(state.history_failed && !state.history_loading);
        assert_eq!(state.history_cursor.as_deref(), Some("k1"));
        assert!(store.begin_history("a", "k1"));
        // A page for a cursor a newer snapshot replaced is dropped.
        store.apply_for("a", window_snapshot(20, &[("q", 9)], None));
        assert!(!store.apply_history_page("a", "k1", Ok(page(&[("a", 1)], None))));
        assert_eq!(shown(&store), ["q"]);
        assert_eq!(store.snapshot().history_cursor, None);
    }

    #[test]
    fn a_page_holds_each_row_once_and_keeps_a_hidden_live_item_hidden() {
        let store = ThreadStore::new();
        store.reset(Some("a".to_owned()));
        let mut snapshot = window_snapshot(10, &[("c", 3)], Some("k1"));
        // "hidden" is held and not shown, as a withdrawn item is.
        if let ThreadStreamItem::Snapshot { projection, .. } = &mut snapshot {
            let hidden = serde_json::from_value(row("hidden", 2)["item"].clone()).unwrap();
            projection.turn_items.push(hidden);
        }
        store.apply_for("a", snapshot);
        store.begin_history("a", "k1");
        store.apply_history_page(
            "a",
            "k1",
            Ok(page(&[("b", 1), ("b", 1), ("hidden", 2), ("c", 3)], None)),
        );
        assert_eq!(shown(&store), ["b", "c"]);
    }

    #[test]
    fn a_live_item_lands_after_rows_of_kinds_this_client_does_not_read() {
        let store = ThreadStore::new();
        store.reset(Some("a".to_owned()));
        let mut snapshot = window_snapshot(10, &[("a", 1), ("b", 3)], None);
        // A row of an unknown kind has no ordinal to compare with.
        if let ThreadStreamItem::Snapshot { projection, .. } = &mut snapshot {
            let mut unread = projection.visible_turn_items[0].clone();
            unread.source_item_id = "unread".to_owned();
            unread.item = TurnItem::Unknown;
            projection.visible_turn_items.insert(1, unread);
        }
        store.apply_for("a", snapshot);
        let live = serde_json::from_value(json!({"kind": "event", "sequence": 11, "event": {
            "type": "turn-item.updated", "occurredAt": "2026-01-01T00:00:01.000Z",
            "payload": row("c", 4)["item"]}}))
        .unwrap();
        assert!(store.apply_for("a", live));
        assert_eq!(shown(&store), ["a", "unread", "b", "c"]);
    }

    #[test]
    fn a_linked_failure_keeps_the_servers_reason() {
        let typed = ClientError::Rpc {
            message: "Link expired".to_owned(),
            error: Some(
                json!({"_tag": "PeerLinkThreadReadError", "reason": "unreachable",
                "label": "Studio", "message": "Studio did not answer."}),
            ),
        };
        let failure = crate::LinkedFailure::from_error(&typed);
        assert_eq!(failure.reason, "unreachable");
        assert_eq!(failure.label.as_deref(), Some("Studio"));
        assert!(failure.retryable);
        let refused = ClientError::Rpc {
            message: "gone".to_owned(),
            error: Some(
                json!({"_tag": "PeerLinkThreadReadError", "reason": "thread_not_found",
                "label": null, "message": "gone"}),
            ),
        };
        assert!(!crate::LinkedFailure::from_error(&refused).retryable);
        // An environment from before this read answers with an unknown method.
        let old = ClientError::Rpc {
            message: "Unknown request".to_owned(),
            error: Some(json!({"_tag": "RpcClientError"})),
        };
        let failure = crate::LinkedFailure::from_error(&old);
        assert!(failure.reason.is_empty() && failure.retryable);
    }

    fn shell_thread_json(id: &str) -> serde_json::Value {
        let mut thread = thread_json(id);
        thread["status"] = json!("idle");
        thread["itemCount"] = json!(0);
        thread["visibleItemCount"] = json!(0);
        thread
    }

    #[test]
    fn replayed_shell_deltas_are_skipped() {
        let store = ShellStore::new();
        store.apply(
            serde_json::from_value(json!({"kind": "snapshot", "snapshot": {
                "schemaVersion": 2, "snapshotSequence": 20, "projects": [],
                "threads": [shell_thread_json("t")], "archivedThreads": []}}))
            .unwrap(),
        );
        let update = |seq: u64, title: &str| -> ShellStreamItem {
            let mut thread = shell_thread_json("t");
            thread["title"] = json!(title);
            serde_json::from_value(
                json!({"kind": "thread.updated", "sequence": seq, "location": "active", "thread": thread}),
            )
            .unwrap()
        };
        // The identity refresh that follows a snapshot carries no threads and must keep them.
        store.apply(
            serde_json::from_value(json!({"kind": "snapshot", "snapshot": {
                "schemaVersion": 2, "snapshotSequence": 20, "projects": [], "threads": [],
                "archivedThreads": []}, "resolvedRepositoryIdentityRoots": ["/w"]}))
            .unwrap(),
        );
        assert_eq!(store.snapshot().threads.len(), 1);
        store.apply(update(19, "older than snapshot"));
        assert_eq!(store.snapshot().threads[0].title, "t");
        store.apply(update(21, "new"));
        store.apply(update(21, "replayed"));
        assert_eq!(store.snapshot().threads[0].title, "new");
        assert_eq!(store.snapshot().last_sequence, 21);
    }
}
