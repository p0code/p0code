//! When a thread's change is worth telling the user about: the web's
//! `ThreadNotificationCoordinator` and its `.logic.ts` (`createThreadNotificationGate`), fed with
//! the shells the native client already holds.
//!
//! A thread notifies when it starts needing the user (an approval, a question, a failure, a usage
//! limit or a guest's message) and when a run completes, never on first sight (so opening the app
//! does not announce every thread), never for archived or snoozed threads or a run the user
//! stopped, and a wake from background work waits out a short grace so the run that follows it can
//! replace the news.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use p0_protocol::{RuntimeRequestKind, ThreadShell, ThreadStatus};

use super::inbox;
use super::shelves;

/// The push relay's completion confirmation: a final wake can start right after a progress wake.
const RELEASED_COMPLETION_GRACE_MS: i64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Input,
    Completion,
}

/// `resolveSidebarThreadStatus`, as far as notifications tell them apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Status {
    Approval,
    Input,
    Request,
    Waiting,
    Preparing,
    Working,
    Failed,
    Limited,
    Ready,
}

pub(super) fn status_of(thread: &ThreadShell) -> Status {
    let request = thread.pending_runtime_request.as_ref().map(|r| r.kind);
    match request {
        Some(RuntimeRequestKind::UserInput) => return Status::Input,
        Some(RuntimeRequestKind::AuthRefresh) | None => {}
        Some(_) => return Status::Approval,
    }
    if thread.pending_guest_message_count > 0 {
        return Status::Request;
    }
    let runtime = inbox::runtime_status(thread);
    if runtime == Some(ThreadStatus::Running) && thread.blocked_on_thread_wait {
        return Status::Waiting;
    }
    match runtime {
        Some(ThreadStatus::Preparing) => Status::Preparing,
        Some(
            ThreadStatus::Queued
            | ThreadStatus::Starting
            | ThreadStatus::Running
            | ThreadStatus::Waiting,
        ) => Status::Working,
        Some(ThreadStatus::Idle) => Status::Waiting,
        Some(ThreadStatus::Failed) => {
            if thread.last_error_class.as_deref() == Some("usage_limit") {
                Status::Limited
            } else {
                Status::Failed
            }
        }
        _ => Status::Ready,
    }
}

/// What a thread looked like when last seen.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Observation {
    status: Status,
    /// Status and request key, or status and run without a request, while the thread needs
    /// attention.
    attention: Option<String>,
    request_id: Option<String>,
    /// Idle, and the latest run completed.
    settled: bool,
    completed_at: Option<i64>,
    background_wake: bool,
}

