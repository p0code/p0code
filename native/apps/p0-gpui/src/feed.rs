//! Thread feed: a measured virtual list (`MessageScroller`) that follows the tail unless the
//! user scrolled up. Rows are re-measured only when their signature changes (content, status,
//! expansion), so streaming one message never re-lays out the others.

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash as _, Hasher as _};
use std::ops::Range;
use std::time::Duration;

use gpui_kit::component::message_scroller::MessageScrollerState;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, AppContext as _, ClipboardItem, Context, Entity, FontWeight,
    InteractiveElement as _, IntoElement, ObjectFit, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, StyledImage as _, Task, Window, div, img, px,
    relative, svg,
};
use p0_i18n::{Catalog, Key};
use p0_protocol::{AttachmentType, ChatAttachment, ProjectedTurnItem, TurnItem};

use crate::a11y::Named as _;
use crate::app::P0App;
use crate::app::rewind::RewindIntent;
use crate::attachments::{FeedImageState, file_badge, human_size};
use crate::md_view::{BODY_LINE, BODY_SIZE, MdStyle, icon_button};
use crate::motion::Hint as _;
use crate::theme::AppPalette;
use crate::timeline::{
    DisplayRow, PlannedRow, elapsed_ms, format_duration, plan_rows, push_guest_rows,
};
use crate::work_rows::FullItem;

/// Above the first row, so it starts where the web's does under its header.
pub const TOP_PADDING: f32 = 24.0;

/// Where the chat lane sits in a main area `width` px wide: the web's `resolveChatCanvasLayout`
/// at its default, with the thread details card docked at the right whenever it fits
/// (`DETAILS_CARD_CLEARANCE` 32, padding 48, minimum chat width 640). Returns `(left, width)`.
pub fn chat_lane(width: f32) -> (f32, f32) {
    const PADDING: f32 = 48.0;
    const CLEARANCE: f32 = 32.0;
    const MIN_CHAT: f32 = 640.0;
    let card = p0_theme::THREAD_DETAILS_PANEL_WIDTH + p0_theme::WORKSPACE_GUTTER;
    let lane_right = if width - card - CLEARANCE - PADDING >= MIN_CHAT {
        width - card - CLEARANCE
    } else {
        width - PADDING
    };
    let centered = (width - PADDING * 2.0).min(p0_theme::CHAT_CONTENT_MAX_WIDTH);
    let lane = centered.min(lane_right - PADDING).max(0.0);
    // Never past the window's own edge, however narrow the window is.
    let left = ((width - lane) / 2.0)
        .min(lane_right - lane)
        .max(PADDING.min((width - lane) / 2.0));
    (left, lane)
}

pub struct FeedState {
    pub state: Entity<MessageScrollerState>,
    rows: Vec<(String, u64)>,
    display: Vec<PlannedRow>,
    thread_id: Option<String>,
    /// Full records of expanded tool lines, by row id.
    pub details: HashMap<String, FullItem>,
    /// The copy button showing its check.
    pub copied: Option<String>,
    copied_reset: Option<Task<()>>,
    /// Repaints once a second while a "Working for" header counts up.
    ticker: Option<Task<()>>,
}

impl FeedState {
    pub fn new(cx: &mut Context<P0App>) -> Self {
        Self {
            state: cx.new(|cx| MessageScrollerState::new(0, cx)),
            rows: Vec::new(),
            display: Vec::new(),
            thread_id: None,
            details: HashMap::new(),
            copied: None,
            copied_reset: None,
            ticker: None,
        }
    }

    /// Makes the next sync start the list over, whatever thread it held.
    pub fn forget_thread(&mut self) {
        self.thread_id = None;
        self.rows.clear();
    }

    pub(crate) fn display(&self) -> &[PlannedRow] {
        &self.display
    }

    pub fn follow_tail(&self, cx: &mut App) {
        self.state.update(cx, |s, cx| s.scroll_to_end(cx));
    }
}

/// What changed between two lists of `(row id, signature)`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct FeedPlan {
    /// Rows from the first differing id on are replaced by this many new rows.
    pub splice: Option<(Range<usize>, usize)>,
    /// Surviving rows whose signature changed.
    pub remeasure: Vec<usize>,
}

