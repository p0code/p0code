//! Which sidebar section a thread belongs to, and the snooze menu: the web's
//! `threadSettled.ts` (`effectiveSnoozed`, `threadWokeAt`, `resolveSnoozePresets`) and
//! `partitionSidebarThreads`.

use chrono::{DateTime, Datelike as _, Days, Duration, NaiveTime, TimeZone, Utc};
use p0_i18n::Catalog;
use p0_protocol::{RuntimeRequestKind, ThreadShell, ThreadStatus};
use serde::Deserialize;
use serde_json::Value;

use crate::work_entry::plural;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Section {
    Pinned,
    Active,
    /// Active threads that are mid-run (the Working section); `section` never returns it, as the
    /// web decides it from the live run, not from the thread's saved state.
    Working,
    Snoozed,
    /// Snoozed with no wake time.
    Hidden,
    Settled,
}

fn time(iso: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// A snooze with no wake time is stored as a year-9999 wake (`OPEN_ENDED_SNOOZE_UNTIL`).
fn is_open_ended(wake: DateTime<Utc>) -> bool {
    wake.year() >= 9999
}

fn after_snooze(thread: &ThreadShell, at: Option<&str>) -> bool {
    match (
        thread.snoozed_at.as_deref().and_then(time),
        at.and_then(time),
    ) {
        (None, _) => true,
        (Some(snoozed), Some(at)) => at > snoozed,
        (Some(_), None) => false,
    }
}

/// When a request for the user or a fresh failure ended the snooze early; completed runs never
/// do. A question that was already waiting when the thread was snoozed stays snoozed.
fn raised_hand_at(thread: &ThreadShell) -> Option<&str> {
    if thread.pending_guest_message_count > 0 {
        return Some(&thread.updated_at);
    }
    if let Some(request) = &thread.pending_runtime_request {
        let question = matches!(request.kind, RuntimeRequestKind::UserInput);
        if !question || after_snooze(thread, Some(&request.created_at)) {
            return Some(&request.created_at);
        }
    }
    let failed_at = thread.latest_run_completed_at.as_deref();
    (thread.status == ThreadStatus::Failed && after_snooze(thread, failed_at))
        .then(|| failed_at.unwrap_or(&thread.updated_at))
}

pub(super) fn is_snoozed(thread: &ThreadShell, now: DateTime<Utc>) -> bool {
    thread
        .snoozed_until
        .as_deref()
        .and_then(time)
        .is_some_and(|wake| wake > now)
        && raised_hand_at(thread).is_none()
}

/// When a snoozed thread came back, for the Woke status until it is seen.
pub(super) fn woke_at(thread: &ThreadShell, now: DateTime<Utc>) -> Option<&str> {
    let until = thread.snoozed_until.as_deref()?;
    let wake = time(until)?;
    raised_hand_at(thread).or_else(|| (wake <= now).then_some(until))
}

pub(super) fn is_woke(thread: &ThreadShell, now: DateTime<Utc>) -> bool {
    thread.settled_override.as_deref() != Some("settled")
        && woke_at(thread, now).is_some_and(|woke| {
            let seen = thread.last_visited_at.as_deref().and_then(time);
            seen.is_none_or(|seen| time(woke).is_some_and(|woke| seen < woke))
        })
}

/// An approval or a queued turn would end the snooze at once, so the server refuses it.
pub(super) fn can_snooze(thread: &ThreadShell) -> bool {
    let approval = thread
        .pending_runtime_request
        .as_ref()
        .is_some_and(|r| !matches!(r.kind, RuntimeRequestKind::UserInput));
    !approval
        // A waiting guest message would wake it at once.
        && thread.pending_guest_message_count == 0
        && !matches!(
            thread.status,
            ThreadStatus::Queued | ThreadStatus::Preparing | ThreadStatus::Starting
        )
}

/// Snoozed wins over settled, which wins over pinned (`resolveSidebarThreadSection`).
pub(super) fn section(thread: &ThreadShell, now: DateTime<Utc>) -> Section {
    if is_snoozed(thread, now) {
        let wake = thread.snoozed_until.as_deref().and_then(time);
        if wake.is_some_and(is_open_ended) {
            Section::Hidden
        } else {
            Section::Snoozed
        }
    } else if thread.settled_override.as_deref() == Some("settled") {
        Section::Settled
    } else if thread.pinned_at.is_some() {
        Section::Pinned
    } else {
        Section::Active
    }
}

/// Pinned rows keep their dragged order; ones never ordered follow, newest first.
pub(super) fn sort_pinned(threads: &mut [&ThreadShell]) {
    threads.sort_by(|a, b| {
        match (&a.pin_order_key, &b.pin_order_key) {
            (Some(x), Some(y)) => x.cmp(y),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => b.created_at.cmp(&a.created_at),
        }
        .then_with(|| a.id.cmp(&b.id))
    });
}

/// The next time a snooze runs out, when the sidebar has to move a row.
pub(super) fn next_wake(threads: &[ThreadShell], now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    threads
        .iter()
        .filter(|t| is_snoozed(t, now))
        .filter_map(|t| t.snoozed_until.as_deref().and_then(time))
        .filter(|wake| !is_open_ended(*wake))
        .min()
}

/// The slim row's time left: `5m`, `3h`, `2d` (`snoozeWakeLabel`).
pub(super) fn wake_label(until: &str, now: DateTime<Utc>, i18n: &Catalog) -> String {
    let Some(wake) = time(until) else {
        return i18n.tr("now").to_owned();
    };
    if is_open_ended(wake) {
        return i18n.tr("Hidden").to_owned();
    }
    if wake <= now {
        return i18n.tr("now").to_owned();
    }
    let minutes = (wake.timestamp().div_euclid(60) - now.timestamp().div_euclid(60)).max(1);
    let (key, name, count) = match minutes {
        ..60 => ("{minutes}m", "minutes", minutes),
        60..1440 => ("{hours}h", "hours", (minutes + 59) / 60),
        _ => ("{days}d", "days", (minutes + 1439) / 1440),
    };
    i18n.tr_format(key, &[(name, &count.to_string())])
}

/// `SnoozePresetSetting`: a duration from now, or a local time on a named day.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum PresetSetting {
    After { minutes: u32 },
    At { day: String, time: String },
}

