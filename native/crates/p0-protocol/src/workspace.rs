//! Project files, working-tree diffs and chat attachments. Mirrors `packages/contracts/src/`
//! `project.ts`, `review.ts`, `assets.ts` and `chatAttachment.ts`.

use serde::{Deserialize, Serialize};

pub const RPC_PROJECTS_LIST_ENTRIES: &str = "projects.listEntries";
pub const RPC_PROJECTS_ENSURE_SCRATCH: &str = "projects.ensureScratch";
pub const RPC_PROJECTS_MUTATE: &str = "projects.mutate";
pub const RPC_AGENT_SESSIONS_SCAN: &str = "agentSessions.scan";
pub const RPC_AGENT_SESSIONS_IMPORT: &str = "agentSessions.import";
pub const RPC_PROJECTS_SEARCH_ENTRIES: &str = "projects.searchEntries";
pub const RPC_PROJECTS_READ_FILE: &str = "projects.readFile";
pub const RPC_REVIEW_GET_DIFF_PREVIEW: &str = "review.getDiffPreview";
pub const RPC_REVIEW_GET_BRANCH_COMMITS: &str = "review.getBranchCommits";
pub const RPC_ATTACHMENTS_CREATE_UPLOAD_URL: &str = "attachments.createUploadUrl";
pub const RPC_ASSETS_CREATE_URL: &str = "assets.createUrl";
pub const RPC_VCS_LIST_REFS: &str = "vcs.listRefs";
pub const RPC_VCS_SWITCH_REF: &str = "vcs.switchRef";
pub const RPC_VCS_CREATE_REF: &str = "vcs.createRef";
pub const RPC_GIT_RESOLVE_PULL_REQUEST: &str = "git.resolvePullRequest";
pub const RPC_GIT_PREPARE_PULL_REQUEST_THREAD: &str = "git.preparePullRequestThread";

