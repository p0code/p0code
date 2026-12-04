//! What the pull request page reads (`PullRequestListEntry`, `PullRequestDetail` and the
//! activity of `packages/contracts/src/pullRequest.ts`) and the web's list rules for it
//! (`pullRequestList.logic.ts`): grouping by involvement, the sorts and the local filters.

use std::cmp::Ordering;
use std::collections::HashMap;

use serde::Deserialize;

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Actor {
    pub login: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Label {
    pub name: String,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Entry {
    pub provider: String,
    pub host: String,
    pub project_id: String,
    pub project_title: String,
    pub repository: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author: Option<Actor>,
    pub head_branch: String,
    pub base_branch: String,
    pub state: String,
    pub is_draft: bool,
    pub mergeability: String,
    pub additions: u64,
    pub deletions: u64,
    pub created_at: String,
    pub updated_at: String,
    pub viewer_review_requested: bool,
    pub labels: Vec<Label>,
    pub review_decision: Option<String>,
    pub checks_state: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct ProviderInfo {
    pub host: String,
    pub kind: String,
    pub configured: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct ListError {
    pub project_title: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct ListResult {
    pub viewers: HashMap<String, String>,
    pub providers: Vec<ProviderInfo>,
    pub entries: Vec<Entry>,
    pub errors: Vec<ListError>,
    pub truncated: bool,
    pub next_cursors: HashMap<String, String>,
}

/// What the list shows: the rows in their groups, and what the host said about itself.
#[derive(Debug, Clone, Default)]
pub(super) struct ListData {
    pub groups: Vec<Group>,
    pub providers: Vec<ProviderInfo>,
    pub viewers: HashMap<String, String>,
    pub errors: Vec<ListError>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub(super) struct Group {
    /// The web's English heading, empty for a list that is not split.
    pub label: &'static str,
    pub icon: &'static str,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Check {
    pub name: String,
    pub status: String,
    pub description: Option<String>,
    pub url: Option<String>,
    pub required: bool,
    pub placeholder: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Capabilities {
    pub actions: Vec<String>,
    pub merge_methods: Vec<String>,
    pub comment: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Permissions {
    pub actions: Vec<String>,
    pub comment: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct MergeCapabilities {
    pub merge: bool,
    pub squash: bool,
    pub rebase: bool,
    #[serde(rename = "fast-forward")]
    pub fast_forward: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Detail {
    pub capabilities: Capabilities,
    pub viewer_permissions: Permissions,
    pub merge_capabilities: MergeCapabilities,
    pub project_id: String,
    pub project_title: String,
    pub workspace_root: String,
    pub repository: String,
    pub number: u64,
    pub title: String,
    pub body: String,
    pub url: String,
    pub author: Option<Actor>,
    pub state: String,
    pub is_draft: bool,
    pub mergeability: String,
    pub additions: u64,
    pub deletions: u64,
    pub changed_files: u64,
    pub head_branch: String,
    pub base_branch: String,
    pub head_sha: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub merged_at: Option<String>,
    pub closed_at: Option<String>,
    pub reviewers: Vec<Actor>,
    pub labels: Vec<Label>,
    pub checks: Vec<Check>,
    pub base_comparison: Option<String>,
    pub behind_by: Option<u64>,
    pub auto_merge_enabled: Option<bool>,
    pub workflow_approvals_required: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Comment {
    pub id: String,
    pub kind: String,
    pub author: Option<Actor>,
    pub body: String,
    pub created_at: String,
    pub path: Option<String>,
    pub review_state: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Commit {
    pub oid: String,
    pub message_headline: String,
    pub committed_date: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct ThreadComment {
    pub author: Option<Actor>,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct ReviewThread {
    pub id: String,
    pub path: Option<String>,
    pub line: Option<u64>,
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub comments: Vec<ThreadComment>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Activity {
    pub comments: Vec<Comment>,
    pub comment_count: u64,
    pub comments_truncated: bool,
    pub review_threads: Vec<ReviewThread>,
    pub overview_threads: Vec<ReviewThread>,
    pub commits: Vec<Commit>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Involvement {
    #[default]
    All,
    Reviewing,
    Authored,
}

impl Involvement {
    pub fn wire(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Reviewing => "reviewing",
            Self::Authored => "authored",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum StateFilter {
    All,
    #[default]
    Open,
    Closed,
    Merged,
}

impl StateFilter {
    pub fn wire(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Open => "open",
            Self::Closed => "closed",
            Self::Merged => "merged",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Sort {
    #[default]
    Ready,
    Blocked,
    Updated,
    Newest,
    Oldest,
    Largest,
    Smallest,
}

impl Sort {
    /// The web's order and English labels (`SORT_OPTIONS`).
    pub const ALL: [(Self, &'static str); 7] = [
        (Self::Ready, "Merge readiness"),
        (Self::Blocked, "Blocked on me"),
        (Self::Updated, "Recently updated"),
        (Self::Newest, "Newest shown"),
        (Self::Oldest, "Oldest shown"),
        (Self::Largest, "Largest shown"),
        (Self::Smallest, "Smallest shown"),
    ];
}

/// The filters the server also takes, which the page applies to what it holds as well.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Filters {
    /// `only` or `hide`.
    pub draft: Option<&'static str>,
    pub review: Option<&'static str>,
    pub checks: Option<&'static str>,
}

impl Filters {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    pub fn wire(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        for (key, value) in [
            ("draft", self.draft),
            ("review", self.review),
            ("checks", self.checks),
        ] {
            if let Some(value) = value {
                map.insert(key.to_owned(), value.into());
            }
        }
        map.into()
    }

    /// `matchesPullRequestFilters`.
    pub fn matches(&self, entry: &Entry) -> bool {
        self.draft
            .is_none_or(|draft| entry.is_draft == (draft == "only"))
            && self.review.is_none_or(|review| match review {
                "none" => entry.review_decision.is_none(),
                other => entry.review_decision.as_deref() == Some(other),
            })
            && self
                .checks
                .is_none_or(|checks| entry.checks_state.as_deref().is_none_or(|s| s == checks))
    }
}

pub(super) fn entry_key(entry: &Entry) -> String {
    format!(
        "{}\0{}\0{}\0{}",
        entry.project_id,
        entry.host.to_lowercase(),
        entry.repository.to_lowercase(),
        entry.number
    )
}

fn timestamp(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// `comparePullRequestsByRecency`: newest update first, rows with no readable date last.
fn by_recency(left: &Entry, right: &Entry) -> Ordering {
    match (timestamp(&left.updated_at), timestamp(&right.updated_at)) {
        (Some(l), Some(r)) => r.cmp(&l),
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (None, None) => Ordering::Equal,
    }
}

/// `partitionPullRequestsWithPriority`: what the viewer opened, then what they were asked to
/// review (not both). A pull request they have no part in is not listed.
pub(super) fn partition(authored: Vec<Entry>, reviewing: Vec<Entry>) -> Vec<Group> {
    let mut seen: Vec<String> = authored.iter().map(|e| e.url.clone()).collect();
    let mut authored = authored;
    let mut asked: Vec<Entry> = Vec::new();
    for entry in reviewing {
        if !seen.contains(&entry.url) {
            seen.push(entry.url.clone());
            asked.push(entry);
        }
    }
    authored.sort_by(by_recency);
    asked.sort_by(by_recency);
    let mut groups = Vec::new();
    if !authored.is_empty() {
        groups.push(Group {
            label: "Authored",
            icon: "pen-line",
            entries: authored,
        });
    }
    if !asked.is_empty() {
        groups.push(Group {
            label: "Review requested",
            icon: "eye",
            entries: asked,
        });
    }
    groups
}

/// One list, as the web shows a search or a single involvement: no heading.
pub(super) fn flat(mut entries: Vec<Entry>) -> Vec<Group> {
    entries.sort_by(by_recency);
    if entries.is_empty() {
        return Vec::new();
    }
    vec![Group {
        label: "",
        icon: "layers",
        entries,
    }]
}

fn readiness_tier(entry: &Entry) -> u8 {
    if entry.mergeability == "conflicting" {
        4
    } else if entry.state != "open" {
        3
    } else if entry.is_draft {
        2
    } else if entry.checks_state.as_deref() == Some("passing")
        && entry.review_decision.as_deref() == Some("approved")
    {
        0
    } else if entry.checks_state.as_deref() == Some("passing") {
        1
    } else {
        2
    }
}

fn blocked_on_author_tier(entry: &Entry) -> u8 {
    if entry.state != "open" {
        6
    } else if entry.mergeability == "conflicting" {
        0
    } else if entry.review_decision.as_deref() == Some("changes-requested") {
        1
    } else if entry.checks_state.as_deref() == Some("failing") {
        2
    } else if entry.is_draft {
        3
    } else if entry.checks_state.as_deref() == Some("passing")
        && entry.review_decision.as_deref() == Some("approved")
    {
        5
    } else {
        4
    }
}

fn size(entry: &Entry) -> u64 {
    entry.additions + entry.deletions
}

fn stamp(entry: &Entry) -> i64 {
    timestamp(&entry.updated_at)
        .or_else(|| timestamp(&entry.created_at))
        .unwrap_or(0)
}

/// `sortPullRequestGroups`: the ranking inside each group for a sort, with the search text that
/// leaves the readiness and blocked ranks to the match order.
pub(super) fn sort_groups(groups: &mut [Group], sort: Sort, searching: bool) {
    for group in groups.iter_mut() {
        let authored = group.label == "Authored";
        let entries = &mut group.entries;
        match sort {
            Sort::Ready if !searching => entries.sort_by(|l, r| {
                let measured = (size(r) > 0).cmp(&(size(l) > 0));
                readiness_tier(l)
                    .cmp(&readiness_tier(r))
                    .then(measured)
                    .then(size(l).cmp(&size(r)))
                    .then_with(|| by_recency(l, r))
            }),
            Sort::Blocked if !searching => entries.sort_by(|l, r| {
                let tier = |e: &Entry| {
                    if authored {
                        blocked_on_author_tier(e)
                    } else {
                        u8::from(e.state != "open")
                    }
                };
                tier(l).cmp(&tier(r)).then_with(|| by_recency(l, r))
            }),
            Sort::Newest | Sort::Oldest => entries.sort_by(|l, r| {
                let dated = timestamp(&l.created_at)
                    .unwrap_or(0)
                    .cmp(&timestamp(&r.created_at).unwrap_or(0));
                let dated = if sort == Sort::Newest {
                    dated.reverse()
                } else {
                    dated
                };
                dated.then(stamp(r).cmp(&stamp(l)))
            }),
            Sort::Largest | Sort::Smallest => entries.sort_by(|l, r| {
                let measured = (size(r) > 0).cmp(&(size(l) > 0));
                let sized = size(l).cmp(&size(r));
                let sized = if sort == Sort::Largest {
                    sized.reverse()
                } else {
                    sized
                };
                measured.then(sized).then(stamp(r).cmp(&stamp(l)))
            }),
            Sort::Updated | Sort::Ready | Sort::Blocked => {
                entries.sort_by(by_recency);
            }
        }
    }
}

/// The groups a result shows with the local filters applied and the sort chosen.
pub(super) fn arrange(
    mut groups: Vec<Group>,
    filters: &Filters,
    sort: Sort,
    searching: bool,
) -> Vec<Group> {
    for group in &mut groups {
        group.entries.retain(|e| filters.matches(e));
    }
    groups.retain(|g| !g.entries.is_empty());
    sort_groups(&mut groups, sort, searching);
    groups
}

/// The first line of a body, for check descriptions.
pub(super) fn first_line(text: &str) -> &str {
    text.lines().next().unwrap_or("").trim()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(number: u64, extra: serde_json::Value) -> Entry {
        let mut value = json!({
            "provider": "github", "host": "github.com", "projectId": "p", "projectTitle": "app",
            "repository": "acme/app", "number": number, "title": format!("PR {number}"),
            "url": format!("https://github.com/acme/app/pull/{number}"),
            "author": {"login": "ann", "name": null, "avatarUrl": null},
            "headBranch": "a", "baseBranch": "main", "state": "open", "isDraft": false,
            "mergeability": "mergeable", "additions": 0, "deletions": 0,
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-02T00:00:00Z",
            "viewerReviewRequested": false, "labels": [],
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn numbers(groups: &[Group]) -> Vec<u64> {
        groups
            .iter()
            .flat_map(|g| g.entries.iter().map(|e| e.number))
            .collect()
    }

    #[test]
    fn a_list_result_decodes_with_the_servers_field_names() {
        let result: ListResult = serde_json::from_value(json!({
            "viewers": {"github.com": "ann"},
            "providers": [{"host": "github.com", "kind": "github", "configured": true,
                "detail": null, "searchesOnHost": true, "projectCount": 1}],
            "entries": [{"provider": "github", "host": "github.com", "projectId": "p",
                "projectTitle": "app", "repository": "acme/app", "number": 7, "title": "T",
                "url": "u", "author": null, "headBranch": "h", "baseBranch": "b",
                "state": "open", "isDraft": true, "mergeability": "unknown", "additions": 3,
                "deletions": 1, "createdAt": "c", "updatedAt": "u", "viewerReviewRequested": true,
                "labels": [{"name": "bug", "color": "d73a4a"}], "reviewDecision": "approved"}],
            "errors": [{"projectId": "p", "projectTitle": "app", "message": "boom"}],
            "truncated": true,
            "nextCursors": {"github.com acme/app": "abc"},
        }))
        .unwrap();
        assert_eq!(result.entries[0].number, 7);
        assert!(result.entries[0].is_draft);
        assert_eq!(
            result.entries[0].review_decision.as_deref(),
            Some("approved")
        );
        assert_eq!(result.entries[0].labels[0].name, "bug");
        assert!(result.truncated);
        assert_eq!(result.errors[0].message, "boom");
        assert_eq!(result.next_cursors.len(), 1);
    }

    #[test]
    fn involvement_groups_put_what_the_viewer_wrote_first_and_list_each_once() {
        let authored = vec![entry(1, json!({})), entry(2, json!({}))];
        let reviewing = vec![entry(2, json!({})), entry(3, json!({}))];
        let groups = partition(authored, reviewing);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].label, "Authored");
        assert_eq!(numbers(&groups[..1]).len(), 2);
        assert_eq!(numbers(&groups[1..]), vec![3]);
        assert!(partition(vec![], vec![]).is_empty());
    }

    #[test]
    fn merge_readiness_ranks_ready_ahead_of_conflicts() {
        let mut groups = flat(vec![
            entry(1, json!({"mergeability": "conflicting"})),
            entry(
                2,
                json!({"checksState": "passing", "reviewDecision": "approved"}),
            ),
            entry(3, json!({"isDraft": true})),
            entry(4, json!({"checksState": "passing"})),
            entry(5, json!({"state": "merged"})),
        ]);
        sort_groups(&mut groups, Sort::Ready, false);
        assert_eq!(numbers(&groups), vec![2, 4, 3, 5, 1]);
    }

    #[test]
    fn blocked_on_me_puts_conflicts_then_requested_changes_first_for_authored_work() {
        let mut groups = partition(
            vec![
                entry(
                    1,
                    json!({"checksState": "passing", "reviewDecision": "approved"}),
                ),
                entry(2, json!({"reviewDecision": "changes-requested"})),
                entry(3, json!({"mergeability": "conflicting"})),
                entry(4, json!({"checksState": "failing"})),
            ],
            vec![],
        );
        sort_groups(&mut groups, Sort::Blocked, false);
        assert_eq!(numbers(&groups), vec![3, 2, 4, 1]);
    }

    #[test]
    fn size_and_age_sorts() {
        let mut groups = flat(vec![
            entry(1, json!({"additions": 5, "deletions": 5})),
            entry(2, json!({"additions": 100})),
            entry(3, json!({})),
        ]);
        sort_groups(&mut groups, Sort::Largest, false);
        assert_eq!(numbers(&groups), vec![2, 1, 3]);
        sort_groups(&mut groups, Sort::Smallest, false);
        assert_eq!(numbers(&groups), vec![1, 2, 3]);
        let mut groups = flat(vec![
            entry(1, json!({"createdAt": "2026-01-03T00:00:00Z"})),
            entry(2, json!({"createdAt": "2026-01-01T00:00:00Z"})),
        ]);
        sort_groups(&mut groups, Sort::Oldest, false);
        assert_eq!(numbers(&groups), vec![2, 1]);
        sort_groups(&mut groups, Sort::Newest, false);
        assert_eq!(numbers(&groups), vec![1, 2]);
    }

    #[test]
    fn local_filters_narrow_what_is_held() {
        let filters = Filters {
            draft: Some("hide"),
            review: Some("none"),
            checks: Some("failing"),
        };
        assert!(filters.matches(&entry(1, json!({"checksState": "failing"}))));
        assert!(!filters.matches(&entry(2, json!({"isDraft": true}))));
        assert!(!filters.matches(&entry(3, json!({"reviewDecision": "approved"}))));
        // A row whose checks are unknown is kept, as the web keeps it.
        assert!(filters.matches(&entry(4, json!({}))));
        assert_eq!(
            filters.wire(),
            json!({"draft": "hide", "review": "none", "checks": "failing"})
        );
        assert!(Filters::default().wire().as_object().unwrap().is_empty());
    }
}