/// The server's `snoozePresets`, or the web's defaults.
pub(super) fn preset_settings(settings: Option<&Value>) -> Vec<PresetSetting> {
    settings
        .and_then(|s| s.get("snoozePresets"))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_else(|| {
            let after = |minutes| PresetSetting::After { minutes };
            let at = |day: &str, time: &str| PresetSetting::At {
                day: day.to_owned(),
                time: time.to_owned(),
            };
            vec![
                after(60),
                after(180),
                at("today", "18:00"),
                at("tomorrow", "09:00"),
                at("monday", "09:00"),
            ]
        })
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct SnoozePreset {
    pub setting: PresetSetting,
    pub label: String,
    /// The wake time as the menu shows it.
    pub when: String,
    pub until: DateTime<Utc>,
}

const WEEKDAYS: [(&str, &str, &str); 7] = [
    ("sunday", "Sunday", "Next Sunday"),
    ("monday", "Monday", "Next Monday"),
    ("tuesday", "Tuesday", "Next Tuesday"),
    ("wednesday", "Wednesday", "Next Wednesday"),
    ("thursday", "Thursday", "Next Thursday"),
    ("friday", "Friday", "Next Friday"),
    ("saturday", "Saturday", "Next Saturday"),
];

/// One preset as of `now`; `None` once a today option's time has passed.
pub(super) fn resolve_preset<Tz: TimeZone>(
    setting: &PresetSetting,
    now: &DateTime<Tz>,
    clock_24h: bool,
    i18n: &Catalog,
) -> Option<SnoozePreset>
where
    Tz::Offset: std::fmt::Display,
{
    let (wake, days_ahead) = match setting {
        PresetSetting::After { minutes } => {
            (now.clone() + Duration::minutes(i64::from(*minutes)), 0)
        }
        PresetSetting::At { day, time } => {
            let today = now.weekday().num_days_from_sunday() as u64;
            let days = match day.as_str() {
                "today" => 0,
                "tomorrow" => 1,
                name => {
                    let target = WEEKDAYS.iter().position(|(id, ..)| *id == name)? as u64;
                    match (target + 7 - today) % 7 {
                        0 => 7,
                        days => days,
                    }
                }
            };
            let clock = NaiveTime::parse_from_str(time, "%H:%M").ok()?;
            let date = now.date_naive().checked_add_days(Days::new(days))?;
            // A clock time a daylight-saving jump skips has no wake that day.
            let wake = now
                .timezone()
                .from_local_datetime(&date.and_time(clock))
                .earliest()?;
            if wake <= *now {
                return None;
            }
            (wake, days)
        }
    };
    let label = match setting {
        PresetSetting::After { minutes } => {
            let (message, count) = if minutes % 1440 == 0 {
                (
                    "{count, plural, one {In {count} day} other {In {count} days}}",
                    minutes / 1440,
                )
            } else if minutes % 60 == 0 {
                (
                    "{count, plural, one {In {count} hour} other {In {count} hours}}",
                    minutes / 60,
                )
            } else {
                (
                    "{count, plural, one {In {count} minute} other {In {count} minutes}}",
                    *minutes,
                )
            };
            plural(i18n, message, count as usize)
        }
        PresetSetting::At { day, time } => {
            let hour: u32 = time.get(..2).and_then(|h| h.parse().ok()).unwrap_or(0);
            let text = match days_ahead {
                0 if hour < 12 => "This morning",
                0 if hour < 17 => "This afternoon",
                0 => "This evening",
                1 => "Tomorrow",
                _ if day == "monday" => "Next week",
                _ => WEEKDAYS
                    .iter()
                    .find(|(id, ..)| id == day)
                    .map(|(_, name, next)| if days_ahead == 7 { *next } else { *name })?,
            };
            i18n.tr(text).to_owned()
        }
    };
    let clock = if clock_24h { "%H:%M" } else { "%-I:%M %p" };
    let time = wake.format(clock).to_string();
    // Durations and "Next week" don't name the wake day, so a wake on another day shows it.
    let names_day = matches!(setting, PresetSetting::At { day, .. }
        if !(days_ahead > 1 && day == "monday"));
    let when = if names_day || wake.date_naive() == now.date_naive() {
        time
    } else {
        let weekday = WEEKDAYS[wake.weekday().num_days_from_sunday() as usize].1;
        let short: String = i18n.tr(weekday).chars().take(3).collect();
        format!("{short} {time}")
    };
    Some(SnoozePreset {
        setting: setting.clone(),
        label,
        when,
        until: wake.with_timezone(&Utc),
    })
}

/// The snooze menu: soonest first, one row per wake minute.
pub(super) fn presets<Tz: TimeZone>(
    settings: &[PresetSetting],
    now: &DateTime<Tz>,
    clock_24h: bool,
    i18n: &Catalog,
) -> Vec<SnoozePreset>
where
    Tz::Offset: std::fmt::Display,
{
    let mut out: Vec<SnoozePreset> = settings
        .iter()
        .filter_map(|s| resolve_preset(s, now, clock_24h, i18n))
        .collect();
    let minute = |p: &SnoozePreset| p.until.timestamp().div_euclid(60);
    out.sort_by_key(minute);
    out.dedup_by_key(|p| minute(p));
    out
}

/// What the custom snooze dialog asks for (`CustomSnoozeInput`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum CustomSnooze<'a> {
    /// A local date as `YYYY-MM-DD` and a clock time as `HH:MM`.
    Date {
        date: &'a str,
        time: &'a str,
    },
    Duration {
        amount: &'a str,
        unit: CustomUnit,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CustomUnit {
    Minutes,
    Hours,
    Days,
}

fn has_shape(text: &str, shape: &str) -> bool {
    text.len() == shape.len()
        && text.bytes().zip(shape.bytes()).all(|(c, s)| match s {
            b'0' => c.is_ascii_digit(),
            _ => c == s,
        })
}

/// `resolveCustomSnooze`: the wake time for the dialog's input, or `None` when it is malformed,
/// names a time that does not exist (a daylight-saving gap or a rolled-over date) or is not
/// ahead of `now`.
pub(super) fn resolve_custom<Tz: TimeZone>(
    input: CustomSnooze,
    now: &DateTime<Tz>,
) -> Option<DateTime<Utc>> {
    let wake = match input {
        CustomSnooze::Duration { amount, unit } => {
            let amount: f64 = amount.trim().parse().ok()?;
            if !amount.is_finite() || amount <= 0.0 {
                return None;
            }
            let unit_ms = match unit {
                CustomUnit::Minutes => 60_000.0,
                CustomUnit::Hours => 3_600_000.0,
                CustomUnit::Days => 86_400_000.0,
            };
            let millis = (amount * unit_ms).min(i64::MAX as f64 / 2.0) as i64;
            now.with_timezone(&Utc)
                .checked_add_signed(Duration::milliseconds(millis))?
        }
        CustomSnooze::Date { date, time } => {
            if !has_shape(date, "0000-00-00") || !has_shape(time, "00:00") {
                return None;
            }
            let date = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
            let clock = NaiveTime::parse_from_str(time, "%H:%M").ok()?;
            now.timezone()
                .from_local_datetime(&date.and_time(clock))
                .earliest()?
                .with_timezone(&Utc)
        }
    };
    (wake > now.with_timezone(&Utc)).then_some(wake)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_custom_snooze_needs_a_real_time_ahead_of_now() {
        let now = Utc.with_ymd_and_hms(2026, 3, 10, 12, 0, 0).unwrap();
        let date = |date, time| resolve_custom(CustomSnooze::Date { date, time }, &now);
        let after = |amount, unit| resolve_custom(CustomSnooze::Duration { amount, unit }, &now);
        assert_eq!(
            date("2026-03-11", "09:30"),
            Some(Utc.with_ymd_and_hms(2026, 3, 11, 9, 30, 0).unwrap())
        );
        // Past, rolled over, and malformed dates are refused.
        assert_eq!(date("2026-03-10", "11:59"), None);
        assert_eq!(date("2026-02-30", "09:00"), None);
        assert_eq!(date("2026-3-11", "09:00"), None);
        assert_eq!(date("2026-03-11", "9:00"), None);
        assert_eq!(date("2026-03-11", "24:00"), None);
        assert_eq!(
            after("2", CustomUnit::Hours),
            Some(Utc.with_ymd_and_hms(2026, 3, 10, 14, 0, 0).unwrap())
        );
        assert_eq!(
            after("1.5", CustomUnit::Days),
            Some(Utc.with_ymd_and_hms(2026, 3, 12, 0, 0, 0).unwrap())
        );
        assert_eq!(after("0", CustomUnit::Minutes), None);
        assert_eq!(after("-3", CustomUnit::Minutes), None);
        assert_eq!(after("soon", CustomUnit::Minutes), None);
        assert_eq!(after("inf", CustomUnit::Days), None);
    }

    fn thread(extra: Value) -> ThreadShell {
        let mut value = json!({
            "id": "t", "projectId": "p", "title": "t", "providerInstanceId": "codex",
            "modelSelection": {"instanceId": "codex", "model": "a"},
            "runtimeMode": "full-access", "interactionMode": "default", "status": "completed",
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn at(iso: &str) -> DateTime<Utc> {
        time(iso).unwrap()
    }

    #[test]
    fn sections_follow_the_web_priority() {
        let now = at("2026-01-02T00:00:00Z");
        let of = |extra| section(&thread(extra), now);
        assert_eq!(of(json!({})), Section::Active);
        assert_eq!(
            of(json!({"pinnedAt": "2026-01-01T00:00:00Z"})),
            Section::Pinned
        );
        assert_eq!(
            of(json!({"pinnedAt": "2026-01-01T00:00:00Z", "settledOverride": "settled"})),
            Section::Settled
        );
        let later = "2026-01-03T00:00:00Z";
        assert_eq!(
            of(json!({"snoozedUntil": later, "settledOverride": "settled"})),
            Section::Snoozed
        );
        assert_eq!(
            of(json!({"snoozedUntil": "9999-12-31T00:00:00.000Z"})),
            Section::Hidden
        );
        assert_eq!(
            of(json!({"snoozedUntil": "2026-01-01T12:00:00Z"})),
            Section::Active
        );
    }

    #[test]
    fn a_new_failure_or_request_ends_a_snooze_early() {
        let now = at("2026-01-02T00:00:00Z");
        let snoozed = |extra: Value| {
            let mut value = json!({
                "snoozedUntil": "2026-01-03T00:00:00Z", "snoozedAt": "2026-01-01T12:00:00Z",
            });
            value
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            thread(value)
        };
        let failed = |at: &str| json!({"status": "failed", "latestRunCompletedAt": at});
        assert!(is_snoozed(&snoozed(failed("2026-01-01T11:00:00Z")), now));
        assert!(!is_snoozed(&snoozed(failed("2026-01-01T13:00:00Z")), now));
        let request = |kind: &str, at: &str| json!({"pendingRuntimeRequest": {"id": "r", "kind": kind, "createdAt": at}});
        // A question already waiting means "ask me later"; an approval never does.
        let old = "2026-01-01T11:00:00Z";
        assert!(is_snoozed(&snoozed(request("user_input", old)), now));
        assert!(!is_snoozed(&snoozed(request("command", old)), now));
    }

    #[test]
    fn a_woken_thread_says_so_until_it_is_seen() {
        let now = at("2026-01-02T00:00:00Z");
        let woke = |seen: Option<&str>| {
            is_woke(
                &thread(json!({"snoozedUntil": "2026-01-01T12:00:00Z", "lastVisitedAt": seen})),
                now,
            )
        };
        assert!(woke(None));
        assert!(woke(Some("2026-01-01T11:00:00Z")));
        assert!(!woke(Some("2026-01-01T12:00:00Z")));
    }

    #[test]
    fn presets_resolve_like_the_web_menu() {
        let i18n = Catalog::for_locale("en");
        // A Friday afternoon.
        let now = at("2026-12-04T17:30:00Z");
        let menu = presets(&preset_settings(None), &now, true, &i18n);
        let rows: Vec<(&str, &str)> = menu
            .iter()
            .map(|p| (p.label.as_str(), p.when.as_str()))
            .collect();
        // 6 PM today ties nothing: it comes before "In 1 hour".
        assert_eq!(
            rows,
            [
                ("This evening", "18:00"),
                ("In 1 hour", "18:30"),
                ("In 3 hours", "20:30"),
                ("Tomorrow", "09:00"),
                ("Next week", "Mon 09:00"),
            ]
        );
    }

    #[test]
    fn wake_labels_round_up_like_the_web() {
        let i18n = Catalog::for_locale("en");
        let now = at("2026-01-02T00:00:00Z");
        let label = |until| wake_label(until, now, &i18n);
        assert_eq!(label("2026-01-02T00:00:20Z"), "1m");
        assert_eq!(label("2026-01-02T01:01:00Z"), "2h");
        assert_eq!(label("2026-01-04T01:00:00Z"), "3d");
        assert_eq!(label("9999-12-31T00:00:00.000Z"), "Hidden");
    }

    #[test]
    fn a_waiting_guest_blocks_snooze_and_ends_one() {
        let snoozed = json!({
            "snoozedAt": "2026-01-02T00:00:00Z", "snoozedUntil": "2030-01-01T00:00:00Z",
        });
        let now = Utc.with_ymd_and_hms(2026, 3, 1, 0, 0, 0).unwrap();
        let quiet = thread(snoozed.clone());
        assert!(can_snooze(&quiet) && is_snoozed(&quiet, now));

        let mut waiting = snoozed;
        waiting["pendingGuestMessageCount"] = json!(1);
        let waiting = thread(waiting);
        assert!(!can_snooze(&waiting) && !is_snoozed(&waiting, now));
    }
}
