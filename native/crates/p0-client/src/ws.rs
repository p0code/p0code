//! WebSocket `effect/rpc` transport with 5s Ping / 15s liveness timeout, an `Ack` per `Chunk`,
//! `U+001E` frame-part reassembly, and jittered exponential backoff reconnect.
//!
//! The read loop never awaits a consumer. Bounded per-request queues acknowledge chunks only
//! after consumption; a peer exceeding the queue budget fails that stream explicitly.

use crate::server::ServerAddress;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{SinkExt as _, StreamExt as _};
use http::HeaderValue;
use p0_protocol::{
    ArchivedShellSnapshot, DatabaseStorageStatus, DispatchCommandResult, FramePartAssembler,
    HostResourcesSnapshot, LaunchThreadInput, LaunchThreadResult,
    ORCHESTRATION_PROTOCOL_QUERY_PARAM, ORCHESTRATION_PROTOCOL_VERSION, OrchestrationCommand,
    PeerLinkNamesResult, PeerLinkRemoveResult, PeerLinksListResult, PluginsSnapshot,
    RPC_ORCHESTRATION_DISPATCH_COMMAND, RPC_ORCHESTRATION_FORCE_STOP_THREAD,
    RPC_ORCHESTRATION_GET_ARCHIVED_SHELL_SNAPSHOT, RPC_ORCHESTRATION_LAUNCH_THREAD,
    RPC_ORCHESTRATION_SUBSCRIBE_SHELL, RPC_ORCHESTRATION_SUBSCRIBE_THREAD, RPC_PEER_LINKS_LINK,
    RPC_PEER_LINKS_LIST, RPC_PEER_LINKS_NAMES, RPC_PEER_LINKS_UNLINK, RPC_PLUGINS_SET_ENABLED,
    RPC_PLUGINS_SUBSCRIBE, RPC_SCHEDULED_TASKS_DELETE, RPC_SCHEDULED_TASKS_RUN_NOW,
    RPC_SCHEDULED_TASKS_SET_ENABLED, RPC_SCHEDULED_TASKS_SUBSCRIBE, RPC_SECRETS_ANSWER_REQUEST,
    RPC_SERVER_GET_CONFIG, RPC_SERVER_GET_DATABASE_STORAGE, RPC_SERVER_GET_HOST_RESOURCES,
    RPC_SERVER_GET_PROCESS_DIAGNOSTICS, RPC_SERVER_GET_SETTINGS,
    RPC_SERVER_GET_STORAGE_CLEANUP_REPORT, RPC_SERVER_GET_TRACE_DIAGNOSTICS, RPC_SERVER_PROBE,
    RPC_SERVER_RECLAIM_DATABASE_SPACE, RPC_SERVER_REFRESH_PROVIDERS, RPC_SERVER_REMOVE_KEYBINDING,
    RPC_SERVER_RETRY_RESOURCE_TELEMETRY, RPC_SERVER_RUN_STORAGE_CLEANUP,
    RPC_SERVER_UPDATE_SETTINGS, RPC_SERVER_UPSERT_KEYBINDING, RequestId, RpcClientFrame, RpcExit,
    RpcServerFrame, SOCKET_FRAME_PARTS_QUERY_PARAM, ScheduledTaskListResult,
    SecretRequestAnswerInput, ServerConfig, ServerKeybindingMutationResult, ServerProbeResult,
    ServerProcessDiagnosticsResult, ServerRemoveKeybindingInput, ServerTraceDiagnosticsResult,
    ServerUpsertKeybindingInput, ShellStreamItem, StorageCleanupReport, SubscribeShellInput,
    SubscribeThreadInput, ThreadStreamItem, decode_server_frame, encode_client_frame,
};
use p0_protocol::{
    DeployAccountInput, DeployCliInput, DeployCliLoginEvent, DeployCliLoginInput, DeployCliStatus,
    DeployDecideApprovalInput, DeployDeploymentInput, DeployDomain, DeployLinkInput,
    DeployLinkRpcResult, DeployLogsInput, DeployMapProjectInput, DeployOverview,
    DeployProjectInput, DeployProviderProject, DeployRecord, DeployResult, DeployRollbackInput,
    DeploySetEnvInput, DeployStartInput, DeployStartResult, DeployUpdateAccountInput,
    DeploymentStatus, DockerApp, DockerAppActionInput, DockerAppList, DockerDeployInput,
    DockerLogsInput, DockerLogsResult, RPC_DEPLOY_CLI_LOGIN, RPC_DEPLOY_CLI_STATUS,
    RPC_DEPLOY_DECIDE_APPROVAL, RPC_DEPLOY_DOMAINS, RPC_DEPLOY_LINK, RPC_DEPLOY_LIST_PROJECTS,
    RPC_DEPLOY_LOGS, RPC_DEPLOY_MAP_PROJECT, RPC_DEPLOY_OVERVIEW, RPC_DEPLOY_ROLLBACK,
    RPC_DEPLOY_SET_ENV, RPC_DEPLOY_START, RPC_DEPLOY_STATUS, RPC_DEPLOY_UNLINK,
    RPC_DEPLOY_UPDATE_ACCOUNT, RPC_DOCKER_ACTION, RPC_DOCKER_DEPLOY, RPC_DOCKER_LIST,
    RPC_DOCKER_LOGS,
};
use rand::RngExt as _;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tracing::{debug, info, warn};
use url::Url;

use crate::auth::{AuthMode, current_client_os, issue_bearer_token};
use crate::error::ClientError;
use crate::remote::{EnvironmentId, verify_environment};

const DEFAULT_PING_INTERVAL: Duration = Duration::from_secs(5);
const DEFAULT_LIVENESS_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// Source builds and image pulls run for many minutes on the server (up to 30 for a Docker
/// build); the ordinary deadline would interrupt them.
pub(crate) const BUILD_TIMEOUT: Duration = Duration::from_secs(35 * 60);
const RETRY_BASE_DELAY: Duration = Duration::from_millis(500);
const RETRY_MAX_DELAY: Duration = Duration::from_secs(30);
const HEALTHY_RESET_AFTER: Duration = Duration::from_secs(30);

