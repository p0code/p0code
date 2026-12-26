//! Find in thread (`ThreadFindBar`): counts the matches of a query in what the feed shows of
//! prompts, answers and plans, marks them where they are drawn and scrolls to one of them.
//!
//! The web asks the server, which reads the whole thread. This client already holds it, so it
//! searches the parsed messages. Counts are kept per message, so an answer that streams only
//! has itself read again.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, Hsla, InteractiveElement as _, IntoElement,
    KeyDownEvent, ListOffset, ParentElement as _, Pixels, SharedString,
    StatefulInteractiveElement as _, Styled as _, Subscription, Task, TextLayout, TextRun, Window,
    canvas, div, px, rgb,
};
use p0_protocol::TurnItem;
use p0_theme as tokens;

use super::{P0App, View};
use crate::a11y::Named as _;
use crate::attachments::strip_attachment_only_prompt;
use crate::markdown::MdBlock;
use crate::md_view::icon_button;
use crate::motion::Hint as _;
use crate::theme::AppPalette;
use crate::timeline::{DisplayRow, fold_key, run_id};

/// `THREAD_FIND_BAR_RESERVED_HEIGHT`: how far the details card moves down for the bar.
pub(super) const BAR_RESERVED: f32 = 36.0 + 12.0;
/// `maxLength` of the web's input.
const MAX_QUERY: usize = 200;
/// How often a thread that changes is searched again.
const REFRESH: Duration = Duration::from_millis(300);
/// Room a match keeps from the edges of the feed; the bar covers that much of its top.
const CLEAR_TOP: f32 = 56.0;
const CLEAR_BOTTOM: f32 = 40.0;
/// Frames a jump may take to settle on its match.
const MAX_SEEK_FRAMES: u8 = 6;

/// Where the last frame drew the current match and the rows around it.
#[derive(Default)]
struct Drawn {
    /// Top and height of the feed.
    view: Option<(f32, f32)>,
    /// Top and height by row index.
    rows: HashMap<usize, (f32, f32)>,
    current: Option<f32>,
}

type Probe = Rc<RefCell<Drawn>>;

struct FoundIn {
    item_id: String,
    /// Index into `visible_turn_items`.
    ix: usize,
    count: usize,
}

struct Seek {
    item_id: String,
    frames: u8,
    /// How far below the top of its row the match is, once it was drawn.
    within: Option<f32>,
}

pub struct FindBar {
    input: Entity<InputState>,
    _sub: Subscription,
    /// Lowercase.
    needle: Vec<char>,
    counts: HashMap<String, (Arc<Vec<MdBlock>>, usize)>,
    found: Vec<FoundIn>,
    active: usize,
    /// The item a new query starts from.
    from: usize,
    refresh: Option<Task<()>>,
    seek: Option<Seek>,
    probe: Probe,
}

impl FindBar {
    fn total(&self) -> usize {
        self.found.iter().map(|f| f.count).sum()
    }

    /// The message of the current match and which of its matches that is.
    fn current(&self) -> Option<(&FoundIn, usize)> {
        locate(&self.found, self.active)
    }
}

fn locate(found: &[FoundIn], mut index: usize) -> Option<(&FoundIn, usize)> {
    for f in found {
        if index < f.count {
            return Some((f, index));
        }
        index -= f.count;
    }
    None
}

/// The index over all matches of the `occurrence`th one in `item_id`, if that still has any.
fn index_of(found: &[FoundIn], item_id: &str, occurrence: usize) -> Option<usize> {
    let at = found.iter().position(|f| f.item_id == item_id)?;
    let before: usize = found[..at].iter().map(|f| f.count).sum();
    Some(before + occurrence.min(found[at].count.checked_sub(1)?))
}

/// The first match at or after item `from`, else the first of all.
fn first_from(found: &[FoundIn], from: usize) -> usize {
    match found.iter().position(|f| f.ix >= from) {
        Some(at) => found[..at].iter().map(|f| f.count).sum(),
        None => 0,
    }
}

