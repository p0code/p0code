//! Paired remote environments: each one has its own connection, its own stores and its own
//! credential, all held under its [`EnvironmentId`]. The server this app started is not in here;
//! it stays the bridge's own connection ([`EnvKey::Local`]).
//!
//! Nothing here looks a server up by address or by position: a remote is found by the id its
//! server reported, and a request for an id that is gone fails instead of going anywhere else.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use p0_client::{
    AuthMode, ClientConfig, ClientError, ConnectionState, EnvKey, EnvironmentId, EnvironmentStore,
    RpcClient, SavedEnvironment, ServerAddress, ShellState, ShellStore, ThreadStore,
    resolve_pairing_target, run_durable_stream, wait_until_connected,
};
use p0_protocol::{
    RPC_ORCHESTRATION_SUBSCRIBE_SHELL, RPC_SERVER_SUBSCRIBE_CONFIG, ServerConfig,
    ServerConfigEvent, ShellStreamItem, SubscribeShellInput,
};
use serde_json::Value;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tracing::warn;

use super::AppBridge;

/// What one paired environment is doing, as the settings page and the sidebar show it.
#[derive(Debug, Clone, PartialEq)]
pub enum RemoteState {
    /// Switched off: saved, not connected.
    Off,
    /// The token is gone from this device; it has to be paired again.
    NoCredential,
    Connection(ConnectionState),
}

#[derive(Debug, Clone)]
pub struct RemoteView {
    pub id: EnvironmentId,
    pub label: String,
    pub url: String,
    pub enabled: bool,
    pub state: RemoteState,
    pub server_version: Option<String>,
    pub platform: Option<String>,
}

pub(super) struct RemoteEnv {
    pub id: EnvironmentId,
    rt: tokio::runtime::Handle,
    saved: Mutex<SavedEnvironment>,
    client: Mutex<Option<RpcClient>>,
    pub shell: Arc<ShellStore>,
    pub thread: Arc<ThreadStore>,
    config: Arc<Mutex<Option<ServerConfig>>>,
    settings: Arc<Mutex<Option<Value>>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    pub thread_task: Mutex<Option<JoinHandle<()>>>,
}

impl RemoteEnv {
    pub(super) fn client(&self) -> Option<RpcClient> {
        self.client.lock().unwrap().clone()
    }

    fn stop(&self) {
        for task in self.tasks.lock().unwrap().drain(..) {
            task.abort();
        }
        if let Some(task) = self.thread_task.lock().unwrap().take() {
            task.abort();
        }
        self.thread.reset(None);
        if let Some(client) = self.client.lock().unwrap().take() {
            // Called from the window's thread, which is not in the runtime.
            self.rt.spawn(async move { client.shutdown().await });
        }
    }
}

/// The add form's progress, polled by the page like the link form's.
#[derive(Debug, Clone, Default)]
pub struct AddProgress {
    pub busy: bool,
    pub error: Option<String>,
    pub done: bool,
}

pub(super) struct Remotes {
    rt: tokio::runtime::Handle,
    changed: Arc<Notify>,
    notice: Arc<Mutex<Option<String>>>,
    store: EnvironmentStore,
    /// The server this app started, once its config is read: it is already "This machine".
    local_config: Arc<Mutex<Option<ServerConfig>>>,
    envs: Mutex<Vec<Arc<RemoteEnv>>>,
    add: Mutex<AddProgress>,
    /// Bumped when an add starts or the form closes, so a result is not shown to a stale form.
    add_epoch: AtomicU64,
}