pub fn plan_feed_update(old: &[(String, u64)], new: &[(String, u64)]) -> FeedPlan {
    let prefix = old.iter().zip(new).take_while(|(a, b)| a.0 == b.0).count();
    // Rows added in front (earlier turns) leave the ones behind them where they were read.
    let suffix = match prefix {
        0 => old
            .iter()
            .rev()
            .zip(new.iter().rev())
            .take_while(|(a, b)| a.0 == b.0)
            .count(),
        _ => 0,
    };
    let (old_end, new_end) = (old.len() - suffix, new.len() - suffix);
    FeedPlan {
        splice: (prefix < old_end || prefix < new_end).then(|| (prefix..old_end, new_end - prefix)),
        remeasure: (0..prefix)
            .filter(|&i| old[i].1 != new[i].1)
            .chain(
                (0..suffix)
                    .filter(|&i| old[old_end + i].1 != new[new_end + i].1)
                    .map(|i| new_end + i),
            )
            .collect(),
    }
}

/// Everything a row's height depends on.
pub fn row_signature(row: &ProjectedTurnItem, expanded: bool, extra: u64) -> u64 {
    let mut h = DefaultHasher::new();
    row.item.updated_at().hash(&mut h);
    expanded.hash(&mut h);
    extra.hash(&mut h);
    match &row.item {
        TurnItem::UserMessage {
            text, attachments, ..
        } => {
            text.hash(&mut h);
            attachments.len().hash(&mut h);
            for att in attachments {
                att.id.hash(&mut h);
                att.kind.hash(&mut h);
                att.name.hash(&mut h);
                att.size_bytes.hash(&mut h);
            }
        }
        TurnItem::AssistantMessage {
            text, streaming, ..
        }
        | TurnItem::Reasoning {
            text, streaming, ..
        } => {
            text.hash(&mut h);
            streaming.hash(&mut h);
        }
        TurnItem::ProposedPlan { markdown, .. } => markdown.hash(&mut h),
        TurnItem::CommandExecution { output, status, .. } => {
            output.as_ref().map(String::len).hash(&mut h);
            std::mem::discriminant(status).hash(&mut h);
        }
        TurnItem::SecretRequest { secret_status, .. } => {
            std::mem::discriminant(secret_status).hash(&mut h)
        }
        TurnItem::HandoffRequest {
            handoff_status,
            accepted_label,
            ..
        } => {
            std::mem::discriminant(handoff_status).hash(&mut h);
            accepted_label.hash(&mut h);
        }
        _ => {}
    }
    h.finish()
}

impl P0App {
    fn item_at(&self, ix: usize) -> Option<&ProjectedTurnItem> {
        self.thread.projection.as_ref()?.visible_turn_items.get(ix)
    }

    fn planned_signature(&self, planned: &PlannedRow) -> u64 {
        let mut h = DefaultHasher::new();
        planned.gap.to_bits().hash(&mut h);
        planned.terminal.hash(&mut h);
        let expanded = self.expanded_items.contains(&planned.id);
        match &planned.row {
            DisplayRow::Item(ix) | DisplayRow::Member(ix) => {
                let Some(row) = self.item_at(*ix) else {
                    return h.finish();
                };
                let mut extra = self.cards.signature(&row.item, &self.thread);
                // A delegated task's thread becomes openable once the link names are read.
                if let TurnItem::Subagent {
                    remote_child: Some(remote),
                    ..
                } = &row.item
                {
                    extra ^= u64::from(self.remote_task_target(remote).is_some()) << 2;
                }
                if let TurnItem::UserMessage { attachments, .. } = &row.item
                    && !attachments.is_empty()
                {
                    extra ^= self.attachment_images.signature_for(attachments);
                }
                // Unwrapped code blocks change the row's height.
                let unwrapped = format!("nowrap:{}-", row.source_item_id);
                for key in self
                    .expanded_items
                    .iter()
                    .filter(|k| k.starts_with(&unwrapped))
                {
                    let mut k = DefaultHasher::new();
                    key.hash(&mut k);
                    extra ^= k.finish();
                }
                self.feed
                    .details
                    .get(&row.source_item_id)
                    .map(|d| d.loading)
                    .hash(&mut h);
                row_signature(row, expanded, extra).hash(&mut h);
            }
            DisplayRow::Group { members, open, .. } => {
                open.hash(&mut h);
                for ix in members {
                    if let Some(row) = self.item_at(*ix) {
                        row.item.updated_at().hash(&mut h);
                    }
                }
                members.len().hash(&mut h);
            }
            DisplayRow::Fold {
                elapsed_ms, open, ..
            } => (elapsed_ms, open).hash(&mut h),
            DisplayRow::Working { started_at, .. } => started_at.hash(&mut h),
            DisplayRow::GuestPending { message_id } => {
                self.guest.busy.contains(message_id).hash(&mut h);
            }
        }
        h.finish()
    }

