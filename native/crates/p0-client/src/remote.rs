//! Pairing with another p0code server and keeping what pairing gives.
//!
//! The web reaches a directly paired server in two ways: a key-bound (DPoP) session when the
//! device can sign and the host renews tokens, and otherwise a plain bearer session. This client
//! takes the second, always supported one: a pairing code is redeemed at `POST /oauth/token`
//! without a key proof (`bootstrapRemoteBearerSession` in `packages/client-runtime`), and the
//! token it returns signs in the socket and every HTTP request. No key lives in the OS keychain.
//! It does not renew itself, so when it expires or is revoked the server answers 401 and the
//! environment has to be paired again.
//!
//! Identity is the environment id the server reports, never its address. A saved token is only
//! ever sent to the address it was paired at, and only after that address has answered as the
//! environment the token belongs to (`verify_environment`).

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use p0_protocol::{
    AccessTokenResponse, ExecutionEnvironmentDescriptor, ORCHESTRATION_PROTOCOL_VERSION,
    TokenExchangeRequest,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use url::Url;
use zeroize::Zeroizing;

use crate::auth::current_client_os;
use crate::error::ClientError;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// The server describes itself here, to anyone (`fetchRemoteEnvironmentDescriptor`).
const DESCRIPTOR_PATH: &str = "/.well-known/t3/environment";

/// The id a server reports for itself. A different type from every other string so a thread, a
/// project or a token cannot be passed where an environment is meant.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct EnvironmentId(String);

impl EnvironmentId {
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for EnvironmentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Which environment something belongs to: the server this app started, or a paired one. Every
/// thread, project, command and credential travels with one, so nothing meant for one server can
/// be handed to another by accident.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum EnvKey {
    Local,
    Remote(EnvironmentId),
}

impl EnvKey {
    pub fn remote(&self) -> Option<&EnvironmentId> {
        match self {
            Self::Local => None,
            Self::Remote(id) => Some(id),
        }
    }

    pub fn is_local(&self) -> bool {
        matches!(self, Self::Local)
    }
}

/// Why a pairing address or code was not usable, worded as the web words it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingInputError {
    MissingHost,
    InvalidPairingUrl,
    InvalidHost,
    MissingToken,
    MissingCode,
}

impl fmt::Display for PairingInputError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::MissingHost => "Enter a backend host.",
            Self::InvalidPairingUrl => "Pairing URL is invalid.",
            Self::InvalidHost => "Backend URL is invalid.",
            Self::MissingToken => "Pairing URL is missing its token.",
            Self::MissingCode => "Enter a pairing code.",
        })
    }
}

impl std::error::Error for PairingInputError {}

/// Where to pair and the code to pair with.
#[derive(Clone, PartialEq, Eq)]
pub struct PairingTarget {
    pub credential: Zeroizing<String>,
    /// The server's origin with a trailing slash, in the form saved and shown.
    pub http_base_url: String,
}

impl fmt::Debug for PairingTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairingTarget")
            .field("http_base_url", &self.http_base_url)
            .field("credential", &"<redacted>")
            .finish()
    }
}

const ALLOWED_SCHEMES: [&str; 4] = ["http", "https", "ws", "wss"];

fn is_app_link_scheme(scheme: &str) -> bool {
    let name = scheme.split_once('-').map_or(scheme, |(name, _)| name);
    matches!(name, "p0code" | "t3code")
}

fn hash_params(url: &Url) -> Vec<(String, String)> {
    url.fragment()
        .map(|fragment| {
            url::form_urlencoded::parse(fragment.as_bytes())
                .into_owned()
                .collect()
        })
        .unwrap_or_default()
}

