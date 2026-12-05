//! Markdown (`pulldown-cmark`) to blocks of styled runs, cached per turn item by content hash.
//!
//! A paragraph is one string plus style runs, so it lays out as one `StyledText` and wraps like
//! text instead of like a row of boxes. The cache key is the item id and a hash of the source:
//! streaming updates can keep `updatedAt`, so a timestamp key would serve stale text.

use std::collections::HashMap;
use std::hash::{Hash as _, Hasher as _};
use std::ops::Range;
use std::sync::Arc;

use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

use crate::math_delims::{self, Formula, Piece};
use crate::thread_links::{bare_hosted_links, parse_thread_link};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunStyle {
    pub strong: bool,
    pub emphasis: bool,
    pub strike: bool,
    pub code: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub range: Range<usize>,
    pub style: RunStyle,
    pub link: Option<String>,
}

/// A formula inside an [`Inline`]. `range` covers its source in the text, so a formula that
/// cannot be typeset needs nothing but to be left there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Math {
    pub range: Range<usize>,
    pub tex: String,
    pub display: bool,
}

/// Text of one block plus the runs that style parts of it (plain text has no run).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Inline {
    pub text: String,
    pub runs: Vec<Run>,
    pub math: Vec<Math>,
}

impl Inline {
    fn push(&mut self, text: &str, style: RunStyle, link: Option<&str>) {
        if text.is_empty() {
            return;
        }
        let start = self.text.len();
        self.text.push_str(text);
        if style != RunStyle::default() || link.is_some() {
            self.runs.push(Run {
                range: start..self.text.len(),
                style,
                link: link.map(ToOwned::to_owned),
            });
        }
    }

    fn is_blank(&self) -> bool {
        self.text.trim().is_empty()
    }

    /// Makes links of the hosted thread links written bare, as the web does.
    fn link_bare_threads(&mut self) {
        for range in bare_hosted_links(&self.text) {
            let overlaps = |r: &&Run| r.range.start < range.end && r.range.end > range.start;
            if self
                .runs
                .iter()
                .filter(overlaps)
                .any(|r| r.link.is_some() || r.style.code)
            {
                continue;
            }
            let url = self.text[range.clone()].to_owned();
            // The runs inside the address keep their style and gain the link; the gaps between
            // them become runs of their own.
            let mut runs = Vec::new();
            let mut covered = range.start;
            let linked = |range: Range<usize>, style| Run {
                range,
                style,
                link: Some(url.clone()),
            };
            let mut after = Vec::new();
            for run in std::mem::take(&mut self.runs) {
                if run.range.end <= range.start {
                    runs.push(run);
                } else if run.range.start >= range.end {
                    after.push(run);
                } else {
                    let start = run.range.start.max(range.start);
                    let end = run.range.end.min(range.end);
                    if run.range.start < start {
                        runs.push(Run {
                            range: run.range.start..start,
                            ..run.clone()
                        });
                    }
                    if covered < start {
                        runs.push(linked(covered..start, RunStyle::default()));
                    }
                    runs.push(linked(start..end, run.style));
                    if run.range.end > end {
                        after.push(Run {
                            range: end..run.range.end,
                            ..run.clone()
                        });
                    }
                    covered = end;
                }
            }
            if covered < range.end {
                runs.push(linked(covered..range.end, RunStyle::default()));
            }
            runs.append(&mut after);
            self.runs = runs;
        }
    }

    fn has_thread_link(&self) -> bool {
        self.runs.iter().any(is_thread_link)
    }

