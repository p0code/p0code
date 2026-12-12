//! Installing and updating plugins (`plugins.install` and friends).

use p0_protocol::{
    PluginInstallationResult, PluginsInstalledList, RPC_PLUGINS_CONSENT, RPC_PLUGINS_INSTALL,
    RPC_PLUGINS_INSTALLED_LIST, RPC_PLUGINS_REMOVE, RPC_PLUGINS_ROLLBACK, RPC_PLUGINS_SHOP_UPDATE,
    RPC_PLUGINS_UPDATE,
};
use serde_json::json;

use crate::error::ClientError;
use crate::ws::{BUILD_TIMEOUT, RpcClient};

impl RpcClient {
    pub async fn plugins_installed_list(&self) -> Result<PluginsInstalledList, ClientError> {
        self.request(RPC_PLUGINS_INSTALLED_LIST, &json!({})).await
    }

    /// Stages a plugin from a GitHub address, or from a path on the server's own disk. It does
    /// not run until `plugins_consent` activates it.
    pub async fn plugins_install(
        &self,
        source: &str,
    ) -> Result<PluginInstallationResult, ClientError> {
        self.request_with_timeout(
            RPC_PLUGINS_INSTALL,
            &json!({ "source": source }),
            BUILD_TIMEOUT,
        )
        .await
    }

    /// Fetches a newer version from `source`, or from where the plugin came from.
    pub async fn plugins_update(
        &self,
        id: &str,
        source: Option<&str>,
    ) -> Result<PluginInstallationResult, ClientError> {
        let mut input = json!({ "id": id });
        if let Some(source) = source {
            input["source"] = json!(source);
        }
        self.request_with_timeout(RPC_PLUGINS_UPDATE, &input, BUILD_TIMEOUT)
            .await
    }

    pub async fn plugins_shop_update(
        &self,
        id: &str,
    ) -> Result<PluginInstallationResult, ClientError> {
        self.request_with_timeout(RPC_PLUGINS_SHOP_UPDATE, &json!({ "id": id }), BUILD_TIMEOUT)
            .await
    }

    pub async fn plugins_consent(
        &self,
        id: &str,
        version: &str,
        capabilities: &[String],
    ) -> Result<PluginInstallationResult, ClientError> {
        self.request(
            RPC_PLUGINS_CONSENT,
            &json!({ "id": id, "version": version, "capabilities": capabilities }),
        )
        .await
    }

    pub async fn plugins_rollback(
        &self,
        id: &str,
    ) -> Result<PluginInstallationResult, ClientError> {
        self.request(RPC_PLUGINS_ROLLBACK, &json!({ "id": id }))
            .await
    }

    pub async fn plugins_remove(
        &self,
        id: &str,
        purge_data: bool,
    ) -> Result<PluginInstallationResult, ClientError> {
        self.request(
            RPC_PLUGINS_REMOVE,
            &json!({ "id": id, "purgeData": purge_data }),
        )
        .await
    }
}
