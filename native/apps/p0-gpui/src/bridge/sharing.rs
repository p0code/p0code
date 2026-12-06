//! What the app asks the server about letting someone else in: the self-hosted relay.

use std::sync::{Arc, Mutex};

use p0_client::{ClientError, EnvKey, RelayCredential, RpcClient};
use p0_protocol::SelfRelayStatus;
use tracing::warn;

use super::AppBridge;

/// The server's own words for a refusal, where it gave any.
pub(crate) fn server_message(err: &ClientError) -> String {
    match err {
        ClientError::Rpc { message, error } => error
            .as_ref()
            .and_then(|e| e["message"].as_str())
            .map_or_else(|| message.clone(), str::to_owned),
        other => other.to_string(),
    }
}

#[derive(Debug, Clone, Default)]
pub struct RelayView {
    pub status: Option<SelfRelayStatus>,
    /// Why the status could not be read.
    pub status_error: Option<String>,
    /// A link or unlink is on its way.
    pub busy: bool,
    /// The server's answer to the last link or unlink that failed.
    pub error: Option<String>,
}

#[derive(Default)]
pub struct Sharing {
    relay: Arc<Mutex<RelayView>>,
    /// The relay typed into the form, asked whether it offers sign-up.
    relay_query: Mutex<Option<String>>,
}

impl AppBridge {
    /// Runs one call on the client for a caller that shows its own outcome.
    pub fn call<R, F, M>(
        &self,
        make: M,
    ) -> impl Future<Output = Result<R, ClientError>> + use<R, F, M>
    where
        M: FnOnce(RpcClient) -> F,
        R: Send + 'static,
        F: Future<Output = Result<R, ClientError>> + Send + 'static,
    {
        self.call_in(&EnvKey::Local, make)
    }

    pub fn call_in<R, F, M>(
        &self,
        env: &EnvKey,
        make: M,
    ) -> impl Future<Output = Result<R, ClientError>> + use<R, F, M>
    where
        M: FnOnce(RpcClient) -> F,
        R: Send + 'static,
        F: Future<Output = Result<R, ClientError>> + Send + 'static,
    {
        let client = match env {
            EnvKey::Local => Some(self.client.clone()),
            EnvKey::Remote(_) => self.remote_client(env),
        };
        let task = client.map(|client| self.rt.spawn(make(client)));
        let changed = self.changed.clone();
        async move {
            let result = match task {
                Some(task) => task.await.unwrap_or(Err(ClientError::Closed)),
                None => Err(ClientError::Closed),
            };
            changed.notify_one();
            result
        }
    }

    pub fn relay(&self) -> RelayView {
        self.sharing.relay.lock().unwrap().clone()
    }

    pub fn set_relay_query(&self, url: Option<String>) {
        *self.sharing.relay_query.lock().unwrap() = url;
        self.refresh_relay();
    }

    pub fn refresh_relay(&self) {
        let client = self.client.clone();
        let relay = self.sharing.relay.clone();
        let query = self.sharing.relay_query.lock().unwrap().clone();
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            let mut result = client.relay_status(query.as_deref()).await;
            // A half-typed address is refused; the link itself is still worth reading.
            if result.is_err() && query.is_some() {
                result = client.relay_status(None).await;
            }
            let mut view = relay.lock().unwrap();
            let before = (view.status.clone(), view.status_error.clone());
            match result {
                Ok(status) => {
                    view.status = Some(status);
                    view.status_error = None;
                }
                Err(err) => view.status_error = Some(server_message(&err)),
            }
            // The poll repeats this; only a change repaints.
            if before != (view.status.clone(), view.status_error.clone()) {
                changed.notify_one();
            }
        });
    }

    /// Returns false while an earlier link or unlink is still running.
    pub fn link_relay(&self, url: String, credential: RelayCredential) -> bool {
        let client = self.client.clone();
        self.change_relay("link", async move {
            client.relay_link(&url, &credential).await.map(Some)
        })
    }

    pub fn unlink_relay(&self) -> bool {
        let client = self.client.clone();
        self.change_relay("unlink", async move {
            client.relay_unlink().await?;
            client.relay_status(None).await.map(Some)
        })
    }

    fn change_relay(
        &self,
        what: &'static str,
        change: impl Future<Output = Result<Option<SelfRelayStatus>, ClientError>> + Send + 'static,
    ) -> bool {
        let relay = self.sharing.relay.clone();
        {
            let mut view = relay.lock().unwrap();
            if view.busy {
                return false;
            }
            view.busy = true;
            view.error = None;
        }
        let changed = self.changed.clone();
        self.rt.spawn(async move {
            let result = change.await;
            let mut view = relay.lock().unwrap();
            view.busy = false;
            match result {
                Ok(status) => view.status = status,
                Err(err) => {
                    // The error names no credential.
                    warn!(error = %err, "Relay {what} failed");
                    view.error = Some(server_message(&err));
                }
            }
            changed.notify_one();
        });
        true
    }

    pub fn clear_relay_error(&self) {
        self.sharing.relay.lock().unwrap().error = None;
    }
}
