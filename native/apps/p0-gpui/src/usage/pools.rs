//! The web's pooled limits (`packages/shared/src/usageLimits.ts`) for the one environment the
//! native client talks to: reports of one account are merged, accounts pool by driver, and each
//! pool window averages its members.

use std::collections::{HashMap, HashSet};

use p0_protocol::{ServerProvider, UsageLimitSource, UsageLimits, UsageWindow};

const MINUTE: f64 = 60_000.0;

pub(crate) fn millis(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|at| at.timestamp_millis())
}

fn checked_at(limits: &UsageLimits) -> i64 {
    millis(&limits.checked_at).unwrap_or(0)
}

/// Why an account has no bars, as the web words it.
pub(crate) fn limits_notice(limits: &UsageLimits) -> Option<Notice> {
    if let Some(unavailable) = &limits.unavailable {
        let fallback = match unavailable.reason.as_str() {
            "unsupported" => Some("This account has no subscription limits."),
            "probeFailed" => Some("Could not read limits."),
            _ => None,
        };
        if let Some(fallback) = fallback {
            return Some(match &unavailable.message {
                Some(message) => Notice::Text(message.clone()),
                None => Notice::Message(fallback),
            });
        }
    }
    limits
        .windows
        .is_empty()
        .then_some(Notice::Message("No limits reported."))
}

/// A notice is the server's own text, or one of the web's messages to translate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Notice {
    Text(String),
    Message(&'static str),
}

pub(crate) fn providers_with_limits<'a>(
    providers: impl IntoIterator<Item = &'a ServerProvider>,
) -> impl Iterator<Item = (&'a ServerProvider, &'a UsageLimits)> {
    providers.into_iter().filter_map(|provider| {
        let available = provider.enabled
            && provider.installed
            && provider.availability.as_deref() != Some("unavailable");
        available
            .then_some(provider.usage_limits.as_ref())
            .flatten()
            .map(|limits| (provider, limits))
    })
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Account {
    pub key: String,
    pub driver: String,
    pub display_name: Option<String>,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub accent_color: Option<String>,
    /// A provider on this machine is signed in to it.
    pub signed_in: bool,
    /// The hub that reports it, when only a hub does.
    pub source_label: Option<String>,
    pub limits: UsageLimits,
}

fn account_key(driver: &str, email: Option<&str>, limits: Option<&UsageLimits>) -> Option<String> {
    let email = email
        .map(|e| e.trim().to_lowercase())
        .filter(|e| !e.is_empty());
    match email {
        Some(email) => Some(format!("{driver}:{email}")),
        None => limits
            .and_then(|l| l.credential_fingerprint.as_ref())
            .map(|fingerprint| format!("{driver}:credential:{fingerprint}")),
    }
}

#[derive(Clone, Copy)]
struct Report<'a> {
    driver: &'a str,
    email: Option<&'a str>,
    workspace: Option<&'a str>,
    limits: &'a UsageLimits,
}

fn native_report<'a>(provider: &'a ServerProvider, limits: &'a UsageLimits) -> Report<'a> {
    let auth = provider.auth.as_ref();
    Report {
        driver: &provider.driver,
        email: auth.and_then(|a| a.email.as_deref()),
        workspace: auth.and_then(|a| a.workspace_id.as_deref()),
        limits,
    }
}

/// OpenCode Go reports one plan from every instance that reads it, with no account id: identical
/// windows and fixed reset times name it.
fn windows_identity(limits: &UsageLimits) -> Option<String> {
    if limits.unavailable.is_some() || !limits.windows.iter().any(|w| w.id.starts_with("go_")) {
        return None;
    }
    let mut windows: Vec<&UsageWindow> = limits.windows.iter().collect();
    windows.sort_by(|a, b| (&a.id, &a.kind).cmp(&(&b.id, &b.kind)));
    Some(
        windows
            .iter()
            .map(|w| {
                // The rolling window's reset moves with every read.
                let resets = (w.id != "go_rolling")
                    .then_some(w.resets_at.as_ref())
                    .flatten();
                format!(
                    "{}|{}|{resets:?}|{:?}|{:?}",
                    w.id, w.kind, w.window_duration_mins, w.model_ids
                )
            })
            .collect::<Vec<_>>()
            .join(";"),
    )
}

/// One identity for every report of an account, so the same login read twice makes one row.
struct Resolver {
    workspaces: HashMap<String, HashSet<String>>,
    by_windows: HashMap<String, HashSet<String>>,
}

