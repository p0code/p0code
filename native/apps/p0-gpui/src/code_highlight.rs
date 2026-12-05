//! Syntax colors for chat code blocks: syntect scopes mapped to the highlight names the web's
//! themes color (`p0_theme::SYNTAX_LIGHT` / `SYNTAX_DARK`, generated from them).

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash as _, Hasher as _};
use std::ops::Range;
use std::sync::{Arc, LazyLock, Mutex};

use gpui_kit::{Hsla, rgba};
use p0_theme::SyntaxPalette;
use syntect::parsing::{ParseState, Scope, ScopeStack, SyntaxReference, SyntaxSet};
use syntect::util::LinesWithEndings;

static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_newlines);

pub type ColorRuns = Arc<Vec<(Range<usize>, Hsla)>>;

/// Colored runs of `code`, cached per block and palette so a frame never re-parses.
pub fn highlight(language: &str, code: &str, dark: bool) -> ColorRuns {
    static CACHE: LazyLock<Mutex<HashMap<u64, ColorRuns>>> = LazyLock::new(Default::default);
    let mut h = DefaultHasher::new();
    (language, code, dark).hash(&mut h);
    let key = h.finish();
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(runs) = cache.get(&key) {
        return runs.clone();
    }
    let palette = if dark {
        &p0_theme::SYNTAX_DARK
    } else {
        &p0_theme::SYNTAX_LIGHT
    };
    let runs = Arc::new(colorize(language, code, palette));
    if cache.len() > 512 {
        cache.clear();
    }
    cache.insert(key, runs.clone());
    runs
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
    let lang = language.trim().to_ascii_lowercase();
    let alias = match lang.as_str() {
        "" | "text" | "plaintext" | "txt" => return None,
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

    #[test]
    fn unknown_languages_stay_plain() {
        assert!(colorize("text", "a b", &p0_theme::SYNTAX_LIGHT).is_empty());
        assert!(colorize("no-such-lang", "a b", &p0_theme::SYNTAX_LIGHT).is_empty());
    }
}
