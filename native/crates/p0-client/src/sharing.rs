//! Calls for letting someone else in: the self-hosted relay, guest links, authorized clients and
//! agent sign-in codes.

use p0_protocol::{
    AuthAccessEvent, GuestShareCreateResult, HTTP_PAIRING_TOKEN, HTTP_REVOKE_CLIENT,
    HTTP_REVOKE_OTHER_CLIENTS, HTTP_REVOKE_PAIRING_LINK, PairingCredential, RPC_GUEST_SHARE_CREATE,
    RPC_RELAY_LINK, RPC_RELAY_STATUS, RPC_RELAY_UNLINK, RPC_SUBSCRIBE_AUTH_ACCESS, SelfRelayStatus,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use zeroize::{Zeroize as _, Zeroizing};

use crate::error::ClientError;
use crate::ws::{RpcClient, Subscription};

/// The label the web gives an approval code, so the server's log reads the same.
const APPROVAL_CODE_LABEL: &str = "App sign-in";

/// How the relay is asked to take this server. The secrets are wiped when dropped.
pub enum RelayCredential {
    Account {
        username: String,
        password: Zeroizing<String>,
    },
    /// A one-time enrollment token the relay's operator made.
    Token(Zeroizing<String>),
}

#[derive(Debug, PartialEq, Eq)]
pub struct SettingsPermissions {
    pub manage_providers: bool,
    pub write_settings: bool,
}

impl SettingsPermissions {
    // Match sessionGrantsScope: permissions are authoritative, and only legacy
    // servers let orchestration:operate stand in for the two narrower scopes.
    fn from_session(session: &Value) -> Self {
        let grants = |scope: &str| {
            if session["authenticated"] != true {
                return false;
            }
            if let Some(permissions) = session.get("permissions") {
                return permissions
                    .as_array()
                    .is_some_and(|scopes| scopes.iter().any(|s| s == scope));
            }
            session["scopes"].as_array().is_some_and(|scopes| {
                scopes.iter().any(|s| s == scope)
                    || (session["auth"].get("serverUpdateScope").is_none()
                        && scopes.iter().any(|s| s == "orchestration:operate"))
            })
        };
        Self {
            manage_providers: grants("providers:manage"),
            write_settings: grants("settings:write"),
        }
    }
}

impl RpcClient {
    /// `relay_url` asks an unlinked server whether that relay offers sign-up.
    pub async fn relay_status(
        &self,
        relay_url: Option<&str>,
    ) -> Result<SelfRelayStatus, ClientError> {
        let input = match relay_url {
            Some(url) => json!({ "relayUrl": url }),
            None => json!({}),
        };
        self.request(RPC_RELAY_STATUS, &input).await
    }

    /// The serialized request holds the secret until the socket has sent it.
    pub async fn relay_link(
        &self,
        relay_url: &str,
        credential: &RelayCredential,
    ) -> Result<SelfRelayStatus, ClientError> {
        let mut input = match credential {
            RelayCredential::Account { username, password } => json!({
                "relayUrl": relay_url, "username": username, "password": password.as_str(),
            }),
            RelayCredential::Token(token) => {
                json!({ "relayUrl": relay_url, "token": token.as_str() })
            }
        };
        let result = self.request(RPC_RELAY_LINK, &input).await;
        for key in ["password", "token"] {
            if let Some(Value::String(mut secret)) = input.get_mut(key).map(Value::take) {
                secret.zeroize();
            }
        }
        result
    }

    pub async fn relay_unlink(&self) -> Result<(), ClientError> {
        self.request::<_, Value>(RPC_RELAY_UNLINK, &json!({}))
            .await
            .map(drop)
    }

    /// Opens a new guest link on the thread, which ends the one it had.
    pub async fn create_guest_share(
        &self,
        thread_id: &str,
    ) -> Result<GuestShareCreateResult, ClientError> {
        self.request(RPC_GUEST_SHARE_CREATE, &json!({ "threadId": thread_id }))
            .await
    }

    pub async fn subscribe_auth_access(
        &self,
    ) -> Result<Subscription<AuthAccessEvent>, ClientError> {
        self.subscribe(RPC_SUBSCRIBE_AUTH_ACCESS, &json!({})).await
    }

    /// A one-use code that approves one agent's sign-in at `access`, and only that.
    pub async fn create_mcp_approval_code(
        &self,
        access: &str,
    ) -> Result<PairingCredential, ClientError> {
        self.post_json(
            HTTP_PAIRING_TOKEN,
            &json!({ "label": APPROVAL_CODE_LABEL, "access": access }),
        )
        .await
    }

    /// A one-use code that lets another environment link to this one at `access`
    /// (`purpose: "peer-link"`), made with this client's own session here.
    pub async fn create_link_code(&self, access: &str) -> Result<PairingCredential, ClientError> {
        self.post_json(
            HTTP_PAIRING_TOKEN,
            &json!({ "label": "Linked environment", "access": access, "purpose": "peer-link" }),
        )
        .await
    }

    pub async fn revoke_client(&self, session_id: &str) -> Result<(), ClientError> {
        self.post_json::<Value>(HTTP_REVOKE_CLIENT, &json!({ "sessionId": session_id }))
            .await
            .map(drop)
    }

    pub async fn revoke_pairing_link(&self, id: &str) -> Result<(), ClientError> {
        self.post_json::<Value>(HTTP_REVOKE_PAIRING_LINK, &json!({ "id": id }))
            .await
            .map(drop)
    }

    /// Revokes every client but the one asking.
    pub async fn revoke_other_clients(&self) -> Result<(), ClientError> {
        self.post_json::<Value>(HTTP_REVOKE_OTHER_CLIENTS, &json!({}))
            .await
            .map(drop)
    }

    pub async fn settings_permissions(&self) -> Result<SettingsPermissions, ClientError> {
        if self.server_address().socket().is_some() {
            return Ok(SettingsPermissions {
                manage_providers: true,
                write_settings: true,
            });
        }
        let (server, bearer, timeout) = self.http_session();
        let client = server.client_builder().timeout(timeout).build()?;
        let mut request = client.get(server.http_url("/api/auth/session"));
        if let Some(token) = bearer {
            request = request.bearer_auth(token);
        }
        let session = request.send().await?.error_for_status()?.json().await?;
        Ok(SettingsPermissions::from_session(&session))
    }

    pub(crate) async fn post_json<R: DeserializeOwned>(
        &self,
        path: &str,
        body: &Value,
    ) -> Result<R, ClientError> {
        let (server, bearer, timeout) = self.http_session();
        let client = server.client_builder().timeout(timeout).build()?;
        let mut request = client.post(server.http_url(path)).json(body);
        if let Some(token) = bearer {
            request = request.bearer_auth(token);
        }
        let response = request.send().await?;
        let status = response.status();
        if !status.is_success() {
            let error = response.json::<Value>().await.ok();
            let message = error
                .as_ref()
                .and_then(|e| e["message"].as_str().or_else(|| e["reason"].as_str()))
                .map_or_else(|| format!("{path} answered {status}"), str::to_owned);
            return Err(ClientError::Rpc { message, error });
        }
        Ok(response.json().await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_permissions_override_legacy_scopes_for_usage_consent() {
        let mut session = json!({"authenticated":true,"scopes":["orchestration:operate"]});
        assert!(SettingsPermissions::from_session(&session).manage_providers);
        session["auth"] = json!({"serverUpdateScope":"environment:maintain"});
        assert!(!SettingsPermissions::from_session(&session).manage_providers);
        session["permissions"] = json!(["settings:write"]);
        assert_eq!(
            SettingsPermissions::from_session(&session),
            SettingsPermissions {
                manage_providers: false,
                write_settings: true
            }
        );
        session["permissions"] = json!(["providers:manage"]);
        assert!(SettingsPermissions::from_session(&session).manage_providers);
        session["authenticated"] = json!(false);
        assert!(!SettingsPermissions::from_session(&session).manage_providers);
    }
}
