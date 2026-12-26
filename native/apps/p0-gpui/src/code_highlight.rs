//! Syntax colors for chat code blocks: syntect scopes mapped to the highlight names the web's
//! themes color (`p0_theme::SYNTAX_LIGHT` / `SYNTAX_DARK`, generated from them).

use std::collections::HashMap;
use std::ops::Range;
use std::sync::{Arc, LazyLock};

use gpui_kit::{Hsla, rgba};
use p0_theme::SyntaxPalette;
use syntect::parsing::{ParseState, Scope, ScopeStack, SyntaxReference, SyntaxSet};
use syntect::util::LinesWithEndings;

static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_newlines);

pub type ColorRuns = Arc<Vec<(Range<usize>, Hsla)>>;

/// Bounds the code kept with its colors, unless more than this is on screen at once.
const MAX_BYTES: usize = 24 * 1024 * 1024;
const MAX_BLOCKS: usize = 512;

/// The colors of each code block, worked out off the UI thread: parsing takes about 6 ms per
/// kilobyte, and a streaming block changes many times a second.
#[derive(Default)]
pub struct Highlights {
    blocks: HashMap<String, Block>,
    frame: u64,
    bytes: usize,
}

struct Block {
    colored: Option<Colored>,
    coloring: bool,
    /// The last frame that drew it.
    drawn: u64,
}

struct Colored {
    language: String,
    code: String,
    dark: bool,
    runs: ColorRuns,
}

impl Colored {
    fn bytes(&self) -> usize {
        self.code.len() + self.runs.len() * size_of::<(Range<usize>, Hsla)>()
    }
}

/// A block to color; [`Highlights::finish`] takes the result.
pub struct Job {
    id: String,
    language: String,
    code: String,
    dark: bool,
}

pub struct Done(String, Colored);

impl Job {
    pub fn run(self) -> Done {
        let palette = if self.dark {
            &p0_theme::SYNTAX_DARK
        } else {
            &p0_theme::SYNTAX_LIGHT
        };
        let runs = Arc::new(colorize(&self.language, &self.code, palette));
        let colored = Colored {
            language: self.language,
            code: self.code,
            dark: self.dark,
            runs,
        };
        Done(self.id, colored)
    }
}

impl Highlights {
    pub fn next_frame(&mut self) {
        self.frame += 1;
    }

    /// The colors known for the block and, when they are not all of them, the work to do. Text
    /// added since they were worked out stays plain meanwhile. One job per block at a time.
    pub fn get(
        &mut self,
        id: &str,
        language: &str,
        code: &str,
        dark: bool,
    ) -> (ColorRuns, Option<Job>) {
        if is_plain(language) {
            return Default::default();
        }
        let block = self.blocks.entry(id.to_owned()).or_insert(Block {
            colored: None,
            coloring: false,
            drawn: 0,
        });
        block.drawn = self.frame;
        let usable = block.colored.as_ref().filter(|colored| {
            colored.dark == dark && colored.language == language && code.starts_with(&colored.code)
        });
        let runs = usable.map(|c| c.runs.clone()).unwrap_or_default();
        if block.coloring || usable.is_some_and(|colored| colored.code.len() == code.len()) {
            return (runs, None);
        }
        block.coloring = true;
        let job = Job {
            id: id.to_owned(),
            language: language.to_owned(),
            code: code.to_owned(),
            dark,
        };
        (runs, Some(job))
    }

    pub fn finish(&mut self, Done(id, colored): Done) {
        let Some(block) = self.blocks.get_mut(&id) else {
            return;
        };
        block.coloring = false;
        self.bytes += colored.bytes();
        if let Some(old) = block.colored.replace(colored) {
            self.bytes -= old.bytes();
        }
        while self.bytes > MAX_BYTES || self.blocks.len() > MAX_BLOCKS {
            // Dropping a block on screen would have it colored again at once, and forever.
            let oldest = self
                .blocks
                .iter()
                .filter(|(_, block)| block.drawn < self.frame && !block.coloring)
                .min_by_key(|(_, block)| block.drawn)
                .map(|(id, _)| id.clone());
            let Some(block) = oldest.and_then(|id| self.blocks.remove(&id)) else {
                return;
            };
            self.bytes -= block.colored.map_or(0, |colored| colored.bytes());
        }
    }
}

fn is_plain(language: &str) -> bool {
    matches!(
        language.trim().to_ascii_lowercase().as_str(),
        "" | "text" | "plaintext" | "txt"
    )
}

