//! Opening the socket: a server that accepts and never answers, and what waits meanwhile.

use std::time::Duration;

use futures_util::StreamExt as _;
use p0_client::{AuthMode, ClientConfig, ClientError, ConnectionState, RpcClient};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

fn config(address: std::net::SocketAddr) -> ClientConfig {
    ClientConfig::new(
        format!("http://{address}"),
        AuthMode::BearerToken("token".to_owned()),
    )
}

/// Accepts every connection and says nothing; reports each one.
async fn silent_server() -> (std::net::SocketAddr, mpsc::UnboundedReceiver<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (accepted, attempts) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut open = Vec::new();
        while let Ok((stream, _)) = listener.accept().await {
            open.push(stream);
            let _ = accepted.send(());
        }
    });
    (address, attempts)
}

async fn soon<T>(what: &str, done: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(5), done)
        .await
        .unwrap_or_else(|_| panic!("never happened: {what}"))
}

#[tokio::test]
async fn a_server_that_never_answers_is_tried_again() {
    let (address, mut attempts) = silent_server().await;
    let mut config = config(address);
    config.handshake_timeout = Duration::from_millis(50);
    let _client = RpcClient::connect(config);
    soon("the first attempt", attempts.recv()).await;
    soon("a second attempt", attempts.recv()).await;
}

#[tokio::test]
async fn reconnect_and_shutdown_work_while_a_socket_is_opening() {
    let (address, mut attempts) = silent_server().await;
    let mut config = config(address);
    config.handshake_timeout = Duration::from_secs(60);
    let client = RpcClient::connect(config);
    let mut state = client.subscribe_connection_state();
    soon("the first attempt", attempts.recv()).await;
    client.reconnect_now().await;
    soon("a new attempt", attempts.recv()).await;
    client.shutdown().await;
    let stopped = state.wait_for(|state| *state == ConnectionState::Disconnected);
    soon("the shutdown", stopped).await.unwrap();
}

#[tokio::test]
async fn only_requests_still_waited_for_go_out_once_the_socket_opens() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let mut config = config(address);
    config.request_timeout = Duration::from_millis(100);
    let client = RpcClient::connect(config);
    let (stream, _) = listener.accept().await.unwrap();

    let timed_out = client
        .request::<_, Value>("test.write", &json!({ "name": "first" }))
        .await;
    assert!(matches!(timed_out, Err(ClientError::Timeout)));
    let _waiting = client
        .subscribe::<_, Value>("test.write", &json!({ "name": "second" }))
        .await
        .unwrap();

    let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
    let request = loop {
        let Some(Ok(Message::Text(text))) = socket.next().await else {
            panic!("the socket closed");
        };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["_tag"] == "Request" {
            break frame;
        }
    };
    assert_eq!(request["payload"]["name"], "second");
    client.shutdown().await;
}
