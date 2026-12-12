//! Pairing with a remote server and holding the connection, against a stand-in server that
//! records what it was sent. The live counterpart with real servers is `remote_live.rs`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt as _, StreamExt as _};
use p0_client::{
    AuthMode, ClientConfig, ClientError, ConnectionState, EnvironmentId, RpcClient,
    resolve_pairing_target,
};
use serde_json::json;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

const CODE: &str = "PAIRCODE1";
const TOKEN: &str = "remote-session-token";

struct Remote {
    environment_id: Mutex<String>,
    label: String,
    token_valid: AtomicBool,
    exchanges: AtomicUsize,
    /// Every `Authorization` value seen on a socket upgrade or a request that is not a pairing.
    credentials_seen: Mutex<Vec<String>>,
    ws_connections: AtomicUsize,
    dpop_header_seen: AtomicBool,
    redirect_to: Mutex<Option<String>>,
}

async fn start(environment_id: &str, label: &str) -> (String, Arc<Remote>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = Arc::new(Remote {
        environment_id: Mutex::new(environment_id.to_owned()),
        label: label.to_owned(),
        token_valid: AtomicBool::new(true),
        exchanges: AtomicUsize::new(0),
        credentials_seen: Mutex::new(Vec::new()),
        ws_connections: AtomicUsize::new(0),
        dpop_header_seen: AtomicBool::new(false),
        redirect_to: Mutex::new(None),
    });
    let shared = state.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = shared.clone();
            tokio::spawn(handle(stream, state));
        }
    });
    (format!("http://{addr}/"), state)
}

fn descriptor(state: &Remote) -> String {
    json!({
        "environmentId": *state.environment_id.lock().unwrap(),
        "label": state.label,
        "platform": {"os": "linux", "arch": "x64"},
        "serverVersion": "0.2.0",
        "orchestrationProtocolVersion": 2,
        "capabilities": {"accessTokenRenewal": true}
    })
    .to_string()
}

async fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
}

#[allow(clippy::result_large_err)]
async fn handle(mut stream: TcpStream, state: Arc<Remote>) {
    let mut peek = vec![0u8; 8192];
    let Ok(n) = stream.peek(&mut peek).await else {
        return;
    };
    let head = String::from_utf8_lossy(&peek[..n]).to_string();
    let first_line = head.lines().next().unwrap_or("").to_owned();
    let header = |name: &str| {
        head.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim()
                .eq_ignore_ascii_case(name)
                .then(|| value.trim().to_owned())
        })
    };
    if header("dpop").is_some() {
        state.dpop_header_seen.store(true, Ordering::SeqCst);
    }

    let redirect = state.redirect_to.lock().unwrap().clone();
    if let Some(target) = redirect {
        let response = format!(
            "HTTP/1.1 302 Found\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let _ = stream.write_all(response.as_bytes()).await;
        return;
    }

    if first_line.starts_with("GET /ws?") {
        let auth = header("authorization").unwrap_or_default();
        state.credentials_seen.lock().unwrap().push(auth.clone());
        let ok = state.token_valid.load(Ordering::SeqCst) && auth == format!("Bearer {TOKEN}");
        let ws = tokio_tungstenite::accept_hdr_async(
            stream,
            move |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                  response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                if ok {
                    Ok(response)
                } else {
                    let mut reject =
                        tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(
                            Some("no".to_owned()),
                        );
                    *reject.status_mut() = http::StatusCode::UNAUTHORIZED;
                    Err(reject)
                }
            },
        )
        .await;
        let Ok(ws) = ws else { return };
        state.ws_connections.fetch_add(1, Ordering::SeqCst);
        let (mut tx, mut rx) = ws.split();
        while let Some(Ok(Message::Text(text))) = rx.next().await {
            if text.contains("\"Ping\"") {
                let _ = tx.send(Message::Text(r#"{"_tag":"Pong"}"#.into())).await;
            }
        }
        return;
    }

    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let read = match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(read) => read,
        };
        bytes.extend_from_slice(&chunk[..read]);
        if let Some(position) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            break position + 4;
        }
    };
    let content_length: usize = head
        .lines()
        .find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse().ok())?
        })
        .unwrap_or(0);
    while bytes.len() < header_end + content_length {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => bytes.extend_from_slice(&chunk[..read]),
        }
    }
    let body = String::from_utf8_lossy(&bytes[header_end..]).to_string();

    if first_line.starts_with("GET /.well-known/t3/environment") {
        respond(&mut stream, "200 OK", &descriptor(&state)).await;
    } else if first_line.starts_with("POST /oauth/token") {
        let params: HashMap<String, String> = url::form_urlencoded::parse(body.as_bytes())
            .into_owned()
            .collect();
        let well_formed = params.get("grant_type").map(String::as_str)
            == Some("urn:ietf:params:oauth:grant-type:token-exchange")
            && params.get("subject_token_type").map(String::as_str)
                == Some("urn:t3:params:oauth:token-type:environment-bootstrap")
            && params.get("requested_token_type").map(String::as_str)
                == Some("urn:ietf:params:oauth:token-type:access_token")
            && !params.contains_key("scope");
        if well_formed && params.get("subject_token").map(String::as_str) == Some(CODE) {
            state.exchanges.fetch_add(1, Ordering::SeqCst);
            let payload = json!({
                "access_token": TOKEN,
                "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
                "token_type": "Bearer", "expires_in": 2_592_000, "scope": "orchestration:read"
            });
            respond(&mut stream, "200 OK", &payload.to_string()).await;
        } else {
            respond(
                &mut stream,
                "401 Unauthorized",
                r#"{"_tag":"EnvironmentAuthInvalidError"}"#,
            )
            .await;
        }
    } else {
        respond(&mut stream, "404 Not Found", "{}").await;
    }
}