impl Resolver {
    fn new(reports: &[Report]) -> Self {
        let mut resolver = Self {
            workspaces: HashMap::new(),
            by_windows: HashMap::new(),
        };
        for report in reports {
            let key = account_key(report.driver, report.email, Some(report.limits));
            if let (Some(key), Some(workspace)) = (key, report.workspace) {
                resolver
                    .workspaces
                    .entry(key)
                    .or_default()
                    .insert(workspace.to_owned());
            }
        }
        for report in reports {
            if let (Some(windows), Some(key)) =
                (windows_identity(report.limits), resolver.identity(report))
            {
                resolver.by_windows.entry(windows).or_default().insert(key);
            }
        }
        resolver
    }

    fn identity(&self, report: &Report) -> Option<String> {
        let key = account_key(report.driver, report.email, Some(report.limits))?;
        if let Some(workspace) = report.workspace {
            return Some(format!("{key}:{workspace}"));
        }
        match self.workspaces.get(&key) {
            None => Some(key),
            Some(known) if known.len() == 1 => known.iter().next().map(|w| format!("{key}:{w}")),
            Some(_) => None,
        }
    }

    fn resolve(&self, report: &Report) -> Option<String> {
        if let Some(key) = self.identity(report) {
            return Some(key);
        }
        if account_key(report.driver, report.email, Some(report.limits)).is_some()
            || report.workspace.is_some()
        {
            return None;
        }
        let windows = windows_identity(report.limits)?;
        match self.by_windows.get(&windows) {
            Some(keys) if keys.len() == 1 => keys.iter().next().cloned(),
            Some(_) => None,
            None => Some(format!("limits:{windows}")),
        }
    }
}

fn hub_account_name(id: &str) -> &str {
    match id.len().checked_sub(5) {
        Some(cut) if id.is_char_boundary(cut) && id[cut..].eq_ignore_ascii_case(".json") => {
            &id[..cut]
        }
        _ => id,
    }
}

fn all_reports<'a>(
    providers: impl IntoIterator<Item = &'a ServerProvider>,
    sources: &'a [UsageLimitSource],
) -> Vec<Report<'a>> {
    let native = providers.into_iter().filter(|p| p.enabled).filter_map(|p| {
        p.usage_limits
            .as_ref()
            .map(|limits| native_report(p, limits))
    });
    let hubs = sources
        .iter()
        .flat_map(|source| &source.accounts)
        .map(|a| Report {
            driver: &a.driver,
            email: a.email.as_deref(),
            workspace: a.workspace_id.as_deref(),
            limits: &a.usage_limits,
        });
    native.chain(hubs).collect()
}

fn hub_row_key(
    resolver: &Resolver,
    source: &UsageLimitSource,
    account: &p0_protocol::UsageLimitSourceAccount,
) -> String {
    let report = Report {
        driver: &account.driver,
        email: account.email.as_deref(),
        workspace: account.workspace_id.as_deref(),
        limits: &account.usage_limits,
    };
    resolver.resolve(&report).unwrap_or_else(|| {
        let workspace = account
            .workspace_id
            .as_ref()
            .map(|w| format!(":{w}"))
            .unwrap_or_default();
        format!("{}:{}{workspace}", source.id, account.id)
    })
}

/// A driver's name as the web's `providerClients` labels it.
pub(crate) fn driver_label(driver: &str) -> &str {
    match driver {
        "codex" => "Codex",
        "claudeAgent" => "Claude",
        "antigravity" => "Antigravity",
        "cursor" => "Cursor",
        "grok" => "Grok",
        "opencode" => "OpenCode",
        "kiro" => "Kiro",
        "muse" => "Muse Code",
        "pi" => "Pi",
        "acpRegistry" => "ACP Registry",
        other => other,
    }
}

