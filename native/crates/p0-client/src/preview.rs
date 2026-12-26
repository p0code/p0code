use std::time::Duration;

use futures_util::{SinkExt as _, StreamExt as _};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;

use crate::{ClientError, RpcClient};

#[derive(Deserialize)]
struct MediaTicket {
    ticket: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewTab {
    tab_id: String,
}

pub enum PreviewUpdate {
    Frame(Vec<u8>),
    Viewport { width: u32, height: u32 },
}

impl RpcClient {
    pub async fn stream_preview(
        &self,
        thread_id: &str,
        url: &Url,
        mut input: mpsc::Receiver<Value>,
        update: impl Fn(PreviewUpdate),
    ) -> Result<(), ClientError> {
        let tab: PreviewTab = self
            .request_with_timeout(
                "preview.open",
                &json!({ "threadId": thread_id, "url": url.as_str(), "runtime": "server" }),
                Duration::from_secs(75),
            )
            .await?;
        let result = if input.is_closed() {
            Ok(())
        } else {
            self.view_preview(thread_id, &tab.tab_id, &mut input, update)
                .await
        };
        let _ = self
            .request::<_, Value>(
                "preview.close",
                &json!({ "threadId": thread_id, "tabId": tab.tab_id }),
            )
            .await;
        result
    }

    async fn view_preview(
        &self,
        thread_id: &str,
        tab_id: &str,
        input: &mut mpsc::Receiver<Value>,
        update: impl Fn(PreviewUpdate),
    ) -> Result<(), ClientError> {
        let ticket: MediaTicket = self
            .post_json("/api/auth/websocket-ticket/media", &json!({}))
            .await?;
        let (server, _, timeout) = self.http_session();
        let mut url = Url::parse(&server.http_url("/api/preview-stream/ws"))
            .map_err(|_| ClientError::Protocol("invalid preview stream address".to_owned()))?;
        let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
        url.set_scheme(scheme)
            .map_err(|_| ClientError::Protocol("invalid preview stream scheme".to_owned()))?;
        url.query_pairs_mut()
            .append_pair("threadId", thread_id)
            .append_pair("tabId", tab_id)
            .append_pair("wsTicket", &ticket.ticket)
            .append_pair("maxWidth", "960")
            .append_pair("maxHeight", "720");
        let transport_error = |_| ClientError::Transport("preview stream disconnected".to_owned());
        let (mut socket, _) = tokio::time::timeout(timeout, connect_async(url.as_str()))
            .await
            .map_err(|_| ClientError::Timeout)?
            .map_err(transport_error)?;
        loop {
            tokio::select! {
                message = socket.next() => match message.transpose().map_err(transport_error)? {
                    Some(Message::Binary(bytes)) => {
                        update(PreviewUpdate::Frame(bytes.to_vec()));
                        socket.send(Message::Text(r#"{"type":"ack"}"#.into())).await.map_err(transport_error)?;
                    }
                    Some(Message::Text(message)) => {
                        if let Ok(value) = serde_json::from_str::<Value>(message.as_str())
                            && value["type"] == "viewport"
                            && let Some(width) = value["width"].as_u64().and_then(|v| u32::try_from(v).ok())
                            && let Some(height) = value["height"].as_u64().and_then(|v| u32::try_from(v).ok())
                            && width > 0 && height > 0
                        {
                            update(PreviewUpdate::Viewport { width, height });
                        }
                    }
                    Some(Message::Close(_)) | None => return Err(ClientError::Closed),
                    _ => {}
                },
                message = input.recv() => match message {
                    Some(message) => socket.send(Message::Text(message.to_string().into())).await.map_err(transport_error)?,
                    None => return Ok(()),
                },
            }
        }
    }
}