fn target(base: &str, code: &str) -> p0_client::PairingTarget {
    resolve_pairing_target(None, Some(base), Some(code)).unwrap()
}

async fn wait_for(client: &RpcClient, pred: impl Fn(&ConnectionState) -> bool) -> ConnectionState {
    let mut rx = client.subscribe_connection_state();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let state = rx.borrow_and_update().clone();
            if pred(&state) {
                return state;
            }
            rx.changed().await.unwrap();
        }
    })
    .await
    .expect("the connection never reached the awaited state")
}

fn connect(base: &str, environment_id: &str, token: &str) -> RpcClient {
    let mut config = ClientConfig::new(base, AuthMode::BearerToken(token.to_owned()));
    config.expect_environment = Some(EnvironmentId::new(environment_id));
    config.ping_interval = Duration::from_millis(100);
    RpcClient::connect(config)
}

#[tokio::test]
async fn pairing_redeems_the_code_without_a_key_proof_and_reports_who_answered() {
    let (base, remote) = start("env-remote-1", "Remote One").await;
    let paired = p0_client::pair(&target(&base, CODE), None, "Test client")
        .await
        .unwrap();
    assert_eq!(paired.descriptor.environment_id, "env-remote-1");
    assert_eq!(paired.descriptor.label, "Remote One");
    assert_eq!(paired.access_token.as_str(), TOKEN);
    assert_eq!(remote.exchanges.load(Ordering::SeqCst), 1);
    assert!(
        !remote.dpop_header_seen.load(Ordering::SeqCst),
        "a direct pairing is a plain bearer session: no DPoP proof"
    );
    let shown = format!("{paired:?}");
    assert!(
        !shown.contains(TOKEN),
        "the token must not reach a log line"
    );
}

#[tokio::test]
async fn a_wrong_code_is_refused_and_a_wrong_machine_keeps_the_code_unspent() {
    let (base, remote) = start("env-remote-1", "Remote One").await;
    let refused = p0_client::pair(&target(&base, "NOPE"), None, "Test client").await;
    assert!(matches!(refused, Err(ClientError::Auth(_))));

    let elsewhere = EnvironmentId::new("env-someone-else");
    let wrong = p0_client::pair(&target(&base, CODE), Some(&elsewhere), "Test client").await;
    match wrong {
        Err(ClientError::EnvironmentMismatch { message }) => {
            assert!(message.contains("Remote One"), "{message}");
        }
        other => panic!("expected a mismatch, got {other:?}"),
    }
    assert_eq!(
        remote.exchanges.load(Ordering::SeqCst),
        0,
        "the code must not be spent on a machine the caller did not mean"
    );
}

