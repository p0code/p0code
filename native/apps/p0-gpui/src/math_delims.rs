//! Finds TeX formulas in Markdown (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) and swaps each for a
//! marker before `markdown.rs` parses it, so Markdown never reads `_`, `*`, `\\` or `|` inside a
//! formula. Code, HTML, link destinations, URLs, prices, shell variables, citations and a
//! formula that is not closed yet stay as they are.
//!
//! One pass collects the delimiters and a second pairs them by binary search, so hostile input
//! costs O(n log n) and nothing here recurses.

use std::borrow::Cow;
use std::ops::Range;

use pulldown_cmark::{Event, LinkType, Parser, Tag};

/// Longer formulas stay text.
pub const MAX_TEX_BYTES: usize = 4 * 1024;
/// Per message, so typesetting a hostile one cannot stall a frame for long.
const MAX_FORMULAS: usize = 200;
const MAX_MESSAGE_TEX_BYTES: usize = 24 * 1024;

/// Noncharacters, which no real text contains; a message that does gets no math.
const MARK_OPEN: char = '\u{fdd0}';
const MARK_CLOSE: char = '\u{fdd1}';

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Formula {
    pub tex: String,
    /// The formula as written, delimiters included: what shows when it cannot be typeset.
    pub source: String,
    pub display: bool,
}

/// The Markdown with each formula replaced by a marker. `None` when there is no formula.
pub fn extract(input: &str) -> Option<(String, Vec<Formula>)> {
    if !may_contain_math(input) || input.contains([MARK_OPEN, MARK_CLOSE]) {
        return None;
    }
    let scan = Scan::new(input);
    let mut out = String::with_capacity(input.len());
    let mut formulas: Vec<Formula> = Vec::new();
    let mut copied = 0;
    let mut tex_total = 0;
    for ix in 0..scan.tokens.len() {
        if scan.tokens[ix].at < copied {
            continue;
        }
        let Some((span, formula)) = scan.formula_at(ix) else {
            continue;
        };
        tex_total += formula.tex.len();
        if formulas.len() == MAX_FORMULAS || tex_total > MAX_MESSAGE_TEX_BYTES {
            break;
        }
        out.push_str(&input[copied..span.start]);
        out.push(MARK_OPEN);
        out.push_str(&formulas.len().to_string());
        out.push(MARK_CLOSE);
        copied = span.end;
        formulas.push(formula);
    }
    if formulas.is_empty() {
        return None;
    }
    out.push_str(&input[copied..]);
    Some((out, formulas))
}

pub enum Piece<'a> {
    Text(&'a str),
    Math(&'a Formula),
}

/// A parsed text node split at its markers.
pub fn pieces<'a>(mut text: &'a str, formulas: &'a [Formula]) -> Vec<Piece<'a>> {
    let mut out = Vec::new();
    while let Some(open) = text.find(MARK_OPEN) {
        let after = &text[open + MARK_OPEN.len_utf8()..];
        let Some(close) = after.find(MARK_CLOSE) else {
            break;
        };
        out.push(Piece::Text(&text[..open]));
        if let Some(formula) = after[..close]
            .parse()
            .ok()
            .and_then(|i: usize| formulas.get(i))
        {
            out.push(Piece::Math(formula));
        }
        text = &after[close + MARK_CLOSE.len_utf8()..];
    }
    out.push(Piece::Text(text));
    out
}

/// `text` with every marker put back as written, for places that never typeset (code, URLs).
pub fn restore<'a>(text: &'a str, formulas: &[Formula]) -> Cow<'a, str> {
    if !text.contains(MARK_OPEN) {
        return Cow::Borrowed(text);
    }
    Cow::Owned(
        pieces(text, formulas)
            .into_iter()
            .map(|piece| match piece {
                Piece::Text(s) => s,
                Piece::Math(f) => f.source.as_str(),
            })
            .collect(),
    )
}

