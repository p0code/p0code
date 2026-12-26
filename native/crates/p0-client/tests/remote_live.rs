//! Pairing with a real p0code server on a loopback port. Skipped unless it is named:
//! `P0_LIVE_REMOTE_URL=http://127.0.0.1:PORT P0_LIVE_REMOTE_CODE=<code from p0 auth pairing create>`.
//! Use a server started with its own throwaway home, never a real one.

use std::time::Duration;

use p0_client::{
    AuthMode, ClientConfig, ConnectionState, EnvironmentId, EnvironmentStore, RpcClient,
    resolve_pairing_target,
};
use p0_protocol::SubscribeShellInput;

fn live() -> Option<(String, String)> {
    Some((
        std::env::var("P0_LIVE_REMOTE_URL").ok()?,
        std::env::var("P0_LIVE_REMOTE_CODE").ok()?,
    ))
}

#[tokio::test]
async fn a_real_server_pairs_connects_streams_and_forgets() {
    let Some((url, code)) = live() else {
        eprintln!("skipped: P0_LIVE_REMOTE_URL / P0_LIVE_REMOTE_CODE not set");
        return;
    };
    let target = resolve_pairing_target(None, Some(&url), Some(&code)).unwrap();
    let paired = p0_client::pair(&target, None, "p0-client live test")
        .await
        .unwrap();
    let id = EnvironmentId::new(paired.descriptor.environment_id.clone());

    let home = std::env::temp_dir().join(format!("p0-live-remote-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    let store = EnvironmentStore::new(&home);
    store.save(&paired, 1).unwrap();
    let token = store.token(&id).unwrap();

    let mut config = ClientConfig::new(
        paired.http_base_url.clone(),
        AuthMode::BearerToken(token.to_string()),
    );
    config.expect_environment = Some(id.clone());
    let client = RpcClient::connect(config);
    client
        .wait_connected(Duration::from_secs(20))
        .await
        .unwrap();

    let config = client.get_config().await.unwrap();
    assert_eq!(config.environment.environment_id, id.as_str());

    let mut shell = client
        .subscribe_shell(SubscribeShellInput::default())
        .await
        .unwrap();
    let first = tokio::time::timeout(Duration::from_secs(20), shell.recv())
        .await
        .unwrap();
    assert!(first.is_some_and(|item| item.is_ok()));

    // The same token against the wrong expectation is refused before it is sent.
    let mut wrong = ClientConfig::new(
        paired.http_base_url.clone(),
        AuthMode::BearerToken(token.to_string()),
    );
    wrong.expect_environment = Some(EnvironmentId::new("not-this-one"));
    let wrong = RpcClient::connect(wrong);
    let mut rx = wrong.subscribe_connection_state();
    let state = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let state = rx.borrow_and_update().clone();
            if matches!(state, ConnectionState::Mismatch(_)) {
                return state;
            }
            rx.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    assert!(matches!(state, ConnectionState::Mismatch(_)));
    wrong.shutdown().await;

    client.shutdown().await;
    store.remove(&id).unwrap();
    assert!(store.token(&id).is_none());
    let _ = std::fs::remove_dir_all(&home);
}

/// Two real servers: a token belongs to the server that issued it, and never opens the other.
#[tokio::test]
async fn one_servers_token_does_not_open_another_server() {
    let (Some((url_a, code_a)), Some((url_b, code_b))) = (
        live(),
        std::env::var("P0_LIVE_REMOTE2_URL")
            .ok()
            .zip(std::env::var("P0_LIVE_REMOTE2_CODE").ok()),
    ) else {
        eprintln!("skipped: the second live server is not named");
        return;
    };
    let pair = |url: String, code: String| async move {
        let target = resolve_pairing_target(None, Some(&url), Some(&code)).unwrap();
        p0_client::pair(&target, None, "p0-client live test")
            .await
            .unwrap()
    };
    let a = pair(url_a, code_a).await;
    let b = pair(url_b, code_b).await;
    assert_ne!(a.descriptor.environment_id, b.descriptor.environment_id);

    // A's token, offered to B (which is expected to be B): B refuses it.
    let mut config = ClientConfig::new(
        b.http_base_url.clone(),
        AuthMode::BearerToken(a.access_token.to_string()),
    );
    config.expect_environment = Some(EnvironmentId::new(b.descriptor.environment_id.clone()));
    let crossed = RpcClient::connect(config);
    let mut rx = crossed.subscribe_connection_state();
    let state = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let state = rx.borrow_and_update().clone();
            if matches!(state, ConnectionState::AuthFailed(_)) {
                return state;
            }
            rx.changed().await.unwrap();
        }
    })
    .await
    .expect("B did not refuse A's token");
    assert!(matches!(state, ConnectionState::AuthFailed(_)));
    crossed.shutdown().await;

    // Each token opens its own server, which names itself as the id the token was paired for.
    for (paired, name) in [(&a, "A"), (&b, "B")] {
        let mut config = ClientConfig::new(
            paired.http_base_url.clone(),
            AuthMode::BearerToken(paired.access_token.to_string()),
        );
        config.expect_environment =
            Some(EnvironmentId::new(paired.descriptor.environment_id.clone()));
        let client = RpcClient::connect(config);
        client
            .wait_connected(Duration::from_secs(20))
            .await
            .unwrap();
        let config = client.get_config().await.unwrap();
        assert_eq!(
            config.environment.environment_id, paired.descriptor.environment_id,
            "{name}"
        );
        client.shutdown().await;
    }
}
