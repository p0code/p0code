//! In-app toasts, drawn as the web's `components/ui/toast.tsx` does: a stack at the top right,
//! below the header, of cards with a leading icon, a title, a muted description and an action,
//! each with a round dismiss button on its corner.
//!
//! A toast slides in from the right over 500ms (`cubic-bezier(.22,1,.36,1)`) and slides out the
//! same way. It closes by itself after five seconds, which only count while the window has focus
//! and the pointer is off the stack (Base UI pauses on hover and blur). Several stack: the newest
//! in front, up to three, the older ones peeking from behind until the pointer is over the stack,
//! which spreads them out. GPUI has no transform, so a peeking card is drawn as a narrower strip
//! rather than a scaled copy, and the card has no backdrop blur.

use std::time::{Duration, Instant};

use gpui_kit::base::animation::cubic_bezier;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, BoxShadow, ClipboardItem, Context, Div, Hsla, InteractiveElement as _, IntoElement,
    MouseButton, ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    Window, div, point, px, relative, svg,
};
use p0_theme as tokens;

use super::P0App;
use super::notify;
use crate::a11y::Named as _;
use crate::theme::AppPalette;

/// Base UI's default `timeout`, which the web's provider leaves alone.
pub(super) const DEFAULT_TIMEOUT: Duration = Duration::from_millis(5000);
/// How many cards the stack shows (Base UI's default `limit`).
const LIMIT: usize = 3;
const SLIDE: Duration = Duration::from_millis(500);
/// `max-w-90`.
const WIDTH: f32 = 360.0;
/// `--toast-peek` and `--toast-gap`: `--spacing(3)`.
const PEEK: f32 = 12.0;
const GAP: f32 = 12.0;
/// `--workspace-topbar-height`, which the stack sits below.
const HEADER: f32 = 52.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Success,
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Action {
    OpenThread(String),
    RestoreDraft,
}

/// What a toast shows. `icon` and `tone` override the icon its kind has.
pub(super) struct Spec {
    pub kind: Kind,
    pub title: String,
    pub description: Option<String>,
    pub icon: Option<&'static str>,
    pub tone: Option<Kind>,
    pub action: Option<(String, Action)>,
    /// The thread it is about: it closes when the thread is opened or goes away.
    pub thread: Option<String>,
    /// Error text can be copied unless the toast opts out (`hideCopyButton`).
    pub copy: bool,
    /// `None` stays until dismissed.
    pub timeout: Option<Duration>,
}

impl Spec {
    pub(super) fn new(kind: Kind, title: impl Into<String>) -> Self {
        Self {
            kind,
            title: title.into(),
            description: None,
            icon: None,
            tone: None,
            action: None,
            thread: None,
            copy: kind == Kind::Error,
            timeout: Some(DEFAULT_TIMEOUT),
        }
    }
}

struct Toast {
    id: u64,
    spec: Spec,
    shown_at: Instant,
    /// Time left before it closes by itself, as of `counting_since`.
    remaining: Option<Duration>,
    counting_since: Option<Instant>,
    /// When it started to slide out.
    leaving: Option<Instant>,
}

#[derive(Default)]
pub(super) struct Toasts {
    items: Vec<Toast>,
    next_id: u64,
    /// The pointer is over the stack.
    pub(super) hovered: bool,
    /// The toast whose error was just copied.
    copied: Option<u64>,
}

/// The slide's progress, 0 to 1, by the web's curve.
fn slide_progress(elapsed: Duration) -> f32 {
    let t = (elapsed.as_secs_f32() / SLIDE.as_secs_f32()).clamp(0.0, 1.0);
    cubic_bezier(0.22, 1.0, 0.36, 1.0)(t)
}

