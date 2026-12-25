//! The context usage ring beside the model pill (`ComposerUsageRing`): how full the open
//! thread's context window is, worked out as `deriveLatestContextWindowSnapshot` does. The web's
//! popover also holds the plan's limits and the thread's cost; here it opens the breakdown of
//! the context where the agent can count one.

use chrono::DateTime;
use gpui_kit::{
    AnyElement, Context, Hsla, InteractiveElement as _, IntoElement as _, ParentElement as _,
    PathBuilder, SharedString, StatefulInteractiveElement as _, Styled as _, canvas, div, point,
    px,
};
use p0_protocol::{
    ContextTokenUsage, ProviderThread, ThreadProjection, ThreadStatus, TurnItem, TurnItemStatus,
    format_context_tokens,
};
use p0_theme as tokens;

use super::P0App;
use crate::a11y::Named as _;
use crate::motion::Hint as _;
use crate::theme::AppPalette;

/// `RADIUS` and `strokeWidth` of the web's ring, in a 16px box.
const RADIUS: f32 = 6.0;
const STROKE: f32 = 2.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ContextUsage {
    used: u64,
    max: Option<u64>,
}

impl ContextUsage {
    fn used_percent(self) -> Option<u32> {
        let max = self.max.filter(|max| *max > 0)?;
        Some(
            (self.used as f64 / max as f64 * 100.0)
                .clamp(0.0, 100.0)
                .round() as u32,
        )
    }
}

fn millis(iso: &str) -> Option<i64> {
    Some(DateTime::parse_from_rfc3339(iso).ok()?.timestamp_millis())
}

/// The newest report among the turns of the active provider thread: a provider switch leaves the
/// previous provider's behind, and a rewound run describes context the conversation dropped.
fn reported_usage<'a>(
    projection: &'a ThreadProjection,
    provider_thread: Option<&ProviderThread>,
) -> Option<&'a ContextTokenUsage> {
    let dropped = |attempt: &str| {
        projection.attempts.iter().any(|a| {
            a.id == attempt
                && projection
                    .runs
                    .iter()
                    .any(|r| r.id == a.run_id && r.status == ThreadStatus::RolledBack)
        })
    };
    let newest = projection
        .provider_turns
        .iter()
        .filter(|turn| provider_thread.is_none_or(|t| t.id == turn.provider_thread_id))
        .filter_map(|turn| Some((turn, turn.token_usage.as_ref()?)))
        .filter(|(turn, _)| !turn.run_attempt_id.as_deref().is_some_and(dropped))
        .map(|(_, usage)| usage)
        // Of equal ones the last wins, since updates append.
        .max_by_key(|usage| usage.updated_at.as_deref().and_then(millis));
    if newest.is_some() || provider_thread.is_some_and(|t| t.context_usage.is_some()) {
        return newest;
    }
    // A fork starts with the context it took over.
    let from = projection
        .thread
        .forked_from
        .as_ref()
        .filter(|from| from.kind == "run")?;
    projection
        .context_transfers
        .iter()
        .find(|t| {
            t.kind == "fork"
                && t.target_thread_id == projection.thread.id
                && from.thread_id.as_ref() == Some(&t.source_thread_id)
                && t.source_point.run_id == from.run_id
                && t.source_provider_instance_id.as_ref()
                    == Some(&projection.thread.model_selection.instance_id)
                && (t.status == "pending"
                    || t.resolution
                        .as_ref()
                        .is_some_and(|r| r.strategy == "native_fork"))
        })?
        .source_token_usage
        .as_ref()
}