/// `stepThreadFindIndex`: wraps around at both ends.
fn step(index: usize, total: usize, forward: bool) -> usize {
    match (total, forward) {
        (0, _) => 0,
        (_, true) => (index.min(total - 1) + 1) % total,
        (_, false) => (index.min(total - 1) + total - 1) % total,
    }
}

fn needle(query: &str) -> Vec<char> {
    query
        .trim()
        .chars()
        .take(MAX_QUERY)
        .flat_map(char::to_lowercase)
        .collect()
}

/// Where `needle` (lowercase) is in `text`, ignoring case, without overlaps.
fn matches(text: &str, needle: &[char]) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let Some(first) = needle.first() else {
        return out;
    };
    let mut at = 0;
    while let Some(c) = text[at..].chars().next() {
        let end = c
            .to_lowercase()
            .next()
            .filter(|c| c == first)
            .and_then(|_| match_end(&text[at..], needle));
        match end {
            Some(len) => {
                out.push(at..at + len);
                at += len;
            }
            None => at += c.len_utf8(),
        }
    }
    out
}

/// Length of the prefix of `text` that is `needle`; it ends between two characters of `text`.
fn match_end(text: &str, needle: &[char]) -> Option<usize> {
    let mut left = needle;
    for (at, c) in text.char_indices() {
        if left.is_empty() {
            return Some(at);
        }
        for lower in c.to_lowercase() {
            left = left.strip_prefix(&[lower])?;
        }
    }
    left.is_empty().then_some(text.len())
}

/// The texts of a message in the order they are drawn: one for each paragraph, code block and
/// table cell. `render_markdown` counts them the same way.
fn texts(blocks: &[MdBlock]) -> impl Iterator<Item = &str> {
    blocks.iter().flat_map(|block| match block {
        MdBlock::Heading { inline, .. }
        | MdBlock::Paragraph(inline)
        | MdBlock::ListItem { inline, .. }
        | MdBlock::Quote(inline) => vec![inline.text.as_str()],
        MdBlock::Code { code, .. } => vec![code.strip_suffix('\n').unwrap_or(code)],
        MdBlock::Table { header, rows } => std::iter::once(header)
            .chain(rows)
            .flatten()
            .map(|cell| cell.text.as_str())
            .collect(),
        MdBlock::Rule => Vec::new(),
    })
}

/// What the feed shows of an item that can be searched.
fn searched_text(item: &TurnItem) -> Option<&str> {
    match item {
        TurnItem::UserMessage { text, context, .. } => {
            Some(match context.as_ref().and_then(|c| c.guest.as_ref()) {
                Some(guest) => guest.text.as_str(),
                None => strip_attachment_only_prompt(text),
            })
        }
        TurnItem::AssistantMessage { text, .. } => Some(text),
        TurnItem::ProposedPlan { markdown, .. } => Some(markdown),
        _ => None,
    }
}

/// The matches in one text of a message.
#[derive(Clone, Default)]
pub(crate) struct Marks {
    /// In order. `true` marks the current match.
    ranges: Vec<(Range<usize>, bool)>,
    probe: Option<Probe>,
}

impl Marks {
    /// The marks inside `range`, counted from its start.
    pub(crate) fn within(&self, range: Range<usize>) -> Self {
        Self {
            ranges: self
                .ranges
                .iter()
                .skip(self.ranges.partition_point(|(r, _)| r.end <= range.start))
                .take_while(|(r, _)| r.start < range.end)
                .map(|(r, current)| {
                    let (start, end) = (r.start.max(range.start), r.end.min(range.end));
                    (start - range.start..end - range.start, *current)
                })
                .collect(),
            probe: self.probe.clone(),
        }
    }