fn param(url: &Url, name: &str) -> Option<String> {
    let value = |pairs: Vec<(String, String)>| {
        pairs
            .into_iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    value(hash_params(url)).or_else(|| value(url.query_pairs().into_owned().collect()))
}

/// `p0code://pair#pairingUrl=…` (any app channel scheme) carries the link the other machine
/// printed; anything else is returned as it came.
fn unwrap_app_link(value: &str) -> String {
    if let Ok(url) = Url::parse(value)
        && is_app_link_scheme(url.scheme())
        && url.host_str() == Some("pair")
        && let Some(inner) = param(&url, "pairingUrl")
    {
        return inner;
    }
    value.to_owned()
}

fn http_base(url: &Url) -> Result<Url, PairingInputError> {
    let mut base = url.clone();
    let scheme = match base.scheme() {
        "ws" | "http" => "http",
        _ => "https",
    };
    base.set_scheme(scheme)
        .map_err(|()| PairingInputError::InvalidHost)?;
    base.set_path("/");
    base.set_query(None);
    base.set_fragment(None);
    Ok(base)
}

/// What the "Host" field accepts: a bare host (taken as `https://`), an origin, or a `ws` one.
fn normalize_host(raw: &str) -> Result<Url, PairingInputError> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(PairingInputError::MissingHost);
    }
    let has_scheme = trimmed
        .split_once("://")
        .is_some_and(|(scheme, _)| !scheme.is_empty() && !scheme.contains(['/', '?', '#', '.']));
    let with_scheme = if has_scheme {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let url = Url::parse(&with_scheme).map_err(|_| PairingInputError::InvalidHost)?;
    if !ALLOWED_SCHEMES.contains(&url.scheme()) || url.host_str().is_none() {
        return Err(PairingInputError::InvalidHost);
    }
    Ok(url)
}

/// Settles what to connect to, as `resolveRemotePairingTarget` does: a pairing link (its token in
/// the fragment or the query, or a hosted one naming the server in `host`), or a host and a code.
pub fn resolve_pairing_target(
    pairing_url: Option<&str>,
    host: Option<&str>,
    pairing_code: Option<&str>,
) -> Result<PairingTarget, PairingInputError> {
    let link = pairing_url.map(str::trim).filter(|link| !link.is_empty());
    if let Some(link) = link {
        let link = unwrap_app_link(link);
        let url = Url::parse(&link).map_err(|_| PairingInputError::InvalidPairingUrl)?;
        if !ALLOWED_SCHEMES.contains(&url.scheme()) {
            return Err(PairingInputError::InvalidPairingUrl);
        }
        if let Some(hosted) = param(&url, "host")
            && let Some(token) = param(&url, "token")
        {
            return Ok(PairingTarget {
                credential: Zeroizing::new(token),
                http_base_url: http_base(&normalize_host(&hosted)?)?.to_string(),
            });
        }
        let credential = param(&url, "token").ok_or(PairingInputError::MissingToken)?;
        return Ok(PairingTarget {
            credential: Zeroizing::new(credential),
            http_base_url: http_base(&url)?.to_string(),
        });
    }
    let host = host.unwrap_or_default();
    let base = http_base(&normalize_host(host)?)?;
    let code = pairing_code.map(str::trim).unwrap_or_default();
    if code.is_empty() {
        return Err(PairingInputError::MissingCode);
    }
    Ok(PairingTarget {
        credential: Zeroizing::new(code.to_owned()),
        http_base_url: base.to_string(),
    })
}

/// The "Host" field also takes a whole pairing link, which then fills both fields
/// (`parsePairingUrlFields`): the server's origin and the code.
pub fn split_pairing_link(input: &str) -> Option<(String, Zeroizing<String>)> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let unwrapped = unwrap_app_link(trimmed);
    let with_scheme = if unwrapped.contains("://") || unwrapped.starts_with("//") {
        unwrapped
    } else {
        format!("https://{unwrapped}")
    };
    let url = Url::parse(&with_scheme).ok()?;
    if !ALLOWED_SCHEMES.contains(&url.scheme()) {
        return None;
    }
    if let Some(hosted) = param(&url, "host")
        && let Some(token) = param(&url, "token")
    {
        return Some((hosted, Zeroizing::new(token)));
    }
    let token = param(&url, "token")?;
    Some((url.origin().ascii_serialization(), Zeroizing::new(token)))
}

/// Whether the address is this machine (or one that cannot reach another), where plain HTTP
/// sends nothing across a network.
pub fn is_loopback_host(base_url: &str) -> bool {
    let Some(host) = Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
    else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    host == "localhost"
        || host == "::1"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.octets()[0] == 127)
}

/// A pairing code or token sent over plain HTTP to a machine across a network can be read by
/// anyone on the path. The web accepts such an address when it is typed out; the app says so.
pub fn sends_secrets_in_clear(base_url: &str) -> bool {
    base_url.starts_with("http:") && !is_loopback_host(base_url)
}