/// How long to wait before signing in again after the `n`th consecutive revocation of our
/// desktop session, or `None` to stop until the user asks. Another desktop GUI on the same `p0d`
/// revokes us whenever it signs in; without this, two GUIs would sign each other out forever.
pub fn revoked_session_retry_delay(consecutive_revocations: u32) -> Option<Duration> {
    match consecutive_revocations {
        0 | 1 => Some(Duration::ZERO),
        2 => Some(Duration::from_secs(5)),
        3 => Some(Duration::from_secs(30)),
        _ => None,
    }
}

/// Transport connection status exposed to the UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Reconnecting {
        attempt: u32,
        next_retry_ms: u64,
        last_error: String,
    },
    /// Another desktop client signed in to this `p0d`, which revoked our session. `retry_in_ms`
    /// is `None` once we stopped signing back in automatically; `reconnect_now` resumes.
    SignedOutElsewhere {
        retry_in_ms: Option<u64>,
    },
    AuthFailed(String),
    /// The address answers as another install than the one this connection belongs to, so no
    /// credential was sent to it. Only `reconnect_now` asks again.
    Mismatch(String),
}

#[derive(Debug, Clone)]
pub struct ClientConfig {
    pub server: ServerAddress,
    pub auth: AuthMode,
    /// The environment this connection belongs to. Before every attempt the address is asked who
    /// it is, and the credential is only sent when it answers as this one.
    pub expect_environment: Option<EnvironmentId>,
    pub ping_interval: Duration,
    pub liveness_timeout: Duration,
    pub request_timeout: Duration,
    /// How long one attempt may take to open the socket, from TCP to the WebSocket upgrade.
    pub handshake_timeout: Duration,
    /// See [`revoked_session_retry_delay`]; replaceable so tests need not wait.
    pub revoked_retry_delay: fn(u32) -> Option<Duration>,
}

impl ClientConfig {
    pub fn new(server: impl Into<ServerAddress>, auth: AuthMode) -> Self {
        Self {
            server: server.into(),
            auth,
            expect_environment: None,
            ping_interval: DEFAULT_PING_INTERVAL,
            liveness_timeout: DEFAULT_LIVENESS_TIMEOUT,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            revoked_retry_delay: revoked_session_retry_delay,
        }
    }
}

/// Per-stream cap on values waiting for the UI. Acks are withheld until values are consumed, so a
/// compliant server never reaches it; it only stops a peer that ignores flow control.
const STREAM_QUEUE_VALUES: usize = 4096;

struct StreamValue {
    value: Value,
    ack: bool,
}

enum ActorCmd {
    Ack {
        id: u64,
    },
    Unary {
        id: u64,
        tag: String,
        payload: Value,
        reply: oneshot::Sender<Result<Value, ClientError>>,
    },
    Stream {
        id: u64,
        tag: String,
        payload: Value,
        sink: mpsc::Sender<Result<StreamValue, ClientError>>,
    },
    Interrupt {
        id: u64,
    },
    ReconnectNow,
    Shutdown,
}

/// The commands of the client's handles. Requests that arrive while a socket is being opened are
/// held, so they keep their order and go out once it is open.
struct Commands {
    rx: mpsc::UnboundedReceiver<ActorCmd>,
    held: VecDeque<ActorCmd>,
}

impl Commands {
    async fn next(&mut self) -> Option<ActorCmd> {
        match self.held.pop_front() {
            Some(cmd) => Some(cmd),
            None => self.rx.recv().await,
        }
    }

    /// Resolves when the user reconnects or the client shuts down; holds everything else.
    async fn interrupted(&mut self) -> SessionOutcome {
        loop {
            match self.rx.recv().await {
                None | Some(ActorCmd::Shutdown) => return SessionOutcome::Shutdown,
                Some(ActorCmd::ReconnectNow) => return SessionOutcome::ReconnectNow,
                Some(cmd) => self.held.push_back(cmd),
            }
        }
    }
}

enum PendingCall {
    Unary(oneshot::Sender<Result<Value, ClientError>>),
    Stream(mpsc::Sender<Result<StreamValue, ClientError>>),
}

/// Handle to a live streaming RPC subscription. Dropping it sends `Interrupt` to the server.
pub struct Subscription<T> {
    id: u64,
    rx: mpsc::Receiver<Result<StreamValue, ClientError>>,
    cmd_tx: mpsc::UnboundedSender<ActorCmd>,
    _marker: std::marker::PhantomData<T>,
}

impl<T: DeserializeOwned> Subscription<T> {
    pub async fn recv(&mut self) -> Option<Result<T, ClientError>> {
        let raw = self.rx.recv().await?;
        Some(raw.and_then(|item| {
            if item.ack {
                let _ = self.cmd_tx.send(ActorCmd::Ack { id: self.id });
            }
            serde_json::from_value(item.value).map_err(ClientError::from)
        }))
    }
}

impl<T> Drop for Subscription<T> {
    fn drop(&mut self) {
        let _ = self.cmd_tx.send(ActorCmd::Interrupt { id: self.id });
    }
}

/// Cloneable async RPC client backed by a supervised WebSocket connection.
#[derive(Clone)]
pub struct RpcClient {
    cmd_tx: mpsc::UnboundedSender<ActorCmd>,
    server: ServerAddress,
    /// The session token the socket signed in with, for the routes that have no RPC.
    bearer: Arc<Mutex<Option<String>>>,
    state_rx: watch::Receiver<ConnectionState>,
    next_id: Arc<AtomicU64>,
    request_timeout: Duration,
}

impl RpcClient {
    /// Spawns the connection supervisor task and returns immediately.
    pub fn connect(config: ClientConfig) -> Self {
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (state_tx, state_rx) = watch::channel(ConnectionState::Connecting);
        let request_timeout = config.request_timeout;
        let server = config.server.clone();
        let bearer = Arc::new(Mutex::new(None));

        tokio::spawn(run_supervisor(config, cmd_rx, state_tx, bearer.clone()));

        Self {
            cmd_tx,
            server,
            bearer,
            state_rx,
            next_id: Arc::new(AtomicU64::new(1)),
            request_timeout,
        }
    }

    /// Where plain HTTP requests go and what they sign in with; nothing over a socket file,
    /// where opening it is the sign-in.
    pub(crate) fn http_session(&self) -> (&ServerAddress, Option<String>, Duration) {
        let bearer = self.bearer.lock().unwrap().clone();
        (
            &self.server,
            bearer.filter(|token| !token.is_empty()),
            self.request_timeout,
        )
    }