    /// Brings the scroller in line with the open thread.
    pub(crate) fn sync_feed(&mut self, cx: &mut Context<Self>) {
        let mut display = self
            .thread
            .projection
            .as_ref()
            .map(|p| plan_rows(&p.visible_turn_items, &p.runs, &self.expanded_items))
            .unwrap_or_default();
        // Only the owner answers a guest, so a thread read from a linked machine shows none.
        if !self.reading_linked()
            && let Some(share) = self
                .thread
                .projection
                .as_ref()
                .and_then(|p| p.thread.guest_share.as_ref())
        {
            push_guest_rows(&mut display, share.pending().map(|m| m.id.as_str()));
        }
        let mut rows: Vec<(String, u64)> = display
            .iter()
            .map(|d| (d.id.clone(), self.planned_signature(d)))
            .collect();
        // The first row carries "Load earlier turns" above it.
        if self.reading_linked()
            && let Some(first) = rows.first_mut()
        {
            let mut h = DefaultHasher::new();
            first.1.hash(&mut h);
            self.thread.history_cursor.is_some().hash(&mut h);
            self.thread.history_loading.hash(&mut h);
            self.thread.history_failed.hash(&mut h);
            first.1 = h.finish();
        }
        let working = display
            .iter()
            .any(|d| matches!(d.row, DisplayRow::Working { .. }));
        self.feed.display = display;
        self.tick_while(working, cx);

        let switched = self.feed.thread_id != self.thread.thread_id;
        self.sync_rewind_targets(switched);
        self.sync_find(switched, cx);
        if switched {
            self.feed.thread_id.clone_from(&self.thread.thread_id);
            self.md_cache.clear();
            crate::math_render::clear(cx);
            self.feed.details.clear();
            let count = rows.len();
            self.feed.rows = rows;
            self.feed.state.update(cx, |s, cx| s.reset(count, cx));
            return;
        }
        let plan = plan_feed_update(&self.feed.rows, &rows);
        self.feed.rows = rows;
        if plan == FeedPlan::default() {
            return;
        }
        self.feed.state.update(cx, |s, cx| {
            for ix in &plan.remeasure {
                s.remeasure_items(*ix..*ix + 1, cx);
            }
            if let Some((range, count)) = plan.splice {
                s.splice(range, count, cx);
            }
        });
    }