    /// This inline with each thread link shown as `look` says, or `None` when it has none.
    fn with_thread_links(&self, look: &dyn Fn(&str) -> ThreadLinkLook) -> Option<Self> {
        if !self.has_thread_link() {
            return None;
        }
        let mut out = Self::default();
        let mut math = self.math.clone();
        let mut shift: isize = 0;
        let mut cursor = 0;
        let mut at = 0;
        while at < self.runs.len() {
            let run = &self.runs[at];
            out.text.push_str(&self.text[cursor..run.range.start]);
            // The runs of one link: its label can be styled in parts.
            let mut end = at + 1;
            while is_thread_link(run)
                && self.runs.get(end).is_some_and(|next| {
                    next.link == run.link && next.range.start == self.runs[end - 1].range.end
                })
            {
                end += 1;
            }
            let range = run.range.start..self.runs[end - 1].range.end;
            let written = &self.text[range.clone()];
            let start = out.text.len();
            match run.link.as_deref().filter(|_| is_thread_link(run)) {
                Some(href) => {
                    let look = look(href);
                    let link = look.open.then(|| href.to_owned());
                    // A link written as its own address shows the thread's name instead.
                    if parse_thread_link(written).is_some() {
                        out.push(&look.label, run.style, link.as_deref());
                        shift += look.label.len() as isize - written.len() as isize;
                        for formula in &mut math {
                            if formula.range.start >= start {
                                formula.range.start =
                                    formula.range.start.saturating_add_signed(shift);
                                formula.range.end = formula.range.end.saturating_add_signed(shift);
                            }
                        }
                        shift = 0;
                    } else {
                        for part in &self.runs[at..end] {
                            out.push(&self.text[part.range.clone()], part.style, link.as_deref());
                        }
                    }
                }
                None => out.push(written, run.style, run.link.as_deref()),
            }
            cursor = range.end;
            at = end;
        }
        out.text.push_str(&self.text[cursor..]);
        out.math = math;
        Some(out)
    }

    #[cfg(test)]
    pub fn link_at(&self, ix: usize) -> Option<&str> {
        self.runs
            .iter()
            .find(|r| r.range.contains(&ix))
            .and_then(|r| r.link.as_deref())
    }
}

fn is_thread_link(run: &Run) -> bool {
    run.link
        .as_deref()
        .is_some_and(|l| parse_thread_link(l).is_some())
}

/// How a thread link reads where it is written.
pub struct ThreadLinkLook {
    /// Replaces the address of a link written without a label.
    pub label: String,
    pub open: bool,
}

