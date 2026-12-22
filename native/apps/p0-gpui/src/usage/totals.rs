//! Cost and token totals of one usage summary, as the web's `usageMerge`, `usageFormat` and
//! `usageProviders` derive them.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Local, NaiveDate, SecondsFormat, TimeZone, Utc};
use p0_protocol::{
    USAGE_CONTRACT_VERSION, USAGE_MERGE_COMPATIBLE_SINCE, UsageScanSource, UsageSourceFingerprint,
    UsageSummary, UsageSummaryInput, UsageTokenTotals,
};

/// The web's `PROVIDER_PRESENTATION`, in its order.
pub(crate) struct UsageProvider {
    pub kind: &'static str,
    pub label: &'static str,
    pub driver: &'static str,
    pub color: ProviderColor,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum ProviderColor {
    Rgb(u32),
    /// The foreground at this opacity.
    Ink(f32),
}

use ProviderColor::{Ink, Rgb};

pub(crate) const PROVIDERS: [UsageProvider; 8] = [
    UsageProvider {
        kind: "codex",
        label: "Codex",
        driver: "codex",
        color: Ink(1.0),
    },
    UsageProvider {
        kind: "claude",
        label: "Claude Code",
        driver: "claudeAgent",
        color: Rgb(0xd97757),
    },
    UsageProvider {
        kind: "grok",
        label: "Grok Build (legacy ACP)",
        driver: "grok",
        color: Ink(0.72),
    },
    UsageProvider {
        kind: "cursor",
        label: "Grok Build",
        driver: "cursor",
        color: Rgb(0x8b8b8b),
    },
    UsageProvider {
        kind: "opencode",
        label: "OpenCode",
        driver: "opencode",
        color: Rgb(0x5b9bbd),
    },
    UsageProvider {
        kind: "antigravity",
        label: "Antigravity",
        driver: "antigravity",
        color: Rgb(0x8c7bd1),
    },
    UsageProvider {
        kind: "pi",
        label: "Pi",
        driver: "pi",
        color: Rgb(0x4d9f8a),
    },
    UsageProvider {
        kind: "muse",
        label: "Muse Code",
        driver: "muse",
        color: Rgb(0x0866ff),
    },
];

pub(crate) fn provider_index(kind: &str) -> Option<usize> {
    PROVIDERS.iter().position(|p| p.kind == kind)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(from = "Vec<String>", into = "Vec<String>")]
pub(crate) struct ProviderFilter {
    pub hidden: [bool; PROVIDERS.len()],
}

// Store stable provider names so reordering the menu cannot hide a different provider.
impl From<Vec<String>> for ProviderFilter {
    fn from(names: Vec<String>) -> Self {
        let mut filter = Self::default();
        for name in names {
            if let Some(ix) = provider_index(&name) {
                filter.hidden[ix] = true;
            }
        }
        filter
    }
}

impl From<ProviderFilter> for Vec<String> {
    fn from(filter: ProviderFilter) -> Self {
        PROVIDERS
            .iter()
            .filter(|p| !filter.includes(p.kind))
            .map(|p| p.kind.to_owned())
            .collect()
    }
}

impl ProviderFilter {
    pub fn includes(&self, kind: &str) -> bool {
        provider_index(kind).is_none_or(|ix| !self.hidden[ix])
    }

    pub fn includes_driver(&self, driver: &str) -> bool {
        PROVIDERS
            .iter()
            .position(|p| p.driver == driver)
            .is_none_or(|ix| !self.hidden[ix])
    }

    pub fn all(&self) -> bool {
        !self.hidden.contains(&true)
    }

    pub fn toggle(&mut self, index: Option<usize>) {
        if let Some(ix) = index {
            self.hidden[ix] = !self.hidden[ix];
        } else {
            let all = self.all();
            self.hidden.fill(all);
        }
    }
}

/// The web's `WINDOW_OPTIONS`.
pub(crate) const PERIODS: [(u16, &str); 5] = [
    (1, "Past 24h"),
    (7, "7 days"),
    (30, "30 days"),
    (90, "90 days"),
    (365, "365 days"),
];

pub(crate) const DEFAULT_PERIOD: u16 = 30;

/// Cost or processed tokens, the two charted metrics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Metric {
    Cost,
    Tokens,
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Amount {
    pub cost_usd: f64,
    pub tokens: f64,
}

impl Amount {
    fn add(&mut self, cost_usd: f64, tokens: f64) {
        self.cost_usd += cost_usd;
        self.tokens += tokens;
    }