#[tokio::test]
async fn the_token_goes_only_to_an_address_that_answers_as_its_environment() {
    let (base, remote) = start("env-remote-1", "Remote One").await;
    let client = connect(&base, "env-remote-1", TOKEN);
    client
        .wait_connected(Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(
        remote.credentials_seen.lock().unwrap().as_slice(),
        [format!("Bearer {TOKEN}")]
    );
    client.shutdown().await;

    // The address now belongs to another install: no credential may reach it.
    let (other_base, other) = start("env-other", "Other Box").await;
    let wrong = connect(&other_base, "env-remote-1", TOKEN);
    let state = wait_for(&wrong, |s| matches!(s, ConnectionState::Mismatch(_))).await;
    let ConnectionState::Mismatch(message) = state else {
        unreachable!()
    };
    assert!(message.contains("env-other") && message.contains("env-remote-1"));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        other.credentials_seen.lock().unwrap().is_empty(),
        "the token was sent to a different environment"
    );
    assert_eq!(other.ws_connections.load(Ordering::SeqCst), 0);

    // It owns up to the right id again: the user asks, and the connection comes up.
    *other.environment_id.lock().unwrap() = "env-remote-1".to_owned();
    wrong.reconnect_now().await;
    wrong.wait_connected(Duration::from_secs(10)).await.unwrap();
    wrong.shutdown().await;
}

#[tokio::test]
async fn an_expired_or_revoked_credential_stops_and_waits_for_the_user() {
    let (base, remote) = start("env-remote-1", "Remote One").await;
    let client = connect(&base, "env-remote-1", "stale-token");
    let state = wait_for(&client, |s| matches!(s, ConnectionState::AuthFailed(_))).await;
    let ConnectionState::AuthFailed(message) = state else {
        unreachable!()
    };
    assert_eq!(message, "The environment credential is invalid.");
    let attempts = remote.credentials_seen.lock().unwrap().len();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        remote.credentials_seen.lock().unwrap().len(),
        attempts,
        "a rejected credential is not retried on a timer"
    );
    // Requests fail rather than hang.
    let probe = client.probe().await;
    assert!(probe.is_err());
    client.shutdown().await;
}

#[tokio::test]
async fn a_dropped_remote_reconnects_with_the_saved_token_when_it_comes_back() {
    let (base, remote) = start("env-remote-1", "Remote One").await;
    let client = connect(&base, "env-remote-1", TOKEN);
    client
        .wait_connected(Duration::from_secs(10))
        .await
        .unwrap();
    remote.token_valid.store(true, Ordering::SeqCst);
    // The server stops answering sockets: fail the next upgrades, then recover.
    *remote.redirect_to.lock().unwrap() = Some("http://127.0.0.1:1/".to_owned());
    client.reconnect_now().await;
    wait_for(&client, |s| {
        matches!(s, ConnectionState::Reconnecting { .. })
    })
    .await;
    *remote.redirect_to.lock().unwrap() = None;
    client
        .wait_connected(Duration::from_secs(15))
        .await
        .unwrap();
    client.shutdown().await;
}

#[tokio::test]
async fn a_redirect_does_not_carry_the_session_to_another_address() {
    let (base, remote) = start("env-remote-1", "Remote One").await;
    let (elsewhere_base, elsewhere) = start("env-remote-1", "Elsewhere").await;
    *remote.redirect_to.lock().unwrap() =
        Some(format!("{elsewhere_base}.well-known/t3/environment"));
    let result = p0_client::pair(&target(&base, CODE), None, "Test client").await;
    assert!(result.is_err(), "a redirect must not be followed");
    assert_eq!(elsewhere.exchanges.load(Ordering::SeqCst), 0);
    assert!(elsewhere.credentials_seen.lock().unwrap().is_empty());
}
