//! What a work-log line says: its icon and label, and the one-line summary of a group, with the
//! web's wording (`client-runtime/work-log/presentation.ts`).

use p0_i18n::Catalog;
use p0_protocol::{TurnItem, TurnItemStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolAction {
    Command,
    Edit,
    Read,
    CodeSearch,
    Search,
    Other,
}

/// `None` for reasoning, which summaries leave out.
pub fn action(item: &TurnItem) -> Option<ToolAction> {
    Some(match item {
        TurnItem::CommandExecution { .. } => ToolAction::Command,
        TurnItem::FileChange { .. } => ToolAction::Edit,
        TurnItem::FileSearch { .. } => ToolAction::CodeSearch,
        TurnItem::WebSearch { .. } => ToolAction::Search,
        TurnItem::DynamicTool { tool_name, .. } => {
            let name: String = tool_name
                .as_deref()
                .unwrap_or("")
                .chars()
                .filter(char::is_ascii_alphanumeric)
                .collect::<String>()
                .to_ascii_lowercase();
            match name.as_str() {
                "read" | "readfile" => ToolAction::Read,
                "find" | "grep" | "glob" | "rg" | "ls" => ToolAction::CodeSearch,
                "terminal" | "bash" | "shell" => ToolAction::Command,
                _ => ToolAction::Other,
            }
        }
        _ => return None,
    })
}

fn action_icon(action: ToolAction) -> &'static str {
    match action {
        ToolAction::Command => "terminal",
        ToolAction::Edit => "square-pen",
        ToolAction::Read => "eye",
        ToolAction::CodeSearch => "search",
        ToolAction::Search => "globe",
        ToolAction::Other => "wrench",
    }
}

pub fn icon(item: &TurnItem) -> &'static str {
    match item {
        TurnItem::Reasoning { .. } => "brain",
        TurnItem::TodoList { .. } => "list-todo",
        TurnItem::Subagent { .. } => "bot",
        TurnItem::ApprovalRequest { .. } | TurnItem::UserInputRequest { .. } => "message-circle",
        TurnItem::SystemNotice { level, .. } if level.as_deref() == Some("info") => "zap",
        TurnItem::SystemNotice { .. } | TurnItem::Error { .. } => "circle-alert",
        TurnItem::Notification { .. } => "zap",
        _ => action(item).map_or("hammer", action_icon),
    }
}

pub fn failed(item: &TurnItem) -> bool {
    match item {
        TurnItem::CommandExecution {
            status, exit_code, ..
        } => *status == TurnItemStatus::Failed || exit_code.is_some_and(|c| c != 0),
        _ => crate::timeline::status(item) == Some(TurnItemStatus::Failed),
    }
}

/// `{workspace name}/relative/path`, as the web shows a file inside the thread's folder.
pub fn workspace_relative(path: &str, root: Option<&str>) -> String {
    let Some(root) = root.map(|r| r.trim_end_matches(['/', '\\'])) else {
        return path.to_owned();
    };
    let name = root.rsplit(['/', '\\']).next().unwrap_or(root);
    match path.strip_prefix(root) {
        Some("") => name.to_owned(),
        Some(rest) if rest.starts_with(['/', '\\']) => format!("{name}{rest}"),
        _ => path.to_owned(),
    }
}

/// One line of text from prose: runs of whitespace become single spaces.
pub fn flatten(text: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for word in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
        if out.chars().nth(max_chars).is_some() {
            return crate::feed::truncate_chars(&out, max_chars);
        }
    }
    out
}