impl Toasts {
    pub(super) fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub(super) fn add(&mut self, spec: Spec, now: Instant) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.items.push(Toast {
            id,
            remaining: spec.timeout,
            spec,
            shown_at: now,
            counting_since: None,
            leaving: None,
        });
        id
    }

    /// Starts a toast sliding out; it is dropped once it has.
    pub(super) fn close(&mut self, id: u64, now: Instant) {
        if let Some(toast) = self.items.iter_mut().find(|t| t.id == id) {
            toast.leaving.get_or_insert(now);
        }
    }

    pub(super) fn close_where(&mut self, now: Instant, mut test: impl FnMut(&Spec) -> bool) {
        for toast in &mut self.items {
            if test(&toast.spec) {
                toast.leaving.get_or_insert(now);
            }
        }
    }

    /// Whether any toast of `thread` is up, so a repeat does not stack another beside it.
    #[cfg(test)]
    pub(super) fn has_thread(&self, thread: &str) -> bool {
        self.items
            .iter()
            .any(|t| t.leaving.is_none() && t.spec.thread.as_deref() == Some(thread))
    }

    /// Moves the clocks to `now`: timeouts count down only while `counting`, closed ones are
    /// dropped once they have slid out. Returns when something next needs doing.
    pub(super) fn tick(&mut self, now: Instant, counting: bool) -> Option<Instant> {
        for toast in &mut self.items {
            if toast.leaving.is_some() {
                continue;
            }
            if let (Some(remaining), Some(since)) = (toast.remaining, toast.counting_since) {
                toast.remaining =
                    Some(remaining.saturating_sub(now.saturating_duration_since(since)));
            }
            toast.counting_since = counting.then_some(now);
            if toast.remaining == Some(Duration::ZERO) {
                toast.leaving = Some(now);
            }
        }
        self.items.retain(|t| {
            t.leaving
                .is_none_or(|at| now.saturating_duration_since(at) < SLIDE)
        });
        self.items
            .iter()
            .filter_map(|t| match t.leaving {
                Some(at) => Some(at + SLIDE),
                None => t.remaining.filter(|_| counting).map(|r| now + r),
            })
            .min()
    }

    /// Whether a card is sliding, which needs another frame.
    pub(super) fn animating(&self, now: Instant) -> bool {
        self.items
            .iter()
            .any(|t| t.leaving.is_some() || now.saturating_duration_since(t.shown_at) < SLIDE)
    }
}

fn tone_color(kind: Kind, palette: &AppPalette) -> Hsla {
    match kind {
        Kind::Success => palette.success,
        Kind::Error => palette.error,
        Kind::Warning => palette.warning_accent,
        Kind::Info => palette.info,
    }
}

fn kind_icon(kind: Kind) -> &'static str {
    match kind {
        Kind::Success => "circle-check",
        Kind::Error => "circle-alert",
        Kind::Warning => "triangle-alert",
        Kind::Info => "info",
    }
}

/// `shadow-xl shadow-black/25`.
fn shadow(fade: f32) -> Vec<BoxShadow> {
    vec![
        BoxShadow {
            color: Hsla::black().opacity(0.25 * fade * fade),
            offset: point(px(0.0), px(20.0)),
            blur_radius: px(25.0),
            spread_radius: px(-5.0),
            inset: false,
        },
        BoxShadow {
            color: Hsla::black().opacity(0.25 * fade * fade),
            offset: point(px(0.0), px(8.0)),
            blur_radius: px(10.0),
            spread_radius: px(-6.0),
            inset: false,
        },
    ]
}

fn surface(palette: &AppPalette, fade: f32) -> Div {
    div()
        .rounded(px(tokens::RADIUS_LG))
        .bg(palette.popover.opacity(fade))
        .border_1()
        .border_color(palette.foreground.opacity(0.1 * fade))
        .shadow(shadow(fade))
}

impl P0App {
    /// Shows a toast.
    pub(super) fn toast(&mut self, spec: Spec, cx: &mut Context<Self>) -> u64 {
        let id = self.toasts.add(spec, Instant::now());
        self.toast_tick(cx);
        id
    }

    pub(super) fn close_toast(&mut self, id: u64, cx: &mut Context<Self>) {
        self.toasts.close(id, Instant::now());
        self.toast_tick(cx);
    }

    pub(super) fn close_toasts_where(
        &mut self,
        test: impl FnMut(&Spec) -> bool,
        cx: &mut Context<Self>,
    ) {
        let before = self.toasts.is_empty();
        self.toasts.close_where(Instant::now(), test);
        if !before {
            self.toast_tick(cx);
        }
    }