/// A client that never follows a redirect, so a token cannot be handed to another address.
pub fn http_client() -> Result<reqwest::Client, ClientError> {
    Ok(reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

fn descriptor_url(base_url: &str) -> String {
    format!("{}{DESCRIPTOR_PATH}", base_url.trim_end_matches('/'))
}

/// Asks the server who it is. Needs no credential.
pub async fn fetch_descriptor(
    http: &reqwest::Client,
    base_url: &str,
) -> Result<ExecutionEnvironmentDescriptor, ClientError> {
    let response = http.get(descriptor_url(base_url)).send().await?;
    if !response.status().is_success() {
        return Err(ClientError::Transport(format!(
            "{base_url} did not describe itself ({}); is it a p0code server?",
            response.status()
        )));
    }
    response
        .json()
        .await
        .map_err(|_| ClientError::Protocol(format!("{base_url} is not a p0code server.")))
}

/// The wording the web uses when an address answers as another install than the one saved.
pub fn environment_mismatch_message(expected: &EnvironmentId, actual: &str) -> String {
    format!(
        "This address now runs a different p0code install ({actual}, not {expected}). Remove this connection and add it again."
    )
}

/// Checks that `base_url` answers as `expected` before any credential is sent to it.
pub async fn verify_environment(
    http: &reqwest::Client,
    base_url: &str,
    expected: &EnvironmentId,
) -> Result<ExecutionEnvironmentDescriptor, ClientError> {
    let descriptor = fetch_descriptor(http, base_url).await?;
    if descriptor.environment_id != expected.as_str() {
        return Err(ClientError::EnvironmentMismatch {
            message: environment_mismatch_message(expected, &descriptor.environment_id),
        });
    }
    Ok(descriptor)
}

fn protocol_error(descriptor: &ExecutionEnvironmentDescriptor) -> Option<String> {
    // Servers from before negotiation speak the first protocol.
    let server = descriptor.orchestration_protocol_version.unwrap_or(1);
    match server.cmp(&ORCHESTRATION_PROTOCOL_VERSION) {
        std::cmp::Ordering::Equal => None,
        std::cmp::Ordering::Greater => Some(format!(
            "This client is not supported by this server. Update your app or use a compatible release to connect to {}.",
            descriptor.label
        )),
        std::cmp::Ordering::Less => Some(format!(
            "This client requires a newer server. Update p0code on {} to connect.",
            descriptor.label
        )),
    }
}

/// A server just paired with: who it is, where, and the session it gave.
pub struct PairedEnvironment {
    pub descriptor: ExecutionEnvironmentDescriptor,
    pub http_base_url: String,
    pub access_token: Zeroizing<String>,
    pub expires_in_secs: u64,
}

impl fmt::Debug for PairedEnvironment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairedEnvironment")
            .field("environment_id", &self.descriptor.environment_id)
            .field("http_base_url", &self.http_base_url)
            .field("access_token", &"<redacted>")
            .finish()
    }
}

/// Redeems the pairing code for a bearer session. The server is asked who it is first, so a
/// code is not spent on a machine the caller did not mean (`expected`), nor on one this client
/// cannot talk to.
pub async fn pair(
    target: &PairingTarget,
    expected: Option<&EnvironmentId>,
    client_label: &str,
) -> Result<PairedEnvironment, ClientError> {
    let http = http_client()?;
    let descriptor = fetch_descriptor(&http, &target.http_base_url).await?;
    if let Some(expected) = expected
        && descriptor.environment_id != expected.as_str()
    {
        return Err(ClientError::EnvironmentMismatch {
            message: format!(
                "That address reaches {}, a different machine. Add it as its own environment instead.",
                descriptor.label
            ),
        });
    }
    if let Some(message) = protocol_error(&descriptor) {
        return Err(ClientError::Unsupported(message));
    }
    let form = TokenExchangeRequest::pairing(
        target.credential.as_str(),
        client_label,
        current_client_os(),
    );
    let url = format!("{}/oauth/token", target.http_base_url.trim_end_matches('/'));
    let response = http.post(&url).form(&form).send().await?;
    let status = response.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(60);
        return Err(ClientError::RateLimited {
            retry_after: Duration::from_secs(retry_after),
        });
    }
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(ClientError::Auth(
            "The pairing code is invalid or has expired. Create a new one on that machine."
                .to_owned(),
        ));
    }
    if !status.is_success() {
        return Err(ClientError::Auth(format!(
            "The environment could not authorize the connection ({status})."
        )));
    }
    let access: AccessTokenResponse = response.json().await?;
    Ok(PairedEnvironment {
        descriptor,
        http_base_url: target.http_base_url.clone(),
        access_token: Zeroizing::new(access.access_token),
        expires_in_secs: access.expires_in.max(0.0) as u64,
    })
}