    /// Where this client connects to.
    pub fn server_address(&self) -> &ServerAddress {
        &self.server
    }

    pub fn connection_state(&self) -> ConnectionState {
        self.state_rx.borrow().clone()
    }

    pub fn subscribe_connection_state(&self) -> watch::Receiver<ConnectionState> {
        self.state_rx.clone()
    }

    /// Waits until the transport reaches `Connected` or fails permanently (`AuthFailed`). A client
    /// signed out by another desktop app keeps waiting: `reconnect_now` resumes it.
    pub async fn wait_connected(&self, timeout: Duration) -> Result<(), ClientError> {
        let mut rx = self.state_rx.clone();
        let wait = async {
            loop {
                let current = rx.borrow().clone();
                match current {
                    ConnectionState::Connected => return Ok(()),
                    ConnectionState::AuthFailed(msg) => return Err(ClientError::Auth(msg)),
                    _ => {
                        if rx.changed().await.is_err() {
                            return Err(ClientError::Closed);
                        }
                    }
                }
            }
        };
        tokio::time::timeout(timeout, wait)
            .await
            .map_err(|_| ClientError::Timeout)?
    }

    pub async fn reconnect_now(&self) {
        let _ = self.cmd_tx.send(ActorCmd::ReconnectNow);
    }

    pub async fn shutdown(&self) {
        let _ = self.cmd_tx.send(ActorCmd::Shutdown);
    }

    /// Performs a unary RPC call. Never auto-replayed on reconnect.
    pub async fn request<P: Serialize, R: DeserializeOwned>(
        &self,
        tag: &str,
        payload: &P,
    ) -> Result<R, ClientError> {
        self.request_with_timeout(tag, payload, self.request_timeout)
            .await
    }

    pub(crate) async fn request_with_timeout<P: Serialize, R: DeserializeOwned>(
        &self,
        tag: &str,
        payload: &P,
        timeout: Duration,
    ) -> Result<R, ClientError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let value = serde_json::to_value(payload)?;
        let (reply_tx, reply_rx) = oneshot::channel();

        self.cmd_tx
            .send(ActorCmd::Unary {
                id,
                tag: tag.to_owned(),
                payload: value,
                reply: reply_tx,
            })
            .map_err(|_| ClientError::Closed)?;

        let result = tokio::time::timeout(timeout, reply_rx)
            .await
            .map_err(|_| {
                let _ = self.cmd_tx.send(ActorCmd::Interrupt { id });
                ClientError::Timeout
            })?
            .map_err(|_| ClientError::Closed)??;