/// The label of a line inside a group, or of a call that is still running.
pub fn label(item: &TurnItem, i18n: &Catalog, root: Option<&str>) -> String {
    match item {
        TurnItem::Reasoning { text, .. } => {
            flatten(&text.replace(['*', '`', '#'], ""), PREVIEW_CHARS)
        }
        TurnItem::CommandExecution { input, .. } => flatten(input, PREVIEW_CHARS),
        TurnItem::FileChange { file_name, .. } => workspace_relative(file_name, root),
        TurnItem::FileSearch { title, pattern, .. } => title
            .clone()
            .or_else(|| pattern.clone())
            .unwrap_or_else(|| i18n.tr("Searched files").to_owned()),
        TurnItem::WebSearch {
            title, patterns, ..
        } => title.clone().unwrap_or_else(|| match patterns {
            Some(p) if !p.is_empty() => flatten(&p.join(", "), PREVIEW_CHARS),
            _ => i18n.tr("Searched the web").to_owned(),
        }),
        TurnItem::DynamicTool {
            title,
            tool_name,
            input,
            ..
        } => title.clone().unwrap_or_else(|| {
            let path = ["path", "file_path", "filePath"]
                .iter()
                .find_map(|k| input.get(k).and_then(|v| v.as_str()));
            match (action(item), path) {
                (Some(ToolAction::Read), Some(path)) => format!("Read {path}"),
                _ => tool_name.clone().unwrap_or_else(|| "Tool call".to_owned()),
            }
        }),
        TurnItem::TodoList { steps, .. } => {
            let done = steps.iter().filter(|s| s.status == "completed").count();
            let current = steps
                .iter()
                .find(|s| s.status == "running")
                .or_else(|| steps.iter().find(|s| s.status == "pending"));
            let (done, total) = (done.to_string(), steps.len().to_string());
            match current {
                Some(step) => i18n.tr_format(
                    "Tasks {done}/{total} · {current}",
                    &[("done", &done), ("total", &total), ("current", &step.text)],
                ),
                None => i18n.tr_format(
                    "Tasks {done}/{total}",
                    &[("done", &done), ("total", &total)],
                ),
            }
        }
        _ => String::new(),
    }
}

const PREVIEW_CHARS: usize = 160;

/// The label of a call standing alone: an edit reads as a summary, like the web.
pub fn single_label(item: &TurnItem, i18n: &Catalog, root: Option<&str>) -> String {
    match item {
        TurnItem::FileChange { status, .. } if *status == TurnItemStatus::Completed => {
            plural(i18n, EDITED, 1)
        }
        _ => label(item, i18n, root),
    }
}

const READ: &str = "{count, plural, one {Read {count} file} other {Read {count} files}}";
const EDITED: &str = "{count, plural, one {Changed {count} file} other {Changed {count} files}}";
const RAN: &str = "{count, plural, one {Ran {count} command} other {Ran {count} commands}}";
const SEARCHED_WEB: &str =
    "{count, plural, one {Searched the web {count} time} other {Searched the web {count} times}}";
const SEARCHED_CODE: &str =
    "{count, plural, one {Searched code {count} time} other {Searched code {count} times}}";
const USED_TOOLS: &str = "{count, plural, one {Used {count} tool} other {Used {count} tools}}";
const OTHER_ACTIONS: &str =
    "{count, plural, one {Performed {count} other action} other {Performed {count} other actions}}";

/// Picks the CLDR branch of an ICU `{count, plural, …}` message and fills in the count.
pub fn plural(i18n: &Catalog, english: &str, count: usize) -> String {
    let message = i18n.tr(english);
    let category = plural_category(i18n.locale(), count);
    let exact = format!("={count}");
    let branch = [exact.as_str(), category, "other"]
        .iter()
        .find_map(|key| plural_branch(message, key))
        .unwrap_or(message);
    branch.replace("{count}", &count.to_string())
}

fn plural_category(locale: &str, n: usize) -> &'static str {
    match locale {
        "ja" | "ko" | "zh" | "zh-TW" => "other",
        "fr" | "pt-BR" if n < 2 => "one",
        "ru" => match (n % 10, n % 100) {
            (1, h) if h != 11 => "one",
            (2..=4, h) if !(12..=14).contains(&h) => "few",
            _ => "many",
        },
        _ if n == 1 => "one",
        _ => "other",
    }
}

fn plural_branch<'a>(message: &'a str, key: &str) -> Option<&'a str> {
    let mut rest = message.split_once("plural,")?.1;
    loop {
        let open = rest.find('{')?;
        let name = rest[..open].trim();
        let mut depth = 0;
        let close = rest[open..].char_indices().find_map(|(i, c)| {
            match c {
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
            (depth == 0).then_some(open + i)
        })?;
        if name == key {
            return Some(&rest[open + 1..close]);
        }
        rest = &rest[close + 1..];
    }
}

fn path_of(item: &TurnItem) -> Option<&str> {
    match item {
        TurnItem::FileChange { file_name, .. } => Some(file_name),
        TurnItem::DynamicTool { input, .. } => ["path", "file_path", "filePath"]
            .iter()
            .find_map(|k| input.get(k).and_then(|v| v.as_str())),
        _ => None,
    }
}