/// One saved server. Nothing secret: the token is kept apart (`EnvironmentStore`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedEnvironment {
    pub environment_id: EnvironmentId,
    pub label: String,
    pub http_base_url: String,
    /// Off: kept, not connected (the web's switch).
    #[serde(default = "enabled_by_default")]
    pub enabled: bool,
    #[serde(default)]
    pub added_at_epoch_ms: u64,
}

fn enabled_by_default() -> bool {
    true
}

#[derive(Default, Serialize, Deserialize)]
struct Catalog {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    environments: Vec<SavedEnvironment>,
}

/// The paired servers on disk: `<home>/remote-environments/catalog.json` (addresses and names)
/// and one `credentials/<hash>.token` per server (the bearer token, mode `0600` in a `0700`
/// folder). Neither is the settings file, so what is synced or shown never holds a token.
#[derive(Debug, Clone)]
pub struct EnvironmentStore {
    dir: PathBuf,
}

impl EnvironmentStore {
    pub fn new(home: &Path) -> Self {
        Self {
            dir: home.join("remote-environments"),
        }
    }

    fn catalog_path(&self) -> PathBuf {
        self.dir.join("catalog.json")
    }

    fn token_path(&self, id: &EnvironmentId) -> PathBuf {
        let digest = Sha256::digest(id.as_str().as_bytes());
        self.dir
            .join("credentials")
            .join(format!("{}.token", hex::encode(&digest[..16])))
    }

    pub fn list(&self) -> Vec<SavedEnvironment> {
        match self.read_catalog() {
            Ok((catalog, _)) => catalog.environments,
            Err(err) => {
                tracing::warn!(error = %err, "cannot read the saved environments");
                Vec::new()
            }
        }
    }

    /// The catalog and, when it could not be read in full, its bytes. The rows that can be read
    /// stay usable. Fails when the file exists but cannot be opened.
    fn read_catalog(&self) -> Result<(Catalog, Option<Vec<u8>>), ClientError> {
        let raw = match std::fs::read(self.catalog_path()) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok((Catalog::default(), None));
            }
            Err(err) => return Err(err.into()),
        };
        if let Ok(catalog) = serde_json::from_slice(&raw) {
            return Ok((catalog, None));
        }
        let rows = serde_json::from_slice::<serde_json::Value>(&raw)
            .ok()
            .and_then(|value| value.get("environments")?.as_array().cloned())
            .unwrap_or_default();
        let catalog = Catalog {
            version: 1,
            environments: rows
                .into_iter()
                .filter_map(|row| serde_json::from_value(row).ok())
                .collect(),
        };
        Ok((catalog, Some(raw)))
    }

    /// Reads the catalog to change it, keeping a copy of one that cannot be read in full: the
    /// write that follows drops the rest.
    fn catalog_to_change(&self) -> Result<Catalog, ClientError> {
        let (catalog, unreadable) = self.read_catalog()?;
        if let Some(raw) = unreadable {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            let copy = format!("catalog.unreadable-{}.json", now.as_millis());
            write_private(&self.dir.join(copy), &raw)?;
        }
        Ok(catalog)
    }

    fn write_catalog(&self, catalog: &Catalog) -> Result<(), ClientError> {
        let raw = serde_json::to_vec_pretty(catalog)?;
        write_private(&self.catalog_path(), &raw)
    }

    /// Saves a paired server and its token, replacing a saved one with the same id (pairing
    /// again after an expiry keeps the row and its place).
    pub fn save(&self, paired: &PairedEnvironment, now_epoch_ms: u64) -> Result<(), ClientError> {
        let id = EnvironmentId::new(paired.descriptor.environment_id.clone());
        write_private(&self.token_path(&id), paired.access_token.as_bytes())?;
        let mut catalog = self.catalog_to_change()?;
        catalog.version = 1;
        let saved = SavedEnvironment {
            environment_id: id.clone(),
            label: paired.descriptor.label.clone(),
            http_base_url: paired.http_base_url.clone(),
            enabled: true,
            added_at_epoch_ms: catalog
                .environments
                .iter()
                .find(|row| row.environment_id == id)
                .map_or(now_epoch_ms, |row| row.added_at_epoch_ms),
        };
        match catalog
            .environments
            .iter_mut()
            .find(|row| row.environment_id == id)
        {
            Some(row) => *row = saved,
            None => catalog.environments.push(saved),
        }
        self.write_catalog(&catalog)
    }

    pub fn token(&self, id: &EnvironmentId) -> Option<Zeroizing<String>> {
        std::fs::read_to_string(self.token_path(id))
            .ok()
            .map(|raw| Zeroizing::new(raw.trim().to_owned()))
            .filter(|token| !token.is_empty())
    }

    pub fn set_enabled(&self, id: &EnvironmentId, enabled: bool) -> Result<(), ClientError> {
        let mut catalog = self.catalog_to_change()?;
        if let Some(row) = catalog
            .environments
            .iter_mut()
            .find(|row| &row.environment_id == id)
        {
            row.enabled = enabled;
        }
        self.write_catalog(&catalog)
    }

    /// Forgets the server and wipes its token from disk.
    pub fn remove(&self, id: &EnvironmentId) -> Result<(), ClientError> {
        let mut catalog = self.catalog_to_change()?;
        catalog.environments.retain(|row| &row.environment_id != id);
        self.write_catalog(&catalog)?;
        match std::fs::remove_file(self.token_path(id)) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.into()),
            _ => Ok(()),
        }
    }
}