/// `blocks` with their thread links shown as `look` says, or `None` when they have none. It runs
/// on every render, so nothing is copied unless a link is there.
pub fn show_thread_links(
    blocks: &[MdBlock],
    look: &dyn Fn(&str) -> ThreadLinkLook,
) -> Option<Vec<MdBlock>> {
    let linked = |block: &MdBlock| match block {
        MdBlock::Heading { inline, .. }
        | MdBlock::Paragraph(inline)
        | MdBlock::ListItem { inline, .. }
        | MdBlock::Quote(inline) => inline.has_thread_link(),
        MdBlock::Table { header, rows } => header
            .iter()
            .chain(rows.iter().flatten())
            .any(Inline::has_thread_link),
        MdBlock::Code { .. } | MdBlock::Rule => false,
    };
    if !blocks.iter().any(linked) {
        return None;
    }
    let apply = |inline: &mut Inline| {
        if let Some(next) = inline.with_thread_links(look) {
            *inline = next;
        }
    };
    let mut out = blocks.to_vec();
    for block in &mut out {
        match block {
            MdBlock::Heading { inline, .. }
            | MdBlock::Paragraph(inline)
            | MdBlock::ListItem { inline, .. }
            | MdBlock::Quote(inline) => apply(inline),
            MdBlock::Table { header, rows } => {
                header
                    .iter_mut()
                    .chain(rows.iter_mut().flatten())
                    .for_each(apply);
            }
            MdBlock::Code { .. } | MdBlock::Rule => {}
        }
    }
    Some(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListMarker {
    Bullet,
    Number(u64),
    /// A later paragraph of the same item: indented, no marker.
    Continuation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MdBlock {
    Heading {
        level: u8,
        inline: Inline,
    },
    Paragraph(Inline),
    ListItem {
        depth: usize,
        marker: ListMarker,
        inline: Inline,
    },
    Quote(Inline),
    Code {
        language: Option<String>,
        code: String,
    },
    Table {
        header: Vec<Inline>,
        rows: Vec<Vec<Inline>>,
    },
    Rule,
}

struct ItemFrame {
    marker: ListMarker,
    emitted: bool,
}

#[derive(Default)]
struct Builder {
    blocks: Vec<MdBlock>,
    inline: Inline,
    style: (u32, u32, u32),
    links: Vec<String>,
    lists: Vec<Option<u64>>,
    items: Vec<ItemFrame>,
    quote_depth: u32,
    heading: Option<u8>,
    code: Option<(Option<String>, String)>,
    table: Option<TableFrame>,
    formulas: Vec<Formula>,
}

#[derive(Default)]
struct TableFrame {
    header: Vec<Inline>,
    rows: Vec<Vec<Inline>>,
    cells: Vec<Inline>,
}

impl Builder {
    fn run_style(&self) -> RunStyle {
        RunStyle {
            strong: self.style.0 > 0,
            emphasis: self.style.1 > 0,
            strike: self.style.2 > 0,
            code: false,
        }
    }

    fn text(&mut self, text: &str) {
        if let Some((_, code)) = self.code.as_mut() {
            code.push_str(&math_delims::restore(text, &self.formulas));
            return;
        }
        let style = self.run_style();
        let link = self.links.last().cloned();
        // A link's label stays clickable text.
        if link.is_some() {
            let text = math_delims::restore(text, &self.formulas);
            self.inline.push(&text, style, link.as_deref());
            return;
        }
        for piece in math_delims::pieces(text, &self.formulas) {
            match piece {
                Piece::Text(text) => self.inline.push(text, style, None),
                Piece::Math(formula) => {
                    let start = self.inline.text.len();
                    self.inline.push(&formula.source, style, None);
                    self.inline.math.push(Math {
                        range: start..self.inline.text.len(),
                        tex: formula.tex.clone(),
                        display: formula.display,
                    });
                }
            }
        }
    }

    fn inline_code(&mut self, text: &str) {
        let style = RunStyle {
            code: true,
            ..self.run_style()
        };
        let link = self.links.last().cloned();
        let text = math_delims::restore(text, &self.formulas);
        self.inline.push(&text, style, link.as_deref());
    }

    fn flush(&mut self) {
        // Inside a table the text belongs to the current cell.
        if self.table.is_some() {
            return;
        }
        if self.inline.is_blank() {
            self.inline = Inline::default();
            return;
        }
        let mut inline = std::mem::take(&mut self.inline);
        inline.link_bare_threads();
        let block = if let Some(level) = self.heading {
            MdBlock::Heading { level, inline }
        } else if let Some(item) = self.items.last_mut() {
            let marker = if item.emitted {
                ListMarker::Continuation
            } else {
                item.marker
            };
            item.emitted = true;
            MdBlock::ListItem {
                depth: self.items.len() - 1,
                marker,
                inline,
            }
        } else if self.quote_depth > 0 {
            MdBlock::Quote(inline)
        } else {
            MdBlock::Paragraph(inline)
        };
        self.blocks.push(block);
    }
}

pub fn parser_options() -> Options {
    Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_TABLES
}

pub fn parse_markdown(input: &str) -> Vec<MdBlock> {
    let mut b = Builder::default();
    let marked = math_delims::extract(input).map(|(markdown, formulas)| {
        b.formulas = formulas;
        markdown
    });
    let source = marked.as_deref().unwrap_or(input);
    for event in Parser::new_ext(source, parser_options()) {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                b.flush();
                b.heading = Some(heading_level_num(level));
            }
            Event::End(TagEnd::Heading(_)) => {
                b.flush();
                b.heading = None;
            }
            Event::End(TagEnd::Paragraph) => b.flush(),
            Event::Start(Tag::BlockQuote(_)) => {
                b.flush();
                b.quote_depth += 1;
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                b.flush();
                b.quote_depth = b.quote_depth.saturating_sub(1);
            }
            Event::Start(Tag::List(start)) => {
                // Text of a tight outer item ends where its nested list starts.
                b.flush();
                b.lists.push(start);
            }
            Event::End(TagEnd::List(_)) => {
                b.flush();
                b.lists.pop();
            }
            Event::Start(Tag::Item) => {
                b.flush();
                let marker = match b.lists.last_mut() {
                    Some(Some(n)) => {
                        let current = *n;
                        *n += 1;
                        ListMarker::Number(current)
                    }
                    _ => ListMarker::Bullet,
                };
                b.items.push(ItemFrame {
                    marker,
                    emitted: false,
                });
            }
            Event::End(TagEnd::Item) => {
                b.flush();
                b.items.pop();
            }
            Event::Start(Tag::CodeBlock(kind)) => {
                b.flush();
                let lang = match kind {
                    CodeBlockKind::Fenced(l) => {
                        let first = l.split_whitespace().next().unwrap_or("");
                        (!first.is_empty()).then(|| first.to_owned())
                    }
                    CodeBlockKind::Indented => None,
                };
                b.code = Some((lang, String::new()));
            }
            Event::End(TagEnd::CodeBlock) => {
                if let Some((language, code)) = b.code.take() {
                    b.blocks.push(MdBlock::Code {
                        language,
                        code: code.trim_end_matches('\n').to_owned(),
                    });
                }
            }
            Event::Start(Tag::Strong) => b.style.0 += 1,
            Event::End(TagEnd::Strong) => b.style.0 = b.style.0.saturating_sub(1),
            Event::Start(Tag::Emphasis) => b.style.1 += 1,
            Event::End(TagEnd::Emphasis) => b.style.1 = b.style.1.saturating_sub(1),
            Event::Start(Tag::Strikethrough) => b.style.2 += 1,
            Event::End(TagEnd::Strikethrough) => b.style.2 = b.style.2.saturating_sub(1),
            Event::Start(Tag::Link { dest_url, .. }) => {
                let url = math_delims::restore(&dest_url, &b.formulas).into_owned();
                b.links.push(url);
            }
            Event::End(TagEnd::Link) => {
                b.links.pop();
            }
            Event::Start(Tag::Table(_)) => {
                b.flush();
                b.table = Some(TableFrame::default());
            }
            Event::End(TagEnd::TableCell) => {
                let mut cell = std::mem::take(&mut b.inline);
                cell.link_bare_threads();
                if let Some(t) = b.table.as_mut() {
                    t.cells.push(cell);
                }
            }
            Event::End(TagEnd::TableHead) => {
                if let Some(t) = b.table.as_mut() {
                    t.header = std::mem::take(&mut t.cells);
                }
            }
            Event::End(TagEnd::TableRow) => {
                if let Some(t) = b.table.as_mut() {
                    let row = std::mem::take(&mut t.cells);
                    t.rows.push(row);
                }
            }
            Event::End(TagEnd::Table) => {
                if let Some(t) = b.table.take() {
                    b.blocks.push(MdBlock::Table {
                        header: t.header,
                        rows: t.rows,
                    });
                }
            }
            Event::Text(text) | Event::Html(text) | Event::InlineHtml(text) => b.text(&text),
            Event::Code(code) => b.inline_code(&code),
            Event::SoftBreak => b.text(if b.code.is_some() { "\n" } else { " " }),
            Event::HardBreak => b.text("\n"),
            Event::Rule => {
                b.flush();
                b.blocks.push(MdBlock::Rule);
            }
            Event::TaskListMarker(checked) => b.text(if checked { "☑ " } else { "☐ " }),
            _ => {}
        }
    }
    if let Some((language, code)) = b.code.take() {
        // An unterminated fence while the message is still streaming.
        b.blocks.push(MdBlock::Code { language, code });
    }
    b.flush();
    b.blocks
}

fn heading_level_num(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

fn content_hash(source: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    source.hash(&mut h);
    h.finish()
}

/// Parsed blocks per turn item. One entry per item: a changed source replaces it, so the cache
/// holds at most the open thread's items.
#[derive(Debug, Default)]
pub struct MarkdownCache {
    entries: HashMap<String, (u64, Arc<Vec<MdBlock>>)>,
}

impl MarkdownCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get_or_parse(&mut self, item_id: &str, source: &str) -> Arc<Vec<MdBlock>> {
        let hash = content_hash(source);
        if let Some((cached, blocks)) = self.entries.get(item_id)
            && *cached == hash
        {
            return blocks.clone();
        }
        let parsed = Arc::new(parse_markdown(source));
        self.entries
            .insert(item_id.to_owned(), (hash, parsed.clone()));
        parsed
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inline_text(block: &MdBlock) -> &str {
        match block {
            MdBlock::Heading { inline, .. }
            | MdBlock::Paragraph(inline)
            | MdBlock::ListItem { inline, .. }
            | MdBlock::Quote(inline) => &inline.text,
            MdBlock::Code { code, .. } => code,
            MdBlock::Table { .. } | MdBlock::Rule => "",
        }
    }

    #[test]
    fn paragraph_is_one_string_with_style_runs() {
        let blocks = parse_markdown("Hello **bold *both*** and `code` [docs](https://x.dev).");
        let [MdBlock::Paragraph(p)] = blocks.as_slice() else {
            panic!("{blocks:?}");
        };
        assert_eq!(p.text, "Hello bold both and code docs.");
        let both = p
            .runs
            .iter()
            .find(|r| &p.text[r.range.clone()] == "both")
            .unwrap();
        assert!(both.style.strong && both.style.emphasis);
        let code = p.runs.iter().find(|r| r.style.code).unwrap();
        assert_eq!(&p.text[code.range.clone()], "code");
        let docs_at = p.text.find("docs").unwrap();
        assert_eq!(p.link_at(docs_at), Some("https://x.dev"));
        assert_eq!(p.link_at(0), None);
    }

    #[test]
    fn nested_tight_lists_keep_their_own_items() {
        let blocks = parse_markdown("- a\n  - b\n  - c\n- d\n\n1. one\n2. two\n");
        let items: Vec<_> = blocks
            .iter()
            .map(|b| match b {
                MdBlock::ListItem {
                    depth,
                    marker,
                    inline,
                } => (*depth, *marker, inline.text.as_str()),
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            items,
            [
                (0, ListMarker::Bullet, "a"),
                (1, ListMarker::Bullet, "b"),
                (1, ListMarker::Bullet, "c"),
                (0, ListMarker::Bullet, "d"),
                (0, ListMarker::Number(1), "one"),
                (0, ListMarker::Number(2), "two"),
            ]
        );
    }

    #[test]
    fn loose_item_paragraphs_continue_the_item() {
        let blocks = parse_markdown("- first\n\n  second\n");
        assert!(matches!(
            &blocks[..],
            [
                MdBlock::ListItem {
                    marker: ListMarker::Bullet,
                    ..
                },
                MdBlock::ListItem {
                    marker: ListMarker::Continuation,
                    ..
                }
            ]
        ));
    }

    #[test]
    fn headings_code_quotes_and_unterminated_fences() {
        let blocks = parse_markdown(
            "# Title\n\n> quoted\n\n```rust\nfn main() {}\n```\n\n---\n\n```py\nprint(1)",
        );
        assert!(matches!(&blocks[0], MdBlock::Heading { level: 1, .. }));
        assert!(matches!(&blocks[1], MdBlock::Quote(_)));
        assert!(
            matches!(&blocks[2], MdBlock::Code { language: Some(l), code } if l == "rust" && code == "fn main() {}")
        );
        assert!(matches!(&blocks[3], MdBlock::Rule));
        assert!(matches!(&blocks[4], MdBlock::Code { language: Some(l), .. } if l == "py"));
        assert_eq!(inline_text(&blocks[4]), "print(1)");
    }

    #[test]
    fn tables_keep_header_and_cells() {
        let blocks =
            parse_markdown("before\n\n| Step | Tool |\n| --- | --- |\n| Read | `read` |\n\nafter");
        let [
            MdBlock::Paragraph(_),
            MdBlock::Table { header, rows },
            MdBlock::Paragraph(_),
        ] = blocks.as_slice()
        else {
            panic!("{blocks:?}");
        };
        let text = |cells: &[Inline]| cells.iter().map(|c| c.text.clone()).collect::<Vec<_>>();
        assert_eq!(text(header), ["Step", "Tool"]);
        assert_eq!(text(&rows[0]), ["Read", "read"]);
        assert!(rows[0][1].runs[0].style.code);
    }

    #[test]
    fn math_keeps_its_source_in_the_text_and_survives_markdown() {
        let blocks = parse_markdown(
            "**Energy** $E_a = m*c*$ and \\(x\\).\n\n- \\[ a \\\\ b \\]\n\n| $|y|$ |\n|---|\n\n\
             Costs $5 and $10, code `$x$`, [$z$](https://x.dev).",
        );
        let [
            MdBlock::Paragraph(first),
            MdBlock::ListItem { inline: item, .. },
            MdBlock::Table { header, .. },
            MdBlock::Paragraph(last),
        ] = blocks.as_slice()
        else {
            panic!("{blocks:?}");
        };
        assert_eq!(first.text, "Energy $E_a = m*c*$ and \\(x\\).");
        let sources: Vec<_> = first
            .math
            .iter()
            .map(|m| (&first.text[m.range.clone()], m.tex.as_str(), m.display))
            .collect();
        assert_eq!(
            sources,
            [
                ("$E_a = m*c*$", "E_a = m*c*", false),
                ("\\(x\\)", "x", false)
            ]
        );
        assert_eq!(item.math[0].tex, "a \\\\ b");
        assert!(item.math[0].display);
        assert_eq!(header[0].math[0].tex, "|y|");
        assert!(last.math.is_empty());
        assert_eq!(last.text, "Costs $5 and $10, code $x$, $z$.");
    }

    #[test]
    fn cache_follows_content_not_timestamps() {
        let mut cache = MarkdownCache::new();
        let a = cache.get_or_parse("item-1", "Hello");
        let b = cache.get_or_parse("item-1", "Hello");
        assert!(Arc::ptr_eq(&a, &b));
        // A streaming delta with the same updatedAt still shows the new text.
        let c = cache.get_or_parse("item-1", "Hello world");
        assert_eq!(inline_text(&c[0]), "Hello world");
        assert_eq!(cache.entries.len(), 1);
    }
}

#[cfg(test)]
mod thread_link_tests {
    use super::*;

    fn paragraph(blocks: &[MdBlock]) -> &Inline {
        let MdBlock::Paragraph(inline) = &blocks[0] else {
            panic!("paragraph");
        };
        inline
    }

    fn links(inline: &Inline) -> Vec<(&str, &str)> {
        inline
            .runs
            .iter()
            .filter_map(|r| Some((&inline.text[r.range.clone()], r.link.as_deref()?)))
            .collect()
    }

    #[test]
    fn a_bare_hosted_link_is_a_link() {
        let url = "https://app.t3.codes/threads/env_1/t_2";
        let blocks = parse_markdown(&format!("See **{url}** now, not `{url}`."));
        assert_eq!(links(paragraph(&blocks)), [(url, url)]);
    }

    #[test]
    fn thread_links_show_the_name_unless_the_author_wrote_one() {
        let blocks = parse_markdown(
            "A <t3-thread://v2/peer/t1>, [the **fix**](t3-thread://v2/peer/t2) and \
             <t3-thread://v2/gone/t3> [x](https://x.dev).",
        );
        let shown = show_thread_links(&blocks, &|href| ThreadLinkLook {
            label: "Thread on Studio".to_owned(),
            open: !href.contains("gone"),
        })
        .unwrap();
        let inline = paragraph(&shown);
        assert_eq!(
            inline.text,
            "A Thread on Studio, the fix and Thread on Studio x."
        );
        assert_eq!(
            links(inline),
            [
                ("Thread on Studio", "t3-thread://v2/peer/t1"),
                ("the ", "t3-thread://v2/peer/t2"),
                ("fix", "t3-thread://v2/peer/t2"),
                ("x", "https://x.dev"),
            ]
        );
        // Text without thread links is left alone.
        assert!(
            show_thread_links(&parse_markdown("[x](https://x.dev)"), &|_| unreachable!()).is_none()
        );
    }
}
