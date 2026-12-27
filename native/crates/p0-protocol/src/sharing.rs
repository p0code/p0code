//! Letting someone else in: the self-hosted relay, guest links, authorized clients and the codes
//! that approve an agent's sign-in.
//!
//! Mirrors `packages/contracts/src/{selfRelay,guestShare,auth}.ts`.

use serde::{Deserialize, Serialize};

use crate::orchestration::ThreadGuestShare;

pub const RPC_RELAY_STATUS: &str = "relay.status";
pub const RPC_RELAY_LINK: &str = "relay.link";
pub const RPC_RELAY_UNLINK: &str = "relay.unlink";
pub const RPC_GUEST_SHARE_CREATE: &str = "guestShare.create";
pub const RPC_SUBSCRIBE_AUTH_ACCESS: &str = "subscribeAuthAccess";

/// These have no RPC: they are HTTP routes (`EnvironmentAuthHttpApi`).
pub const HTTP_PAIRING_TOKEN: &str = "/api/auth/pairing-token";
pub const HTTP_REVOKE_PAIRING_LINK: &str = "/api/auth/pairing-links/revoke";
pub const HTTP_REVOKE_CLIENT: &str = "/api/auth/clients/revoke";
pub const HTTP_REVOKE_OTHER_CLIENTS: &str = "/api/auth/clients/revoke-others";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SelfRelayStatus {
    /// Where an account can be made, when the relay asked about allows signing up.
    pub signup_url: Option<String>,
    pub slug: Option<String>,
    pub linked: bool,
    pub connected: bool,
    pub relay_url: Option<String>,
    /// Where this server can be reached from outside, from the relay or set by hand.
    pub public_origin: Option<String>,
    /// `unlinked`, `pending`, `ready` or `error`.
    pub certificate: String,
    pub behind_proxy: Option<bool>,
    pub tls_mode_changed: bool,
    pub problem: Option<String>,
    pub caa_records: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuestShareCreateResult {
    pub url: String,
    pub share: ThreadGuestShare,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AuthClientMetadata {
    pub label: Option<String>,
    pub ip_address: Option<String>,
    /// `desktop`, `mobile`, `tablet`, `bot` or `unknown`.
    pub device_type: String,
    pub os: Option<String>,
    pub browser: Option<String>,
}

/// A signed-in client of this server: a browser, a phone, an agent or a linked environment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthClientSession {
    pub session_id: String,
    pub subject: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub client: AuthClientMetadata,
    #[serde(default)]
    pub expires_at: String,
    #[serde(default)]
    pub last_connected_at: Option<String>,
    #[serde(default)]
    pub connected: bool,
    /// The session this request came from.
    #[serde(default)]
    pub current: bool,
}

/// A pairing credential nobody has used yet. The credential itself is never listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthPairingLink {
    pub id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub expires_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AuthAccessSnapshot {
    pub pairing_links: Vec<AuthPairingLink>,
    pub client_sessions: Vec<AuthClientSession>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemovedPairingLink {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemovedClient {
    #[serde(rename = "sessionId")]
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AuthAccessEvent {
    Snapshot {
        payload: AuthAccessSnapshot,
    },
    PairingLinkUpserted {
        payload: AuthPairingLink,
    },
    PairingLinkRemoved {
        payload: RemovedPairingLink,
    },
    ClientUpserted {
        payload: AuthClientSession,
    },
    ClientRemoved {
        payload: RemovedClient,
    },
    #[serde(other)]
    Unknown,
}

impl AuthAccessSnapshot {
    pub fn apply(&mut self, event: AuthAccessEvent) {
        match event {
            AuthAccessEvent::Snapshot { payload } => *self = payload,
            AuthAccessEvent::PairingLinkUpserted { payload } => {
                match self.pairing_links.iter_mut().find(|l| l.id == payload.id) {
                    Some(link) => *link = payload,
                    None => self.pairing_links.insert(0, payload),
                }
            }
            AuthAccessEvent::PairingLinkRemoved { payload } => {
                self.pairing_links.retain(|l| l.id != payload.id);
            }
            AuthAccessEvent::ClientUpserted { payload } => {
                match self
                    .client_sessions
                    .iter_mut()
                    .find(|c| c.session_id == payload.session_id)
                {
                    // `current` is about this socket, which the change does not know.
                    Some(session) => {
                        let current = session.current;
                        *session = AuthClientSession { current, ..payload };
                    }
                    None => self.client_sessions.push(payload),
                }
            }
            AuthAccessEvent::ClientRemoved { payload } => {
                self.client_sessions
                    .retain(|c| c.session_id != payload.session_id);
            }
            AuthAccessEvent::Unknown => {}
        }
    }
}

/// `AuthPairingCredentialResult`: a code that is shown once.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCredential {
    pub id: String,
    pub credential: String,
    pub expires_at: String,
    /// Set when the code approves one agent sign-in at this level.
    #[serde(default)]
    pub access: Option<String>,
}

impl std::fmt::Debug for PairingCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairingCredential")
            .field("id", &self.id)
            .field("expires_at", &self.expires_at)
            .field("access", &self.access)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn client(id: &str, current: bool) -> serde_json::Value {
        json!({
            "sessionId": id, "subject": "s", "scopes": ["orchestration:read"],
            "method": "bearer-access-token", "client": { "label": "Claude", "deviceType": "bot" },
            "issuedAt": "2026-01-01T00:00:00.000Z", "expiresAt": "2026-02-01T00:00:00.000Z",
            "lastConnectedAt": null, "connected": false, "current": current,
        })
    }

    #[test]
    fn the_access_stream_keeps_the_list_and_which_session_is_this_one() {
        let event = |value| serde_json::from_value::<AuthAccessEvent>(value).unwrap();
        let mut access = AuthAccessSnapshot::default();
        access.apply(event(json!({
            "version": 1, "revision": 1, "type": "snapshot",
            "payload": { "pairingLinks": [], "clientSessions": [client("me", true)] },
        })));
        access.apply(event(json!({
            "version": 1, "revision": 2, "type": "clientUpserted", "payload": client("agent", false),
        })));
        let mut connected = client("me", false);
        connected["connected"] = json!(true);
        access.apply(event(json!({
            "version": 1, "revision": 3, "type": "clientUpserted", "payload": connected,
        })));
        assert_eq!(access.client_sessions.len(), 2);
        assert!(access.client_sessions[0].current && access.client_sessions[0].connected);

        access.apply(event(json!({
            "version": 1, "revision": 4, "type": "clientRemoved", "payload": { "sessionId": "agent" },
        })));
        access.apply(event(
            json!({ "version": 1, "revision": 5, "type": "later", "payload": 1 }),
        ));
        assert_eq!(access.client_sessions.len(), 1);
    }

    #[test]
    fn a_status_from_a_server_with_fewer_fields_still_reads() {
        let status: SelfRelayStatus = serde_json::from_value(json!({
            "linked": false, "connected": false, "relayUrl": null, "publicOrigin": null,
            "certificate": "unlinked", "ports": [],
        }))
        .unwrap();
        assert_eq!(status.certificate, "unlinked");
        assert!(status.caa_records.is_empty() && status.signup_url.is_none());
    }

    #[test]
    fn a_code_is_not_printed() {
        let code = PairingCredential {
            id: "1".to_owned(),
            credential: "AUTO-SECRETSECRET".to_owned(),
            expires_at: String::new(),
            access: Some("auto".to_owned()),
        };
        assert!(!format!("{code:?}").contains("SECRET"));
    }
}
