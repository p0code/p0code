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
