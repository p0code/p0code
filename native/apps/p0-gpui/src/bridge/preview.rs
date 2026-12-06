use std::sync::{Arc, Mutex};

use p0_client::{EnvKey, PreviewUpdate};

use super::{AppBridge, StreamTask};
use crate::preview::remote::{DiscoveredPorts, RemoteFrame, RemotePorts, RemotePreview};
impl AppBridge {
    pub fn fetch_workspace_image(
        &self,
        env: &EnvKey,
        thread_id: String,
        path: String,
    ) -> impl Future<Output = Result<Vec<u8>, p0_client::ClientError>> + use<> {
        let server = self.server_for(env);
        self.call_in(env, move |client| async move {
            let server = server.ok_or(p0_client::ClientError::Closed)?;
            p0_client::attachments::fetch_workspace_file(&client, &server, thread_id, path).await
        })
    }

    pub fn remote_ports(&self, env: &EnvKey, thread_id: String) -> Option<RemotePorts> {
        let client = self.remote_client(env)?;
        let urls = Arc::new(Mutex::new(Vec::new()));
        let state = urls.clone();
        let changed = self.changed.clone();
        let task = self.rt.spawn(p0_client::run_durable_stream(
            client,
            "subscribeDiscoveredLocalServers",
            || serde_json::json!({}),
            move |item: DiscoveredPorts| {
                let ports = item
                    .servers
                    .into_iter()
                    .filter(|port| {
                        port.terminal
                            .iter()
                            .chain(&port.agent)
                            .any(|owner| owner.thread_id == thread_id)
                    })
                    .map(|port| (port.port, port.url, port.process_name.unwrap_or_default()))
                    .collect();
                let mut current = state.lock().unwrap();
                if *current != ports {
                    *current = ports;
                    changed.notify_one();
                }
            },
            |_| {},
        ));
        Some(RemotePorts {
            urls,
            _task: StreamTask(task),
        })
    }

    pub fn remote_preview(&self, env: &EnvKey, thread_id: String, url: url::Url) -> RemotePreview {
        let (input, receiver) = tokio::sync::mpsc::channel(16);
        let frame = Arc::new(Mutex::new(RemoteFrame::default()));
        let state = frame.clone();
        let changed = self.changed.clone();
        let work = self.call_in(env, move |client| async move {
            client
                .stream_preview(&thread_id, &url, receiver, |event| {
                    let mut frame = state.lock().unwrap();
                    match event {
                        PreviewUpdate::Frame(bytes) => {
                            frame.image = Some(Arc::new(gpui_kit::Image::from_bytes(
                                gpui_kit::ImageFormat::Jpeg,
                                bytes,
                            )))
                        }
                        PreviewUpdate::Viewport { width, height } => {
                            frame.viewport = Some((width, height))
                        }
                    }
                    changed.notify_one();
                })
                .await
        });
        let state = frame.clone();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            if let Err(err) = work.await {
                state.lock().unwrap().error = Some(err.to_string());
                changed.notify_one();
            }
        });
        RemotePreview { frame, input }
    }
}
