//! What the issue page reads (`IssueListEntry`, `IssueDetail`, `packages/contracts/src/issue.ts`)
//! and its list rules (`issueList.ts`, `state/issues.ts`, `issuePresentation.ts`).

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{Value, json};

pub(super) use super::pr_data::{Actor, Label};

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueState {
    /// `open` or `closed`.
    pub category: String,
    pub name: String,
    pub close_reason: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueEntry {
    pub project_id: String,
    pub project_title: String,
    pub tracker: String,
    pub host: String,
    pub scope: String,
    pub key: String,
    pub display_key: String,
    pub title: String,
    pub url: String,
    pub author: Option<Actor>,
    pub state: IssueState,
    pub created_at: String,
    pub updated_at: String,
    pub closed_at: Option<String>,
    pub assignees: Vec<Actor>,
    pub labels: Vec<Label>,
    pub comment_count: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct TrackerCaps {
    pub search: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct TrackerInfo {
    pub tracker: String,
    pub host: String,
    pub project_count: u64,
    pub capabilities: Option<TrackerCaps>,
    pub configured: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueProjectError {
    pub project_title: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueListResult {
    pub trackers: Vec<TrackerInfo>,
    pub entries: Vec<IssueEntry>,
    pub errors: Vec<IssueProjectError>,
    pub next_cursors: HashMap<String, String>,
}

/// What the list holds: every row read so far, the trackers that answered and what is left.
#[derive(Debug, Clone, Default)]
pub(super) struct IssueList {
    pub trackers: Vec<TrackerInfo>,
    pub entries: Vec<IssueEntry>,
    pub errors: Vec<IssueProjectError>,
    pub next_cursors: HashMap<String, String>,
}

impl IssueList {
    pub fn from_first_page(result: IssueListResult) -> Self {
        let mut list = Self {
            trackers: result.trackers,
            entries: Vec::new(),
            errors: result.errors,
            next_cursors: result.next_cursors,
        };
        list.entries = dedupe(result.entries);
        list
    }

    /// `mergeIssueListPage`: a following page joins the rows already read, a row seen again keeps
    /// its newest copy, and the cursors are those the page left.
    pub fn merge_page(&mut self, page: IssueListResult) {
        let mut rows = std::mem::take(&mut self.entries);
        for entry in page.entries {
            match rows.iter_mut().find(|e| e.url == entry.url) {
                Some(existing) => *existing = entry,
                None => rows.push(entry),
            }
        }
        self.entries = rows;
        self.errors.extend(page.errors);
        self.next_cursors = page.next_cursors;
    }

    pub fn has_more(&self) -> bool {
        !self.next_cursors.is_empty()
    }
}

/// One row per issue URL, the first one read winning.
fn dedupe(entries: Vec<IssueEntry>) -> Vec<IssueEntry> {
    let mut seen: Vec<String> = Vec::new();
    entries
        .into_iter()
        .filter(|e| {
            if seen.contains(&e.url) {
                false
            } else {
                seen.push(e.url.clone());
                true
            }
        })
        .collect()
}

#[derive(Debug, Clone, Default)]
pub(super) struct TrackerGroup {
    pub tracker: String,
    pub host: String,
    pub info: Option<TrackerInfo>,
    pub entries: Vec<IssueEntry>,
    pub errors: Vec<IssueProjectError>,
}

/// The rows by tracker and host, sorted by `"<tracker> <host>"`, each group newest first by the
/// sort asked for. A tracker without search takes the typed text as a filter on key and title.
pub(super) fn group_by_tracker(
    list: &IssueList,
    query: &str,
    by_created: bool,
) -> Vec<TrackerGroup> {
    let mut groups: Vec<TrackerGroup> = list
        .trackers
        .iter()
        .map(|info| TrackerGroup {
            tracker: info.tracker.clone(),
            host: info.host.clone(),
            info: Some(info.clone()),
            ..TrackerGroup::default()
        })
        .collect();
    let needle = query.trim().to_lowercase();
    for entry in &list.entries {
        let index = match groups
            .iter()
            .position(|g| g.tracker == entry.tracker && g.host.eq_ignore_ascii_case(&entry.host))
        {
            Some(i) => i,
            None => {
                groups.push(TrackerGroup {
                    tracker: entry.tracker.clone(),
                    host: entry.host.clone(),
                    ..TrackerGroup::default()
                });
                groups.len() - 1
            }
        };
        let searches = groups[index]
            .info
            .as_ref()
            .and_then(|i| i.capabilities.as_ref())
            .is_some_and(|c| c.search);
        if !needle.is_empty() && !searches {
            let hay = format!("{} {}", entry.title, entry.display_key).to_lowercase();
            if !hay.contains(&needle) {
                continue;
            }
        }
        groups[index].entries.push(entry.clone());
    }
    for group in &mut groups {
        group.entries.sort_by(|a, b| {
            let (l, r) = if by_created {
                (&a.created_at, &b.created_at)
            } else {
                (&a.updated_at, &b.updated_at)
            };
            r.cmp(l)
        });
    }
    groups.sort_by_key(|g| format!("{} {}", g.tracker, g.host).to_lowercase());
    groups
}

/// What makes one issue one row: not its URL, which a tracker may repeat.
pub(super) fn identity(entry: &IssueEntry) -> String {
    format!(
        "{}\0{}\0{}\0{}\0{}",
        entry.project_id,
        entry.tracker,
        entry.host.to_lowercase(),
        entry.scope.to_lowercase(),
        entry.key
    )
}

pub(super) fn selection_wire(entry: &IssueEntry) -> Value {
    json!({
        "projectId": entry.project_id,
        "tracker": entry.tracker,
        "host": entry.host,
        "scope": entry.scope,
        "key": entry.key,
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueCaps {
    pub comment: bool,
    pub edit: bool,
    pub reactions: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssuePerms {
    pub set_state: bool,
    pub comment: bool,
    pub edit: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Reaction {
    pub content: String,
    pub count: u64,
    pub viewer_has_reacted: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueComment {
    pub id: String,
    pub author: Option<Actor>,
    pub body: String,
    pub created_at: String,
    pub reactions: Option<Vec<Reaction>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct EventReference {
    pub url: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueEvent {
    pub id: String,
    pub kind: String,
    pub actor: Option<Actor>,
    pub created_at: String,
    pub detail: Option<String>,
    pub reference: Option<EventReference>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct LinkedPullRequest {
    pub repository: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub is_draft: bool,
    pub closes_issue: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct IssueDetail {
    pub project_id: String,
    pub tracker: String,
    pub host: String,
    pub scope: String,
    pub key: String,
    pub display_key: String,
    pub title: String,
    pub url: String,
    pub author: Option<Actor>,
    pub state: IssueState,
    pub created_at: String,
    pub updated_at: String,
    pub closed_at: Option<String>,
    pub assignees: Vec<Actor>,
    pub labels: Vec<Label>,
    pub writable: bool,
    pub capabilities: IssueCaps,
    pub viewer_permissions: IssuePerms,
    pub states: Vec<IssueState>,
    pub body: String,
    pub reactions: Option<Vec<Reaction>>,
    pub comments: Vec<IssueComment>,
    pub comments_cursor: Option<String>,
    pub events: Vec<IssueEvent>,
    pub linked_pull_requests: Vec<LinkedPullRequest>,
}

impl IssueDetail {
    pub fn reference(&self) -> Value {
        json!({
            "projectId": self.project_id,
            "tracker": self.tracker,
            "host": self.host,
            "scope": self.scope,
            "key": self.key,
        })
    }

    /// `issuePermissions`: why writing is refused, if it is. The desktop session holds every
    /// scope, so only the issue's own scope can block.
    pub fn blocked(&self) -> Option<&'static str> {
        (!self.writable)
            .then_some("This issue is outside every project's own scope, so it is read-only here.")
    }

    pub fn can_comment(&self) -> bool {
        self.blocked().is_none() && self.capabilities.comment && self.viewer_permissions.comment
    }

    pub fn can_edit(&self) -> bool {
        self.blocked().is_none() && self.capabilities.edit && self.viewer_permissions.edit
    }

    pub fn can_react(&self) -> bool {
        self.blocked().is_none() && self.capabilities.reactions
    }

    /// The states the state menu offers: the others of `states`, when the viewer may change it.
    pub fn other_states(&self) -> Vec<&IssueState> {
        if self.blocked().is_some() || !self.viewer_permissions.set_state {
            return Vec::new();
        }
        self.states
            .iter()
            .filter(|s| s.name != self.state.name)
            .collect()
    }
}

/// The web's glyph for a state: open, closed as done, closed as not planned.
pub(super) fn state_icon(state: &IssueState) -> &'static str {
    if state.category == "open" {
        "circle-dot"
    } else if state
        .close_reason
        .as_deref()
        .is_some_and(|reason| reason != "completed")
    {
        "circle-slash"
    } else {
        "circle-check"
    }
}

/// The reactions in the order the web offers them, with their emoji.
pub(super) const REACTIONS: [(&str, &str); 8] = [
    ("thumbs-up", "👍"),
    ("thumbs-down", "👎"),
    ("laugh", "😄"),
    ("hooray", "🎉"),
    ("confused", "😕"),
    ("heart", "❤️"),
    ("rocket", "🚀"),
    ("eyes", "👀"),
];

/// `closeReason` as a lower-case phrase: dashes and underscores become spaces.
fn reason_words(reason: &str) -> String {
    reason.replace(['-', '_'], " ").to_lowercase()
}

/// The sentence an event makes after its actor, as `issuePresentation.ts` words it. The message
/// templates are the web's English text, resolved by the caller's catalog.
pub(super) fn event_sentence(
    event: &IssueEvent,
    tr: &impl Fn(&str, &[(&str, &str)]) -> String,
) -> String {
    let detail = event.detail.as_deref().filter(|d| !d.trim().is_empty());
    match (event.kind.as_str(), detail) {
        ("closed", Some(reason)) => tr(
            "closed this as {reason}",
            &[("reason", &reason_words(reason))],
        ),
        ("closed", None) => tr("closed this", &[]),
        ("reopened", _) => tr("reopened this", &[]),
        ("labeled", Some(label)) => tr("added the {label} label", &[("label", label)]),
        ("labeled", None) => tr("added a label", &[]),
        ("unlabeled", Some(label)) => tr("removed the {label} label", &[("label", label)]),
        ("unlabeled", None) => tr("removed a label", &[]),
        ("assigned", Some(person)) => tr("assigned {person}", &[("person", person)]),
        ("assigned", None) => tr("assigned someone", &[]),
        ("unassigned", Some(person)) => tr("unassigned {person}", &[("person", person)]),
        ("unassigned", None) => tr("unassigned someone", &[]),
        ("renamed", Some(title)) => tr("renamed this to “{title}”", &[("title", title)]),
        ("renamed", None) => tr("renamed this", &[]),
        ("referenced", Some(source)) => tr("referenced this from {source}", &[("source", source)]),
        ("referenced", None) => tr("referenced this", &[]),
        ("state-changed", Some(state)) => tr("moved this to {state}", &[("state", state)]),
        _ => tr("changed the state", &[]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(url: &str, extra: Value) -> IssueEntry {
        let mut value = json!({
            "projectId": "p", "projectTitle": "app", "tracker": "github", "host": "github.com",
            "scope": "acme/app", "key": "1", "displayKey": "#1", "title": "Crash on start",
            "url": url, "author": null, "state": {"category": "open", "name": "Open"},
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-02T00:00:00Z",
            "closedAt": null, "assignees": [], "labels": [], "commentCount": 0,
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn result(entries: Vec<IssueEntry>, cursors: &[(&str, &str)]) -> IssueListResult {
        IssueListResult {
            trackers: vec![TrackerInfo {
                tracker: "github".into(),
                host: "github.com".into(),
                configured: true,
                ..TrackerInfo::default()
            }],
            entries,
            errors: vec![],
            next_cursors: cursors
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
        }
    }

    #[test]
    fn a_list_result_decodes_with_the_servers_field_names() {
        let decoded: IssueListResult = serde_json::from_value(json!({
            "viewers": {"github.com": "ann"},
            "trackers": [{"tracker": "github", "host": "github.com", "projectCount": 2,
                "capabilities": {"search": true, "create": true}, "configured": true, "detail": null}],
            "entries": [{"projectId": "p", "projectTitle": "app", "tracker": "github",
                "host": "github.com", "scope": "acme/app", "key": "7", "displayKey": "#7",
                "title": "T", "url": "u", "author": {"login": "ann", "name": null, "avatarUrl": null},
                "state": {"category": "closed", "name": "Closed", "closeReason": "not_planned"},
                "createdAt": "c", "updatedAt": "u", "closedAt": "x",
                "assignees": [], "labels": [{"name": "bug", "color": "d73a4a"}], "commentCount": 3}],
            "errors": [], "nextCursors": {"github.com acme/app": "abc"},
        }))
        .unwrap();
        assert_eq!(decoded.entries[0].display_key, "#7");
        assert_eq!(
            decoded.entries[0].state.close_reason.as_deref(),
            Some("not_planned")
        );
        assert_eq!(decoded.entries[0].comment_count, 3);
        assert!(decoded.trackers[0].capabilities.as_ref().unwrap().search);
    }

    #[test]
    fn the_first_page_drops_a_row_seen_twice() {
        let list = IssueList::from_first_page(result(
            vec![
                entry("u1", json!({})),
                entry("u1", json!({"title": "dup"})),
                entry("u2", json!({})),
            ],
            &[],
        ));
        assert_eq!(list.entries.len(), 2);
        assert_eq!(list.entries[0].title, "Crash on start");
        assert!(!list.has_more());
    }

    #[test]
    fn a_following_page_joins_the_rows_and_replaces_the_cursors() {
        let mut list = IssueList::from_first_page(result(
            vec![entry("u1", json!({}))],
            &[("github.com acme/app", "a")],
        ));
        assert!(list.has_more());
        list.merge_page(result(
            vec![
                entry("u1", json!({"title": "renamed"})),
                entry("u2", json!({})),
            ],
            &[],
        ));
        assert_eq!(list.entries.len(), 2);
        assert_eq!(list.entries[0].title, "renamed");
        assert!(!list.has_more());
    }

    #[test]
    fn groups_sort_by_tracker_and_rows_by_the_sort_asked_for() {
        let mut list = IssueList::from_first_page(result(
            vec![
                entry(
                    "u1",
                    json!({"createdAt": "2026-01-03T00:00:00Z", "updatedAt": "2026-01-03T00:00:00Z"}),
                ),
                entry(
                    "u2",
                    json!({"createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-09T00:00:00Z"}),
                ),
                entry(
                    "u3",
                    json!({"tracker": "gitlab", "host": "gitlab.example.test"}),
                ),
            ],
            &[],
        ));
        list.trackers.push(TrackerInfo {
            tracker: "gitlab".into(),
            host: "gitlab.example.test".into(),
            ..TrackerInfo::default()
        });
        let by_update = group_by_tracker(&list, "", false);
        assert_eq!(by_update[0].tracker, "github");
        assert_eq!(by_update[0].entries[0].url, "u2");
        assert_eq!(by_update[1].tracker, "gitlab");
        let by_creation = group_by_tracker(&list, "", true);
        assert_eq!(by_creation[0].entries[0].url, "u1");
    }

    #[test]
    fn a_tracker_without_search_filters_the_typed_text_here() {
        let list = IssueList::from_first_page(result(
            vec![
                entry("u1", json!({})),
                entry("u2", json!({"title": "Other", "displayKey": "#2"})),
            ],
            &[],
        ));
        let found = group_by_tracker(&list, "other", false);
        assert_eq!(found[0].entries.len(), 1);
        assert_eq!(found[0].entries[0].url, "u2");
        // A tracker that searches already narrowed the rows.
        let mut searching = list.clone();
        searching.trackers[0].capabilities = Some(TrackerCaps { search: true });
        assert_eq!(
            group_by_tracker(&searching, "other", false)[0]
                .entries
                .len(),
            2
        );
    }

    #[test]
    fn state_glyphs_tell_done_from_not_planned() {
        let state = |category: &str, reason: Option<&str>| IssueState {
            category: category.into(),
            name: "x".into(),
            close_reason: reason.map(str::to_owned),
        };
        assert_eq!(state_icon(&state("open", None)), "circle-dot");
        assert_eq!(
            state_icon(&state("closed", Some("completed"))),
            "circle-check"
        );
        assert_eq!(state_icon(&state("closed", None)), "circle-check");
        assert_eq!(
            state_icon(&state("closed", Some("not_planned"))),
            "circle-slash"
        );
    }

    fn detail(extra: Value) -> IssueDetail {
        let mut value = json!({
            "projectId": "p", "tracker": "github", "host": "github.com", "scope": "acme/app",
            "key": "1", "writable": true,
            "capabilities": {"comment": true, "edit": true, "reactions": true},
            "viewerPermissions": {"setState": true, "comment": true, "edit": true},
            "state": {"category": "open", "name": "Open"},
            "states": [{"category": "open", "name": "Open"},
                {"category": "closed", "name": "Closed", "closeReason": "completed"},
                {"category": "closed", "name": "Not planned", "closeReason": "not_planned"}],
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn the_state_menu_lists_the_other_states_and_closed_is_reopened_through_it() {
        let open = detail(json!({}));
        let names: Vec<&str> = open
            .other_states()
            .iter()
            .map(|s| s.name.as_str())
            .collect();
        assert_eq!(names, vec!["Closed", "Not planned"]);
        let closed = detail(json!({"state": {"category": "closed", "name": "Closed"}}));
        let names: Vec<&str> = closed
            .other_states()
            .iter()
            .map(|s| s.name.as_str())
            .collect();
        assert_eq!(names, vec!["Open", "Not planned"]);
    }

    #[test]
    fn a_read_only_issue_allows_nothing() {
        let issue = detail(json!({"writable": false}));
        assert!(issue.blocked().is_some());
        assert!(!issue.can_comment() && !issue.can_edit() && !issue.can_react());
        assert!(issue.other_states().is_empty());
        let no_permission = detail(
            json!({"viewerPermissions": {"setState": false, "comment": false, "edit": false}}),
        );
        assert!(!no_permission.can_comment() && !no_permission.can_edit());
        assert!(no_permission.can_react());
        assert!(no_permission.other_states().is_empty());
    }

    #[test]
    fn events_read_as_sentences() {
        let tr = |template: &str, vars: &[(&str, &str)]| {
            let mut out = template.to_owned();
            for (name, value) in vars {
                out = out.replace(&format!("{{{name}}}"), value);
            }
            out
        };
        let event = |kind: &str, detail: Option<&str>| IssueEvent {
            kind: kind.into(),
            detail: detail.map(str::to_owned),
            ..IssueEvent::default()
        };
        assert_eq!(
            event_sentence(&event("closed", Some("NOT_PLANNED")), &tr),
            "closed this as not planned"
        );
        assert_eq!(event_sentence(&event("closed", None), &tr), "closed this");
        assert_eq!(
            event_sentence(&event("labeled", Some("bug")), &tr),
            "added the bug label"
        );
        assert_eq!(
            event_sentence(&event("unassigned", None), &tr),
            "unassigned someone"
        );
        assert_eq!(
            event_sentence(&event("renamed", Some("New")), &tr),
            "renamed this to “New”"
        );
        assert_eq!(
            event_sentence(&event("state-changed", Some("Doing")), &tr),
            "moved this to Doing"
        );
    }
}
