//! Command palette (Cmd/Ctrl+K): what it lists, how it groups it, and fuzzy search over it.
//! The window is drawn in `app/palette.rs`.

use nucleo_matcher::pattern::{CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config, Matcher, Utf32Str};
use p0_protocol::ModelSelection;

/// How many threads the unsearched palette offers.
const RECENT_THREADS: usize = 12;

#[derive(Debug, Clone, PartialEq)]
pub enum PaletteAction {
    OpenThread(String),
    /// A thread of a paired environment, which the id alone would not find.
    OpenRemoteThread(p0_client::EnvironmentId, String),
    NewThreadIn(String),
    NewThreadInRemote(p0_client::EnvironmentId, String),
    NewScratchThread,
    AddProject,
    /// Make a project from a name, as a new Git repository.
    NewProject,
    SwitchModel(ModelSelection),
    OpenSettings(&'static str),
    OpenUsage,
    OpenPage(crate::app::PageKind),
    OpenProject(crate::app::ProjectTarget),
    ToggleSidebar,
    FocusComposer,
    ToggleTerminal,
    TogglePanel(crate::right_panel::PanelTab),
    Reconnect,
    ShareWithGuest(String),
    ContinueElsewhere(String),
    /// What fills the thread's context window.
    ContextBreakdown(String),
    /// The thread's own team.
    ThreadTeam(String),
    UseInAnotherApp,
    OpenMenu(PaletteMenu),
}

/// A row that opens a list of its own instead of running something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaletteMenu {
    Projects,
    Models,
}

impl PaletteMenu {
    fn group(self) -> PaletteGroup {
        match self {
            Self::Projects => PaletteGroup::Projects,
            Self::Models => PaletteGroup::Models,
        }
    }
}

/// The headed blocks, in the order they are shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaletteGroup {
    Actions,
    Projects,
    Models,
    Settings,
    Threads,
}

const GROUPS: [PaletteGroup; 5] = [
    PaletteGroup::Actions,
    PaletteGroup::Projects,
    PaletteGroup::Models,
    PaletteGroup::Settings,
    PaletteGroup::Threads,
];

impl PaletteGroup {
    /// The web's English heading; `searching` once there is a query.
    pub fn heading(self, searching: bool) -> &'static str {
        match self {
            Self::Actions => "Actions",
            Self::Projects => "Projects",
            Self::Models => "Models",
            Self::Settings => "Settings",
            Self::Threads if searching => "Threads",
            Self::Threads => "Recent Threads",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaletteItem {
    pub group: PaletteGroup,
    pub label: String,
    /// Matched by the search too, and shown under the label when `show_detail` is set.
    pub detail: String,
    pub show_detail: bool,
    /// The part of the label set in bold, such as the project of "New thread in p0".
    pub strong: Option<String>,
    /// Asset path of the leading icon; `None` draws the project's monogram.
    pub icon: Option<String>,
    /// Project whose monogram stands in for, or beside, the icon.
    pub project: Option<String>,
    pub shortcut: Option<String>,
    pub action: PaletteAction,
}

/// The label of `mod+key` on this platform.
pub fn shortcut_label(key: &str) -> String {
    if cfg!(target_os = "macos") {
        format!("⌘{key}")
    } else {
        format!("Ctrl+{key}")
    }
}

/// Indices of `items` matching `query`, best first. An empty query keeps the given order.
pub fn rank(query: &str, items: &[PaletteItem]) -> Vec<usize> {
    let query = query.trim();
    if query.is_empty() {
        return (0..items.len()).collect();
    }
    let pattern = Pattern::parse(query, CaseMatching::Ignore, Normalization::Smart);
    let mut matcher = Matcher::new(Config::DEFAULT);
    let mut buf = Vec::new();
    let mut scored: Vec<(usize, u32)> = items
        .iter()
        .enumerate()
        .filter_map(|(ix, item)| {
            let haystack = format!("{} {}", item.label, item.detail);
            pattern
                .score(Utf32Str::new(&haystack, &mut buf), &mut matcher)
                .map(|score| (ix, score))
        })
        .collect();
    // Stable on ties, so equally good matches keep their recency order.
    scored.sort_by_key(|&(_, score)| std::cmp::Reverse(score));
    scored.into_iter().map(|(ix, _)| ix).collect()
}

/// The rows to show, by group. Without a query the root lists actions and recent threads; a
/// query searches everything; a menu lists only its own group.
pub fn sections(
    query: &str,
    menu: Option<PaletteMenu>,
    items: &[PaletteItem],
) -> Vec<(PaletteGroup, Vec<usize>)> {
    let searching = !query.trim().is_empty();
    let ranked = rank(query, items);
    GROUPS
        .into_iter()
        .filter(|group| match menu {
            Some(menu) => *group == menu.group(),
            None => searching || matches!(group, PaletteGroup::Actions | PaletteGroup::Threads),
        })
        .filter_map(|group| {
            let mut rows: Vec<usize> = ranked
                .iter()
                .copied()
                .filter(|&ix| items[ix].group == group)
                .collect();
            if !searching && group == PaletteGroup::Threads {
                rows.truncate(RECENT_THREADS);
            }
            (!rows.is_empty()).then_some((group, rows))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(group: PaletteGroup, label: &str, detail: &str) -> PaletteItem {
        PaletteItem {
            group,
            label: label.to_owned(),
            detail: detail.to_owned(),
            show_detail: false,
            strong: None,
            icon: None,
            project: None,
            shortcut: None,
            action: PaletteAction::Reconnect,
        }
    }

    #[test]
    fn fuzzy_ranks_best_match_first() {
        use PaletteGroup::{Settings, Threads};
        let items = [
            item(Threads, "Fix login redirect", "web"),
            item(Settings, "Open settings: Appearance", "Settings"),
            item(Threads, "Refactor settings store", "p0code"),
        ];
        let ranked = rank("setap", &items);
        assert_eq!(ranked.first(), Some(&1));
        assert!(!ranked.contains(&0));
        assert_eq!(rank("p0code", &items), vec![2]);
        assert_eq!(rank("  ", &items), vec![0, 1, 2]);
        assert!(rank("zzzz", &items).is_empty());
    }

    #[test]
    fn groups_by_what_is_asked_for() {
        use PaletteGroup::{Actions, Projects, Settings, Threads};
        let mut items = vec![
            item(Threads, "Fix redirect", ""),
            item(Projects, "web", "New thread"),
            item(Actions, "Terminal", ""),
            item(Settings, "Chat", "Settings"),
        ];
        items.extend((0..20).map(|n| item(Threads, &format!("Thread {n}"), "")));

        let root = sections("", None, &items);
        assert_eq!(
            root.iter().map(|(group, _)| *group).collect::<Vec<_>>(),
            [Actions, Threads]
        );
        assert_eq!(root[1].1.len(), RECENT_THREADS);

        assert_eq!(sections("chat", None, &items), vec![(Settings, vec![3])]);
        assert_eq!(
            sections("", Some(PaletteMenu::Projects), &items),
            vec![(Projects, vec![1])]
        );
        assert!(sections("zzzz", None, &items).is_empty());
    }
}