    /// The marks after `pads` were inserted: positions in the marked text, in order, and bytes
    /// added there.
    pub(crate) fn shifted(&self, pads: &[(usize, usize)]) -> Self {
        if self.ranges.is_empty() {
            return self.clone();
        }
        let mut added = vec![0];
        added.extend(pads.iter().scan(0, |sum, (_, len)| {
            *sum += len;
            Some(*sum)
        }));
        let shift = |at: usize, end: bool| {
            at + added[pads.partition_point(|(pad, _)| *pad < at || (*pad == at && !end))]
        };
        Self {
            ranges: self
                .ranges
                .iter()
                .map(|(r, current)| (shift(r.start, false)..shift(r.end, true), *current))
                .collect(),
            probe: self.probe.clone(),
        }
    }

    /// Gives the marked parts of `runs` the colors of a match.
    pub(crate) fn paint(&self, runs: Vec<TextRun>, dark: bool) -> Vec<TextRun> {
        if self.ranges.is_empty() {
            return runs;
        }
        let mut out = Vec::with_capacity(runs.len() + self.ranges.len() * 2);
        let mut start = 0;
        let mut ahead = self.ranges.as_slice();
        for run in runs {
            let end = start + run.len;
            let mut at = start;
            let mut push = |upto: usize, colors: Option<(Hsla, Hsla)>| {
                if upto > at {
                    let mut part = run.clone();
                    part.len = upto - at;
                    if let Some((foreground, background)) = colors {
                        part.color = foreground;
                        part.background_color = Some(background);
                    }
                    out.push(part);
                    at = upto;
                }
            };
            while let Some(((range, current), rest)) = ahead.split_first()
                && range.start < end
            {
                push(range.start.max(start), None);
                push(range.end.min(end), Some(match_colors(*current, dark)));
                if range.end > end {
                    break;
                }
                ahead = rest;
            }
            push(end, None);
            start = end;
        }
        out
    }

    /// Reports where the current match is drawn while a jump looks for it.
    pub(crate) fn report(&self, child: AnyElement, layout: TextLayout) -> AnyElement {
        let current = self.ranges.iter().find(|(_, current)| *current);
        let (Some((range, _)), Some(probe)) = (current, self.probe.clone()) else {
            return child;
        };
        let at = range.start;
        div()
            .relative()
            .child(child)
            .child(
                canvas(
                    |_, _, _| (),
                    move |_, (), _, _| {
                        if let Some(position) = layout.position_for_index(at) {
                            probe.borrow_mut().current = Some(position.y.into());
                        }
                    },
                )
                .absolute()
                .size_0(),
            )
            .into_any_element()
    }
}

/// `::highlight(t3-thread-find)`: foreground and background.
fn match_colors(current: bool, dark: bool) -> (Hsla, Hsla) {
    let (foreground, background) = match (current, dark) {
        (true, _) => (0x21180a, 0xeea52b),
        (false, true) => (0xf5f5f5, 0x8c6c1f),
        (false, false) => (0x21180a, 0xffde8b),
    };
    (rgb(foreground).into(), rgb(background).into())
}

/// The marks of one message, handed out text by text while it is drawn.
#[derive(Default)]
pub(crate) struct MarkedTexts {
    by_text: HashMap<usize, Marks>,
    next: usize,
}

impl MarkedTexts {
    pub(crate) fn next(&mut self) -> Marks {
        self.next += 1;
        self.by_text.remove(&(self.next - 1)).unwrap_or_default()
    }
}

fn spot(bounds: gpui_kit::Bounds<Pixels>) -> (f32, f32) {
    (bounds.top().into(), bounds.size.height.into())
}

impl P0App {
    pub(crate) fn find_open(&self) -> bool {
        self.find.is_some()
    }

