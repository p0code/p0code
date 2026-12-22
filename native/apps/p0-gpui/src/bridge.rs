//! Tokio <-> GPUI bridge: owns the `p0d` handle, the RPC client and the stores. Every change
//! wakes the UI through one `Notify`; the UI coalesces wakeups to one repaint per frame, so an
//! idle window does no work at all.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use p0_client::{
    AuthMode, ClientConfig, ClientError, ConnectionState, EnvKey, LinkedStreamState,
    P0dLaunchConfig, P0dProcess, RpcClient, ServerAddress, ShellState, ShellStore, ThreadState,
    ThreadStore, read_desktop_secret_file, run_durable_stream, wait_until_connected,
};
use p0_protocol::{
    ApprovalDecision, ArchivedShellSnapshot, DatabaseStorageStatus, DispatchMode,
    EnsureScratchProjectResult, GitPreparePullRequestThreadInput,
    GitPreparePullRequestThreadResult, GitPullRequestRefInput, GitResolvePullRequestResult,
    HostResourcesSnapshot, LaunchInitialMessage, LaunchThreadInput, ModelSelection,
    OrchestrationCommand, PeerLinkName, PeerLinkSummary, PeerLinkThreadInput, PluginInfo,
    PluginsSnapshot, ProjectMutation, RPC_GIT_PREPARE_PULL_REQUEST_THREAD,
    RPC_GIT_RESOLVE_PULL_REQUEST, RPC_ORCHESTRATION_SUBSCRIBE_SHELL,
    RPC_ORCHESTRATION_SUBSCRIBE_THREAD, RPC_PLUGINS_SUBSCRIBE, RPC_PROJECTS_ENSURE_SCRATCH,
    RPC_PROJECTS_MUTATE, RPC_SCHEDULED_TASKS_SUBSCRIBE, RPC_SERVER_GET_DATABASE_STORAGE,
    RPC_SERVER_GET_STORAGE_CLEANUP_REPORT, RPC_SERVER_SUBSCRIBE_CONFIG, RPC_VCS_CREATE_REF,
    RPC_VCS_LIST_REFS, RPC_VCS_SWITCH_REF, ResolvedPullRequest, RuntimeMode,
    ScheduledTaskListResult, SecretRequestAnswer, SecretRequestAnswerInput, ServerConfig,
    ServerConfigEvent, ServerProcessDiagnosticsResult, ServerRemoveKeybindingInput,
    ServerTraceDiagnosticsResult, ServerUpsertKeybindingInput, ShellStreamItem,
    StorageCleanupReport, SubscribeShellInput, SubscribeThreadInput, ThreadStreamItem,
    UsageLimitSource, VcsCreateRefInput, VcsListRefsInput, VcsListRefsResult, VcsSwitchRefInput,
    WorkspaceStrategy,
};
use serde_json::Value;
use tokio::runtime::Runtime;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tracing::{info, warn};
use uuid::Uuid;

use crate::cli::Cli;
use crate::signals::QuitSignals;
use crate::terminal::{DEFAULT_TERMINAL_ID, SharedTerminal, apply_event};
use p0_terminal::rpc::{
    TERMINAL_ATTACH, TERMINAL_RESIZE, TERMINAL_WRITE, TerminalAttachInput,
    TerminalAttachStreamEvent, TerminalResizeInput, TerminalWriteInput,
};

mod deploy;
mod peers;
mod preview;
mod remote;
mod sharing;
use remote::Remotes;
pub use remote::{RemoteState, RemoteView};
use sharing::Sharing;

/// One environment's server config, replaced whole when it changes.
pub(crate) type SharedConfig = Arc<Mutex<Option<Arc<ServerConfig>>>>;

fn apply_config_event(
    event: ServerConfigEvent,
    config: &SharedConfig,
    settings: &Mutex<Option<Value>>,
) {
    let mut slot = config.lock().unwrap();
    // Copied only if a frame still holds the old one.
    let mut owned = slot.take().map(Arc::unwrap_or_clone);
    event.apply(&mut owned, &mut settings.lock().unwrap());
    *slot = owned.map(Arc::new);
}

/// Where and how a draft's first message starts its thread.
pub struct NewThreadSetup {
    pub project_id: String,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub workspace_strategy: WorkspaceStrategy,
}

#[derive(Default)]
struct LinkNames {
    names: Option<Vec<PeerLinkName>>,
    asked_at: Option<Instant>,
    reading: bool,
}

const LINK_NAMES_FRESH: Duration = Duration::from_secs(10);

pub struct AppBridge {
    rt: Runtime,
    client: RpcClient,
    server: ServerAddress,
    home: PathBuf,
    shell: Arc<ShellStore>,
    thread: Arc<ThreadStore>,
    config: SharedConfig,
    usage_sources: Arc<Mutex<Vec<UsageLimitSource>>>,
    providers_refreshing: Arc<AtomicBool>,
    shutting_down: Arc<AtomicBool>,
    manage_providers: Arc<AtomicBool>,
    settings: Arc<Mutex<Option<Value>>>,
    archived_snapshot: Arc<Mutex<Option<ArchivedShellSnapshot>>>,
    peer_links: Arc<Mutex<Option<Vec<PeerLinkSummary>>>>,
    peer_link_busy: Arc<AtomicBool>,
    peer_link_done: Arc<AtomicBool>,
    plugins: Arc<Mutex<Option<Vec<PluginInfo>>>>,
    device_state: Arc<Mutex<Option<Value>>>,
    storage_cleanup_report: Arc<Mutex<Option<Option<StorageCleanupReport>>>>,
    database_storage: Arc<Mutex<Option<Option<DatabaseStorageStatus>>>>,
    scheduled_tasks: Arc<Mutex<Option<ScheduledTaskListResult>>>,
    host_resources: Arc<Mutex<Option<HostResourcesSnapshot>>>,
    process_diagnostics: Arc<Mutex<Option<ServerProcessDiagnosticsResult>>>,
    trace_diagnostics: Arc<Mutex<Option<ServerTraceDiagnosticsResult>>>,
    notice: Arc<Mutex<Option<String>>>,
    changed: Arc<Notify>,
    thread_task: Mutex<Option<JoinHandle<()>>>,
    /// Which environment the open thread is in.
    selected_env: Mutex<EnvKey>,
    peer_link_names: Arc<Mutex<LinkNames>>,
    /// The thread of a linked environment being read, and how its stream is doing.
    linked: Mutex<Option<PeerLinkThreadInput>>,
    linked_state: Arc<Mutex<LinkedStreamState>>,
    linked_retry: Arc<Notify>,
    terminal_task: Mutex<Option<JoinHandle<()>>>,
    remote_terminal_input: Mutex<Option<tokio::sync::mpsc::Sender<TerminalRequest>>>,
    plugins_task: Mutex<Option<JoinHandle<()>>>,
    device_task: Mutex<Option<JoinHandle<()>>>,
    storage_tasks: Mutex<Option<(JoinHandle<()>, JoinHandle<()>)>>,
    scheduled_tasks_task: Mutex<Option<JoinHandle<()>>>,
    sharing: Sharing,
    remotes: Arc<Remotes>,
    p0d: P0dSlot,
    signals: QuitSignals,
}

enum TerminalRequest {
    Write(TerminalWriteInput),
    Resize(TerminalResizeInput),
}

async fn next_terminal_input(
    input: &mut Option<tokio::sync::mpsc::Receiver<TerminalRequest>>,
) -> Option<TerminalRequest> {
    match input {
        Some(input) => input.recv().await,
        None => std::future::pending().await,
    }
}

/// A stream kept subscribed for as long as this lives.
pub struct StreamTask(JoinHandle<()>);

impl Drop for StreamTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// The `p0d` handle, locked for as long as it takes to stop so a second stopper waits for it.
type P0dSlot = Arc<tokio::sync::Mutex<Option<P0dProcess>>>;

/// How long a signal leaves the window to quit before `p0d` is stopped without it.
const SIGNAL_QUIT_GRACE: Duration = Duration::from_secs(3);

async fn stop_p0d(slot: &P0dSlot) {
    let mut slot = slot.lock().await;
    if let Some(p0d) = slot.as_mut() {
        p0d.shutdown().await;
    }
    *slot = None;
}

/// Errors worth a banner: a dropped socket already shows in the connection chip.
fn is_user_visible(err: &ClientError) -> bool {
    !matches!(err, ClientError::Transport(_) | ClientError::Closed)
}

