//! Moving a thread to a linked environment (`threadHandoff.*`).

use p0_protocol::{
    HandoffOptions, RPC_THREAD_HANDOFF_ADOPT, RPC_THREAD_HANDOFF_CANCEL,
    RPC_THREAD_HANDOFF_OPTIONS, RPC_THREAD_HANDOFF_START, ThreadHandoff,
};
use serde_json::{Value, json};

use crate::error::ClientError;
use crate::ws::RpcClient;

impl RpcClient {
    /// The linked machines the thread could move to, and why the others cannot take it. Each
    /// read asks every linked environment for a matching project.
    pub async fn thread_handoff_options(
        &self,
        thread_id: &str,
    ) -> Result<HandoffOptions, ClientError> {
        self.request(
            RPC_THREAD_HANDOFF_OPTIONS,
            &json!({ "threadId": thread_id }),
        )
        .await
    }

    /// Starts the move; `turn_item_id` is the agent's request this answers. The move outlasts the
    /// call: the thread's own `handoff` shows how it goes.
    pub async fn thread_handoff_start(
        &self,
        thread_id: &str,
        environment_id: &str,
        project_id: Option<&str>,
        turn_item_id: Option<&str>,
    ) -> Result<ThreadHandoff, ClientError> {
        let mut input = json!({ "threadId": thread_id, "environmentId": environment_id });
        if let Some(project_id) = project_id {
            input["projectId"] = json!(project_id);
        }
        if let Some(turn_item_id) = turn_item_id {
            input["turnItemId"] = json!(turn_item_id);
        }
        self.request(RPC_THREAD_HANDOFF_START, &input).await
    }

    /// With `turn_item_id`, declines that request; without, cancels a move waiting on its turn.
    pub async fn thread_handoff_cancel(
        &self,
        thread_id: &str,
        turn_item_id: Option<&str>,
    ) -> Result<(), ClientError> {
        let mut input = json!({ "threadId": thread_id });
        if let Some(turn_item_id) = turn_item_id {
            input["turnItemId"] = json!(turn_item_id);
        }
        self.request::<_, Value>(RPC_THREAD_HANDOFF_CANCEL, &input)
            .await
            .map(drop)
    }

    /// Makes a thread that was moved here over a limited link an ordinary thread of this
    /// environment.
    pub async fn thread_handoff_adopt(&self, thread_id: &str) -> Result<(), ClientError> {
        self.request::<_, Value>(RPC_THREAD_HANDOFF_ADOPT, &json!({ "threadId": thread_id }))
            .await
            .map(drop)
    }
}