/// Skips the scan for messages that cannot hold a formula: `$` needs a second `$` on its line.
fn may_contain_math(text: &str) -> bool {
    text.contains("$$")
        || text.contains("\\(")
        || text.contains("\\[")
        || text
            .lines()
            .any(|line| line.bytes().filter(|&b| b == b'$').nth(1).is_some())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    ParenOpen,
    ParenClose,
    BracketOpen,
    BracketClose,
    /// A run of this many `$`.
    Dollar(usize),
}

#[derive(Clone, Copy)]
struct Token {
    at: usize,
    kind: Kind,
}

struct Scan<'a> {
    input: &'a str,
    tokens: Vec<Token>,
    paren_closes: Vec<usize>,
    bracket_closes: Vec<usize>,
    double_dollars: Vec<usize>,
    /// Offsets no formula may reach across: code, HTML, link targets, blank lines.
    stops: Vec<usize>,
    newlines: Vec<usize>,
}

/// Byte ranges where delimiters mean nothing, in start order.
fn protected_ranges(input: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    for (event, range) in
        Parser::new_ext(input, crate::markdown::parser_options()).into_offset_iter()
    {
        match event {
            Event::Start(Tag::CodeBlock(_) | Tag::HtmlBlock)
            | Event::Code(_)
            | Event::Html(_)
            | Event::InlineHtml(_) => ranges.push(range),
            Event::Start(Tag::Link { link_type, .. }) => match link_type {
                LinkType::Autolink | LinkType::Email => ranges.push(range),
                _ => ranges.extend(destination(input, range)),
            },
            Event::Start(Tag::Image { .. }) => ranges.extend(destination(input, range)),
            _ => {}
        }
    }
    ranges.sort_by_key(|r| r.start);
    ranges
}

/// The `](…)` of an inline link.
fn destination(input: &str, link: Range<usize>) -> Option<Range<usize>> {
    let at = input[link.clone()].rfind("](")?;
    Some(link.start + at..link.end)
}

impl<'a> Scan<'a> {
    fn new(input: &'a str) -> Self {
        let mut scan = Self {
            input,
            tokens: Vec::new(),
            paren_closes: Vec::new(),
            bracket_closes: Vec::new(),
            double_dollars: Vec::new(),
            stops: Vec::new(),
            newlines: Vec::new(),
        };
        let mut offset = 0;
        for line in input.split_inclusive('\n') {
            // A quote marker alone still ends the paragraph.
            if line.bytes().all(|b| b.is_ascii_whitespace() || b == b'>') {
                scan.stops.push(offset);
            }
            offset += line.len();
            if line.ends_with('\n') {
                scan.newlines.push(offset - 1);
            }
        }

        let protected = protected_ranges(input);
        scan.stops.extend(protected.iter().map(|r| r.start));
        let bytes = input.as_bytes();
        let mut next = 0;
        let mut i = 0;
        while i < bytes.len() {
            while protected.get(next).is_some_and(|r| r.end <= i) {
                next += 1;
            }
            if let Some(range) = protected.get(next)
                && range.start <= i
            {
                i = range.end;
                continue;
            }
            match bytes[i] {
                b'\\' => {
                    let kind = match bytes.get(i + 1) {
                        Some(b'(') => Some(Kind::ParenOpen),
                        Some(b')') => Some(Kind::ParenClose),
                        Some(b'[') => Some(Kind::BracketOpen),
                        Some(b']') => Some(Kind::BracketClose),
                        _ => None,
                    };
                    if let Some(kind) = kind {
                        scan.push(i, kind);
                    }
                    // Pairs, so `\\)` and `\$` are never delimiters.
                    i += 2;
                }
                b'$' => {
                    let run = bytes[i..].iter().take_while(|&&b| b == b'$').count();
                    scan.push(i, Kind::Dollar(run));
                    i += run;
                }
                b'h' if bytes[i..].starts_with(b"http://")
                    || bytes[i..].starts_with(b"https://") =>
                {
                    i += bytes[i..]
                        .iter()
                        .position(|&b| b.is_ascii_whitespace() || b"<>\"`".contains(&b))
                        .unwrap_or(bytes.len() - i);
                }
                _ => i += 1,
            }
        }
        scan.stops.sort_unstable();
        scan
    }