fn context_usage(projection: &ThreadProjection) -> Option<ContextUsage> {
    let active = projection.thread.active_provider_thread_id.as_deref();
    let provider_thread = projection
        .provider_threads
        .iter()
        .find(|t| Some(t.id.as_str()) == active);
    let live = reported_usage(projection, provider_thread);
    let stored = provider_thread.and_then(|t| Some((t, t.context_usage.as_ref()?)));

    // Newest first, without those of a provider thread the conversation left.
    let compactions = || {
        projection
            .visible_turn_items
            .iter()
            .rev()
            .filter_map(|row| match &row.item {
                TurnItem::Compaction {
                    status,
                    provider_thread_id,
                    completed_at,
                    updated_at,
                    after_token_count,
                    ..
                } if provider_thread
                    .zip(provider_thread_id.as_ref())
                    .is_none_or(|(active, id)| active.id == *id) =>
                {
                    let at = completed_at.as_ref().unwrap_or(updated_at);
                    Some((*status, at.as_str(), *after_token_count))
                }
                _ => None,
            })
    };
    let reported_at = match (live, stored) {
        (Some(live), _) => live.updated_at.as_deref(),
        (None, Some((thread, _))) => Some(thread.updated_at.as_str()),
        (None, None) => None,
    };
    if let Some((_, at, after)) =
        compactions().find(|(status, ..)| *status == TurnItemStatus::Completed)
        // What was reported before a compaction describes the context it discarded.
        && reported_at.is_none_or(|reported| millis(at) > millis(reported))
    {
        return Some(ContextUsage {
            used: after?,
            max: live
                .and_then(|u| u.max_tokens)
                .or_else(|| stored.and_then(|(_, u)| u.max_tokens)),
        });
    }
    if let Some(usage) = live.or(stored.map(|(_, usage)| usage)) {
        return Some(ContextUsage {
            used: usage.used_tokens,
            max: usage.max_tokens,
        });
    }
    compactions().find_map(|(_, _, after)| {
        Some(ContextUsage {
            used: after?,
            max: None,
        })
    })
}

/// The filled part starts at the top and runs clockwise.
fn ring(used: Option<u32>, palette: &AppPalette) -> AnyElement {
    let color = match used {
        Some(90..) => palette.error,
        Some(80..) => palette.warning_accent,
        _ => palette.muted_foreground,
    };
    let share = used.unwrap_or(0) as f32 / 100.0;
    let track = palette.foreground.opacity(0.15);
    canvas(
        |_, _, _| (),
        move |bounds, (), window, _| {
            let center = bounds.center();
            let mut arc = |share: f32, color: Hsla| {
                let at = |share: f32| {
                    let (sin, cos) = (share * std::f32::consts::TAU).sin_cos();
                    point(center.x + px(RADIUS * sin), center.y - px(RADIUS * cos))
                };
                let mut path = PathBuilder::stroke(px(STROKE));
                path.move_to(at(0.0));
                // One arc cannot say which way round a full circle goes.
                for end in [share / 2.0, share] {
                    path.arc_to(point(px(RADIUS), px(RADIUS)), px(0.0), false, true, at(end));
                }
                if let Ok(path) = path.build() {
                    window.paint_path(path, color);
                }
            };
            arc(1.0, track);
            if share > 0.0 {
                arc(share, color);
            }
        },
    )
    .size(px(16.0))
    .flex_none()
    .into_any_element()
}

impl P0App {
    /// The ring of the open thread; none until its agent reported what it uses.
    pub(crate) fn render_context_ring(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let thread_id = self.selected_thread_id()?;
        if self.thread.thread_id.as_deref() != Some(thread_id) {
            return None;
        }
        let usage = context_usage(self.thread.projection.as_ref()?)?;
        let used = usage.used_percent();
        let show_used = self.prefs.usage_display_mode == "used";
        let tokens_of = |value: u64| format_context_tokens(value as f64);
        let detail = match usage.max.filter(|max| *max > 0) {
            Some(max) if show_used => self.i18n.tr_format(
                "Context {used} / {max} used",
                &[("used", &tokens_of(usage.used)), ("max", &tokens_of(max))],
            ),
            Some(max) => self.i18n.tr_format(
                "Context {left} left of {max}",
                &[
                    ("left", &tokens_of(max.saturating_sub(usage.used))),
                    ("max", &tokens_of(max)),
                ],
            ),
            None => self
                .i18n
                .tr_format("Context {used} used", &[("used", &tokens_of(usage.used))]),
        };
        let shell = self.selected_shell().thread_by_id(thread_id);
        let opens = shell.is_some_and(|t| self.can_count_context(&self.selected_env, t));
        let slot = div()
            .id("composer-context-ring")
            .flex_none()
            .size(px(28.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(tokens::CONTROL_RADIUS))
            .hint(detail.clone())
            .child(ring(used, palette));
        if !opens {
            return Some(
                slot.role(gpui_kit::Role::Image)
                    .aria_label(SharedString::from(detail))
                    .into_any_element(),
            );
        }
        let label = match used {
            Some(used) => {
                let (text, percent) = if show_used {
                    ("{percent}% used", used)
                } else {
                    ("{percent}% left", 100 - used)
                };
                let percent = self
                    .i18n
                    .tr_format(text, &[("percent", &percent.to_string())]);
                self.i18n
                    .tr_format("Context {usage}, show usage", &[("usage", &percent)])
            }
            None => self.i18n.tr("Context and usage").to_owned(),
        };
        let (env, thread) = (self.selected_env.clone(), thread_id.to_owned());
        let hover = palette.row_hover;
        Some(
            slot.button_named(label)
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.open_context_breakdown(env.clone(), thread.clone(), window, cx)
                }))
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::queue::tests::{projection, run};
    use serde_json::{Value, json};