    /// Opens the bar, or goes back to it with its query selected.
    pub(super) fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.view != View::Chat
            || self.modal_open()
            || self.reading_linked()
            || self.selected_thread_id.is_none()
        {
            return;
        }
        let from = self.item_on_top(cx);
        if let Some(find) = self.find.as_mut() {
            find.from = from;
            find.input.update(cx, |input, cx| {
                input.focus(window, cx);
                input.select_all(window, cx);
            });
            return;
        }
        let placeholder = self.i18n.tr("Find in thread").to_owned();
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let sub =
            cx.subscribe_in(
                &input,
                window,
                |this, _, event: &InputEvent, window, cx| match event {
                    InputEvent::Change => this.find_query_changed(window, cx),
                    InputEvent::PressEnter { shift, .. } => this.step_find(!shift, window, cx),
                    _ => {}
                },
            );
        input.update(cx, |input, cx| input.focus(window, cx));
        self.find = Some(FindBar {
            input,
            _sub: sub,
            needle: Vec::new(),
            counts: HashMap::new(),
            found: Vec::new(),
            active: 0,
            from,
            refresh: None,
            seek: None,
            probe: Probe::default(),
        });
        cx.notify();
    }

    fn close_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.find.take().is_some() {
            self.focus_composer(window, cx);
        }
    }

    /// The item at the top of the feed, where a new query starts.
    fn item_on_top(&self, cx: &Context<Self>) -> usize {
        let top = self.feed.state.read(cx).logical_scroll_top().item_ix;
        self.feed
            .display()
            .iter()
            .skip(top)
            .find_map(|row| match row.row {
                DisplayRow::Item(ix) | DisplayRow::Member(ix) => Some(ix),
                _ => None,
            })
            .unwrap_or(0)
    }

    fn find_query_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(find) = self.find.as_mut() else {
            return;
        };
        let query = needle(&find.input.read(cx).value());
        if query == find.needle {
            return;
        }
        find.needle = query;
        find.counts.clear();
        find.found.clear();
        self.count_matches();
        if let Some(find) = self.find.as_mut() {
            find.active = first_from(&find.found, find.from);
        }
        self.seek_match(window, cx);
    }

    fn step_find(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(find) = self.find.as_mut() else {
            return;
        };
        find.active = step(find.active, find.total(), forward);
        if let Some(ix) = find.current().map(|(f, _)| f.ix) {
            find.from = ix;
        }
        self.seek_match(window, cx);
    }

    /// Counts again in the messages that changed since the last time.
    fn count_matches(&mut self) {
        let (Some(find), Some(projection)) = (&self.find, &self.thread.projection) else {
            return;
        };
        if find.needle.is_empty() {
            return;
        }
        let messages: Vec<(String, usize, Arc<Vec<MdBlock>>)> = projection
            .visible_turn_items
            .iter()
            .enumerate()
            .filter_map(|(ix, row)| {
                let text = searched_text(&row.item).filter(|t| !t.trim().is_empty())?;
                let id = &row.source_item_id;
                Some((id.clone(), ix, self.md_cache.get_or_parse(id, text)))
            })
            .collect();
        let mut counts = HashMap::with_capacity(messages.len());
        let mut found = Vec::new();
        for (item_id, ix, blocks) in messages {
            let count = match find.counts.get(&item_id) {
                Some((counted, count)) if Arc::ptr_eq(counted, &blocks) => *count,
                _ => {
                    let shown = self.thread_link_blocks(&blocks);
                    texts(shown.as_deref().unwrap_or(&blocks))
                        .map(|text| matches(text, &find.needle).len())
                        .sum()
                }
            };
            if count > 0 {
                found.push(FoundIn {
                    item_id: item_id.clone(),
                    ix,
                    count,
                });
            }
            counts.insert(item_id, (blocks, count));
        }
        if let Some(find) = self.find.as_mut() {
            find.counts = counts;
            find.found = found;
        }
    }

    /// Searches a thread that changed again, soon. The current match stays the current one.
    pub(crate) fn sync_find(&mut self, switched: bool, cx: &mut Context<Self>) {
        if switched {
            self.find = None;
        }
        let Some(find) = self.find.as_mut() else {
            return;
        };
        if find.needle.is_empty() || find.refresh.is_some() {
            return;
        }
        find.refresh = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(REFRESH).await;
            let _ = this.update(cx, |this, cx| {
                this.recount_matches();
                cx.notify();
            });
        }));
    }

    fn recount_matches(&mut self) {
        let kept = self.find.as_mut().and_then(|find| {
            find.refresh = None;
            let (found, occurrence) = find.current()?;
            Some((found.item_id.clone(), occurrence))
        });
        self.count_matches();
        if let Some(find) = self.find.as_mut() {
            find.active = kept
                .and_then(|(item, occurrence)| index_of(&find.found, &item, occurrence))
                .unwrap_or_else(|| find.active.min(find.total().saturating_sub(1)));
        }
    }

    /// Brings the current match into view, out of the fold that may hide it.
    fn seek_match(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        cx.notify();
        let target = self.find.as_ref().and_then(|find| {
            let (found, _) = find.current()?;
            Some((found.item_id.clone(), found.ix))
        });
        let Some((item_id, ix)) = target else {
            return;
        };
        if self.row_of(ix).is_none() {
            let fold = self
                .thread
                .projection
                .as_ref()
                .and_then(|p| run_id(&p.visible_turn_items.get(ix)?.item))
                .map(fold_key);
            if let Some(fold) = fold.filter(|fold| !self.expanded_items.contains(fold)) {
                self.toggle_item_expanded(fold, cx);
            }
        }
        let Some(find) = self.find.as_mut() else {
            return;
        };
        let started = find.seek.is_some();
        find.seek = Some(Seek {
            item_id,
            frames: 0,
            within: None,
        });
        find.probe.take();
        if !started {
            self.settle_next_frame(window, cx);
        }
    }

    fn row_of(&self, item_ix: usize) -> Option<usize> {
        self.feed
            .display()
            .iter()
            .position(|row| row.row == DisplayRow::Item(item_ix))
    }

    fn settle_next_frame(&self, window: &mut Window, cx: &mut Context<Self>) {
        cx.notify();
        cx.on_next_frame(window, |_, window, cx| {
            // The first callback runs ahead of the frame that draws the change.
            cx.on_next_frame(window, |this, window, cx| this.settle_seek(window, cx));
            cx.notify();
        });
    }

    /// One step of a jump. Rows are only measured once drawn, so a match deep in a long answer
    /// takes a few frames: its row, then its place in it.
    fn settle_seek(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(find) = self.find.as_mut() else {
            return;
        };
        let (Some(seek), probe) = (find.seek.take(), find.probe.take()) else {
            return;
        };
        // The query may have changed since the jump began.
        if find
            .current()
            .is_none_or(|(f, _)| f.item_id != seek.item_id)
        {
            return;
        }
        let row = self
            .feed
            .display()
            .iter()
            .position(|row| row.id == seek.item_id);
        let (Some(row), Some(view)) = (row, probe.view) else {
            return;
        };
        if seek.frames >= MAX_SEEK_FRAMES || probe.current.is_some_and(|y| in_view(y, view)) {
            return;
        }
        let within = match (probe.current, probe.rows.get(&row)) {
            (Some(y), Some((top, _))) => Some(y - top),
            _ => seek.within,
        };
        let before = row
            .checked_sub(1)
            .and_then(|above| probe.rows.get(&above))
            .map(|(_, height)| *height);
        let (item_ix, offset) = scroll_target(row, within, before, view.1);
        self.feed.state.update(cx, |state, cx| {
            state.scroll_to_offset(
                ListOffset {
                    item_ix,
                    offset_in_item: px(offset),
                },
                cx,
            );
        });
        if let Some(find) = self.find.as_mut() {
            find.seek = Some(Seek {
                frames: seek.frames + 1,
                within,
                ..seek
            });
        }
        self.settle_next_frame(window, cx);
    }

    /// The matches in a message as it is drawn now.
    pub(crate) fn marked_texts(&self, item_id: &str, blocks: &[MdBlock]) -> MarkedTexts {
        let mut marked = MarkedTexts::default();
        let Some(find) = &self.find else {
            return marked;
        };
        if !find.found.iter().any(|f| f.item_id == item_id) {
            return marked;
        }
        let current = find
            .current()
            .filter(|(f, _)| f.item_id == item_id)
            .map(|(_, occurrence)| occurrence);
        let mut seen = 0;
        for (ix, text) in texts(blocks).enumerate() {
            let ranges: Vec<_> = matches(text, &find.needle)
                .into_iter()
                .map(|range| {
                    seen += 1;
                    (range, current == Some(seen - 1))
                })
                .collect();
            if !ranges.is_empty() {
                let marks = Marks {
                    ranges,
                    probe: find.seek.is_some().then(|| find.probe.clone()),
                };
                marked.by_text.insert(ix, marks);
            }
        }
        marked
    }

    /// Reports where a feed row is drawn while a jump is under way.
    pub(crate) fn row_probe(&self, row: usize) -> Option<impl IntoElement + use<>> {
        let find = self.find.as_ref().filter(|find| find.seek.is_some())?;
        let probe = find.probe.clone();
        Some(
            canvas(
                move |bounds, _, _| {
                    probe.borrow_mut().rows.insert(row, spot(bounds));
                },
                |_, _, _, _| {},
            )
            .absolute()
            .top_0()
            .left_0()
            .size_full(),
        )
    }

    /// The bar, over the top right of the feed it is drawn in.
    pub(super) fn render_find(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let find = self.find.as_ref()?;
        let total = find.total();
        let label = if find.needle.is_empty() {
            String::new()
        } else if total == 0 {
            "0/0".to_owned()
        } else {
            format!("{}/{total}", find.active + 1)
        };
        let button = |id: &str, icon: &str, label: &str, enabled: bool| {
            let label = SharedString::from(self.i18n.tr(label).to_owned());
            icon_button(
                id.to_owned(),
                icon,
                false,
                palette.muted_foreground,
                palette,
            )
            .button_named(label.clone())
            .hint(label)
            .when(!enabled, |b| b.opacity(0.4))
        };
        let probe = find.probe.clone();
        let view = canvas(
            move |bounds, _, _| probe.borrow_mut().view = Some(spot(bounds)),
            |_, _, _, _| {},
        )
        .absolute()
        .top_0()
        .left_0()
        .size_full();
        let bar = div()
            .id("thread-find")
            .role(gpui_kit::Role::Search)
            .aria_label(SharedString::from(
                self.i18n.tr("Find in thread").to_owned(),
            ))
            .absolute()
            .top(px(12.0))
            .right(px(12.0))
            .w(px(tokens::THREAD_DETAILS_PANEL_WIDTH))
            .h(px(36.0))
            .occlude()
            .flex()
            .items_center()
            .gap(px(2.0))
            .pl(px(12.0))
            .pr(px(6.0))
            .rounded(px(tokens::RADIUS_LG))
            .bg(palette.popover)
            .border_1()
            .border_color(palette.border)
            .shadow_sm()
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.close_find(window, cx);
                }
            }))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(px(tokens::TEXT_SM.size))
                    .child(Input::new(&find.input).appearance(false).px_0()),
            )
            .child(
                div()
                    .min_w(px(40.0))
                    .flex_none()
                    .text_center()
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(if total == 0 {
                        palette.error
                    } else {
                        palette.muted_foreground
                    })
                    .child(SharedString::from(label)),
            )
            .child(
                button("find-previous", "chevron-up", "Previous match", total > 0)
                    .on_click(cx.listener(|this, _, window, cx| this.step_find(false, window, cx))),
            )
            .child(
                button("find-next", "chevron-down", "Next match", total > 0)
                    .on_click(cx.listener(|this, _, window, cx| this.step_find(true, window, cx))),
            )
            .child(
                button("find-close", "x", "Close find", true)
                    .on_click(cx.listener(|this, _, window, cx| this.close_find(window, cx))),
            );
        Some(
            div()
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .child(view)
                .child(bar)
                .into_any_element(),
        )
    }
}

