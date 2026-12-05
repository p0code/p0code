//! The Working section: which threads fold into it and when they come back, as the web's
//! `threadInbox.ts` decides (`isThreadWorking`, `createInboxReturnTracker`,
//! `sortInboxThreadsByReturn`, `sortWorkingThreadsBySend`).
//!
//! A thread is working while a run executes and nothing waits on the user. It returns to the top
//! of the inbox when the run ends, with a short grace so a continuation that starts at once does
//! not flash it out and in.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use p0_protocol::{ProviderInteractionMode, RuntimeRequestKind, ThreadShell, ThreadStatus};

use super::shelves;

/// How long a thread that stopped working keeps reading as working: an orchestrator run can end
/// moments before its continuation starts.
const EXIT_GRACE_MS: i64 = 2_000;
/// A run that ended this long ago has no continuation about to start, so there is no grace; the
/// margin is wide enough that a clock running ahead of the server does not cancel it.
const STALE_EXIT_MS: i64 = 60_000;

fn millis(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn is_active(status: ThreadStatus) -> bool {
    status.is_active()
}

/// An approval or a permission prompt: any request but a question or a sign-in refresh.
fn has_pending_approval(thread: &ThreadShell) -> bool {
    thread.pending_runtime_request.as_ref().is_some_and(|r| {
        !matches!(
            r.kind,
            RuntimeRequestKind::UserInput | RuntimeRequestKind::AuthRefresh
        )
    })
}

fn has_pending_question(thread: &ThreadShell) -> bool {
    thread
        .pending_runtime_request
        .as_ref()
        .is_some_and(|r| matches!(r.kind, RuntimeRequestKind::UserInput))
}

/// The thread's runtime status (`shellRuntime`): `None` for a thread that never ran, and idle
/// while background work the agent waits on holds the run open.
pub(super) fn runtime_status(thread: &ThreadShell) -> Option<ThreadStatus> {
    let holds = thread
        .pending_background_tasks
        .iter()
        .any(|t| t.holds_completion());
    let park_at_idle = holds && thread.status != ThreadStatus::Failed;
    if thread.latest_run_id.is_none() && !park_at_idle {
        return None;
    }
    Some(if park_at_idle {
        ThreadStatus::Idle
    } else {
        thread.activity_run_status.unwrap_or(thread.status)
    })
}

/// The web's `isThreadWorking`. Subagent requests are not considered: the native client lists no
/// subagent threads.
pub(super) fn is_working(thread: &ThreadShell) -> bool {
    if has_pending_approval(thread) || has_pending_question(thread) {
        return false;
    }
    let status = runtime_status(thread);
    // A failed run returns to the inbox even while background work holds the thread.
    if status == Some(ThreadStatus::Failed) {
        return false;
    }
    let background = !thread.pending_background_tasks.is_empty();
    let alive = match status {
        Some(status) => is_active(status) || background || status == ThreadStatus::Idle,
        None => false,
    };
    if !alive {
        return false;
    }
    let run_settled = thread.latest_run_id.is_some()
        && !is_active(thread.status)
        && thread.active_run_id != thread.latest_run_id;
    !(thread.interaction_mode == ProviderInteractionMode::Plan
        && thread.has_actionable_proposed_plan
        && run_settled)
}

/// What needs the user's attention, which ends the grace at once.
fn is_actionable(thread: &ThreadShell) -> bool {
    has_pending_approval(thread)
        || has_pending_question(thread)
        || thread.pending_guest_message_count > 0
        || (thread.interaction_mode == ProviderInteractionMode::Plan
            && thread.has_actionable_proposed_plan)
        || thread.last_error.is_some()
        || thread.status == ThreadStatus::Failed
}

/// Where a working thread is placed, so a manual move (pin, settle, snooze, drag) is told from
/// the thread merely stopping.
fn placement(thread: &ThreadShell) -> String {
    format!(
        "{:?}",
        (
            &thread.archived_at,
            &thread.deleted_at,
            &thread.pinned_at,
            &thread.settled_override,
            &thread.settled_at,
            &thread.snoozed_at,
            &thread.snoozed_until,
            &thread.active_order_key,
        )
    )
}

struct Tracked {
    working: bool,
    deadline: Option<i64>,
    placement: Option<String>,
}

/// Remembers which threads were working so one that just stopped stays in the Working section
/// for a moment, and when each came back for ordering. Keep one for the life of the window.
#[derive(Default)]
pub(super) struct InboxTracker {
    states: HashMap<String, Tracked>,
    returns: HashMap<String, i64>,
}

impl InboxTracker {
    /// Takes in the shells as they are now. Call it when they change and when the deadline from
    /// [`InboxTracker::next_deadline`] passes.
    pub(super) fn observe(&mut self, threads: &[ThreadShell], at: i64) {
        let observed = DateTime::<Utc>::from_timestamp_millis(at).unwrap_or_else(Utc::now);
        let mut present = std::collections::HashSet::new();
        for thread in threads {
            present.insert(thread.id.as_str());
            let previous = self.states.get(&thread.id);
            let actual = is_working(thread);
            let was_working = previous.is_some_and(|p| p.working);
            let placed = (actual || was_working).then(|| placement(thread));
            let moved = previous.is_some_and(|p| p.placement != placed);
            let excluded = thread.archived_at.is_some()
                || thread.deleted_at.is_some()
                || thread.pinned_at.is_some()
                || thread.settled_override.as_deref() == Some("settled")
                || shelves::is_snoozed(thread, observed);
            let ended_at = thread
                .latest_run_completed_at
                .as_deref()
                .or_else(|| {
                    matches!(
                        thread.status,
                        ThreadStatus::Idle
                            | ThreadStatus::Completed
                            | ThreadStatus::Failed
                            | ThreadStatus::Interrupted
                            | ThreadStatus::Cancelled
                            | ThreadStatus::RolledBack
                    )
                    .then_some(thread.updated_at.as_str())
                })
                .and_then(millis);
            let ended_long_ago = ended_at.is_some_and(|ended| ended <= at - STALE_EXIT_MS);
            let deadline = (!actual
                && was_working
                && !is_actionable(thread)
                && !moved
                && !excluded
                && !ended_long_ago)
                .then(|| {
                    previous
                        .and_then(|p| p.deadline)
                        .unwrap_or(at + EXIT_GRACE_MS)
                });
            let working = actual || deadline.is_some_and(|d| d > at);
            if was_working && !working {
                self.returns.insert(thread.id.clone(), at);
            }
            self.states.insert(
                thread.id.clone(),
                Tracked {
                    working,
                    deadline: if working { deadline } else { None },
                    placement: placed,
                },
            );
        }
        self.states.retain(|id, _| present.contains(id.as_str()));
        self.returns.retain(|id, _| present.contains(id.as_str()));
    }

    /// When the earliest grace ends, so the sidebar can move that row.
    pub(super) fn next_deadline(&self) -> Option<i64> {
        self.states.values().filter_map(|s| s.deadline).min()
    }

    /// Working as observed, else as the shell says for a thread not observed yet.
    pub(super) fn is_working(&self, thread: &ThreadShell) -> bool {
        self.states
            .get(&thread.id)
            .map_or_else(|| is_working(thread), |s| s.working)
    }

    fn returned_at(&self, id: &str) -> Option<i64> {
        self.returns.get(id).copied()
    }

    /// The threads that return to the inbox top first: `sortInboxThreadsByReturn`.
    pub(super) fn sort_by_return(&self, threads: &mut [&ThreadShell]) {
        let stamp = |t: &ThreadShell| {
            let at = |iso: Option<&str>| iso.and_then(millis).unwrap_or(0);
            at(Some(&t.created_at))
                .max(at(t.unsettled_at.as_deref()))
                .max(at(t.latest_run_requested_at.as_deref()))
                .max(at(t.latest_run_completed_at.as_deref()))
                .max(self.returned_at(&t.id).unwrap_or(0))
        };
        threads.sort_by_cached_key(|t| (std::cmp::Reverse(stamp(t)), t.id.clone()));
    }
}

/// `sortWorkingThreadsBySend`: the thread the user wrote to last first.
pub(super) fn sort_by_send(threads: &mut [&ThreadShell]) {
    let stamp = |t: &ThreadShell| {
        let at = |iso: Option<&str>| iso.and_then(millis).unwrap_or(0);
        at(Some(&t.created_at)).max(at(t
            .latest_user_authored_message_at
            .as_deref()
            .or(t.latest_run_requested_at.as_deref())))
    };
    threads.sort_by_cached_key(|t| (std::cmp::Reverse(stamp(t)), t.id.clone()));
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn thread(id: &str, extra: Value) -> ThreadShell {
        let mut value = json!({
            "id": id, "projectId": "p", "title": id,
            "providerInstanceId": "x",
            "modelSelection": {"instanceId": "x", "model": "m"},
            "runtimeMode": "full-access", "interactionMode": "default",
            "status": "idle", "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z",
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn running(id: &str) -> ThreadShell {
        thread(
            id,
            json!({"status": "running", "latestRunId": "r1", "activeRunId": "r1"}),
        )
    }

    fn done(id: &str, completed: &str) -> ThreadShell {
        thread(
            id,
            json!({
                "status": "completed", "latestRunId": "r1", "activeRunId": null,
                "latestRunCompletedAt": completed, "updatedAt": completed,
            }),
        )
    }

    #[test]
    fn a_running_thread_works_and_a_waiting_one_does_not() {
        assert!(is_working(&running("a")));
        let approval = thread(
            "b",
            json!({
                "status": "running", "latestRunId": "r1", "activeRunId": "r1",
                "pendingRuntimeRequest": {"id": "q", "kind": "command", "createdAt": "2026-01-01T00:00:00Z"},
            }),
        );
        assert!(!is_working(&approval));
        let question = thread(
            "c",
            json!({
                "status": "running", "latestRunId": "r1", "activeRunId": "r1",
                "pendingRuntimeRequest": {"id": "q", "kind": "user_input", "createdAt": "2026-01-01T00:00:00Z"},
            }),
        );
        assert!(!is_working(&question));
    }

    #[test]
    fn a_thread_that_never_ran_or_failed_is_not_working() {
        assert!(!is_working(&thread("a", json!({}))));
        let failed = thread(
            "b",
            json!({"status": "failed", "latestRunId": "r1", "pendingBackgroundTasks": [{"kind": "background_task"}]}),
        );
        assert!(!is_working(&failed));
    }

    #[test]
    fn background_work_keeps_an_idle_thread_working() {
        let parked = thread(
            "a",
            json!({
                "status": "completed", "latestRunId": "r1",
                "pendingBackgroundTasks": [{"kind": "background_task"}],
            }),
        );
        assert!(is_working(&parked));
    }

    #[test]
    fn a_plan_waiting_for_approval_has_stopped_working() {
        let plan = thread(
            "a",
            json!({
                "status": "idle", "latestRunId": "r1", "interactionMode": "plan",
                "hasActionableProposedPlan": true,
                "pendingBackgroundTasks": [{"kind": "background_task"}],
            }),
        );
        assert!(!is_working(&plan));
    }

    #[test]
    fn a_thread_that_just_stopped_keeps_its_place_for_the_grace() {
        let mut tracker = InboxTracker::default();
        let t0 = 1_000_000_000_000;
        tracker.observe(&[running("a")], t0);
        assert!(tracker.is_working(&running("a")));

        let now = chrono::DateTime::from_timestamp_millis(t0 + 500)
            .unwrap()
            .to_rfc3339();
        let stopped = done("a", &now);
        tracker.observe(std::slice::from_ref(&stopped), t0 + 500);
        assert!(tracker.is_working(&stopped), "inside the grace");
        assert_eq!(tracker.next_deadline(), Some(t0 + 500 + EXIT_GRACE_MS));

        tracker.observe(std::slice::from_ref(&stopped), t0 + 500 + EXIT_GRACE_MS);
        assert!(!tracker.is_working(&stopped), "after it");
        assert_eq!(tracker.next_deadline(), None);
        assert_eq!(tracker.returned_at("a"), Some(t0 + 500 + EXIT_GRACE_MS));
    }

    #[test]
    fn a_thread_that_needs_the_user_returns_at_once() {
        let mut tracker = InboxTracker::default();
        let t0 = 1_000_000_000_000;
        tracker.observe(&[running("a")], t0);
        let asking = thread(
            "a",
            json!({
                "status": "waiting", "latestRunId": "r1", "activeRunId": "r1",
                "pendingRuntimeRequest": {"id": "q", "kind": "command", "createdAt": "2026-01-01T00:00:00Z"},
            }),
        );
        tracker.observe(std::slice::from_ref(&asking), t0 + 100);
        assert!(!tracker.is_working(&asking));
        assert_eq!(tracker.returned_at("a"), Some(t0 + 100));
    }

    #[test]
    fn a_thread_the_user_settled_does_not_wait_out_the_grace() {
        let mut tracker = InboxTracker::default();
        let t0 = 1_000_000_000_000;
        tracker.observe(&[running("a")], t0);
        let settled = thread(
            "a",
            json!({"status": "completed", "latestRunId": "r1", "settledOverride": "settled"}),
        );
        tracker.observe(std::slice::from_ref(&settled), t0 + 100);
        assert!(!tracker.is_working(&settled));
    }

    #[test]
    fn returned_threads_lead_the_inbox_and_working_ones_follow_the_last_send() {
        let mut tracker = InboxTracker::default();
        let t0 = 1_700_000_000_000;
        tracker.observe(&[running("old")], t0);
        let old = done("old", "2023-11-14T22:13:21Z");
        tracker.observe(std::slice::from_ref(&old), t0 + 1_000_000);
        let newer = thread("newer", json!({"createdAt": "2020-01-01T00:00:00Z"}));
        let mut list = vec![&newer, &old];
        tracker.sort_by_return(&mut list);
        assert_eq!(list[0].id, "old");

        let a = thread(
            "a",
            json!({"latestUserAuthoredMessageAt": "2026-03-01T00:00:00Z"}),
        );
        let b = thread(
            "b",
            json!({"latestUserAuthoredMessageAt": "2026-04-01T00:00:00Z"}),
        );
        let mut working = vec![&a, &b];
        sort_by_send(&mut working);
        assert_eq!(working[0].id, "b");
    }
}
