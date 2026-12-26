//! Chat markdown laid out like the web's `.chat-markdown` (`apps/web/src/index.css`): block
//! spacing, list gutters, inline code pills, code blocks with a header row and syntax colors,
//! and tables with row rules. Parsing stays in `markdown.rs`.
//!
//! A block with math cannot be one text layout (a text run cannot hold an image), so it wraps
//! word by word around its typeset formulas.

use std::borrow::Cow;
use std::ops::Range;
use std::sync::Arc;

use gpui_kit::{
    AnyElement, App, Bounds, Context, Element, ElementId, Font, FontStyle, FontWeight,
    GlobalElementId, Hsla, InspectorElementId, InteractiveElement as _, InteractiveText,
    IntoElement, LayoutId, ObjectFit, ParentElement as _, Pixels, SharedString,
    StatefulInteractiveElement as _, StrikethroughStyle, Styled as _, StyledImage as _, StyledText,
    TextLayout, TextRun, Window, div, fill, img, point, px, relative, svg,
};

use gpui_kit::component::tooltip::Tooltip;

use crate::app::P0App;
use crate::app::find::{MarkedTexts, Marks};
use crate::markdown::{Inline, ListMarker, Math, MdBlock, Run};
use crate::math_render::{PADDING as MATH_PADDING, Typeset, typeset};
use crate::motion;
use crate::theme::AppPalette;

/// `text-sm leading-relaxed` on the markdown root.
pub const BODY_SIZE: f32 = 14.0;
pub const BODY_LINE: f32 = BODY_SIZE * 1.625;
/// `margin: 0.65rem 0` between paragraphs, lists, code blocks and tables.
const BLOCK_GAP: f32 = 10.4;
/// `li + li { margin-top: 0.25rem }`.
const ITEM_GAP: f32 = 4.0;
/// Headings: `margin: 1.25rem 0 0.5rem`.
const HEADING_TOP: f32 = 20.0;
/// `padding-inline-start: 1.25rem` per list level.
const LIST_GUTTER: f32 = 20.0;
const CODE_SIZE: f32 = p0_theme::DEFAULT_CODE_FONT_SIZE;
/// `leading-snug` in code blocks.
const CODE_LINE: f32 = CODE_SIZE * 1.375;
/// Stands in for the code pill's inline padding, which a text run cannot have.
const PILL_PAD: char = '\u{202f}';
/// The web's pill: 0.85em text plus 0.1em padding and a 1px border, `rounded` (4px).
const PILL_HEIGHT: f32 = 18.0;
/// `padding: 0.45rem 0.75rem` on table cells.
const CELL_PAD_X: f32 = 12.0;
/// A block longer than this shows its math as written: wrapping it word by word would cost
/// an element per word.
const MAX_FLOW_BYTES: usize = 12 * 1024;
/// How far Inter's baseline sits below the middle of its line, per pixel of text size.
const BASELINE_BELOW_MIDDLE: f32 = 0.364;

/// How a markdown body is painted: the user bubble tints inline code with its own foreground.
#[derive(Clone, Copy)]
pub struct MdStyle {
    pub text: Hsla,
    pub user: bool,
    /// The reply is still streaming, so each block fades in as it appears.
    pub fade_new: bool,
}

impl MdStyle {
    pub fn assistant(palette: &AppPalette) -> Self {
        Self {
            text: palette.foreground.opacity(0.9),
            user: false,
            fade_new: false,
        }
    }

    pub fn user(palette: &AppPalette) -> Self {
        Self {
            text: palette.message_foreground,
            user: true,
            fade_new: false,
        }
    }
}

fn ui_font(weight: FontWeight, style: FontStyle) -> Font {
    Font {
        family: crate::theme::ui_font_family(),
        features: Default::default(),
        fallbacks: None,
        weight,
        style,
    }
}

fn mono_font() -> Font {
    Font {
        family: crate::theme::mono_family(),
        ..ui_font(FontWeight::NORMAL, FontStyle::Normal)
    }
}

