//! Searching Settings for individual settings, as the web's `searchSettings` does: every word of
//! the query has to appear in the setting's title, its page's name or its search terms. The
//! table (`search_index.rs`) is generated from the web app's list of settings.

use super::search_index::ENTRIES;

pub(super) struct SettingEntry {
    pub title: &'static str,
    pub path: &'static str,
    pub terms: &'static [&'static str],
    /// `windows` or `macos` for settings that exist on one platform only.
    pub platform: &'static str,
}

/// `normalizeSearchText`: lower case, one space between words.
fn normalize(text: &str) -> String {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn on_this_platform(entry: &SettingEntry) -> bool {
    !matches!(
        (entry.platform, cfg!(windows), cfg!(target_os = "macos")),
        ("windows", false, _) | ("macos", _, false)
    )
}

/// Whether `entry` matches every word of `query`. `section` is the page's name, and `translate`
/// gives the text in the displayed language, which is searched as well as the English.
pub(super) fn matches(
    query: &str,
    entry: &SettingEntry,
    section: &str,
    translate: &dyn Fn(&str) -> String,
) -> bool {
    let query = normalize(query);
    if query.is_empty() || !on_this_platform(entry) {
        return false;
    }
    let mut fields = vec![
        normalize(entry.title),
        normalize(&translate(entry.title)),
        normalize(section),
        normalize(&translate(section)),
    ];
    for term in entry.terms {
        fields.push(normalize(term));
        fields.push(normalize(&translate(term)));
    }
    query
        .split(' ')
        .all(|word| fields.iter().any(|field| field.contains(word)))
}

/// The settings of the page at `path` that match, in the web's order.
pub(super) fn hits(
    query: &str,
    path: &str,
    section: &str,
    translate: &dyn Fn(&str) -> String,
) -> Vec<&'static str> {
    ENTRIES
        .iter()
        .filter(|entry| entry.path == path && matches(query, entry, section, translate))
        .map(|entry| entry.title)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn same(text: &str) -> String {
        text.to_owned()
    }

    #[test]
    fn every_word_must_appear_somewhere_in_the_setting() {
        let entry = SettingEntry {
            title: "Worktree location",
            path: "/settings/worktrees",
            terms: &["folder directory path"],
            platform: "",
        };
        let hit = |query| matches(query, &entry, "Worktrees", &same);
        assert!(hit("location"));
        assert!(hit("Worktree FOLDER"));
        assert!(hit("worktrees path"));
        assert!(!hit("location nonsense"));
        assert!(!hit("   "));
    }

    #[test]
    fn settings_are_found_by_their_terms_and_the_table_is_not_empty() {
        assert!(ENTRIES.len() > 100);
        let found = hits("telemetry", "/settings/diagnostics", "Diagnostics", &same);
        assert!(!found.is_empty(), "diagnostics has settings of its own");
        // A page's own name finds all of its settings, as in the web.
        assert!(!hits("diagnostics", "/settings/diagnostics", "Diagnostics", &same).is_empty());
    }
}