    fn turn(id: &str, provider_thread: &str, attempt: &str, used: u64, at: u32) -> Value {
        json!({
            "id": id, "providerThreadId": provider_thread, "runAttemptId": attempt,
            "ordinal": 1, "status": "completed",
            "tokenUsage": {
                "usedTokens": used, "maxTokens": 200_000,
                "updatedAt": format!("2026-01-01T00:{at:02}:00.000Z"),
            },
        })
    }

    fn compaction(status: &str, provider_thread: &str, after: Option<u64>, at: u32) -> Value {
        json!({
            "position": 0, "visibility": "local", "sourceThreadId": "t", "sourceItemId": "c",
            "item": {
                "type": "compaction", "id": "c", "threadId": "t", "ordinal": 1, "status": status,
                "providerThreadId": provider_thread, "afterTokenCount": after,
                "updatedAt": format!("2026-01-01T00:{at:02}:00.000Z"),
            },
        })
    }

    fn usage(extra: Value) -> Option<(u64, Option<u64>)> {
        context_usage(&projection(extra)).map(|u| (u.used, u.max))
    }

    #[test]
    fn the_newest_report_of_the_active_agent_counts() {
        let turns = json!([
            turn("1", "pt", "a-1", 10_000, 1),
            turn("2", "pt", "a-2", 50_000, 2),
            turn("3", "other", "a-3", 90_000, 3),
        ]);
        let kept = json!({ "providerTurns": turns });
        assert_eq!(usage(kept), Some((50_000, Some(200_000))));
        // Run 2 was rolled back, and its context with it.
        let rewound = json!({
            "providerTurns": turns,
            "runs": [run("1", 1, "completed", json!({})), run("2", 2, "rolled_back", json!({}))],
            "attempts": [{ "id": "a-1", "runId": "1" }, { "id": "a-2", "runId": "2" }],
        });
        assert_eq!(usage(rewound), Some((10_000, Some(200_000))));
        assert_eq!(usage(json!({})), None);
    }

    #[test]
    fn a_later_compaction_replaces_the_report() {
        let with = |item: Value| {
            usage(json!({
                "providerTurns": [turn("1", "pt", "a-1", 150_000, 5)],
                "visibleTurnItems": [item],
            }))
        };
        let reported = Some((150_000, Some(200_000)));
        let done = |after, at| compaction("completed", "pt", after, at);
        assert_eq!(with(done(Some(20_000), 6)), Some((20_000, Some(200_000))));
        assert_eq!(with(done(None, 6)), None);
        // At the same instant the report is the agent's own, made after compacting.
        assert_eq!(with(done(Some(20_000), 5)), reported);
        assert_eq!(with(compaction("running", "pt", Some(1), 6)), reported);
        assert_eq!(with(compaction("completed", "old", Some(1), 6)), reported);
    }

    #[test]
    fn percent_is_clamped_and_needs_a_window() {
        let percent = |used, max| ContextUsage { used, max }.used_percent();
        assert_eq!(percent(250, Some(200)), Some(100));
        assert_eq!(percent(1_010, Some(2_000)), Some(51));
        assert_eq!(percent(5, None), None);
        assert_eq!(percent(5, Some(0)), None);
    }
}