impl Remotes {
    pub(super) fn new(
        rt: tokio::runtime::Handle,
        home: &std::path::Path,
        changed: Arc<Notify>,
        notice: Arc<Mutex<Option<String>>>,
        local_config: Arc<Mutex<Option<ServerConfig>>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            rt,
            changed,
            notice,
            store: EnvironmentStore::new(home),
            local_config,
            envs: Mutex::new(Vec::new()),
            add: Mutex::new(AddProgress::default()),
            add_epoch: AtomicU64::new(0),
        })
    }

    /// The connection a call about `key` goes through, when `key` is a paired environment that
    /// is switched on. This machine's own connection is not held here, and an id that is gone
    /// has no connection: nothing falls back to another.
    pub(super) fn client_of(&self, key: &EnvKey) -> Option<RpcClient> {
        self.env(key.remote()?)?.client()
    }

    pub(super) fn env(&self, id: &EnvironmentId) -> Option<Arc<RemoteEnv>> {
        self.envs
            .lock()
            .unwrap()
            .iter()
            .find(|env| &env.id == id)
            .cloned()
    }

    fn touch(&self) {
        self.changed.notify_one();
    }

    fn notice(&self, message: String) {
        *self.notice.lock().unwrap() = Some(message);
        self.touch();
    }

    /// Opens the saved remote environments. Called once, after the local connection is up.
    pub(super) fn start(&self) {
        for saved in self.store.list() {
            self.open(saved);
        }
    }

    fn open(&self, saved: SavedEnvironment) {
        let id = saved.environment_id.clone();
        // A paired id replaces the one it re-pairs.
        if let Some(old) = self.env(&id) {
            old.stop();
            self.envs.lock().unwrap().retain(|env| env.id != id);
        }
        let env = Arc::new(RemoteEnv {
            id: id.clone(),
            rt: self.rt.clone(),
            saved: Mutex::new(saved.clone()),
            client: Mutex::new(None),
            shell: Arc::new(ShellStore::new()),
            thread: Arc::new(ThreadStore::new()),
            config: Arc::new(Mutex::new(None)),
            settings: Arc::new(Mutex::new(None)),
            tasks: Mutex::new(Vec::new()),
            thread_task: Mutex::new(None),
        });
        if saved.enabled
            && let Some(token) = self.store.token(&id)
        {
            let mut config = ClientConfig::new(
                ServerAddress::Url(saved.http_base_url.clone()),
                AuthMode::BearerToken(token.to_string()),
            );
            config.expect_environment = Some(id.clone());
            let client = {
                let _runtime = self.rt.enter();
                RpcClient::connect(config)
            };
            *env.client.lock().unwrap() = Some(client.clone());
            self.spawn_tasks(&env, client);
        }
        self.envs.lock().unwrap().push(env);
        self.touch();
    }

    fn spawn_tasks(&self, env: &Arc<RemoteEnv>, client: RpcClient) {
        let mut tasks = env.tasks.lock().unwrap();

        let mut state_rx = client.subscribe_connection_state();
        let changed = self.changed.clone();
        tasks.push(self.rt.spawn(async move {
            while state_rx.changed().await.is_ok() {
                changed.notify_one();
            }
        }));

        let (apply_store, read_store) = (env.shell.clone(), env.shell.clone());
        let changed = self.changed.clone();
        tasks.push(self.rt.spawn(run_durable_stream(
            client.clone(),
            RPC_ORCHESTRATION_SUBSCRIBE_SHELL,
            move || {
                let state = read_store.snapshot();
                SubscribeShellInput {
                    after_sequence: state.synchronized.then_some(state.last_sequence),
                    ..SubscribeShellInput::default()
                }
            },
            move |item: ShellStreamItem| {
                apply_store.apply(item);
                changed.notify_one();
            },
            |err| warn!(error = %err, "a remote environment's shell stream failed"),
        )));

        // The server's config follows its own stream: provider statuses change after connecting.
        let (config, settings, changed) = (
            env.config.clone(),
            env.settings.clone(),
            self.changed.clone(),
        );
        tasks.push(self.rt.spawn(run_durable_stream(
            client.clone(),
            RPC_SERVER_SUBSCRIBE_CONFIG,
            || serde_json::json!({}),
            move |event: ServerConfigEvent| {
                if !matches!(event, ServerConfigEvent::UsageLimitSourcesUpdated { .. }) {
                    event.apply(&mut config.lock().unwrap(), &mut settings.lock().unwrap());
                }
                changed.notify_one();
            },
            |err| warn!(error = %err, "a remote environment's config stream failed"),
        )));

        // The server's own name and version and its settings, read on every (re)connect.
        let (config, settings, changed) = (
            env.config.clone(),
            env.settings.clone(),
            self.changed.clone(),
        );
        tasks.push(self.rt.spawn(async move {
            let mut state_rx = client.subscribe_connection_state();
            loop {
                if !wait_until_connected(&client).await {
                    return;
                }
                match client.get_config().await {
                    Ok(value) => *config.lock().unwrap() = Some(value),
                    Err(err) => warn!(error = %err, "server.getConfig failed on a remote"),
                }
                match client.get_settings().await {
                    Ok(value) => *settings.lock().unwrap() = Some(value),
                    Err(err) => warn!(error = %err, "server.getSettings failed on a remote"),
                }
                changed.notify_one();
                loop {
                    if !matches!(*state_rx.borrow_and_update(), ConnectionState::Connected) {
                        break;
                    }
                    if state_rx.changed().await.is_err() {
                        return;
                    }
                }
            }
        }));
    }

    fn views(&self) -> Vec<RemoteView> {
        self.envs
            .lock()
            .unwrap()
            .iter()
            .map(|env| {
                let saved = env.saved.lock().unwrap().clone();
                let config = env.config.lock().unwrap().clone();
                let state = if !saved.enabled {
                    RemoteState::Off
                } else if let Some(client) = env.client() {
                    RemoteState::Connection(client.connection_state())
                } else if self.store.token(&env.id).is_none() {
                    RemoteState::NoCredential
                } else {
                    RemoteState::Connection(ConnectionState::Connecting)
                };
                RemoteView {
                    id: env.id.clone(),
                    // The server's current name wins over the one saved at pairing.
                    label: config
                        .as_ref()
                        .map_or(saved.label.clone(), |c| c.environment.label.clone()),
                    url: saved.http_base_url,
                    enabled: saved.enabled,
                    state,
                    server_version: config
                        .as_ref()
                        .map(|c| c.environment.server_version.clone()),
                    platform: config.as_ref().map(|c| {
                        format!(
                            "{}/{}",
                            c.environment.platform.os, c.environment.platform.arch
                        )
                    }),
                }
            })
            .collect()
    }

    fn add(
        self: &Arc<Self>,
        pairing_url: Option<String>,
        host: Option<String>,
        code: Option<String>,
        expected: Option<EnvironmentId>,
    ) {
        let target = match resolve_pairing_target(
            pairing_url.as_deref(),
            host.as_deref(),
            code.as_deref(),
        ) {
            Ok(target) => target,
            Err(err) => {
                *self.add.lock().unwrap() = AddProgress {
                    error: Some(err.to_string()),
                    ..AddProgress::default()
                };
                self.touch();
                return;
            }
        };
        let epoch = self.add_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        *self.add.lock().unwrap() = AddProgress {
            busy: true,
            ..AddProgress::default()
        };
        self.touch();
        let this = self.clone();
        self.rt.spawn(async move {
            let result = p0_client::pair(&target, expected.as_ref(), p0_i18n::APP_NAME).await;
            let local_id = this
                .local_config
                .lock()
                .unwrap()
                .as_ref()
                .map(|config| config.environment.environment_id.clone());
            let outcome = match result {
                // The machine this app runs on is already there as "This machine".
                Ok(paired) if local_id.as_deref() == Some(&paired.descriptor.environment_id) => {
                    Err(ClientError::EnvironmentMismatch {
                        message: "That is this machine, which is already connected.".to_owned(),
                    })
                }
                Ok(paired) => this.store.save(&paired, now_epoch_ms()).map(|()| {
                    (
                        paired.descriptor.environment_id.clone(),
                        paired.http_base_url,
                    )
                }),
                Err(err) => Err(err),
            };
            if let Ok((id, _)) = &outcome {
                // Saved is saved, even when the form was closed meanwhile.
                this.reopen(&EnvironmentId::new(id.clone()));
            }
            if this.add_epoch.load(Ordering::SeqCst) == epoch {
                *this.add.lock().unwrap() = match outcome {
                    Ok(_) => AddProgress {
                        done: true,
                        ..AddProgress::default()
                    },
                    Err(err) => {
                        warn!(error = %err, "pairing failed");
                        AddProgress {
                            error: Some(err.to_string()),
                            ..AddProgress::default()
                        }
                    }
                };
            }
            this.touch();
        });
    }

    fn reopen(&self, id: &EnvironmentId) {
        if let Some(saved) = self
            .store
            .list()
            .into_iter()
            .find(|s| &s.environment_id == id)
        {
            self.open(saved);
        }
    }

    fn set_enabled(&self, id: &EnvironmentId, enabled: bool) {
        if let Err(err) = self.store.set_enabled(id, enabled) {
            self.notice(format!("Could not save the switch: {err}"));
            return;
        }
        // Off keeps the pairing and drops everything live; on opens it afresh.
        self.reopen(id);
    }

    fn forget(&self, id: &EnvironmentId) {
        if let Some(env) = self.env(id) {
            env.stop();
        }
        self.envs.lock().unwrap().retain(|env| &env.id != id);
        if let Err(err) = self.store.remove(id) {
            self.notice(format!("Could not forget the environment: {err}"));
        }
        self.touch();
    }
}

