//! Orchestration V2 shell, thread projection, turn item, domain event, and command types.
//!
//! Mirrors `packages/contracts/src/orchestrationV2.ts` and `orchestrationProject.ts`.
//! Every tagged enum includes an `#[serde(other)] Unknown` arm so newly added server
//! variants never crash older native clients.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::server::{ModelSelection, ProviderInteractionMode, RuntimeMode};
use crate::workspace::ChatAttachment;

pub const RPC_ORCHESTRATION_DISPATCH_COMMAND: &str = "orchestration.dispatchCommand";
pub const RPC_ORCHESTRATION_LAUNCH_THREAD: &str = "orchestration.launchThread";
pub const RPC_ORCHESTRATION_FORCE_STOP_THREAD: &str = "orchestration.forceStopThread";
pub const RPC_ORCHESTRATION_GET_TURN_ITEM: &str = "orchestration.getTurnItem";
pub const RPC_ORCHESTRATION_GET_ARCHIVED_SHELL_SNAPSHOT: &str =
    "orchestration.getArchivedShellSnapshot";
pub const RPC_ORCHESTRATION_SUBSCRIBE_SHELL: &str = "orchestration.subscribeShell";
pub const RPC_ORCHESTRATION_SUBSCRIBE_THREAD: &str = "orchestration.subscribeThread";
pub const RPC_SECRETS_ANSWER_REQUEST: &str = "secrets.answerRequest";

// ---------------------------------------------------------------------------
// Shell snapshot & stream
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscribeShellInput {
    #[serde(rename = "afterSequence", skip_serializing_if = "Option::is_none")]
    pub after_sequence: Option<u64>,
    #[serde(
        rename = "httpSnapshotFallback",
        skip_serializing_if = "Option::is_none"
    )]
    pub http_snapshot_fallback: Option<bool>,
    #[serde(
        rename = "requestCompletionMarker",
        skip_serializing_if = "Option::is_none"
    )]
    pub request_completion_marker: Option<bool>,
}