/// `PROJECT_SEARCH_ENTRIES_MAX_LIMIT`.
pub const SEARCH_ENTRIES_MAX_LIMIT: u32 = 200;
pub const IMAGE_ATTACHMENT_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const FILE_ATTACHMENT_MAX_BYTES: u64 = 50 * 1024 * 1024;
pub const IMAGE_ATTACHMENT_MIME_TYPES: [&str; 4] =
    ["image/gif", "image/jpeg", "image/png", "image/webp"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectEntryKind {
    File,
    Directory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectEntry {
    /// Relative to the `cwd` it was listed under, `/`-separated.
    pub path: String,
    pub kind: ProjectEntryKind,
    #[serde(default)]
    pub ignored: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListEntriesInput {
    pub cwd: String,
    #[serde(rename = "directoryPath", skip_serializing_if = "Option::is_none")]
    pub directory_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchEntriesInput {
    pub cwd: String,
    pub query: String,
    pub limit: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<ProjectEntryKind>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntriesResult {
    pub entries: Vec<ProjectEntry>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadFileInput {
    pub cwd: String,
    #[serde(rename = "relativePath")]
    pub relative_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadFileResult {
    #[serde(rename = "relativePath")]
    pub relative_path: String,
    pub contents: String,
    #[serde(rename = "byteLength", default)]
    pub byte_length: u64,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiffSourceKind {
    WorkingTree,
    BranchRange,
    /// Only names a file's source; a whole commit is asked for by its `commit_sha`.
    Commit,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffPreviewInput {
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub ignore_whitespace: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<DiffSourceKind>,
    /// Asks for one file, whose patch has a much larger size limit than a whole preview.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<DiffPreviewFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffPreviewFile {
    pub path: String,
    /// Required on the wire, `null` when the file was not renamed.
    pub previous_path: Option<String>,
    pub source_kind: DiffSourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFileStat {
    pub path: String,
    #[serde(default)]
    pub previous_path: Option<String>,
    #[serde(default)]
    pub change_type: Option<String>,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffPreviewSource {
    pub id: String,
    pub kind: DiffSourceKind,
    #[serde(default)]
    pub commit_subject: Option<String>,
    #[serde(default)]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub head_ref: Option<String>,
    #[serde(default)]
    pub merge_base: Option<String>,
    #[serde(default)]
    pub diff: String,
    #[serde(default)]
    pub truncated: bool,
    /// Every changed file, also those a truncated `diff` leaves out.
    #[serde(default)]
    pub files: Vec<DiffFileStat>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DiffPreviewResult {
    #[serde(default)]
    pub sources: Vec<DiffPreviewSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchCommitsInput {
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct BranchCommit {
    pub sha: String,
    pub subject: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct BranchCommitsResult {
    pub commits: Vec<BranchCommit>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttachmentType {
    Image,
    File,
    #[serde(other)]
    Unknown,
}

impl AttachmentType {
    pub fn for_mime(mime_type: &str) -> Self {
        if IMAGE_ATTACHMENT_MIME_TYPES.contains(&mime_type) {
            Self::Image
        } else {
            Self::File
        }
    }

    pub fn max_bytes(self) -> u64 {
        match self {
            Self::Image => IMAGE_ATTACHMENT_MAX_BYTES,
            Self::File | Self::Unknown => FILE_ATTACHMENT_MAX_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum AssetResource {
    /// The icon of the project at `cwd`; `path` only keys the caches.
    #[serde(rename = "project-favicon")]
    ProjectFavicon {
        cwd: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
    #[serde(rename = "attachment")]
    Attachment {
        #[serde(rename = "attachmentId")]
        attachment_id: String,
        #[serde(rename = "fileName", skip_serializing_if = "Option::is_none")]
        file_name: Option<String>,
        #[serde(rename = "mimeType", skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        disposition: Option<String>,
    },
    /// A file of the thread's workspace, `path` relative to its root.
    #[serde(rename = "workspace-file")]
    WorkspaceFile {
        #[serde(rename = "threadId")]
        thread_id: String,
        path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VcsListRefsInput {
    pub cwd: String,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsListRefsResult {
    pub refs: Vec<VcsRef>,
    pub is_repo: bool,
}

/// A branch, local or remote.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsRef {
    pub name: String,
    #[serde(default)]
    pub is_remote: bool,
    pub current: bool,
    pub is_default: bool,
    /// Where the branch is checked out, if it is.
    #[serde(default)]
    pub worktree_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsSwitchRefInput {
    pub cwd: String,
    pub ref_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsCreateRefInput {
    pub cwd: String,
    pub ref_name: String,
    pub switch_ref: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateAssetUrlInput {
    pub resource: AssetResource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateAssetUrlResult {
    #[serde(rename = "relativeUrl")]
    pub relative_url: String,
    #[serde(rename = "expiresAt", default)]
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateUploadUrlInput {
    #[serde(rename = "type")]
    pub kind: AttachmentType,
    pub name: String,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateUploadUrlResult {
    #[serde(rename = "attachmentId")]
    pub attachment_id: String,
    /// `/api/attachments/upload/<token>`: POST the raw bytes there; the token is the credential.
    #[serde(rename = "relativeUrl")]
    pub relative_url: String,
}

/// One element of `message.dispatch`'s `attachments`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatAttachment {
    #[serde(rename = "type")]
    pub kind: AttachmentType,
    pub id: String,
    pub name: String,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_wire_shape() {
        let a = ChatAttachment {
            kind: AttachmentType::for_mime("image/png"),
            id: "pending-1.png".into(),
            name: "a.png".into(),
            mime_type: "image/png".into(),
            size_bytes: 3,
        };
        assert_eq!(
            serde_json::to_value(&a).unwrap(),
            serde_json::json!({"type":"image","id":"pending-1.png","name":"a.png","mimeType":"image/png","sizeBytes":3})
        );
        assert_eq!(AttachmentType::for_mime("text/plain"), AttachmentType::File);
        let unknown: ChatAttachment = serde_json::from_str(
            r#"{"type":"audio","id":"a1","name":"clip.wav","mimeType":"audio/wav","sizeBytes":9}"#,
        )
        .unwrap();
        assert_eq!(unknown.kind, AttachmentType::Unknown);

        let asset_req = CreateAssetUrlInput {
            resource: AssetResource::Attachment {
                attachment_id: "att-1".into(),
                file_name: Some("shot.png".into()),
                mime_type: Some("image/png".into()),
                disposition: Some("inline".into()),
            },
        };
        let workspace_req = CreateAssetUrlInput {
            resource: AssetResource::WorkspaceFile {
                thread_id: "t-1".into(),
                path: "docs/spec.pdf".into(),
            },
        };
        assert_eq!(
            serde_json::to_value(&workspace_req).unwrap(),
            serde_json::json!({
                "resource": {"_tag": "workspace-file", "threadId": "t-1", "path": "docs/spec.pdf"}
            })
        );
        assert_eq!(
            serde_json::to_value(&asset_req).unwrap(),
            serde_json::json!({
                "resource": {
                    "_tag": "attachment",
                    "attachmentId": "att-1",
                    "fileName": "shot.png",
                    "mimeType": "image/png",
                    "disposition": "inline"
                }
            })
        );
    }

    #[test]
    fn entries_parse() {
        let r: EntriesResult = serde_json::from_str(
            r#"{"entries":[{"path":"src","kind":"directory"},{"path":"a.rs","kind":"file","ignored":true}],"truncated":false}"#,
        )
        .unwrap();
        assert_eq!(r.entries[0].kind, ProjectEntryKind::Directory);
        assert!(r.entries[1].ignored);
    }
}

/// `projects.mutate`, for the one mutation the native client makes.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "type")]
pub enum ProjectMutation {
    #[serde(rename = "project.create")]
    Create {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "projectId")]
        project_id: String,
        title: String,
        #[serde(rename = "workspaceRoot")]
        workspace_root: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct EnsureScratchProjectResult {
    #[serde(rename = "projectId")]
    pub project_id: String,
}

/// `GitPullRequestRefInput`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitPullRequestRefInput {
    pub cwd: String,
    pub reference: String,
}

/// `GitResolvedPullRequest`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPullRequest {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub base_branch: String,
    pub head_branch: String,
    /// `open`, `closed` or `merged`.
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitResolvePullRequestResult {
    pub pull_request: ResolvedPullRequest,
}

/// `GitPreparePullRequestThreadInput`: `mode` is `local` or `worktree`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPreparePullRequestThreadInput {
    pub cwd: String,
    pub reference: String,
    pub mode: String,
}

/// `GitPreparePullRequestThreadResult`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPreparePullRequestThreadResult {
    pub pull_request: ResolvedPullRequest,
    pub branch: String,
    pub worktree_path: Option<String>,
    /// False when local work kept a reused worktree off the pull request's head; absent on
    /// older servers, which always reached it.
    #[serde(default = "default_true")]
    pub is_on_pull_request_head: bool,
}

fn default_true() -> bool {
    true
}

pub const RPC_PROJECTS_CREATE_NEW: &str = "projects.createNew";

/// A project the server made from a name: a folder under the new-projects root, set up as a Git
/// repository.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ProjectCreateNewResult {
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(rename = "workspaceRoot")]
    pub workspace_root: String,
    /// The project and its files exist either way.
    #[serde(rename = "commitError", default)]
    pub commit_error: Option<String>,
}