#[cfg(unix)]
fn write_private(path: &Path, contents: &[u8]) -> Result<(), ClientError> {
    use std::io::Write as _;
    use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _, PermissionsExt as _};

    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)?;
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(contents)?;
    file.sync_all()?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, contents: &[u8]) -> Result<(), ClientError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, contents)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(pairing_url: Option<&str>, host: Option<&str>, code: Option<&str>) -> PairingTarget {
        resolve_pairing_target(pairing_url, host, code).unwrap()
    }

    #[test]
    fn a_bare_host_is_https_and_an_explicit_scheme_is_kept() {
        assert_eq!(
            target(None, Some("backend.example.com"), Some("ABC")).http_base_url,
            "https://backend.example.com/"
        );
        assert_eq!(
            target(None, Some("http://127.0.0.1:4801/x?y#z"), Some("ABC")).http_base_url,
            "http://127.0.0.1:4801/"
        );
        assert_eq!(
            target(None, Some("wss://h.example:8443"), Some("ABC")).http_base_url,
            "https://h.example:8443/"
        );
        assert_eq!(
            target(None, Some("  //box.local:3773 "), Some(" ABC ")).http_base_url,
            "https://box.local:3773/"
        );
    }

    #[test]
    fn the_code_comes_from_the_fragment_then_the_query() {
        let from_fragment = target(Some("https://h.example/pair#token=AAA"), None, None);
        assert_eq!(from_fragment.credential.as_str(), "AAA");
        assert_eq!(from_fragment.http_base_url, "https://h.example/");
        let from_query = target(Some("http://10.0.0.5:3773/pair?token=BBB"), None, None);
        assert_eq!(from_query.credential.as_str(), "BBB");
        assert_eq!(from_query.http_base_url, "http://10.0.0.5:3773/");
    }

    #[test]
    fn a_hosted_link_names_the_server_in_its_host_parameter() {
        let hosted = target(
            Some("https://app.example/pair?host=box.example%3A8443&label=Box#token=CCC"),
            None,
            None,
        );
        assert_eq!(hosted.credential.as_str(), "CCC");
        assert_eq!(hosted.http_base_url, "https://box.example:8443/");
    }

    #[test]
    fn an_app_link_is_unwrapped() {
        let link = "p0code://pair#pairingUrl=http%3A%2F%2F127.0.0.1%3A4801%2Fpair%23token%3DDDDD";
        let unwrapped = target(Some(link), None, None);
        assert_eq!(unwrapped.credential.as_str(), "DDDD");
        assert_eq!(unwrapped.http_base_url, "http://127.0.0.1:4801/");
        assert!(resolve_pairing_target(Some("ftp://h.example/#token=x"), None, None).is_err());
    }

    #[test]
    fn missing_pieces_name_the_web_s_errors() {
        let err = |p, h, c| resolve_pairing_target(p, h, c).unwrap_err();
        assert_eq!(
            err(None, Some(""), Some("x")),
            PairingInputError::MissingHost
        );
        assert_eq!(
            err(None, Some("h.example"), Some(" ")),
            PairingInputError::MissingCode
        );
        assert_eq!(
            err(Some("https://h.example/pair"), None, None),
            PairingInputError::MissingToken
        );
        assert_eq!(
            err(Some("not a url"), None, None),
            PairingInputError::InvalidPairingUrl
        );
        assert_eq!(
            err(None, Some("ftp://h.example"), Some("x")),
            PairingInputError::InvalidHost
        );
    }

    #[test]
    fn a_pasted_link_fills_the_host_and_the_code() {
        let (host, code) = split_pairing_link("https://h.example:8443/pair#token=EEE").unwrap();
        assert_eq!(host, "https://h.example:8443");
        assert_eq!(code.as_str(), "EEE");
        assert!(split_pairing_link("backend.example.com").is_none());
        assert!(split_pairing_link("   ").is_none());
    }

    #[test]
    fn plain_http_is_flagged_outside_loopback() {
        assert!(!sends_secrets_in_clear("http://127.0.0.1:4801/"));
        assert!(!sends_secrets_in_clear("http://localhost:4801/"));
        assert!(!sends_secrets_in_clear("http://[::1]:4801/"));
        assert!(!sends_secrets_in_clear("https://box.example/"));
        assert!(sends_secrets_in_clear("http://192.168.1.4:3773/"));
        assert!(sends_secrets_in_clear("http://box.example/"));
    }

    #[test]
    fn the_store_keeps_the_token_out_of_the_catalog_and_wipes_it_on_remove() {
        let dir = std::env::temp_dir().join(format!("p0-remote-store-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = EnvironmentStore::new(&dir);
        let id = EnvironmentId::new("env-1");
        let paired = PairedEnvironment {
            descriptor: serde_json::from_value(serde_json::json!({
                "environmentId": "env-1", "label": "Box",
                "platform": {"os": "linux", "arch": "x64"}, "serverVersion": "1",
                "orchestrationProtocolVersion": 2, "capabilities": {}
            }))
            .unwrap(),
            http_base_url: "http://127.0.0.1:1/".into(),
            access_token: Zeroizing::new("sekrit-token".into()),
            expires_in_secs: 60,
        };
        store.save(&paired, 5).unwrap();
        assert_eq!(store.token(&id).unwrap().as_str(), "sekrit-token");
        let catalog = std::fs::read_to_string(store.catalog_path()).unwrap();
        assert!(!catalog.contains("sekrit-token"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&store.token_path(&id)), 0o600);
            assert_eq!(mode(&store.catalog_path()), 0o600);
            assert_eq!(mode(store.token_path(&id).parent().unwrap()), 0o700);
        }
        store.save(&paired, 9).unwrap();
        assert_eq!(store.list().len(), 1);
        assert_eq!(store.list()[0].added_at_epoch_ms, 5);
        store.set_enabled(&id, false).unwrap();
        assert!(!store.list()[0].enabled);
        store.remove(&id).unwrap();
        assert!(store.list().is_empty());
        assert!(store.token(&id).is_none());
        assert!(!store.token_path(&id).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_catalog_that_cannot_be_read_in_full_is_copied_before_it_is_changed() {
        let dir = std::env::temp_dir().join(format!("p0-remote-catalog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = EnvironmentStore::new(&dir);
        let id = EnvironmentId::new("env-1");
        let row = |id: &str, enabled: serde_json::Value| {
            serde_json::json!({
                "environmentId": id, "label": id, "httpBaseUrl": "https://box.example/",
                "enabled": enabled, "addedAtEpochMs": 1
            })
        };
        let rows = [row("env-1", true.into()), row("env-2", "sometimes".into())];
        let raw = serde_json::json!({ "version": 2, "environments": rows }).to_string();
        let copies = || -> Vec<String> {
            std::fs::read_dir(&store.dir)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| path.to_string_lossy().contains("catalog.unreadable-"))
                .map(|path| std::fs::read_to_string(path).unwrap())
                .collect()
        };

        write_private(&store.catalog_path(), raw.as_bytes()).unwrap();
        assert_eq!(store.list().len(), 1);
        assert!(copies().is_empty(), "reading writes nothing");
        store.set_enabled(&id, false).unwrap();
        assert!(!store.list()[0].enabled);
        assert_eq!(copies(), [raw]);
        store.set_enabled(&id, true).unwrap();
        assert_eq!(copies().len(), 1);

        // One that is there and cannot be opened is not taken for an empty one.
        std::fs::remove_file(store.catalog_path()).unwrap();
        assert!(store.catalog_to_change().unwrap().environments.is_empty());
        std::fs::create_dir(store.catalog_path()).unwrap();
        assert!(store.catalog_to_change().is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
