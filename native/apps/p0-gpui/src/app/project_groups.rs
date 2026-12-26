//! Which projects the project pickers and the palette list as one, and in what order: the web's
//! `projectGrouping.ts` (`buildProjectGroups`, `pickableProjectGroups`) and the project sorting
//! of `Sidebar.logic.ts`, driven by Settings -> General -> Sidebar.
//!
//! The native client has one environment, so grouping only joins projects of one machine that
//! share a repository (a clone and a worktree checkout, or a repository and a sub-folder of it).

use std::collections::HashMap;

use p0_protocol::{ProjectShell, ThreadShell};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum GroupingMode {
    /// One entry per repository, whichever folder of it was added.
    #[default]
    Repository,
    /// One entry per repository folder: a sub-folder is its own project.
    RepositoryPath,
    /// Every project on its own.
    Separate,
}

impl GroupingMode {
    pub(crate) fn from_setting(value: &str) -> Self {
        match value {
            "repository_path" => Self::RepositoryPath,
            "separate" => Self::Separate,
            _ => Self::Repository,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum SortOrder {
    /// The latest message the user wrote.
    #[default]
    UpdatedAt,
    CreatedAt,
    /// The order the server lists them in.
    Manual,
}

impl SortOrder {
    pub(crate) fn from_setting(value: &str) -> Self {
        match value {
            "created_at" => Self::CreatedAt,
            "manual" => Self::Manual,
            _ => Self::UpdatedAt,
        }
    }
}

pub(crate) struct ProjectGroup<'a> {
    pub(crate) key: String,
    pub(crate) label: String,
    /// The checkout a new thread starts in: the repository's own folder, else the first member.
    pub(crate) representative: &'a ProjectShell,
    pub(crate) members: Vec<&'a ProjectShell>,
    pub(crate) pinned: bool,
    pub(crate) archived: bool,
}

impl ProjectGroup<'_> {
    pub(crate) fn contains(&self, project_id: &str) -> bool {
        self.members.iter().any(|p| p.id == project_id)
    }
}

/// `normalizeProjectPathForComparison`, enough for one machine: no trailing separator, and a
/// Windows path compared without case.
fn normalize(path: &str) -> String {
    let path = path.trim();
    let trimmed = path.trim_end_matches(['/', '\\']);
    let path = if trimmed.is_empty() { path } else { trimmed };
    if path.contains('\\') || path.as_bytes().get(1) == Some(&b':') {
        path.replace('\\', "/").to_lowercase()
    } else {
        path.to_owned()
    }
}

fn repository_key(project: &ProjectShell) -> Option<&str> {
    let identity = project.repository_identity.as_ref()?;
    let key = identity
        .origin
        .as_ref()
        .map(|o| o.canonical_key.as_str())
        .filter(|k| !k.is_empty())
        .unwrap_or(identity.canonical_key.as_str());
    // A NUL is reserved for keys that are not repositories.
    (!key.is_empty() && !key.contains('\0')).then_some(key)
}

fn display_name(project: &ProjectShell) -> Option<&str> {
    let identity = project.repository_identity.as_ref()?;
    match &identity.origin {
        Some(origin) => origin
            .display_name
            .as_deref()
            .or(Some(origin.canonical_key.as_str())),
        None => identity.display_name.as_deref(),
    }
}

/// The project's folder below its repository root: `""` for the root itself.
fn relative_path(project: &ProjectShell) -> Option<String> {
    let root = normalize(project.repository_identity.as_ref()?.root_path.as_deref()?);
    let path = normalize(&project.workspace_root);
    if root.is_empty() || path.is_empty() {
        return None;
    }
    if path == root {
        return Some(String::new());
    }
    let prefix = if root.ends_with('/') {
        root
    } else {
        format!("{root}/")
    };
    path.strip_prefix(&prefix).map(str::to_owned)
}

fn is_repository_root(project: &ProjectShell) -> bool {
    relative_path(project).is_some_and(|p| p.is_empty())
}

fn logical_key(project: &ProjectShell, mode: GroupingMode) -> String {
    let physical = normalize(&project.workspace_root);
    if mode == GroupingMode::Separate {
        return physical;
    }
    let Some(key) = repository_key(project) else {
        return physical;
    };
    if mode == GroupingMode::Repository {
        return key.to_owned();
    }
    match relative_path(project) {
        Some(path) if !path.is_empty() => format!("{key}::{path}"),
        _ => key.to_owned(),
    }
}

/// `deriveProjectGroupLabel` for a group of several: the members' shared title when it is not
/// just the repository's name, else the repository's name.
fn group_label(key: &str, representative: &ProjectShell, members: &[&ProjectShell]) -> String {
    fn unique(values: Vec<Option<&str>>) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        for value in values.into_iter().flatten() {
            let value = value.trim();
            if !value.is_empty() && !out.contains(&value) {
                out.push(value);
            }
        }
        out
    }
    let titles = unique(members.iter().map(|m| Some(m.title.as_str())).collect());
    let names = unique(members.iter().map(|m| display_name(m)).collect());
    let repo_names = unique(
        members
            .iter()
            .map(|m| {
                m.repository_identity
                    .as_ref()
                    .and_then(|i| i.name.as_deref())
            })
            .collect(),
    );
    if let [title] = titles[..]
        && (members.iter().any(|m| m.has_custom_title == Some(true))
            || (!names.contains(&title) && !repo_names.contains(&title)))
    {
        return title.to_owned();
    }
    if let [name] = names[..] {
        return name.to_owned();
    }
    if let [name] = repo_names[..] {
        return name.to_owned();
    }
    if let Some(identity) = &representative.repository_identity
        && repository_key(representative) == Some(key)
    {
        return display_name(representative)
            .or(identity.name.as_deref())
            .unwrap_or(&representative.title)
            .to_owned();
    }
    representative.title.clone()
}