fn colorize(language: &str, code: &str, palette: &SyntaxPalette) -> Vec<(Range<usize>, Hsla)> {
    let Some(syntax) = find_syntax(language) else {
        return Vec::new();
    };
    let color = |name: &str| {
        palette
            .colors
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, c)| Hsla::from(rgba(*c)))
    };
    let mut names = HashMap::<Scope, Option<&'static str>>::new();
    let mut runs: Vec<(Range<usize>, Hsla)> = Vec::new();
    let mut push = |range: Range<usize>, stack: &ScopeStack| {
        if range.is_empty() {
            return;
        }
        // The innermost named scope wins: a string's quotes color as the string.
        let Some(c) = stack
            .scopes
            .iter()
            .rev()
            .find_map(|s| *names.entry(*s).or_insert_with(|| highlight_name(*s)))
            .and_then(color)
        else {
            return;
        };
        match runs.last_mut() {
            Some((last, lc)) if last.end == range.start && *lc == c => last.end = range.end,
            _ => runs.push((range, c)),
        }
    };
    let mut state = ParseState::new(syntax);
    let mut stack = ScopeStack::new();
    let mut offset = 0;
    for line in LinesWithEndings::from(code) {
        if let Ok(ops) = state.parse_line(line, &SYNTAXES) {
            let mut cursor = 0;
            for (ix, op) in ops {
                push(offset + cursor..offset + ix, &stack);
                let _ = stack.apply(&op);
                cursor = ix;
            }
            push(offset + cursor..offset + line.len(), &stack);
        }
        offset += line.len();
    }
    runs
}

fn find_syntax(language: &str) -> Option<&'static SyntaxReference> {
    if is_plain(language) {
        return None;
    }
    let lang = language.trim().to_ascii_lowercase();
    let alias = match lang.as_str() {
        "typescript" | "tsx" => "ts",
        "javascript" | "jsx" | "mjs" | "cjs" => "js",
        "shell" | "zsh" | "console" | "shellscript" => "sh",
        "rust" => "rs",
        "python" => "py",
        "csharp" => "cs",
        "golang" => "go",
        "yml" => "yaml",
        other => other,
    };
    [lang.as_str(), alias]
        .into_iter()
        .find_map(|t| SYNTAXES.find_syntax_by_token(t))
        .filter(|s| s.name != "Plain Text")
}