    fn push(&mut self, at: usize, kind: Kind) {
        match kind {
            Kind::ParenClose => self.paren_closes.push(at),
            Kind::BracketClose => self.bracket_closes.push(at),
            Kind::Dollar(2) => self.double_dollars.push(at),
            _ => {}
        }
        self.tokens.push(Token { at, kind });
    }

    /// The formula this delimiter opens, with the bytes it replaces.
    fn formula_at(&self, ix: usize) -> Option<(Range<usize>, Formula)> {
        let Token { at, kind } = self.tokens[ix];
        let first_from =
            |list: &[usize], from: usize| list.get(list.partition_point(|&p| p < from)).copied();
        let (width, close, display) = match kind {
            Kind::ParenOpen => (2, first_from(&self.paren_closes, at + 2)?, false),
            Kind::BracketOpen => (2, first_from(&self.bracket_closes, at + 2)?, true),
            Kind::Dollar(2) => (2, first_from(&self.double_dollars, at + 2)?, true),
            // Only the very next `$` can close a `$`.
            Kind::Dollar(1) => {
                let next = self.tokens[ix + 1..]
                    .iter()
                    .find(|t| matches!(t.kind, Kind::Dollar(_)))?;
                if next.kind != Kind::Dollar(1) {
                    return None;
                }
                (1, next.at, false)
            }
            _ => return None,
        };
        let content = at + width..close;
        let span = at..close + width;
        if content.len() > MAX_TEX_BYTES || has_between(&self.stops, at, close) {
            return None;
        }
        let multiline = has_between(&self.newlines, content.start, content.end);
        let raw = &self.input[content];
        let after = &self.input[span.end..];
        match kind {
            Kind::BracketOpen if is_citation(raw) => return None,
            Kind::Dollar(width) => {
                // A formula never starts by closing something: `($$) and ($$)`.
                if raw.starts_with([')', ']', '}', ',', ';', ':']) {
                    return None;
                }
                if width == 1 && (multiline || !is_dollar_formula(raw, after)) {
                    return None;
                }
                // Across lines, `$$` must open its line and close one.
                if width == 2 && multiline && !(self.opens_line(at) && ends_line(after)) {
                    return None;
                }
            }
            _ => {}
        }
        let quote = self.quote_depth(at);
        let tex = unquote(raw, quote);
        let tex = tex.trim();
        if tex.is_empty() {
            return None;
        }
        let formula = Formula {
            tex: tex.to_owned(),
            source: unquote(&self.input[span.clone()], quote).into_owned(),
            display,
        };
        Some((span, formula))
    }

    fn line_before(&self, at: usize) -> &str {
        let start = self.input[..at].rfind('\n').map_or(0, |i| i + 1);
        &self.input[start..at]
    }

    /// Only quote and list markers precede `at` on its line.
    fn opens_line(&self, at: usize) -> bool {
        // Bounded, so many openers on one long line stay cheap.
        let before = &self.input.as_bytes()[..at];
        let prefix = before
            .iter()
            .rev()
            .take(32)
            .take_while(|&&b| b != b'\n')
            .count();
        prefix < 32
            && before[at - prefix..]
                .iter()
                .all(|b| b" \t>-*+.0123456789".contains(b))
    }

    fn quote_depth(&self, at: usize) -> usize {
        if !self.opens_line(at) {
            return 0;
        }
        self.line_before(at).matches('>').count()
    }
}

fn has_between(sorted: &[usize], from: usize, to: usize) -> bool {
    sorted
        .get(sorted.partition_point(|&p| p < from))
        .is_some_and(|&p| p < to)
}

/// Strips up to `depth` quote markers from every continuation line.
fn unquote(text: &str, depth: usize) -> Cow<'_, str> {
    if depth == 0 || !text.contains('\n') {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    for (ix, mut line) in text.split_inclusive('\n').enumerate() {
        if ix > 0 {
            for _ in 0..depth {
                let Some(rest) = line.trim_start_matches([' ', '\t']).strip_prefix('>') else {
                    break;
                };
                line = rest.strip_prefix(' ').unwrap_or(rest);
            }
        }
        out.push_str(line);
    }
    Cow::Owned(out)
}