/// The web's `buildProjectGroups`, in the order the projects are given.
pub(crate) fn build(
    projects: &[ProjectShell],
    mode_for: impl Fn(&ProjectShell) -> GroupingMode,
) -> Vec<ProjectGroup<'_>> {
    let mut order: Vec<String> = Vec::new();
    let mut members: HashMap<String, Vec<&ProjectShell>> = HashMap::new();
    for project in projects {
        let key = logical_key(project, mode_for(project));
        members
            .entry(key.clone())
            .or_insert_with(|| {
                order.push(key.clone());
                Vec::new()
            })
            .push(project);
    }
    order
        .into_iter()
        .map(|key| {
            let members = members.remove(&key).unwrap_or_default();
            let representative = members
                .iter()
                .copied()
                .find(|p| is_repository_root(p))
                .unwrap_or(members[0]);
            let label = if members.len() > 1 {
                group_label(&key, representative, &members)
            } else {
                representative.title.clone()
            };
            ProjectGroup {
                pinned: members.iter().any(|p| p.pinned_at.is_some()),
                archived: members.iter().all(|p| p.archived_at.is_some()),
                key,
                label,
                representative,
                members,
            }
        })
        .collect()
}

fn millis(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// `getThreadSortTimestamp`: when it was made, or when the user last wrote in it.
fn thread_stamp(thread: &ThreadShell, order: SortOrder) -> i64 {
    let first = |values: &[Option<&str>]| {
        values
            .iter()
            .flatten()
            .find_map(|v| millis(v))
            .unwrap_or(i64::MIN)
    };
    match order {
        SortOrder::CreatedAt => first(&[Some(&thread.created_at), Some(&thread.updated_at)]),
        _ => first(&[
            thread
                .latest_user_authored_message_at
                .as_deref()
                .or(thread.latest_user_message_at.as_deref()),
            Some(&thread.created_at),
            Some(&thread.updated_at),
        ]),
    }
}

/// `sortLogicalProjectsForSidebar`: the group with the newest thread first, a group with no
/// thread by its own times.
pub(crate) fn sort(groups: &mut [ProjectGroup<'_>], threads: &[ThreadShell], order: SortOrder) {
    if order == SortOrder::Manual {
        return;
    }
    let stamp = |group: &ProjectGroup<'_>| {
        let latest = threads
            .iter()
            .filter(|t| t.archived_at.is_none() && group.contains(&t.project_id))
            .map(|t| thread_stamp(t, order))
            .max();
        latest.unwrap_or_else(|| {
            let project = group.representative;
            let own = if order == SortOrder::CreatedAt {
                millis(&project.created_at)
            } else {
                millis(&project.updated_at).or_else(|| millis(&project.created_at))
            };
            own.unwrap_or(i64::MIN)
        })
    };
    let stamps: HashMap<String, i64> = groups.iter().map(|g| (g.key.clone(), stamp(g))).collect();
    groups.sort_by(|a, b| {
        stamps[&b.key]
            .cmp(&stamps[&a.key])
            .then_with(|| a.label.to_lowercase().cmp(&b.label.to_lowercase()))
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.key.cmp(&b.key))
    });
}

/// The groups a picker offers: archived ones left out, pinned ones first.
pub(crate) fn pickable<'a, 'b>(groups: &'b [ProjectGroup<'a>]) -> Vec<&'b ProjectGroup<'a>> {
    let open = groups.iter().filter(|g| !g.archived);
    open.clone()
        .filter(|g| g.pinned)
        .chain(open.filter(|g| !g.pinned))
        .collect()
}

