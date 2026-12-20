//! Usage: the web's `/usage` modal. Limits, Cost and Tokens are native; Details is not yet, and
//! says so.

mod access;
mod costs;
mod pools;
mod totals;
mod view;

use std::collections::HashMap;
use std::time::{Duration, Instant};

use gpui_kit::Context;
use p0_protocol::{RPC_SERVER_GET_USAGE_SUMMARY, UsageSummary, UsageSummaryInput};

use crate::app::{P0App, View};
use totals::{ContractMismatch, DEFAULT_PERIOD, Merged, Zone};

/// How long an automatic refresh of the limits is not repeated, as on the web.
const REFRESH_AFTER: Duration = Duration::from_secs(5 * 60);
/// How old a scan the server may answer an automatic read with (`USAGE_MAX_STALE_MS`).
const USAGE_MAX_STALE_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum UsageTab {
    Cost,
    Tokens,
    #[default]
    Limits,
    Details,
}

impl UsageTab {
    fn charted(self) -> bool {
        matches!(self, Self::Cost | Self::Tokens)
    }

    const ALL: [(Self, &'static str); 4] = [
        (Self::Cost, "Cost"),
        (Self::Tokens, "Tokens"),
        (Self::Limits, "Limits"),
        (Self::Details, "Details"),
    ];
}

#[derive(Default)]
pub struct UsageUiState {
    tab: UsageTab,
    /// What countdowns and pace are measured from. It moves on opening and refreshing, so an
    /// open page does not repaint by itself.
    now: i64,
    refreshed: Option<Instant>,
    refreshing: bool,
    costs: CostsState,
    saving_access: bool,
}

/// One period's summary, merged once when it lands.
pub(crate) struct LoadedUsage {
    window: UsageSummaryInput,
    zone: Zone,
    summary: UsageSummary,
    merged: Result<Merged, ContractMismatch>,
    /// More is coming: a source still answers from a cached scan.
    partial: bool,
    at: Instant,
}

/// The Cost and Tokens views: the chosen period and what each period last read.
pub(crate) struct CostsState {
    period: u16,
    by_time: bool,
    loaded: HashMap<u16, LoadedUsage>,
    /// The period whose figures are on screen, which lags `period` while it loads.
    shown: Option<u16>,
    loading: bool,
    /// The period the read in flight is for.
    loading_period: u16,
    error: Option<String>,
    generation: u64,
}

impl Default for CostsState {
    fn default() -> Self {
        Self {
            period: DEFAULT_PERIOD,
            by_time: false,
            loaded: HashMap::new(),
            shown: None,
            loading: false,
            loading_period: DEFAULT_PERIOD,
            error: None,
            generation: 0,
        }
    }
}

/// A `notModified` reply keeps the buckets of the summary it was checked against.
fn hydrate(mut reply: UsageSummary, base: Option<&UsageSummary>) -> UsageSummary {
    if reply.not_modified == Some(true)
        && let Some(base) = base
    {
        reply.buckets = base.buckets.clone();
        reply.not_modified = None;
    }
    reply
}

impl P0App {
    pub(crate) fn open_usage(&mut self, cx: &mut Context<Self>) {
        self.usage_ui.now = chrono::Utc::now().timestamp_millis();
        if self.usage_ui.tab == UsageTab::Limits
            && self
                .usage_ui
                .refreshed
                .is_none_or(|at| at.elapsed() >= REFRESH_AFTER)
        {
            self.refresh_limits();
        }
        if self.usage_ui.tab.charted() {
            self.ensure_usage_loaded(cx);
        }
        self.open_modal(View::Usage, cx);
    }

    pub(crate) fn usage_shortcut(
        &mut self,
        event: &gpui_kit::KeyDownEvent,
        cx: &mut Context<Self>,
    ) {
        use gpui_kit::Modifiers;
        let key = &event.keystroke;
        let period_modifiers = if cfg!(target_os = "macos") {
            Modifiers::command_shift()
        } else {
            Modifiers::control_shift()
        };
        if key.modifiers == Modifiers::default() {
            let tab = match key.key.as_str() {
                "c" => UsageTab::Cost,
                "t" => UsageTab::Tokens,
                "l" => UsageTab::Limits,
                _ => return,
            };
            self.select_usage_tab(tab, cx);
        } else if self.usage_ui.tab.charted()
            && (key.modifiers == period_modifiers
                || (key.modifiers == Modifiers::secondary_key(cx)
                    && matches!(key.key.as_str(), "!" | "@" | "#" | "$" | "%")))
        {
            let index = match key.key.as_str() {
                "1" | "!" => 0,
                "2" | "@" => 1,
                "3" | "#" => 2,
                "4" | "$" => 3,
                "5" | "%" => 4,
                _ => return,
            };
            self.select_usage_period(totals::PERIODS[index].0, cx);
        } else {
            return;
        }
        cx.stop_propagation();
    }

    fn select_usage_tab(&mut self, tab: UsageTab, cx: &mut Context<Self>) {
        self.usage_ui.tab = tab;
        if tab == UsageTab::Limits {
            self.usage_ui.now = chrono::Utc::now().timestamp_millis();
        }
        if tab.charted() {
            self.ensure_usage_loaded(cx);
        }
        cx.notify();
    }