/// The icon a user picked for a project (`ProjectIconOverride`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ProjectIcon {
    Monogram {
        text: String,
        color: String,
    },
    Emoji {
        emoji: String,
    },
    Lucide {
        name: String,
        color: String,
        /// Older servers stored a monogram on a Lucide icon, which then wins.
        #[serde(default, rename = "monogramText", alias = "monogram")]
        monogram_text: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

/// Where a project's repository came from, which decides what the sidebar groups together
/// (`RepositoryIdentity`, with its `origin`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RepositoryIdentity {
    #[serde(rename = "canonicalKey", default)]
    pub canonical_key: String,
    #[serde(rename = "rootPath", default)]
    pub root_path: Option<String>,
    #[serde(rename = "displayName", default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    /// The repository a fork or clone came from.
    #[serde(default)]
    pub origin: Option<RepositoryOrigin>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RepositoryOrigin {
    #[serde(rename = "canonicalKey", default)]
    pub canonical_key: String,
    #[serde(rename = "displayName", default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectShell {
    pub id: String,
    pub title: String,
    /// Set once someone renames the project.
    #[serde(rename = "hasCustomTitle", default)]
    pub has_custom_title: Option<bool>,
    #[serde(rename = "repositoryIdentity", default)]
    pub repository_identity: Option<RepositoryIdentity>,
    #[serde(rename = "workspaceRoot")]
    pub workspace_root: String,
    #[serde(default)]
    pub scripts: Vec<serde_json::Value>,
    #[serde(rename = "trackedFolders", default)]
    pub tracked_folders: Vec<ProjectTrackedFolder>,
    /// The image file chosen as the project's favicon.
    #[serde(rename = "faviconPath", default)]
    pub favicon_path: Option<String>,
    #[serde(rename = "projectIcon", default)]
    pub project_icon: Option<ProjectIcon>,
    #[serde(rename = "defaultModelSelection", default)]
    pub default_model_selection: Option<ModelSelection>,
    #[serde(rename = "defaultThreadEnvMode", default)]
    pub default_thread_env_mode: Option<String>,
    #[serde(rename = "pinnedAt", default)]
    pub pinned_at: Option<String>,
    #[serde(rename = "archivedAt", default)]
    pub archived_at: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectTrackedFolder {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub discovered: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadStatus {
    Idle,
    Preparing,
    Queued,
    Starting,
    Running,
    Waiting,
    Completed,
    Interrupted,
    Failed,
    Cancelled,
    RolledBack,
    #[serde(other)]
    Unknown,
}

impl ThreadStatus {
    pub fn is_active(self) -> bool {
        matches!(
            self,
            Self::Preparing | Self::Queued | Self::Starting | Self::Running | Self::Waiting
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingRuntimeRequestSummary {
    pub id: String,
    pub kind: RuntimeRequestKind,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(default)]
    pub blocking: Option<bool>,
    #[serde(rename = "userOnly", default)]
    pub user_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LatestVisibleMessageSummary {
    pub id: String,
    pub role: MessageRole,
    pub text: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadShell {
    pub id: String,
    #[serde(rename = "projectId")]
    pub project_id: String,
    pub title: String,
    #[serde(rename = "providerInstanceId")]
    pub provider_instance_id: String,
    #[serde(rename = "modelSelection")]
    pub model_selection: ModelSelection,
    #[serde(rename = "runtimeMode")]
    pub runtime_mode: RuntimeMode,
    #[serde(rename = "interactionMode")]
    pub interaction_mode: ProviderInteractionMode,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(rename = "worktreePath", default)]
    pub worktree_path: Option<String>,
    #[serde(rename = "latestRunId", default)]
    pub latest_run_id: Option<String>,
    #[serde(rename = "activeRunId", default)]
    pub active_run_id: Option<String>,
    pub status: ThreadStatus,
    #[serde(rename = "lastError", default)]
    pub last_error: Option<String>,
    #[serde(rename = "pendingRuntimeRequest", default)]
    pub pending_runtime_request: Option<PendingRuntimeRequestSummary>,
    #[serde(rename = "latestVisibleMessage", default)]
    pub latest_visible_message: Option<LatestVisibleMessageSummary>,
    #[serde(rename = "hasActionableProposedPlan", default)]
    pub has_actionable_proposed_plan: bool,
    #[serde(rename = "itemCount", default)]
    pub item_count: u64,
    #[serde(rename = "visibleItemCount", default)]
    pub visible_item_count: u64,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "archivedAt", default)]
    pub archived_at: Option<String>,
    #[serde(rename = "settledOverride", default)]
    pub settled_override: Option<String>,
    #[serde(rename = "settledAt", default)]
    pub settled_at: Option<String>,
    #[serde(rename = "snoozedUntil", default)]
    pub snoozed_until: Option<String>,
    #[serde(rename = "snoozedAt", default)]
    pub snoozed_at: Option<String>,
    #[serde(rename = "pinnedAt", default)]
    pub pinned_at: Option<String>,
    #[serde(rename = "pinOrderKey", default)]
    pub pin_order_key: Option<String>,
    #[serde(rename = "lastVisitedAt", default)]
    pub last_visited_at: Option<String>,
    #[serde(rename = "deletedAt", default)]
    pub deleted_at: Option<String>,
    #[serde(rename = "latestUserMessageAt", default)]
    pub latest_user_message_at: Option<String>,
    #[serde(rename = "latestRunRequestedAt", default)]
    pub latest_run_requested_at: Option<String>,
    #[serde(rename = "latestRunStartedAt", default)]
    pub latest_run_started_at: Option<String>,
    #[serde(rename = "latestRunCompletedAt", default)]
    pub latest_run_completed_at: Option<String>,
    /// Without wakes and agent messages, which also use the user role.
    #[serde(rename = "latestUserAuthoredMessageAt", default)]
    pub latest_user_authored_message_at: Option<String>,
    #[serde(rename = "unsettledAt", default)]
    pub unsettled_at: Option<String>,
    #[serde(rename = "activeOrderKey", default)]
    pub active_order_key: Option<String>,
    #[serde(rename = "activityRunStatus", default)]
    pub activity_run_status: Option<ThreadStatus>,
    #[serde(rename = "pendingBackgroundTasks", default)]
    pub pending_background_tasks: Vec<PendingBackgroundTask>,
    #[serde(rename = "pendingGuestMessageCount", default)]
    pub pending_guest_message_count: u64,
    /// Where the thread is in a move to a linked machine, while it is in one.
    #[serde(default)]
    pub handoff: Option<crate::ThreadHandoff>,
    /// The linked environment whose agent started the thread here.
    #[serde(rename = "linkOrigin", default)]
    pub link_origin: Option<crate::LinkOrigin>,
    /// `usage_limit` when the last failure is a usage limit.
    #[serde(rename = "lastErrorClass", default)]
    pub last_error_class: Option<String>,
    /// The run waits on a child thread, which is still this turn.
    #[serde(rename = "blockedOnThreadWait", default)]
    pub blocked_on_thread_wait: bool,
    /// The user stopped the latest run.
    #[serde(rename = "latestRunStopRequested", default)]
    pub latest_run_stop_requested: bool,
    /// The latest run answers a background-work progress wake, like a Monitor line.
    #[serde(rename = "latestRunBackgroundWake", default)]
    pub latest_run_background_wake: bool,
}

/// Work a thread left running; only its kind and whether the agent waits on it matter here.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PendingBackgroundTask {
    #[serde(rename = "taskId", default)]
    pub task_id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub awaited: Option<bool>,
}

impl PendingBackgroundTask {
    /// The web's `backgroundWorkKindHoldsCompletion` and `awaited`.
    pub fn holds_completion(&self) -> bool {
        self.awaited == Some(true) || matches!(self.kind.as_str(), "subagent" | "background_task")
    }
}

impl ThreadShell {
    /// When the thread last saw activity, as the web sidebar shows and sorts it
    /// (`resolveThreadActivityTimestamp`): the latest user message or run event, else `updatedAt`.
    /// Timestamps are the server's UTC ISO strings, so they compare as text.
    pub fn activity_timestamp(&self) -> &str {
        [
            &self.latest_user_message_at,
            &self.latest_run_requested_at,
            &self.latest_run_started_at,
            &self.latest_run_completed_at,
        ]
        .into_iter()
        .flatten()
        .map(String::as_str)
        .max()
        .unwrap_or(&self.updated_at)
    }

    /// Heuristic unread check: thread updated after last visit (or never visited with activity).
    pub fn is_unread(&self) -> bool {
        if self.pending_runtime_request.is_some() {
            return true;
        }
        let Some(latest_msg) = &self.latest_visible_message else {
            return false;
        };
        if latest_msg.role != MessageRole::Assistant {
            return false;
        }
        match &self.last_visited_at {
            Some(visited) => latest_msg.updated_at > *visited,
            None => true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShellSnapshot {
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    #[serde(rename = "snapshotSequence")]
    pub snapshot_sequence: u64,
    #[serde(default)]
    pub projects: Vec<ProjectShell>,
    #[serde(default)]
    pub threads: Vec<ThreadShell>,
    #[serde(rename = "archivedThreads", default)]
    pub archived_threads: Vec<ThreadShell>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ArchivedShellSnapshot {
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    #[serde(rename = "snapshotSequence")]
    pub snapshot_sequence: u64,
    #[serde(default)]
    pub projects: Vec<ProjectShell>,
    #[serde(default)]
    pub threads: Vec<ThreadShell>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellThreadLocation {
    Active,
    Archive,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ShellStreamItem {
    #[serde(rename = "synchronized")]
    Synchronized,
    #[serde(rename = "snapshot-required")]
    SnapshotRequired,
    /// Authoritative unless `resolved_repository_identity_roots` is set: then it only refreshes
    /// the projects at those roots and carries no threads (`ShellStream.ts`).
    #[serde(rename = "snapshot")]
    Snapshot {
        snapshot: ShellSnapshot,
        #[serde(
            rename = "resolvedRepositoryIdentityRoots",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        resolved_repository_identity_roots: Option<Vec<String>>,
    },
    #[serde(rename = "project.updated")]
    ProjectUpdated {
        sequence: u64,
        project: Box<ProjectShell>,
    },
    #[serde(rename = "project.removed")]
    ProjectRemoved {
        sequence: u64,
        #[serde(rename = "projectId")]
        project_id: String,
    },
    #[serde(rename = "thread.updated")]
    ThreadUpdated {
        sequence: u64,
        location: ShellThreadLocation,
        thread: Box<ThreadShell>,
    },
    #[serde(rename = "thread.removed")]
    ThreadRemoved {
        sequence: u64,
        location: ShellThreadLocation,
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    #[serde(other)]
    Unknown,
}

impl ShellStreamItem {
    /// The event sequence of a delta; `None` for snapshots and markers.
    pub fn sequence(&self) -> Option<u64> {
        match self {
            Self::ProjectUpdated { sequence, .. }
            | Self::ProjectRemoved { sequence, .. }
            | Self::ThreadUpdated { sequence, .. }
            | Self::ThreadRemoved { sequence, .. } => Some(*sequence),
            Self::Synchronized | Self::SnapshotRequired | Self::Snapshot { .. } | Self::Unknown => {
                None
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Thread projection, turn items, approvals, and stream
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscribeThreadInput {
    #[serde(rename = "threadId")]
    pub thread_id: String,
    #[serde(rename = "afterSequence", skip_serializing_if = "Option::is_none")]
    pub after_sequence: Option<u64>,
    #[serde(
        rename = "requestCompletionMarker",
        skip_serializing_if = "Option::is_none"
    )]
    pub request_completion_marker: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageRole {
    User,
    Assistant,
    System,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderRequestKind {
    Command,
    FileRead,
    FileChange,
    McpElicitation,
    Permission,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RuntimeRequestKind {
    #[serde(rename = "command")]
    Command,
    #[serde(rename = "file-read")]
    FileRead,
    #[serde(rename = "file-change")]
    FileChange,
    #[serde(rename = "mcp-elicitation")]
    McpElicitation,
    #[serde(rename = "permission")]
    Permission,
    #[serde(rename = "dynamic_tool_call")]
    DynamicToolCall,
    #[serde(rename = "user_input")]
    UserInput,
    #[serde(rename = "auth_refresh")]
    AuthRefresh,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeRequestStatus {
    Pending,
    Resolved,
    Expired,
    Cancelled,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ApprovalDecision {
    #[serde(rename = "accept")]
    Accept,
    #[serde(rename = "acceptForSession")]
    AcceptForSession,
    #[serde(rename = "acceptAlways")]
    AcceptAlways,
    #[serde(rename = "decline")]
    Decline,
    #[serde(rename = "cancel")]
    Cancel,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalOption {
    pub decision: ApprovalDecision,
    pub label: String,
    #[serde(default)]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserInputOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserInputQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub options: Vec<UserInputOption>,
    #[serde(rename = "multiSelect", default)]
    pub multi_select: Option<bool>,
    #[serde(rename = "minSelections", default)]
    pub min_selections: Option<usize>,
    #[serde(rename = "allowCustomAnswer", default)]
    pub allow_custom_answer: Option<bool>,
    #[serde(rename = "initialAnswer", default)]
    pub initial_answer: Option<String>,
    #[serde(default)]
    pub required: Option<bool>,
}

/// One input of a multi-value secret card; `secret: false` shows what the user types.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretRequestField {
    pub name: String,
    pub label: String,
    #[serde(default)]
    pub placeholder: Option<String>,
    #[serde(default)]
    pub secret: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SecretRequestStatus {
    Pending,
    Saved,
    Declined,
    Cancelled,
    #[serde(other)]
    Unknown,
}

/// An answer to a `secret_request` card (`packages/contracts/src/secretRequest.ts`). `Debug`
/// never prints a value; callers keep the plaintext in `zeroize::Zeroizing` until it is sent.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type")]
pub enum SecretRequestAnswer {
    #[serde(rename = "save")]
    Save { secret: String },
    /// A card with `fields`: one value per field name.
    #[serde(rename = "save")]
    SaveValues {
        values: std::collections::BTreeMap<String, String>,
    },
    #[serde(rename = "decline")]
    Decline,
}

impl std::fmt::Debug for SecretRequestAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Save { .. } => f.write_str("Save(<redacted>)"),
            Self::SaveValues { values } => {
                write!(
                    f,
                    "SaveValues({:?}: <redacted>)",
                    values.keys().collect::<Vec<_>>()
                )
            }
            Self::Decline => f.write_str("Decline"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SecretRequestAnswerInput {
    #[serde(rename = "threadId")]
    pub thread_id: String,
    #[serde(rename = "turnItemId")]
    pub turn_item_id: String,
    pub answer: SecretRequestAnswer,
}

/// How an answer reaches the agent: `live`, `message` or `not_resumable`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponseCapability {
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuntimeRequest {
    pub id: String,
    #[serde(rename = "nodeId")]
    pub node_id: String,
    #[serde(rename = "providerTurnId", default)]
    pub provider_turn_id: Option<String>,
    pub kind: RuntimeRequestKind,
    pub status: RuntimeRequestStatus,
    #[serde(rename = "responseCapability", default)]
    pub response_capability: Option<ResponseCapability>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "resolvedAt", default)]
    pub resolved_at: Option<String>,
    #[serde(default)]
    pub decision: Option<ApprovalDecision>,
    #[serde(default)]
    pub feedback: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppThread {
    pub id: String,
    #[serde(rename = "projectId")]
    pub project_id: String,
    pub title: String,
    #[serde(rename = "providerInstanceId")]
    pub provider_instance_id: String,
    #[serde(rename = "modelSelection")]
    pub model_selection: ModelSelection,
    #[serde(rename = "runtimeMode")]
    pub runtime_mode: RuntimeMode,
    #[serde(rename = "interactionMode")]
    pub interaction_mode: ProviderInteractionMode,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(rename = "worktreePath", default)]
    pub worktree_path: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "archivedAt", default)]
    pub archived_at: Option<String>,
    #[serde(rename = "settledAt", default)]
    pub settled_at: Option<String>,
    #[serde(rename = "lastVisitedAt", default)]
    pub last_visited_at: Option<String>,
    #[serde(rename = "deletedAt", default)]
    pub deleted_at: Option<String>,
    #[serde(rename = "activeProviderThreadId", default)]
    pub active_provider_thread_id: Option<String>,
    #[serde(rename = "forkedFrom", default)]
    pub forked_from: Option<ThreadForkSource>,
    /// The last rollback that failed, named by the command that asked for it.
    #[serde(rename = "rollbackFailure", default)]
    pub rollback_failure: Option<RollbackFailure>,
    #[serde(rename = "rollbackUnrestored", default)]
    pub rollback_unrestored: Option<RollbackUnrestored>,
    /// The thread's one guest link, while there is one. It stays after it expires.
    #[serde(rename = "guestShare", default)]
    pub guest_share: Option<Box<ThreadGuestShare>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackFailure {
    pub request_id: String,
    pub message: String,
}

/// Repositories the last rollback had no snapshot of, so they keep their changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackUnrestored {
    pub request_id: String,
    pub repositories: Vec<String>,
}

/// Where a thread was forked from; only a fork at a run carries usage over.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadForkSource {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadGuestShare {
    pub id: String,
    /// The public hostname the link points at.
    pub host: String,
    pub expires_at: String,
    /// Set once, when the guest opens the link.
    #[serde(default)]
    pub guest_name: Option<String>,
    #[serde(default)]
    pub messages: Vec<ThreadGuestMessage>,
}

impl ThreadGuestShare {
    /// The messages waiting for the owner to send or dismiss them.
    pub fn pending(&self) -> impl Iterator<Item = &ThreadGuestMessage> {
        self.messages
            .iter()
            .filter(|m| m.status == GuestMessageStatus::Pending)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuestMessageStatus {
    Pending,
    Sent,
    Dismissed,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadGuestMessage {
    pub id: String,
    pub text: String,
    pub status: GuestMessageStatus,
    pub submitted_at: String,
    #[serde(default)]
    pub attachments: Vec<ChatAttachment>,
}

/// The part of a message's `context` the native client reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest: Option<GuestAttribution>,
}

/// Set on a message the owner sent for a guest: the guest's name and their own words. The
/// message's `text` is what the agent got, which says who it came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuestAttribution {
    pub name: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrchestrationRun {
    pub id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
    pub ordinal: u64,
    #[serde(rename = "providerInstanceId")]
    pub provider_instance_id: String,
    #[serde(rename = "modelSelection")]
    pub model_selection: ModelSelection,
    pub status: ThreadStatus,
    #[serde(rename = "requestedAt")]
    pub requested_at: String,
    #[serde(rename = "startedAt", default)]
    pub started_at: Option<String>,
    #[serde(rename = "completedAt", default)]
    pub completed_at: Option<String>,
    #[serde(rename = "userMessageId", default)]
    pub user_message_id: String,
    #[serde(rename = "providerThreadId", default)]
    pub provider_thread_id: Option<String>,
    #[serde(rename = "activeAttemptId", default)]
    pub active_attempt_id: Option<String>,
    #[serde(rename = "queuePosition", default)]
    pub queue_position: Option<u64>,
    #[serde(rename = "queueHeld", default)]
    pub queue_held: Option<bool>,
    /// A client is editing this queued message, so the queue waits at it.
    #[serde(rename = "editHeld", default)]
    pub edit_held: Option<bool>,
    #[serde(rename = "freshContext", default)]
    pub fresh_context: Option<bool>,
    #[serde(rename = "outputSchema", default)]
    pub output_schema: Option<Value>,
}

impl OrchestrationRun {
    /// Its queued message has not reached the agent, so it is not part of the conversation yet.
    pub fn holds_queued_message(&self) -> bool {
        self.status == ThreadStatus::Queued
            || (self.status == ThreadStatus::Cancelled && self.started_at.is_none())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConversationMessage {
    pub id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
    #[serde(rename = "runId", default)]
    pub run_id: Option<String>,
    pub role: MessageRole,
    pub text: String,
    #[serde(default)]
    pub streaming: bool,
    #[serde(default)]
    pub attachments: Vec<ChatAttachment>,
    #[serde(default)]
    pub context: Option<MessageContext>,
    /// Queued without a model of its own, so it takes the thread's when it goes out.
    #[serde(rename = "followsThreadSelection", default)]
    pub follows_thread_selection: bool,
    #[serde(rename = "delegatedCompletion", default)]
    pub delegated_completion: Option<Value>,
    #[serde(default)]
    pub notification: Option<Value>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanStep {
    pub id: String,
    pub text: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum PlanArtifact {
    #[serde(rename = "proposed_plan")]
    ProposedPlan {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        status: String,
        markdown: String,
    },
    #[serde(rename = "todo_list")]
    TodoList {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        status: String,
        #[serde(default)]
        steps: Vec<PlanStep>,
        #[serde(default)]
        explanation: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnItemStatus {
    Idle,
    Pending,
    Running,
    Waiting,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderFailure {
    pub class: String,
    pub message: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub retryable: Option<bool>,
}

/// Forward-compatible tagged union of `OrchestrationV2TurnItem`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum TurnItem {
    #[serde(rename = "user_message")]
    UserMessage {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "messageId")]
        message_id: String,
        text: String,
        #[serde(default)]
        attachments: Vec<ChatAttachment>,
        #[serde(default)]
        context: Option<MessageContext>,
        /// `turn_start`, `queued_turn` or a steer.
        #[serde(rename = "inputIntent", default)]
        input_intent: String,
    },
    #[serde(rename = "assistant_message")]
    AssistantMessage {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "messageId")]
        message_id: String,
        text: String,
        #[serde(default)]
        streaming: bool,
    },
    #[serde(rename = "reasoning")]
    Reasoning {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        text: String,
        #[serde(default)]
        streaming: bool,
    },
    #[serde(rename = "proposed_plan")]
    ProposedPlan {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "planId")]
        plan_id: String,
        markdown: String,
        #[serde(default)]
        streaming: bool,
    },
    #[serde(rename = "todo_list")]
    TodoList {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "planId")]
        plan_id: String,
        #[serde(default)]
        steps: Vec<PlanStep>,
        #[serde(default)]
        explanation: Option<String>,
    },
    #[serde(rename = "command_execution")]
    CommandExecution {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        input: String,
        #[serde(default)]
        output: Option<String>,
        #[serde(rename = "exitCode", default)]
        exit_code: Option<i64>,
    },
    #[serde(rename = "file_change")]
    FileChange {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "fileName")]
        file_name: String,
        #[serde(default)]
        additions: Option<u64>,
        #[serde(default)]
        deletions: Option<u64>,
        #[serde(rename = "diffStr", default)]
        diff_str: Option<String>,
    },
    #[serde(rename = "file_search")]
    FileSearch {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(default)]
        pattern: Option<String>,
    },
    #[serde(rename = "web_search")]
    WebSearch {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(default)]
        patterns: Option<Vec<String>>,
    },
    #[serde(rename = "dynamic_tool")]
    DynamicTool {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "toolName", default)]
        tool_name: Option<String>,
        #[serde(default)]
        input: Value,
        #[serde(default)]
        output: Option<Value>,
    },
    #[serde(rename = "approval_request")]
    ApprovalRequest {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "requestKind")]
        request_kind: ProviderRequestKind,
        #[serde(default)]
        prompt: Option<String>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        options: Option<Vec<ApprovalOption>>,
    },
    #[serde(rename = "user_input_request")]
    UserInputRequest {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(default)]
        questions: Vec<UserInputQuestion>,
        #[serde(rename = "responseMode", default)]
        response_mode: Option<String>,
    },
    #[serde(rename = "secret_request")]
    SecretRequest {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        label: String,
        reason: String,
        #[serde(default)]
        url: Option<String>,
        #[serde(default)]
        placeholder: Option<String>,
        #[serde(default)]
        fields: Option<Vec<SecretRequestField>>,
        #[serde(rename = "secretStatus")]
        secret_status: SecretRequestStatus,
    },
    #[serde(rename = "system_notice")]
    SystemNotice {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        message: String,
        #[serde(default)]
        level: Option<String>,
    },
    #[serde(rename = "error")]
    Error {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        failure: ProviderFailure,
    },
    #[serde(rename = "notification")]
    Notification {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        summary: String,
        #[serde(default)]
        detail: Option<String>,
    },
    #[serde(rename = "subagent")]
    Subagent {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "subagentId")]
        subagent_id: String,
        /// The thread on a linked environment that runs this task, when it runs there.
        #[serde(rename = "remoteChild", default)]
        remote_child: Option<RemoteTaskChild>,
        #[serde(default)]
        prompt: String,
        #[serde(default)]
        result: Option<String>,
    },
    /// An agent asked the user to move its thread to a linked machine. The user picks the
    /// machine; `environment_id` is only the agent's suggestion.
    #[serde(rename = "handoff_request")]
    HandoffRequest {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "environmentId", default)]
        environment_id: Option<String>,
        #[serde(default)]
        label: Option<String>,
        #[serde(rename = "projectId", default)]
        project_id: Option<String>,
        #[serde(rename = "handoffStatus")]
        handoff_status: crate::HandoffRequestStatus,
        #[serde(rename = "acceptedLabel", default)]
        accepted_label: Option<String>,
    },
    #[serde(rename = "compaction")]
    Compaction {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        #[serde(rename = "providerThreadId", default)]
        provider_thread_id: Option<String>,
        #[serde(rename = "startedAt", default)]
        started_at: Option<String>,
        #[serde(rename = "completedAt", default)]
        completed_at: Option<String>,
        #[serde(rename = "afterTokenCount", default)]
        after_token_count: Option<u64>,
    },
    #[serde(rename = "run_interrupt_request")]
    RunInterruptRequest {
        id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId", default)]
        run_id: Option<String>,
        ordinal: u64,
        status: TurnItemStatus,
        #[serde(default)]
        title: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: String,
    },
    #[serde(other)]
    Unknown,
}

impl TurnItem {
    pub fn id(&self) -> Option<&str> {
        match self {
            Self::UserMessage { id, .. }
            | Self::AssistantMessage { id, .. }
            | Self::Reasoning { id, .. }
            | Self::ProposedPlan { id, .. }
            | Self::TodoList { id, .. }
            | Self::CommandExecution { id, .. }
            | Self::FileChange { id, .. }
            | Self::FileSearch { id, .. }
            | Self::WebSearch { id, .. }
            | Self::DynamicTool { id, .. }
            | Self::ApprovalRequest { id, .. }
            | Self::UserInputRequest { id, .. }
            | Self::SecretRequest { id, .. }
            | Self::SystemNotice { id, .. }
            | Self::Error { id, .. }
            | Self::Notification { id, .. }
            | Self::Subagent { id, .. }
            | Self::HandoffRequest { id, .. }
            | Self::Compaction { id, .. }
            | Self::RunInterruptRequest { id, .. } => Some(id.as_str()),
            Self::Unknown => None,
        }
    }

    pub fn thread_id(&self) -> Option<&str> {
        match self {
            Self::UserMessage { thread_id, .. }
            | Self::AssistantMessage { thread_id, .. }
            | Self::Reasoning { thread_id, .. }
            | Self::ProposedPlan { thread_id, .. }
            | Self::TodoList { thread_id, .. }
            | Self::CommandExecution { thread_id, .. }
            | Self::FileChange { thread_id, .. }
            | Self::FileSearch { thread_id, .. }
            | Self::WebSearch { thread_id, .. }
            | Self::DynamicTool { thread_id, .. }
            | Self::ApprovalRequest { thread_id, .. }
            | Self::UserInputRequest { thread_id, .. }
            | Self::SecretRequest { thread_id, .. }
            | Self::SystemNotice { thread_id, .. }
            | Self::Error { thread_id, .. }
            | Self::Notification { thread_id, .. }
            | Self::Subagent { thread_id, .. }
            | Self::HandoffRequest { thread_id, .. }
            | Self::Compaction { thread_id, .. }
            | Self::RunInterruptRequest { thread_id, .. } => Some(thread_id.as_str()),
            Self::Unknown => None,
        }
    }

    pub fn ordinal(&self) -> u64 {
        match self {
            Self::UserMessage { ordinal, .. }
            | Self::AssistantMessage { ordinal, .. }
            | Self::Reasoning { ordinal, .. }
            | Self::ProposedPlan { ordinal, .. }
            | Self::TodoList { ordinal, .. }
            | Self::CommandExecution { ordinal, .. }
            | Self::FileChange { ordinal, .. }
            | Self::FileSearch { ordinal, .. }
            | Self::WebSearch { ordinal, .. }
            | Self::DynamicTool { ordinal, .. }
            | Self::ApprovalRequest { ordinal, .. }
            | Self::UserInputRequest { ordinal, .. }
            | Self::SecretRequest { ordinal, .. }
            | Self::SystemNotice { ordinal, .. }
            | Self::Error { ordinal, .. }
            | Self::Notification { ordinal, .. }
            | Self::Subagent { ordinal, .. }
            | Self::HandoffRequest { ordinal, .. }
            | Self::Compaction { ordinal, .. }
            | Self::RunInterruptRequest { ordinal, .. } => *ordinal,
            Self::Unknown => u64::MAX,
        }
    }

    pub fn updated_at(&self) -> &str {
        match self {
            Self::UserMessage { updated_at, .. }
            | Self::AssistantMessage { updated_at, .. }
            | Self::Reasoning { updated_at, .. }
            | Self::ProposedPlan { updated_at, .. }
            | Self::TodoList { updated_at, .. }
            | Self::CommandExecution { updated_at, .. }
            | Self::FileChange { updated_at, .. }
            | Self::FileSearch { updated_at, .. }
            | Self::WebSearch { updated_at, .. }
            | Self::DynamicTool { updated_at, .. }
            | Self::ApprovalRequest { updated_at, .. }
            | Self::UserInputRequest { updated_at, .. }
            | Self::SecretRequest { updated_at, .. }
            | Self::SystemNotice { updated_at, .. }
            | Self::Error { updated_at, .. }
            | Self::Notification { updated_at, .. }
            | Self::Subagent { updated_at, .. }
            | Self::HandoffRequest { updated_at, .. }
            | Self::Compaction { updated_at, .. }
            | Self::RunInterruptRequest { updated_at, .. } => updated_at.as_str(),
            Self::Unknown => "",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectedTurnItem {
    pub position: u64,
    pub visibility: String,
    #[serde(rename = "sourceThreadId")]
    pub source_thread_id: String,
    #[serde(rename = "sourceItemId")]
    pub source_item_id: String,
    pub item: TurnItem,
}

/// A task delegated to a linked environment (`OrchestrationV2RemoteTaskChild`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteTaskChild {
    #[serde(rename = "environmentId")]
    pub environment_id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
    pub label: String,
    #[serde(default)]
    pub title: Option<String>,
}

/// A page of older timeline rows (`OrchestrationV2ThreadHistoryPage`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadHistoryPage {
    #[serde(rename = "snapshotSequence")]
    pub snapshot_sequence: u64,
    #[serde(default)]
    pub items: Vec<ProjectedTurnItem>,
    #[serde(rename = "nextCursor", default)]
    pub next_cursor: Option<String>,
    #[serde(rename = "hasMoreHistory", default)]
    pub has_more_history: bool,
}

/// A checkpoint scope; one with a `repository_path` follows the thread and is no place to rewind to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointScope {
    pub id: String,
    #[serde(default)]
    pub repository_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAttempt {
    pub id: String,
    pub run_id: String,
    #[serde(default)]
    pub provider_turn_id: Option<String>,
}

/// The parts of `OrchestrationV2ProviderCapabilities` the native client reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderCapabilities {
    pub threads: ThreadCapabilities,
    pub turns: TurnCapabilities,
    pub context: ContextCapabilities,
    pub identity: IdentityCapabilities,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadCapabilities {
    pub can_fork_thread: bool,
    pub can_fork_from_turn: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnCapabilities {
    pub supports_interrupt: bool,
    pub supports_active_steering: bool,
    pub supports_steering_by_interrupt_restart: bool,
}

impl TurnCapabilities {
    pub fn can_steer(&self) -> bool {
        self.supports_active_steering
            || (self.supports_interrupt && self.supports_steering_by_interrupt_restart)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContextCapabilities {
    pub supports_full_thread_handoff: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentityCapabilities {
    pub native_thread_ids: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSession {
    pub id: String,
    pub provider_instance_id: String,
    pub status: String,
    pub capabilities: ProviderCapabilities,
}

/// Context tokens a provider reported; `updated_at` is absent on a provider thread's own usage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextTokenUsage {
    pub used_tokens: u64,
    #[serde(default)]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderThread {
    pub id: String,
    pub provider_instance_id: String,
    #[serde(default)]
    pub provider_session_id: Option<String>,
    #[serde(default)]
    pub app_thread_id: Option<String>,
    #[serde(default)]
    pub owner_node_id: Option<String>,
    #[serde(default)]
    pub native_thread_ref: Option<Value>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub first_run_ordinal: Option<u64>,
    #[serde(default)]
    pub last_run_ordinal: Option<u64>,
    #[serde(default)]
    pub context_usage: Option<ContextTokenUsage>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRef {
    #[serde(default)]
    pub driver: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTurn {
    pub id: String,
    pub provider_thread_id: String,
    #[serde(default)]
    pub run_attempt_id: Option<String>,
    #[serde(default)]
    pub native_turn_ref: Option<NativeRef>,
    #[serde(default)]
    pub ordinal: u64,
    pub status: String,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(default)]
    pub token_usage: Option<ContextTokenUsage>,
    #[serde(default)]
    pub turn_token_usage: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferPoint {
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferResolution {
    #[serde(default)]
    pub strategy: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextTransfer {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub source_thread_id: String,
    pub target_thread_id: String,
    pub source_point: TransferPoint,
    #[serde(default)]
    pub source_provider_instance_id: Option<String>,
    #[serde(default)]
    pub source_token_usage: Option<ContextTokenUsage>,
    pub status: String,
    #[serde(default)]
    pub resolution: Option<TransferResolution>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedProviderSession {
    pub provider_session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadProjection {
    pub thread: AppThread,
    #[serde(default)]
    pub runs: Vec<OrchestrationRun>,
    #[serde(rename = "runtimeRequests", default)]
    pub runtime_requests: Vec<RuntimeRequest>,
    #[serde(default)]
    pub messages: Vec<ConversationMessage>,
    #[serde(default)]
    pub plans: Vec<PlanArtifact>,
    #[serde(rename = "turnItems", default)]
    pub turn_items: Vec<TurnItem>,
    #[serde(rename = "visibleTurnItems", default)]
    pub visible_turn_items: Vec<ProjectedTurnItem>,
    #[serde(default)]
    pub checkpoints: crate::checkpoint::Checkpoints,
    #[serde(rename = "checkpointScopes", default)]
    pub checkpoint_scopes: Vec<CheckpointScope>,
    #[serde(default)]
    pub attempts: Vec<RunAttempt>,
    #[serde(rename = "providerSessions", default)]
    pub provider_sessions: Vec<ProviderSession>,
    #[serde(rename = "providerThreads", default)]
    pub provider_threads: Vec<ProviderThread>,
    #[serde(rename = "providerTurns", default)]
    pub provider_turns: Vec<ProviderTurn>,
    #[serde(rename = "contextTransfers", default)]
    pub context_transfers: Vec<ContextTransfer>,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum DomainEvent {
    #[serde(
        rename = "thread.created",
        alias = "thread.archived",
        alias = "thread.unarchived",
        alias = "thread.deleted",
        alias = "thread.settled",
        alias = "thread.unsettled",
        alias = "thread.snoozed",
        alias = "thread.unsnoozed",
        alias = "thread.pinned",
        alias = "thread.unpinned",
        alias = "thread.visited",
        alias = "thread.marked-unread",
        alias = "thread.metadata-updated",
        alias = "thread.runtime-mode-updated",
        alias = "thread.interaction-mode-updated",
        alias = "thread.model-selection-updated",
        alias = "thread.provider-switched",
        alias = "thread.guest-share-updated"
    )]
    ThreadUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: Box<AppThread>,
    },
    #[serde(rename = "run.created", alias = "run.updated")]
    RunUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: OrchestrationRun,
    },
    #[serde(rename = "runtime-request.updated")]
    RuntimeRequestUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: RuntimeRequest,
    },
    #[serde(rename = "message.updated")]
    MessageUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: ConversationMessage,
    },
    #[serde(rename = "turn-item.updated")]
    TurnItemUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: TurnItem,
    },
    #[serde(rename = "plan.updated")]
    PlanUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: PlanArtifact,
    },
    #[serde(rename = "checkpoint.captured")]
    CheckpointCaptured {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: crate::checkpoint::PlacedCheckpoint,
    },
    #[serde(rename = "checkpoint-scope.created")]
    CheckpointScopeCreated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: CheckpointScope,
    },
    #[serde(rename = "run-attempt.created", alias = "run-attempt.updated")]
    RunAttemptUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: RunAttempt,
    },
    #[serde(
        rename = "provider-session.attached",
        alias = "provider-session.updated"
    )]
    ProviderSessionUpdated { payload: ProviderSession },
    #[serde(rename = "provider-session.detached")]
    ProviderSessionDetached { payload: DetachedProviderSession },
    #[serde(rename = "provider-thread.updated")]
    ProviderThreadUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: ProviderThread,
    },
    #[serde(rename = "provider-turn.updated")]
    ProviderTurnUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: ProviderTurn,
    },
    #[serde(
        rename = "context-transfer.created",
        alias = "context-transfer.updated"
    )]
    ContextTransferUpdated {
        #[serde(rename = "occurredAt")]
        occurred_at: String,
        payload: ContextTransfer,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ThreadStreamItem {
    #[serde(rename = "synchronized")]
    Synchronized,
    #[serde(rename = "snapshot")]
    Snapshot {
        #[serde(rename = "snapshotSequence")]
        snapshot_sequence: u64,
        projection: Box<ThreadProjection>,
        #[serde(rename = "historyCursor", default)]
        history_cursor: Option<String>,
        #[serde(rename = "hasMoreHistory", default)]
        has_more_history: Option<bool>,
    },
    #[serde(rename = "event")]
    Event {
        sequence: u64,
        event: Box<DomainEvent>,
    },
    #[serde(rename = "unknown-event")]
    UnknownEvent {
        sequence: u64,
        #[serde(rename = "eventType", default)]
        event_type: String,
    },
    #[serde(other)]
    Unknown,
}

// ---------------------------------------------------------------------------
// Commands (dispatchCommand / launchThread)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum DispatchMode {
    #[serde(rename = "start_immediately")]
    StartImmediately,
    #[serde(rename = "queue_after_active")]
    QueueAfterActive,
    #[serde(rename = "steer_active")]
    SteerActive {
        #[serde(rename = "targetRunId")]
        target_run_id: String,
    },
    #[serde(rename = "restart_active")]
    RestartActive {
        #[serde(rename = "targetRunId")]
        target_run_id: String,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ForkPoint {
    #[serde(rename = "run")]
    Run {
        #[serde(rename = "runId")]
        run_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum OrchestrationCommand {
    #[serde(rename = "message.dispatch")]
    MessageDispatch {
        /// `user` for anything the person typed (`OrchestrationV2Actor`).
        #[serde(rename = "createdBy")]
        created_by: String,
        /// The native client reports `web`, as the desktop app does.
        #[serde(rename = "creationSource")]
        creation_source: String,
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "messageId")]
        message_id: String,
        text: String,
        attachments: Vec<Value>,
        #[serde(rename = "modelSelection", skip_serializing_if = "Option::is_none")]
        model_selection: Option<ModelSelection>,
        #[serde(rename = "dispatchMode")]
        dispatch_mode: DispatchMode,
        /// Sends a guest's waiting message: the server puts in its text and files, so `text`
        /// and `attachments` go empty.
        #[serde(rename = "guestMessageId", skip_serializing_if = "Option::is_none")]
        guest_message_id: Option<String>,
    },
    #[serde(rename = "thread.guest-share.close")]
    GuestShareClose {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    #[serde(rename = "thread.guest-message.dismiss")]
    GuestMessageDismiss {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "guestMessageId")]
        guest_message_id: String,
    },
    #[serde(rename = "queued-message.promote-to-steer")]
    QueuedMessagePromote {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "queuedRunId")]
        queued_run_id: String,
        #[serde(rename = "targetRunId")]
        target_run_id: String,
    },
    #[serde(rename = "queue.resume")]
    QueueResume {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    #[serde(rename = "queued-run.start")]
    QueuedRunStart {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId")]
        run_id: String,
    },
    #[serde(rename = "queued-run.reorder")]
    QueuedRunReorder {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId")]
        run_id: String,
        /// `null` puts the run last.
        #[serde(rename = "beforeRunId")]
        before_run_id: Option<String>,
    },
    #[serde(rename = "queued-run.cancel")]
    QueuedRunCancel {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId")]
        run_id: String,
    },
    #[serde(rename = "queued-run.edit-hold")]
    QueuedRunEditHold {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId")]
        run_id: String,
        held: bool,
    },
    #[serde(rename = "queued-run.edit")]
    QueuedRunEdit {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId")]
        run_id: String,
        text: String,
        /// Absent keeps the model it was queued with.
        #[serde(rename = "modelSelection", skip_serializing_if = "Option::is_none")]
        model_selection: Option<ModelSelection>,
        /// Replaces the message's attachments; absent keeps them.
        #[serde(skip_serializing_if = "Option::is_none")]
        attachments: Option<Vec<Value>>,
    },
    #[serde(rename = "checkpoint.rollback")]
    CheckpointRollback {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "scopeId")]
        scope_id: String,
        #[serde(rename = "checkpointId")]
        checkpoint_id: String,
        #[serde(rename = "restoreFiles")]
        restore_files: bool,
    },
    #[serde(rename = "thread.user-input.dismiss")]
    UserInputDismiss {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    #[serde(rename = "thread.fork")]
    ThreadFork {
        #[serde(rename = "createdBy")]
        created_by: String,
        #[serde(rename = "creationSource")]
        creation_source: String,
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "sourceThreadId")]
        source_thread_id: String,
        #[serde(rename = "targetThreadId")]
        target_thread_id: String,
        #[serde(rename = "sourcePoint")]
        source_point: ForkPoint,
        title: String,
    },
    #[serde(rename = "run.interrupt")]
    RunInterrupt {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runId")]
        run_id: String,
        /// Queued messages wait after a stop until the user sends one.
        #[serde(rename = "holdQueue", skip_serializing_if = "Option::is_none")]
        hold_queue: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "thread.stop")]
    ThreadStop {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "runtime-request.respond")]
    RuntimeRequestRespond {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        decision: Option<ApprovalDecision>,
        #[serde(skip_serializing_if = "Option::is_none")]
        feedback: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        answers: Option<Value>,
    },
    #[serde(rename = "thread.runtime-mode.set")]
    ThreadRuntimeModeSet {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runtimeMode")]
        runtime_mode: RuntimeMode,
    },
    #[serde(rename = "thread.model-selection.set")]
    ThreadModelSelectionSet {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "modelSelection")]
        model_selection: ModelSelection,
    },
    #[serde(rename = "thread.metadata.update")]
    ThreadMetadataUpdate {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        title: String,
    },
    #[serde(rename = "thread.settle")]
    ThreadSettle {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    #[serde(rename = "thread.unsettle")]
    ThreadUnsettle {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        /// `user`, the only reason a client may give.
        reason: String,
    },
    #[serde(rename = "thread.pin")]
    ThreadPin {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        /// Where the thread lands in the pinned run; without one the server picks the top.
        #[serde(rename = "orderKey", skip_serializing_if = "Option::is_none")]
        order_key: Option<String>,
    },
    #[serde(rename = "thread.pin.reorder")]
    ThreadPinReorder {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "orderKey")]
        order_key: String,
    },
    #[serde(rename = "thread.active.reorder")]
    ThreadActiveReorder {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "orderKey")]
        order_key: String,
    },
    #[serde(rename = "thread.unpin")]
    ThreadUnpin {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    #[serde(rename = "thread.snooze")]
    ThreadSnooze {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        /// Omitted hides the thread until the user brings it back.
        #[serde(rename = "snoozedUntil", skip_serializing_if = "Option::is_none")]
        snoozed_until: Option<String>,
    },
    #[serde(rename = "thread.unsnooze")]
    ThreadUnsnooze {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        reason: String,
    },
    #[serde(rename = "thread.visit")]
    ThreadVisit {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "visitedAt")]
        visited_at: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        opened: Option<bool>,
    },
    #[serde(rename = "thread.archive")]
    ThreadArchive {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    #[serde(rename = "thread.unarchive")]
    ThreadUnarchive {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    #[serde(rename = "thread.delete")]
    ThreadDelete {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "onlyIfUnused", skip_serializing_if = "Option::is_none")]
        only_if_unused: Option<bool>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatchCommandResult {
    pub sequence: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WorkspaceStrategy {
    #[serde(rename = "root")]
    Root {
        #[serde(skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
    },
    #[serde(rename = "existing_worktree")]
    ExistingWorktree {
        #[serde(rename = "worktreePath")]
        worktree_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
    },
    #[serde(rename = "worktree")]
    Worktree {
        #[serde(rename = "baseRef")]
        base_ref: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(rename = "startFromOrigin", skip_serializing_if = "Option::is_none")]
        start_from_origin: Option<bool>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LaunchInitialMessage {
    #[serde(rename = "messageId", skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub text: String,
    pub attachments: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LaunchThreadInput {
    #[serde(rename = "commandId")]
    pub command_id: String,
    #[serde(rename = "projectId")]
    pub project_id: String,
    pub title: String,
    #[serde(rename = "generateTitle", skip_serializing_if = "Option::is_none")]
    pub generate_title: Option<bool>,
    #[serde(rename = "modelSelection")]
    pub model_selection: ModelSelection,
    #[serde(rename = "runtimeMode")]
    pub runtime_mode: RuntimeMode,
    #[serde(rename = "interactionMode")]
    pub interaction_mode: ProviderInteractionMode,
    #[serde(rename = "workspaceStrategy")]
    pub workspace_strategy: WorkspaceStrategy,
    #[serde(rename = "initialMessage", skip_serializing_if = "Option::is_none")]
    pub initial_message: Option<LaunchInitialMessage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LaunchThreadResult {
    #[serde(rename = "threadId")]
    pub thread_id: String,
    pub projection: ThreadProjection,
    pub resumed: bool,
    #[serde(default)]
    pub sequence: Option<u64>,
}

#[cfg(test)]
mod activity_tests {
    use super::ThreadShell;

    fn thread(extra: serde_json::Value) -> ThreadShell {
        let mut v = serde_json::json!({
            "id": "t", "projectId": "p", "title": "t", "providerInstanceId": "replay",
            "modelSelection": {"instanceId": "replay", "model": "m"},
            "runtimeMode": "full-access", "interactionMode": "default", "status": "idle",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-05T00:00:00.000Z"
        });
        v.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn activity_prefers_messages_and_runs_over_updated_at() {
        let t = thread(serde_json::json!({
            "latestUserMessageAt": "2026-01-02T00:00:00.000Z",
            "latestRunCompletedAt": "2026-01-03T00:00:00.000Z"
        }));
        assert_eq!(t.activity_timestamp(), "2026-01-03T00:00:00.000Z");
        assert_eq!(
            thread(serde_json::json!({})).activity_timestamp(),
            "2026-01-05T00:00:00.000Z"
        );
    }
}

#[cfg(test)]
mod guest_tests {
    use serde_json::json;

    use super::{DomainEvent, OrchestrationCommand};

    #[test]
    fn reads_a_guest_share_off_its_own_event_and_a_sent_message() {
        let event: DomainEvent = serde_json::from_value(json!({
            "type": "thread.guest-share-updated",
            "occurredAt": "2026-01-01T00:00:00.000Z",
            "payload": {
                "id": "t", "projectId": "p", "title": "T", "providerInstanceId": "codex",
                "modelSelection": { "instanceId": "codex", "model": "m" },
                "runtimeMode": "full-access", "interactionMode": "default",
                "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
                "guestShare": {
                    "id": "s", "host": "a.relay.example", "createdAt": "2026-01-01T00:00:00.000Z",
                    "expiresAt": "2026-01-02T00:00:00.000Z", "guestName": "Sam",
                    "messages": [
                        { "id": "m1", "text": "hi", "status": "sent",
                          "submittedAt": "2026-01-01T00:00:00.000Z" },
                        { "id": "m2", "text": "again", "status": "pending",
                          "submittedAt": "2026-01-01T00:00:01.000Z" },
                    ],
                },
            },
        }))
        .unwrap();
        let DomainEvent::ThreadUpdated { payload, .. } = event else {
            panic!("{event:?}");
        };
        let share = payload.guest_share.unwrap();
        assert_eq!(share.guest_name.as_deref(), Some("Sam"));
        assert_eq!(
            share.pending().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["m2"]
        );

        let send = OrchestrationCommand::GuestMessageDismiss {
            command_id: "c".to_owned(),
            thread_id: "t".to_owned(),
            guest_message_id: "m2".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(send).unwrap(),
            json!({ "type": "thread.guest-message.dismiss", "commandId": "c",
                    "threadId": "t", "guestMessageId": "m2" })
        );
    }
}