    fn tick_while(&mut self, working: bool, cx: &mut Context<Self>) {
        if !working {
            self.feed.ticker = None;
        } else if self.feed.ticker.is_none() {
            self.feed.ticker = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        break;
                    }
                }
            }));
        }
    }

    pub fn toggle_item_expanded(&mut self, item_id: String, cx: &mut Context<Self>) {
        if !self.expanded_items.remove(&item_id) {
            self.expanded_items.insert(item_id);
        }
        self.sync_feed(cx);
        cx.notify();
    }

    pub(crate) fn copy_with_feedback(&mut self, key: String, text: String, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.feed.copied = Some(key);
        self.feed.copied_reset = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(1200))
                .await;
            let _ = this.update(cx, |this, cx| {
                this.feed.copied = None;
                cx.notify();
            });
        }));
        cx.notify();
    }

    /// The chat lane of the main area as it is laid out now: `(left, width)`.
    pub(crate) fn lane(&self, window: &Window) -> (f32, f32) {
        let width = f32::from(window.viewport_size().width)
            - self.sidebar_width()
            // The panel belongs to a thread; without one it is not drawn and takes no room.
            - self.selected_thread_id().map_or(0.0, |_| self.right_panel.width());
        let (left, lane) = chat_lane(width);
        if self.details_docked(window) {
            (left, lane)
        } else {
            // Without the card the column stays centred.
            let centred = (width - 96.0).clamp(0.0, p0_theme::CHAT_CONTENT_MAX_WIDTH);
            ((width - centred) / 2.0, centred)
        }
    }

    pub(crate) fn render_feed_row(
        &mut self,
        ix: usize,
        palette: AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(planned) = self.feed.display.get(ix).cloned() else {
            return div().into_any_element();
        };
        let (left, lane) = self.lane(window);
        let earlier = (ix == 0)
            .then(|| self.render_load_earlier(&palette, cx))
            .flatten();
        let inner = match &planned.row {
            DisplayRow::Item(item_ix) => match self.item_at(*item_ix).cloned() {
                Some(row) => self.render_turn_item(&row, planned.terminal, &palette, window, cx),
                None => return div().into_any_element(),
            },
            DisplayRow::Member(item_ix) => match self.item_at(*item_ix).cloned() {
                Some(row) => self.render_work_item(&row, true, &palette, window, cx),
                None => return div().into_any_element(),
            },
            DisplayRow::Group {
                members,
                open,
                live,
            } => self.render_group(&planned.id, members, *open, *live, &palette, cx),
            DisplayRow::Fold {
                run_id,
                elapsed_ms,
                open,
            } => self.render_fold(run_id, *elapsed_ms, *open, &palette, cx),
            DisplayRow::Working { started_at, .. } => {
                self.render_working(started_at.as_deref(), &palette)
            }
            DisplayRow::GuestPending { message_id } => {
                self.render_guest_pending(message_id, &palette, cx)
            }
        };
        div()
            .w_full()
            .pl(px(left))
            .pb(px(planned.gap))
            .relative()
            .child(div().w(px(lane)).children(earlier).child(inner))
            .children(self.row_probe(ix))
            .into_any_element()
    }

    /// "Worked for 5.2s ›": the run's work, folded; a rule closes the row.
    fn render_fold(
        &self,
        run_id: &str,
        elapsed: Option<i64>,
        open: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let label = match elapsed {
            Some(ms) => self.i18n.tr_format(
                "Worked for {duration}",
                &[("duration", &format_duration(ms))],
            ),
            None => self.i18n.tr("Worked").to_owned(),
        };
        let key = crate::timeline::fold_key(run_id);
        let muted = palette.muted_foreground;
        let fg = palette.foreground;
        header_row(palette)
            .child(
                div()
                    .id(SharedString::from(format!("fold-{run_id}")))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .px(px(4.0))
                    .cursor_pointer()
                    .hover(move |s| s.text_color(fg))
                    .on_click(
                        cx.listener(move |this, _, _, cx| {
                            this.toggle_item_expanded(key.clone(), cx)
                        }),
                    )
                    .child(SharedString::from(label))
                    .child(
                        svg()
                            .path(if open {
                                "icons/chevron-down.svg"
                            } else {
                                "icons/chevron-right.svg"
                            })
                            .size(px(14.0))
                            .text_color(muted),
                    ),
            )
            .into_any_element()
    }

    /// "Working for 14s", counting up while the run is live.
    fn render_working(&self, started_at: Option<&str>, palette: &AppPalette) -> AnyElement {
        let elapsed = started_at.and_then(|at| elapsed_ms(at, &chrono::Utc::now().to_rfc3339()));
        let label = match elapsed {
            // Whole seconds: the label ticks once a second.
            Some(ms) => self.i18n.tr_format(
                "Working for {duration}",
                &[("duration", &format_duration((ms / 1000).max(1) * 1000))],
            ),
            None => self.i18n.get(Key::Working).to_owned(),
        };
        header_row(palette)
            .child(div().px(px(4.0)).child(SharedString::from(label)))
            .into_any_element()
    }

    /// The row of actions under a message, shown while the row is hovered like the web.
    fn message_actions(&self, group: &SharedString) -> gpui_kit::Div {
        div()
            .h(px(24.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .text_size(px(p0_theme::TEXT_XS.size))
            .opacity(0.0)
            .group_hover(group.clone(), |s| s.opacity(1.0))
    }

    #[allow(clippy::too_many_arguments)]
    fn render_user_message(
        &mut self,
        item_id: &str,
        text: &str,
        guest: Option<&str>,
        attachments: &[ChatAttachment],
        updated_at: &str,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let group = SharedString::from(format!("msg-{item_id}"));
        let mut stack = div()
            .group(group.clone())
            .w_full()
            .flex()
            .flex_col()
            .items_end()
            .gap(px(4.0));
        if let Some(name) = guest {
            stack = stack.child(
                div()
                    .pr(px(4.0))
                    .text_size(px(p0_theme::TEXT_XS.size))
                    .text_color(palette.guest_foreground)
                    .child(SharedString::from(name.to_owned())),
            );
        }
        if !attachments.is_empty() {
            stack = stack.child(self.render_user_attachments(item_id, attachments, palette, cx));
        }
        if !text.trim().is_empty() || attachments.is_empty() {
            let blocks = self.md_cache.get_or_parse(item_id, text);
            stack = stack.child(
                div().max_w(relative(0.8)).min_w_0().flex().child(
                    div()
                        .min_w_0()
                        .p(px(12.0))
                        .rounded(px(p0_theme::RADIUS_X2XL))
                        .bg(if guest.is_some() {
                            palette.guest_surface
                        } else {
                            palette.message_user
                        })
                        .child(self.render_markdown(
                            item_id,
                            &blocks,
                            MdStyle::user(palette),
                            palette,
                            window,
                            cx,
                        )),
                ),
            );
        }
        let mut buttons = div().flex().items_center().gap(px(2.0));
        if self.rewind_target(item_id).is_some() {
            let blocked = self.rewind_blocked();
            for (intent, icon, label) in [
                (RewindIntent::Edit, "pencil", "Edit from here"),
                (
                    RewindIntent::Rollback,
                    "rotate-ccw-clock",
                    "Roll back to before this message",
                ),
            ] {
                let label = SharedString::from(self.i18n.tr(label).to_owned());
                let item = item_id.to_owned();
                buttons = buttons.child(
                    icon_button(
                        format!("{icon}-msg-{item_id}"),
                        icon,
                        false,
                        palette.muted_foreground,
                        palette,
                    )
                    .button_named(label.clone())
                    .hint(label)
                    .when(blocked, |b| b.opacity(0.4))
                    .when(!blocked, |b| {
                        b.on_click(cx.listener(move |this, _, window, cx| {
                            this.open_rewind(item.clone(), intent, window, cx)
                        }))
                    }),
                );
            }
        }
        if !text.is_empty() {
            buttons = buttons.child(self.copy_button(
                format!("copy-msg-{item_id}"),
                text.to_owned(),
                "copy",
                palette.muted_foreground,
                palette,
                cx,
            ));
        }
        if let Some(link) = prompt_link(text) {
            buttons = buttons.child(self.copy_button(
                format!("copy-link-{item_id}"),
                link,
                "link",
                palette.muted_foreground,
                palette,
                cx,
            ));
        }
        let time = format_time(updated_at, &self.prefs.timestamp_format, &self.i18n);
        stack
            .child(
                self.message_actions(&group)
                    .pr(px(4.0))
                    .child(
                        div()
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(time)),
                    )
                    .child(buttons),
            )
            .into_any_element()
    }

    pub(crate) fn render_turn_item(
        &mut self,
        row: &ProjectedTurnItem,
        terminal: bool,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let item_id = row.source_item_id.clone();
        match &row.item {
            TurnItem::UserMessage {
                text,
                attachments,
                updated_at,
                context,
                ..
            } => {
                // A guest's message shows their words under their name, not the line the
                // agent was given about who sent it.
                let guest = context.as_ref().and_then(|c| c.guest.as_ref());
                self.render_user_message(
                    &item_id,
                    guest.map_or_else(
                        || crate::attachments::strip_attachment_only_prompt(text),
                        |g| g.text.as_str(),
                    ),
                    guest.map(|g| g.name.as_str()),
                    attachments,
                    updated_at,
                    palette,
                    window,
                    cx,
                )
            }
            TurnItem::AssistantMessage {
                text,
                streaming,
                updated_at,
                ..
            } => {
                let blocks = self.md_cache.get_or_parse(&item_id, text);
                let group = SharedString::from(format!("msg-{item_id}"));
                let mut body = div()
                    .group(group.clone())
                    .w_full()
                    .px(px(4.0))
                    .py(px(2.0))
                    .flex()
                    .flex_col()
                    .child(self.render_markdown(
                        &item_id,
                        &blocks,
                        MdStyle {
                            fade_new: *streaming,
                            ..MdStyle::assistant(palette)
                        },
                        palette,
                        window,
                        cx,
                    ));
                if terminal && !streaming {
                    let time = format_time(updated_at, &self.prefs.timestamp_format, &self.i18n);
                    let fork = self.fork_source(row).map(|run| {
                        let label = SharedString::from(
                            self.i18n.tr("Fork from this response").to_owned(),
                        );
                        let busy = self.forking(&item_id);
                        let (item, source) = (item_id.clone(), row.source_thread_id.clone());
                        icon_button(
                            format!("fork-msg-{item_id}"),
                            "git-fork",
                            false,
                            palette.muted_foreground,
                            palette,
                        )
                        .button_named(label.clone())
                        .hint(label)
                        .when(busy, |b| b.opacity(0.4))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.fork_from(item.clone(), source.clone(), run.clone(), cx)
                        }))
                    });
                    body = body.child(
                        self.message_actions(&group)
                            .mt(px(6.0))
                            .child(self.copy_button(
                                format!("copy-msg-{item_id}"),
                                text.clone(),
                                "copy",
                                palette.muted_foreground,
                                palette,
                                cx,
                            ))
                            .children(fork)
                            .child(
                                div()
                                    .text_color(palette.muted_foreground)
                                    .child(SharedString::from(time)),
                            ),
                    );
                }
                body.into_any_element()
            }
            TurnItem::ProposedPlan { markdown, .. } => {
                let blocks = self.md_cache.get_or_parse(&item_id, markdown);
                div()
                    .w_full()
                    .p(px(16.0))
                    .rounded(px(p0_theme::RADIUS_X2XL))
                    .bg(palette.card.opacity(0.7))
                    .border_1()
                    .border_color(palette.border.opacity(0.8))
                    .flex()
                    .flex_col()
                    .gap(px(16.0))
                    .child(
                        div()
                            .text_size(px(p0_theme::TEXT_SM.size))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(palette.foreground)
                            .child(SharedString::from(self.i18n.get(Key::Plan).to_owned())),
                    )
                    .child(self.render_markdown(
                        &item_id,
                        &blocks,
                        MdStyle::assistant(palette),
                        palette,
                        window,
                        cx,
                    ))
                    .into_any_element()
            }
            TurnItem::ApprovalRequest { .. }
            | TurnItem::UserInputRequest { .. }
            | TurnItem::SecretRequest { .. } => self.render_card(row, palette, window, cx),
            TurnItem::HandoffRequest { .. } => self.render_handoff_request(row, palette, cx),
            TurnItem::Compaction { .. }
            | TurnItem::RunInterruptRequest { .. }
            | TurnItem::Unknown => div().into_any_element(),
            _ => self.render_work_item(row, false, palette, window, cx),
        }
    }

    pub(crate) fn render_user_attachments(
        &mut self,
        item_id: &str,
        attachments: &[ChatAttachment],
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut images = Vec::new();
        let mut files = Vec::new();
        for att in attachments {
            if att.kind == AttachmentType::Image {
                images.push(att);
            } else {
                files.push(att);
            }
        }
        let mut col = div().flex().flex_col().items_end().gap(px(6.0));
        if !images.is_empty() {
            let mut img_row = div().flex().flex_wrap().justify_end().gap(px(6.0));
            for (ix, att) in images.iter().enumerate() {
                // A linked thread's files are on its machine, which this client cannot ask.
                let state = if self.reading_linked() {
                    FeedImageState::Failed
                } else {
                    self.feed_image_for(att, cx)
                };
                let caption_text = format!("{} · {}", att.name, human_size(att.size_bytes));
                let mut tile = div()
                    .id(SharedString::from(format!("feed-img-{item_id}-{ix}")))
                    .p(px(4.0))
                    .rounded(px(p0_theme::RADIUS_X2XL))
                    .bg(palette.card)
                    .border_1()
                    .border_color(palette.border)
                    .flex()
                    .flex_col()
                    .gap(px(4.0));
                match state {
                    FeedImageState::Ready(image) => {
                        tile = tile.child(
                            img(image)
                                .w(px(180.0))
                                .h(px(120.0))
                                .object_fit(ObjectFit::Contain)
                                .rounded(px(p0_theme::RADIUS_XL)),
                        );
                    }
                    FeedImageState::Loading | FeedImageState::Failed => {
                        let badge = file_badge(&att.name, &att.mime_type);
                        let sub = if matches!(state, FeedImageState::Loading) {
                            self.i18n.get(Key::Loading).to_owned()
                        } else {
                            human_size(att.size_bytes)
                        };
                        tile = tile.child(
                            div()
                                .w(px(180.0))
                                .h(px(72.0))
                                .rounded(px(p0_theme::RADIUS_XL))
                                .bg(palette.code_bg)
                                .flex()
                                .flex_col()
                                .items_center()
                                .justify_center()
                                .gap(px(2.0))
                                .child(
                                    div()
                                        .text_xs()
                                        .font_family(crate::theme::mono_family())
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(palette.foreground)
                                        .child(SharedString::from(badge)),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(palette.muted_foreground)
                                        .child(SharedString::from(sub)),
                                ),
                        );
                    }
                }
                tile = tile.child(
                    div()
                        .max_w(px(180.0))
                        .px(px(2.0))
                        .truncate()
                        .text_xs()
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(caption_text)),
                );
                img_row = img_row.child(tile);
            }
            col = col.child(img_row);
        }
        if !files.is_empty() {
            let mut file_row = div().flex().flex_wrap().justify_end().gap(px(6.0));
            for (ix, att) in files.iter().enumerate() {
                let badge = file_badge(&att.name, &att.mime_type);
                let mut chip = div()
                    .id(SharedString::from(format!("feed-file-{item_id}-{ix}")))
                    .max_w(px(300.0))
                    .px(px(8.0))
                    .py(px(5.0))
                    .rounded(px(p0_theme::RADIUS_X2XL))
                    .bg(palette.message_user)
                    .text_color(palette.message_foreground)
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        div()
                            .flex_none()
                            .px(px(5.0))
                            .py(px(1.0))
                            .rounded(px(p0_theme::RADIUS_SM))
                            .bg(palette.code_bg)
                            .font_family(crate::theme::mono_family())
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(badge)),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(BODY_SIZE))
                            .line_height(px(BODY_LINE))
                            .font_weight(FontWeight::MEDIUM)
                            .child(SharedString::from(att.name.clone())),
                    )
                    .child(
                        div()
                            .flex_none()
                            .text_xs()
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(human_size(att.size_bytes))),
                    );
                if !self.reading_linked()
                    && crate::preview::policy::is_pdf(&att.name, &att.mime_type)
                {
                    let source = crate::preview::DocSource::Attachment((*att).clone());
                    chip =
                        chip.cursor_pointer()
                            .hover(|s| s.opacity(0.85))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_document(source.clone(), cx)
                            }));
                }
                file_row = file_row.child(chip);
            }
            col = col.child(file_row);
        }
        col
    }
}