/// Text runs for an inline: code spans switch to the mono font. Their padding characters stay
/// in the interface font, whose thin space is about the width of the pill's padding.
fn inline_runs(
    inline: &Inline,
    weight: FontWeight,
    color: Hsla,
    code_color: Hsla,
    link: Hsla,
) -> Vec<TextRun> {
    let mut runs = Vec::new();
    let run_of = |len: usize, font: Font, color: Hsla| TextRun {
        len,
        font,
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let plain = |len: usize| run_of(len, ui_font(weight, FontStyle::Normal), color);
    let mut cursor = 0;
    for run in &inline.runs {
        if run.range.start > cursor {
            runs.push(plain(run.range.start - cursor));
        }
        let s = &run.style;
        let mut font = if s.code {
            mono_font()
        } else {
            ui_font(weight, FontStyle::Normal)
        };
        if s.strong {
            font.weight = FontWeight::BOLD;
        }
        if s.emphasis {
            font.style = FontStyle::Italic;
        }
        let text_color = match (&run.link, s.code) {
            (Some(_), _) => link,
            (None, true) => code_color,
            (None, false) => color,
        };
        let pad = if s.code { PILL_PAD.len_utf8() } else { 0 };
        let mut styled = run_of(run.range.len() - pad * 2, font, text_color);
        styled.strikethrough = s.strike.then_some(StrikethroughStyle {
            thickness: px(1.0),
            color: None,
        });
        if pad > 0 {
            runs.push(plain(pad));
            runs.push(styled);
            runs.push(plain(pad));
        } else {
            runs.push(styled);
        }
        cursor = run.range.end;
    }
    if inline.text.len() > cursor {
        runs.push(plain(inline.text.len() - cursor));
    }
    runs
}

/// Paints a rounded pill behind each code span of the text it wraps; a text run's own
/// background is square and as tall as the line.
struct CodePills {
    child: AnyElement,
    layout: TextLayout,
    ranges: Vec<Range<usize>>,
    color: Hsla,
}

impl Element for CodePills {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        (self.child.request_layout(window, cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.child.prepaint(window, cx);
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let line = self.layout.line_height();
        let inset = (line - px(PILL_HEIGHT)) / 2.0;
        for range in &self.ranges {
            let (Some(mut start), Some(end)) = (
                self.layout.position_for_index(range.start),
                self.layout.position_for_index(range.end),
            ) else {
                continue;
            };
            // At a wrap, the span's start is still reported at the end of the line above.
            if let Some(inside) = self
                .layout
                .position_for_index(range.start + PILL_PAD.len_utf8())
                && inside.y > start.y
            {
                start = point(bounds.left(), inside.y);
            }
            // A span that wraps gets one piece per line.
            let mut top = start.y;
            while top <= end.y {
                let left = if top == start.y {
                    start.x
                } else {
                    bounds.left()
                };
                let right = if top == end.y { end.x } else { bounds.right() };
                if right - left > px(1.0) {
                    let pill = Bounds::from_corners(
                        point(left, top + inset),
                        point(right, top + inset + px(PILL_HEIGHT)),
                    );
                    window.paint_quad(fill(pill, self.color).corner_radii(px(p0_theme::RADIUS_SM)));
                }
                top += line;
            }
        }
        self.child.paint(window, cx);
    }
}

/// The inline with a thin space inside each end of every code span, so its pill has room.
fn pad_code(inline: &Inline) -> Cow<'_, Inline> {
    if !inline.runs.iter().any(|r| r.style.code) {
        return Cow::Borrowed(inline);
    }
    // A formula moves right by the padding of every code span before it.
    let math = inline
        .math
        .iter()
        .map(|m| {
            let before = inline
                .runs
                .iter()
                .filter(|r| r.style.code && r.range.end <= m.range.start)
                .count();
            let shift = before * 2 * PILL_PAD.len_utf8();
            Math {
                range: m.range.start + shift..m.range.end + shift,
                ..m.clone()
            }
        })
        .collect();
    let mut out = Inline {
        math,
        ..Inline::default()
    };
    let mut cursor = 0;
    for run in &inline.runs {
        out.text.push_str(&inline.text[cursor..run.range.start]);
        let start = out.text.len();
        if run.style.code {
            out.text.push(PILL_PAD);
        }
        out.text.push_str(&inline.text[run.range.clone()]);
        if run.style.code {
            out.text.push(PILL_PAD);
        }
        out.runs.push(Run {
            range: start..out.text.len(),
            style: run.style,
            link: run.link.clone(),
        });
        cursor = run.range.end;
    }
    out.text.push_str(&inline.text[cursor..]);
    Cow::Owned(out)
}

/// Code spans take the sentence's strong foreground, on a 10% tint of it.
fn code_color(style: MdStyle, palette: &AppPalette) -> Hsla {
    if style.user {
        style.text
    } else {
        palette.foreground
    }
}

fn text_runs(
    inline: &Inline,
    weight: FontWeight,
    style: MdStyle,
    palette: &AppPalette,
) -> Vec<TextRun> {
    inline_runs(
        inline,
        weight,
        style.text,
        code_color(style, palette),
        palette.info,
    )
}

fn inline_text(
    id: SharedString,
    inline: &Inline,
    weight: FontWeight,
    size: f32,
    style: MdStyle,
    marks: &Marks,
    palette: &AppPalette,
) -> AnyElement {
    // Marks count in the text without the padding.
    let pads: Vec<(usize, usize)> = inline
        .runs
        .iter()
        .filter(|r| r.style.code)
        .flat_map(|r| [r.range.start, r.range.end])
        .map(|at| (at, PILL_PAD.len_utf8()))
        .collect();
    let marks = &marks.shifted(&pads);
    let inline = pad_code(inline);
    let formulas = typeset_math(&inline, size, style.text);
    if formulas.is_empty() {
        styled_text(id, &inline, weight, style, marks, palette)
    } else {
        math_flow(id, &inline, &formulas, weight, size, style, marks, palette)
    }
}

/// The formulas that can be typeset, in order. The others stay as their source text.
fn typeset_math(inline: &Inline, size: f32, color: Hsla) -> Vec<(&Math, Arc<Typeset>)> {
    if inline.text.len() > MAX_FLOW_BYTES {
        return Vec::new();
    }
    inline
        .math
        .iter()
        .filter_map(|m| Some((m, typeset(&m.tex, m.display, size, color)?)))
        .collect()
}

/// Text of an inline already padded by [`pad_code`].
fn styled_text(
    id: SharedString,
    inline: &Inline,
    weight: FontWeight,
    style: MdStyle,
    marks: &Marks,
    palette: &AppPalette,
) -> AnyElement {
    let runs = marks.paint(text_runs(inline, weight, style, palette), palette.dark);
    let text = StyledText::new(SharedString::from(inline.text.clone())).with_runs(runs);
    let layout = text.layout().clone();
    let codes: Vec<Range<usize>> = inline
        .runs
        .iter()
        .filter(|r| r.style.code)
        .map(|r| r.range.clone())
        .collect();
    let links: Vec<(Range<usize>, String)> = inline
        .runs
        .iter()
        .filter_map(|r| Some((r.range.clone(), r.link.clone()?)))
        .collect();
    let child = if links.is_empty() {
        text.into_any_element()
    } else {
        let ranges = links.iter().map(|(r, _)| r.clone()).collect();
        let hinted = links.clone();
        InteractiveText::new(id, text)
            .tooltip(move |at, window, cx| {
                let (_, url) = hinted.iter().find(|(r, _)| r.contains(&at))?;
                let hint = crate::preview::link_hint(url, cx)?;
                Some(Tooltip::new(hint).build(window, cx))
            })
            .on_click(ranges, move |ix, _, cx| {
                if let Some((_, url)) = links.get(ix) {
                    crate::preview::open_link(url, cx);
                }
            })
            .into_any_element()
    };
    if codes.is_empty() {
        return marks.report(child, layout);
    }
    let pills = CodePills {
        child,
        layout: layout.clone(),
        ranges: codes,
        color: code_color(style, palette).opacity(0.1),
    };
    marks.report(pills.into_any_element(), layout)
}

#[derive(Debug, PartialEq, Eq)]
enum Piece {
    Text(Range<usize>),
    Formula(usize),
}

#[derive(Debug, PartialEq, Eq)]
enum Unit {
    /// Words and inline formulas with no space between them, which wrap together.
    Word(Vec<Piece>),
    Display(usize),
    Break,
}

/// Whether a line may wrap between two characters that have no space between them, which
/// Chinese and Japanese allow almost anywhere but not before closing punctuation or after
/// opening punctuation.
fn wraps_between(before: char, after: char) -> bool {
    let wide = |c: char| {
        matches!(c, '\u{2e80}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
            | '\u{ff00}'..='\u{ff60}' | '\u{20000}'..='\u{3ffff}')
    };
    (wide(before) || wide(after))
        && !"([{（「『【〈《〔｛［".contains(before)
        && !",.;:?!)]}、。，．：；？！）」』】〉》〕｝］".contains(after)
}

/// What a line with math wraps by. `formulas` holds each one's range and whether it is display
/// math, which takes a line of its own. Code spans are never split.
fn flow_units(inline: &Inline, formulas: &[(Range<usize>, bool)]) -> Vec<Unit> {
    /// Stands for a formula when deciding whether the text beside it may wrap.
    const FORMULA: char = 'x';
    fn close(units: &mut Vec<Unit>, word: &mut Vec<Piece>) {
        if !word.is_empty() {
            units.push(Unit::Word(std::mem::take(word)));
        }
    }
    // Returns the last character of the range.
    let text = |range: Range<usize>,
                mut before: Option<char>,
                units: &mut Vec<Unit>,
                word: &mut Vec<Piece>| {
        let mut start = range.start;
        let mut spaced = false;
        for (offset, ch) in inline.text[range.clone()].char_indices() {
            let ix = range.start + offset;
            let in_code = runs_from(inline, ix)
                .first()
                .is_some_and(|r| r.style.code && r.range.start < ix);
            let space = ch.is_whitespace() && ch != PILL_PAD && !in_code;
            let wraps = !in_code
                && !space
                && (spaced || before.is_some_and(|before| wraps_between(before, ch)));
            if ch == '\n' || wraps {
                // Spaces right after a display formula or a break would indent the line.
                let blank = inline.text[start..ix].trim().is_empty();
                if start < ix && !(blank && word.is_empty()) {
                    word.push(Piece::Text(start..ix));
                }
                close(units, word);
                start = ix;
                spaced = false;
            }
            if ch == '\n' {
                units.push(Unit::Break);
                start = ix + 1;
            } else {
                spaced |= space;
            }
            before = Some(ch);
        }
        if start < range.end {
            let blank = inline.text[start..range.end].trim().is_empty();
            if !(blank && word.is_empty()) {
                word.push(Piece::Text(start..range.end));
            }
            if spaced {
                close(units, word);
            }
        }
        before
    };
    let mut units = Vec::new();
    let mut word = Vec::new();
    let mut cursor = 0;
    let mut before = None;
    for (ix, (range, display)) in formulas.iter().enumerate() {
        let last = text(cursor..range.start, before, &mut units, &mut word);
        if *display {
            close(&mut units, &mut word);
            units.push(Unit::Display(ix));
            before = None;
        } else {
            if range.start > cursor && last.is_some_and(|c| wraps_between(c, FORMULA)) {
                close(&mut units, &mut word);
            }
            word.push(Piece::Formula(ix));
            before = Some(FORMULA);
        }
        cursor = range.end;
    }
    text(cursor..inline.text.len(), before, &mut units, &mut word);
    close(&mut units, &mut word);
    units
}

/// The runs that end after `ix`; they are in order and do not overlap.
fn runs_from(inline: &Inline, ix: usize) -> &[Run] {
    &inline.runs[inline.runs.partition_point(|r| r.range.end <= ix)..]
}

/// The part of `inline` in `range`, with its runs.
fn slice(inline: &Inline, range: Range<usize>) -> Inline {
    Inline {
        text: inline.text[range.clone()].to_owned(),
        runs: runs_from(inline, range.start)
            .iter()
            .take_while(|r| r.range.start < range.end)
            .filter_map(|r| {
                let start = r.range.start.max(range.start);
                let end = r.range.end.min(range.end);
                (start < end).then(|| Run {
                    range: start - range.start..end - range.start,
                    style: r.style,
                    link: r.link.clone(),
                })
            })
            .collect(),
        math: Vec::new(),
    }
}

/// Space above and below an inline formula so that, centered in its line like the words
/// beside it, its baseline meets theirs.
fn baseline_padding(ascent: f32, descent: f32, size: f32) -> (f32, f32) {
    let excess = ascent - descent - 2.0 * BASELINE_BELOW_MIDDLE * size;
    ((-excess).max(0.0), excess.max(0.0))
}

fn formula_image(formula: &Typeset) -> gpui_kit::Img {
    img(formula.image.clone())
        .w(px(formula.width))
        .h(px(formula.height()))
        .object_fit(ObjectFit::Contain)
}

#[allow(clippy::too_many_arguments)]
fn math_flow(
    id: SharedString,
    inline: &Inline,
    formulas: &[(&Math, Arc<Typeset>)],
    weight: FontWeight,
    size: f32,
    style: MdStyle,
    marks: &Marks,
    palette: &AppPalette,
) -> AnyElement {
    let ranges: Vec<_> = formulas
        .iter()
        .map(|(m, _)| (m.range.clone(), m.display))
        .collect();
    let piece = |piece: &Piece| match piece {
        Piece::Text(range) => styled_text(
            SharedString::from(format!("{id}-{}", range.start)),
            &slice(inline, range.clone()),
            weight,
            style,
            &marks.within(range.clone()),
            palette,
        ),
        Piece::Formula(ix) => {
            let formula = &formulas[*ix].1;
            let (above, below) = baseline_padding(formula.ascent, formula.descent, size);
            div()
                .max_w_full()
                .mx(px(-MATH_PADDING))
                .pt(px(above))
                .pb(px(below))
                .child(formula_image(formula).max_w_full())
                .into_any_element()
        }
    };
    let mut flow = div().w_full().min_w_0().flex().flex_wrap().items_center();
    for unit in flow_units(inline, &ranges) {
        flow = flow.child(match unit {
            Unit::Word(pieces) => match pieces.as_slice() {
                [only] => piece(only),
                several => div()
                    .max_w_full()
                    .flex()
                    .items_center()
                    .children(several.iter().map(piece))
                    .into_any_element(),
            },
            // A formula wider than the column scrolls sideways; the wheel still scrolls the feed.
            Unit::Display(ix) => div()
                .id(SharedString::from(format!("{id}-display-{ix}")))
                .w_full()
                .min_w_0()
                .flex()
                .py(px(4.0))
                .overflow_x_scroll()
                .restrict_scroll_to_axis()
                .child(
                    div()
                        .flex_none()
                        .mx_auto()
                        .child(formula_image(&formulas[ix].1)),
                )
                .into_any_element(),
            Unit::Break => div().w_full().into_any_element(),
        });
    }
    flow.into_any_element()
}

/// Space above `block` when it follows `prev`, with CSS margin collapsing.
fn gap_before(prev: Option<&MdBlock>, block: &MdBlock) -> f32 {
    match (prev, block) {
        (None, _) => 0.0,
        (_, MdBlock::Heading { .. }) => HEADING_TOP,
        (Some(MdBlock::ListItem { depth: above, .. }), MdBlock::ListItem { depth, marker, .. }) => {
            match marker {
                ListMarker::Continuation => 0.0,
                // A nested list keeps its own block margin.
                _ if above != depth => BLOCK_GAP,
                _ => ITEM_GAP,
            }
        }
        _ => BLOCK_GAP,
    }
}

/// `disc`/`circle`/`square` for bullets, `decimal`/`lower-alpha`/`lower-roman` for numbers.
fn list_marker(marker: ListMarker, depth: usize) -> String {
    match marker {
        ListMarker::Bullet => ["•", "◦", "▪"][depth.min(2)].to_owned(),
        ListMarker::Number(n) => match depth {
            1 if (1..=26).contains(&n) => format!("{}.", (b'a' + (n - 1) as u8) as char),
            2.. if (1..=39).contains(&n) => {
                let tens = ["", "x", "xx", "xxx"][(n / 10) as usize];
                let ones =
                    ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"][(n % 10) as usize];
                format!("{tens}{ones}.")
            }
            _ => format!("{n}."),
        },
        ListMarker::Continuation => String::new(),
    }
}

/// The badge in a code block's header, standing in for the web's file type icon.
fn language_badge(language: &str, palette: &AppPalette, icon_color: Hsla) -> AnyElement {
    let short = match language.to_ascii_lowercase().as_str() {
        "" | "text" | "txt" | "plain" | "plaintext" => {
            return svg()
                .path("icons/file-text.svg")
                .size(px(12.0))
                .text_color(icon_color)
                .into_any_element();
        }
        "typescript" | "ts" | "tsx" => "TS".to_owned(),
        "javascript" | "js" | "jsx" => "JS".to_owned(),
        "python" => "PY".to_owned(),
        "rust" => "RS".to_owned(),
        "bash" | "sh" | "shell" | "zsh" => "$_".to_owned(),
        other => other.chars().take(3).collect::<String>().to_uppercase(),
    };
    div()
        .h(px(12.0))
        .min_w(px(12.0))
        .px(px(1.5))
        .rounded(px(3.0))
        .flex()
        .items_center()
        .justify_center()
        .bg(palette.info.opacity(0.16))
        .text_color(palette.info)
        .text_size(px(7.0))
        .line_height(px(12.0))
        .font_weight(FontWeight::BOLD)
        .child(SharedString::from(short))
        .into_any_element()
}

/// Mono text: `colors` over the theme's code foreground.
fn colored_code(
    code: &str,
    colors: &[(std::ops::Range<usize>, Hsla)],
    marks: &Marks,
    palette: &AppPalette,
) -> StyledText {
    let syntax = if palette.dark {
        &p0_theme::SYNTAX_DARK
    } else {
        &p0_theme::SYNTAX_LIGHT
    };
    let fg: Hsla = gpui_kit::rgba(syntax.foreground).into();
    let run = |len, color| TextRun {
        len,
        font: mono_font(),
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let mut runs = Vec::new();
    let mut cursor = 0;
    for (range, color) in colors {
        if range.start > cursor {
            runs.push(run(range.start - cursor, fg));
        }
        runs.push(run(range.len(), *color));
        cursor = range.end;
    }
    if code.len() > cursor {
        runs.push(run(code.len() - cursor, fg));
    }
    StyledText::new(SharedString::from(code.to_owned())).with_runs(marks.paint(runs, palette.dark))
}

/// `Button size="icon-xs" variant="ghost"` with a 12px icon.
pub fn icon_button(
    id: String,
    icon: &str,
    active: bool,
    color: Hsla,
    palette: &AppPalette,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let hover = palette.row_hover;
    let mut b = div()
        .id(SharedString::from(id))
        .size(px(24.0))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(p0_theme::RADIUS_MD))
        .cursor_pointer()
        .hover(move |s| s.bg(hover))
        .child(
            svg()
                .path(SharedString::from(format!("icons/{icon}.svg")))
                .size(px(12.0))
                .text_color(color),
        );
    if active {
        b = b.bg(hover);
    }
    b
}

/// A markdown table: semibold header, a rule under the header and under every row.
fn table(
    id: &str,
    header: &[Inline],
    rows: &[Vec<Inline>],
    style: MdStyle,
    marked: &mut MarkedTexts,
    palette: &AppPalette,
    window: &Window,
) -> gpui_kit::Div {
    let cols = header
        .len()
        .max(rows.iter().map(Vec::len).max().unwrap_or(0));
    // The browser's auto layout shares the width in proportion to each column's longest cell.
    let text_width = |inline: &Inline, weight: FontWeight| {
        let text: SharedString = inline.text.replace('\n', " ").into();
        let runs = text_runs(inline, weight, style, palette);
        let line = window
            .text_system()
            .shape_line(text, px(BODY_SIZE), &runs, None);
        f32::from(line.width)
    };
    let width_of = |inline: &Inline, weight: FontWeight| {
        let inline = pad_code(inline);
        let mut width = 0.0;
        let mut cursor = 0;
        // A typeset formula takes its image's width, not its source's.
        for (math, formula) in typeset_math(&inline, BODY_SIZE, style.text) {
            width += text_width(&slice(&inline, cursor..math.range.start), weight);
            width += formula.width - 2.0 * MATH_PADDING;
            cursor = math.range.end;
        }
        width + text_width(&slice(&inline, cursor..inline.text.len()), weight)
    };
    let weights: Vec<f32> = (0..cols)
        .map(|c| {
            let head = header
                .get(c)
                .map_or(0.0, |i| width_of(i, FontWeight::SEMIBOLD));
            let widest = rows
                .iter()
                .filter_map(|r| r.get(c))
                .map(|i| width_of(i, FontWeight::NORMAL))
                .fold(head, f32::max);
            // The outer columns sit flush with the prose, so they pad one side only.
            let pad = if c == 0 || c + 1 == cols {
                CELL_PAD_X
            } else {
                CELL_PAD_X * 2.0
            };
            widest + pad
        })
        .collect();
    let total: f32 = weights.iter().sum::<f32>().max(1.0);
    let mut row = |cells: &[Inline], r: usize, head: bool| {
        let mut line = div()
            .w_full()
            .flex()
            .items_start()
            .border_b_1()
            .border_color(palette.border.opacity(0.6))
            .py(px(if head { 8.8 } else { 7.2 }));
        for (c, weight) in weights.iter().enumerate() {
            let mut cell = div().w(relative(weight / total)).min_w_0();
            if c > 0 {
                cell = cell.pl(px(CELL_PAD_X));
            }
            if c + 1 < cols {
                cell = cell.pr(px(CELL_PAD_X));
            }
            if let Some(inline) = cells.get(c) {
                let weight = if head {
                    FontWeight::SEMIBOLD
                } else {
                    FontWeight::NORMAL
                };
                cell = cell.child(inline_text(
                    SharedString::from(format!("{id}-{r}-{c}")),
                    inline,
                    weight,
                    BODY_SIZE,
                    style,
                    &marked.next(),
                    palette,
                ));
            }
            line = line.child(cell);
        }
        line
    };
    let mut t = div().w_full().flex().flex_col().child(row(header, 0, true));
    for (r, cells) in rows.iter().enumerate() {
        t = t.child(row(cells, r + 1, false));
    }
    t
}

/// Tab-separated cells, which pastes into a spreadsheet as a table.
fn table_text(header: &[Inline], rows: &[Vec<Inline>]) -> String {
    std::iter::once(header)
        .chain(rows.iter().map(Vec::as_slice))
        .map(|cells| {
            cells
                .iter()
                .map(|c| c.text.as_str())
                .collect::<Vec<_>>()
                .join("\t")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

impl P0App {
    /// A copy button that shows a check for a moment after copying.
    pub(crate) fn copy_button(
        &self,
        id: String,
        text: String,
        icon: &str,
        color: Hsla,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Stateful<gpui_kit::Div> {
        let done = self.feed.copied.as_deref() == Some(id.as_str());
        let key = id.clone();
        icon_button(
            id,
            if done { "check" } else { icon },
            false,
            if done { palette.success } else { color },
            palette,
        )
        .on_click(cx.listener(move |this, _, _, cx| {
            this.copy_with_feedback(key.clone(), text.clone(), cx);
        }))
    }

    /// Code in its syntax colors, plain until they are worked out. `id` names the block.
    pub(crate) fn highlighted(
        &self,
        id: &str,
        language: &str,
        code: &str,
        marks: &Marks,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> StyledText {
        let (colors, job) = self
            .highlights
            .borrow_mut()
            .get(id, language, code, palette.dark);
        if let Some(job) = job {
            let done = cx.background_executor().spawn(async move { job.run() });
            cx.spawn(async move |this, cx| {
                let done = done.await;
                this.update(cx, |app, cx| {
                    app.highlights.get_mut().finish(done);
                    cx.notify();
                })
                .ok();
            })
            .detach();
        }
        colored_code(code, &colors, marks, palette)
    }

    /// A `.chat-markdown-codeblock`: language and actions above the highlighted code.
    fn code_block(
        &self,
        id: &str,
        language: Option<&str>,
        code: &str,
        marks: &Marks,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Div {
        let lang = language.unwrap_or("").trim().to_owned();
        let code = code.strip_suffix('\n').unwrap_or(code);
        let header_fg = palette.foreground.opacity(0.72);
        // The block's own button turns the word wrap setting around.
        let unwrap_key = format!("nowrap:{id}");
        let wrapped = self.prefs.word_wrap != self.expanded_items.contains(&unwrap_key);
        let text = self.highlighted(id, &lang, code, marks, palette, cx);
        let layout = text.layout().clone();
        let mut pre = div()
            .id(SharedString::from(format!("code-{id}")))
            .px(px(14.4))
            .py(px(12.8))
            .text_size(px(CODE_SIZE))
            .line_height(px(CODE_LINE))
            .child(marks.report(text.into_any_element(), layout));
        if !wrapped {
            pre = pre.whitespace_nowrap().overflow_x_scroll();
        }
        div()
            .w_full()
            .rounded(px(p0_theme::RADIUS_LG))
            .border_1()
            .border_color(palette.border)
            .bg(palette.code_bg)
            .overflow_hidden()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .pt(px(6.0))
                    .pr(px(6.0))
                    .pl(px(12.0))
                    .child(language_badge(&lang, palette, header_fg))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(2.0))
                            .child(
                                icon_button(
                                    format!("code-wrap-{id}"),
                                    "text-wrap",
                                    wrapped,
                                    header_fg,
                                    palette,
                                )
                                .on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        this.toggle_item_expanded(unwrap_key.clone(), cx)
                                    },
                                )),
                            )
                            .child(self.copy_button(
                                format!("code-copy-{id}"),
                                code.to_owned(),
                                "copy",
                                header_fg,
                                palette,
                                cx,
                            )),
                    ),
            )
            .child(pre)
    }

    pub(crate) fn render_markdown(
        &self,
        item_id: &str,
        blocks: &[MdBlock],
        style: MdStyle,
        palette: &AppPalette,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut container = div()
            .flex()
            .flex_col()
            .w_full()
            .min_w_0()
            .text_size(px(BODY_SIZE))
            .line_height(px(BODY_LINE))
            .text_color(style.text);
        let with_threads = self.thread_link_blocks(blocks);
        let blocks = with_threads.as_deref().unwrap_or(blocks);
        let mut marked = self.marked_texts(item_id, blocks);
        let mut prev: Option<&MdBlock> = None;
        for (ix, block) in blocks.iter().enumerate() {
            let id = SharedString::from(format!("md-{item_id}-{ix}"));
            let mut gap = gap_before(prev, block);
            let el = match block {
                MdBlock::Heading { level, inline } => {
                    let size = match level {
                        1 => 20.0,
                        2 => 18.0,
                        3 => 16.0,
                        _ => 14.0,
                    };
                    let color = if style.user {
                        style.text
                    } else {
                        palette.foreground
                    };
                    div()
                        .text_size(px(size))
                        .line_height(px(size * 1.3))
                        .child(inline_text(
                            id,
                            inline,
                            FontWeight::SEMIBOLD,
                            size,
                            MdStyle {
                                text: color,
                                ..style
                            },
                            &marked.next(),
                            palette,
                        ))
                        .into_any_element()
                }
                MdBlock::Paragraph(inline) => div()
                    .child(inline_text(
                        id,
                        inline,
                        FontWeight::NORMAL,
                        BODY_SIZE,
                        style,
                        &marked.next(),
                        palette,
                    ))
                    .into_any_element(),
                MdBlock::ListItem {
                    depth,
                    marker,
                    inline,
                } => div()
                    .flex()
                    .items_start()
                    .pl(px(LIST_GUTTER * *depth as f32))
                    .child(
                        div()
                            .flex_none()
                            .w(px(LIST_GUTTER))
                            // A disc hangs further from its text than a number does.
                            .pr(px(match marker {
                                ListMarker::Bullet => 11.0,
                                _ => 5.0,
                            }))
                            .flex()
                            .justify_end()
                            .child(SharedString::from(list_marker(*marker, *depth))),
                    )
                    .child(div().flex_1().min_w_0().child(inline_text(
                        id,
                        inline,
                        FontWeight::NORMAL,
                        BODY_SIZE,
                        style,
                        &marked.next(),
                        palette,
                    )))
                    .into_any_element(),
                MdBlock::Quote(inline) => {
                    // Consecutive quoted paragraphs share one unbroken rule.
                    let inside = if matches!(prev, Some(MdBlock::Quote(_))) {
                        std::mem::take(&mut gap)
                    } else {
                        0.0
                    };
                    div()
                        .pl(px(12.8))
                        .pt(px(inside))
                        .border_l_2()
                        .border_color(style.text.opacity(0.35))
                        .child(inline_text(
                            id,
                            inline,
                            FontWeight::NORMAL,
                            BODY_SIZE,
                            style,
                            &marked.next(),
                            palette,
                        ))
                        .into_any_element()
                }
                MdBlock::Code { language, code } => self
                    .code_block(
                        &format!("{item_id}-{ix}"),
                        language.as_deref(),
                        code,
                        &marked.next(),
                        palette,
                        cx,
                    )
                    .into_any_element(),
                MdBlock::Table { header, rows } => div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .items_end()
                    .gap(px(2.0))
                    .child(table(
                        &id,
                        header,
                        rows,
                        style,
                        &mut marked,
                        palette,
                        window,
                    ))
                    .child(self.copy_button(
                        format!("table-copy-{item_id}-{ix}"),
                        table_text(header, rows),
                        "copy",
                        palette.muted_foreground,
                        palette,
                        cx,
                    ))
                    .into_any_element(),
                MdBlock::Rule => div()
                    .w_full()
                    .h(px(1.0))
                    .bg(if palette.dark {
                        palette.muted_foreground
                    } else {
                        palette.border
                    })
                    .into_any_element(),
            };
            let block_slot = div().pt(px(gap)).child(el);
            container = container.child(if style.fade_new {
                motion::fade_in_streamed(
                    block_slot,
                    SharedString::from(format!("md-in-{item_id}-{ix}")),
                )
            } else {
                block_slot.into_any_element()
            });
            prev = Some(block);
        }
        container.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::parse_markdown;

    #[test]
    fn blocks_space_like_chat_markdown() {
        let blocks = parse_markdown("# Title\n\nText\n\n- a\n- b\n  - c\n\nAfter");
        let gaps: Vec<f32> = blocks
            .iter()
            .enumerate()
            .map(|(i, b)| gap_before(i.checked_sub(1).map(|p| &blocks[p]), b))
            .collect();
        assert_eq!(
            gaps,
            vec![0.0, BLOCK_GAP, BLOCK_GAP, ITEM_GAP, BLOCK_GAP, BLOCK_GAP]
        );
    }

    #[test]
    fn inline_runs_cover_the_padded_text() {
        let blocks = parse_markdown("I added `clamp` and **bold** text");
        let MdBlock::Paragraph(inline) = &blocks[0] else {
            panic!("paragraph");
        };
        let padded = pad_code(inline);
        assert_eq!(padded.text, "I added \u{202f}clamp\u{202f} and bold text");
        let bold = padded.runs.iter().find(|r| r.style.strong).unwrap();
        assert_eq!(&padded.text[bold.range.clone()], "bold");
        let c = Hsla::default();
        let runs = inline_runs(&padded, FontWeight::NORMAL, c, c, c);
        assert_eq!(runs.iter().map(|r| r.len).sum::<usize>(), padded.text.len());
        assert!(
            runs.iter()
                .any(|r| r.len == "clamp".len() && r.font.family == mono_font().family)
        );
    }

    /// The units a line wraps by, formulas as `<n>` inline and `[n]` display.
    fn units(source: &str) -> Vec<String> {
        let blocks = parse_markdown(source);
        let MdBlock::Paragraph(inline) = &blocks[0] else {
            panic!("paragraph");
        };
        let inline = pad_code(inline);
        let ranges: Vec<_> = inline
            .math
            .iter()
            .map(|m| (m.range.clone(), m.display))
            .collect();
        for (math, (range, _)) in inline.math.iter().zip(&ranges) {
            assert!(inline.text[range.clone()].contains(&math.tex));
        }
        flow_units(&inline, &ranges)
            .into_iter()
            .map(|unit| match unit {
                Unit::Word(pieces) => pieces
                    .into_iter()
                    .map(|p| match p {
                        Piece::Text(r) => inline.text[r].replace(PILL_PAD, ""),
                        Piece::Formula(ix) => format!("<{ix}>"),
                    })
                    .collect::<Vec<_>>()
                    .join("+"),
                Unit::Display(ix) => format!("[{ix}]"),
                Unit::Break => "\\n".to_owned(),
            })
            .collect()
    }

    #[test]
    fn math_lines_wrap_by_word_and_keep_punctuation_with_formulas() {
        assert_eq!(
            units("Let `a b` be ($x$), so:\\[y\\] holds $z$."),
            [
                "Let ",
                "a b ",
                "be ",
                "(+<0>+), ",
                "so:",
                "[1]",
                "holds ",
                "<2>+."
            ]
        );
    }

    #[test]
    fn math_lines_wrap_between_chinese_characters() {
        assert_eq!(
            units("设函数$f$在（$a$）上。见`x`。"),
            [
                "设",
                "函",
                "数",
                "<0>",
                "在",
                "（+<1>+）",
                "上。",
                "见",
                "x。"
            ]
        );
    }

    #[test]
    fn inline_formulas_share_the_text_baseline() {
        // Mostly above the baseline: padded below. Mostly below: padded above.
        for (ascent, descent) in [(20.0, 1.0), (6.0, 6.0)] {
            let (above, below) = baseline_padding(ascent, descent, 14.0);
            let baseline = above + ascent - (above + ascent + descent + below) / 2.0;
            assert!((baseline - BASELINE_BELOW_MIDDLE * 14.0).abs() < 0.001);
        }
    }

    #[test]
    fn nested_numbers_change_style() {
        assert_eq!(list_marker(ListMarker::Number(2), 0), "2.");
        assert_eq!(list_marker(ListMarker::Number(2), 1), "b.");
        assert_eq!(list_marker(ListMarker::Number(14), 2), "xiv.");
    }
}
