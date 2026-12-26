//! Spawning and attaching to the native Go daemon `p0d`, the way the Electron app does
//! (`apps/desktop/src/backend/DesktopBackendService.ts`): the same ready file, secret file, log
//! file and `serve` flags, in whatever home the caller names. `p0-gpui` gives it a home of its own
//! rather than the Electron app's, so the two never share a `p0d` or sign each other out.
//!
//! `p0-gpui` never spawns `apps/server` directly; `p0d` owns the lazy Node sidecar.
//!
//! On Unix, unlike Electron, the `p0d` this module starts opens no network port: it serves a
//! filesystem socket (`--socket`) and the socket's permissions are the sign-in.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use hmac::{Hmac, Mac as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use tokio::process::{Child, Command};
use tracing::{info, warn};

use crate::auth::{ensure_desktop_secret_file, read_desktop_secret_file};
use crate::error::ClientError;
use crate::server::ServerAddress;

const READY_FILE_NAME: &str = "p0d-ready.json";
const LOG_ROTATE_BYTES: u64 = 10 * 1024 * 1024;
/// A socket address holds about 104 bytes (macOS), so a deeper home gets a shorter path.
const MAX_SOCKET_PATH: usize = 100;
/// p0d gives its Node sidecar up to 10 seconds to stop before it exits itself.
const STOP_GRACE: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadyFilePayload {
    pub pid: u32,
    /// `0` and an empty `url` when the server is on a socket.
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socket: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct P0dLaunchConfig {
    /// `--p0d-bin` / `P0D_BIN`; plays the role of Electron's `backendBinaryPath` setting.
    pub configured_binary: Option<PathBuf>,
    /// `p0d serve --home`; the Node sidecar keeps its data in the same folder.
    pub home_dir: PathBuf,
    pub host: String,
    /// `0` picks a free port, as Electron does on loopback.
    pub port: u16,
    pub ready_file: PathBuf,
    /// `--socket`: serve here instead of `host` and `port`, with no desktop secret. The default
    /// on Unix; `None` uses a network port.
    pub socket: Option<PathBuf>,
    pub secret_file: PathBuf,
    pub log_file: PathBuf,
    /// `--legacy-server` command, already quoted for p0d's splitter.
    pub legacy_server: Option<String>,
    /// The legacy server was named by the user or the app bundle rather than guessed from a
    /// checkout, so a running `p0d` started with another one is a mismatch worth reporting.
    pub legacy_server_explicit: bool,
    /// `--exit-with-parent`: a `p0d` this client starts stops when this process dies without
    /// stopping it, instead of staying behind unowned.
    pub exit_with_parent: Option<u32>,
    pub startup_timeout: Duration,
}

impl P0dLaunchConfig {
    pub fn for_home(home_dir: impl Into<PathBuf>) -> Self {
        let home_dir = home_dir.into();
        Self {
            configured_binary: None,
            ready_file: home_dir.join(READY_FILE_NAME),
            socket: cfg!(unix).then(|| socket_path(&home_dir)),
            secret_file: home_dir.join("secrets").join("desktop-bootstrap-secret"),
            log_file: home_dir.join("logs").join("p0d.log"),
            home_dir,
            host: "127.0.0.1".to_owned(),
            port: 0,
            legacy_server: None,
            legacy_server_explicit: false,
            exit_with_parent: cfg!(unix).then(std::process::id),
            startup_timeout: Duration::from_secs(30),
        }
    }

    /// The arguments Electron's `p0dServeArgs` passes.
    pub fn serve_args(&self) -> Vec<std::ffi::OsString> {
        let mut args: Vec<std::ffi::OsString> = vec![
            "serve".into(),
            "--home".into(),
            self.home_dir.clone().into(),
        ];
        if let Some(socket) = &self.socket {
            args.push("--socket".into());
            args.push(socket.into());
        } else {
            args.push("--host".into());
            args.push(self.host.clone().into());
            args.push("--port".into());
            args.push(self.port.to_string().into());
        }
        args.push("--ready-file".into());
        args.push(self.ready_file.clone().into());
        if self.socket.is_none() {
            args.push("--desktop-bootstrap-secret-file".into());
            args.push(self.secret_file.clone().into());
        }
        if let Some(legacy) = &self.legacy_server {
            args.push("--legacy-server".into());
            args.push(legacy.into());
        }
        if let Some(parent) = self.exit_with_parent {
            args.push("--exit-with-parent".into());
            args.push(parent.to_string().into());
        }
        args
    }
}

/// Handle to either an attached or child-spawned `p0d` daemon.
pub struct P0dProcess {
    address: ServerAddress,
    pid: u32,
    bootstrap_secret: Option<String>,
    child: Option<Child>,
    ready_file: Option<PathBuf>,
    mismatch: Option<String>,
}

impl P0dProcess {
    /// Attaches to a healthy `p0d` already serving this home (one Electron or an earlier launch
    /// started), otherwise starts one as a child that stops when this handle shuts down.
    pub async fn attach_or_spawn(cfg: P0dLaunchConfig) -> Result<Self, ClientError> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()?;

        let secret = read_desktop_secret_file(&cfg.secret_file);
        if let Some((existing, address)) = read_healthy(&cfg, &http, secret.as_deref()).await {
            info!(server = %address, pid = existing.pid, "attached to existing p0d");
            let mut mismatch = attach_mismatch(&cfg, existing.pid);
            if cfg.socket.is_some() && address.socket().is_none() {
                let reason = "it listens on a network port instead of this app's socket";
                mismatch = Some(match mismatch {
                    Some(other) => format!("{reason}; {other}"),
                    None => reason.to_owned(),
                });
            }
            if let Some(reason) = &mismatch {
                warn!(pid = existing.pid, %reason, "attached p0d was started differently");
            }
            // The running p0d only knows the secret it read at start; never rotate it here.
            let bootstrap_secret = match address {
                ServerAddress::Url(_) => secret,
                ServerAddress::Socket(_) => None,
            };
            return Ok(Self {
                mismatch,
                address,
                pid: existing.pid,
                bootstrap_secret,
                child: None,
                ready_file: None,
            });
        }

        Self::spawn(cfg, &http).await
    }

    async fn spawn(cfg: P0dLaunchConfig, http: &reqwest::Client) -> Result<Self, ClientError> {
        // The log is shared between runs, so only what this start adds counts.
        let logged = std::fs::metadata(&cfg.log_file).map_or(0, |m| m.len());
        match Self::spawn_once(cfg.clone(), http).await {
            // No falling back to a network port: say what is wrong instead.
            Err(ClientError::Process(_))
                if cfg.socket.is_some()
                    && log_since_mentions(
                        &cfg.log_file,
                        logged,
                        "flag provided but not defined: -socket",
                    ) =>
            {
                Err(ClientError::Process(format!(
                    "the p0d binary is too old for this app: it has no --socket. Rebuild it with `cd apps/p0d && go build`, or pass a newer one with --p0d-bin. See {}",
                    cfg.log_file.display()
                )))
            }
            // A p0d that predates `--exit-with-parent` refuses it and exits; start it without.
            Err(ClientError::Process(_))
                if cfg.exit_with_parent.is_some()
                    && log_since_mentions(
                        &cfg.log_file,
                        logged,
                        "flag provided but not defined: -exit-with-parent",
                    ) =>
            {
                let mut cfg = cfg;
                cfg.exit_with_parent = None;
                Self::spawn_once(cfg, http).await
            }
            other => other,
        }
    }

    async fn spawn_once(cfg: P0dLaunchConfig, http: &reqwest::Client) -> Result<Self, ClientError> {
        if cfg.legacy_server.is_some()
            && cfg.home_dir.file_name().and_then(|n| n.to_str()) != Some("userdata")
        {
            return Err(ClientError::Process(format!(
                "p0d keeps the Node sidecar's data in a folder named \"userdata\", but the home is {}. Pass --home <dir>/userdata.",
                cfg.home_dir.display()
            )));
        }
        let binary = expected_binary(&cfg).ok_or_else(|| {
            ClientError::Process(
                "no p0d binary found; build it with `cd apps/p0d && go build`, put it in the bin folder beside userdata, or pass --p0d-bin".to_owned(),
            )
        })?;

        std::fs::create_dir_all(&cfg.home_dir)?;
        let _ = std::fs::remove_file(&cfg.ready_file);
        let secret = match &cfg.socket {
            Some(_) => None,
            None => Some(ensure_desktop_secret_file(&cfg.secret_file)?),
        };
        let log = open_log(&cfg.log_file)?;

        let mut cmd = Command::new(&binary);
        cmd.args(cfg.serve_args())
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            // Same sidecar environment Electron sets; p0d itself ignores these.
            .env("T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD", "false")
            .env_remove("T3CODE_PORT")
            .env_remove("T3CODE_MODE")
            .env_remove("T3CODE_HOST");
        apply_home_env(&mut cmd, &cfg.home_dir);

        info!(binary = %binary.display(), home = %cfg.home_dir.display(), "spawning p0d");
        let child = cmd.spawn().map_err(|err| {
            ClientError::Process(format!("failed to spawn {}: {err}", binary.display()))
        })?;
        // Owned by a handle from here on, so abandoning this future mid-startup stops p0d too.
        let mut handle = Self {
            address: ServerAddress::Url(String::new()),
            pid: child.id().unwrap_or_default(),
            bootstrap_secret: secret,
            child: Some(child),
            ready_file: None,
            mismatch: None,
        };
        let pid = handle.pid;

        let deadline = Instant::now() + cfg.startup_timeout;
        loop {
            if let Some(status) = handle
                .child
                .as_mut()
                .map(Child::try_wait)
                .transpose()?
                .flatten()
            {
                return Err(ClientError::Process(format!(
                    "p0d exited before becoming ready ({status}); see {}",
                    cfg.log_file.display()
                )));
            }
            // A p0d asked for a socket answers on one.
            if let Some((_, address)) =
                read_healthy(&cfg, http, handle.bootstrap_secret.as_deref()).await
                && address.socket() == cfg.socket.as_deref()
            {
                info!(server = %address, pid, "p0d is ready");
                handle.address = address;
                handle.ready_file = Some(cfg.ready_file);
                return Ok(handle);
            }
            if Instant::now() >= deadline {
                handle.shutdown().await;
                return Err(ClientError::Process(format!(
                    "p0d did not pass the desktop readiness checks within {}s; see {}",
                    cfg.startup_timeout.as_secs(),
                    cfg.log_file.display()
                )));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub fn address(&self) -> &ServerAddress {
        &self.address
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn spawned(&self) -> bool {
        self.child.is_some()
    }

    /// Why an attached `p0d` is not the one this app would have started, if it is not: another
    /// binary, or another sidecar than the one asked for. Never set for one this handle spawned.
    pub fn mismatch(&self) -> Option<&str> {
        self.mismatch.as_deref()
    }

    pub fn bootstrap_secret(&self) -> Option<&str> {
        self.bootstrap_secret.as_deref()
    }

    /// Stops a `p0d` this handle started (SIGTERM, then SIGKILL after the sidecar's grace).
    pub async fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            if let Some(pid) = child.id() {
                terminate(pid);
            }
            if tokio::time::timeout(STOP_GRACE, child.wait())
                .await
                .is_err()
            {
                warn!(pid = self.pid, "p0d ignored SIGTERM; killing it");
                let _ = child.kill().await;
            }
        }
        if let Some(path) = self.ready_file.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl Drop for P0dProcess {
    fn drop(&mut self) {
        // SIGTERM lets p0d stop its sidecar; a p0d that outlives us is reattached next launch.
        if let Some(pid) = self.child.as_ref().and_then(Child::id) {
            terminate(pid);
        }
    }
}

#[cfg(unix)]
fn terminate(pid: u32) {
    if let Ok(pid) = i32::try_from(pid)
        && pid > 0
    {
        // SAFETY: `pid` is a child this process spawned and still owns (not yet reaped).
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
}

#[cfg(not(unix))]
fn terminate(_pid: u32) {}

/// Points everything `p0d` starts (the Node sidecar and the terminals and agents it runs) at this
/// home. The environment this app inherited may belong to the main p0Code app, which sets its own
/// `P0CODE_HOME` in the terminals it spawns; left alone it would send them to that data.
fn apply_home_env(cmd: &mut Command, home_dir: &Path) {
    let base = home_dir.parent().unwrap_or(home_dir);
    for name in ["P0CODE_HOME", "T3CODE_HOME", "P0CODE_GPUI_HOME"] {
        cmd.env(name, base);
    }
    // What the app that started this one had open; none of it is this home's.
    for name in [
        "T3CODE_THREAD_ID",
        "T3CODE_WORKTREE_PATH",
        "T3CODE_DEV_AUTH_TOKEN",
        "P0CODE_BEARER_TOKEN",
        "T3CODE_BOOTSTRAP_FD",
    ] {
        cmd.env_remove(name);
    }
}

/// The `p0d` this app would start for `cfg`, if any is installed.
fn expected_binary(cfg: &P0dLaunchConfig) -> Option<PathBuf> {
    find_p0d_binary(&p0d_binary_candidates(
        cfg.configured_binary.as_deref(),
        std::env::current_exe().ok().as_deref(),
        &repo_roots(),
        cfg.home_dir.parent(),
        std::env::var_os("PATH").as_deref(),
        dirs_home().as_deref(),
    ))
}

fn open_log(path: &Path) -> Result<std::fs::File, ClientError> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    if std::fs::metadata(path).is_ok_and(|m| m.len() > LOG_ROTATE_BYTES) {
        let mut rotated = path.as_os_str().to_owned();
        rotated.push(".1");
        let _ = std::fs::rename(path, rotated);
    }
    Ok(std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?)
}

/// The server the ready file names, if it answers. A socket is only used when it is the one
/// `cfg` would ask for and sits in a folder no one else can open.
async fn read_healthy(
    cfg: &P0dLaunchConfig,
    http: &reqwest::Client,
    secret: Option<&str>,
) -> Option<(ReadyFilePayload, ServerAddress)> {
    let payload = read_ready_file(&cfg.ready_file)?;
    let address = match &payload.socket {
        Some(socket) if cfg.socket.as_ref() == Some(socket) && is_private_socket(socket) => {
            ServerAddress::Socket(socket.clone())
        }
        None if !payload.url.is_empty() => ServerAddress::Url(payload.url.clone()),
        _ => return None,
    };
    let healthy = match address.socket() {
        None => {
            probe_healthz(http, address.http_base()).await
                && prove_desktop_identity(http, address.http_base(), secret?)
                    .await
                    .is_some()
        }
        Some(_) => {
            let client = address
                .client_builder()
                .timeout(Duration::from_secs(2))
                .build()
                .ok()?;
            probe_healthz(&client, address.http_base()).await
        }
    };
    healthy.then_some((payload, address))
}

// Match desktopReadinessProof.ts before attaching to a TCP listener. A private
// socket instead relies on the directory ownership check above.
async fn prove_desktop_identity(
    http: &reqwest::Client,
    base_url: &str,
    secret: &str,
) -> Option<()> {
    let challenge = hex::encode(rand::random::<[u8; 16]>());
    let url = format!(
        "{}/.well-known/t3/desktop-readiness?challenge={challenge}",
        base_url.trim_end_matches('/')
    );
    let mut response = http.get(url).send().await.ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut proof = Vec::with_capacity(64);
    while let Some(chunk) = response.chunk().await.ok()? {
        if proof.len() + chunk.len() > 64 {
            return None;
        }
        proof.extend_from_slice(&chunk);
    }
    verify_readiness_proof(secret, &challenge, &proof)
}

fn verify_readiness_proof(secret: &str, challenge: &str, proof: &[u8]) -> Option<()> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(format!("t3-desktop-readiness:{challenge}").as_bytes());
    mac.verify_slice(&hex::decode(proof).ok()?).ok()
}

/// Where `p0d` listens for a home: inside it, unless that is too long for a socket address.
pub fn socket_path(home_dir: &Path) -> PathBuf {
    let preferred = home_dir.join("run").join("p0d.sock");
    if preferred.as_os_str().len() <= MAX_SOCKET_PATH {
        return preferred;
    }
    let digest = Sha256::digest(home_dir.as_os_str().as_encoded_bytes());
    let name: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    std::env::temp_dir()
        .join(format!("p0d-{name}"))
        .join("p0d.sock")
}

/// Whether only this user can reach `socket`: the temp-folder path could be squatted.
#[cfg(unix)]
fn is_private_socket(socket: &Path) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    // SAFETY: `getuid` has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    socket
        .parent()
        .and_then(|dir| std::fs::symlink_metadata(dir).ok())
        .is_some_and(|dir| dir.is_dir() && dir.uid() == uid && dir.mode() & 0o077 == 0)
}

#[cfg(not(unix))]
fn is_private_socket(_socket: &Path) -> bool {
    false
}

fn read_ready_file(path: &Path) -> Option<ReadyFilePayload> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(raw.trim()).ok()
}

pub async fn probe_healthz(http: &reqwest::Client, base_url: &str) -> bool {
    let url = format!("{}/healthz", base_url.trim_end_matches('/'));
    match http.get(&url).send().await {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

fn binary_name() -> &'static str {
    if cfg!(windows) { "p0d.exe" } else { "p0d" }
}

/// The `<goos>-<goarch>` folder `apps/p0d/scripts/build.sh` writes for this host.
fn dist_target() -> String {
    go_target(std::env::consts::OS, std::env::consts::ARCH)
}

/// Rust's `macos` is Go's `darwin`; `build.sh` names folders with Go's spelling.
fn go_target(os: &str, arch: &str) -> String {
    let goos = match os {
        "macos" => "darwin",
        other => other,
    };
    let goarch = match arch {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    format!("{goos}-{goarch}")
}

/// Where to look for `p0d`: the bundled binary, the configured path, `<native base>/bin`, a dev
/// checkout's `apps/p0d/dist/<os>-<arch>`, then `PATH`. "Bundled" is `Contents/Resources` in a
/// macOS `.app` (see `native/scripts/bundle-macos.sh`), else next to the executable. Last, only
/// when nothing else exists, comes the main app's `~/.p0code/bin`: a binary is read, never its
/// data, and the process gets this app's home.
pub fn p0d_binary_candidates(
    configured: Option<&Path>,
    current_exe: Option<&Path>,
    repo_roots: &[PathBuf],
    native_base: Option<&Path>,
    path_env: Option<&std::ffi::OsStr>,
    user_home: Option<&Path>,
) -> Vec<PathBuf> {
    let name = binary_name();
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push = |candidate: PathBuf| {
        if !candidate.as_os_str().is_empty() && !out.contains(&candidate) {
            out.push(candidate);
        }
    };
    if let Some(dir) = current_exe.and_then(Path::parent) {
        if dir.ends_with("Contents/MacOS")
            && let Some(contents) = dir.parent()
        {
            push(contents.join("Resources").join("p0d").join(name));
        }
        push(dir.join("resources").join("p0d").join(name));
        push(dir.join(name));
    }
    if let Some(path) = configured {
        push(path.to_path_buf());
    }
    if let Some(base) = native_base {
        push(base.join("bin").join(name));
    }
    for root in repo_roots {
        push(
            root.join("apps")
                .join("p0d")
                .join("dist")
                .join(dist_target())
                .join(name),
        );
    }
    if let Some(path_env) = path_env {
        for dir in std::env::split_paths(path_env) {
            push(dir.join(name));
        }
    }
    if let Some(home) = user_home {
        push(home.join(".p0code").join("bin").join(name));
    }
    out
}

/// The first candidate that is an absolute path to an executable file.
pub fn find_p0d_binary(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .find(|c| c.is_absolute() && is_executable(c))
        .cloned()
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// The checkout this binary was built in. A debug build also takes the one it is run from.
pub fn repo_roots() -> Vec<PathBuf> {
    checkouts(
        std::env::current_dir().ok(),
        std::env::current_exe().ok().as_deref(),
        cfg!(debug_assertions),
    )
}

/// The first ancestor of each place that holds `apps/p0d/go.mod`. What is found there gets run,
/// so a release build ignores the working directory, which can be anyone's repository.
fn checkouts(cwd: Option<PathBuf>, exe: Option<&Path>, debug_build: bool) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let starts = [
        cwd.filter(|_| debug_build),
        exe.and_then(Path::parent).map(Path::to_path_buf),
    ];
    for start in starts.into_iter().flatten() {
        if let Some(root) = start
            .ancestors()
            .find(|dir| dir.join("apps").join("p0d").join("go.mod").is_file())
            && !roots.iter().any(|r| r == root)
        {
            roots.push(root.to_path_buf());
        }
    }
    roots
}

fn log_since_mentions(log: &Path, from: u64, needle: &str) -> bool {
    let Ok(text) = std::fs::read(log) else {
        return false;
    };
    // A log that shrank was rotated, so all of it is new.
    let from = usize::try_from(from)
        .ok()
        .filter(|f| *f <= text.len())
        .unwrap_or(0);
    String::from_utf8_lossy(&text[from..]).contains(needle)
}

/// What `ps` reports of a running process: its executable and its command line.
fn running_command(pid: u32) -> Option<(PathBuf, String)> {
    #[cfg(unix)]
    {
        let ps = |field: &str| {
            let out = std::process::Command::new("ps")
                .args(["-ww", "-o", field, "-p", &pid.to_string()])
                .output()
                .ok()?;
            out.status
                .success()
                .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        };
        let exe = std::fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .or_else(|| ps("comm=").map(PathBuf::from))?;
        Some((exe, ps("args=")?))
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        None
    }
}

/// Whether two files are one build: the same file, or copies with the same bytes.
fn same_build(a: &Path, b: &Path) -> bool {
    use sha2::{Digest as _, Sha256};
    if let (Ok(a), Ok(b)) = (a.canonicalize(), b.canonicalize())
        && a == b
    {
        return true;
    }
    let (Ok(x), Ok(y)) = (std::fs::metadata(a), std::fs::metadata(b)) else {
        return false;
    };
    x.len() == y.len()
        && matches!((std::fs::read(a), std::fs::read(b)),
            (Ok(x), Ok(y)) if Sha256::digest(&x) == Sha256::digest(&y))
}

/// What is different between the `p0d` already serving this home and the one this app would
/// start. `running_exe` and `running_args` are what `ps` says of the daemon.
pub fn describe_mismatch(
    cfg: &P0dLaunchConfig,
    running_exe: &Path,
    running_args: &str,
    expected: Option<&Path>,
) -> Option<String> {
    let mut reasons = Vec::new();
    // Two copies of one build are the same daemon; sharing a home across apps is supported.
    if let Some(expected) = expected
        && !same_build(running_exe, expected)
    {
        reasons.push(format!(
            "it is {}, not the build this app would start ({})",
            running_exe.display(),
            expected.display(),
        ));
    }
    // Which Node runs the server is no difference; which server script (and flags) does.
    if cfg.legacy_server_explicit
        && let Some(command) = &cfg.legacy_server
        && let rest = command_after_program(command)
        && !rest.is_empty()
        && !running_args.contains(rest)
    {
        reasons.push(
            "it runs a different Node server than the one this app was told to use".to_owned(),
        );
    }
    let home = format!("--home {}", cfg.home_dir.display());
    if !running_args.is_empty() && !running_args.contains(&home) {
        reasons.push("it serves another data folder".to_owned());
    }
    (!reasons.is_empty()).then(|| reasons.join("; "))
}

fn attach_mismatch(cfg: &P0dLaunchConfig, pid: u32) -> Option<String> {
    let (exe, args) = running_command(pid)?;
    describe_mismatch(cfg, &exe, &args, expected_binary(cfg).as_deref())
}

/// A `--legacy-server` command without its first word, the program it runs.
fn command_after_program(command: &str) -> &str {
    let command = command.trim_start();
    let end = if let Some(quoted) = command.strip_prefix('"') {
        let mut escaped = false;
        let mut close = quoted.len();
        for (i, c) in quoted.char_indices() {
            match c {
                '\\' if !escaped => escaped = true,
                '"' if !escaped => {
                    close = i + 1;
                    break;
                }
                _ => escaped = false,
            }
        }
        1 + close
    } else {
        command.find(char::is_whitespace).unwrap_or(command.len())
    };
    command[end.min(command.len())..].trim()
}

/// Quotes for p0d's `--legacy-server` splitter: inside double quotes only `\"` and `\\` escape.
pub fn format_legacy_server_command(argv: &[&str]) -> String {
    argv.iter()
        .map(|arg| {
            let escaped = arg.replace('\\', "\\\\").replace('"', "\\\"");
            format!("\"{escaped}\"")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The sidecar command Electron passes, with `node` in place of Electron-as-Node: the built
/// server of a dev checkout in web mode. `None` when no checkout or `node` is found.
pub fn default_legacy_server_command() -> Option<String> {
    let entry = repo_roots()
        .into_iter()
        .map(|root| {
            root.join("apps")
                .join("server")
                .join("dist")
                .join("bin.mjs")
        })
        .find(|p| p.is_file())?;
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let node = std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(node_name))
        .find(|p| is_executable(p))?;
    Some(format_legacy_server_command(&[
        node.to_str()?,
        "--title=p0code-backend",
        entry.to_str()?,
        "--mode",
        "web",
        "--no-browser",
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_matches_p0d_for_this_home_and_challenge_only() {
        let secret = "ab".repeat(32);
        let proof = b"d01bad9746459a35702fc4545498e88447b9552874be776354a90cd41a22b89d";
        assert!(verify_readiness_proof(&secret, "example", proof).is_some());
        assert!(verify_readiness_proof("another home", "example", proof).is_none());
        assert!(verify_readiness_proof(&secret, "other", proof).is_none());
        assert!(verify_readiness_proof(&secret, "example", b"ok").is_none());
    }

    #[test]
    fn dist_target_uses_go_platform_names() {
        assert_eq!(go_target("macos", "aarch64"), "darwin-arm64");
        assert_eq!(go_target("macos", "x86_64"), "darwin-amd64");
        assert_eq!(go_target("linux", "x86_64"), "linux-amd64");
        assert_eq!(go_target("windows", "aarch64"), "windows-arm64");
    }

    #[test]
    fn only_a_debug_build_looks_for_a_checkout_in_the_working_directory() {
        let base = std::env::temp_dir().join(format!("p0-checkouts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let [ours, other] = ["ours", "other"].map(|name| {
            let root = base.join(name);
            std::fs::create_dir_all(root.join("apps/p0d")).unwrap();
            std::fs::write(root.join("apps/p0d/go.mod"), "module p0d\n").unwrap();
            root
        });
        let exe = ours.join("native/target/release/p0-gpui");
        let cwd = Some(other.join("docs"));
        let release = checkouts(cwd.clone(), Some(&exe), false);
        assert_eq!(release, std::slice::from_ref(&ours));
        assert_eq!(checkouts(cwd, Some(&exe), true), [other, ours]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn candidates_prefer_this_app_and_read_the_main_one_last() {
        let exe = Path::new("/opt/p0code/p0-gpui");
        let roots = vec![PathBuf::from("/src/p0code")];
        let path_env = std::env::join_paths(["/usr/local/bin", "/usr/bin"]).unwrap();
        let got = p0d_binary_candidates(
            Some(Path::new("/custom/p0d")),
            Some(exe),
            &roots,
            Some(Path::new("/home/u/.p0code-gpui")),
            Some(&path_env),
            Some(Path::new("/home/u")),
        );
        let expected: Vec<PathBuf> = [
            "/opt/p0code/resources/p0d/p0d".to_owned(),
            "/opt/p0code/p0d".to_owned(),
            "/custom/p0d".to_owned(),
            "/home/u/.p0code-gpui/bin/p0d".to_owned(),
            format!("/src/p0code/apps/p0d/dist/{}/p0d", dist_target()),
            "/usr/local/bin/p0d".to_owned(),
            "/usr/bin/p0d".to_owned(),
            "/home/u/.p0code/bin/p0d".to_owned(),
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect();
        if cfg!(unix) {
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn a_mac_app_looks_in_its_resources_first() {
        let exe = Path::new("/Applications/p0Code (GPUI).app/Contents/MacOS/p0-gpui");
        let configured = Path::new("/custom/p0d");
        let got = p0d_binary_candidates(Some(configured), Some(exe), &[], None, None, None);
        assert_eq!(
            got.first(),
            Some(&PathBuf::from(format!(
                "/Applications/p0Code (GPUI).app/Contents/Resources/p0d/{}",
                binary_name()
            )))
        );
    }

    #[test]
    fn find_skips_missing_and_relative_candidates() {
        let dir = std::env::temp_dir().join(format!("p0d-find-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("p0d");
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let found = find_p0d_binary(&[PathBuf::from("p0d"), dir.join("missing"), bin.clone()]);
        assert_eq!(found, Some(bin));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_command_quotes_like_electron() {
        assert_eq!(
            format_legacy_server_command(&["/a b/node", "x\"y", "c\\d"]),
            r#""/a b/node" "x\"y" "c\\d""#
        );
    }

    #[test]
    fn the_program_of_a_server_command_is_set_aside() {
        assert_eq!(
            command_after_program(r#""/a b/node" "--x" "/s.mjs""#),
            r#""--x" "/s.mjs""#
        );
        assert_eq!(command_after_program(r#""we\"ird" "y""#), r#""y""#);
        assert_eq!(command_after_program("node /s.mjs --web"), "/s.mjs --web");
        assert_eq!(command_after_program(r#""node""#), "");
    }

    #[test]
    fn what_p0d_starts_gets_this_home_not_an_inherited_one() {
        let mut cmd = Command::new("p0d");
        cmd.env("P0CODE_HOME", "/main")
            .env("T3CODE_THREAD_ID", "t")
            .env("P0CODE_BEARER_TOKEN", "token");
        apply_home_env(&mut cmd, Path::new("/n/.p0code-gpui/userdata"));
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(Path::new)))
            .collect();
        for name in ["P0CODE_HOME", "T3CODE_HOME", "P0CODE_GPUI_HOME"] {
            assert_eq!(envs[name], Some(Path::new("/n/.p0code-gpui")), "{name}");
        }
        assert_eq!(envs["T3CODE_THREAD_ID"], None);
        assert_eq!(envs["P0CODE_BEARER_TOKEN"], None);
    }

    #[test]
    fn a_socket_replaces_the_port_and_the_secret() {
        let mut cfg = P0dLaunchConfig::for_home("/h/userdata");
        cfg.socket = Some(socket_path(&cfg.home_dir));
        cfg.exit_with_parent = None;
        assert_eq!(
            cfg.serve_args(),
            [
                "serve",
                "--home",
                "/h/userdata",
                "--socket",
                "/h/userdata/run/p0d.sock",
                "--ready-file",
                "/h/userdata/p0d-ready.json",
            ]
        );
        assert_eq!(
            P0dLaunchConfig::for_home("/h/userdata").socket.is_some(),
            cfg!(unix)
        );
    }

    #[test]
    fn a_deep_home_gets_a_socket_path_that_fits() {
        let deep = Path::new("/h").join("d".repeat(200)).join("userdata");
        let path = socket_path(&deep);
        assert!(path.starts_with(std::env::temp_dir()), "{path:?}");
        assert_eq!(path, socket_path(&deep));
        assert_ne!(path, socket_path(&deep.join("other")));
    }

    #[cfg(unix)]
    #[test]
    fn a_socket_in_a_folder_others_can_open_is_not_used() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = std::env::temp_dir().join(format!("p0d-private-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let set =
            |mode| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
        set(0o700);
        assert!(is_private_socket(&dir.join("p0d.sock")));
        set(0o755);
        assert!(!is_private_socket(&dir.join("p0d.sock")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn serve_args_match_electron() {
        let mut cfg = P0dLaunchConfig::for_home("/h/userdata");
        cfg.socket = None;
        cfg.legacy_server = Some("\"node\"".to_owned());
        let args: Vec<String> = cfg
            .serve_args()
            .into_iter()
            .map(|a| a.into_string().unwrap())
            .collect();
        assert_eq!(
            args,
            [
                "serve",
                "--home",
                "/h/userdata",
                "--host",
                "127.0.0.1",
                "--port",
                "0",
                "--ready-file",
                "/h/userdata/p0d-ready.json",
                "--desktop-bootstrap-secret-file",
                "/h/userdata/secrets/desktop-bootstrap-secret",
                "--legacy-server",
                "\"node\"",
                "--exit-with-parent",
                &std::process::id().to_string(),
            ]
        );
    }

    #[test]
    fn a_daemon_of_another_build_or_sidecar_is_reported() {
        let dir = std::env::temp_dir().join(format!("p0d-mismatch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, bytes: &[u8]| {
            let path = dir.join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        let ours = write("ours", b"build one");
        let copy = write("copy", b"build one");
        let older = write("older", b"build 0");

        let mut cfg = P0dLaunchConfig::for_home("/h/userdata");
        cfg.legacy_server = Some("\"node\" \"/app/bin.mjs\"".to_owned());
        cfg.legacy_server_explicit = true;
        let args = "p0d serve --home /h/userdata --legacy-server \"node\" \"/app/bin.mjs\"";
        // A copy of the same build is the same daemon.
        assert_eq!(describe_mismatch(&cfg, &copy, args, Some(&ours)), None);
        let other_build = describe_mismatch(&cfg, &older, args, Some(&ours)).unwrap();
        assert!(other_build.contains("not the build this app would start"));
        let other_sidecar = describe_mismatch(
            &cfg,
            &ours,
            "p0d serve --home /h/userdata --legacy-server \"node\" \"/old/bin.mjs\"",
            Some(&ours),
        );
        assert!(other_sidecar.unwrap().contains("different Node server"));
        let other_home =
            describe_mismatch(&cfg, &ours, "p0d serve --home /x/userdata", Some(&ours));
        assert!(other_home.unwrap().contains("another data folder"));
        // The same server run by another Node is the same sidecar.
        let other_node = describe_mismatch(
            &cfg,
            &ours,
            "p0d serve --home /h/userdata --legacy-server \"/opt/node22/bin/node\" \"/app/bin.mjs\"",
            Some(&ours),
        );
        assert_eq!(other_node, None);
        // A guessed sidecar is not held against a daemon that was given another.
        cfg.legacy_server_explicit = false;
        assert_eq!(
            describe_mismatch(&cfg, &ours, "p0d serve --home /h/userdata", Some(&ours)),
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