        Ok(serde_json::from_value(result)?)
    }

    /// Opens a streaming RPC subscription (`stream: true`).
    pub async fn subscribe<P: Serialize, T: DeserializeOwned>(
        &self,
        tag: &str,
        payload: &P,
    ) -> Result<Subscription<T>, ClientError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let value = serde_json::to_value(payload)?;
        let (sink_tx, sink_rx) = mpsc::channel(STREAM_QUEUE_VALUES + 1);

        self.cmd_tx
            .send(ActorCmd::Stream {
                id,
                tag: tag.to_owned(),
                payload: value,
                sink: sink_tx,
            })
            .map_err(|_| ClientError::Closed)?;

        Ok(Subscription {
            id,
            rx: sink_rx,
            cmd_tx: self.cmd_tx.clone(),
            _marker: std::marker::PhantomData,
        })
    }

    pub async fn probe(&self) -> Result<ServerProbeResult, ClientError> {
        self.request(RPC_SERVER_PROBE, &json!({})).await
    }

    pub async fn get_config(&self) -> Result<ServerConfig, ClientError> {
        self.request(RPC_SERVER_GET_CONFIG, &json!({})).await
    }

    pub async fn subscribe_shell(
        &self,
        input: SubscribeShellInput,
    ) -> Result<Subscription<ShellStreamItem>, ClientError> {
        self.subscribe(RPC_ORCHESTRATION_SUBSCRIBE_SHELL, &input)
            .await
    }

    pub async fn subscribe_thread(
        &self,
        input: SubscribeThreadInput,
    ) -> Result<Subscription<ThreadStreamItem>, ClientError> {
        self.subscribe(RPC_ORCHESTRATION_SUBSCRIBE_THREAD, &input)
            .await
    }

    pub async fn dispatch_command(
        &self,
        command: &OrchestrationCommand,
    ) -> Result<DispatchCommandResult, ClientError> {
        self.request(RPC_ORCHESTRATION_DISPATCH_COMMAND, command)
            .await
    }

    pub async fn launch_thread(
        &self,
        input: &LaunchThreadInput,
    ) -> Result<LaunchThreadResult, ClientError> {
        self.request(RPC_ORCHESTRATION_LAUNCH_THREAD, input).await
    }

    pub async fn force_stop_thread(&self, thread_id: &str) -> Result<Value, ClientError> {
        self.request(
            RPC_ORCHESTRATION_FORCE_STOP_THREAD,
            &json!({ "threadId": thread_id }),
        )
        .await
    }

    pub async fn answer_secret_request(
        &self,
        input: &SecretRequestAnswerInput,
    ) -> Result<Value, ClientError> {
        self.request(RPC_SECRETS_ANSWER_REQUEST, input).await
    }

    pub async fn get_settings(&self) -> Result<Value, ClientError> {
        self.request(RPC_SERVER_GET_SETTINGS, &json!({})).await
    }

    pub async fn refresh_providers(&self) -> Result<Value, ClientError> {
        self.request(RPC_SERVER_REFRESH_PROVIDERS, &json!({})).await
    }

    pub async fn update_settings(&self, patch: &Value) -> Result<Value, ClientError> {
        self.request(RPC_SERVER_UPDATE_SETTINGS, &json!({ "patch": patch }))
            .await
    }

    pub async fn upsert_keybinding(
        &self,
        input: &ServerUpsertKeybindingInput,
    ) -> Result<ServerKeybindingMutationResult, ClientError> {
        self.request(RPC_SERVER_UPSERT_KEYBINDING, input).await
    }

    pub async fn remove_keybinding(
        &self,
        input: &ServerRemoveKeybindingInput,
    ) -> Result<ServerKeybindingMutationResult, ClientError> {
        self.request(RPC_SERVER_REMOVE_KEYBINDING, input).await
    }

    pub async fn get_archived_shell_snapshot(&self) -> Result<ArchivedShellSnapshot, ClientError> {
        self.request(RPC_ORCHESTRATION_GET_ARCHIVED_SHELL_SNAPSHOT, &json!({}))
            .await
    }

    pub async fn list_peer_links(&self) -> Result<PeerLinksListResult, ClientError> {
        self.request(RPC_PEER_LINKS_LIST, &json!({})).await
    }

    /// The linked environments' ids and names; expired links are left out.
    pub async fn peer_link_names(&self) -> Result<PeerLinkNamesResult, ClientError> {
        self.request(RPC_PEER_LINKS_NAMES, &json!({})).await
    }

    /// Links another environment with a pairing code from it; the server tries `url` first.
    pub async fn link_peer(
        &self,
        url: &str,
        pairing_code: &str,
        access: &str,
    ) -> Result<Value, ClientError> {
        self.request(
            RPC_PEER_LINKS_LINK,
            &json!({ "url": url, "pairingCode": pairing_code, "access": access }),
        )
        .await
    }

    pub async fn unlink_peer(
        &self,
        environment_id: &str,
    ) -> Result<PeerLinkRemoveResult, ClientError> {
        self.request(
            RPC_PEER_LINKS_UNLINK,
            &json!({ "environmentId": environment_id }),
        )
        .await
    }

    pub async fn subscribe_plugins(&self) -> Result<Subscription<PluginsSnapshot>, ClientError> {
        self.subscribe(RPC_PLUGINS_SUBSCRIBE, &json!({})).await
    }

    pub async fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginsSnapshot, ClientError> {
        self.request(
            RPC_PLUGINS_SET_ENABLED,
            &json!({ "pluginId": plugin_id, "enabled": enabled }),
        )
        .await
    }

    pub async fn subscribe_storage_cleanup_report(
        &self,
    ) -> Result<Subscription<Option<StorageCleanupReport>>, ClientError> {
        self.subscribe(RPC_SERVER_GET_STORAGE_CLEANUP_REPORT, &json!({}))
            .await
    }

    pub async fn run_storage_cleanup(&self) -> Result<StorageCleanupReport, ClientError> {
        self.request(RPC_SERVER_RUN_STORAGE_CLEANUP, &json!({}))
            .await
    }

    pub async fn subscribe_database_storage(
        &self,
    ) -> Result<Subscription<Option<DatabaseStorageStatus>>, ClientError> {
        self.subscribe(RPC_SERVER_GET_DATABASE_STORAGE, &json!({}))
            .await
    }

    pub async fn reclaim_database_space(&self) -> Result<Value, ClientError> {
        self.request(RPC_SERVER_RECLAIM_DATABASE_SPACE, &json!({}))
            .await
    }

    pub async fn subscribe_scheduled_tasks(
        &self,
    ) -> Result<Subscription<ScheduledTaskListResult>, ClientError> {
        self.subscribe(RPC_SCHEDULED_TASKS_SUBSCRIBE, &json!({}))
            .await
    }

    pub async fn set_scheduled_task_enabled(
        &self,
        id: &str,
        enabled: bool,
    ) -> Result<Value, ClientError> {
        self.request(
            RPC_SCHEDULED_TASKS_SET_ENABLED,
            &json!({ "id": id, "enabled": enabled }),
        )
        .await
    }

    pub async fn run_scheduled_task_now(&self, id: &str) -> Result<Value, ClientError> {
        self.request(RPC_SCHEDULED_TASKS_RUN_NOW, &json!({ "id": id }))
            .await
    }

    pub async fn delete_scheduled_task(&self, id: &str) -> Result<Value, ClientError> {
        self.request(RPC_SCHEDULED_TASKS_DELETE, &json!({ "id": id }))
            .await
    }

    pub async fn get_host_resources(&self) -> Result<HostResourcesSnapshot, ClientError> {
        self.request(RPC_SERVER_GET_HOST_RESOURCES, &json!({}))
            .await
    }

    /// Asks the server to start its resource monitor again. A monitor that was missing when
    /// the server started stays marked unavailable, even once it is built, until this.
    pub async fn retry_resource_telemetry(&self) -> Result<Value, ClientError> {
        self.request(RPC_SERVER_RETRY_RESOURCE_TELEMETRY, &json!({}))
            .await
    }

    pub async fn get_process_diagnostics(
        &self,
    ) -> Result<ServerProcessDiagnosticsResult, ClientError> {
        self.request(RPC_SERVER_GET_PROCESS_DIAGNOSTICS, &json!({}))
            .await
    }

    pub async fn get_trace_diagnostics(&self) -> Result<ServerTraceDiagnosticsResult, ClientError> {
        self.request(RPC_SERVER_GET_TRACE_DIAGNOSTICS, &json!({}))
            .await
    }

    pub async fn deploy_overview(&self) -> Result<DeployOverview, ClientError> {
        self.request(RPC_DEPLOY_OVERVIEW, &json!({})).await
    }

    pub async fn deploy_cli_status(
        &self,
        input: &DeployCliInput,
    ) -> Result<DeployCliStatus, ClientError> {
        self.request(RPC_DEPLOY_CLI_STATUS, input).await
    }

    /// A sign-in attempt that stays open while the person finishes in a browser.
    pub async fn deploy_cli_login(
        &self,
        input: &DeployCliLoginInput,
    ) -> Result<Subscription<DeployCliLoginEvent>, ClientError> {
        self.subscribe(RPC_DEPLOY_CLI_LOGIN, input).await
    }

    pub async fn deploy_link(
        &self,
        input: &DeployLinkInput,
    ) -> Result<DeployLinkRpcResult, ClientError> {
        self.request(RPC_DEPLOY_LINK, input).await
    }

    pub async fn deploy_unlink(&self, input: &DeployAccountInput) -> Result<Value, ClientError> {
        self.request(RPC_DEPLOY_UNLINK, input).await
    }

    pub async fn deploy_update_account(
        &self,
        input: &DeployUpdateAccountInput,
    ) -> Result<Value, ClientError> {
        self.request(RPC_DEPLOY_UPDATE_ACCOUNT, input).await
    }

    pub async fn deploy_list_projects(
        &self,
        input: &DeployAccountInput,
    ) -> Result<Vec<DeployProviderProject>, ClientError> {
        self.request(RPC_DEPLOY_LIST_PROJECTS, input).await
    }

    pub async fn deploy_map_project(
        &self,
        input: &DeployMapProjectInput,
    ) -> Result<Value, ClientError> {
        self.request(RPC_DEPLOY_MAP_PROJECT, input).await
    }

    pub async fn deploy_start(
        &self,
        input: &DeployStartInput,
    ) -> Result<DeployStartResult, ClientError> {
        self.request(RPC_DEPLOY_START, input).await
    }

    pub async fn deploy_decide_approval(
        &self,
        input: &DeployDecideApprovalInput,
    ) -> Result<Option<DeployRecord>, ClientError> {
        self.request(RPC_DEPLOY_DECIDE_APPROVAL, input).await
    }

    pub async fn deploy_status(
        &self,
        input: &DeployDeploymentInput,
    ) -> Result<DeploymentStatus, ClientError> {
        self.request(RPC_DEPLOY_STATUS, input).await
    }

    /// A stream of log text; each item is one line or chunk.
    pub async fn deploy_logs(
        &self,
        input: &DeployLogsInput,
    ) -> Result<Subscription<String>, ClientError> {
        self.subscribe(RPC_DEPLOY_LOGS, input).await
    }

    pub async fn deploy_rollback(
        &self,
        input: &DeployRollbackInput,
    ) -> Result<DeployResult, ClientError> {
        self.request(RPC_DEPLOY_ROLLBACK, input).await
    }

    pub async fn deploy_domains(
        &self,
        input: &DeployProjectInput,
    ) -> Result<Vec<DeployDomain>, ClientError> {
        self.request(RPC_DEPLOY_DOMAINS, input).await
    }

    pub async fn deploy_set_env(&self, input: &DeploySetEnvInput) -> Result<Value, ClientError> {
        self.request(RPC_DEPLOY_SET_ENV, input).await
    }

    pub async fn docker_list(&self) -> Result<DockerAppList, ClientError> {
        self.request(RPC_DOCKER_LIST, &json!({})).await
    }

    pub async fn docker_logs(
        &self,
        input: &DockerLogsInput,
    ) -> Result<DockerLogsResult, ClientError> {
        self.request(RPC_DOCKER_LOGS, input).await
    }

    pub async fn docker_deploy(&self, input: &DockerDeployInput) -> Result<DockerApp, ClientError> {
        self.request_with_timeout(RPC_DOCKER_DEPLOY, input, BUILD_TIMEOUT)
            .await
    }

    pub async fn docker_action(
        &self,
        input: &DockerAppActionInput,
    ) -> Result<Option<DockerApp>, ClientError> {
        self.request(RPC_DOCKER_ACTION, input).await
    }
}