/// Groups for the project pickers and the palette under the user's sidebar settings.
pub(crate) fn for_pickers<'a>(
    projects: &'a [ProjectShell],
    threads: &[ThreadShell],
    mode_for: impl Fn(&ProjectShell) -> GroupingMode,
    order: SortOrder,
) -> Vec<ProjectGroup<'a>> {
    let mut groups = build(projects, mode_for);
    sort(&mut groups, threads, order);
    let open = pickable(&groups);
    let keys: Vec<String> = open.iter().map(|g| g.key.clone()).collect();
    let mut by_key: HashMap<String, ProjectGroup<'a>> =
        groups.into_iter().map(|g| (g.key.clone(), g)).collect();
    keys.into_iter().filter_map(|k| by_key.remove(&k)).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn project(id: &str, root: &str, extra: Value) -> ProjectShell {
        let mut value = json!({
            "id": id, "title": id, "workspaceRoot": root,
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn repo(key: &str, root: &str) -> Value {
        json!({"repositoryIdentity": {"canonicalKey": key, "rootPath": root, "name": "app"}})
    }

    fn thread(id: &str, project: &str, authored: &str) -> ThreadShell {
        serde_json::from_value(json!({
            "id": id, "projectId": project, "title": id, "providerInstanceId": "x",
            "modelSelection": {"instanceId": "x", "model": "m"},
            "runtimeMode": "full-access", "interactionMode": "default", "status": "idle",
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
            "latestUserAuthoredMessageAt": authored,
        }))
        .unwrap()
    }

    #[test]
    fn projects_of_one_repository_join_unless_kept_separate() {
        let projects = [
            project("a", "/code/app", repo("github.com/o/app", "/code/app")),
            project("b", "/code/app/web", repo("github.com/o/app", "/code/app")),
            project("c", "/code/other", json!({})),
        ];
        let by = |mode| build(&projects, |_| mode).len();
        assert_eq!(by(GroupingMode::Repository), 2);
        assert_eq!(by(GroupingMode::RepositoryPath), 3);
        assert_eq!(by(GroupingMode::Separate), 3);
        let groups = build(&projects, |_| GroupingMode::Repository);
        assert_eq!(groups[0].members.len(), 2);
        // A new thread starts in the repository's own folder.
        assert_eq!(groups[0].representative.id, "a");
    }

    #[test]
    fn a_clone_joins_its_origin_and_a_group_takes_the_repository_name() {
        let origin = json!({"repositoryIdentity": {
            "canonicalKey": "fork", "origin": {"canonicalKey": "github.com/o/app", "displayName": "o/app"},
            "rootPath": "/c/fork"}});
        let projects = [
            project("a", "/c/app", repo("github.com/o/app", "/c/app")),
            project("b", "/c/fork", origin),
        ];
        let groups = build(&projects, |_| GroupingMode::Repository);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].members.len(), 2);
        assert_eq!(groups[0].label, "o/app");
    }

    #[test]
    fn a_trailing_slash_is_the_same_folder() {
        let projects = [
            project("a", "/code/app/", json!({})),
            project("b", "/code/app", json!({})),
        ];
        assert_eq!(build(&projects, |_| GroupingMode::Separate).len(), 1);
    }

    #[test]
    fn projects_sort_by_the_last_message_the_user_wrote_or_when_they_were_made() {
        let projects = [
            project("old", "/a", json!({"createdAt": "2026-01-01T00:00:00Z"})),
            project("new", "/b", json!({"createdAt": "2026-05-01T00:00:00Z"})),
            project(
                "empty",
                "/c",
                json!({"createdAt": "2026-09-01T00:00:00Z", "updatedAt": "2026-09-01T00:00:00Z"}),
            ),
        ];
        let threads = [thread("t", "old", "2026-12-01T00:00:00Z")];
        let ids = |order| {
            let mut groups = build(&projects, |_| GroupingMode::Separate);
            sort(&mut groups, &threads, order);
            groups
                .iter()
                .map(|g| g.representative.id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(SortOrder::UpdatedAt), ["old", "empty", "new"]);
        // `created_at` counts the project's threads' creation, which is January for `old`.
        assert_eq!(ids(SortOrder::CreatedAt), ["empty", "new", "old"]);
        assert_eq!(ids(SortOrder::Manual), ["old", "new", "empty"]);
    }

    #[test]
    fn pickers_lead_with_pinned_projects_and_leave_out_archived_ones() {
        let projects = [
            project("a", "/a", json!({})),
            project("b", "/b", json!({"pinnedAt": "2026-02-01T00:00:00Z"})),
            project("c", "/c", json!({"archivedAt": "2026-02-01T00:00:00Z"})),
        ];
        let groups = for_pickers(
            &projects,
            &[],
            |_| GroupingMode::Separate,
            SortOrder::Manual,
        );
        let ids: Vec<_> = groups
            .iter()
            .map(|g| g.representative.id.as_str())
            .collect();
        assert_eq!(ids, ["b", "a"]);
    }
}
