//! Reading a thread on a linked environment through this one (`peerLinks.subscribeThread`): the
//! stream carries the same items as a thread subscription, so the same `ThreadStore` takes it.
//! This client never connects to the linked environment, so the thread is read-only.

use std::sync::Arc;
use std::time::Duration;

use p0_protocol::{
    PeerLinkThreadHistoryInput, PeerLinkThreadInput, PeerLinkThreadReadError,
    RPC_PEER_LINKS_SUBSCRIBE_THREAD, RPC_PEER_LINKS_THREAD_HISTORY_PAGE, ThreadHistoryPage,
    ThreadStreamItem,
};
use tokio::sync::Notify;

use crate::error::ClientError;
use crate::stores::ThreadStore;
use crate::sync::wait_until_connected;
use crate::ws::RpcClient;

/// How long a thread whose environment did not answer waits before it is asked for again.
pub const LINKED_RETRY: Duration = Duration::from_secs(15);

/// Why the stream is not running, as the view tells it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkedFailure {
    /// The server's `PeerLinkThreadReadError` reason; empty when it was not that error (an
    /// environment from before this read answers with an unknown method).
    pub reason: String,
    /// What this environment calls the linked one, once it has answered with it.
    pub label: Option<String>,
    pub message: String,
    /// Whether reading again can succeed with nothing changed.
    pub retryable: bool,
}

impl LinkedFailure {
    pub fn from_error(error: &ClientError) -> Self {
        let typed = match error {
            ClientError::Rpc {
                error: Some(value), ..
            } => PeerLinkThreadReadError::from_error(value),
            _ => None,
        };
        match typed {
            Some(typed) => Self {
                retryable: typed.is_unreachable(),
                reason: typed.reason,
                label: typed.label,
                message: typed.message,
            },
            None => Self {
                reason: String::new(),
                label: None,
                message: match error {
                    ClientError::Rpc { message, .. } => message.clone(),
                    other => other.to_string(),
                },
                retryable: true,
            },
        }
    }
}

/// What the stream is doing, for the view to show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkedStreamState {
    Reading,
    /// The stream stopped. What was read stays; a retryable failure asks again by itself.
    Failed(LinkedFailure),
}

/// Follows `target` into `store` until the task is dropped. A linked environment that stops
/// answering is asked again after [`LINKED_RETRY`], with what was read kept; any other failure
/// ends the stream, and `retry` asks again at once (it never does for a typed refusal that
/// cannot change, which the caller does not offer).
pub async fn run_linked_thread(
    client: RpcClient,
    target: PeerLinkThreadInput,
    store: Arc<ThreadStore>,
    retry: Arc<Notify>,
    mut on_state: impl FnMut(LinkedStreamState),
    on_change: impl Fn(),
) {
    loop {
        if !wait_until_connected(&client).await {
            return;
        }
        let failure = match client
            .subscribe::<_, ThreadStreamItem>(RPC_PEER_LINKS_SUBSCRIBE_THREAD, &target)
            .await
        {
            Ok(mut sub) => loop {
                match sub.recv().await {
                    Some(Ok(item)) => {
                        if store.apply_for(&target.thread_id, item) {
                            on_state(LinkedStreamState::Reading);
                            on_change();
                        }
                    }
                    Some(Err(err)) => break Some(err),
                    None => break None,
                }
            },
            Err(err) => Some(err),
        };
        let Some(err) = failure else {
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        };
        // The local connection dropped; the loop waits for it to come back.
        if matches!(err, ClientError::Transport(_) | ClientError::Closed) {
            tokio::time::sleep(Duration::from_millis(500)).await;
            continue;
        }
        let failed = LinkedFailure::from_error(&err);
        let typed = !failed.reason.is_empty();
        let unreachable = failed.reason == "unreachable";
        on_state(LinkedStreamState::Failed(failed));
        on_change();
        let asked = if unreachable {
            tokio::select! {
                () = tokio::time::sleep(LINKED_RETRY) => false,
                () = retry.notified() => true,
            }
        } else if typed {
            return;
        } else {
            retry.notified().await;
            true
        };
        // A read the user asked for shows as loading; one made by itself keeps saying why.
        if asked {
            on_state(LinkedStreamState::Reading);
            on_change();
        }
    }
}

/// The turns before the window a snapshot showed, as the owner's client pages them.
pub async fn load_earlier(
    client: &RpcClient,
    store: &ThreadStore,
    target: &PeerLinkThreadInput,
    on_begin: impl FnOnce(),
) -> bool {
    let Some(cursor) = store.snapshot().history_cursor else {
        return false;
    };
    if !store.begin_history(&target.thread_id, &cursor) {
        return false;
    }
    on_begin();
    let page = client
        .request::<_, ThreadHistoryPage>(
            RPC_PEER_LINKS_THREAD_HISTORY_PAGE,
            &PeerLinkThreadHistoryInput {
                thread: target.clone(),
                cursor: cursor.clone(),
            },
        )
        .await
        .map_err(|_| ());
    store.apply_history_page(&target.thread_id, &cursor, page);
    true
}