    fn select_usage_period(&mut self, period: u16, cx: &mut Context<Self>) {
        if self.usage_ui.costs.period != period {
            self.usage_ui.costs.period = period;
            self.ensure_usage_loaded(cx);
        }
        cx.notify();
    }

    /// Reads the chosen period unless what it holds still covers today and is recent.
    fn ensure_usage_loaded(&mut self, cx: &mut Context<Self>) {
        let costs = &mut self.usage_ui.costs;
        if costs.loading && costs.loading_period == costs.period {
            return;
        }
        let (window, _) = totals::make_window(costs.period, chrono::Utc::now());
        let current = costs
            .loaded
            .get(&costs.period)
            .is_some_and(|loaded| loaded.window == window && loaded.at.elapsed() < REFRESH_AFTER);
        if current {
            costs.generation += 1;
            costs.loading = false;
            costs.shown = Some(costs.period);
            costs.error = None;
        } else {
            self.load_usage(false, cx);
        }
    }

    /// The web's `usageSummary` query: a provisional answer from the last scan first, then one
    /// the server may reuse from a recent scan, then one that waits for slow sources. A forced
    /// read skips the provisional answer and any reuse.
    fn load_usage(&mut self, forced: bool, cx: &mut Context<Self>) {
        let costs = &mut self.usage_ui.costs;
        let period = costs.period;
        let (window, zone) = totals::make_window(period, chrono::Utc::now());
        costs.generation += 1;
        costs.loading = true;
        costs.loading_period = period;
        costs.error = None;
        let generation = costs.generation;
        let base = (!forced)
            .then(|| costs.loaded.get(&period).map(|l| l.summary.clone()))
            .flatten();
        let bridge = self.bridge.clone();
        let ask = move |input: UsageSummaryInput| {
            bridge.query_local::<_, UsageSummary>(RPC_SERVER_GET_USAGE_SUMMARY, input)
        };
        cx.spawn(async move |this, cx| {
            let publish =
                |summary: Result<UsageSummary, String>, done: bool, cx: &mut gpui_kit::AsyncApp| {
                    this.update(cx, |app, cx| {
                        app.usage_read(generation, period, &window, zone, summary, done, cx)
                    })
                    .ok();
                };
            let mut base = base;
            if base.is_none() && !forced {
                let mut provisional = window.clone();
                provisional.provisional = Some(true);
                if let Ok(summary) = ask(provisional).await {
                    let settled = summary.settled();
                    publish(Ok(summary.clone()), settled, cx);
                    if settled {
                        return;
                    }
                    base = Some(summary);
                }
            }
            let max_stale_ms = (!forced).then_some(USAGE_MAX_STALE_MS);
            let mut read = window.clone();
            read.max_stale_ms = max_stale_ms;
            read.if_revision = base.as_ref().and_then(|b| b.revision.clone());
            let summary = match ask(read).await {
                Ok(reply) => hydrate(reply, base.as_ref()),
                Err(err) => return publish(Err(err), true, cx),
            };
            if summary.settled() {
                return publish(Ok(summary), true, cx);
            }
            publish(Ok(summary.clone()), false, cx);
            let mut follow = window.clone();
            follow.await_refresh = Some(true);
            follow.max_stale_ms = max_stale_ms;
            follow.if_revision = summary.revision.clone();
            // Slow sources that fail to refresh leave the answer already shown.
            let last = ask(follow)
                .await
                .map(|reply| hydrate(reply, Some(&summary)))
                .unwrap_or(summary);
            publish(Ok(last), true, cx);
        })
        .detach();
    }

    #[allow(clippy::too_many_arguments)]
    fn usage_read(
        &mut self,
        generation: u64,
        period: u16,
        window: &UsageSummaryInput,
        zone: Zone,
        summary: Result<UsageSummary, String>,
        done: bool,
        cx: &mut Context<Self>,
    ) {
        let costs = &mut self.usage_ui.costs;
        if costs.generation != generation {
            return;
        }
        if done {
            costs.loading = false;
        }
        match summary {
            Ok(summary) => {
                let merged = totals::merge(&summary);
                let partial = !summary.settled() && !done;
                costs.loaded.insert(
                    period,
                    LoadedUsage {
                        window: window.clone(),
                        zone,
                        summary,
                        merged,
                        partial,
                        at: Instant::now(),
                    },
                );
                costs.shown = Some(period);
            }
            Err(err) => costs.error = Some(err),
        }
        cx.notify();
    }

    pub(crate) fn toggle_usage(&mut self, cx: &mut Context<Self>) {
        if self.view == View::Usage {
            self.close_modal(cx);
        } else {
            self.open_usage(cx);
        }
    }

    fn refresh_usage(&mut self, cx: &mut Context<Self>) {
        if self.usage_ui.tab.charted() {
            if !self.usage_ui.costs.loading {
                self.load_usage(true, cx);
            }
        } else {
            self.usage_ui.now = chrono::Utc::now().timestamp_millis();
            self.refresh_limits();
        }
        cx.notify();
    }

    fn refresh_limits(&mut self) {
        self.usage_ui.refreshed = Some(Instant::now());
        self.bridge.refresh_providers("Usage");
    }
}