/// "Changed 1 file and ran 1 command": at most two kinds, commands and edits first, then the
/// count of what is left.
pub fn group_summary(items: &[&TurnItem], i18n: &Catalog) -> String {
    let tools: Vec<(ToolAction, &TurnItem)> = items
        .iter()
        .filter_map(|i| Some((action(i)?, *i)))
        .collect();
    if tools.is_empty() {
        return match items.len() {
            1 => i18n.tr("Thought").to_owned(),
            n => i18n.tr_format("Thought (×{count})", &[("count", &n.to_string())]),
        };
    }
    // (action, calls), in the order first seen.
    let mut kinds: Vec<(ToolAction, Vec<&TurnItem>)> = Vec::new();
    for (a, item) in &tools {
        match kinds.iter_mut().find(|(k, _)| k == a) {
            Some((_, calls)) => calls.push(item),
            None => kinds.push((*a, vec![item])),
        }
    }
    let priority = |a: ToolAction| match a {
        ToolAction::Command | ToolAction::Edit => 0,
        ToolAction::Other => 2,
        _ => 1,
    };
    let mut order: Vec<usize> = (0..kinds.len()).collect();
    order.sort_by_key(|&i| (priority(kinds[i].0), i));
    order.truncate(2);
    order.sort_unstable();
    let mut labels: Vec<String> = order
        .iter()
        .map(|&i| {
            let (a, calls) = &kinds[i];
            // Edits and reads count files, not calls.
            let count = if matches!(a, ToolAction::Edit | ToolAction::Read) {
                let mut files = std::collections::HashSet::new();
                let unnamed = calls
                    .iter()
                    .filter(|c| path_of(c).map(|p| files.insert(p)).is_none())
                    .count();
                files.len() + unnamed
            } else {
                calls.len()
            };
            let english = match a {
                ToolAction::Command => RAN,
                ToolAction::Edit => EDITED,
                ToolAction::Read => READ,
                ToolAction::CodeSearch => SEARCHED_CODE,
                ToolAction::Search => SEARCHED_WEB,
                ToolAction::Other => USED_TOOLS,
            };
            plural(i18n, english, count)
        })
        .collect();
    let covered: usize = order.iter().map(|&i| kinds[i].1.len()).sum();
    if tools.len() > covered {
        labels.push(plural(i18n, OTHER_ACTIONS, tools.len() - covered));
    }
    // Later clauses continue the sentence.
    for label in labels.iter_mut().skip(1) {
        let mut chars = label.chars();
        if let Some(first) = chars.next() {
            *label = first.to_lowercase().chain(chars).collect();
        }
    }
    match labels.as_slice() {
        [] => String::new(),
        [only] => only.clone(),
        [a, b] => i18n.tr_format("{first} and {second}", &[("first", a), ("second", b)]),
        [rest @ .., last] => i18n.tr_format(
            "{items}, and {last}",
            &[("items", &rest.join(", ")), ("last", last)],
        ),
    }
}

pub fn group_icon(items: &[&TurnItem]) -> &'static str {
    let mut actions = items.iter().filter_map(|i| action(i));
    match actions.next() {
        None => "brain",
        Some(first) if actions.all(|a| a == first) => action_icon(first),
        Some(_) => "hammer",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timeline::tests::item;

    #[test]
    fn group_summaries_read_like_the_web() {
        let i18n = Catalog::for_locale("en");
        let edit = item("f", "r", "file_change");
        let cmd = item("c", "r", "command_execution");
        let read = item("d", "r", "dynamic_tool");
        let thought = item("t", "r", "reasoning");
        assert_eq!(
            group_summary(&[&edit.item, &cmd.item], &i18n),
            "Changed 1 file and ran 1 command"
        );
        assert_eq!(
            group_summary(&[&cmd.item, &cmd.item, &thought.item], &i18n),
            "Ran 2 commands"
        );
        assert_eq!(
            group_summary(&[&read.item, &edit.item, &cmd.item], &i18n),
            "Changed 1 file, ran 1 command, and performed 1 other action"
        );
        assert_eq!(group_summary(&[&thought.item], &i18n), "Thought");
        assert_eq!(group_icon(&[&edit.item, &cmd.item]), "hammer");
    }

    #[test]
    fn plurals_follow_the_locale() {
        let zh = Catalog::for_locale("zh-TW");
        assert!(plural(&zh, RAN, 1).contains('1'));
        assert!(!plural(&zh, RAN, 1).contains("plural"));
        assert_eq!(plural_category("ru", 22), "few");
        assert_eq!(plural_category("ru", 11), "many");
    }

    #[test]
    fn paths_show_from_the_workspace_name() {
        assert_eq!(
            workspace_relative("/w/demo/src/math.ts", Some("/w/demo/")),
            "demo/src/math.ts"
        );
        assert_eq!(
            workspace_relative("/w/demo-2/a", Some("/w/demo")),
            "/w/demo-2/a"
        );
    }
}