/// The frame of the "Worked for" and "Working for" headers.
fn header_row(palette: &AppPalette) -> gpui_kit::Div {
    div()
        .w_full()
        .pt(px(4.0))
        .pb(px(8.0))
        .border_b_1()
        .border_color(palette.border.opacity(0.6))
        .flex()
        .text_size(px(BODY_SIZE))
        .line_height(px(BODY_LINE))
        .text_color(palette.muted_foreground)
}

/// The web's day-aware timestamp: the time alone today, "yesterday at …", else the date too.
/// `format` is the General setting: `locale`, `12-hour` or `24-hour`.
pub fn format_time(iso: &str, format: &str, i18n: &Catalog) -> String {
    let Ok(at) = chrono::DateTime::parse_from_rfc3339(iso) else {
        return String::new();
    };
    let at = at.with_timezone(&chrono::Local);
    let time = if format == "24-hour" {
        at.format("%H:%M").to_string()
    } else {
        at.format("%-I:%M %p").to_string()
    };
    let today = chrono::Local::now().date_naive();
    match (today - at.date_naive()).num_days() {
        ..=0 => time,
        1 => i18n.tr_format("yesterday at {time}", &[("time", &time)]),
        _ => format!("{} {time}", at.format("%-m/%-d")),
    }
}