pub fn build_ws_url(http_base_url: &str) -> Result<Url, ClientError> {
    let mut url = Url::parse(http_base_url)
        .map_err(|e| ClientError::Transport(format!("invalid url: {e}")))?;
    match url.scheme() {
        "http" => {
            url.set_scheme("ws").ok();
        }
        "https" => {
            url.set_scheme("wss").ok();
        }
        "ws" | "wss" => {}
        other => {
            return Err(ClientError::Transport(format!(
                "unsupported url scheme: {other}"
            )));
        }
    }
    url.set_path("/ws");
    url.query_pairs_mut()
        .clear()
        .append_pair(
            ORCHESTRATION_PROTOCOL_QUERY_PARAM,
            &ORCHESTRATION_PROTOCOL_VERSION.to_string(),
        )
        .append_pair(SOCKET_FRAME_PARTS_QUERY_PARAM, "1")
        .append_pair("clientSurface", "desktop")
        .append_pair("clientOs", current_client_os());
    Ok(url)
}

/// Opens the socket and serves it until it closes; the instant is when it connected.
async fn connect_and_run(
    req: http::Request<()>,
    config: &ClientConfig,
    commands: &mut Commands,
    state_tx: &watch::Sender<ConnectionState>,
) -> Result<(SessionOutcome, Instant), WsError> {
    #[cfg(unix)]
    if let Some(path) = config.server.socket() {
        let handshake = async {
            let stream = tokio::net::UnixStream::connect(path).await?;
            tokio_tungstenite::client_async(req, stream).await
        };
        return match open_socket(handshake, config, commands).await? {
            Ok(ws_stream) => Ok(serve_connected(ws_stream, config, commands, state_tx).await),
            Err(outcome) => Ok((outcome, Instant::now())),
        };
    }
    match open_socket(tokio_tungstenite::connect_async(req), config, commands).await? {
        Ok(ws_stream) => Ok(serve_connected(ws_stream, config, commands, state_tx).await),
        Err(outcome) => Ok((outcome, Instant::now())),
    }
}

/// The opened socket, or how the user ended the attempt before it opened.
async fn open_socket<S, R>(
    handshake: impl Future<Output = Result<(S, R), WsError>>,
    config: &ClientConfig,
    commands: &mut Commands,
) -> Result<Result<S, SessionOutcome>, WsError> {
    tokio::select! {
        opened = tokio::time::timeout(config.handshake_timeout, handshake) => match opened {
            Ok(opened) => opened.map(|(ws_stream, _)| Ok(ws_stream)),
            Err(_) => Err(WsError::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "the server did not finish the WebSocket handshake",
            ))),
        },
        outcome = commands.interrupted() => Ok(Err(outcome)),
    }
}

async fn serve_connected<S>(
    ws_stream: tokio_tungstenite::WebSocketStream<S>,
    config: &ClientConfig,
    commands: &mut Commands,
    state_tx: &watch::Sender<ConnectionState>,
) -> (SessionOutcome, Instant)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let connected_at = Instant::now();
    info!(server = %config.server, "connected to p0d WebSocket");
    let _ = state_tx.send(ConnectionState::Connected);
    (run_session(ws_stream, config, commands).await, connected_at)
}