impl AppBridge {
    /// The paired environments in the order they were added.
    pub fn remote_environments(&self) -> Vec<RemoteView> {
        self.remotes.views()
    }

    pub fn add_progress(&self) -> AddProgress {
        self.remotes.add.lock().unwrap().clone()
    }

    /// The form was opened or closed: forget the last result.
    pub fn reset_add_progress(&self) {
        self.remotes.add_epoch.fetch_add(1, Ordering::SeqCst);
        *self.remotes.add.lock().unwrap() = AddProgress::default();
    }

    /// Pairs with a server (a pairing link, or an address and a code) and saves it. A code is
    /// spent only on a server this client can talk to; `expected` names the machine a re-pairing
    /// must reach.
    pub fn add_remote(
        &self,
        pairing_url: Option<String>,
        host: Option<String>,
        code: Option<String>,
        expected: Option<EnvironmentId>,
    ) {
        self.remotes.add(pairing_url, host, code, expected);
    }

    /// Asks a remote to connect again now (after a mismatch, a rejected credential or a wait).
    pub fn reconnect_remote(&self, id: &EnvironmentId) {
        if let Some(client) = self.remotes.env(id).and_then(|env| env.client()) {
            self.rt.spawn(async move { client.reconnect_now().await });
        }
    }

    /// The web's switch.
    pub fn set_remote_enabled(&self, id: &EnvironmentId, enabled: bool) {
        self.remotes.set_enabled(id, enabled);
    }