fn millis(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn observe_thread(thread: &ThreadShell) -> Observation {
    let mut status = status_of(thread);
    // A failed run shows as ready when nothing else says so.
    if status == Status::Ready && thread.status == ThreadStatus::Failed {
        status = Status::Failed;
    }
    let needs_attention = matches!(
        status,
        Status::Input | Status::Request | Status::Approval | Status::Failed | Status::Limited
    );
    let request_id = needs_attention
        .then(|| {
            thread
                .pending_runtime_request
                .as_ref()
                .map(|r| r.id.clone())
        })
        .flatten()
        .filter(|_| matches!(status, Status::Input | Status::Approval));
    // Queued messages become the latest run while a request stays pending, so a request with an
    // id is keyed by that id alone and announces once.
    let attention = if !needs_attention {
        None
    } else if let Some(id) = &request_id {
        Some(format!("{status:?}:{id}"))
    } else {
        Some(format!(
            "{}:{status:?}",
            thread.latest_run_id.as_deref().unwrap_or("")
        ))
    };
    let completed = status == Status::Ready && thread.status == ThreadStatus::Completed;
    // A monitor wakes the agent once per line, so a progress wake's completion waits for it.
    let monitor_holds = thread.latest_run_background_wake
        && thread
            .pending_background_tasks
            .iter()
            .any(|t| t.kind == "monitor" && !t.task_id.starts_with("pull-request-watch:"));
    let settled = completed && !monitor_holds;
    let completed_at = thread.latest_run_completed_at.as_deref().and_then(millis);
    Observation {
        status,
        attention,
        request_id,
        settled,
        completed_at: if settled { completed_at } else { None },
        background_wake: thread.latest_run_background_wake,
    }
}

/// `isSnoozedForNotification`: a completion that landed during the snooze stays silenced even
/// when its update is processed after the wake.
fn snoozed_for_notification(thread: &ThreadShell, completed_at: Option<i64>, now: i64) -> bool {
    let at = |ms: i64| DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_else(Utc::now);
    if shelves::is_snoozed(thread, at(now)) {
        return true;
    }
    let Some(completed) = completed_at else {
        return false;
    };
    if thread
        .snoozed_at
        .as_deref()
        .and_then(millis)
        .is_some_and(|snoozed| completed < snoozed)
    {
        return false;
    }
    shelves::is_snoozed(thread, at(completed))
}

struct Release {
    at: i64,
    /// When it fires; `None` while paused.
    due: Option<i64>,
}

/// Decides which observations notify, and keeps what it needs between them.
#[derive(Default)]
struct Gate {
    /// The newest completion already notified, or deliberately skipped.
    handled: HashMap<String, i64>,
    releases: HashMap<String, Release>,
    /// Attention keys with a request id seen since the thread last stopped needing attention.
    attended: HashMap<String, HashSet<String>>,
}

struct Options {
    archived: bool,
    quiet: bool,
    snoozed: bool,
}

impl Gate {
    fn skip(&mut self, key: &str, at: Option<i64>) {
        if let Some(at) = at
            && at > self.handled.get(key).copied().unwrap_or(i64::MIN)
        {
            self.handled.insert(key.to_owned(), at);
        }
    }

    fn attend(&mut self, key: &str, prior: Option<&Observation>, next: &Observation) -> bool {
        let Some(attention) = &next.attention else {
            self.attended.remove(key);
            return false;
        };
        let Some(_) = &next.request_id else {
            return Some(attention) != prior.and_then(|p| p.attention.as_ref());
        };
        let seen = self.attended.entry(key.to_owned()).or_default();
        // The first sighting of a key announces it; later ones stay quiet.
        seen.insert(attention.clone())
    }

    fn observe(
        &mut self,
        key: &str,
        prior: Option<&Observation>,
        next: &Observation,
        options: &Options,
        now: i64,
    ) -> Option<Kind> {
        // The grace survives updates that keep the wake's completion; anything else cancels it.
        let silenced = options.archived || options.quiet || options.snoozed;
        if let Some(release) = self.releases.get_mut(key)
            && Some(release.at) == next.completed_at
            && !silenced
        {
            if release.due.is_none() {
                release.due = Some(now + RELEASED_COMPLETION_GRACE_MS);
            }
            return None;
        }
        self.releases.remove(key);
        // The first sighting, archived or snoozed threads, and stopped or silent runs never notify
        // completion.
        if prior.is_none() || silenced {
            self.skip(key, next.completed_at);
        }
        let fresh = self.attend(key, prior, next);
        if prior.is_none() || options.archived {
            return None;
        }
        if fresh {
            return Some(Kind::Input);
        }
        let at = next.completed_at?;
        if !next.settled || at <= self.handled.get(key).copied().unwrap_or(i64::MIN) {
            return None;
        }
        if next.background_wake {
            self.releases.insert(
                key.to_owned(),
                Release {
                    at,
                    due: Some(now + RELEASED_COMPLETION_GRACE_MS),
                },
            );
            return None;
        }
        self.handled.insert(key.to_owned(), at);
        Some(Kind::Completion)
    }

    /// Wake completions whose grace has run out.
    fn due(&mut self, now: i64) -> Vec<(String, Kind)> {
        let due: Vec<(String, i64)> = self
            .releases
            .iter()
            .filter(|(_, r)| r.due.is_some_and(|d| d <= now))
            .map(|(key, r)| (key.clone(), r.at))
            .collect();
        due.into_iter()
            .map(|(key, at)| {
                self.releases.remove(&key);
                self.handled.insert(key.clone(), at);
                (key, Kind::Completion)
            })
            .collect()
    }

    /// Stops the grace timers while the snapshot is stale; the next observation restarts them or
    /// drops them.
    fn pause(&mut self) {
        for release in self.releases.values_mut() {
            release.due = None;
        }
    }

    fn retain(&mut self, keys: &HashSet<&str>) {
        self.handled.retain(|k, _| keys.contains(k.as_str()));
        self.releases.retain(|k, _| keys.contains(k.as_str()));
        self.attended.retain(|k, _| keys.contains(k.as_str()));
    }

    fn next_due(&self) -> Option<i64> {
        self.releases.values().filter_map(|r| r.due).min()
    }
}

/// Watches the shell's threads and says which ones to tell the user about.
#[derive(Default)]
pub(super) struct ThreadNotifier {
    previous: HashMap<String, Observation>,
    gate: Gate,
}

impl ThreadNotifier {
    /// Takes in the threads as they are now; the ones that call for a notification, with why.
    pub(super) fn observe(&mut self, threads: &[ThreadShell], now: i64) -> Vec<(String, Kind)> {
        let mut next = HashMap::new();
        let mut changed = Vec::new();
        for thread in threads {
            let state = observe_thread(thread);
            changed.push((
                thread,
                self.previous.get(&thread.id).cloned(),
                state.clone(),
            ));
            next.insert(thread.id.clone(), state);
        }
        self.previous = next;
        self.gate
            .retain(&threads.iter().map(|t| t.id.as_str()).collect());
        let mut out = Vec::new();
        for (thread, prior, state) in changed {
            let options = Options {
                archived: thread.archived_at.is_some(),
                quiet: thread.latest_run_stop_requested,
                snoozed: snoozed_for_notification(thread, state.completed_at, now),
            };
            if let Some(kind) = self
                .gate
                .observe(&thread.id, prior.as_ref(), &state, &options, now)
            {
                out.push((thread.id.clone(), kind));
            }
        }
        out
    }

    /// Wake completions whose grace has run out.
    pub(super) fn due(&mut self, now: i64) -> Vec<(String, Kind)> {
        self.gate.due(now)
    }

    pub(super) fn next_due(&self) -> Option<i64> {
        self.gate.next_due()
    }

    /// The shells are stale (the connection dropped): what comes next is compared with what was
    /// seen, not announced as new.
    pub(super) fn pause(&mut self) {
        self.gate.pause();
    }

    /// What the thread needs, for the toast's wording; `None` once it no longer does.
    pub(super) fn status(&self, id: &str) -> Option<Status> {
        self.previous.get(id).map(|o| o.status)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn thread(extra: Value) -> ThreadShell {
        let mut value = json!({
            "id": "t", "projectId": "p", "title": "Fix it", "providerInstanceId": "x",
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

    fn running() -> ThreadShell {
        thread(json!({"status": "running", "latestRunId": "r1", "activeRunId": "r1"}))
    }

    fn completed(at: &str) -> ThreadShell {
        thread(json!({
            "status": "completed", "latestRunId": "r1", "latestRunCompletedAt": at,
        }))
    }

    fn asking(kind: &str, id: &str) -> ThreadShell {
        thread(json!({
            "status": "waiting", "latestRunId": "r1", "activeRunId": "r1",
            "pendingRuntimeRequest": {"id": id, "kind": kind, "createdAt": "2026-01-01T00:00:00Z"},
        }))
    }

    const NOW: i64 = 1_800_000_000_000;

    #[test]
    fn the_first_sighting_is_silent() {
        let mut n = ThreadNotifier::default();
        assert!(
            n.observe(&[completed("2026-01-02T00:00:00Z")], NOW)
                .is_empty()
        );
        assert!(n.observe(&[asking("command", "q")], NOW).len() == 1);
    }

    #[test]
    fn a_completed_run_notifies_once() {
        let mut n = ThreadNotifier::default();
        n.observe(&[running()], NOW);
        let done = completed("2026-12-01T00:00:00Z");
        assert_eq!(
            n.observe(std::slice::from_ref(&done), NOW + 1),
            [("t".to_owned(), Kind::Completion)]
        );
        assert!(n.observe(std::slice::from_ref(&done), NOW + 2).is_empty());
    }

    #[test]
    fn a_request_notifies_once_even_if_the_shell_repeats_it() {
        let mut n = ThreadNotifier::default();
        n.observe(&[running()], NOW);
        let ask = asking("command", "q1");
        assert_eq!(
            n.observe(std::slice::from_ref(&ask), NOW + 1),
            [("t".to_owned(), Kind::Input)]
        );
        assert!(n.observe(std::slice::from_ref(&ask), NOW + 2).is_empty());
        // A queued message becomes the latest run while the request stays pending: same news.
        let queued = thread(json!({
            "status": "waiting", "latestRunId": "r2", "activeRunId": "r1",
            "pendingRuntimeRequest": {"id": "q1", "kind": "command", "createdAt": "2026-01-01T00:00:00Z"},
        }));
        assert!(n.observe(std::slice::from_ref(&queued), NOW + 3).is_empty());
        assert_eq!(
            n.observe(&[asking("command", "q2")], NOW + 4).len(),
            1,
            "a new request announces"
        );
    }

    #[test]
    fn a_stopped_snoozed_or_archived_thread_stays_quiet() {
        let quiet = |extra: Value| {
            let mut n = ThreadNotifier::default();
            n.observe(&[running()], NOW);
            let mut value = json!({
                "status": "completed", "latestRunId": "r1",
                "latestRunCompletedAt": "2026-12-01T00:00:00Z",
            });
            value
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            n.observe(&[thread(value)], NOW + 1).is_empty()
        };
        assert!(quiet(json!({"latestRunStopRequested": true})));
        assert!(quiet(json!({"archivedAt": "2026-12-01T00:00:00Z"})));
        assert!(quiet(
            json!({"snoozedUntil": "9000-01-01T00:00:00Z", "snoozedAt": "2026-01-01T00:00:00Z"})
        ));
        assert!(!quiet(json!({})));
    }

    #[test]
    fn a_failure_and_a_usage_limit_are_told_apart() {
        let failed = thread(json!({"status": "failed", "latestRunId": "r1"}));
        assert_eq!(status_of(&failed), Status::Failed);
        let limited = thread(json!({
            "status": "failed", "latestRunId": "r1", "lastErrorClass": "usage_limit",
        }));
        assert_eq!(status_of(&limited), Status::Limited);
        assert_eq!(status_of(&asking("user_input", "q")), Status::Input);
        assert_eq!(status_of(&asking("permission", "q")), Status::Approval);
        assert_eq!(
            status_of(&thread(json!({"pendingGuestMessageCount": 1}))),
            Status::Request
        );
    }

    #[test]
    fn a_wake_completion_waits_for_the_grace_and_a_new_run_cancels_it() {
        let mut n = ThreadNotifier::default();
        n.observe(&[running()], NOW);
        let wake = thread(json!({
            "status": "completed", "latestRunId": "r1", "latestRunBackgroundWake": true,
            "latestRunCompletedAt": "2026-12-01T00:00:00Z",
        }));
        assert!(n.observe(std::slice::from_ref(&wake), NOW + 1).is_empty());
        assert_eq!(n.next_due(), Some(NOW + 1 + RELEASED_COMPLETION_GRACE_MS));
        assert!(n.due(NOW + 1000).is_empty());
        assert_eq!(
            n.due(NOW + 1 + RELEASED_COMPLETION_GRACE_MS),
            [("t".to_owned(), Kind::Completion)]
        );

        let mut n = ThreadNotifier::default();
        n.observe(&[running()], NOW);
        n.observe(std::slice::from_ref(&wake), NOW + 1);
        n.observe(&[running()], NOW + 2);
        assert_eq!(n.next_due(), None, "the next run replaced the news");
    }
}