/// The theme highlight name for a TextMate scope, or `None` for scopes that only group others.
fn highlight_name(scope: Scope) -> Option<&'static str> {
    let scope = scope.build_string();
    let is = |p: &str| {
        scope == p
            || scope
                .strip_prefix(p)
                .is_some_and(|rest| rest.starts_with('.'))
    };
    const TABLE: &[(&[&str], &str)] = &[
        // Plain words after a shell command, which the web's grammar colors as variables.
        (&["meta.function-call.arguments"], "variable"),
        (
            &[
                "punctuation.definition.string",
                "punctuation.definition.comment",
                "invalid",
                "meta",
                "source",
                "text",
            ],
            "",
        ),
        (
            &["comment.block.documentation", "comment.line.documentation"],
            "comment.doc",
        ),
        (&["comment"], "comment"),
        (&["constant.character.escape"], "string.escape"),
        (&["string.regexp"], "string.regex"),
        (&["string"], "string"),
        (&["constant.numeric"], "number"),
        (&["constant.language.boolean"], "boolean"),
        (
            &["constant", "support.constant", "entity.name.constant"],
            "constant",
        ),
        (&["keyword.operator"], "operator"),
        (&["keyword.control.import", "meta.preprocessor"], "preproc"),
        (&["keyword", "storage.modifier", "storage.type"], "keyword"),
        (
            &[
                "entity.name.function",
                "support.function",
                "variable.function",
            ],
            "function",
        ),
        (
            &[
                "entity.name.type",
                "entity.name.class",
                "entity.name.struct",
                "entity.name.enum",
                "entity.name.trait",
                "entity.name.interface",
                "entity.other.inherited-class",
                "support.type",
                "support.class",
            ],
            "type",
        ),
        (&["entity.name.tag"], "tag"),
        (&["entity.other.attribute-name"], "attribute"),
        (&["entity.name.label"], "label"),
        (&["entity.name.section", "markup.heading"], "title"),
        (&["variable.language"], "variable.special"),
        (
            &[
                "variable.other.member",
                "variable.other.property",
                "support.variable.property",
                "meta.mapping.key",
            ],
            "property",
        ),
        (&["variable"], "variable"),
        (&["markup.list"], "punctuation.list_marker"),
        (
            &["punctuation.section", "punctuation.definition.block"],
            "punctuation.bracket",
        ),
        (
            &["punctuation.separator", "punctuation.terminator"],
            "punctuation.delimiter",
        ),
        (&["punctuation"], "punctuation"),
    ];
    TABLE
        .iter()
        .find(|(prefixes, _)| prefixes.iter().any(|p| is(p)))
        .and_then(|(_, name)| (!name.is_empty()).then_some(*name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colors_typescript_like_the_web_theme() {
        let code = "clamp(12, 0, 10); // 10\n";
        let runs = colorize("ts", code, &p0_theme::SYNTAX_DARK);
        let at = |needle: &str| {
            let ix = code.find(needle).unwrap();
            runs.iter().find(|(r, _)| r.contains(&ix)).map(|(_, c)| *c)
        };
        let named = |n: &str| {
            p0_theme::SYNTAX_DARK
                .colors
                .iter()
                .find(|(k, _)| *k == n)
                .map(|(_, c)| Hsla::from(rgba(*c)))
        };
        assert_eq!(at("clamp"), named("function"));
        assert_eq!(at("12"), named("number"));
        assert_eq!(at("// 10"), named("comment"));
    }

    #[test]
    fn shell_arguments_take_the_variable_color() {
        let code = "vp test run\n";
        let runs = colorize("sh", code, &p0_theme::SYNTAX_DARK);
        let variable = p0_theme::SYNTAX_DARK
            .colors
            .iter()
            .find(|(k, _)| *k == "variable")
            .map(|(_, c)| Hsla::from(rgba(*c)));
        let ix = code.find("test").unwrap();
        assert_eq!(
            runs.iter().find(|(r, _)| r.contains(&ix)).map(|(_, c)| *c),
            variable
        );
    }

    fn color(highlights: &mut Highlights, id: &str, code: &str) {
        let (_, job) = highlights.get(id, "ts", code, true);
        highlights.finish(job.expect("something to color").run());
    }

    #[test]
    fn a_block_is_plain_until_its_colors_are_worked_out() {
        let mut highlights = Highlights::default();
        let (runs, job) = highlights.get("a", "ts", "let a = 1;", true);
        assert!(runs.is_empty());
        highlights.finish(job.unwrap().run());
        let (runs, job) = highlights.get("a", "ts", "let a = 1;", true);
        assert!(!runs.is_empty() && job.is_none());
        let (runs, job) = highlights.get("a", "ts", "let a = 1;", false);
        assert!(runs.is_empty() && job.is_some(), "another theme");
        assert!(highlights.get("b", "text", "let a = 1;", true).1.is_none());
    }

    #[test]
    fn a_growing_block_keeps_its_colors_and_one_job() {
        let mut highlights = Highlights::default();
        color(&mut highlights, "a", "let a = 1;\n");
        let (runs, job) = highlights.get("a", "ts", "let a = 1;\nlet b", true);
        assert!(!runs.is_empty());
        let (_, second) = highlights.get("a", "ts", "let a = 1;\nlet b = 2;", true);
        assert!(second.is_none(), "one at a time");
        highlights.finish(job.unwrap().run());
        // The rest is colored next, so a finished block ends up colored in full.
        color(&mut highlights, "a", "let a = 1;\nlet b = 2;");
        let (runs, job) = highlights.get("a", "ts", "let a = 1;\nlet b = 2;", true);
        assert!(runs.last().unwrap().0.end > 11 && job.is_none());
        assert_eq!(highlights.blocks.len(), 1);
    }

    #[test]
    fn the_cache_is_bounded_and_keeps_what_is_on_screen() {
        let large = |highlights: &mut Highlights, id: &str| {
            let (_, job) = highlights.get(id, "ts", "let a = 1;", true);
            let mut done = job.unwrap().run();
            done.1.code = "x".repeat(MAX_BYTES / 2);
            highlights.finish(done);
        };
        let mut highlights = Highlights::default();
        for id in ["a", "b", "c"] {
            large(&mut highlights, id);
        }
        assert_eq!(highlights.blocks.len(), 3, "all on screen");
        highlights.next_frame();
        large(&mut highlights, "d");
        assert!(highlights.bytes <= MAX_BYTES && highlights.blocks.contains_key("d"));

        let mut highlights = Highlights::default();
        for n in 0..MAX_BLOCKS + 10 {
            highlights.next_frame();
            color(&mut highlights, &n.to_string(), "let a = 1;");
        }
        assert_eq!(highlights.blocks.len(), MAX_BLOCKS);
        assert!(!highlights.blocks.contains_key("0"));
    }

    #[test]
    fn unknown_languages_stay_plain() {
        assert!(colorize("text", "a b", &p0_theme::SYNTAX_LIGHT).is_empty());
        assert!(colorize("no-such-lang", "a b", &p0_theme::SYNTAX_LIGHT).is_empty());
    }
}