    pub fn of(&self, metric: Metric) -> f64 {
        match metric {
            Metric::Cost => self.cost_usd,
            Metric::Tokens => self.tokens,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ProviderTotals {
    pub amount: Amount,
    pub sessions: u64,
    pub cost_share: f64,
    pub token_share: f64,
}

#[derive(Debug, Clone)]
pub(crate) struct ModelTotals {
    pub provider: usize,
    pub model: String,
    /// OpenCode's routing, by upstream provider id.
    pub upstream: Vec<String>,
    pub amount: Amount,
    pub records: u64,
    pub unpriced_records: u64,
    pub cost_share: f64,
    pub token_share: f64,
}

impl ModelTotals {
    /// Every record lacked rates, so the cost is unknown rather than zero.
    pub fn cost_unknown(&self) -> bool {
        self.records > 0 && self.unpriced_records >= self.records
    }

    /// `modelShare`: an unknown cost has no cost share.
    pub fn share(&self, metric: Metric) -> Option<f64> {
        match metric {
            Metric::Tokens => Some(self.token_share),
            Metric::Cost => (!self.cost_unknown()).then_some(self.cost_share),
        }
    }
}

/// One day, or one hour of the past 24 hours.
#[derive(Debug, Clone, Default)]
pub(crate) struct PeriodTotals {
    pub amount: Amount,
    pub by_provider: [Amount; PROVIDERS.len()],
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct CategoryCost {
    pub input: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub output: f64,
    pub unsplit: f64,
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct SpeedCost {
    pub standard: f64,
    pub fast: f64,
    pub ultrafast: f64,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Merged {
    pub amount: Amount,
    pub tokens: UsageTokenTotals,
    pub sessions: u64,
    pub providers: [ProviderTotals; PROVIDERS.len()],
    pub models: Vec<ModelTotals>,
    /// Keyed by day (`YYYY-MM-DD`) or by hour start, as the summary names them.
    pub daily: HashMap<String, PeriodTotals>,
    pub hourly: HashMap<String, PeriodTotals>,
    pub unpriced_share: f64,
    pub cache_savings_usd: f64,
    pub category_cost: CategoryCost,
    pub speed_cost: SpeedCost,
}

impl Merged {
    /// `providersWithUsage`, in the web's order.
    pub fn active_providers(&self) -> Vec<usize> {
        (0..PROVIDERS.len())
            .filter(|&ix| {
                let a = self.providers[ix].amount;
                a.tokens > 0.0 || a.cost_usd > 0.0
            })
            .collect()
    }
}

/// The server speaks a summary this client cannot merge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ContractMismatch {
    ServerBehind,
    ClientBehind,
}

fn fingerprint_key(f: &UsageSourceFingerprint) -> String {
    [
        f.host_id.as_str(),
        f.provider.as_str(),
        f.resolved_home_path.as_str(),
        f.volume_id.as_str(),
    ]
    .join(" ")
}

/// `sourceIdentity`: one directory when the legacy key or the `physicalSourceId` matches.
fn source_keys(sources: &[&UsageScanSource]) -> Vec<String> {
    fn find(parent: &mut HashMap<String, String>, key: &str) -> String {
        match parent.get(key).cloned() {
            Some(next) if next != key => {
                let root = find(parent, &next);
                parent.insert(key.to_owned(), root.clone());
                root
            }
            _ => key.to_owned(),
        }
    }
    let mut parent = HashMap::new();
    for source in sources {
        let f = &source.fingerprint;
        let Some(physical) = &f.physical_source_id else {
            continue;
        };
        let legacy = find(&mut parent, &fingerprint_key(f));
        let physical = find(&mut parent, &format!("\0{}\0{physical}", f.provider));
        if legacy != physical {
            parent.insert(legacy, physical);
        }
    }
    sources
        .iter()
        .map(|s| find(&mut parent, &fingerprint_key(&s.fingerprint)))
        .collect()
}

/// `mergeUsage` for one environment: each directory counts once, its best reading winning.
pub(super) fn merge(
    summary: &UsageSummary,
    filter: ProviderFilter,
) -> Result<Merged, ContractMismatch> {
    let version = summary.contract_version;
    if version < USAGE_MERGE_COMPATIBLE_SINCE {
        return Err(ContractMismatch::ServerBehind);
    }
    if version > USAGE_CONTRACT_VERSION {
        return Err(ContractMismatch::ClientBehind);
    }

    let keys = source_keys(&summary.sources.iter().collect::<Vec<_>>());
    let mut owner: HashMap<&str, usize> = HashMap::new();
    for status in ["ok", "partial", "failed"] {
        for (ix, source) in summary.sources.iter().enumerate() {
            if source.status == status {
                owner.entry(keys[ix].as_str()).or_insert(ix);
            }
        }
    }
    let mut owned_providers = HashSet::new();
    let mut owned_sources = HashSet::new();
    let mut merged = Merged::default();
    for (ix, source) in summary.sources.iter().enumerate() {
        if source.status == "missing" || owner.get(keys[ix].as_str()) != Some(&ix) {
            continue;
        }
        let provider = source.fingerprint.provider.as_str();
        if !filter.includes(provider) {
            continue;
        }
        owned_providers.insert(provider);
        owned_sources.insert((provider, source.fingerprint.resolved_home_path.as_str()));
        merged.sessions += source.distinct_sessions;
        if let Some(p) = provider_index(provider) {
            merged.providers[p].sessions += source.distinct_sessions;
        }
    }

    let mut records = 0u64;
    let mut unpriced_records = 0u64;
    let mut models: HashMap<(usize, &str), ModelTotals> = HashMap::new();
    let mut category = CategoryCost::default();
    let mut speed = SpeedCost::default();
    for bucket in &summary.buckets {
        let Some(provider) = provider_index(&bucket.provider) else {
            continue;
        };
        let owned = match &bucket.source_path {
            None => owned_providers.contains(bucket.provider.as_str()),
            Some(path) => owned_sources.contains(&(bucket.provider.as_str(), path.as_str())),
        };
        if !owned {
            continue;
        }
        let tokens = bucket.totals.processed() as f64;
        let cost = bucket.cost_usd;
        merged.amount.add(cost, tokens);
        merged.cache_savings_usd += bucket.cache_savings_usd;
        let t = &mut merged.tokens;
        t.uncached_input_tokens += bucket.totals.uncached_input_tokens;
        t.cached_input_tokens += bucket.totals.cached_input_tokens;
        t.cache_creation_tokens += bucket.totals.cache_creation_tokens;
        t.output_tokens += bucket.totals.output_tokens;
        t.reasoning_tokens += bucket.totals.reasoning_tokens;
        records += bucket.records;
        unpriced_records += bucket.unpriced_records;
        if let Some(c) = &bucket.category_cost_usd {
            category.input += c.input;
            category.cache_read += c.cache_read;
            category.cache_write += c.cache_write;
            category.output += c.output;
        }
        speed.fast += bucket.fast_cost_usd.unwrap_or(0.0);
        speed.ultrafast += bucket.ultrafast_cost_usd.unwrap_or(0.0);
        merged.providers[provider].amount.add(cost, tokens);

        let model = models
            .entry((provider, bucket.model.as_str()))
            .or_insert_with(|| ModelTotals {
                provider,
                model: bucket.model.clone(),
                upstream: Vec::new(),
                amount: Amount::default(),
                records: 0,
                unpriced_records: 0,
                cost_share: 0.0,
                token_share: 0.0,
            });
        model.amount.add(cost, tokens);
        model.records += bucket.records;
        model.unpriced_records += bucket.unpriced_records;
        for upstream in bucket.upstream_providers.iter().flatten() {
            if let Some(id) = &upstream.provider_id
                && !model.upstream.contains(id)
            {
                model.upstream.push(id.clone());
            }
        }

        let add_period = |period: &mut PeriodTotals| {
            period.amount.add(cost, tokens);
            period.by_provider[provider].add(cost, tokens);
        };
        add_period(merged.daily.entry(bucket.day.clone()).or_default());
        if let Some(hour) = &bucket.hour_start {
            add_period(merged.hourly.entry(hour.clone()).or_default());
        }
    }

    let (cost, tokens) = (merged.amount.cost_usd, merged.amount.tokens);
    let share = |part: f64, whole: f64| if whole == 0.0 { 0.0 } else { part / whole };
    for p in &mut merged.providers {
        p.cost_share = share(p.amount.cost_usd, cost);
        p.token_share = share(p.amount.tokens, tokens);
    }
    let mut models: Vec<ModelTotals> = models.into_values().collect();
    for m in &mut models {
        m.cost_share = share(m.amount.cost_usd, cost);
        m.token_share = share(m.amount.tokens, tokens);
        m.upstream.sort();
    }
    models.sort_by(|a, b| {
        b.amount
            .cost_usd
            .total_cmp(&a.amount.cost_usd)
            .then(b.amount.tokens.total_cmp(&a.amount.tokens))
            .then_with(|| (a.provider, &a.model).cmp(&(b.provider, &b.model)))
    });
    merged.models = models;
    merged.unpriced_share = share(unpriced_records as f64, records as f64);
    category.unsplit =
        (cost - category.input - category.cache_read - category.cache_write - category.output)
            .max(0.0);
    merged.category_cost = category;
    speed.standard = (cost - speed.fast - speed.ultrafast).max(0.0);
    merged.speed_cost = speed;
    Ok(merged)
}

/// `rankProvidersByMetric`.
pub(crate) fn rank_providers(merged: &Merged, providers: &[usize], metric: Metric) -> Vec<usize> {
    let mut ranked = providers.to_vec();
    ranked.sort_by(|&a, &b| {
        merged.providers[b]
            .amount
            .of(metric)
            .total_cmp(&merged.providers[a].amount.of(metric))
    });
    ranked
}

/// `sortModelsByTokens`.
pub(crate) fn sort_models_by_tokens(models: &mut [ModelTotals]) {
    models.sort_by(|a, b| {
        b.amount
            .tokens
            .total_cmp(&a.amount.tokens)
            .then(b.amount.cost_usd.total_cmp(&a.amount.cost_usd))
    });
}

pub(crate) fn malformed_warning(count: u64) -> String {
    format!(
        "{count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete."
    )
}

/// `usageSourceMessages`: what a partial or failed read said, once each.
pub(crate) fn source_messages(sources: &[&UsageScanSource]) -> Vec<String> {
    let keys = source_keys(sources);
    let mut messages: Vec<String> = Vec::new();
    let mut malformed: HashMap<&str, u64> = HashMap::new();
    for (ix, source) in sources.iter().enumerate() {
        let reported = matches!(source.status.as_str(), "partial" | "failed")
            || source.fingerprint.provider == "cursor"
            || (source.status == "missing" && source.malformed_records > 0);
        if !reported {
            continue;
        }
        let mut message = source.message.clone();
        if source.malformed_records > 0 {
            let count = malformed.entry(keys[ix].as_str()).or_default();
            *count = (*count).max(source.malformed_records);
            let warning = malformed_warning(source.malformed_records);
            if let Some(text) = &message
                && let Some(rest) = text.strip_suffix(&warning)
            {
                message = Some(rest.trim().to_owned());
            }
        }
        if let Some(text) = message.filter(|t| !t.is_empty())
            && !messages.contains(&text)
        {
            messages.push(text);
        }
    }
    let total: u64 = malformed.values().sum();
    if total > 0 {
        let text = malformed_warning(total);
        if !messages.contains(&text) {
            messages.push(text);
        }
    }
    messages
}

/// The system's IANA zone, which the server buckets by. `None` falls back to UTC throughout.
fn system_time_zone() -> Option<String> {
    // `Area/City` or `UTC`, from a bare name or a path into the zoneinfo database.
    let zone = |raw: &str| {
        let raw = raw.trim().trim_start_matches(':');
        let name = raw.split_once("zoneinfo/").map_or(raw, |(_, name)| name);
        let valid =
            name == "UTC" || (name.contains('/') && !name.starts_with('/') && !name.contains(".."));
        valid.then(|| name.to_owned())
    };
    if let Some(name) = std::env::var("TZ").ok().as_deref().and_then(zone) {
        return Some(name);
    }
    #[cfg(unix)]
    {
        if let Some(name) = std::fs::read_link("/etc/localtime")
            .ok()
            .and_then(|target| zone(&target.to_string_lossy()))
        {
            return Some(name);
        }
        if let Some(name) = std::fs::read_to_string("/etc/timezone")
            .ok()
            .as_deref()
            .and_then(zone)
        {
            return Some(name);
        }
    }
    None
}

/// The days and hours a summary covers, in the zone it was asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Zone {
    Local,
    Utc,
}

impl Zone {
    pub fn date(self, at: DateTime<Utc>) -> NaiveDate {
        match self {
            Zone::Local => at.with_timezone(&Local).date_naive(),
            Zone::Utc => at.date_naive(),
        }
    }

    fn format(self, at: DateTime<Utc>, pattern: &str) -> String {
        match self {
            Zone::Local => at.with_timezone(&Local).format(pattern).to_string(),
            Zone::Utc => at.format(pattern).to_string(),
        }
    }

    /// `formatHourShort`: `3 PM` or `15:00`.
    pub fn hour(self, at: DateTime<Utc>, hour12: bool) -> String {
        self.format(at, if hour12 { "%-I %p" } else { "%H:00" })
    }

    /// `formatDateTimeShort`: `Jan 5, 3 PM`.
    pub fn date_hour(self, at: DateTime<Utc>, hour12: bool) -> String {
        format!("{}, {}", self.format(at, "%b %-d"), self.hour(at, hour12))
    }
}

/// `makeWindow`: whole calendar days ending today, or the past 24 hours to the minute.
pub(crate) fn make_window(days: u16, now: DateTime<Utc>) -> (UsageSummaryInput, Zone) {
    let (time_zone, zone) = match system_time_zone() {
        Some(name) => (name, Zone::Local),
        None => ("UTC".to_owned(), Zone::Utc),
    };
    let day = |date: NaiveDate| date.format("%Y-%m-%d").to_string();
    let input = if days == 1 {
        let until = Utc
            .timestamp_millis_opt(now.timestamp_millis().div_euclid(60_000) * 60_000)
            .single()
            .unwrap_or(now);
        let since = until - Duration::hours(24);
        UsageSummaryInput {
            since_day: day(zone.date(since)),
            until_day: day(zone.date(until)),
            time_zone,
            resolution: Some("hour".to_owned()),
            since_time: Some(since.to_rfc3339_opts(SecondsFormat::Millis, true)),
            until_time: Some(until.to_rfc3339_opts(SecondsFormat::Millis, true)),
            ..Default::default()
        }
    } else {
        let until = zone.date(now);
        let since = until - Duration::days(i64::from(days) - 1);
        UsageSummaryInput {
            since_day: day(since),
            until_day: day(until),
            time_zone,
            resolution: Some("day".to_owned()),
            ..Default::default()
        }
    };
    (input, zone)
}

pub(crate) fn parse_day(day: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()
}

pub(crate) fn parse_instant(at: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(at)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// `enumerateDays`.
pub(crate) fn enumerate_days(since: &str, until: &str) -> Vec<String> {
    let (Some(mut day), Some(end)) = (parse_day(since), parse_day(until)) else {
        return Vec::new();
    };
    let mut days = Vec::new();
    while day <= end {
        days.push(day.format("%Y-%m-%d").to_string());
        day += Duration::days(1);
    }
    days
}

/// `enumerateHourStarts`, spelled as the server spells hour starts.
pub(crate) fn enumerate_hours(since: &str, until: &str) -> Vec<DateTime<Utc>> {
    let (Some(mut at), Some(end)) = (parse_instant(since), parse_instant(until)) else {
        return Vec::new();
    };
    let mut hours = Vec::new();
    while at < end {
        hours.push(at);
        at += Duration::hours(1);
    }
    hours
}

/// `formatDayShort`: `Jan 5`, or `Jan 5, 2026` when the window spans years.
pub(crate) fn format_day(day: &str, with_year: bool) -> String {
    match parse_day(day) {
        Some(date) if with_year => date.format("%b %-d, %Y").to_string(),
        Some(date) => date.format("%b %-d").to_string(),
        None => day.to_owned(),
    }
}

pub(crate) fn days_span_years(since: &str, until: &str) -> bool {
    since.get(..4) != until.get(..4)
}

fn group_thousands(digits: &str) -> String {
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (ix, ch) in digits.chars().enumerate() {
        if ix > 0 && (digits.len() - ix).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// `formatUsd` in `en-US`: `$1,234.56`.
pub(crate) fn format_usd(value: f64) -> String {
    let cents = (value.abs() * 100.0).round() as u128;
    let sign = if value < 0.0 && cents > 0 { "-" } else { "" };
    format!(
        "{sign}${}.{:02}",
        group_thousands(&(cents / 100).to_string()),
        cents % 100
    )
}

/// `formatCount`.
pub(crate) fn format_count(value: f64) -> String {
    let rounded = value.round();
    let sign = if rounded < 0.0 { "-" } else { "" };
    format!(
        "{sign}{}",
        group_thousands(&(rounded.abs() as u128).to_string())
    )
}

fn trim_scaled(value: f64) -> String {
    let abs = value.abs();
    let digits: usize = if abs >= 100.0 {
        0
    } else if abs >= 10.0 {
        1
    } else {
        2
    };
    let fixed = format!("{value:.digits$}");
    match fixed.split_once('.') {
        Some((whole, fraction)) if fraction.chars().all(|c| c == '0') => whole.to_owned(),
        _ => fixed,
    }
}

/// `formatTokens`: `999`, `1.50K`, `12.3M`; the unit is picked after rounding.
pub(crate) fn format_tokens(value: f64) -> String {
    if value.round().abs() < 1e3 {
        return format_count(value);
    }
    const SUFFIXES: [&str; 4] = ["K", "M", "B", "T"];
    let mut scaled = value / 1e3;
    let mut unit = 0;
    while trim_scaled(scaled).parse::<f64>().unwrap_or(0.0).abs() >= 1e3
        && unit < SUFFIXES.len() - 1
    {
        scaled /= 1e3;
        unit += 1;
    }
    format!("{}{}", trim_scaled(scaled), SUFFIXES[unit])
}

/// `formatPercent` with one decimal: a nonzero share never reads 0%, a partial one never 100%.
pub(crate) fn format_percent(share: f64) -> String {
    let percent = share * 100.0;
    if percent > 0.0 && percent < 0.1 {
        return "<0.1%".to_owned();
    }
    if percent < 100.0 && percent > 99.9 {
        return ">99.9%".to_owned();
    }
    format!("{percent:.1}%")
}

/// `niceScale`: a rounded top and evenly spaced ticks from zero.
pub(crate) fn nice_scale(peak: f64, count: u32, min_step: f64) -> (f64, Vec<f64>) {
    if peak <= 0.0 {
        return (0.0, vec![0.0]);
    }
    let raw = peak / f64::from(count);
    let magnitude = 10f64.powf(raw.log10().floor());
    let normalized = raw / magnitude;
    let nice = if normalized > 5.0 {
        10.0
    } else if normalized > 2.0 {
        5.0
    } else if normalized > 1.0 {
        2.0
    } else {
        1.0
    };
    let step = (nice * magnitude).max(min_step);
    let max = (peak / step).ceil() * step;
    let mut ticks = Vec::new();
    let mut value = 0.0;
    while value <= max + step * 1e-6 {
        ticks.push(value);
        value += step;
    }
    (max, ticks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn summary(sources: serde_json::Value, buckets: serde_json::Value) -> UsageSummary {
        serde_json::from_value(json!({
            "contractVersion": 6, "readAt": "2026-01-02T00:00:00Z", "timeZone": "UTC",
            "sinceDay": "2026-01-01", "untilDay": "2026-01-02",
            "sources": sources, "buckets": buckets,
        }))
        .unwrap()
    }

    fn source(provider: &str, path: &str, status: &str, sessions: u64) -> serde_json::Value {
        json!({"fingerprint": {"hostId": "h", "provider": provider, "resolvedHomePath": path,
            "volumeId": path}, "status": status, "distinctSessions": sessions})
    }

    fn bucket(
        provider: &str,
        model: &str,
        day: &str,
        path: Option<&str>,
        cost: f64,
        output: u64,
    ) -> serde_json::Value {
        json!({"day": day, "provider": provider, "model": model, "sourcePath": path,
            "totals": {"uncachedInputTokens": 100, "cachedInputTokens": 0,
                "cacheCreationTokens": 0, "outputTokens": output, "reasoningTokens": 0},
            "costUsd": cost, "cacheSavingsUsd": 0, "costSource": "modelPriced",
            "records": 1, "unpricedRecords": 0, "sessions": 1})
    }

    #[test]
    fn a_missing_source_contributes_nothing_and_sessions_count_by_directory() {
        let merged = merge(
            &summary(
                json!([
                    source("codex", "/a", "ok", 3),
                    source("claude", "/b", "missing", 9),
                ]),
                json!([
                    bucket("codex", "gpt-5", "2026-01-01", Some("/a"), 1.0, 50),
                    bucket("codex", "gpt-5", "2026-01-02", None, 2.0, 50),
                    bucket("claude", "opus", "2026-01-01", Some("/b"), 5.0, 50),
                ]),
            ),
            ProviderFilter::default(),
        )
        .unwrap();
        assert_eq!(merged.amount.cost_usd, 3.0);
        assert_eq!(merged.amount.tokens, 300.0);
        assert_eq!(merged.sessions, 3);
        assert_eq!(merged.active_providers(), vec![0]);
        assert_eq!(merged.models.len(), 1);
        assert_eq!(merged.daily.len(), 2);
        assert_eq!(merged.category_cost.unsplit, 3.0);
    }

    #[test]
    fn filtering_recalculates_sessions_models_and_days_from_the_same_scan() {
        let scan = summary(
            json!([
                source("codex", "/a", "ok", 3),
                source("claude", "/b", "ok", 9)
            ]),
            json!([
                bucket("codex", "gpt-5", "2026-01-01", Some("/a"), 1.0, 50),
                bucket("claude", "opus", "2026-01-02", None, 5.0, 50),
            ]),
        );
        let mut filter = ProviderFilter::default();
        filter.toggle(Some(provider_index("claude").unwrap()));
        assert!(!filter.includes_driver("claudeAgent"));
        let visible = merge(&scan, filter).unwrap();
        assert_eq!(visible.sessions, 3);
        assert_eq!(visible.amount.cost_usd, 1.0);
        assert_eq!(visible.amount.tokens, 150.0);
        assert_eq!(visible.models.len(), 1);
        assert_eq!(visible.daily.len(), 1);
        assert_eq!(visible.providers[0].cost_share, 1.0);
        filter.toggle(None);
        assert_eq!(merge(&scan, filter).unwrap().amount.cost_usd, 6.0);
        filter.toggle(None);
        assert_eq!(merge(&scan, filter).unwrap().sessions, 0);
    }

    #[test]
    fn a_newer_contract_is_not_merged() {
        let mut s = summary(json!([]), json!([]));
        s.contract_version = 7;
        assert_eq!(
            merge(&s, ProviderFilter::default()).unwrap_err(),
            ContractMismatch::ClientBehind
        );
    }

    #[test]
    fn figures_read_as_the_web_writes_them() {
        assert_eq!(format_usd(1234.5), "$1,234.50");
        assert_eq!(format_usd(0.0), "$0.00");
        assert_eq!(format_tokens(999.0), "999");
        assert_eq!(format_tokens(1500.0), "1.50K");
        assert_eq!(format_tokens(999_999.0), "1M");
        assert_eq!(format_tokens(12_345_678.0), "12.3M");
        assert_eq!(format_percent(0.0004), "<0.1%");
        assert_eq!(format_percent(0.9996), ">99.9%");
        assert_eq!(format_percent(0.25), "25.0%");
        assert_eq!(format_count(12345.4), "12,345");
        assert_eq!(
            nice_scale(7.3, 4, 0.01),
            (8.0, vec![0.0, 2.0, 4.0, 6.0, 8.0])
        );
    }

    #[test]
    fn a_year_window_runs_365_calendar_days_through_today() {
        let now = Utc.with_ymd_and_hms(2026, 3, 10, 12, 0, 0).unwrap();
        let (window, zone) = make_window(365, now);
        let until = zone.date(now);
        assert_eq!(window.until_day, until.format("%Y-%m-%d").to_string());
        assert_eq!(
            enumerate_days(&window.since_day, &window.until_day).len(),
            365
        );
        let (day, _) = make_window(1, now);
        assert_eq!(day.resolution.as_deref(), Some("hour"));
        assert_eq!(day.until_time.as_deref(), Some("2026-03-10T12:00:00.000Z"));
        assert_eq!(
            enumerate_hours(
                day.since_time.as_deref().unwrap(),
                day.until_time.as_deref().unwrap()
            )
            .len(),
            24
        );
    }
}
