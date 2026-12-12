//! Starting a project from a name (`projects.createNew`) and measuring the home folder
//! (`server.inspectStorage`).

use p0_protocol::{
    AgentStoragePurgeResult, ContextBreakdown, ProjectCreateNewResult, RPC_PROJECTS_CREATE_NEW,
    RPC_SERVER_INSPECT_STORAGE, RPC_SERVER_PURGE_AGENT_STORAGE, RPC_THREAD_CONTEXT_BREAKDOWN,
    StorageUsage,
};
use serde_json::json;

use crate::error::ClientError;
use crate::ws::RpcClient;

impl RpcClient {
    /// Makes a folder named `name` under the server's new-projects root, sets it up as a Git
    /// repository with a first commit, and adds it as a project.
    pub async fn project_create_new(
        &self,
        name: &str,
    ) -> Result<ProjectCreateNewResult, ClientError> {
        self.request(RPC_PROJECTS_CREATE_NEW, &json!({ "name": name }))
            .await
    }

    /// Measures the p0code home folder and what an agent-cache purge would free.
    pub async fn inspect_storage(&self) -> Result<StorageUsage, ClientError> {
        self.request(RPC_SERVER_INSPECT_STORAGE, &json!({})).await
    }

    /// Removes cached npm downloads and verified device tool installs, as measured in `plan`.
    pub async fn purge_agent_storage(
        &self,
        plan: &str,
    ) -> Result<AgentStoragePurgeResult, ClientError> {
        self.request(RPC_SERVER_PURGE_AGENT_STORAGE, &json!({ "plan": plan }))
            .await
    }

    /// What fills the thread's context window, as its agent counts it. Counting costs the agent
    /// a round of token counts, so ask only once someone opens the breakdown.
    pub async fn thread_context_breakdown(
        &self,
        thread_id: &str,
    ) -> Result<ContextBreakdown, ClientError> {
        self.request(
            RPC_THREAD_CONTEXT_BREAKDOWN,
            &json!({ "threadId": thread_id }),
        )
        .await
    }
}
