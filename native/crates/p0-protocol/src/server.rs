//! Server probe, configuration, provider/model catalog, and mode wire types.
//!
//! Mirrors `packages/contracts/src/{server,modelSelection,providerPolicy}.ts`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::auth::{ExecutionEnvironmentDescriptor, ServerAuthDescriptor};
use crate::usage::{
    UsageLimitSources, UsageLimits, lenient_option, lenient_optional_vec, lenient_vec,
};

pub const RPC_SERVER_PROBE: &str = "server.probe";
pub const RPC_SERVER_GET_CONFIG: &str = "server.getConfig";
pub const RPC_SERVER_SUBSCRIBE_CONFIG: &str = "subscribeServerConfig";
pub const RPC_SERVER_GET_SETTINGS: &str = "server.getSettings";
pub const RPC_SERVER_UPDATE_SETTINGS: &str = "server.updateSettings";
pub const RPC_SERVER_REFRESH_PROVIDERS: &str = "server.refreshProviders";
pub const RPC_SERVER_UPSERT_KEYBINDING: &str = "server.upsertKeybinding";
pub const RPC_SERVER_REMOVE_KEYBINDING: &str = "server.removeKeybinding";
pub const RPC_PEER_LINKS_LIST: &str = "peerLinks.list";
pub const RPC_PEER_LINKS_NAMES: &str = "peerLinks.names";
pub const RPC_PEER_LINKS_LINK: &str = "peerLinks.link";
pub const RPC_PEER_LINKS_UNLINK: &str = "peerLinks.unlink";
pub const RPC_PEER_LINKS_SUBSCRIBE_THREAD: &str = "peerLinks.subscribeThread";
pub const RPC_PEER_LINKS_THREAD_HISTORY_PAGE: &str = "peerLinks.threadHistoryPage";
pub const RPC_PEER_LINKS_THREAD_ITEM: &str = "peerLinks.threadItem";
pub const RPC_PLUGINS_SUBSCRIBE: &str = "plugins.subscribe";
pub const RPC_PLUGINS_SET_ENABLED: &str = "plugins.setEnabled";
pub const RPC_SERVER_GET_STORAGE_CLEANUP_REPORT: &str = "server.getStorageCleanupReport";
pub const RPC_SERVER_RUN_STORAGE_CLEANUP: &str = "server.runStorageCleanup";
pub const RPC_SERVER_GET_DATABASE_STORAGE: &str = "server.getDatabaseStorage";
pub const RPC_SERVER_RECLAIM_DATABASE_SPACE: &str = "server.reclaimDatabaseSpace";
pub const RPC_SERVER_GET_HOST_RESOURCES: &str = "server.getHostResources";
pub const RPC_SERVER_GET_PROCESS_DIAGNOSTICS: &str = "server.getProcessDiagnostics";
pub const RPC_SERVER_RETRY_RESOURCE_TELEMETRY: &str = "server.retryResourceTelemetry";
pub const RPC_SERVER_GET_TRACE_DIAGNOSTICS: &str = "server.getTraceDiagnostics";
pub const RPC_SCHEDULED_TASKS_SUBSCRIBE: &str = "scheduledTasks.subscribe";
pub const RPC_SCHEDULED_TASKS_SET_ENABLED: &str = "scheduledTasks.setEnabled";
pub const RPC_SCHEDULED_TASKS_DELETE: &str = "scheduledTasks.delete";
pub const RPC_SCHEDULED_TASKS_RUN_NOW: &str = "scheduledTasks.runNow";
pub const RPC_DEPLOY_OVERVIEW: &str = "deploy.overview";
pub const RPC_DEPLOY_CLI_STATUS: &str = "deploy.cliStatus";
pub const RPC_DEPLOY_CLI_LOGIN: &str = "deploy.cliLogin";
pub const RPC_DEPLOY_LINK: &str = "deploy.link";
pub const RPC_DEPLOY_UNLINK: &str = "deploy.unlink";
pub const RPC_DEPLOY_UPDATE_ACCOUNT: &str = "deploy.updateAccount";
pub const RPC_DEPLOY_LIST_PROJECTS: &str = "deploy.listProjects";
pub const RPC_DEPLOY_MAP_PROJECT: &str = "deploy.mapProject";
pub const RPC_DEPLOY_START: &str = "deploy.start";
pub const RPC_DEPLOY_DECIDE_APPROVAL: &str = "deploy.decideApproval";
pub const RPC_DEPLOY_STATUS: &str = "deploy.status";
pub const RPC_DEPLOY_LOGS: &str = "deploy.logs";
pub const RPC_DEPLOY_ROLLBACK: &str = "deploy.rollback";
pub const RPC_DEPLOY_DOMAINS: &str = "deploy.domains";
pub const RPC_DEPLOY_SET_ENV: &str = "deploy.setEnv";
pub const RPC_DOCKER_LIST: &str = "docker.list";
pub const RPC_DOCKER_LOGS: &str = "docker.logs";
pub const RPC_DOCKER_DEPLOY: &str = "docker.deploy";
pub const RPC_DOCKER_ACTION: &str = "docker.action";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerProbeResult {
    #[serde(rename = "serverTime", default)]
    pub server_time: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimeMode {
    ApprovalRequired,
    AutoAcceptEdits,
    Auto,
    FullAccess,
    #[serde(other)]
    Unknown,
}

impl RuntimeMode {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::ApprovalRequired => "approval-required",
            Self::AutoAcceptEdits => "auto-accept-edits",
            Self::Auto => "auto",
            Self::FullAccess => "full-access",
            Self::Unknown => "approval-required",
        }
    }

    pub fn next_cycle(self) -> Self {
        match self {
            Self::ApprovalRequired => Self::AutoAcceptEdits,
            Self::AutoAcceptEdits => Self::Auto,
            Self::Auto => Self::FullAccess,
            Self::FullAccess | Self::Unknown => Self::ApprovalRequired,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderInteractionMode {
    #[default]
    Default,
    Plan,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelSelection {
    #[serde(rename = "instanceId")]
    pub instance_id: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerProviderState {
    Ready,
    Warning,
    Error,
    Disabled,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerProviderAuth {
    pub status: String,
    #[serde(rename = "type", default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(rename = "workspaceId", default)]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerProviderModel {
    pub slug: String,
    pub name: String,
    #[serde(rename = "shortName", default)]
    pub short_name: Option<String>,
    #[serde(rename = "subProvider", default)]
    pub sub_provider: Option<String>,
    #[serde(rename = "isCustom", default)]
    pub is_custom: bool,
    #[serde(rename = "isDefault", default)]
    pub is_default: Option<bool>,
    #[serde(rename = "isLegacy", default)]
    pub is_legacy: Option<bool>,
    #[serde(default)]
    pub capabilities: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerProvider {
    #[serde(rename = "instanceId")]
    pub instance_id: String,
    pub driver: String,
    #[serde(rename = "displayName", default)]
    pub display_name: Option<String>,
    #[serde(rename = "accentColor", default)]
    pub accent_color: Option<String>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub installed: bool,
    #[serde(default)]
    pub version: Option<String>,
    pub status: ServerProviderState,
    #[serde(default)]
    pub auth: Option<ServerProviderAuth>,
    #[serde(rename = "checkedAt", default)]
    pub checked_at: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub availability: Option<String>,
    #[serde(
        rename = "supportedRuntimeModes",
        default,
        deserialize_with = "lenient_optional_vec"
    )]
    pub supported_runtime_modes: Option<Vec<RuntimeMode>>,
    #[serde(default)]
    pub models: Vec<ServerProviderModel>,
    /// `Some(false)` when the provider cannot rewind its conversation.
    #[serde(rename = "supportsConversationRollback", default)]
    pub supports_conversation_rollback: Option<bool>,
    #[serde(rename = "slashCommands", default)]
    pub slash_commands: Vec<ProviderSlashCommand>,
    #[serde(default)]
    pub skills: Vec<ProviderSkill>,
    #[serde(rename = "usageLimits", default, deserialize_with = "lenient_option")]
    pub usage_limits: Option<UsageLimits>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderSlashCommand {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderSkill {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(rename = "shortDescription", default)]
    pub short_description: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(rename = "userInvocable", default)]
    pub user_invocable: Option<bool>,
}

fn default_true() -> bool {
    true
}

impl ServerProvider {
    pub fn label(&self) -> &str {
        self.display_name.as_deref().unwrap_or(&self.instance_id)
    }

    pub fn is_available(&self) -> bool {
        self.enabled && self.availability.as_deref() != Some("unavailable")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeybindingShortcut {
    pub key: String,
    #[serde(rename = "metaKey", default)]
    pub meta_key: bool,
    #[serde(rename = "ctrlKey", default)]
    pub ctrl_key: bool,
    #[serde(rename = "shiftKey", default)]
    pub shift_key: bool,
    #[serde(rename = "altKey", default)]
    pub alt_key: bool,
    #[serde(rename = "modKey", default)]
    pub mod_key: bool,
}

impl KeybindingShortcut {
    pub fn to_wire_key(&self) -> String {
        let mut parts: Vec<&str> = Vec::with_capacity(6);
        if self.mod_key {
            parts.push("mod");
        }
        if self.meta_key {
            parts.push("meta");
        }
        if self.ctrl_key {
            parts.push("ctrl");
        }
        if self.alt_key {
            parts.push("alt");
        }
        if self.shift_key {
            parts.push("shift");
        }
        let key = match self.key.as_str() {
            " " => "space",
            "escape" => "esc",
            other => other,
        };
        parts.push(key);
        parts.join("+")
    }

    pub fn display_label(&self) -> String {
        let mut parts: Vec<String> = Vec::with_capacity(6);
        if self.mod_key {
            parts.push(if cfg!(target_os = "macos") {
                "⌘".to_owned()
            } else {
                "Ctrl".to_owned()
            });
        }
        if self.meta_key {
            parts.push(if cfg!(target_os = "macos") {
                "⌘".to_owned()
            } else {
                "Super".to_owned()
            });
        }
        if self.ctrl_key {
            parts.push("Ctrl".to_owned());
        }
        if self.alt_key {
            parts.push(if cfg!(target_os = "macos") {
                "⌥".to_owned()
            } else {
                "Alt".to_owned()
            });
        }
        if self.shift_key {
            parts.push("Shift".to_owned());
        }
        let key_display = match self.key.as_str() {
            " " => "Space".to_owned(),
            "escape" | "esc" => "Esc".to_owned(),
            "enter" => "Enter".to_owned(),
            "arrowup" => "↑".to_owned(),
            "arrowdown" => "↓".to_owned(),
            "arrowleft" => "←".to_owned(),
            "arrowright" => "→".to_owned(),
            other if other.len() == 1 => other.to_ascii_uppercase(),
            other => other.to_owned(),
        };
        parts.push(key_display);
        parts.join("+")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum KeybindingWhenNode {
    #[serde(rename = "identifier")]
    Identifier { name: String },
    #[serde(rename = "not")]
    Not { node: Box<KeybindingWhenNode> },
    #[serde(rename = "and")]
    And {
        left: Box<KeybindingWhenNode>,
        right: Box<KeybindingWhenNode>,
    },
    #[serde(rename = "or")]
    Or {
        left: Box<KeybindingWhenNode>,
        right: Box<KeybindingWhenNode>,
    },
    #[serde(other)]
    Unknown,
}

impl KeybindingWhenNode {
    pub fn to_expression(&self) -> String {
        fn wrap(node: &KeybindingWhenNode) -> String {
            match node {
                KeybindingWhenNode::Identifier { .. }
                | KeybindingWhenNode::Not { .. }
                | KeybindingWhenNode::Unknown => node.to_expression(),
                KeybindingWhenNode::And { .. } | KeybindingWhenNode::Or { .. } => {
                    format!("({})", node.to_expression())
                }
            }
        }
        match self {
            Self::Identifier { name } => name.clone(),
            Self::Not { node } => format!("!{}", wrap(node)),
            Self::And { left, right } => format!("{} && {}", wrap(left), wrap(right)),
            Self::Or { left, right } => format!("{} || {}", wrap(left), wrap(right)),
            Self::Unknown => String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedKeybindingRule {
    pub command: String,
    pub shortcut: KeybindingShortcut,
    #[serde(rename = "whenAst", default, skip_serializing_if = "Option::is_none")]
    pub when_ast: Option<KeybindingWhenNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeybindingReplaceTarget {
    pub key: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerUpsertKeybindingInput {
    pub key: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replace: Option<KeybindingReplaceTarget>,
}

pub type ServerRemoveKeybindingInput = KeybindingReplaceTarget;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerKeybindingMutationResult {
    #[serde(default, deserialize_with = "lenient_vec")]
    pub keybindings: Vec<ResolvedKeybindingRule>,
    #[serde(default)]
    pub issues: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerDirectEndpoint {
    #[serde(rename = "httpBaseUrl", alias = "url")]
    pub url: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinkSummary {
    #[serde(rename = "environmentId")]
    pub environment_id: String,
    pub label: String,
    #[serde(default)]
    pub urls: Vec<String>,
    pub access: String,
    pub status: String,
    #[serde(rename = "linkedAt", default)]
    pub linked_at: Option<String>,
    #[serde(rename = "expiresAt", default)]
    pub expires_at: Option<String>,
    #[serde(rename = "lastReachedAt", default)]
    pub last_reached_at: Option<String>,
    #[serde(rename = "lastError", default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinksListResult {
    #[serde(default)]
    pub links: Vec<PeerLinkSummary>,
}

/// A linked environment by name, which `peerLinks.names` answers without probing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinkName {
    #[serde(rename = "environmentId")]
    pub environment_id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinkNamesResult {
    #[serde(default)]
    pub links: Vec<PeerLinkName>,
}

/// A thread on a linked environment, as `peerLinks.subscribeThread` names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinkThreadInput {
    #[serde(rename = "environmentId")]
    pub environment_id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinkThreadHistoryInput {
    #[serde(flatten)]
    pub thread: PeerLinkThreadInput,
    pub cursor: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinkThreadItemInput {
    #[serde(flatten)]
    pub thread: PeerLinkThreadInput,
    #[serde(rename = "itemId")]
    pub item_id: String,
}

/// Why a linked environment's thread could not be read (`PeerLinkThreadReadError`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerLinkThreadReadError {
    pub reason: String,
    /// What the linking environment calls the linked one, when it still has the link.
    pub label: Option<String>,
    pub message: String,
}

impl PeerLinkThreadReadError {
    /// Reads the typed failure out of an RPC error value; `None` for any other error.
    pub fn from_error(error: &Value) -> Option<Self> {
        if error.get("_tag")?.as_str()? != "PeerLinkThreadReadError" {
            return None;
        }
        let text = |key: &str| error.get(key).and_then(Value::as_str).map(str::to_owned);
        Some(Self {
            reason: text("reason").unwrap_or_default(),
            label: text("label"),
            message: text("message").unwrap_or_default(),
        })
    }

    /// Whether asking again can succeed with nothing changed: the linked environment was only out
    /// of reach.
    pub fn is_unreachable(&self) -> bool {
        self.reason == "unreachable"
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerLinkRemoveResult {
    pub removed: bool,
    #[serde(rename = "endedThere", default)]
    pub ended_there: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    #[serde(default)]
    pub unofficial: bool,
    #[serde(rename = "externalServices", default)]
    pub external_services: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginInfo {
    pub manifest: PluginManifest,
    pub origin: String,
    pub enabled: bool,
    pub state: String,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginsSnapshot {
    #[serde(default)]
    pub plugins: Vec<PluginInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DatabaseStorageStatus {
    #[serde(rename = "databaseBytes")]
    pub database_bytes: f64,
    #[serde(rename = "reclaimableBytes")]
    pub reclaimable_bytes: f64,
    #[serde(rename = "incrementalVacuumEnabled")]
    pub incremental_vacuum_enabled: bool,
    #[serde(rename = "compactCommand")]
    pub compact_command: String,
    #[serde(rename = "canReclaim", default)]
    pub can_reclaim: Option<bool>,
    #[serde(rename = "reclaimFailure", default)]
    pub reclaim_failure: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageCleanupReportCounts {
    pub removed: u64,
    pub kept: u64,
    pub failed: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StorageCleanupReportEntry {
    pub kind: String,
    pub outcome: String,
    pub reason: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(rename = "projectPath", default)]
    pub project_path: Option<String>,
    #[serde(rename = "threadId", default)]
    pub thread_id: Option<String>,
    #[serde(rename = "threadTitle", default)]
    pub thread_title: Option<String>,
    #[serde(default)]
    pub bytes: Option<f64>,
    #[serde(default)]
    pub files: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StorageCleanupReport {
    pub trigger: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    #[serde(rename = "finishedAt")]
    pub finished_at: String,
    #[serde(default)]
    pub entries: Vec<StorageCleanupReportEntry>,
    pub counts: StorageCleanupReportCounts,
    #[serde(rename = "omittedCount", default)]
    pub omitted_count: u64,
    #[serde(rename = "bytesFreed", default)]
    pub bytes_freed: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScheduledTask {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub enabled: bool,
    #[serde(default)]
    pub schedule: Value,
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(rename = "threadId", default)]
    pub thread_id: Option<String>,
    #[serde(rename = "nextRunAt", default)]
    pub next_run_at: Option<String>,
    #[serde(rename = "lastRunAt", default)]
    pub last_run_at: Option<String>,
    #[serde(rename = "lastRunStatus", default)]
    pub last_run_status: String,
    #[serde(rename = "lastRunError", default)]
    pub last_run_error: Option<String>,
    #[serde(rename = "runCount", default)]
    pub run_count: u64,
    #[serde(rename = "blockedByPolicy", default)]
    pub blocked_by_policy: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScheduledTaskListResult {
    #[serde(default, deserialize_with = "lenient_vec")]
    pub tasks: Vec<ScheduledTask>,
    #[serde(rename = "timeZone", default)]
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostResourcesSnapshot {
    #[serde(rename = "sampledAt")]
    pub sampled_at: u64,
    #[serde(rename = "cpuUtilization", default)]
    pub cpu_utilization: Option<f64>,
    #[serde(rename = "cpuCount")]
    pub cpu_count: u64,
    #[serde(rename = "availableMemoryBytes")]
    pub available_memory_bytes: f64,
    #[serde(rename = "totalMemoryBytes")]
    pub total_memory_bytes: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerProcessDiagnosticsEntry {
    pub pid: u64,
    #[serde(rename = "startTimeMs", default)]
    pub start_time_ms: u64,
    #[serde(default)]
    pub ppid: u64,
    #[serde(default)]
    pub status: String,
    #[serde(rename = "cpuPercent", default)]
    pub cpu_percent: f64,
    #[serde(rename = "rssBytes", default)]
    pub rss_bytes: f64,
    #[serde(default)]
    pub elapsed: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub depth: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerProcessDiagnosticsResult {
    #[serde(rename = "serverPid")]
    pub server_pid: u64,
    #[serde(rename = "readAt")]
    pub read_at: String,
    #[serde(rename = "processCount", default)]
    pub process_count: u64,
    #[serde(rename = "totalRssBytes", default)]
    pub total_rss_bytes: f64,
    #[serde(rename = "totalCpuPercent", default)]
    pub total_cpu_percent: f64,
    #[serde(default)]
    pub processes: Vec<ServerProcessDiagnosticsEntry>,
    #[serde(default)]
    pub error: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerTraceDiagnosticsResult {
    #[serde(rename = "traceFilePath")]
    pub trace_file_path: String,
    #[serde(rename = "readAt")]
    pub read_at: String,
    #[serde(rename = "recordCount", default)]
    pub record_count: u64,
    #[serde(rename = "parseErrorCount", default)]
    pub parse_error_count: u64,
    #[serde(rename = "failureCount", default)]
    pub failure_count: u64,
    #[serde(rename = "interruptionCount", default)]
    pub interruption_count: u64,
    #[serde(rename = "slowSpanThresholdMs", default)]
    pub slow_span_threshold_ms: u64,
    #[serde(rename = "slowSpanCount", default)]
    pub slow_span_count: u64,
    #[serde(default)]
    pub error: Option<Value>,
}

/// Subset of `ServerConfig` returned by `server.getConfig`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerConfig {
    pub environment: ExecutionEnvironmentDescriptor,
    pub auth: ServerAuthDescriptor,
    /// Where the server keeps its own credentials: the OS keychain or a file.
    #[serde(rename = "credentialStorage", default)]
    pub credential_storage: Option<CredentialStorage>,
    pub cwd: String,
    #[serde(default)]
    pub hostname: Option<String>,
    /// Where threads started without a project live; absent when the server cannot offer them.
    #[serde(rename = "scratchWorkspaceRoot", default)]
    pub scratch_workspace_root: Option<String>,
    /// Where a project started from a name is made; absent when the server cannot offer that.
    #[serde(rename = "newProjectsRoot", default)]
    pub new_projects_root: Option<String>,
    #[serde(rename = "directEndpoints", default, deserialize_with = "lenient_vec")]
    pub direct_endpoints: Vec<ServerDirectEndpoint>,
    #[serde(rename = "keybindingsConfigPath", default)]
    pub keybindings_config_path: Option<String>,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub keybindings: Vec<ResolvedKeybindingRule>,
    #[serde(default)]
    pub issues: Vec<Value>,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub providers: Vec<ServerProvider>,
    #[serde(rename = "serverTime", default)]
    pub server_time: Option<String>,
    #[serde(default)]
    pub settings: Value,
    #[serde(rename = "managedPolicy", default)]
    pub managed_policy: Value,
    #[serde(rename = "featureFlags", default)]
    pub feature_flags: Value,
    /// Settings patches may carry `secretProviders`; older servers drop the key without an error.
    #[serde(rename = "secretProviderSettings", default)]
    pub secret_provider_settings: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialStorage {
    /// `keychain` or `file`.
    pub backend: String,
    pub label: String,
}

/// `subscribeServerConfig`: the config on connect, then what changes in it. Providers finish
/// probing after a server starts, so their statuses and models arrive here.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum ServerConfigEvent {
    #[serde(rename = "snapshot")]
    Snapshot { config: Box<ServerConfig> },
    #[serde(rename = "providerStatuses")]
    ProviderStatuses { payload: ProviderStatuses },
    #[serde(rename = "settingsUpdated")]
    SettingsUpdated { payload: SettingsUpdated },
    #[serde(rename = "keybindingsUpdated")]
    KeybindingsUpdated { payload: KeybindingsUpdated },
    /// Only sent to subscribers that ask with `usageLimitSources`.
    #[serde(rename = "usageLimitSourcesUpdated")]
    UsageLimitSourcesUpdated { payload: UsageLimitSources },
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProviderStatuses {
    #[serde(deserialize_with = "lenient_vec")]
    pub providers: Vec<ServerProvider>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SettingsUpdated {
    pub settings: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct KeybindingsUpdated {
    #[serde(deserialize_with = "lenient_vec")]
    pub keybindings: Vec<ResolvedKeybindingRule>,
    #[serde(default)]
    pub issues: Vec<Value>,
}

impl ServerConfigEvent {
    /// Brings the cached config and settings up to date.
    pub fn apply(self, config: &mut Option<ServerConfig>, settings: &mut Option<Value>) {
        match self {
            Self::Snapshot { config: next } => {
                *settings = Some(next.settings.clone());
                *config = Some(*next);
            }
            Self::ProviderStatuses { payload } => {
                if let Some(config) = config {
                    config.providers = payload.providers;
                }
            }
            Self::SettingsUpdated { payload } => {
                if let Some(config) = config {
                    config.settings = payload.settings.clone();
                }
                *settings = Some(payload.settings);
            }
            Self::KeybindingsUpdated { payload } => {
                if let Some(config) = config {
                    config.keybindings = payload.keybindings;
                    config.issues = payload.issues;
                }
            }
            // Not part of `server.getConfig`; the caller keeps them.
            Self::UsageLimitSourcesUpdated { .. } | Self::Other => {}
        }
    }
}

#[cfg(test)]
mod config_event_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn providers_that_finish_probing_replace_the_first_snapshot() {
        let event = |value| serde_json::from_value::<ServerConfigEvent>(value).unwrap();
        let (mut config, mut settings) = (None, None);
        event(json!({"version": 1, "type": "snapshot", "config": {
            "environment": {"environmentId": "e", "label": "box", "serverVersion": "1.0.0",
                "platform": {"os": "linux", "arch": "x64"}},
            "auth": {"policy": "desktop-managed-local", "bootstrapMethods": [],
                "sessionMethods": [], "sessionCookieName": "s"},
            "cwd": "/", "providers": [], "settings": {"a": 1},
        }}))
        .apply(&mut config, &mut settings);
        assert_eq!(settings, Some(json!({"a": 1})));

        event(
            json!({"version": 1, "type": "providerStatuses", "payload": {"providers": [
                {"instanceId": "codex", "driver": "codex", "enabled": true, "installed": true,
                 "status": "ready", "models": [{"slug": "m", "name": "M"}]},
            ]}}),
        )
        .apply(&mut config, &mut settings);
        assert_eq!(config.as_ref().unwrap().providers[0].models[0].slug, "m");

        event(json!({"version": 1, "type": "settingsUpdated", "payload": {"settings": {"a": 2}}}))
            .apply(&mut config, &mut settings);
        assert_eq!(settings, Some(json!({"a": 2})));

        // An event type this client does not know changes nothing.
        event(json!({"version": 1, "type": "somethingNewer", "payload": {}}))
            .apply(&mut config, &mut settings);
        assert_eq!(config.unwrap().providers.len(), 1);
    }

    #[test]
    fn an_entry_of_a_newer_shape_does_not_lose_the_event() {
        let event = |value| serde_json::from_value::<ServerConfigEvent>(value).unwrap();
        let providers = json!([
            {"instanceId": "codex", "driver": "codex", "status": "ready",
             "supportedRuntimeModes": ["auto", {"newer": true}]},
            {"instanceId": "next", "driver": "next", "status": {"newer": true}},
        ]);
        let rule = |command| {
            json!({"command": command, "shortcut": {"key": "k", "metaKey": false,
                "ctrlKey": false, "shiftKey": false, "altKey": false, "modKey": true}})
        };
        let keybindings = json!([rule("chat.new"), {"command": "next", "chord": ["k", "n"]}]);
        let (mut config, mut settings) = (None, None);
        event(json!({"version": 1, "type": "snapshot", "config": {
            "environment": {"environmentId": "e", "label": "box", "serverVersion": "1.0.0",
                "platform": {"os": "linux", "arch": "x64"}},
            "auth": {"policy": "desktop-managed-local", "bootstrapMethods": [],
                "sessionMethods": [], "sessionCookieName": "s"},
            "cwd": "/", "providers": providers, "keybindings": keybindings,
            "directEndpoints": [{"httpBaseUrl": "http://box"}, {"newer": true}],
        }}))
        .apply(&mut config, &mut settings);
        let read = config.as_ref().unwrap();
        assert_eq!(read.providers.len(), 1);
        assert_eq!(
            read.providers[0].supported_runtime_modes,
            Some(vec![RuntimeMode::Auto])
        );
        assert_eq!(read.keybindings.len(), 1);
        assert_eq!(read.direct_endpoints.len(), 1);

        event(json!({"type": "providerStatuses", "payload": {"providers": providers}}))
            .apply(&mut config, &mut settings);
        event(
            json!({"type": "keybindingsUpdated", "payload": {"keybindings":
            [rule("chat.new"), rule("chat.stop"), {"newer": true}]}}),
        )
        .apply(&mut config, &mut settings);
        let read = config.unwrap();
        assert_eq!((read.providers.len(), read.keybindings.len()), (1, 2));

        let saved: ServerKeybindingMutationResult =
            serde_json::from_value(json!({"keybindings": keybindings, "issues": []})).unwrap();
        assert_eq!(saved.keybindings.len(), 1);
        let tasks: ScheduledTaskListResult = serde_json::from_value(json!({"tasks": [
            {"id": "t", "title": "T", "prompt": "p", "enabled": true, "projectId": "p"},
            {"id": "newer"},
        ]}))
        .unwrap();
        assert_eq!(tasks.tasks.len(), 1);
    }
}

pub const RPC_SERVER_INSPECT_STORAGE: &str = "server.inspectStorage";
pub const RPC_SERVER_PURGE_AGENT_STORAGE: &str = "server.purgeAgentStorage";

/// Bytes in each part of the p0code home folder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StorageSizes {
    pub caches: f64,
    pub tools: f64,
    pub worktrees: f64,
    pub userdata: f64,
    pub other: f64,
}

/// What `server.inspectStorage` measured. `plan` is handed back to `server.purgeAgentStorage`
/// so it removes what was measured and nothing newer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StorageUsage {
    pub sizes: StorageSizes,
    pub reclaimable: f64,
    pub plan: String,
    /// Cleanup is paused while threads are active.
    #[serde(default)]
    pub busy: bool,
}

impl StorageUsage {
    pub fn total(&self) -> f64 {
        let s = &self.sizes;
        s.caches + s.tools + s.worktrees + s.userdata + s.other
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentStoragePurgeResult {
    #[serde(rename = "bytesFreed")]
    pub bytes_freed: f64,
    #[serde(default)]
    pub failed: bool,
}