/// One row per account; a login this machine reads and a hub also reports is one row.
pub(crate) fn collect_accounts<'a>(
    providers: impl IntoIterator<Item = &'a ServerProvider> + Clone,
    sources: &'a [UsageLimitSource],
) -> Vec<Account> {
    struct Merged {
        account: Account,
        plan_read_at: i64,
        credits_read_at: i64,
    }
    let resolver = Resolver::new(&all_reports(providers.clone(), sources));
    let mut rows: Vec<Merged> = Vec::new();
    let mut by_key: HashMap<String, usize> = HashMap::new();
    let mut merge = |key: String, next: Account| {
        let read_at = checked_at(&next.limits);
        let plan_read_at = next.plan.as_ref().map_or(i64::MIN, |_| read_at);
        let credits_read_at = next
            .limits
            .reset_credits
            .as_ref()
            .map_or(i64::MIN, |_| read_at);
        let Some(&index) = by_key.get(&key) else {
            by_key.insert(key, rows.len());
            rows.push(Merged {
                account: next,
                plan_read_at,
                credits_read_at,
            });
            return;
        };
        let row = &mut rows[index];
        let hub_email = [&row.account, &next]
            .iter()
            .any(|a| !a.signed_in && a.email.is_some());
        let credits = if credits_read_at > row.credits_read_at {
            next.limits.reset_credits.clone()
        } else {
            row.account.limits.reset_credits.clone()
        };
        if read_at > checked_at(&row.account.limits) {
            row.account.limits = next.limits;
        }
        row.account.limits.reset_credits = credits;
        row.credits_read_at = row.credits_read_at.max(credits_read_at);
        if plan_read_at > row.plan_read_at {
            row.account.plan = next.plan;
            row.plan_read_at = plan_read_at;
        }
        let account = &mut row.account;
        account.display_name = account.display_name.take().or(next.display_name);
        // A hub e-mail names the account better than the driver's default instance name.
        if hub_email
            && account
                .display_name
                .as_deref()
                .is_some_and(|n| n.eq_ignore_ascii_case(driver_label(&account.driver)))
        {
            account.display_name = None;
        }
        account.email = account.email.take().or(next.email);
        account.accent_color = account.accent_color.take().or(next.accent_color);
        account.signed_in |= next.signed_in;
        account.source_label = if account.signed_in {
            None
        } else {
            account.source_label.take().or(next.source_label)
        };
    };

    for (provider, limits) in providers_with_limits(providers) {
        if limits_notice(limits).is_some() {
            continue;
        }
        let key = resolver
            .resolve(&native_report(provider, limits))
            .unwrap_or_else(|| provider.instance_id.clone());
        let auth = provider.auth.as_ref();
        merge(
            key,
            Account {
                key: provider.instance_id.clone(),
                driver: provider.driver.clone(),
                display_name: provider
                    .display_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .map(ToOwned::to_owned),
                email: auth.and_then(|a| a.email.clone()),
                plan: auth.and_then(|a| a.label.clone()),
                accent_color: provider.accent_color.clone(),
                signed_in: true,
                source_label: None,
                limits: limits.clone(),
            },
        );
    }
    for source in sources {
        for account in &source.accounts {
            if limits_notice(&account.usage_limits).is_some() {
                continue;
            }
            merge(
                hub_row_key(&resolver, source, account),
                Account {
                    key: format!("{}:{}", source.id, account.id),
                    driver: account.driver.clone(),
                    display_name: account
                        .email
                        .is_none()
                        .then(|| hub_account_name(&account.id).to_owned()),
                    email: account.email.clone(),
                    plan: account.plan.clone(),
                    accent_color: None,
                    signed_in: false,
                    source_label: Some(source.label.clone()),
                    limits: account.usage_limits.clone(),
                },
            );
        }
    }
    rows.into_iter().map(|row| row.account).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Pace {
    Ahead,
    On,
    Under,
}

fn pace_of_shares(used_percent: f64, elapsed: f64) -> Pace {
    let gap = used_percent - elapsed * 100.0;
    if gap > 5.0 {
        Pace::Ahead
    } else if gap < -5.0 {
        Pace::Under
    } else {
        Pace::On
    }
}

fn reset_millis(window: &UsageWindow) -> Option<i64> {
    window.resets_at.as_deref().and_then(millis)
}

/// How much of the window's time has passed, 0 to 1.
fn elapsed_share(window: &UsageWindow, now: i64) -> Option<f64> {
    let resets_at = reset_millis(window)?;
    let length = window.window_duration_mins? * MINUTE;
    if length <= 0.0 {
        return None;
    }
    Some(((length - (resets_at - now) as f64) / length).clamp(0.0, 1.0))
}

fn remaining_percent(window: &UsageWindow) -> i64 {
    (100.0 - window.used_percent.clamp(0.0, 100.0)).round() as i64
}

/// `usage_display_mode` is the device's "Show usage as" setting: `left` or `used`.
pub(crate) fn display_percent(window: &UsageWindow, used_mode: bool) -> i64 {
    let remaining = remaining_percent(window);
    if used_mode {
        100 - remaining
    } else {
        remaining
    }
}

/// Where even spending would be by now, in the shown direction.
pub(crate) fn pace_display_percent(window: &UsageWindow, now: i64, used_mode: bool) -> Option<i64> {
    let elapsed = elapsed_share(window, now)?;
    let share = if used_mode { elapsed } else { 1.0 - elapsed };
    Some((share * 100.0).round() as i64)
}

#[derive(Debug, Clone)]
pub(crate) struct Member {
    /// Index into [`Pool::accounts`].
    pub account: usize,
    pub window: UsageWindow,
    pub refill_percent: f64,
}

#[derive(Debug, Clone)]
pub(crate) struct Reset {
    pub account: usize,
    pub at: i64,
    pub restores_percent: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct PoolWindow {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub members: Vec<Member>,
    pub remaining_percent: i64,
    pub pace: Option<Pace>,
    pub resets: Vec<Reset>,
}

impl PoolWindow {
    pub fn display_percent(&self, used_mode: bool) -> i64 {
        if used_mode {
            100 - self.remaining_percent
        } else {
            self.remaining_percent
        }
    }

    pub fn member(&self, account: usize) -> Option<&Member> {
        self.members.iter().find(|m| m.account == account)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Pool {
    pub driver: String,
    pub accounts: Vec<Account>,
    pub windows: Vec<PoolWindow>,
}

fn kind_order(kind: &str) -> usize {
    match kind {
        "session" => 0,
        "weekly" => 1,
        "monthly" => 2,
        _ => 3,
    }
}

/// Relative plan sizes, where the vendor publishes them.
fn plan_capacity(account: &Account, kind: &str) -> Option<f64> {
    let plan = account.plan.as_deref()?;
    match account.driver.as_str() {
        "codex" if kind == "session" || kind == "weekly" => match plan {
            "ChatGPT Plus Subscription" => Some(1.0),
            "ChatGPT Pro 100 Subscription" => Some(5.0),
            "ChatGPT Pro 200 Subscription" => Some(20.0),
            _ => None,
        },
        "claudeAgent" if kind == "session" => match plan {
            "Pro" => Some(1.0),
            "Max" => Some(5.0),
            "Ultra" => Some(20.0),
            _ => None,
        },
        _ => None,
    }
}

/// Codex ids name slots, so it pools by kind; other drivers' ids are distinct allowances.
fn pool_key(driver: &str, window: &UsageWindow) -> String {
    if driver == "codex" {
        window.kind.clone()
    } else {
        format!("{}:{}", window.kind, window.id)
    }
}

/// A spent weekly window blocks the session window until it refills.
fn pool_member(index: usize, account: &Account, reported: &UsageWindow, now: i64) -> Member {
    let spent_weekly = (reported.kind == "session")
        .then(|| {
            account.limits.windows.iter().find(|w| {
                w.used_percent >= 100.0
                    && match account.driver.as_str() {
                        "claudeAgent" => w.id == "seven_day",
                        "codex" => w.kind == "weekly",
                        _ => false,
                    }
            })
        })
        .flatten();
    let Some(spent_weekly) = spent_weekly else {
        return Member {
            account: index,
            window: reported.clone(),
            refill_percent: reported.used_percent,
        };
    };
    let cutoff = now.max(checked_at(&account.limits));
    let mut resets_at = None;
    let mut refill_percent = 0.0;
    if let (Some(weekly), Some(session)) = (reset_millis(spent_weekly), reset_millis(reported))
        && weekly > cutoff
        && session > cutoff
    {
        if session <= weekly {
            resets_at = spent_weekly.resets_at.clone();
            refill_percent = 100.0;
        } else if reported.used_percent >= 100.0 {
            resets_at = reported.resets_at.clone();
            refill_percent = 100.0;
        } else {
            resets_at = spent_weekly.resets_at.clone();
            refill_percent = 100.0 - reported.used_percent.clamp(0.0, 100.0);
        }
    }
    Member {
        account: index,
        window: UsageWindow {
            used_percent: 100.0,
            resets_at,
            window_duration_mins: None,
            ..reported.clone()
        },
        refill_percent,
    }
}

/// Antigravity lists one account-wide rolling window again under each model.
fn unscoped_model_window(window: &UsageWindow) -> bool {
    let id = window.id.to_lowercase();
    let label = window.label.to_lowercase();
    window.model_ids.as_ref().is_none_or(Vec::is_empty)
        && window.window_duration_mins.is_none()
        && ([
            "flash", "pro", "opus", "sonnet", "haiku", "oss", "thinking", "tiered",
        ]
        .iter()
        .any(|w| id.contains(w))
            || [
                "(thinking)",
                "(high)",
                "(low)",
                "(medium)",
                "(tiered)",
                "(extra low)",
            ]
            .iter()
            .any(|w| label.contains(w)))
}

fn account_windows(index: usize, account: &Account, now: i64) -> Vec<Member> {
    let antigravity = account.driver == "antigravity";
    let mut windows: Vec<Member> = Vec::new();
    let mut ids = HashSet::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for reported in &account.limits.windows {
        if antigravity && unscoped_model_window(reported) {
            continue;
        }
        let member = pool_member(index, account, reported, now);
        let window = &member.window;
        if !ids.insert(window.id.clone()) {
            continue;
        }
        let identity = (antigravity && window.model_ids.as_ref().is_none_or(Vec::is_empty))
            .then(|| reset_millis(window))
            .flatten()
            .map(|reset| {
                let name = window.label.split(" · ").next().unwrap_or_default();
                format!(
                    "{name}:{}:{reset}:{:?}:{}",
                    window.kind, window.window_duration_mins, window.used_percent
                )
            });
        if let Some(&previous) = identity.as_ref().and_then(|i| seen.get(i)) {
            if window.label.len() < windows[previous].window.label.len() {
                windows[previous] = member;
            }
            continue;
        }
        if let Some(identity) = identity {
            seen.insert(identity, windows.len());
        }
        windows.push(member);
    }
    windows
}

fn pool_windows(accounts: &[Account], now: i64) -> Vec<PoolWindow> {
    let mut keys: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, Vec<Member>> = HashMap::new();
    for (index, account) in accounts.iter().enumerate() {
        for member in account_windows(index, account, now) {
            let pooled = pool_key(&account.driver, &member.window);
            let taken = by_key
                .get(&pooled)
                .is_some_and(|list| list.iter().any(|m| m.account == index));
            let key = if taken {
                format!("{}:{}", member.window.kind, member.window.id)
            } else {
                pooled
            };
            if !by_key.contains_key(&key) {
                keys.push(key.clone());
            }
            by_key.entry(key).or_default().push(member);
        }
    }
    let mut pools: Vec<PoolWindow> = keys
        .into_iter()
        .filter_map(|key| {
            let members = by_key.remove(&key)?;
            let first = members.first()?.window.clone();
            let driver = accounts[members[0].account].driver.clone();
            let id = if driver == "codex" { key } else { first.id };
            // One unknown plan makes the pool incomparable, so every member then counts once.
            let capacities: Option<Vec<f64>> = members
                .iter()
                .map(|m| plan_capacity(&accounts[m.account], &first.kind))
                .collect();
            let weights = capacities.unwrap_or_else(|| vec![1.0; members.len()]);
            let total: f64 = weights.iter().sum();
            let mut shares: Vec<f64> = members
                .iter()
                .zip(&weights)
                .map(|(m, w)| m.window.used_percent * w)
                .collect();
            // Value order, so reset order cannot change the rounded result.
            shares.sort_by(f64::total_cmp);
            let used = shares.iter().sum::<f64>() / total;
            // Pace only from windows with reset clocks.
            let timed: Vec<(f64, f64, f64)> = members
                .iter()
                .zip(&weights)
                .filter_map(|(m, w)| {
                    elapsed_share(&m.window, now).map(|e| (m.window.used_percent, e, *w))
                })
                .collect();
            let timed_weight: f64 = timed.iter().map(|t| t.2).sum();
            let pace = (!timed.is_empty()).then(|| {
                let used = timed.iter().map(|t| t.0 * t.2).sum::<f64>() / timed_weight;
                let elapsed = timed.iter().map(|t| t.1 * t.2).sum::<f64>() / timed_weight;
                pace_of_shares(used, elapsed)
            });
            let mut resets: Vec<Reset> = members
                .iter()
                .zip(&weights)
                .filter_map(|(m, w)| {
                    reset_millis(&m.window).map(|at| Reset {
                        account: m.account,
                        at,
                        restores_percent: (m.refill_percent * w / total).round() as i64,
                    })
                })
                .collect();
            resets.sort_by_key(|r| r.at);
            Some(PoolWindow {
                id,
                kind: first.kind,
                label: first.label,
                members,
                remaining_percent: (100.0 - used).round() as i64,
                pace,
                resets,
            })
        })
        .collect();
    pools.sort_by_key(|p| kind_order(&p.kind));
    pools
}

fn sort_name(account: &Account) -> String {
    account
        .display_name
        .as_ref()
        .or(account.email.as_ref())
        .unwrap_or(&account.key)
        .to_lowercase()
}

/// Accounts grouped by driver, the one refilling soonest first.
pub(crate) fn collect_pools(accounts: Vec<Account>, now: i64) -> Vec<Pool> {
    let mut drivers: Vec<(String, Vec<Account>)> = Vec::new();
    for account in accounts {
        match drivers.iter_mut().find(|(d, _)| *d == account.driver) {
            Some((_, list)) => list.push(account),
            None => drivers.push((account.driver.clone(), vec![account])),
        }
    }
    drivers
        .into_iter()
        .map(|(driver, mut accounts)| {
            let order_key = accounts
                .iter()
                .flat_map(|a| &a.limits.windows)
                .min_by_key(|w| kind_order(&w.kind))
                .map(|w| pool_key(&driver, w));
            let order_reset = |account: &Account| {
                account
                    .limits
                    .windows
                    .iter()
                    .find(|w| Some(pool_key(&driver, w)) == order_key)
                    .and_then(|w| reset_millis(&pool_member(0, account, w, now).window))
                    .unwrap_or(i64::MAX)
            };
            accounts.sort_by(|a, b| {
                order_reset(a)
                    .cmp(&order_reset(b))
                    .then_with(|| sort_name(a).cmp(&sort_name(b)))
                    .then_with(|| a.key.cmp(&b.key))
            });
            let windows = pool_windows(&accounts, now);
            Pool {
                driver,
                accounts,
                windows,
            }
        })
        .collect()
}

pub(crate) const CURSOR_WINDOWS: [(&str, &str, &str); 3] = [
    (
        "totalPercentUsed",
        "Overall",
        "All usage on your plan this billing cycle.",
    ),
    (
        "autoPercentUsed",
        "Cursor Models",
        "Grok, Composer, and Auto use this allowance.",
    ),
    (
        "apiPercentUsed",
        "Other Models",
        "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
    ),
];

fn duplicate_cursor_total(pool: &Pool) -> bool {
    if pool.windows.len() != 2 {
        return false;
    }
    let find = |id: &str| pool.windows.iter().find(|w| w.id == id);
    let (Some(total), Some(auto)) = (find("totalPercentUsed"), find("autoPercentUsed")) else {
        return false;
    };
    total.members.len() == auto.members.len()
        && total.members.iter().all(|m| {
            pool.accounts[m.account].limits.windows.iter().any(|w| {
                w.id == auto.id
                    && w.kind == auto.kind
                    && w.used_percent == m.window.used_percent
                    && w.resets_at == m.window.resets_at
            })
        })
}

/// The windows a pool shows: Cursor's total is hidden where its parts already say it.
pub(crate) fn display_windows(pool: &Pool) -> Vec<&PoolWindow> {
    let mut windows: Vec<&PoolWindow> = pool.windows.iter().collect();
    if pool.driver != "cursor" {
        return windows;
    }
    let has = |id: &str| pool.windows.iter().any(|w| w.id == id);
    let hide_total =
        (has("autoPercentUsed") && has("apiPercentUsed")) || duplicate_cursor_total(pool);
    windows.retain(|w| !hide_total || w.id != "totalPercentUsed");
    windows.sort_by_key(|w| {
        CURSOR_WINDOWS
            .iter()
            .position(|(id, ..)| *id == w.id)
            .unwrap_or(CURSOR_WINDOWS.len())
    });
    windows
}

/// A Cursor window's own name and explanation; the name is absent where it would repeat.
pub(crate) fn cursor_details(
    pool: &Pool,
    id: &str,
) -> Option<(Option<&'static str>, Option<&'static str>)> {
    let (_, label, description) = CURSOR_WINDOWS.iter().find(|(w, ..)| *w == id)?;
    let alone =
        (pool.windows.len() == 1 && id == "totalPercentUsed") || duplicate_cursor_total(pool);
    Some(if alone {
        (None, None)
    } else {
        (Some(label), Some(description))
    })
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum LimitNotice {
    /// `<name>: <why>`.
    Account {
        name: String,
        notice: Notice,
    },
    /// A hub with no account this build can read.
    Skipped {
        source: String,
        providers: String,
    },
    Empty {
        source: String,
    },
}

/// Why accounts or hubs show no bars (`collectLimitNotices`).
pub(crate) fn collect_notices<'a>(
    providers: impl IntoIterator<Item = &'a ServerProvider> + Clone,
    sources: &'a [UsageLimitSource],
) -> Vec<LimitNotice> {
    let resolver = Resolver::new(&all_reports(providers.clone(), sources));
    let mut notices: Vec<LimitNotice> = Vec::new();
    let mut add = |notice: LimitNotice| {
        if !notices.contains(&notice) {
            notices.push(notice);
        }
    };
    let mut shown = HashSet::new();
    for (provider, limits) in providers_with_limits(providers) {
        let notice = limits_notice(limits);
        if notice.is_none() {
            shown.insert(
                resolver
                    .resolve(&native_report(provider, limits))
                    .unwrap_or_else(|| provider.instance_id.clone()),
            );
        }
        // A bare unsupported means the account has no limits; an external link shows its message.
        let quiet = limits.unavailable.as_ref().is_some_and(|u| {
            u.reason == "unsupported" && (u.message.is_none() || limits.external_usage.is_some())
        });
        if let Some(notice) = notice.filter(|_| !quiet) {
            let name = provider
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .unwrap_or(&provider.driver);
            add(LimitNotice::Account {
                name: name.to_owned(),
                notice,
            });
        }
    }
    for source in sources {
        for account in &source.accounts {
            if limits_notice(&account.usage_limits).is_none() {
                shown.insert(hub_row_key(&resolver, source, account));
            }
        }
    }
    for source in sources {
        let reported = if source.kind == "http" {
            source.quota_accounts.len()
        } else {
            source.accounts.len()
        };
        if let Some(error) = &source.error {
            add(LimitNotice::Account {
                name: source.label.clone(),
                notice: Notice::Text(error.clone()),
            });
        } else if source.accounts.is_empty() && !source.unread_providers.is_empty() {
            add(LimitNotice::Skipped {
                source: source.label.clone(),
                providers: source.unread_providers.join(", "),
            });
        } else if reported == 0 {
            add(LimitNotice::Empty {
                source: source.label.clone(),
            });
        }
        // A failed read needs no notice when another report already shows the account.
        for account in &source.accounts {
            let failed = account
                .usage_limits
                .unavailable
                .as_ref()
                .is_some_and(|u| u.reason == "probeFailed");
            if !failed || shown.contains(&hub_row_key(&resolver, source, account)) {
                continue;
            }
            let name = account
                .email
                .as_deref()
                .unwrap_or_else(|| hub_account_name(&account.id));
            if let Some(notice) = limits_notice(&account.usage_limits) {
                add(LimitNotice::Account {
                    name: format!("{} · {name}", source.label),
                    notice,
                });
            }
        }
    }
    notices
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ExternalLink {
    pub label: String,
    pub url: String,
    pub message: Option<String>,
    pub providers: Vec<String>,
}

/// Accounts whose limits are only readable on the vendor's own page.
pub(crate) fn external_links<'a>(
    providers: impl IntoIterator<Item = &'a ServerProvider>,
) -> Vec<ExternalLink> {
    let mut links: Vec<ExternalLink> = Vec::new();
    for (provider, limits) in providers_with_limits(providers) {
        let signed_in = provider
            .auth
            .as_ref()
            .is_some_and(|a| a.status == "authenticated");
        let Some(external) = limits.external_usage.as_ref().filter(|_| signed_in) else {
            continue;
        };
        let name = provider
            .display_name
            .clone()
            .unwrap_or_else(|| provider.instance_id.clone());
        let message = limits.unavailable.as_ref().and_then(|u| u.message.clone());
        match links.iter_mut().find(|l| l.url == external.url) {
            Some(link) => {
                if !link.providers.contains(&name) {
                    link.providers.push(name);
                }
                link.message = message;
            }
            None => links.push(ExternalLink {
                label: external.label.clone(),
                url: external.url.clone(),
                message,
                providers: vec![name],
            }),
        }
    }
    links
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_767_225_600_000; // 2026-01-01T00:00:00Z

    fn at(minutes: i64) -> String {
        chrono::DateTime::from_timestamp_millis(NOW + minutes * 60_000)
            .unwrap()
            .to_rfc3339()
    }

    fn window(id: &str, kind: &str, used: f64, resets_in: i64, length: i64) -> serde_json::Value {
        json!({"id": id, "kind": kind, "label": id, "usedPercent": used,
               "resetsAt": at(resets_in), "windowDurationMins": length})
    }

    fn provider(instance: &str, email: &str, windows: serde_json::Value) -> ServerProvider {
        serde_json::from_value(json!({
            "instanceId": instance, "driver": "codex", "displayName": "Codex",
            "enabled": true, "installed": true, "status": "ready",
            "auth": {"status": "authenticated", "email": email,
                     "label": "ChatGPT Plus Subscription"},
            "usageLimits": {"checkedAt": at(-1), "windows": windows},
        }))
        .unwrap()
    }

    fn hub(accounts: serde_json::Value) -> UsageLimitSource {
        serde_json::from_value(json!({
            "id": "hub", "kind": "cliproxy", "label": "Hub", "checkedAt": at(0),
            "accounts": accounts,
        }))
        .unwrap()
    }

    #[test]
    fn a_hub_report_of_a_signed_in_account_is_one_row_with_the_fresher_reading() {
        let providers = [provider(
            "codex",
            "a@example.com",
            json!([window("primary", "session", 10.0, 60, 300)]),
        )];
        let sources = [hub(json!([{
            "id": "a.json", "driver": "codex", "email": "A@example.com",
            "plan": "ChatGPT Pro 100 Subscription",
            "usageLimits": {"checkedAt": at(0),
                            "windows": [window("primary", "session", 30.0, 60, 300)]},
        }]))];
        let accounts = collect_accounts(&providers, &sources);
        let [account] = &accounts[..] else {
            panic!("one account: {accounts:?}");
        };
        assert!(account.signed_in);
        assert_eq!(account.source_label, None);
        assert_eq!(account.limits.windows[0].used_percent, 30.0);
        assert_eq!(
            account.plan.as_deref(),
            Some("ChatGPT Pro 100 Subscription")
        );
        // The hub's e-mail names it better than the default instance name.
        assert_eq!(account.display_name, None);
    }

    #[test]
    fn a_pool_weights_accounts_by_plan_and_follows_the_shown_direction() {
        let mut big = provider(
            "big",
            "big@example.com",
            json!([window("primary", "session", 0.0, 120, 300)]),
        );
        big.auth.as_mut().unwrap().label = Some("ChatGPT Pro 100 Subscription".into());
        let small = provider(
            "small",
            "small@example.com",
            json!([window("primary", "session", 60.0, 30, 300)]),
        );
        let pools = collect_pools(collect_accounts(&[big, small], &[]), NOW);
        let [pool] = &pools[..] else {
            panic!("one pool");
        };
        // The one refilling soonest comes first.
        assert_eq!(pool.accounts[0].key, "small");
        let session = &pool.windows[0];
        // 60% of one part in six.
        assert_eq!(session.display_percent(true), 10);
        assert_eq!(session.display_percent(false), 90);
        assert_eq!(session.resets[0].restores_percent, 10);
        assert_eq!(session.pace, Some(Pace::Under));
    }

    #[test]
    fn a_spent_week_blocks_the_session_until_it_refills() {
        let providers = [provider(
            "codex",
            "a@example.com",
            json!([
                window("primary", "session", 20.0, 60, 300),
                window("secondary", "weekly", 100.0, 2000, 10_080),
            ]),
        )];
        let pools = collect_pools(collect_accounts(&providers, &[]), NOW);
        let session = &pools[0].windows[0];
        assert_eq!(session.display_percent(false), 0);
        assert_eq!(session.resets[0].at, NOW + 2000 * 60_000);
        assert_eq!(session.pace, None);
    }

    #[test]
    fn pace_compares_spending_with_the_time_passed() {
        let spent: UsageWindow =
            serde_json::from_value(window("w", "session", 80.0, 150, 300)).unwrap();
        let share = elapsed_share(&spent, NOW).unwrap();
        assert_eq!(pace_of_shares(spent.used_percent, share), Pace::Ahead);
        assert_eq!(pace_display_percent(&spent, NOW, false), Some(50));
        assert_eq!(display_percent(&spent, false), 20);
        assert_eq!(display_percent(&spent, true), 80);
    }

    #[test]
    fn accounts_without_bars_become_notices() {
        let mut failed = provider("codex", "a@example.com", json!([]));
        failed.usage_limits = serde_json::from_value(json!({
            "checkedAt": at(0), "windows": [],
            "unavailable": {"reason": "probeFailed"},
        }))
        .unwrap();
        let mut silent = provider("other", "b@example.com", json!([]));
        silent.usage_limits = serde_json::from_value(json!({
            "checkedAt": at(0), "windows": [], "unavailable": {"reason": "unsupported"},
        }))
        .unwrap();
        let notices = collect_notices(&[failed, silent], &[hub(json!([]))]);
        assert_eq!(
            notices,
            [
                LimitNotice::Account {
                    name: "Codex".into(),
                    notice: Notice::Message("Could not read limits."),
                },
                LimitNotice::Empty {
                    source: "Hub".into()
                },
            ]
        );
    }

    #[test]
    fn hub_file_names_lose_their_extension() {
        assert_eq!(hub_account_name("work.JSON"), "work");
        assert_eq!(hub_account_name("a"), "a");
        assert_eq!(hub_account_name("héllo"), "héllo");
    }
}