/// The web's "Copy prompt link": a new-thread link on the hosted app, or nothing when the
/// prompt cannot fit in one.
fn prompt_link(prompt: &str) -> Option<String> {
    // `packages/shared`: `DEFAULT_HOSTED_APP_URL` and `PROMPT_LINK_MAX_PROMPT_LENGTH`.
    const ORIGIN: &str = "https://app.t3.codes/new";
    let prompt = prompt.trim();
    if prompt.is_empty()
        || prompt.encode_utf16().count() > 8_000
        || crate::attachments::is_attachment_only_prompt(prompt)
    {
        return None;
    }
    let mut url = url::Url::parse(ORIGIN).ok()?;
    url.query_pairs_mut().append_pair("prompt", prompt);
    Some(url.into())
}

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use p0_protocol::TurnItemStatus;

    use super::*;

    fn rows(spec: &[(&str, u64)]) -> Vec<(String, u64)> {
        spec.iter()
            .map(|(id, sig)| ((*id).to_owned(), *sig))
            .collect()
    }

    #[test]
    fn streaming_tail_only_remeasures_that_row() {
        let plan = plan_feed_update(&rows(&[("a", 1), ("b", 1)]), &rows(&[("a", 1), ("b", 2)]));
        assert_eq!(
            plan,
            FeedPlan {
                splice: None,
                remeasure: vec![1]
            }
        );
    }

    #[test]
    fn appended_rows_splice_at_the_end() {
        let plan = plan_feed_update(&rows(&[("a", 1)]), &rows(&[("a", 1), ("b", 1), ("c", 1)]));
        assert_eq!(
            plan,
            FeedPlan {
                splice: Some((1..1, 2)),
                remeasure: vec![]
            }
        );
    }

    #[test]
    fn inserted_or_removed_rows_splice_from_first_difference() {
        let plan = plan_feed_update(
            &rows(&[("a", 1), ("c", 1), ("d", 1)]),
            &rows(&[("a", 2), ("b", 1), ("c", 1), ("d", 1)]),
        );
        assert_eq!(
            plan,
            FeedPlan {
                splice: Some((1..3, 3)),
                remeasure: vec![0]
            }
        );
        let removed = plan_feed_update(&rows(&[("a", 1), ("b", 1)]), &rows(&[("a", 1)]));
        assert_eq!(removed.splice, Some((1..2, 0)));
        assert_eq!(
            plan_feed_update(&rows(&[("a", 1)]), &rows(&[("a", 1)])),
            FeedPlan::default()
        );
    }

    #[test]
    fn rows_added_in_front_leave_the_ones_behind_them() {
        let plan = plan_feed_update(
            &rows(&[("c", 1), ("d", 1)]),
            &rows(&[("a", 1), ("b", 1), ("c", 2), ("d", 1)]),
        );
        assert_eq!(
            plan,
            FeedPlan {
                splice: Some((0..0, 2)),
                remeasure: vec![2]
            }
        );
    }

    #[test]
    fn user_message_signature_tracks_attachments() {
        let make = |attachments: Vec<ChatAttachment>| ProjectedTurnItem {
            position: 0,
            visibility: "visible".into(),
            source_thread_id: "t1".into(),
            source_item_id: "u1".into(),
            item: TurnItem::UserMessage {
                id: "u1".into(),
                thread_id: "t1".into(),
                run_id: None,
                ordinal: 1,
                status: TurnItemStatus::Completed,
                title: None,
                updated_at: "2026-01-01T00:00:00Z".into(),
                message_id: "m1".into(),
                text: "see attached".into(),
                attachments,
                context: None,
                input_intent: "turn_start".into(),
            },
        };
        let plain = make(vec![]);
        let with_att = make(vec![ChatAttachment {
            kind: AttachmentType::Image,
            id: "att-1".into(),
            name: "shot.png".into(),
            mime_type: "image/png".into(),
            size_bytes: 1024,
        }]);
        assert_ne!(
            row_signature(&plain, false, 0),
            row_signature(&with_att, false, 0)
        );
        assert_ne!(
            row_signature(&with_att, false, 1),
            row_signature(&with_att, false, 2)
        );
    }

    #[test]
    fn lane_matches_the_web_beside_the_details_card() {
        // The web at 1280x900 with a 256px sidebar: x 304..956 in the window.
        assert_eq!(chat_lane(1024.0), (48.0, 652.0));
        // Too narrow for the card: centred with the padding on both sides.
        assert_eq!(chat_lane(700.0), (48.0, 604.0));
        // Wide: the full 736px column, centred.
        assert_eq!(chat_lane(1600.0), (432.0, 736.0));
    }

    #[test]
    fn prompt_links_encode_like_the_web() {
        assert_eq!(
            prompt_link("fix a & b").as_deref(),
            Some("https://app.t3.codes/new?prompt=fix+a+%26+b")
        );
        assert_eq!(prompt_link("  "), None);
    }

    #[test]
    fn truncates_on_char_boundaries() {
        assert_eq!(truncate_chars("日本語テキスト", 3), "日本語…");
        assert_eq!(truncate_chars("short", 10), "short");
    }
}