impl AppBridge {
    pub fn start(cli: &Cli) -> Result<Arc<Self>, ClientError> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?;
        // Registered before p0d starts, so no signal can end this process and leave it behind.
        let signals = {
            let _runtime = rt.enter();
            QuitSignals::listen()?
        };
        let connected = rt.block_on(async {
            tokio::select! {
                connected = resolve_connection(cli) => Ok(connected),
                signal = signals.received() => Err(signal),
            }
        });
        let (server, auth, p0d) = match connected {
            Ok(connected) => connected?,
            // Dropping the abandoned startup stopped the p0d it had spawned.
            Err(signal) => std::process::exit(128 + signal),
        };
        let client =
            rt.block_on(async { RpcClient::connect(ClientConfig::new(server.clone(), auth)) });

        // A p0d that was already serving this home but was started differently is easy to take
        // for a bug of this app, so say so.
        let attach_notice = p0d.as_ref().and_then(|p0d| {
            p0d.mismatch().map(|reason| {
                format!(
                    "Attached to a p0d (pid {}) that was started differently: {reason}. If loading or sign-in fails, quit that p0d and start the app again.",
                    p0d.pid()
                )
            })
        });
        let config = Arc::new(Mutex::new(None));
        let changed = Arc::new(Notify::new());
        let notice = Arc::new(Mutex::new(attach_notice));
        let remotes = Remotes::new(
            rt.handle().clone(),
            &cli.resolved_home(),
            changed.clone(),
            notice.clone(),
            config.clone(),
        );
        let bridge = Arc::new(Self {
            rt,
            client,
            server,
            home: cli.resolved_home(),
            shell: Arc::new(ShellStore::new()),
            thread: Arc::new(ThreadStore::new()),
            config,
            usage_sources: Arc::new(Mutex::new(Vec::new())),
            providers_refreshing: Arc::default(),
            shutting_down: Arc::default(),
            manage_providers: Arc::default(),
            settings: Arc::new(Mutex::new(None)),
            archived_snapshot: Arc::new(Mutex::new(None)),
            peer_links: Arc::new(Mutex::new(None)),
            peer_link_busy: Arc::new(AtomicBool::new(false)),
            peer_link_done: Arc::new(AtomicBool::new(false)),
            plugins: Arc::new(Mutex::new(None)),
            device_state: Arc::new(Mutex::new(None)),
            storage_cleanup_report: Arc::new(Mutex::new(None)),
            database_storage: Arc::new(Mutex::new(None)),
            scheduled_tasks: Arc::new(Mutex::new(None)),
            host_resources: Arc::new(Mutex::new(None)),
            process_diagnostics: Arc::new(Mutex::new(None)),
            trace_diagnostics: Arc::new(Mutex::new(None)),
            notice,
            changed,
            thread_task: Mutex::new(None),
            selected_env: Mutex::new(EnvKey::Local),
            peer_link_names: Arc::default(),
            linked: Mutex::new(None),
            linked_state: Arc::new(Mutex::new(LinkedStreamState::Reading)),
            linked_retry: Arc::new(Notify::new()),
            terminal_task: Mutex::new(None),
            remote_terminal_input: Mutex::new(None),
            plugins_task: Mutex::new(None),
            device_task: Mutex::new(None),
            storage_tasks: Mutex::new(None),
            scheduled_tasks_task: Mutex::new(None),
            sharing: Sharing::default(),
            remotes,
            p0d: Arc::new(tokio::sync::Mutex::new(p0d)),
            signals,
        });
        bridge.spawn_background();
        bridge.remotes.start();
        bridge.spawn_signal_fallback();
        Ok(bridge)
    }

    /// Resolves when a signal asks the app to quit.
    pub async fn quit_signal(&self) {
        self.signals.received().await;
    }

    /// The window quits on a signal. If it cannot (hung, or its display is gone), this still
    /// stops `p0d` and exits.
    fn spawn_signal_fallback(&self) {
        let signals = self.signals.clone();
        let p0d = self.p0d.clone();
        self.rt.spawn(async move {
            let signal = signals.received().await;
            tokio::time::sleep(SIGNAL_QUIT_GRACE).await;
            stop_p0d(&p0d).await;
            std::process::exit(128 + signal);
        });
    }

    fn spawn_background(&self) {
        // Connection state changes repaint the chip.
        let mut state_rx = self.client.subscribe_connection_state();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            while state_rx.changed().await.is_ok() {
                changed.notify_one();
            }
        });

        let shell = self.shell.clone();
        let shell_apply = self.shell.clone();
        let changed = self.changed.clone();
        let notice = self.notice.clone();
        self.rt.spawn(run_durable_stream(
            self.client.clone(),
            RPC_ORCHESTRATION_SUBSCRIBE_SHELL,
            move || {
                let state = shell.snapshot();
                SubscribeShellInput {
                    after_sequence: state.synchronized.then_some(state.last_sequence),
                    ..SubscribeShellInput::default()
                }
            },
            move |item: ShellStreamItem| {
                let snapshot = matches!(item, ShellStreamItem::Snapshot { .. });
                shell_apply.apply(item);
                if snapshot {
                    let state = shell_apply.snapshot();
                    info!(
                        projects = state.projects.len(),
                        threads = state.threads.len(),
                        "shell snapshot"
                    );
                }
                changed.notify_one();
            },
            move |err| {
                if is_user_visible(err) {
                    *notice.lock().unwrap() = Some(err.to_string());
                }
            },
        ));

        let config = self.config.clone();
        let settings = self.settings.clone();
        let usage_sources = self.usage_sources.clone();
        let shutting_down = self.shutting_down.clone();
        let changed = self.changed.clone();
        self.rt.spawn(run_durable_stream(
            self.client.clone(),
            RPC_SERVER_SUBSCRIBE_CONFIG,
            || serde_json::json!({ "usageLimitSources": true }),
            move |event: ServerConfigEvent| {
                match event {
                    ServerConfigEvent::UsageLimitSourcesUpdated { payload } => {
                        *usage_sources.lock().unwrap() = payload.sources;
                    }
                    event => {
                        apply_config_event(event, &config, &settings);
                    }
                }
                changed.notify_one();
            },
            move |err| {
                if !shutting_down.load(Ordering::Acquire) {
                    warn!(error = %err, "the server config stream failed");
                }
            },
        ));

        let client = self.client.clone();
        let manage = self.manage_providers.clone();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            let mut state = client.subscribe_connection_state();
            loop {
                if matches!(*state.borrow_and_update(), ConnectionState::Connected) {
                    tokio::select! {
                        biased;
                        next = state.changed() => {
                            if next.is_err() { return; }
                            continue;
                        },
                        result = client.settings_permissions() => {
                            manage.store(result.is_ok_and(|p| p.manage_providers), Ordering::Release);
                            changed.notify_one();
                        }
                    }
                }
                if state.changed().await.is_err() {
                    return;
                }
                manage.store(false, Ordering::Release);
                changed.notify_one();
            }
        });

        // Config and settings are also fetched on every (re)connect.
        let client = self.client.clone();
        let config = self.config.clone();
        let settings = self.settings.clone();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            let mut state_rx = client.subscribe_connection_state();
            loop {
                if !wait_until_connected(&client).await {
                    return;
                }
                match client.get_config().await {
                    Ok(cfg) => *config.lock().unwrap() = Some(Arc::new(cfg)),
                    Err(err) => warn!(error = %err, "server.getConfig failed"),
                }
                match client.get_settings().await {
                    Ok(value) => *settings.lock().unwrap() = Some(value),
                    Err(err) => warn!(error = %err, "server.getSettings failed"),
                }
                changed.notify_one();
                // Wait for this connection to end before fetching again.
                loop {
                    if !matches!(*state_rx.borrow_and_update(), ConnectionState::Connected) {
                        break;
                    }
                    if state_rx.changed().await.is_err() {
                        return;
                    }
                }
            }
        });
    }

    /// Resolves after the next change; wakeups that happen while nobody waits are kept.
    pub async fn changed(&self) {
        self.changed.notified().await;
    }

    fn touch(&self) {
        self.changed.notify_one();
    }

    /// The data directory this window runs on.
    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn server(&self) -> &ServerAddress {
        &self.server
    }

    pub fn can_manage_providers(&self) -> bool {
        self.manage_providers.load(Ordering::Acquire)
            && matches!(self.connection_state(), ConnectionState::Connected)
    }

    pub fn connection_state(&self) -> ConnectionState {
        self.client.connection_state()
    }

    pub fn shell_state(&self) -> ShellState {
        self.shell.snapshot()
    }

    /// The open thread, from the environment it belongs to.
    pub fn thread_state(&self) -> ThreadState {
        let env = self.selected_env.lock().unwrap().clone();
        self.thread_store(&env)
            .map_or_else(ThreadState::default, |store| store.snapshot())
    }

    /// Shared, because rows ask for it on every frame and it holds every provider's models.
    pub fn server_config(&self) -> Option<Arc<ServerConfig>> {
        self.config.lock().unwrap().clone()
    }

    /// The config of one environment: its providers and models, which are its own.
    pub fn server_config_for(&self, env: &EnvKey) -> Option<Arc<ServerConfig>> {
        match env {
            EnvKey::Local => self.server_config(),
            EnvKey::Remote(id) => self.remote_config(id),
        }
    }

    /// The settings of one environment: its defaults are its own.
    pub fn server_settings_for(&self, env: &EnvKey) -> Option<Value> {
        match env {
            EnvKey::Local => self.server_settings(),
            EnvKey::Remote(id) => self.remote_settings(id),
        }
    }

    pub fn server_settings(&self) -> Option<Value> {
        self.settings.lock().unwrap().clone()
    }

    /// Reads one environment's settings in place, for what rows ask on every frame.
    /// `read` must not call back into the bridge's settings.
    pub fn read_settings<R>(&self, env: &EnvKey, read: impl FnOnce(&Value) -> R) -> Option<R> {
        match env {
            EnvKey::Local => self.settings.lock().unwrap().as_ref().map(read),
            EnvKey::Remote(id) => self.remote_settings(id).as_ref().map(read),
        }
    }

    pub fn archived_snapshot(&self) -> Option<ArchivedShellSnapshot> {
        self.archived_snapshot.lock().unwrap().clone()
    }

    pub fn peer_links(&self) -> Option<Vec<PeerLinkSummary>> {
        self.peer_links.lock().unwrap().clone()
    }

    /// The linked environments by name, once read.
    pub fn peer_link_names(&self) -> Option<Vec<PeerLinkName>> {
        self.peer_link_names.lock().unwrap().names.clone()
    }

    /// Reads the link names, unless a read is under way or one was made in the last
    /// [`LINK_NAMES_FRESH`]. Links made elsewhere are not pushed, so a caller that meets a machine
    /// the names lack asks again.
    pub fn want_peer_link_names(&self) {
        {
            let mut names = self.peer_link_names.lock().unwrap();
            let fresh = names
                .asked_at
                .is_some_and(|at| at.elapsed() < LINK_NAMES_FRESH);
            if names.reading || fresh {
                return;
            }
            names.reading = true;
            names.asked_at = Some(Instant::now());
        }
        let client = self.client.clone();
        let names = self.peer_link_names.clone();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            // A client without the scope to read them sees no linked threads, and no error.
            let result = client.peer_link_names().await;
            let mut names = names.lock().unwrap();
            names.reading = false;
            if let Ok(result) = result {
                names.names = Some(result.links);
            }
            drop(names);
            changed.notify_one();
        });
    }

    pub fn plugins(&self) -> Option<Vec<PluginInfo>> {
        self.plugins.lock().unwrap().clone()
    }

    pub fn storage_cleanup_report(&self) -> Option<Option<StorageCleanupReport>> {
        self.storage_cleanup_report.lock().unwrap().clone()
    }

    pub fn database_storage(&self) -> Option<Option<DatabaseStorageStatus>> {
        self.database_storage.lock().unwrap().clone()
    }

    pub fn ensure_storage_subscribed(&self) {
        let mut slot = self.storage_tasks.lock().unwrap();
        if slot.is_some() {
            return;
        }
        let report_slot = self.storage_cleanup_report.clone();
        let changed_r = self.changed.clone();
        let notice_r = self.notice.clone();
        let report_task = self.rt.spawn(run_durable_stream(
            self.client.clone(),
            RPC_SERVER_GET_STORAGE_CLEANUP_REPORT,
            || serde_json::json!({}),
            move |report: Option<StorageCleanupReport>| {
                *report_slot.lock().unwrap() = Some(report);
                changed_r.notify_one();
            },
            move |err| {
                if is_user_visible(err) {
                    *notice_r.lock().unwrap() = Some(err.to_string());
                }
            },
        ));
        let db_slot = self.database_storage.clone();
        let changed_d = self.changed.clone();
        let notice_d = self.notice.clone();
        let db_task = self.rt.spawn(run_durable_stream(
            self.client.clone(),
            RPC_SERVER_GET_DATABASE_STORAGE,
            || serde_json::json!({}),
            move |status: Option<DatabaseStorageStatus>| {
                *db_slot.lock().unwrap() = Some(status);
                changed_d.notify_one();
            },
            move |err| {
                if is_user_visible(err) {
                    *notice_d.lock().unwrap() = Some(err.to_string());
                }
            },
        ));
        *slot = Some((report_task, db_task));
    }

    pub fn run_storage_cleanup(&self) {
        let client = self.client.clone();
        let report_slot = self.storage_cleanup_report.clone();
        self.run(
            "Storage cleanup",
            async move { client.run_storage_cleanup().await },
            move |report| *report_slot.lock().unwrap() = Some(Some(report)),
        );
    }

    pub fn reclaim_database_space(&self) {
        let client = self.client.clone();
        self.run(
            "Reclaim database space",
            async move { client.reclaim_database_space().await },
            |_| {},
        );
    }

    pub fn scheduled_tasks(&self) -> Option<ScheduledTaskListResult> {
        self.scheduled_tasks.lock().unwrap().clone()
    }

    pub fn ensure_scheduled_tasks_subscribed(&self) {
        let mut slot = self.scheduled_tasks_task.lock().unwrap();
        if slot.is_some() {
            return;
        }
        let tasks = self.scheduled_tasks.clone();
        let changed = self.changed.clone();
        let notice = self.notice.clone();
        *slot = Some(self.rt.spawn(run_durable_stream(
            self.client.clone(),
            RPC_SCHEDULED_TASKS_SUBSCRIBE,
            || serde_json::json!({}),
            move |snap: ScheduledTaskListResult| {
                *tasks.lock().unwrap() = Some(snap);
                changed.notify_one();
            },
            move |err| {
                if is_user_visible(err) {
                    *notice.lock().unwrap() = Some(err.to_string());
                }
            },
        )));
    }

    pub fn set_scheduled_task_enabled(&self, id: String, enabled: bool) {
        let client = self.client.clone();
        self.run(
            "Scheduled task",
            async move { client.set_scheduled_task_enabled(&id, enabled).await },
            |_| {},
        );
    }

    pub fn run_scheduled_task_now(&self, id: String) {
        let client = self.client.clone();
        self.run(
            "Run scheduled task",
            async move { client.run_scheduled_task_now(&id).await },
            |_| {},
        );
    }

    pub fn delete_scheduled_task(&self, id: String) {
        let client = self.client.clone();
        self.run(
            "Delete scheduled task",
            async move { client.delete_scheduled_task(&id).await },
            |_| {},
        );
    }

    pub fn host_resources(&self) -> Option<HostResourcesSnapshot> {
        self.host_resources.lock().unwrap().clone()
    }

    pub fn process_diagnostics(&self) -> Option<ServerProcessDiagnosticsResult> {
        self.process_diagnostics.lock().unwrap().clone()
    }

    pub fn trace_diagnostics(&self) -> Option<ServerTraceDiagnosticsResult> {
        self.trace_diagnostics.lock().unwrap().clone()
    }

    pub fn refresh_diagnostics(&self) {
        let c1 = self.client.clone();
        let hr = self.host_resources.clone();
        self.run(
            "Host resources",
            async move { c1.get_host_resources().await },
            move |snap| *hr.lock().unwrap() = Some(snap),
        );
        let c2 = self.client.clone();
        let pd = self.process_diagnostics.clone();
        self.run(
            "Process diagnostics",
            async move {
                // A resource monitor that was missing stays unavailable on the server until it
                // is asked to try again, so Refresh does. Servers without the method refuse; the
                // diagnostics still load.
                let _ = c2.retry_resource_telemetry().await;
                c2.get_process_diagnostics().await
            },
            move |snap| *pd.lock().unwrap() = Some(snap),
        );
        let c3 = self.client.clone();
        let td = self.trace_diagnostics.clone();
        self.run(
            "Trace diagnostics",
            async move { c3.get_trace_diagnostics().await },
            move |snap| *td.lock().unwrap() = Some(snap),
        );
    }

    /// The device service's state (`DeviceServiceState`, kept as the server sent it).
    pub fn device_state(&self) -> Option<Value> {
        self.device_state.lock().unwrap().clone()
    }

    pub fn set_device_state(&self, state: Value) {
        *self.device_state.lock().unwrap() = Some(state);
        self.touch();
    }

    pub fn ensure_device_state_subscribed(&self) {
        let mut slot = self.device_task.lock().unwrap();
        if slot.is_some() {
            return;
        }
        let state = self.device_state.clone();
        let changed = self.changed.clone();
        let notice = self.notice.clone();
        *slot = Some(self.rt.spawn(run_durable_stream(
            self.client.clone(),
            "subscribeDeviceState",
            || serde_json::json!({}),
            move |snapshot: Value| {
                *state.lock().unwrap() = Some(snapshot);
                changed.notify_one();
            },
            move |err| {
                if is_user_visible(err) {
                    *notice.lock().unwrap() = Some(err.to_string());
                }
            },
        )));
    }

    pub fn ensure_plugins_subscribed(&self) {
        let mut slot = self.plugins_task.lock().unwrap();
        if slot.is_some() {
            return;
        }
        let plugins = self.plugins.clone();
        let changed = self.changed.clone();
        let notice = self.notice.clone();
        *slot = Some(self.rt.spawn(run_durable_stream(
            self.client.clone(),
            RPC_PLUGINS_SUBSCRIBE,
            || serde_json::json!({}),
            move |snap: PluginsSnapshot| {
                *plugins.lock().unwrap() = Some(snap.plugins);
                changed.notify_one();
            },
            move |err| {
                if is_user_visible(err) {
                    *notice.lock().unwrap() = Some(err.to_string());
                }
            },
        )));
    }

    /// Keeps `method` subscribed, again after every drop, handing each item to `on_item` on the
    /// runtime and waking the window. It ends when the returned task is dropped.
    pub fn subscribe_stream<T>(
        &self,
        method: &'static str,
        payload: Value,
        on_item: impl Fn(T) + Send + 'static,
    ) -> StreamTask
    where
        T: serde::de::DeserializeOwned + Send + 'static,
    {
        let changed = self.changed.clone();
        StreamTask(self.rt.spawn(run_durable_stream(
            self.client.clone(),
            method,
            move || payload.clone(),
            move |item: T| {
                on_item(item);
                changed.notify_one();
            },
            |_| {},
        )))
    }

    pub fn set_plugin_enabled(&self, plugin_id: String, enabled: bool) {
        let client = self.client.clone();
        let plugins = self.plugins.clone();
        self.run(
            "Plugins",
            async move { client.set_plugin_enabled(&plugin_id, enabled).await },
            move |snap| *plugins.lock().unwrap() = Some(snap.plugins),
        );
    }

    pub fn refresh_peer_links(&self) {
        let client = self.client.clone();
        let links = self.peer_links.clone();
        self.run(
            "Linked environments",
            async move { client.list_peer_links().await },
            move |res| *links.lock().unwrap() = Some(res.links),
        );
    }

    /// True once, after a link was made, so the form can close.
    pub fn take_peer_link_done(&self) -> bool {
        self.peer_link_done.swap(false, Ordering::Relaxed)
    }

    pub fn peer_link_busy(&self) -> bool {
        self.peer_link_busy.load(Ordering::Relaxed)
    }

    pub fn unlink_peer(&self, environment_id: String) {
        let client = self.client.clone();
        let links = self.peer_links.clone();
        let names = self.peer_link_names.clone();
        self.run(
            "Unlink environment",
            async move {
                client.unlink_peer(&environment_id).await?;
                names.lock().unwrap().asked_at = None;
                client.list_peer_links().await
            },
            move |res| *links.lock().unwrap() = Some(res.links),
        );
    }

    pub fn refresh_archived_threads(&self) {
        let client = self.client.clone();
        let archived = self.archived_snapshot.clone();
        self.run(
            "Archived threads",
            async move { client.get_archived_shell_snapshot().await },
            move |snap| *archived.lock().unwrap() = Some(snap),
        );
    }

    pub fn unarchive_thread(&self, thread_id: String) {
        let client = self.client.clone();
        let archived = self.archived_snapshot.clone();
        let cmd = OrchestrationCommand::ThreadUnarchive {
            command_id: Uuid::new_v4().to_string(),
            thread_id,
        };
        self.run(
            "Unarchive",
            async move {
                client.dispatch_command(&cmd).await?;
                client.get_archived_shell_snapshot().await
            },
            move |snap| *archived.lock().unwrap() = Some(snap),
        );
    }

    pub fn rename_thread(&self, env: &EnvKey, thread_id: String, title: String) {
        self.dispatch(
            "Rename thread",
            env,
            OrchestrationCommand::ThreadMetadataUpdate {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                title,
            },
        );
    }

    pub fn settle_thread(&self, env: &EnvKey, thread_id: String) {
        self.dispatch(
            "Settle",
            env,
            OrchestrationCommand::ThreadSettle {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
            },
        );
    }

    pub fn unsettle_thread(&self, env: &EnvKey, thread_id: String) {
        self.dispatch(
            "Un-settle",
            env,
            OrchestrationCommand::ThreadUnsettle {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                reason: "user".to_owned(),
            },
        );
    }

    pub fn pin_thread(&self, env: &EnvKey, thread_id: String) {
        self.dispatch(
            "Pin thread",
            env,
            OrchestrationCommand::ThreadPin {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                order_key: None,
            },
        );
    }

    /// Runs a drop's commands one after another and stops at the first that fails, as the web
    /// does: a key write only makes sense once the pin or unpin before it went through.
    pub fn run_commands(
        &self,
        label: &'static str,
        env: &EnvKey,
        commands: Vec<OrchestrationCommand>,
    ) {
        let Some(client) = self.client_for(label, env) else {
            return;
        };
        self.run(
            label,
            async move {
                for command in &commands {
                    client.dispatch_command(command).await?;
                }
                Ok(())
            },
            |_| {},
        );
    }

    pub fn unpin_thread(&self, env: &EnvKey, thread_id: String) {
        self.dispatch(
            "Unpin thread",
            env,
            OrchestrationCommand::ThreadUnpin {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
            },
        );
    }

    /// Snoozes until `snoozed_until`, or with `None` until the user brings the thread back.
    pub fn snooze_thread(&self, env: &EnvKey, thread_id: String, snoozed_until: Option<String>) {
        self.dispatch(
            "Snooze thread",
            env,
            OrchestrationCommand::ThreadSnooze {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                snoozed_until,
            },
        );
    }

    pub fn unsnooze_thread(&self, env: &EnvKey, thread_id: String) {
        self.dispatch(
            "Wake thread",
            env,
            OrchestrationCommand::ThreadUnsnooze {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                reason: "user".to_owned(),
            },
        );
    }

    /// Tells the server the thread was seen up to `visited_at`. Failing to is not worth a banner.
    pub fn visit_thread(&self, env: &EnvKey, thread_id: String, visited_at: String, opened: bool) {
        let Some(client) = self.client_for("Visit", env) else {
            return;
        };
        let command = OrchestrationCommand::ThreadVisit {
            command_id: Uuid::new_v4().to_string(),
            thread_id,
            visited_at,
            opened: opened.then_some(true),
        };
        self.report(
            async move { client.dispatch_command(&command).await },
            |_| {},
        );
    }

    pub fn archive_thread(&self, env: &EnvKey, thread_id: String) {
        self.dispatch(
            "Archive thread",
            env,
            OrchestrationCommand::ThreadArchive {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
            },
        );
    }

    /// The project that holds threads started without one, created on first use.
    pub fn ensure_scratch_project(
        &self,
        on_done: impl FnOnce(Result<String, String>) + Send + 'static,
    ) {
        let client = self.client.clone();
        self.report(
            async move {
                client
                    .request::<_, EnsureScratchProjectResult>(
                        RPC_PROJECTS_ENSURE_SCRATCH,
                        &serde_json::json!({}),
                    )
                    .await
                    .map(|result| result.project_id)
            },
            on_done,
        );
    }

    pub fn create_project(
        &self,
        title: String,
        workspace_root: String,
        on_done: impl FnOnce(Result<String, String>) + Send + 'static,
    ) {
        let client = self.client.clone();
        let project_id = Uuid::new_v4().to_string();
        let mutation = ProjectMutation::Create {
            command_id: Uuid::new_v4().to_string(),
            project_id: project_id.clone(),
            title,
            workspace_root,
        };
        self.report(
            async move {
                client
                    .request::<_, Value>(RPC_PROJECTS_MUTATE, &mutation)
                    .await
                    .map(|_| project_id)
            },
            on_done,
        );
    }

    pub fn mutate_project(
        &self,
        env: &EnvKey,
        project_id: &str,
        operation: &'static str,
        mut payload: serde_json::Map<String, Value>,
    ) {
        let Some(client) = self.client_for("Project settings", env) else {
            return;
        };
        payload.insert("type".into(), operation.into());
        payload.insert("commandId".into(), Uuid::new_v4().to_string().into());
        payload.insert("projectId".into(), project_id.into());
        self.run(
            "Project settings",
            async move {
                client
                    .request::<_, Value>(RPC_PROJECTS_MUTATE, &payload)
                    .await
            },
            |_| {},
        );
    }

    /// Runs a mutation once and hands its result back, for a caller that shows its own errors.
    fn report<T: Send + 'static>(
        &self,
        fut: impl Future<Output = Result<T, ClientError>> + Send + 'static,
        on_done: impl FnOnce(Result<T, String>) + Send + 'static,
    ) {
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            on_done(fut.await.map_err(|err| {
                warn!(error = %err, "request failed");
                err.to_string()
            }));
            changed.notify_one();
        });
    }

    pub fn delete_thread(&self, thread_id: String) {
        let client = self.client.clone();
        let archived = self.archived_snapshot.clone();
        let cmd = OrchestrationCommand::ThreadDelete {
            command_id: Uuid::new_v4().to_string(),
            thread_id,
            only_if_unused: None,
        };
        self.run(
            "Delete thread",
            async move {
                client.dispatch_command(&cmd).await?;
                client.get_archived_shell_snapshot().await
            },
            move |snap| *archived.lock().unwrap() = Some(snap),
        );
    }

    pub fn notice(&self) -> Option<String> {
        self.notice.lock().unwrap().clone()
    }

    /// Shows `message` in the banner over the chat.
    pub fn set_notice(&self, message: String) {
        *self.notice.lock().unwrap() = Some(message);
        self.touch();
    }

    /// Takes the message the app shows as an error toast.
    pub fn take_notice(&self) -> Option<String> {
        self.notice.lock().unwrap().take()
    }

    pub fn clear_notice(&self) {
        *self.notice.lock().unwrap() = None;
        self.touch();
    }

    pub fn reconnect_now(&self) {
        let client = self.client.clone();
        self.rt.spawn(async move { client.reconnect_now().await });
    }

    /// Runs a mutation once; its failure becomes the banner. Mutations are never retried.
    fn run<T: Send + 'static>(
        &self,
        label: &'static str,
        fut: impl Future<Output = Result<T, ClientError>> + Send + 'static,
        on_ok: impl FnOnce(T) + Send + 'static,
    ) {
        let notice = self.notice.clone();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            match fut.await {
                Ok(value) => on_ok(value),
                Err(err) => {
                    warn!(error = %err, "{label} failed");
                    *notice.lock().unwrap() = Some(format!("{label}: {err}"));
                }
            }
            changed.notify_one();
        });
    }

    /// The connection for `env`, or the banner saying why there is none. A thread-scoped call goes
    /// through this and nowhere else, so an id from one environment is never sent to another.
    fn client_for(&self, label: &str, env: &EnvKey) -> Option<RpcClient> {
        let client = match env {
            EnvKey::Local => Some(self.client.clone()),
            EnvKey::Remote(_) => self.remote_client(env),
        };
        if client.is_none() {
            self.set_notice(format!("{label}: that environment is not connected."));
        }
        client
    }

    fn dispatch(&self, label: &'static str, env: &EnvKey, command: OrchestrationCommand) {
        let Some(client) = self.client_for(label, env) else {
            return;
        };
        self.run(
            label,
            async move { client.dispatch_command(&command).await },
            |_| {},
        );
    }

    /// Opens `thread_id` of `env`: its stream feeds that environment's thread store, and the
    /// thread view reads from there until another thread is selected.
    pub fn select_thread(&self, env: &EnvKey, thread_id: String) {
        let Some(client) = self.client_for("Open thread", env) else {
            return;
        };
        let Some(store) = self.thread_store(env) else {
            return;
        };
        let mut slot = self.thread_task.lock().unwrap();
        if let Some(prev) = slot.take() {
            prev.abort();
        }
        // The one thread open anywhere: what was open in another environment is let go.
        let previous = std::mem::replace(&mut *self.selected_env.lock().unwrap(), env.clone());
        if &previous != env
            && let Some(old) = self.thread_store(&previous)
        {
            old.reset(None);
        }
        store.reset(Some(thread_id.clone()));
        *self.linked.lock().unwrap() = None;
        self.touch();

        let apply_store = store.clone();
        let changed = self.changed.clone();
        let notice = self.notice.clone();
        let payload_id = thread_id.clone();
        *slot = Some(self.rt.spawn(run_durable_stream(
            client,
            RPC_ORCHESTRATION_SUBSCRIBE_THREAD,
            move || SubscribeThreadInput {
                thread_id: payload_id.clone(),
                after_sequence: store.snapshot().resume_cursor(),
                request_completion_marker: None,
            },
            move |item: ThreadStreamItem| {
                if apply_store.apply_for(&thread_id, item) {
                    changed.notify_one();
                }
            },
            move |err| {
                if is_user_visible(err) {
                    *notice.lock().unwrap() = Some(err.to_string());
                }
            },
        )));
    }

    /// The thread store of one environment.
    fn thread_store(&self, env: &EnvKey) -> Option<Arc<ThreadStore>> {
        match env {
            EnvKey::Local => Some(self.thread.clone()),
            EnvKey::Remote(id) => self.remote_thread_store(id),
        }
    }

    /// Reads a thread of the linked environment `environment_id` through this one, into the same
    /// thread store an open thread uses: it replaces whatever thread was open.
    pub fn select_linked_thread(&self, environment_id: String, thread_id: String) {
        let mut slot = self.thread_task.lock().unwrap();
        if let Some(prev) = slot.take() {
            prev.abort();
        }
        self.leave_remote_thread();
        self.thread.reset(Some(thread_id.clone()));
        *self.linked_state.lock().unwrap() = LinkedStreamState::Reading;
        let target = PeerLinkThreadInput {
            environment_id,
            thread_id,
        };
        *self.linked.lock().unwrap() = Some(target.clone());
        self.touch();
        let state = self.linked_state.clone();
        let changed = self.changed.clone();
        *slot = Some(self.rt.spawn(p0_client::run_linked_thread(
            self.client.clone(),
            target,
            self.thread.clone(),
            self.linked_retry.clone(),
            move |next| *state.lock().unwrap() = next,
            move || changed.notify_one(),
        )));
    }

    /// How the open linked thread's stream is doing.
    pub fn linked_state(&self) -> LinkedStreamState {
        self.linked_state.lock().unwrap().clone()
    }

    /// Asks for the linked thread again at once, without waiting out the retry delay.
    pub fn retry_linked(&self) {
        self.linked_retry.notify_one();
    }

    /// Loads the turns before the ones the open linked thread shows.
    pub fn load_earlier_linked(&self) {
        let Some(target) = self.linked.lock().unwrap().clone() else {
            return;
        };
        let (client, store, changed) = (
            self.client.clone(),
            self.thread.clone(),
            self.changed.clone(),
        );
        self.rt.spawn(async move {
            let begun = changed.clone();
            p0_client::load_earlier(&client, &store, &target, move || begun.notify_one()).await;
            changed.notify_one();
        });
    }

    /// One read-only request to this machine's server, awaited from the UI; the caller decides
    /// how to show a failure. Anything about a thread or a project that may live in another
    /// environment goes through [`Self::query_in`] instead.
    pub fn query_local<P, R>(
        &self,
        method: &'static str,
        input: P,
    ) -> impl Future<Output = Result<R, String>> + use<P, R>
    where
        P: serde::Serialize + Send + Sync + 'static,
        R: serde::de::DeserializeOwned + Send + 'static,
    {
        self.query_with(Some(self.client.clone()), method, input)
    }

    /// One read-only request to `env`'s server. An environment that is gone answers with an
    /// error, never with another environment's data.
    pub fn query_in<P, R>(
        &self,
        env: &EnvKey,
        method: &'static str,
        input: P,
    ) -> impl Future<Output = Result<R, String>> + use<P, R>
    where
        P: serde::Serialize + Send + Sync + 'static,
        R: serde::de::DeserializeOwned + Send + 'static,
    {
        let client = match env {
            EnvKey::Local => Some(self.client.clone()),
            EnvKey::Remote(_) => self.remote_client(env),
        };
        self.query_with(client, method, input)
    }

    fn query_with<P, R>(
        &self,
        client: Option<RpcClient>,
        method: &'static str,
        input: P,
    ) -> impl Future<Output = Result<R, String>> + use<P, R>
    where
        P: serde::Serialize + Send + Sync + 'static,
        R: serde::de::DeserializeOwned + Send + 'static,
    {
        let task = client.map(|client| {
            self.rt
                .spawn(async move { client.request::<P, R>(method, &input).await })
        });
        async move {
            match task {
                None => Err("that environment is not connected".to_owned()),
                Some(task) => match task.await {
                    Ok(result) => result.map_err(|err| err.to_string()),
                    Err(err) => Err(err.to_string()),
                },
            }
        }
    }

    pub fn upload_attachment(
        &self,
        env: &EnvKey,
        name: String,
        mime_type: String,
        bytes: Vec<u8>,
    ) -> impl Future<Output = Result<p0_protocol::ChatAttachment, String>> + use<> {
        let route = self.http_route(env);
        let task = route.map(|(client, server)| {
            self.rt.spawn(async move {
                p0_client::attachments::upload_attachment(&client, &server, name, mime_type, bytes)
                    .await
            })
        });
        async move {
            match task {
                None => Err("that environment is not connected".to_owned()),
                Some(task) => match task.await {
                    Ok(result) => result.map_err(|err| err.to_string()),
                    Err(err) => Err(err.to_string()),
                },
            }
        }
    }

    pub fn list_refs(
        &self,
        env: &EnvKey,
        cwd: String,
        limit: u32,
    ) -> impl Future<Output = Result<VcsListRefsResult, String>> + use<> {
        self.query_in(env, RPC_VCS_LIST_REFS, VcsListRefsInput { cwd, limit })
    }

    pub fn switch_ref(
        &self,
        env: &EnvKey,
        cwd: String,
        ref_name: String,
    ) -> impl Future<Output = Result<(), String>> + use<> {
        let call =
            self.query_in::<_, Value>(env, RPC_VCS_SWITCH_REF, VcsSwitchRefInput { cwd, ref_name });
        async move { call.await.map(|_| ()) }
    }

    /// Looks up the pull request a reference names (`git.resolvePullRequest`).
    pub fn resolve_pull_request(
        &self,
        cwd: String,
        reference: String,
    ) -> impl Future<Output = Result<ResolvedPullRequest, String>> + use<> {
        let client = self.client.clone();
        let task = self.rt.spawn(async move {
            let input = GitPullRequestRefInput { cwd, reference };
            client
                .request::<_, GitResolvePullRequestResult>(RPC_GIT_RESOLVE_PULL_REQUEST, &input)
                .await
                .map(|result| result.pull_request)
        });
        async move {
            match task.await {
                Ok(result) => result.map_err(|err| err.to_string()),
                Err(err) => Err(err.to_string()),
            }
        }
    }

    /// Checks a pull request out into the project folder or a worktree of its own
    /// (`git.preparePullRequestThread`).
    pub fn prepare_pull_request(
        &self,
        cwd: String,
        reference: String,
        mode: &'static str,
    ) -> impl Future<Output = Result<GitPreparePullRequestThreadResult, String>> + use<> {
        let client = self.client.clone();
        let task = self.rt.spawn(async move {
            let input = GitPreparePullRequestThreadInput {
                cwd,
                reference,
                mode: mode.to_owned(),
            };
            client
                .request(RPC_GIT_PREPARE_PULL_REQUEST_THREAD, &input)
                .await
        });
        async move {
            match task.await {
                Ok(result) => result.map_err(|err| err.to_string()),
                Err(err) => Err(err.to_string()),
            }
        }
    }

    /// Creates a branch and checks it out (`vcs.createRef` with `switchRef`).
    pub fn create_ref(
        &self,
        env: &EnvKey,
        cwd: String,
        ref_name: String,
    ) -> impl Future<Output = Result<(), String>> + use<> {
        let call = self.query_in::<_, Value>(
            env,
            RPC_VCS_CREATE_REF,
            VcsCreateRefInput {
                cwd,
                ref_name,
                switch_ref: true,
            },
        );
        async move { call.await.map(|_| ()) }
    }

    pub fn fetch_project_favicon(
        &self,
        env: &EnvKey,
        cwd: String,
        path: Option<String>,
    ) -> impl Future<Output = Result<Option<(String, Vec<u8>)>, String>> + use<> {
        let route = match env {
            EnvKey::Local => Some((self.client.clone(), self.server.clone())),
            EnvKey::Remote(id) => self.remote_client(env).zip(self.remote_server(id)),
        };
        let task = route.map(|(client, server)| {
            self.rt.spawn(async move {
                p0_client::attachments::fetch_project_favicon(&client, &server, cwd, path).await
            })
        });
        async move {
            match task {
                None => Err("that environment is not connected".to_owned()),
                Some(task) => match task.await {
                    Ok(result) => result.map_err(|err| err.to_string()),
                    Err(err) => Err(err.to_string()),
                },
            }
        }
    }

    fn http_route(&self, env: &EnvKey) -> Option<(RpcClient, ServerAddress)> {
        match env {
            EnvKey::Local => Some((self.client.clone(), self.server.clone())),
            EnvKey::Remote(id) => self.remote_client(env).zip(self.remote_server(id)),
        }
    }

    pub fn server_for(&self, env: &EnvKey) -> Option<ServerAddress> {
        match env {
            EnvKey::Local => Some(self.server.clone()),
            EnvKey::Remote(id) => self.remote_server(id),
        }
    }

    /// A file attached to a message, from the environment whose thread holds it.
    pub fn fetch_attachment_bytes(
        &self,
        env: &EnvKey,
        attachment: p0_protocol::ChatAttachment,
    ) -> impl Future<Output = Result<Vec<u8>, String>> + use<> {
        let route = self.http_route(env);
        let task = route.map(|(client, server)| {
            self.rt.spawn(async move {
                p0_client::attachments::fetch_attachment_bytes(&client, &server, &attachment).await
            })
        });
        async move {
            match task {
                None => Err("that environment is not connected".to_owned()),
                Some(task) => match task.await {
                    Ok(result) => result.map_err(|err| err.to_string()),
                    Err(err) => Err(err.to_string()),
                },
            }
        }
    }

    /// A public file the web bundle serves from the server's root.
    pub fn fetch_static_text(
        &self,
        env: &EnvKey,
        path: &'static str,
    ) -> impl Future<Output = Result<String, p0_client::attachments::StaticFetchError>> + use<>
    {
        let task = self.server_for(env).map(|server| {
            self.rt.spawn(
                async move { p0_client::attachments::fetch_static_text(&server, path).await },
            )
        });
        async move {
            let task = task.ok_or_else(|| {
                p0_client::attachments::StaticFetchError::Transport(
                    "that environment is not connected".to_owned(),
                )
            })?;
            match task.await {
                Ok(result) => result,
                Err(err) => Err(p0_client::attachments::StaticFetchError::Transport(
                    err.to_string(),
                )),
            }
        }
    }

    /// Closes the open thread's stream (New thread shows an empty feed).
    pub fn clear_thread(&self) {
        if let Some(prev) = self.thread_task.lock().unwrap().take() {
            prev.abort();
        }
        *self.linked.lock().unwrap() = None;
        self.leave_remote_thread();
        self.thread.reset(None);
        self.touch();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn send_message(
        &self,
        env: &EnvKey,
        thread_id: String,
        text: String,
        attachments: Vec<Value>,
        model_selection: Option<ModelSelection>,
        active_run_id: Option<String>,
        on_done: impl FnOnce(Result<(), String>) + Send + 'static,
    ) {
        let Some(client) = self.client_for("Send", env) else {
            on_done(Err("that environment is not connected".to_owned()));
            self.touch();
            return;
        };
        let command = OrchestrationCommand::MessageDispatch {
            created_by: "user".to_owned(),
            creation_source: "web".to_owned(),
            command_id: Uuid::new_v4().to_string(),
            thread_id,
            message_id: Uuid::new_v4().to_string(),
            text,
            attachments,
            model_selection,
            dispatch_mode: if active_run_id.is_some() {
                DispatchMode::QueueAfterActive
            } else {
                DispatchMode::StartImmediately
            },
            guest_message_id: None,
        };
        self.report(
            async move { client.dispatch_command(&command).await.map(|_| ()) },
            on_done,
        );
    }

    /// Starts a thread in `project_id`'s root checkout; `on_done` gets the new thread id.
    pub fn launch_thread(
        &self,
        env: &EnvKey,
        thread: NewThreadSetup,
        text: Option<String>,
        attachments: Vec<Value>,
        on_done: impl FnOnce(Result<String, String>) + Send + 'static,
    ) {
        let Some(client) = self.client_for("Start thread", env) else {
            on_done(Err("that environment is not connected".to_owned()));
            self.touch();
            return;
        };
        let input = LaunchThreadInput {
            command_id: Uuid::new_v4().to_string(),
            project_id: thread.project_id,
            title: "New thread".to_owned(),
            generate_title: Some(true),
            model_selection: thread.model_selection,
            runtime_mode: thread.runtime_mode,
            interaction_mode: Default::default(),
            workspace_strategy: thread.workspace_strategy,
            initial_message: text.map(|text| LaunchInitialMessage {
                message_id: Some(Uuid::new_v4().to_string()),
                text,
                attachments,
            }),
        };
        self.report(
            async move { client.launch_thread(&input).await.map(|r| r.thread_id) },
            on_done,
        );
    }

    pub fn stop_thread(&self, env: &EnvKey, thread_id: String, active_run_id: Option<String>) {
        let command_id = Uuid::new_v4().to_string();
        let command = match active_run_id {
            Some(run_id) => OrchestrationCommand::RunInterrupt {
                command_id,
                thread_id,
                run_id,
                reason: Some("user_stop".to_owned()),
            },
            None => OrchestrationCommand::ThreadStop {
                command_id,
                thread_id,
                reason: Some("user_stop".to_owned()),
            },
        };
        self.dispatch("Stop", env, command);
    }

    pub fn respond_approval(
        &self,
        env: &EnvKey,
        thread_id: String,
        request_id: String,
        decision: ApprovalDecision,
    ) {
        self.dispatch(
            "Approval",
            env,
            OrchestrationCommand::RuntimeRequestRespond {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                request_id,
                decision: Some(decision),
                feedback: None,
                answers: None,
            },
        );
    }

    pub fn answer_user_input(
        &self,
        env: &EnvKey,
        thread_id: String,
        request_id: String,
        answers: serde_json::Map<String, Value>,
    ) {
        self.dispatch(
            "Answer",
            env,
            OrchestrationCommand::RuntimeRequestRespond {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                request_id,
                decision: None,
                feedback: None,
                answers: Some(Value::Object(answers)),
            },
        );
    }

    /// The answer's plaintext lives only until the request is written to the socket.
    pub fn answer_secret_request(
        &self,
        env: &EnvKey,
        thread_id: String,
        turn_item_id: String,
        answer: SecretRequestAnswer,
    ) {
        let Some(client) = self.client_for("Secret", env) else {
            zeroize_answer(answer);
            return;
        };
        let input = SecretRequestAnswerInput {
            thread_id,
            turn_item_id,
            answer,
        };
        self.run(
            "Secret",
            async move {
                let result = client.answer_secret_request(&input).await;
                zeroize_answer(input.answer);
                result
            },
            |_| {},
        );
    }

    pub fn set_runtime_mode(&self, env: &EnvKey, thread_id: String, runtime_mode: RuntimeMode) {
        self.dispatch(
            "Runtime mode",
            env,
            OrchestrationCommand::ThreadRuntimeModeSet {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                runtime_mode,
            },
        );
    }

    pub fn set_model_selection(
        &self,
        env: &EnvKey,
        thread_id: String,
        model_selection: ModelSelection,
    ) {
        self.dispatch(
            "Model",
            env,
            OrchestrationCommand::ThreadModelSelectionSet {
                command_id: Uuid::new_v4().to_string(),
                thread_id,
                model_selection,
            },
        );
    }

    /// Patches server settings; the server's answer replaces the local copy.
    pub fn update_settings(&self, patch: Value) {
        self.update_settings_in(&EnvKey::Local, patch);
    }

    pub fn update_settings_in(&self, env: &EnvKey, patch: Value) {
        let Some(client) = self.client_for("Settings", env) else {
            return;
        };
        let settings = match env {
            EnvKey::Local => self.settings.clone(),
            EnvKey::Remote(id) => {
                let Some(settings) = self.remote_settings_store(id) else {
                    return;
                };
                settings
            }
        };
        self.run(
            "Settings",
            async move { client.update_settings(&patch).await },
            move |value| *settings.lock().unwrap() = Some(value),
        );
    }

    /// Saves a cloud speech provider's API key through the settings patch the server's own
    /// secret storage reads (it keeps the key and sends clients a redacted value). The key is
    /// zeroized once the request has gone; the serialized request body is not.
    pub fn save_speech_key(&self, provider: &'static str, key: zeroize::Zeroizing<String>) {
        let client = self.client.clone();
        let settings = self.settings.clone();
        self.run(
            "Voice",
            async move {
                let mut patch = serde_json::json!({
                    "cloudSpeechCredentials": { provider: key.as_str() },
                });
                let result = client.update_settings(&patch).await;
                if let Some(Value::String(mut sent)) = patch["cloudSpeechCredentials"]
                    .get_mut(provider)
                    .map(Value::take)
                {
                    use zeroize::Zeroize as _;
                    sent.zeroize();
                }
                result
            },
            move |value| *settings.lock().unwrap() = Some(value),
        );
    }

    /// Patches server settings and re-fetches `server.getConfig` (for provider/model changes).
    pub fn update_settings_and_refresh_config(&self, patch: Value) {
        let client = self.client.clone();
        let settings = self.settings.clone();
        let config = self.config.clone();
        self.run(
            "Settings",
            async move {
                let updated = client.update_settings(&patch).await?;
                let cfg = client.get_config().await?;
                Ok((updated, cfg))
            },
            move |(updated, cfg)| {
                *settings.lock().unwrap() = Some(updated);
                *config.lock().unwrap() = Some(Arc::new(cfg));
            },
        );
    }

    /// What configured usage hubs and quota endpoints last reported.
    pub fn usage_sources(&self) -> Vec<UsageLimitSource> {
        self.usage_sources.lock().unwrap().clone()
    }

    pub fn providers_refreshing(&self) -> bool {
        self.providers_refreshing.load(Ordering::Acquire)
    }

    /// Asks the server to probe every provider again, which also reads their limits; hub
    /// readings follow on the config stream. One read at a time; `label` names a failure.
    pub fn refresh_providers(&self, label: &'static str) {
        if self.providers_refreshing.swap(true, Ordering::AcqRel) {
            return;
        }
        let client = self.client.clone();
        let config = self.config.clone();
        let notice = self.notice.clone();
        let changed = self.changed.clone();
        let refreshing = self.providers_refreshing.clone();
        self.rt.spawn(async move {
            let read = async {
                client.refresh_providers().await?;
                client.get_config().await
            };
            match read.await {
                Ok(cfg) => *config.lock().unwrap() = Some(Arc::new(cfg)),
                Err(err) => {
                    warn!(error = %err, "refreshing providers failed");
                    if is_user_visible(&err) {
                        *notice.lock().unwrap() = Some(format!("{label}: {err}"));
                    }
                }
            }
            refreshing.store(false, Ordering::Release);
            changed.notify_one();
        });
    }

    pub fn upsert_keybinding(&self, input: ServerUpsertKeybindingInput) {
        let client = self.client.clone();
        let config = self.config.clone();
        self.run(
            "Keybindings",
            async move { client.upsert_keybinding(&input).await },
            move |res| {
                if let Some(cfg) = config.lock().unwrap().as_mut().map(Arc::make_mut) {
                    cfg.keybindings = res.keybindings;
                    cfg.issues = res.issues;
                }
            },
        );
    }

    pub fn remove_keybinding(&self, input: ServerRemoveKeybindingInput) {
        let client = self.client.clone();
        let config = self.config.clone();
        self.run(
            "Keybindings",
            async move { client.remove_keybinding(&input).await },
            move |res| {
                if let Some(cfg) = config.lock().unwrap().as_mut().map(Arc::make_mut) {
                    cfg.keybindings = res.keybindings;
                    cfg.issues = res.issues;
                }
            },
        );
    }

    /// Attaches the thread's default terminal (opening it in `cwd` when it is not running).
    pub fn attach_terminal(
        &self,
        env: &EnvKey,
        thread_id: String,
        cwd: String,
        cols: u16,
        rows: u16,
    ) -> SharedTerminal {
        self.detach_terminal();
        let shared = crate::terminal::new_shared(cols, rows);
        let Some(client) = self.client_for("Terminal", env) else {
            shared.lock().unwrap().status = Some("that environment is not connected".to_owned());
            return shared;
        };
        let mut remote_input = (!env.is_local()).then(|| {
            let (tx, rx) = tokio::sync::mpsc::channel(512);
            *self.remote_terminal_input.lock().unwrap() = Some(tx);
            rx
        });
        let changed = self.changed.clone();
        let term = shared.clone();
        let input = TerminalAttachInput {
            thread_id: thread_id.clone(),
            terminal_id: DEFAULT_TERMINAL_ID.to_owned(),
            cwd: Some(cwd),
            cols: Some(cols),
            rows: Some(rows),
            ..TerminalAttachInput::default()
        };
        *self.terminal_task.lock().unwrap() = Some(self.rt.spawn(async move {
            let result = async {
                let mut sub = client
                    .subscribe::<_, TerminalAttachStreamEvent>(TERMINAL_ATTACH, &input)
                    .await?;
                let mut next = sub.recv().await;
                while let Some(event) = next {
                    let reply = apply_event(&mut term.lock().unwrap(), event?);
                    changed.notify_one();
                    if !reply.is_empty() {
                        let write = TerminalWriteInput {
                            thread_id: input.thread_id.clone(),
                            terminal_id: input.terminal_id.clone(),
                            data: String::from_utf8_lossy(&reply).into_owned(),
                            reply: Some(true),
                            ..TerminalWriteInput::default()
                        };
                        client.request::<_, Value>(TERMINAL_WRITE, &write).await?;
                    }
                    next = loop {
                        tokio::select! {
                            event = sub.recv() => break event,
                            input = next_terminal_input(&mut remote_input) => match input {
                                Some(TerminalRequest::Write(input)) => {
                                    client.request::<_, Value>(TERMINAL_WRITE, &input).await?;
                                }
                                Some(TerminalRequest::Resize(input)) => {
                                    client.request::<_, Value>(TERMINAL_RESIZE, &input).await?;
                                }
                                None => break None,
                            },
                        }
                    };
                }
                Ok::<_, ClientError>(())
            }
            .await;
            if let Err(err) = result {
                term.lock().unwrap().status = Some(err.to_string());
                changed.notify_one();
            }
        }));
        shared
    }

    /// Hides the terminal; its session keeps running on the server.
    pub fn detach_terminal(&self) {
        self.remote_terminal_input.lock().unwrap().take();
        if let Some(task) = self.terminal_task.lock().unwrap().take() {
            task.abort();
        }
    }

    pub fn terminal_write(&self, env: &EnvKey, thread_id: String, data: String) {
        let input = TerminalWriteInput {
            thread_id,
            terminal_id: DEFAULT_TERMINAL_ID.to_owned(),
            data,
            ..TerminalWriteInput::default()
        };
        if !env.is_local() {
            if let Some(queue) = self.remote_terminal_input.lock().unwrap().as_ref() {
                let _ = queue.try_send(TerminalRequest::Write(input));
            }
            return;
        }
        let client = self.client.clone();
        self.run(
            "Terminal",
            async move { client.request::<_, Value>(TERMINAL_WRITE, &input).await },
            |_| {},
        );
    }

    pub fn terminal_resize(&self, env: &EnvKey, thread_id: String, cols: u16, rows: u16) {
        let input = TerminalResizeInput {
            thread_id,
            terminal_id: DEFAULT_TERMINAL_ID.to_owned(),
            cols,
            rows,
        };
        if !env.is_local() {
            if let Some(queue) = self.remote_terminal_input.lock().unwrap().as_ref() {
                let _ = queue.try_send(TerminalRequest::Resize(input));
            }
            return;
        }
        let client = self.client.clone();
        self.run(
            "Terminal",
            async move { client.request::<_, Value>(TERMINAL_RESIZE, &input).await },
            |_| {},
        );
    }

    /// Stops a `p0d` this app started. An attached one keeps running for its other clients.
    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::Release);
        let client = self.client.clone();
        let p0d = self.p0d.clone();
        self.rt.block_on(async move {
            client.shutdown().await;
            stop_p0d(&p0d).await;
        });
    }

    /// `--smoke`: connect, probe, read config and the shell snapshot, print counts, exit.
    pub fn run_smoke(cli: &Cli) -> Result<(), ClientError> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?;
        rt.block_on(async move {
            let started = std::time::Instant::now();
            let (server, auth, mut p0d) = resolve_connection(cli).await?;
            let spawned = p0d.as_ref().is_some_and(P0dProcess::spawned);
            let client = RpcClient::connect(ClientConfig::new(server.clone(), auth));
            let result = async {
                client.wait_connected(Duration::from_secs(20)).await?;
                let probe = client.probe().await?;
                info!(server_time = ?probe.server_time, "server.probe succeeded");
                let cfg = client.get_config().await?;
                let store = ShellStore::new();
                let mut shell = client
                    .subscribe_shell(SubscribeShellInput::default())
                    .await?;
                while !store.snapshot().synchronized {
                    let item = tokio::time::timeout(Duration::from_secs(60), shell.recv())
                        .await
                        .map_err(|_| ClientError::Timeout)?
                        .ok_or(ClientError::Closed)??;
                    store.apply(item);
                }
                let snap = store.snapshot();
                println!(
                    "p0-gpui smoke ok: server={server} p0d={} providers={} projects={} threads={} archived={} sequence={} elapsed_ms={}",
                    if spawned { "spawned" } else { "attached" },
                    cfg.providers.len(),
                    snap.projects.len(),
                    snap.threads.len(),
                    snap.archived_threads.len(),
                    snap.last_sequence,
                    started.elapsed().as_millis()
                );
                Ok(())
            }
            .await;
            client.shutdown().await;
            if let Some(p0d) = p0d.as_mut() {
                p0d.shutdown().await;
            }
            result
        })
    }
}

