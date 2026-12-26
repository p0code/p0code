//! Provider subscription limits and usage totals. Mirrors
//! `packages/contracts/src/{providerUsageLimits,usage}.ts`.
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

/// [`lenient_vec`] for a list whose absence means something else than an empty one.
pub(crate) fn lenient_optional_vec<'de, D, T>(deserializer: D) -> Result<Option<Vec<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    #[derive(Deserialize)]
    #[serde(bound = "T: DeserializeOwned")]
    struct Entries<T>(#[serde(deserialize_with = "lenient_vec")] Vec<T>);

    Ok(Option::<Entries<T>>::deserialize(deserializer)?.map(|entries| entries.0))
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

/// Usage totals read from provider transcripts. Mirrors `packages/contracts/src/usage.ts`.
pub const RPC_SERVER_GET_USAGE_SUMMARY: &str = "server.getUsageSummary";
/// Bumped for incompatible `UsageSummary` changes.
pub const USAGE_CONTRACT_VERSION: u32 = 6;
/// The oldest summary version that still merges.
pub const USAGE_MERGE_COMPATIBLE_SINCE: u32 = 4;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryInput {
    pub since_day: String,
    pub until_day: String,
    /// An IANA zone; offsets fail across DST boundaries.
    pub time_zone: String,
    /// `day` or `hour`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub await_refresh: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provisional: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_stale_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_revision: Option<String>,
}

/// Reasoning is already part of output; input is uncached + cache reads + cache writes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTokenTotals {
    #[serde(default)]
    pub uncached_input_tokens: u64,
    #[serde(default)]
    pub cached_input_tokens: u64,
    #[serde(default)]
    pub cache_creation_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
}

impl UsageTokenTotals {
    pub fn processed(&self) -> u64 {
        self.uncached_input_tokens
            + self.cached_input_tokens
            + self.cache_creation_tokens
            + self.output_tokens
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageCategoryCost {
    #[serde(default)]
    pub input: f64,
    #[serde(default)]
    pub cache_read: f64,
    #[serde(default)]
    pub cache_write: f64,
    #[serde(default)]
    pub output: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageUpstreamProviderTotals {
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub records: u64,
    #[serde(default)]
    pub unpriced_records: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub day: String,
    #[serde(default)]
    pub hour_start: Option<String>,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub source_path: Option<String>,
    #[serde(default, deserialize_with = "lenient_option")]
    pub upstream_providers: Option<Vec<UsageUpstreamProviderTotals>>,
    pub totals: UsageTokenTotals,
    pub cost_usd: f64,
    #[serde(default)]
    pub cache_savings_usd: f64,
    #[serde(default, deserialize_with = "lenient_option")]
    pub category_cost_usd: Option<UsageCategoryCost>,
    #[serde(default)]
    pub fast_cost_usd: Option<f64>,
    #[serde(default)]
    pub ultrafast_cost_usd: Option<f64>,
    #[serde(default)]
    pub speed_premium_usd: Option<f64>,
    /// `providerReported`, `modelPriced` or `unpriced`.
    #[serde(default)]
    pub cost_source: String,
    #[serde(default)]
    pub records: u64,
    #[serde(default)]
    pub unpriced_records: u64,
    /// Absent from older servers; merges then estimate it from the unpriced record share.
    #[serde(default)]
    pub unpriced_tokens: Option<u64>,
    #[serde(default)]
    pub sessions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSourceFingerprint {
    pub host_id: String,
    pub provider: String,
    pub resolved_home_path: String,
    #[serde(default)]
    pub volume_id: String,
    /// One directory a Windows server reads natively and its WSL server through a mount.
    #[serde(default)]
    pub physical_source_id: Option<String>,
}

/// One transcript directory a usage scan read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageScanSource {
    pub fingerprint: UsageSourceFingerprint,
    /// `ok`, `missing`, `partial` or `failed`.
    pub status: String,
    #[serde(default)]
    pub malformed_records: u64,
    #[serde(default)]
    pub distinct_sessions: u64,
    #[serde(default)]
    pub message: Option<String>,
    /// A cached answer while a scan runs; ask again with `awaitRefresh` for fresh data.
    #[serde(default)]
    pub refreshing: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageAccessRequest {
    pub instance_id: String,
    pub driver: String,
    pub provider: String,
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub contract_version: u32,
    #[serde(default)]
    pub read_at: String,
    #[serde(default)]
    pub time_zone: String,
    pub since_day: String,
    pub until_day: String,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub buckets: Vec<UsageBucket>,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub sources: Vec<UsageScanSource>,
    #[serde(default, deserialize_with = "lenient_optional_vec")]
    pub access_requests: Option<Vec<UsageAccessRequest>>,
    /// Digest of the buckets, for a conditional `ifRevision` read.
    #[serde(default)]
    pub revision: Option<String>,
    /// `ifRevision` matched: `buckets` is empty and the caller keeps the ones it has.
    #[serde(default)]
    pub not_modified: Option<bool>,
}

impl UsageSummary {
    /// No source is still answering from a cached scan.
    pub fn settled(&self) -> bool {
        !self.sources.iter().any(|s| s.refreshing == Some(true))
    }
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

    #[test]
    fn a_usage_summary_skips_a_bucket_it_cannot_read() {
        let summary: UsageSummary = serde_json::from_value(json!({
            "contractVersion": 6, "readAt": "2026-01-02T00:00:00Z", "timeZone": "UTC",
            "sinceDay": "2026-01-01", "untilDay": "2026-01-02",
            "buckets": [
                {"day": "2026-01-01", "provider": "codex", "model": "gpt-5",
                 "totals": {"uncachedInputTokens": 10, "cachedInputTokens": 5,
                            "cacheCreationTokens": 0, "outputTokens": 3, "reasoningTokens": 1},
                 "costUsd": 0.5, "cacheSavingsUsd": 0, "costSource": "modelPriced",
                 "records": 2, "unpricedRecords": 0, "sessions": 1},
                {"day": "2026-01-01"},
            ],
            "sources": [{"fingerprint": {"hostId": "h", "provider": "codex",
                "resolvedHomePath": "/h", "volumeId": "1"}, "status": "ok",
                "scannedFiles": 1, "skippedFiles": 0, "malformedRecords": 0,
                "distinctSessions": 1, "message": null, "refreshing": true}],
            "pricing": {"status": "fresh", "source": "x", "fetchedAt": null, "knownModels": 1},
            "scanDurationMs": 3,
        }))
        .unwrap();
        assert_eq!(summary.buckets.len(), 1);
        assert_eq!(summary.buckets[0].totals.processed(), 18);
        assert!(!summary.settled());
    }

    #[test]
    fn an_optional_list_keeps_its_readable_entries_and_its_absence() {
        let read = |mut summary: Value| {
            summary["contractVersion"] = json!(1);
            summary["sinceDay"] = json!("2026-01-01");
            summary["untilDay"] = json!("2026-01-02");
            serde_json::from_value::<UsageSummary>(summary)
                .unwrap()
                .access_requests
        };
        let requests = read(json!({"accessRequests": [
            {"instanceId": "a", "driver": "codex", "provider": "Codex"},
            {"newer": true},
        ]}));
        assert_eq!(requests.unwrap().len(), 1);
        assert_eq!(read(json!({})), None);
    }
}