fn ends_line(after: &str) -> bool {
    let rest = after.trim_start_matches(['.', ',', ';', ':', ' ', '\t', '\r']);
    rest.is_empty() || rest.starts_with('\n')
}

/// `\[1\]` and `\[2-4\]` are escaped brackets, not math.
fn is_citation(raw: &str) -> bool {
    raw.chars()
        .all(|c| c.is_whitespace() || c.is_ascii_digit() || ",-–".contains(c))
}

/// Tells `$x$` from two prices or shell variables that happen to share a line.
fn is_dollar_formula(raw: &str, after: &str) -> bool {
    let bytes = raw.as_bytes();
    let (Some(&first), Some(&last)) = (bytes.first(), bytes.last()) else {
        return false;
    };
    if first.is_ascii_whitespace() || last.is_ascii_whitespace() {
        return false;
    }
    // `$5-$10`
    if after.starts_with(|c: char| c.is_ascii_digit()) {
        return false;
    }
    // `$HOME/$USER`, `?$a=1&$b=2`, `$HOME,$PATH`: the text ends on a separator, unlike TeX's
    // `a^-` or `\&`.
    let escaped = bytes.len() > 1 && b"^_{\\".contains(&bytes[bytes.len() - 2]);
    if bytes.len() > 1 && b",/-=:&(".contains(&last) && !escaped {
        // `$x,$` before punctuation is a formula ending a clause.
        return last == b','
            && after
                .chars()
                .next()
                .is_none_or(|c| c.is_whitespace() || ".,;:)]}".contains(c));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(source: &str) -> Vec<(bool, String)> {
        extract(source)
            .map(|(_, f)| f.into_iter().map(|f| (f.display, f.tex)).collect())
            .unwrap_or_default()
    }

    fn inline(tex: &str) -> (bool, String) {
        (false, tex.to_owned())
    }

    fn display(tex: &str) -> (bool, String) {
        (true, tex.to_owned())
    }

    #[test]
    fn reads_the_four_delimiters() {
        assert_eq!(
            found("Inline $x^2$ and \\(y_1\\), display $$a+b$$ and \\[c\\]."),
            [inline("x^2"), inline("y_1"), display("a+b"), display("c")]
        );
        assert_eq!(found("$$\n\\frac{a}{b}\n$$"), [display("\\frac{a}{b}")]);
        assert_eq!(
            found("Where\n\\[\nx\n- y\n# z\n\\]\nholds."),
            [display("x\n- y\n# z")]
        );
        assert_eq!(found("$$x^2\n+y^2$$"), [display("x^2\n+y^2")]);
        assert_eq!(found("- item\n\n  $$\n  x\n  $$"), [display("x")]);
        assert_eq!(found("| $|x|$ | y |\n|---|---|"), [inline("|x|")]);
        assert_eq!(
            found("The $n$th term of $x,$ and $0^-$."),
            [inline("n"), inline("x,"), inline("0^-")]
        );
    }

    #[test]
    fn quoted_blocks_lose_their_quote_markers() {
        let (_, formulas) = extract("> $$\n> a\n> + b\n> $$").unwrap();
        assert_eq!(formulas[0].tex, "a\n+ b");
        assert_eq!(formulas[0].source, "$$\na\n+ b\n$$");
    }

    #[test]
    fn prices_variables_and_citations_stay_text() {
        for prose in [
            "It costs $5 and $10.",
            "Budget $5-$10 per seat, or $20,000-$30,000 a year.",
            "Plans are $5/$10 monthly, or $5,$10.",
            "US$5 against CA$7",
            "A single $ sign, then another $ sign.",
            "Run $browser then $deploy on it.",
            "Set $HOME,$PATH and $HOME, $PATH before running.",
            "Join $HOME/$USER with ${A}-${B} and $A:$B.",
            "Rated ($$) and ($$) by price.",
            "- cheap $$\n- dear $$",
            "As shown in \\[1\\] and \\[2, 3\\].",
            "Empty \\( \\) and \\[\\] and $$ $$",
            "Pay $1,000,$2,000 now.",
        ] {
            assert_eq!(found(prose), [], "{prose}");
        }
        assert_eq!(
            found("Price $5-$10 stays; the formula is $x_i$ and $5$."),
            [inline("x_i"), inline("5")]
        );
    }

    #[test]
    fn code_html_links_and_escapes_are_left_alone() {
        for markdown in [
            "Use `$x$` and `\\(y\\)` in code.",
            "```\n$x$ \\(y\\)\n```",
            "1. Step\n\n    ```sh\n    echo $a$\n\n    echo $$b$$\n    ```",
            "> ```\n> $x$\n> ```",
            "    $x$",
            "<span title=\"$x$\">hi</span>",
            "Escaped \\$x\\$ and \\\\(x\\\\) stay.",
            "See [docs](https://example.com/$a$) here.",
            "Set $TOKEN, then open [users](/v1/users?$select=id).",
            "Set $TOKEN, then open <https://example.com/users?$select=id>.",
            "Query https://example.com/?$a=1&$b=2 now.",
        ] {
            assert_eq!(found(markdown), [], "{markdown}");
        }
        assert_eq!(found("Pay \\$$x$ now."), [inline("x")]);
        assert_eq!(found("Cost $a\\$b$."), [inline("a\\$b")]);
        assert_eq!(
            found("$$\\begin{matrix}a\\\\[2pt]b\\end{matrix}$$"),
            [display("\\begin{matrix}a\\\\[2pt]b\\end{matrix}")]
        );
    }

    #[test]
    fn unclosed_math_stays_text() {
        for streaming in [
            "$x^2",
            "$$\n\\sum_i x_i",
            "\\(a + b",
            "\\[\nx^2",
            "$$a$",
            "costs $5-$",
            "a $x\n\ny$ b",
            "\\(a\n\nb\\)",
            "```math\n$x$",
        ] {
            assert_eq!(found(streaming), [], "{streaming:?}");
        }
    }

    #[test]
    fn every_streamed_prefix_only_finds_finished_formulas() {
        let message = "Energy \\(E = mc^2\\), cost $5 and $10, then\n\n$$\n\\frac{1}{2}\n$$\n\n\
                       > \\[ a_i \\]\n\nand $é+漢$ done.";
        let all = found(message);
        assert_eq!(all.len(), 4);
        for (end, _) in message.char_indices() {
            let some = found(&message[..end]);
            assert!(all.starts_with(&some), "{:?}: {some:?}", &message[..end]);
        }
    }

    #[test]
    fn markers_split_and_restore() {
        let (marked, formulas) = extract("a $x$ b \\(y\\)").unwrap();
        assert_eq!(restore(&marked, &formulas), "a $x$ b \\(y\\)");
        assert_eq!(extract("\u{fdd0}0\u{fdd1} $x$"), None);
    }

    #[test]
    fn hostile_messages_scan_quickly_and_stay_bounded() {
        let started = std::time::Instant::now();
        for hostile in [
            "$".repeat(100_000),
            "$a".repeat(50_000),
            "$x$ ".repeat(25_000),
            "\\( a ".repeat(20_000),
            "\\[ a ".repeat(20_000),
            "\\[\n".repeat(30_000),
            "$$ a ".repeat(20_000),
            "$$\n".repeat(30_000),
            "\\".repeat(100_001),
            "> ".repeat(2_000) + "$x$",
            "[".repeat(20_000) + "$x$" + &"](".repeat(20_000),
            "`$x$` \\(".repeat(10_000),
            format!("${}$", "{".repeat(50_000)),
        ] {
            if let Some((_, formulas)) = extract(&hostile) {
                assert!(formulas.len() <= MAX_FORMULAS);
                let bytes: usize = formulas.iter().map(|f| f.tex.len()).sum();
                assert!(bytes <= MAX_MESSAGE_TEX_BYTES);
            }
        }
        let elapsed = started.elapsed();
        assert!(elapsed.as_secs() < 10, "took {elapsed:?}");
    }
}