    /// Runs the toasts' clocks and arms the one timer for what comes next.
    pub(super) fn toast_tick(&mut self, cx: &mut Context<Self>) {
        let now = Instant::now();
        let counting = self.window_active && !self.toasts.hovered;
        let next = self.toasts.tick(now, counting);
        if !self
            .toasts
            .items
            .iter()
            .any(|item| matches!(item.spec.action, Some((_, Action::RestoreDraft))))
        {
            self.expire_discarded_draft();
        }
        self.toast_timer = next.map(|at| {
            let delay = at.saturating_duration_since(now) + Duration::from_millis(20);
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(delay).await;
                this.update(cx, |app, cx| {
                    app.toast_tick(cx);
                    cx.notify();
                })
                .ok();
            })
        });
        cx.notify();
    }

    fn run_toast_action(&mut self, action: Action, window: &mut Window, cx: &mut Context<Self>) {
        match action {
            Action::RestoreDraft => self.undo_discard_draft(window, cx),
            Action::OpenThread(id) => {
                self.view = super::View::Chat;
                self.open_thread(id, cx);
                window.focus(&self.focus, cx);
            }
        }
    }

    pub(super) fn render_toasts(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if self.toasts.is_empty() {
            return None;
        }
        let now = Instant::now();
        let animate = !cx.reduce_motion();
        if animate && self.toasts.animating(now) {
            window.request_animation_frame();
        }
        let window_width = f32::from(window.viewport_size().width);
        // `--toast-inset`: 16px, and 32px from `sm`.
        let inset = if window_width >= 640.0 { 32.0 } else { 16.0 };
        let width = WIDTH.min(window_width - 2.0 * inset);

        // Newest first, those closing aside; only the first few are shown.
        let live: Vec<usize> = (0..self.toasts.items.len())
            .rev()
            .filter(|i| self.toasts.items[*i].leaving.is_none())
            .collect();
        let leaving: Vec<usize> = (0..self.toasts.items.len())
            .rev()
            .filter(|i| self.toasts.items[*i].leaving.is_some())
            .collect();
        let shown: Vec<usize> = live.iter().copied().take(LIMIT).collect();
        let expanded = self.toasts.hovered || shown.len() < 2;

        let mut column = div()
            .id("toast-stack")
            .relative()
            .w(px(width))
            .flex()
            .flex_col()
            .gap(px(GAP))
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                this.toasts.hovered = *hovered;
                this.toast_tick(cx);
            }));
        let mut peeks = Vec::new();
        for (rank, index) in shown.iter().copied().enumerate() {
            if !expanded && rank > 0 {
                // A strip of the card behind, `--toast-peek` further down than the one before,
                // and narrower by a tenth each (`--toast-scale`).
                let scale = (1.0 - rank as f32 * 0.1).max(0.0);
                peeks.push(
                    surface(palette, 1.0)
                        .absolute()
                        .top(relative(1.0))
                        .mt(px((rank as f32 - 1.0) * PEEK - tokens::RADIUS_LG))
                        .left(px(width * (1.0 - scale) / 2.0))
                        .w(px(width * scale))
                        .h(px(PEEK + tokens::RADIUS_LG))
                        .into_any_element(),
                );
                continue;
            }
            let toast = &self.toasts.items[index];
            column = column.child(self.toast_card(toast, palette, now, animate, cx));
        }
        // Behind the front card, so the card hides what the strips overlap.
        let mut stack = div().relative().flex().flex_col();
        for peek in peeks {
            stack = stack.child(peek);
        }
        stack = stack.child(column);
        // Cards that were closed slide out in their place.
        for index in leaving {
            let toast = &self.toasts.items[index];
            stack = stack.child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .w(px(width))
                    .child(self.toast_card(toast, palette, now, animate, cx)),
            );
        }
        Some(
            div()
                .id("toast-viewport")
                .absolute()
                .top(px(inset + HEADER))
                .right(px(inset))
                .w(px(width))
                .child(stack)
                .into_any_element(),
        )
    }

    fn toast_card(
        &self,
        toast: &Toast,
        palette: &AppPalette,
        now: Instant,
        animate: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = toast.id;
        let spec = &toast.spec;
        // The slide, and the fade that goes with it (`transition: transform .5s, opacity .5s`).
        let (slide, fade) = match (animate, toast.leaving) {
            (false, Some(_)) => (1.0, 0.0),
            (false, None) => (0.0, 1.0),
            (true, Some(at)) => {
                let out = slide_progress(now.saturating_duration_since(at));
                (out, 1.0 - out)
            }
            (true, None) => {
                let into = slide_progress(now.saturating_duration_since(toast.shown_at));
                (1.0 - into, into)
            }
        };
        let tone = spec.tone.unwrap_or(spec.kind);
        let color = tone_color(tone, palette);
        let icon = spec.icon.unwrap_or_else(|| kind_icon(spec.kind));
        let has_action = spec.action.is_some();
        let copyable = spec.copy && spec.kind == Kind::Error && spec.description.is_some();
        let trailing = has_action || copyable;

        let title_row = div()
            .flex()
            .min_w_0()
            .gap(px(8.0))
            .when(!trailing, |d| d.pr(px(24.0)))
            .child(
                div()
                    .flex_none()
                    .h(px(tokens::TEXT_SM.line_height))
                    .w(px(16.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        svg()
                            .path(SharedString::from(format!("icons/{icon}.svg")))
                            .size(px(16.0))
                            .text_color(color),
                    ),
            )
            .child(
                div()
                    .min_w_0()
                    .font_weight(gpui_kit::FontWeight::MEDIUM)
                    .child(SharedString::from(spec.title.clone())),
            );
        let mut text = div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(title_row);
        if let Some(description) = &spec.description {
            // `line-clamp-4` for a long error.
            let clamp = spec.kind == Kind::Error && description.chars().count() >= 180;
            text = text.child(
                div()
                    .min_w_0()
                    .text_color(palette.muted_foreground)
                    .when(clamp, |d| {
                        d.max_h(px(4.0 * tokens::TEXT_SM.line_height))
                            .overflow_hidden()
                    })
                    .child(SharedString::from(description.clone())),
            );
        }

        let mut controls = div().flex_none().flex().items_center().gap(px(6.0));
        if copyable {
            let text = spec.description.clone().unwrap_or_default();
            let copied = self.toasts.copied == Some(id);
            let label = if copied { "Copied error" } else { "Copy error" };
            controls = controls.child(
                div()
                    .id(SharedString::from(format!("toast-copy-{id}")))
                    .button_named(SharedString::from(self.i18n.tr(label).to_owned()))
                    .size(px(20.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .text_color(palette.muted_foreground.opacity(0.8))
                    .hover(|s| s.text_color(palette.muted_foreground))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
                        this.toasts.copied = Some(id);
                        cx.notify();
                    }))
                    .child(
                        svg()
                            .path(SharedString::from(if copied {
                                "icons/check.svg"
                            } else {
                                "icons/copy.svg"
                            }))
                            .size(px(12.0))
                            .text_color(if copied {
                                palette.success
                            } else {
                                palette.muted_foreground
                            }),
                    ),
            );
        }
        if let Some((label, action)) = &spec.action {
            let action = action.clone();
            controls = controls.child(
                div()
                    .id(SharedString::from(format!("toast-action-{id}")))
                    .button_named(SharedString::from(label.clone()))
                    .h(px(24.0))
                    .px(px(7.0))
                    .rounded(px(tokens::CONTROL_RADIUS))
                    .border_1()
                    .border_color(palette.primary)
                    .bg(palette.primary)
                    .text_color(palette.primary_foreground)
                    .text_size(px(tokens::TEXT_XS.size))
                    .font_weight(gpui_kit::FontWeight::MEDIUM)
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .hover(|s| s.bg(palette.primary.opacity(0.9)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.close_toast(id, cx);
                        this.run_toast_action(action.clone(), window, cx);
                    }))
                    .child(SharedString::from(label.clone())),
            );
        }

        let dismiss = div()
            .id(SharedString::from(format!("toast-close-{id}")))
            .button_named(SharedString::from(
                self.i18n.tr("Dismiss notification").to_owned(),
            ))
            .absolute()
            .top(px(-6.0))
            .right(px(-6.0))
            .size(px(24.0))
            .rounded_full()
            .border_1()
            .border_color(palette.border.opacity(0.6))
            .bg(palette.popover.opacity(0.92))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .text_color(palette.muted_foreground)
            .hover(|s| s.bg(palette.popover).text_color(palette.foreground))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _, _, cx| this.close_toast(id, cx)))
            .child(
                svg()
                    .path("icons/x.svg")
                    .size(px(12.0))
                    .text_color(palette.muted_foreground),
            );

        surface(palette, fade)
            .id(SharedString::from(format!("toast-{id}")))
            .relative()
            .w_full()
            // Slides in from beyond the right edge.
            .left(px(slide * (WIDTH + 32.0)))
            .opacity(fade)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(6.0))
                    .py(px(12.0))
                    .pl(px(14.0))
                    .pr(px(if trailing { 24.0 } else { 14.0 }))
                    .text_size(px(tokens::TEXT_SM.size))
                    .line_height(px(tokens::TEXT_SM.line_height))
                    .text_color(palette.foreground)
                    .child(text)
                    .when(trailing, |d| d.child(controls)),
            )
            .child(dismiss)
            .into_any_element()
    }
}