async fn run_supervisor(
    config: ClientConfig,
    rx: mpsc::UnboundedReceiver<ActorCmd>,
    state_tx: watch::Sender<ConnectionState>,
    shared_bearer: Arc<Mutex<Option<String>>>,
) {
    let mut commands = Commands {
        rx,
        held: VecDeque::new(),
    };
    let http = config
        .server
        .client_builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_default();

    let ws_url = match build_ws_url(config.server.http_base()) {
        Ok(u) => u,
        Err(err) => {
            let _ = state_tx.send(ConnectionState::AuthFailed(err.to_string()));
            drain_until_shutdown(&mut commands).await;
            return;
        }
    };

    let mut attempt: u32 = 0;
    let mut revocations: u32 = 0;
    // Reused across reconnects: every exchange signs other desktop clients out.
    let mut token: Option<String> = None;

    loop {
        let _ = state_tx.send(if attempt == 0 {
            ConnectionState::Connecting
        } else {
            ConnectionState::Reconnecting {
                attempt,
                next_retry_ms: 0,
                last_error: String::new(),
            }
        });

        if let Some(expected) = &config.expect_environment
            && let Err(err) = verify_environment(&http, config.server.http_base(), expected).await
        {
            if let ClientError::EnvironmentMismatch { message } = err {
                warn!(%message, "the address answers as another environment");
                let _ = state_tx.send(ConnectionState::Mismatch(message));
                match wait_retry_or_shutdown(&mut commands, Duration::MAX).await {
                    Wake::Shutdown => {
                        let _ = state_tx.send(ConnectionState::Disconnected);
                        return;
                    }
                    Wake::UserRequested | Wake::Elapsed => {
                        attempt = 0;
                        continue;
                    }
                }
            }
            attempt = attempt.saturating_add(1);
            let delay = backoff_delay(attempt);
            warn!(error = %err, attempt, delay_ms = delay.as_millis() as u64, "environment unreachable; retrying");
            let _ = state_tx.send(ConnectionState::Reconnecting {
                attempt,
                next_retry_ms: delay.as_millis() as u64,
                last_error: err.to_string(),
            });
            match wait_retry_or_shutdown(&mut commands, delay).await {
                Wake::Shutdown => {
                    let _ = state_tx.send(ConnectionState::Disconnected);
                    return;
                }
                Wake::UserRequested => attempt = 0,
                Wake::Elapsed => {}
            }
            continue;
        }

        let fresh_token = token.is_none();
        let bearer = match &token {
            Some(t) => t.clone(),
            None => {
                match issue_bearer_token(&http, config.server.http_base(), &config.auth).await {
                    Ok(t) => {
                        token = Some(t.clone());
                        t
                    }
                    Err(ClientError::Unimplemented(msg)) => {
                        let _ = state_tx.send(ConnectionState::AuthFailed(msg.to_owned()));
                        drain_until_shutdown(&mut commands).await;
                        return;
                    }
                    Err(err) => {
                        attempt = attempt.saturating_add(1);
                        let delay = match &err {
                            ClientError::RateLimited { retry_after } => *retry_after,
                            _ => backoff_delay(attempt),
                        };
                        warn!(error = %err, attempt, delay_ms = delay.as_millis() as u64, "sign-in failed; retrying");
                        let _ = state_tx.send(ConnectionState::Reconnecting {
                            attempt,
                            next_retry_ms: delay.as_millis() as u64,
                            last_error: err.to_string(),
                        });
                        if wait_retry_or_shutdown(&mut commands, delay).await == Wake::Shutdown {
                            let _ = state_tx.send(ConnectionState::Disconnected);
                            return;
                        }
                        continue;
                    }
                }
            }
        };

        shared_bearer
            .lock()
            .unwrap()
            .clone_from(&Some(bearer.clone()));

        let mut req = match ws_url.as_str().into_client_request() {
            Ok(r) => r,
            Err(err) => {
                let _ = state_tx.send(ConnectionState::AuthFailed(err.to_string()));
                drain_until_shutdown(&mut commands).await;
                return;
            }
        };
        if !bearer.is_empty()
            && let Ok(header) = HeaderValue::from_str(&format!("Bearer {bearer}"))
        {
            req.headers_mut()
                .insert(http::header::AUTHORIZATION, header);
        }

        let reason = match connect_and_run(req, &config, &mut commands, &state_tx).await {
            Ok((outcome, connected_at)) => {
                if connected_at.elapsed() >= HEALTHY_RESET_AFTER {
                    attempt = 0;
                    revocations = 0;
                }
                match outcome {
                    SessionOutcome::Shutdown => {
                        let _ = state_tx.send(ConnectionState::Disconnected);
                        return;
                    }
                    SessionOutcome::ReconnectNow => {
                        attempt = 0;
                        continue;
                    }
                    // Reconnect at once with the same token; a revoked one comes back as 401.
                    SessionOutcome::Disconnected(reason) if attempt == 0 => {
                        warn!(reason = %reason, "WebSocket disconnected; reconnecting");
                        attempt = 1;
                        continue;
                    }
                    SessionOutcome::Disconnected(reason) => reason,
                }
            }
            Err(WsError::Http(resp)) if resp.status() == http::StatusCode::UNAUTHORIZED => {
                token = None;
                if matches!(config.auth, AuthMode::BearerToken(_)) {
                    if config.expect_environment.is_some() {
                        // A paired environment: expired or revoked. It waits for the user, who
                        // pairs again (a new client replaces this one) or retries.
                        let _ = state_tx.send(ConnectionState::AuthFailed(
                            "The environment credential is invalid.".to_owned(),
                        ));
                        match wait_retry_or_shutdown(&mut commands, Duration::MAX).await {
                            Wake::Shutdown => {
                                let _ = state_tx.send(ConnectionState::Disconnected);
                                return;
                            }
                            Wake::UserRequested | Wake::Elapsed => {
                                attempt = 0;
                                continue;
                            }
                        }
                    }
                    let _ = state_tx.send(ConnectionState::AuthFailed(
                        "the server rejected the bearer token".to_owned(),
                    ));
                    drain_until_shutdown(&mut commands).await;
                    return;
                }
                if fresh_token {
                    "the server rejected a token it just issued".to_owned()
                } else {
                    revocations = revocations.saturating_add(1);
                    let delay = (config.revoked_retry_delay)(revocations);
                    warn!(
                        revocations,
                        ?delay,
                        "desktop session revoked by another sign-in"
                    );
                    let _ = state_tx.send(ConnectionState::SignedOutElsewhere {
                        retry_in_ms: delay.map(|d| d.as_millis() as u64),
                    });
                    let wake = match delay {
                        Some(delay) => wait_retry_or_shutdown(&mut commands, delay).await,
                        None => wait_retry_or_shutdown(&mut commands, Duration::MAX).await,
                    };
                    match wake {
                        Wake::Shutdown => {
                            let _ = state_tx.send(ConnectionState::Disconnected);
                            return;
                        }
                        Wake::UserRequested => {
                            revocations = 0;
                            attempt = 0;
                        }
                        Wake::Elapsed => {}
                    }
                    continue;
                }
            }
            Err(err) => format!("connect failed: {err}"),
        };

        attempt = attempt.saturating_add(1);
        let delay = backoff_delay(attempt);
        warn!(reason = %reason, attempt, delay_ms = delay.as_millis() as u64, "WebSocket unavailable");
        let _ = state_tx.send(ConnectionState::Reconnecting {
            attempt,
            next_retry_ms: delay.as_millis() as u64,
            last_error: reason,
        });
        match wait_retry_or_shutdown(&mut commands, delay).await {
            Wake::Shutdown => {
                let _ = state_tx.send(ConnectionState::Disconnected);
                return;
            }
            Wake::UserRequested => attempt = 0,
            Wake::Elapsed => {}
        }
    }
}

