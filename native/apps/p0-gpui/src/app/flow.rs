//! The decisions of the core loop, kept free of the window: what to show at startup, which model
//! a new thread uses, and how a typed folder path reads.

use std::path::{Path, PathBuf};

use p0_client::ShellState;
use p0_protocol::{ModelSelection, ProjectShell, ThreadShell};

use crate::model_picker::{PickerProvider, find_model};

/// What the window shows when nothing is picked yet, like the web's `/` route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Landing {
    /// The thread open when the app last closed.
    Thread(String),
    /// A new thread in the most recently used project.
    Draft(String),
    NoProjects,
}

pub fn is_live(thread: &ThreadShell) -> bool {
    thread.deleted_at.is_none() && thread.archived_at.is_none()
}

pub fn landing(shell: &ShellState, last_thread: Option<&str>) -> Landing {
    if let Some(thread) = last_thread
        .and_then(|id| shell.thread_by_id(id))
        .filter(|t| is_live(t))
    {
        return Landing::Thread(thread.id.clone());
    }
    match recent_project(shell) {
        Some(project) => Landing::Draft(project.id.clone()),
        None => Landing::NoProjects,
    }
}

/// The unarchived project with the latest activity; one without threads counts from its own update.
pub fn recent_project(shell: &ShellState) -> Option<&ProjectShell> {
    let activity = |project: &ProjectShell| {
        shell
            .threads
            .iter()
            .filter(|t| t.project_id == project.id && is_live(t))
            .map(|t| t.activity_timestamp().to_owned())
            .max()
            .unwrap_or_else(|| project.updated_at.clone())
    };
    shell
        .projects
        .iter()
        .filter(|p| p.archived_at.is_none())
        .max_by_key(|p| activity(p))
}

/// The model a new thread uses: the first of `preferred` a provider still offers (keeping its
/// options), else the first model offered. `None` means no provider can take a message.
pub fn draft_model(
    preferred: &[Option<&ModelSelection>],
    providers: &[PickerProvider],
) -> Option<ModelSelection> {
    preferred
        .iter()
        .flatten()
        .find(|selection| find_model(providers, selection).is_some())
        .map(|selection| (*selection).clone())
        .or_else(|| {
            providers
                .iter()
                .flat_map(|p| p.models.iter().find(|m| !m.hidden))
                .next()
                .map(|m| m.selection())
        })
}

/// A typed or pasted folder path: quotes and trailing separators dropped, `~` expanded.
/// `None` unless the result is absolute.
pub fn project_path(input: &str, home: Option<&Path>) -> Option<PathBuf> {
    let text = input.trim();
    let text = ['"', '\'']
        .iter()
        .find_map(|q| text.strip_prefix(*q)?.strip_suffix(*q))
        .unwrap_or(text);
    let path = match text.strip_prefix('~') {
        Some("") => home?.to_path_buf(),
        Some(rest) if rest.starts_with(['/', '\\']) => home?.join(&rest[1..]),
        _ => PathBuf::from(text),
    };
    // `components` drops repeated and trailing separators.
    path.is_absolute()
        .then(|| path.components().collect::<PathBuf>())
}

pub fn same_folder(a: &str, b: &str) -> bool {
    let trim = |s: &str| {
        let trimmed = s.trim_end_matches(['/', '\\']);
        if trimmed.is_empty() { s } else { trimmed }.to_owned()
    };
    trim(a) == trim(b)
}

/// The folder's own name, which a new project is titled with.
pub fn folder_title(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn project(id: &str, updated: &str) -> ProjectShell {
        serde_json::from_value(json!({
            "id": id, "title": id, "workspaceRoot": format!("/p/{id}"),
            "createdAt": updated, "updatedAt": updated,
        }))
        .unwrap()
    }

    fn thread(id: &str, project: &str, updated: &str) -> ThreadShell {
        serde_json::from_value(json!({
            "id": id, "projectId": project, "title": id, "providerInstanceId": "codex",
            "modelSelection": {"instanceId": "codex", "model": "a"},
            "runtimeMode": "full-access", "interactionMode": "default", "status": "idle",
            "createdAt": updated, "updatedAt": updated,
        }))
        .unwrap()
    }

    fn shell(projects: Vec<ProjectShell>, threads: Vec<ThreadShell>) -> ShellState {
        ShellState {
            projects,
            threads,
            synchronized: true,
            ..ShellState::default()
        }
    }

    #[test]
    fn a_first_launch_has_no_projects_to_start_in() {
        assert_eq!(
            landing(&shell(vec![], vec![]), Some("gone")),
            Landing::NoProjects
        );
    }

    #[test]
    fn reopening_shows_the_last_thread_until_it_is_archived_or_gone() {
        let mut state = shell(
            vec![
                project("a", "2026-01-01T00:00:00Z"),
                project("b", "2026-01-02T00:00:00Z"),
            ],
            vec![thread("t", "a", "2026-01-03T00:00:00Z")],
        );
        assert_eq!(landing(&state, Some("t")), Landing::Thread("t".into()));
        // Without it, a new thread starts where work happened last.
        assert_eq!(landing(&state, None), Landing::Draft("a".into()));
        state.threads[0].archived_at = Some("2026-01-04T00:00:00Z".into());
        assert_eq!(landing(&state, Some("t")), Landing::Draft("b".into()));
    }

    #[test]
    fn paths_expand_home_and_must_be_absolute() {
        let home = Path::new("/home/me");
        let read = |s| project_path(s, Some(home));
        assert_eq!(read(" ~/code/app/ "), Some("/home/me/code/app".into()));
        assert_eq!(read("'/srv/x y'"), Some("/srv/x y".into()));
        assert_eq!(read("~"), Some("/home/me".into()));
        assert_eq!(read("code/app"), None);
        assert_eq!(read("~other/app"), None);
        assert_eq!(read(""), None);
        assert_eq!(folder_title(Path::new("/home/me/code/app")), "app");
        assert!(same_folder("/srv/app/", "/srv/app"));
        assert!(!same_folder("/srv/app", "/srv/app2"));
    }

    #[test]
    fn a_new_thread_takes_the_remembered_model_while_it_is_offered() {
        let providers = crate::model_picker::picker_providers(
            &[serde_json::from_value(json!({
                "instanceId": "codex", "driver": "codex", "enabled": true, "installed": true,
                "status": "ready",
                "models": [{"slug": "a", "name": "A"}, {"slug": "b", "name": "B"}],
            }))
            .unwrap()],
            &crate::settings::providers::ProviderModelPrefs::from_settings(&json!({})),
        );
        let selection = |instance: &str, model: &str| ModelSelection {
            instance_id: instance.into(),
            model: model.into(),
            options: None,
        };
        let remembered = selection("codex", "b");
        let gone = selection("retired", "x");
        assert_eq!(
            draft_model(&[None, Some(&gone), Some(&remembered)], &providers),
            Some(remembered.clone())
        );
        assert_eq!(
            draft_model(&[Some(&gone)], &providers),
            Some(selection("codex", "a"))
        );
        assert_eq!(draft_model(&[Some(&remembered)], &[]), None);
    }
}