/// Whether a match drawn at `y` is clear of the bar and of the feed's lower edge.
fn in_view(y: f32, (top, height): (f32, f32)) -> bool {
    y >= top + CLEAR_TOP && y <= top + height - CLEAR_BOTTOM
}

/// The row to put at the top of the feed and how far into it, so that a match `within` px down
/// `row` ends up a third down the feed. `before` is the height of the row above, which is
/// brought in first when the match needs room there.
fn scroll_target(
    row: usize,
    within: Option<f32>,
    before: Option<f32>,
    height: f32,
) -> (usize, f32) {
    let Some(within) = within else {
        return (row, 0.0);
    };
    let start = within - height / 3.0;
    if start >= 0.0 || row == 0 {
        return (row, start.max(0.0));
    }
    (
        row - 1,
        before.map_or(0.0, |before| (before + start).max(0.0)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(counts: &[(usize, usize)]) -> Vec<FoundIn> {
        counts
            .iter()
            .map(|&(ix, count)| FoundIn {
                item_id: format!("i{ix}"),
                ix,
                count,
            })
            .collect()
    }

    #[test]
    fn matches_ignore_case_and_do_not_overlap() {
        assert_eq!(matches("aAaa b", &needle(" AA ")), [0..2, 2..4]);
        assert_eq!(
            matches("對話中尋找，再尋找", &needle("尋找")),
            [9..15, 21..27]
        );
        // "İ" lowercases to two characters; a match must not end inside it.
        assert!(matches("İ", &needle("i")).is_empty());
        assert!(matches("abc", &needle("  ")).is_empty());
    }

    #[test]
    fn the_current_match_survives_a_refresh() {
        let before = found(&[(1, 2), (4, 3)]);
        let (at, occurrence) = locate(&before, 3).unwrap();
        assert_eq!((at.ix, occurrence), (4, 1));
        // A message in between gained matches.
        let after = found(&[(1, 2), (2, 5), (4, 3)]);
        assert_eq!(index_of(&after, "i4", 1), Some(8));
        assert_eq!(index_of(&after, "i4", 9), Some(9));
        assert_eq!(index_of(&after, "i3", 0), None);
        assert_eq!(first_from(&after, 2), 2);
        assert_eq!(first_from(&after, 5), 0);
        assert!(locate(&after, 10).is_none());
    }

    #[test]
    fn steps_wrap_around() {
        assert_eq!(step(2, 3, true), 0);
        assert_eq!(step(0, 3, false), 2);
        assert_eq!(step(9, 3, true), 0);
        assert_eq!(step(0, 0, false), 0);
    }

    #[test]
    fn marks_split_the_runs_they_cover() {
        let run = |len| TextRun {
            len,
            ..Default::default()
        };
        let marks = Marks {
            ranges: vec![(1..4, false), (6..8, true)],
            probe: None,
        };
        let painted = marks.paint(vec![run(3), run(7)], false);
        let shape: Vec<_> = painted
            .iter()
            .map(|r| (r.len, r.background_color.is_some()))
            .collect();
        assert_eq!(
            shape,
            [
                (1, false),
                (2, true),
                (1, true),
                (2, false),
                (2, true),
                (2, false)
            ]
        );
        assert_eq!(marks.within(3..7).ranges, [(0..1, false), (3..4, true)]);
        // One pad on each side of the code span 1..4.
        let padded = marks.shifted(&[(1, 3), (4, 3)]);
        assert_eq!(padded.ranges, [(4..7, false), (12..14, true)]);
    }

    #[test]
    fn a_jump_leaves_room_above_the_match() {
        // Its row is not measured yet.
        assert_eq!(scroll_target(4, None, None, 600.0), (4, 0.0));
        // Deep in a long answer.
        assert_eq!(scroll_target(4, Some(900.0), None, 600.0), (4, 700.0));
        // At the top of its row: the row above has to be measured first.
        assert_eq!(scroll_target(4, Some(20.0), None, 600.0), (3, 0.0));
        assert_eq!(scroll_target(4, Some(20.0), Some(500.0), 600.0), (3, 320.0));
        assert_eq!(scroll_target(4, Some(20.0), Some(50.0), 600.0), (3, 0.0));
        assert_eq!(scroll_target(0, Some(20.0), None, 600.0), (0, 0.0));
    }
}