    /// Forgets the pairing, its credential and everything cached for it on this device.
    pub fn forget_remote(&self, id: &EnvironmentId) {
        self.remotes.forget(id);
    }

    pub(super) fn remote_thread_store(&self, id: &EnvironmentId) -> Option<Arc<ThreadStore>> {
        Some(self.remotes.env(id)?.thread.clone())
    }

    pub(super) fn remote_server(&self, id: &EnvironmentId) -> Option<ServerAddress> {
        let env = self.remotes.env(id)?;
        let url = env.saved.lock().unwrap().http_base_url.clone();
        Some(ServerAddress::Url(url))
    }

    pub(super) fn remote_settings_store(
        &self,
        id: &EnvironmentId,
    ) -> Option<Arc<Mutex<Option<Value>>>> {
        Some(self.remotes.env(id)?.settings.clone())
    }

    pub(super) fn remote_settings(&self, id: &EnvironmentId) -> Option<Value> {
        self.remotes.env(id)?.settings.lock().unwrap().clone()
    }

    pub(super) fn remote_config(&self, id: &EnvironmentId) -> Option<ServerConfig> {
        self.remotes.env(id)?.config.lock().unwrap().clone()
    }

    /// The open thread, if it is in a remote, is let go: the local one is about to be shown.
    pub(super) fn leave_remote_thread(&self) {
        let previous = std::mem::replace(&mut *self.selected_env.lock().unwrap(), EnvKey::Local);
        if let EnvKey::Remote(id) = previous
            && let Some(env) = self.remotes.env(&id)
        {
            env.thread.reset(None);
        }
    }

