//! Provider subscription limits. Mirrors `packages/contracts/src/providerUsageLimits.ts`.
//!
//! Entries this client cannot read are skipped, as the web's `ForwardCompatibleArray` does, so
//! one new shape never loses the whole server config.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub(crate) fn lenient_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    let values = Option::<Vec<Value>>::deserialize(deserializer)?.unwrap_or_default();
    Ok(values
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect())
}

pub(crate) fn lenient_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(value.and_then(|v| serde_json::from_value(v).ok()))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub id: String,
    /// `session`, `weekly`, `monthly` or `other`.
    pub kind: String,
    pub label: String,
    #[serde(default)]
    pub used_percent: f64,
    #[serde(default)]
    pub resets_at: Option<String>,
    #[serde(default)]
    pub window_duration_mins: Option<f64>,
    #[serde(default)]
    pub model_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetCredits {
    #[serde(default)]
    pub available_count: u64,
    #[serde(default)]
    pub next_expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExternalUsage {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageUnavailable {
    /// `unsupported` or `probeFailed`.
    pub reason: String,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimits {
    #[serde(default)]
    pub checked_at: String,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub windows: Vec<UsageWindow>,
    /// A $0 monthly spend cap has no percentage, so it is not a window.
    #[serde(default)]
    pub zero_spend_cap: Option<bool>,
    #[serde(default)]
    pub credential_fingerprint: Option<String>,
    #[serde(default, deserialize_with = "lenient_option")]
    pub reset_credits: Option<ResetCredits>,
    #[serde(default, deserialize_with = "lenient_option")]
    pub external_usage: Option<ExternalUsage>,
    #[serde(default, deserialize_with = "lenient_option")]
    pub unavailable: Option<UsageUnavailable>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitSourceAccount {
    pub id: String,
    pub driver: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub usage_limits: UsageLimits,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HttpQuotaAccount {
    pub id: String,
    pub label: String,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub windows: Vec<UsageWindow>,
}

/// One configured usage hub or quota endpoint, as `usageLimitSourcesUpdated` reports it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitSource {
    pub id: String,
    /// `cliproxy` or `http`.
    pub kind: String,
    pub label: String,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub accounts: Vec<UsageLimitSourceAccount>,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub quota_accounts: Vec<HttpQuotaAccount>,
    #[serde(default)]
    pub unread_providers: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UsageLimitSources {
    #[serde(default, deserialize_with = "lenient_vec")]
    pub sources: Vec<UsageLimitSource>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_unreadable_entry_is_skipped_not_fatal() {
        let update: UsageLimitSources = serde_json::from_value(json!({"sources": [
            {"id": "hub", "kind": "cliproxy", "label": "Hub", "checkedAt": "2026-01-01T00:00:00Z",
             "accounts": [
                {"id": "a", "driver": "codex", "usageLimits": {
                    "checkedAt": "2026-01-01T00:00:00Z",
                    "windows": [
                        {"id": "primary", "kind": "session", "label": "5h", "usedPercent": 40,
                         "windowDurationMins": 300},
                        {"unexpected": true},
                    ],
                    "resetCredits": "not an object",
                }},
                {"id": "b"},
             ]},
            {"label": "no id"},
        ]}))
        .unwrap();
        let [source] = &update.sources[..] else {
            panic!("one source: {update:?}");
        };
        let [account] = &source.accounts[..] else {
            panic!("one account: {source:?}");
        };
        assert_eq!(account.usage_limits.windows.len(), 1);
        assert_eq!(account.usage_limits.windows[0].used_percent, 40.0);
        assert_eq!(account.usage_limits.reset_credits, None);
    }
}
