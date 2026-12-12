//! The composer trigger's short model name: `packages/provider-core/src/modelShortName.ts` and
//! the web's `resolveModelShortName`, so "GPT-6-Astra" reads "6 Astra" in the model pill.

const FAMILY_PREFIXES: [&str; 6] = ["Claude ", "GPT-", "GPT ", "Gemini ", "Muse ", "Grok "];

/// Words that describe a variant within a family rather than name a model.
const VARIANT_WORDS: [&str; 29] = [
    "pro",
    "flash",
    "mini",
    "max",
    "lite",
    "nano",
    "ultra",
    "plus",
    "fast",
    "turbo",
    "preview",
    "latest",
    "thinking",
    "reasoning",
    "build",
    "code",
    "image",
    "vision",
    "audio",
    "live",
    "custom",
    "tools",
    "exp",
    "experimental",
    "chat",
    "tts",
    "stt",
    "non",
    "transcribe",
];

/// The model families a driver's own models are named with (`ProviderClient.modelFamilies`).
fn native_families(driver: &str) -> &'static [&'static str] {
    match driver {
        "codex" => &["GPT-", "GPT "],
        "claudeAgent" => &["Claude "],
        "antigravity" => &["Gemini "],
        "cursor" | "grok" => &["Grok "],
        "muse" => &["Muse "],
        _ => &[],
    }
}

/// `/^v?\d+(?:\.\d+)*[a-z]?$/i`
fn is_version(word: &str) -> bool {
    let word = word.strip_prefix(['v', 'V']).unwrap_or(word);
    let word = match word.chars().last() {
        Some(c) if c.is_ascii_alphabetic() => &word[..word.len() - 1],
        _ => word,
    };
    !word.is_empty()
        && word
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// Words outside `(...)` groups that are not version numbers.
fn non_version_words(text: &str) -> Vec<&str> {
    let mut words = Vec::new();
    let mut rest = text;
    while let Some(open) = rest.find('(') {
        let Some(close) = rest[open..].find(')') else {
            break;
        };
        collect_words(&rest[..open], &mut words);
        rest = &rest[open + close + 1..];
    }
    collect_words(rest, &mut words);
    words
}

fn collect_words<'a>(text: &'a str, words: &mut Vec<&'a str>) {
    words.extend(
        text.split(|c: char| c.is_whitespace() || c == '-')
            .filter(|w| !w.is_empty() && !is_version(w)),
    );
}

fn names_model(text: &str) -> bool {
    non_version_words(text)
        .iter()
        .any(|w| !VARIANT_WORDS.contains(&w.to_lowercase().as_str()))
}

/// `/^[A-Z][\w.&\- ]{0,24}: (?=\S)/` removed from the front of `name`.
fn without_vendor_prefix(name: &str) -> &str {
    let Some(colon) = name.find(':') else {
        return name;
    };
    let head = &name[..colon];
    let valid = head.chars().next().is_some_and(|c| c.is_ascii_uppercase())
        && head.chars().count() <= 25
        && head
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '&' | '-' | ' '));
    let after = &name[colon + 1..];
    match after.strip_prefix(' ') {
        Some(rest) if valid && rest.chars().next().is_some_and(|c| !c.is_whitespace()) => rest,
        _ => name,
    }
}

fn without_family(name: &str, families: &[&str]) -> Option<String> {
    let prefix = FAMILY_PREFIXES.iter().find(|p| name.starts_with(**p))?;
    let rest = name[prefix.len()..].trim();
    let keep = if families.contains(prefix) {
        !non_version_words(rest).is_empty()
    } else {
        names_model(rest)
    };
    if !keep {
        return None;
    }
    Some(if rest.chars().any(char::is_whitespace) {
        rest.to_owned()
    } else {
        rest.replace('-', " ")
    })
}

/// The server's short name, else one derived from the model's name; `None` when the full
/// name is already short.
pub fn model_short_name(name: &str, short: Option<&str>, driver: &str) -> Option<String> {
    if let Some(short) = short.filter(|s| !s.is_empty()) {
        return Some(short.to_owned());
    }
    let unprefixed = without_vendor_prefix(name);
    let short = without_family(unprefixed, native_families(driver)).unwrap_or_else(|| {
        if names_model(unprefixed) {
            unprefixed.to_owned()
        } else {
            name.to_owned()
        }
    });
    (short != name).then_some(short)
}

/// `getDisplayModelName`: `name` without a leading sub-provider qualifier ("Anthropic: ").
pub fn without_qualifier(name: &str, qualifier: Option<&str>) -> String {
    let Some(q) = qualifier.map(str::trim).filter(|q| !q.is_empty()) else {
        return name.to_owned();
    };
    let lower = name.to_lowercase();
    let q = q.to_lowercase();
    if !lower.starts_with(&q) || !name.is_char_boundary(q.len()) {
        return name.to_owned();
    }
    let rest = &name[q.len()..];
    let trimmed = rest.trim_start_matches(|c: char| c.is_whitespace());
    let trimmed = match trimmed.chars().next() {
        Some('.' | ':' | '/' | '-') => trimmed[1..].trim_start(),
        _ if trimmed.len() < rest.len() => trimmed,
        _ => return name.to_owned(),
    };
    if trimmed.is_empty() {
        name.to_owned()
    } else {
        trimmed.trim().to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_the_names_the_web_shows() {
        let short = |name, driver| model_short_name(name, None, driver);
        assert_eq!(short("GPT-6-Astra", "codex").as_deref(), Some("6 Astra"));
        assert_eq!(short("GPT-5.6-Sol", "codex").as_deref(), Some("5.6 Sol"));
        assert_eq!(
            short("Claude Opus 5.5", "claudeAgent").as_deref(),
            Some("Opus 5.5")
        );
        assert_eq!(
            short("Gemini 4 Pro", "antigravity").as_deref(),
            Some("4 Pro")
        );
        // Off the family's native provider a bare variant would be ambiguous.
        assert_eq!(short("Gemini 4 Pro", "opencode"), None);
        assert_eq!(
            short("Anthropic: Claude Opus 5.5", "opencode").as_deref(),
            Some("Opus 5.5")
        );
        assert_eq!(short("Showcase", "devReplay"), None);
    }

    #[test]
    fn the_server_short_name_wins() {
        assert_eq!(
            model_short_name("GPT-6", Some("Six"), "codex").as_deref(),
            Some("Six")
        );
    }

    #[test]
    fn strips_a_leading_qualifier() {
        assert_eq!(without_qualifier("OpenAI: GPT-5", Some("OpenAI")), "GPT-5");
        assert_eq!(without_qualifier("OpenAI GPT-5", Some("OpenAI")), "GPT-5");
        assert_eq!(without_qualifier("OpenAIGPT", Some("OpenAI")), "OpenAIGPT");
        assert_eq!(without_qualifier("GPT-5", None), "GPT-5");
    }
}