    /// The shell of every remote that is switched on, with who it belongs to.
    pub fn remote_shells(&self) -> Vec<(EnvironmentId, ShellState)> {
        self.remotes
            .envs
            .lock()
            .unwrap()
            .iter()
            .map(|env| (env.id.clone(), env.shell.snapshot()))
            .collect()
    }

    /// The connection of one remote. `None` when it is gone or switched off: never another one.
    pub(super) fn remote_client(&self, key: &EnvKey) -> Option<RpcClient> {
        self.remotes.client_of(key)
    }
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use p0_client::PairedEnvironment;
    use zeroize::Zeroizing;

    fn paired(id: &str, url: &str, token: &str) -> PairedEnvironment {
        PairedEnvironment {
            descriptor: serde_json::from_value(serde_json::json!({
                "environmentId": id, "label": id,
                "platform": {"os": "linux", "arch": "x64"}, "serverVersion": "1",
                "orchestrationProtocolVersion": 2, "capabilities": {}
            }))
            .unwrap(),
            http_base_url: url.to_owned(),
            access_token: Zeroizing::new(token.to_owned()),
            expires_in_secs: 60,
        }
    }

    fn server_of(remotes: &Remotes, key: &EnvKey) -> Option<String> {
        remotes
            .client_of(key)
            .map(|client| client.server_address().to_string())
    }

    #[test]
    fn a_call_about_one_environment_reaches_only_that_environment() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let home = std::env::temp_dir().join(format!("p0-remotes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let store = EnvironmentStore::new(&home);
        // Nothing listens on these ports: what is asked here is where a call would go.
        store
            .save(&paired("env-a", "http://127.0.0.1:9/", "token-a"), 1)
            .unwrap();
        store
            .save(&paired("env-b", "http://127.0.0.1:19/", "token-b"), 2)
            .unwrap();
        let remotes = Remotes::new(
            rt.handle().clone(),
            &home,
            Arc::new(Notify::new()),
            Arc::default(),
            Arc::default(),
        );
        remotes.start();
        let (a, b) = (
            EnvKey::Remote(EnvironmentId::new("env-a")),
            EnvKey::Remote(EnvironmentId::new("env-b")),
        );
        assert_eq!(
            server_of(&remotes, &a).as_deref(),
            Some("http://127.0.0.1:9/")
        );
        assert_eq!(
            server_of(&remotes, &b).as_deref(),
            Some("http://127.0.0.1:19/")
        );
        // This machine's own connection is never handed out for a remote's key, and the reverse.
        assert!(remotes.client_of(&EnvKey::Local).is_none());
        assert!(
            remotes
                .client_of(&EnvKey::Remote(EnvironmentId::new("env-unknown")))
                .is_none()
        );

        // Switched off: no connection, and the other is untouched.
        remotes.set_enabled(&EnvironmentId::new("env-a"), false);
        assert!(remotes.client_of(&a).is_none());
        assert_eq!(
            server_of(&remotes, &b).as_deref(),
            Some("http://127.0.0.1:19/")
        );
        remotes.set_enabled(&EnvironmentId::new("env-a"), true);
        assert_eq!(
            server_of(&remotes, &a).as_deref(),
            Some("http://127.0.0.1:9/")
        );

        // Forgotten: gone for good, its credential wiped, and the other still itself.
        remotes.forget(&EnvironmentId::new("env-a"));
        assert!(remotes.client_of(&a).is_none());
        assert!(store.token(&EnvironmentId::new("env-a")).is_none());
        assert_eq!(
            store
                .token(&EnvironmentId::new("env-b"))
                .as_deref()
                .map(String::as_str),
            Some("token-b")
        );
        assert_eq!(
            server_of(&remotes, &b).as_deref(),
            Some("http://127.0.0.1:19/")
        );
        drop(remotes);
        let _ = std::fs::remove_dir_all(&home);
    }
}