impl P0App {
    /// Tells the user of a thread that finished or needs them, as the web's
    /// `ThreadNotificationCoordinator` does while the app has focus: a toast, unless that thread
    /// is the one open. Turning the setting off drops what is up and what was seen, so turning it
    /// back on starts from a quiet baseline.
    pub(super) fn sync_notifications(&mut self, cx: &mut Context<Self>) {
        if !self.prefs.in_app_notifications_enabled {
            self.notifier = Default::default();
            self.notify_timer = None;
            self.close_toasts_where(|spec| spec.thread.is_some(), cx);
            return;
        }
        let now = chrono::Utc::now().timestamp_millis();
        let live = self.shell.synchronized
            && matches!(
                self.bridge.connection_state(),
                p0_client::ConnectionState::Connected
            );
        let mut fired = if live {
            self.notifier.observe(&self.shell.threads, now)
        } else {
            // What the shells say is stale until the connection is back.
            self.notifier.pause();
            Vec::new()
        };
        fired.extend(self.notifier.due(now));
        for (thread_id, kind) in fired {
            self.present_thread_toast(&thread_id, kind, cx);
        }
        // Threads that left the list take their toasts with them.
        let listed: std::collections::HashSet<String> = self
            .shell
            .threads
            .iter()
            .filter(|t| super::flow::is_live(t))
            .map(|t| t.id.clone())
            .collect();
        self.close_toasts_where(
            |spec| {
                spec.thread
                    .as_deref()
                    .is_some_and(|id| !listed.contains(id))
            },
            cx,
        );
        let next = self.notifier.next_due();
        if next != self.notify_timer.as_ref().map(|(at, _)| *at) {
            self.notify_timer = next.map(|at| {
                let delay = Duration::from_millis((at - now).max(0) as u64 + 50);
                let task = cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(delay).await;
                    this.update(cx, |app, cx| {
                        app.notify_timer = None;
                        app.sync_notifications(cx);
                    })
                    .ok();
                });
                (at, task)
            });
        }
    }

    fn present_thread_toast(
        &mut self,
        thread_id: &str,
        kind: notify::Kind,
        cx: &mut Context<Self>,
    ) {
        use notify::Status;
        let Some(thread) = self.shell.thread_by_id(thread_id) else {
            return;
        };
        let status = self.notifier.status(thread_id).unwrap_or(Status::Ready);
        // The thread already on screen needs no toast, and neither does one the user cannot see
        // changing while another app has focus.
        let open =
            self.view == super::View::Chat && self.selected_thread_id.as_deref() == Some(thread_id);
        if open || !self.window_active {
            return;
        }
        let t = |s: &str| self.i18n.tr(s).to_owned();
        let title = match (kind, status) {
            (notify::Kind::Completion, _) => t("Thread completed"),
            (_, Status::Approval) => t("Approval needed"),
            (_, Status::Limited) => t("Usage limit reached"),
            (_, Status::Failed) => t("Thread failed"),
            (_, Status::Request) => t("Guest request"),
            _ => t("Input needed"),
        };
        let (toast_kind, icon, tone) = match (kind, status) {
            (notify::Kind::Completion, _) => (Kind::Success, "circle-check", Kind::Success),
            (_, Status::Approval) => (Kind::Warning, "shield-question-mark", Kind::Warning),
            (_, Status::Limited) => (Kind::Warning, "circle-alert", Kind::Warning),
            (_, Status::Failed) => (Kind::Error, "circle-alert", Kind::Error),
            _ => (Kind::Warning, "message-circle-question-mark", Kind::Info),
        };
        let mut spec = Spec::new(toast_kind, title);
        spec.description = Some(thread.title.clone());
        spec.icon = Some(icon);
        spec.tone = Some(tone);
        spec.copy = false;
        spec.thread = Some(thread_id.to_owned());
        spec.action = Some((t("Open thread"), Action::OpenThread(thread_id.to_owned())));
        self.toast(spec, cx);
    }

    /// Shows what the bridge reports as an error toast, as the web does for a failed action. A
    /// message of the shape `label: reason` becomes the title and the description.
    pub(super) fn surface_errors(&mut self, cx: &mut Context<Self>) {
        let Some(notice) = self.bridge.take_notice() else {
            return;
        };
        let (title, description) = match notice.split_once(": ") {
            Some((label, reason)) => (self.i18n.tr(label).to_owned(), Some(reason.to_owned())),
            None => (notice, None),
        };
        let mut spec = Spec::new(Kind::Error, title);
        spec.description = description;
        // A failure stays until read, not for five seconds.
        spec.timeout = None;
        self.toast(spec, cx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(timeout: Option<Duration>) -> Spec {
        Spec {
            timeout,
            ..Spec::new(Kind::Success, "Thread completed")
        }
    }

    #[test]
    fn a_toast_closes_itself_after_five_seconds_of_being_watched() {
        let mut toasts = Toasts::default();
        let t0 = Instant::now();
        toasts.add(spec(Some(DEFAULT_TIMEOUT)), t0);
        assert_eq!(toasts.tick(t0, true), Some(t0 + DEFAULT_TIMEOUT));
        // Unwatched time does not count.
        let t1 = t0 + Duration::from_secs(2);
        assert_eq!(toasts.tick(t1, false), None);
        let t2 = t1 + Duration::from_secs(60);
        assert_eq!(toasts.tick(t2, true), Some(t2 + Duration::from_secs(3)));
        let t3 = t2 + Duration::from_secs(3);
        // It slides out, then goes.
        assert_eq!(toasts.tick(t3, true), Some(t3 + SLIDE));
        assert!(!toasts.is_empty());
        assert_eq!(toasts.tick(t3 + SLIDE, true), None);
        assert!(toasts.is_empty());
    }

    #[test]
    fn a_toast_without_a_timeout_stays_until_closed() {
        let mut toasts = Toasts::default();
        let t0 = Instant::now();
        let id = toasts.add(spec(None), t0);
        assert_eq!(toasts.tick(t0 + Duration::from_secs(3600), true), None);
        toasts.close(id, t0 + Duration::from_secs(3600));
        toasts.tick(t0 + Duration::from_secs(3601), true);
        assert!(toasts.is_empty());
    }

    #[test]
    fn closing_by_thread_leaves_the_others() {
        let mut toasts = Toasts::default();
        let t0 = Instant::now();
        let mut a = spec(None);
        a.thread = Some("a".into());
        let mut b = spec(None);
        b.thread = Some("b".into());
        toasts.add(a, t0);
        toasts.add(b, t0);
        assert!(toasts.has_thread("a"));
        toasts.close_where(t0, |s| s.thread.as_deref() == Some("a"));
        assert!(!toasts.has_thread("a"));
        assert!(toasts.has_thread("b"));
    }

    #[test]
    fn the_slide_runs_from_off_screen_to_rest() {
        assert_eq!(slide_progress(Duration::ZERO), 0.0);
        assert!((slide_progress(SLIDE) - 1.0).abs() < 1e-4);
        assert!(
            slide_progress(Duration::from_millis(100)) > 0.4,
            "it leads fast"
        );
    }
}