fn zeroize_answer(answer: SecretRequestAnswer) {
    use zeroize::Zeroize as _;
    match answer {
        SecretRequestAnswer::Save { mut secret } => secret.zeroize(),
        SecretRequestAnswer::SaveValues { values } => {
            for (_, mut value) in values {
                value.zeroize();
            }
        }
        SecretRequestAnswer::Decline => {}
    }
}

fn is_local_url(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|url| {
        url.host_str().is_some_and(|host| {
            crate::preview::policy::is_loopback_host(host.trim_matches(['[', ']']))
        })
    })
}

async fn resolve_connection(
    cli: &Cli,
) -> Result<(ServerAddress, AuthMode, Option<P0dProcess>), ClientError> {
    let home = cli.resolved_home();
    let local_bootstrap = |secret: String| AuthMode::LocalBootstrap {
        secret,
        client_label: p0_i18n::APP_NAME.to_owned(),
    };
    if let Some(url) = &cli.url {
        let auth = match &cli.token {
            Some(token) => AuthMode::BearerToken(token.clone()),
            // The desktop secret signs in to this machine's p0d, so it never goes to another host.
            None if !is_local_url(url) => {
                return Err(ClientError::Auth(
                    "--url to another machine needs --token".to_owned(),
                ));
            }
            None => {
                read_desktop_secret_file(&home.join("secrets").join("desktop-bootstrap-secret"))
                    .map(local_bootstrap)
                    .ok_or_else(|| {
                        ClientError::Auth(
                            "--url needs --token or the desktop secret of the p0d serving it"
                                .to_owned(),
                        )
                    })?
            }
        };
        return Ok((url.into(), auth, None));
    }

    let mut cfg = P0dLaunchConfig::for_home(&home);
    cfg.configured_binary = cli.p0d_bin.clone();
    cfg.legacy_server_explicit = cli.legacy_server.is_some();
    cfg.legacy_server = cli
        .legacy_server
        .clone()
        .or_else(p0_client::p0d::default_legacy_server_command);
    let p0d = P0dProcess::attach_or_spawn(cfg).await?;
    let server = p0d.address().clone();
    // Opening the socket is the sign-in; only a network port needs the secret.
    if server.socket().is_some() {
        return Ok((server, AuthMode::SocketOwner, Some(p0d)));
    }
    let secret = p0d
        .bootstrap_secret()
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            ClientError::Auth(format!(
                "p0d at {} runs without a readable desktop secret in {}",
                server,
                home.join("secrets").display()
            ))
        })?;
    Ok((server, local_bootstrap(secret), Some(p0d)))
}

#[cfg(test)]
mod local_url_tests {
    use super::is_local_url;

    #[test]
    fn only_this_machine_gets_the_desktop_secret() {
        for url in ["http://127.0.0.1:1", "http://localhost:1", "http://[::1]:1"] {
            assert!(is_local_url(url), "{url}");
        }
        for url in [
            "https://example.com",
            "http://127.0.0.1.example.com",
            "http://127.0.0.1@example.com",
            "not a url",
        ] {
            assert!(!is_local_url(url), "{url}");
        }
    }
}
