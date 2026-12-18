//! Usage: the web's `/usage` modal. The Limits view is native; Cost, Tokens and Details are not
//! yet, and say so.

mod pools;
mod view;

use std::time::{Duration, Instant};

use gpui_kit::Context;

use crate::app::{P0App, View};

/// How long an automatic refresh of the limits is not repeated, as on the web.
const REFRESH_AFTER: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum UsageTab {
    Cost,
    Tokens,
    #[default]
    Limits,
    Details,
}

impl UsageTab {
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
        self.open_modal(View::Usage, cx);
    }

    pub(crate) fn toggle_usage(&mut self, cx: &mut Context<Self>) {
        if self.view == View::Usage {
            self.close_modal(cx);
        } else {
            self.open_usage(cx);
        }
    }

    fn refresh_limits(&mut self) {
        self.usage_ui.refreshed = Some(Instant::now());
        self.bridge.refresh_providers("Usage");
    }
}