enum SessionOutcome {
    Shutdown,
    ReconnectNow,
    Disconnected(String),
}

async fn run_session<S>(
    ws_stream: tokio_tungstenite::WebSocketStream<S>,
    config: &ClientConfig,
    commands: &mut Commands,
) -> SessionOutcome
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut ws_tx, mut ws_rx) = ws_stream.split();
    let mut pending: HashMap<u64, PendingCall> = HashMap::new();
    let mut assembler = FramePartAssembler::new();

    let mut ping_ticker = tokio::time::interval(config.ping_interval);
    ping_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Skip immediate tick at t=0.
    ping_ticker.tick().await;

    let mut liveness_ticker = tokio::time::interval(Duration::from_secs(1));
    liveness_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_rx = Instant::now();

    let outcome = loop {
        tokio::select! {
            _ = ping_ticker.tick() => {
                if let Ok(text) = encode_client_frame(&RpcClientFrame::Ping)
                    && let Err(err) = ws_tx.send(Message::Text(text.into())).await
                {
                    break SessionOutcome::Disconnected(format!("ping send failed: {err}"));
                }
            }
            _ = liveness_ticker.tick() => {
                if last_rx.elapsed() >= config.liveness_timeout {
                    break SessionOutcome::Disconnected(format!(
                        "liveness timeout: no frame received for {}s",
                        config.liveness_timeout.as_secs()
                    ));
                }
            }
            maybe_cmd = commands.next() => {
                let Some(cmd) = maybe_cmd else {
                    break SessionOutcome::Shutdown;
                };
                match cmd {
                    ActorCmd::Shutdown => {
                        let _ = ws_tx.close().await;
                        break SessionOutcome::Shutdown;
                    }
                    ActorCmd::ReconnectNow => {
                        let _ = ws_tx.close().await;
                        break SessionOutcome::ReconnectNow;
                    }
                    ActorCmd::Unary { id, tag, payload, reply } => {
                        // The caller timed out while this waited and was told it failed.
                        if reply.is_closed() {
                            continue;
                        }
                        let frame = RpcClientFrame::Request {
                            id: RequestId::Number(id),
                            tag,
                            payload,
                            headers: Vec::new(),
                            discard: None,
                        };
                        match encode_client_frame(&frame) {
                            Ok(text) => {
                                pending.insert(id, PendingCall::Unary(reply));
                                if let Err(err) = ws_tx.send(Message::Text(text.into())).await {
                                    break SessionOutcome::Disconnected(format!("write failed: {err}"));
                                }
                            }
                            Err(err) => {
                                let _ = reply.send(Err(ClientError::Protocol(err.to_string())));
                            }
                        }
                    }
                    ActorCmd::Stream { id, tag, payload, sink } => {
                        let frame = RpcClientFrame::Request {
                            id: RequestId::Number(id),
                            tag,
                            payload,
                            headers: Vec::new(),
                            discard: None,
                        };
                        match encode_client_frame(&frame) {
                            Ok(text) => {
                                pending.insert(id, PendingCall::Stream(sink));
                                if let Err(err) = ws_tx.send(Message::Text(text.into())).await {
                                    break SessionOutcome::Disconnected(format!("write failed: {err}"));
                                }
                            }
                            Err(err) => {
                                let _ = sink.try_send(Err(ClientError::Protocol(err.to_string())));
                            }
                        }
                    }
                    ActorCmd::Ack { id } => {
                        if matches!(pending.get(&id), Some(PendingCall::Stream(_))) {
                            let ack = RpcClientFrame::Ack { request_id: RequestId::Number(id) };
                            if let Ok(text) = encode_client_frame(&ack)
                                && let Err(err) = ws_tx.send(Message::Text(text.into())).await {
                                break SessionOutcome::Disconnected(format!("ack send failed: {err}"));
                            }
                        }
                    }
                    ActorCmd::Interrupt { id } => {
                        if pending.remove(&id).is_none() {
                            continue;
                        }
                        let frame = RpcClientFrame::Interrupt {
                            request_id: RequestId::Number(id),
                            interruptors: Vec::new(),
                        };
                        if let Ok(text) = encode_client_frame(&frame) {
                            let _ = ws_tx.send(Message::Text(text.into())).await;
                        }
                    }
                }
            }
            maybe_msg = ws_rx.next() => {
                let Some(msg_res) = maybe_msg else {
                    break SessionOutcome::Disconnected("server closed WebSocket".to_owned());
                };
                match msg_res {
                    Ok(Message::Text(text)) => {
                        // Every received frame (including partial U+001E parts) resets liveness.
                        last_rx = Instant::now();
                        let Some(complete) = assembler.push(text.as_str()) else {
                            continue;
                        };
                        let frame = match decode_server_frame(&complete) {
                            Ok(f) => f,
                            Err(err) => {
                                warn!(error = %err, "failed to decode server RPC frame");
                                continue;
                            }
                        };
                        match frame {
                            RpcServerFrame::Pong | RpcServerFrame::Unknown => {}
                            RpcServerFrame::Defect { defect } | RpcServerFrame::ClientProtocolError { defect } => {
                                break SessionOutcome::Disconnected(format!("socket defect: {defect}"));
                            }
                            RpcServerFrame::Chunk { request_id, values } => {
                                if let RequestId::Number(id) = request_id {
                                    let mut closed = false;
                                    if let Some(PendingCall::Stream(sink)) = pending.get(&id) {
                                        // Keep one slot for the terminal error, even if the UI never reads.
                                        if values.len() >= sink.capacity() {
                                            let _ = sink.try_send(Err(ClientError::Protocol("stream queue overflow; resubscribe from the last consumed cursor".to_owned())));
                                            closed = true;
                                        } else if values.is_empty() {
                                            let ack = RpcClientFrame::Ack { request_id: RequestId::Number(id) };
                                            if let Ok(text) = encode_client_frame(&ack) {
                                                let _ = ws_tx.send(Message::Text(text.into())).await;
                                            }
                                        } else {
                                            let last = values.len() - 1;
                                            for (index, value) in values.into_iter().enumerate() {
                                                if sink.try_send(Ok(StreamValue { value, ack: index == last })).is_err() {
                                                    closed = true;
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                    if closed {
                                        pending.remove(&id);
                                        let intr = RpcClientFrame::Interrupt {
                                            request_id: RequestId::Number(id),
                                            interruptors: Vec::new(),
                                        };
                                        if let Ok(t) = encode_client_frame(&intr) {
                                            let _ = ws_tx.send(Message::Text(t.into())).await;
                                        }
                                    }
                                }
                            }
                            RpcServerFrame::Exit { request_id, exit } => {
                                if let RequestId::Number(id) = request_id
                                    && let Some(call) = pending.remove(&id)
                                {
                                    match (call, exit) {
                                        (PendingCall::Unary(reply), RpcExit::Success { value }) => {
                                            let _ = reply.send(Ok(value));
                                        }
                                        (PendingCall::Unary(reply), other) => {
                                            let msg = other
                                                .failure_message()
                                                .unwrap_or_else(|| "RPC failed".to_owned());
                                            let error = other.failure_error().cloned();
                                            let _ = reply.send(Err(ClientError::Rpc { message: msg, error }));
                                        }
                                        (PendingCall::Stream(_sink), RpcExit::Success { .. }) => {
                                            // Dropping sink closes the subscription cleanly.
                                        }
                                        (PendingCall::Stream(sink), other) => {
                                            let msg = other
                                                .failure_message()
                                                .unwrap_or_else(|| "Stream failed".to_owned());
                                            let error = other.failure_error().cloned();
                                            let _ = sink.try_send(Err(ClientError::Rpc { message: msg, error }));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        last_rx = Instant::now();
                        let _ = ws_tx.send(Message::Pong(payload)).await;
                    }
                    Ok(Message::Pong(_)) | Ok(Message::Binary(_)) | Ok(Message::Frame(_)) => {
                        last_rx = Instant::now();
                    }
                    Ok(Message::Close(frame)) => {
                        debug!(?frame, "received WebSocket close frame");
                        break SessionOutcome::Disconnected("server sent Close frame".to_owned());
                    }
                    Err(err) => {
                        break SessionOutcome::Disconnected(format!("read error: {err}"));
                    }
                }
            }
        }
    };

    // Fail every in-flight call on disconnect (never auto-replay mutations).
    for (_, call) in pending.drain() {
        match call {
            PendingCall::Unary(reply) => {
                let _ = reply.send(Err(ClientError::Transport(
                    "connection closed while request was in flight".to_owned(),
                )));
            }
            PendingCall::Stream(sink) => {
                let _ = sink.try_send(Err(ClientError::Transport(
                    "connection closed while stream was active".to_owned(),
                )));
            }
        }
    }

    outcome
}

fn backoff_delay(attempt: u32) -> Duration {
    let shift = attempt.saturating_sub(1).min(8);
    let base_ms = RETRY_BASE_DELAY.as_millis() as u64;
    let exp_ms = base_ms.saturating_mul(1u64 << shift);
    let capped_ms = exp_ms.min(RETRY_MAX_DELAY.as_millis() as u64);
    let jitter: u64 = rand::rng().random_range(0..=(capped_ms / 4).max(1));
    Duration::from_millis(capped_ms.saturating_add(jitter))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wake {
    Elapsed,
    UserRequested,
    Shutdown,
}

/// Sleeps for `delay` (`Duration::MAX` parks) while failing requests made in the meantime.
async fn wait_retry_or_shutdown(commands: &mut Commands, delay: Duration) -> Wake {
    let sleep = tokio::time::sleep(delay.min(Duration::from_secs(60 * 60 * 24 * 365)));
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            _ = &mut sleep => return Wake::Elapsed,
            maybe_cmd = commands.next() => {
                match maybe_cmd {
                    None | Some(ActorCmd::Shutdown) => return Wake::Shutdown,
                    Some(ActorCmd::ReconnectNow) => return Wake::UserRequested,
                    Some(ActorCmd::Unary { reply, .. }) => {
                        let _ = reply.send(Err(ClientError::Transport("not connected".to_owned())));
                    }
                    Some(ActorCmd::Stream { sink, .. }) => {
                        let _ = sink.try_send(Err(ClientError::Transport("not connected".to_owned())));
                    }
                    Some(ActorCmd::Interrupt { .. } | ActorCmd::Ack { .. }) => {}
                }
            }
        }
    }
}

async fn drain_until_shutdown(commands: &mut Commands) {
    while let Some(cmd) = commands.next().await {
        match cmd {
            ActorCmd::Shutdown => return,
            ActorCmd::Unary { reply, .. } => {
                let _ = reply.send(Err(ClientError::Auth("authentication failed".to_owned())));
            }
            ActorCmd::Stream { sink, .. } => {
                let _ = sink.try_send(Err(ClientError::Auth("authentication failed".to_owned())));
            }
            ActorCmd::Interrupt { .. } | ActorCmd::Ack { .. } | ActorCmd::ReconnectNow => {}
        }
    }
}
