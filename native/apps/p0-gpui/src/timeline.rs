//! Which rows the feed shows, like the web timeline (`MessagesTimeline.logic.ts`): a finished
//! run's work folds under "Worked for …", a live run is headed by "Working for …", consecutive
//! tool calls collapse into one summary row, and each row carries the gap below it.

use std::collections::HashSet;

use p0_protocol::{OrchestrationRun, ProjectedTurnItem, ThreadStatus, TurnItem, TurnItemStatus};

/// `pb-4` under messages and cards.
const TURN_GAP: f32 = 16.0;
/// `pb-2` closing a block of work rows, and under an answer that is not the last.
const BLOCK_GAP: f32 = 8.0;
/// `pb-1.5` under the "Worked for" and "Working for" headers.
const HEADER_GAP: f32 = 6.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DisplayRow {
    /// `visible_turn_items[ix]`.
    Item(usize),
    /// A tool call listed inside an expanded group.
    Member(usize),
    /// Consecutive tool calls behind one summary row; `live` is the call still running.
    Group {
        members: Vec<usize>,
        open: bool,
        live: Option<usize>,
    },
    Fold {
        run_id: String,
        elapsed_ms: Option<i64>,
        open: bool,
    },
    Working {
        run_id: String,
        started_at: Option<String>,
    },
    /// A guest's message waiting for the owner, after everything the thread holds.
    GuestPending { message_id: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct PlannedRow {
    /// Stable across updates; also the key of the row's expanded state.
    pub id: String,
    pub row: DisplayRow,
    pub gap: f32,
    /// The last answer of its run: it carries the message actions.
    pub terminal: bool,
}

pub fn fold_key(run_id: &str) -> String {
    format!("fold:{run_id}")
}

/// Lists the guest messages waiting for the owner at the end of the feed, where the web's
/// timeline footer has them.
pub fn push_guest_rows<'a>(rows: &mut Vec<PlannedRow>, ids: impl Iterator<Item = &'a str>) {
    for message_id in ids {
        if let Some(last) = rows.last_mut() {
            last.gap = TURN_GAP;
        }
        rows.push(PlannedRow {
            id: format!("guest:{message_id}"),
            row: DisplayRow::GuestPending {
                message_id: message_id.to_owned(),
            },
            gap: 0.0,
            terminal: false,
        });
    }
}

pub fn run_id(item: &TurnItem) -> Option<&str> {
    match item {
        TurnItem::UserMessage { run_id, .. }
        | TurnItem::AssistantMessage { run_id, .. }
        | TurnItem::Reasoning { run_id, .. }
        | TurnItem::ProposedPlan { run_id, .. }
        | TurnItem::TodoList { run_id, .. }
        | TurnItem::CommandExecution { run_id, .. }
        | TurnItem::FileChange { run_id, .. }
        | TurnItem::FileSearch { run_id, .. }
        | TurnItem::WebSearch { run_id, .. }
        | TurnItem::DynamicTool { run_id, .. }
        | TurnItem::ApprovalRequest { run_id, .. }
        | TurnItem::UserInputRequest { run_id, .. }
        | TurnItem::SecretRequest { run_id, .. }
        | TurnItem::SystemNotice { run_id, .. }
        | TurnItem::Error { run_id, .. }
        | TurnItem::Notification { run_id, .. }
        | TurnItem::Subagent { run_id, .. }
        | TurnItem::HandoffRequest { run_id, .. }
        | TurnItem::Compaction { run_id, .. }
        | TurnItem::RunInterruptRequest { run_id, .. } => run_id.as_deref(),
        TurnItem::Unknown => None,
    }
}

pub fn status(item: &TurnItem) -> Option<TurnItemStatus> {
    match item {
        TurnItem::CommandExecution { status, .. }
        | TurnItem::FileChange { status, .. }
        | TurnItem::FileSearch { status, .. }
        | TurnItem::WebSearch { status, .. }
        | TurnItem::DynamicTool { status, .. }
        | TurnItem::Subagent { status, .. }
        | TurnItem::Reasoning { status, .. } => Some(*status),
        _ => None,
    }
}

/// Items that render as one work-log line and group with their neighbors.
pub fn is_tool_like(item: &TurnItem) -> bool {
    matches!(
        item,
        TurnItem::Reasoning { .. }
            | TurnItem::CommandExecution { .. }
            | TurnItem::FileChange { .. }
            | TurnItem::FileSearch { .. }
            | TurnItem::WebSearch { .. }
            | TurnItem::DynamicTool { .. }
    )
}

/// Single lines of the work log: they sit flush against each other.
fn is_work_line(item: &TurnItem) -> bool {
    is_tool_like(item)
        || matches!(
            item,
            TurnItem::TodoList { .. }
                | TurnItem::ApprovalRequest { .. }
                | TurnItem::UserInputRequest { .. }
                | TurnItem::SystemNotice { .. }
                | TurnItem::Error { .. }
                | TurnItem::Notification { .. }
        )
}

/// Rows the web never shows: the server's workspace setup command, empty reasoning, and kinds
/// this client does not know.
fn is_hidden(item: &TurnItem) -> bool {
    match item {
        TurnItem::CommandExecution { input, .. } => input == "Preparing workspace",
        TurnItem::Reasoning { text, .. } => text.trim().is_empty(),
        TurnItem::Compaction { .. } | TurnItem::RunInterruptRequest { .. } | TurnItem::Unknown => {
            true
        }
        _ => false,
    }
}

/// Items the fold never hides: the prompt, plans, notices and failures stay in the feed.
fn always_visible(item: &TurnItem) -> bool {
    matches!(
        item,
        TurnItem::UserMessage { .. }
            | TurnItem::ProposedPlan { .. }
            | TurnItem::Notification { .. }
            | TurnItem::SystemNotice { .. }
            | TurnItem::Error { .. }
    ) || status(item) == Some(TurnItemStatus::Failed)
}

fn is_live(status: ThreadStatus) -> bool {
    matches!(
        status,
        ThreadStatus::Preparing
            | ThreadStatus::Starting
            | ThreadStatus::Running
            | ThreadStatus::Waiting
    )
}

struct Fold<'a> {
    anchor: usize,
    hidden: HashSet<usize>,
    run: &'a OrchestrationRun,
}

fn folds<'a>(items: &[ProjectedTurnItem], runs: &'a [OrchestrationRun]) -> Vec<Fold<'a>> {
    let mut out = Vec::new();
    for run in runs {
        if !matches!(
            run.status,
            ThreadStatus::Completed | ThreadStatus::Failed | ThreadStatus::Cancelled
        ) {
            continue;
        }
        let members: Vec<usize> = (0..items.len())
            .filter(|&ix| run_id(&items[ix].item) == Some(run.id.as_str()))
            .filter(|&ix| !is_hidden(&items[ix].item))
            .collect();
        let streaming = members.iter().any(|&ix| {
            matches!(
                items[ix].item,
                TurnItem::AssistantMessage {
                    streaming: true,
                    ..
                }
            )
        });
        if streaming {
            continue;
        }
        let answer = members
            .iter()
            .rev()
            .copied()
            .find(|&ix| matches!(items[ix].item, TurnItem::AssistantMessage { .. }));
        let hidden: HashSet<usize> = members
            .iter()
            .copied()
            .filter(|&ix| Some(ix) != answer && !always_visible(&items[ix].item))
            // After the answer only finished tool rows fold; anything else is new to the reader.
            .filter(|&ix| {
                answer.is_none_or(|a| ix < a)
                    || status(&items[ix].item) == Some(TurnItemStatus::Completed)
            })
            .collect();
        let anchor = members
            .iter()
            .copied()
            .find(|&ix| !matches!(items[ix].item, TurnItem::UserMessage { .. }));
        if let Some(anchor) = anchor
            && !hidden.is_empty()
        {
            out.push(Fold {
                anchor,
                hidden,
                run,
            });
        }
    }
    out
}

/// `index` of the last assistant message of each run.
fn terminal_messages(items: &[ProjectedTurnItem]) -> HashSet<usize> {
    let mut last = std::collections::HashMap::<&str, usize>::new();
    for (ix, row) in items.iter().enumerate() {
        if let (TurnItem::AssistantMessage { .. }, Some(run)) = (&row.item, run_id(&row.item)) {
            last.insert(run, ix);
        }
    }
    last.into_values().collect()
}

/// `open` holds the ids of expanded folds and groups.
pub fn plan_rows(
    items: &[ProjectedTurnItem],
    runs: &[OrchestrationRun],
    open: &HashSet<String>,
) -> Vec<PlannedRow> {
    let folds = folds(items, runs);
    let mut terminal = terminal_messages(items);
    // A live run has not given its last answer yet.
    terminal.retain(|&ix| {
        !runs
            .iter()
            .any(|r| is_live(r.status) && run_id(&items[ix].item) == Some(r.id.as_str()))
    });
    // A live run's header goes after its prompt, ahead of its first output.
    let live: Vec<(usize, &OrchestrationRun)> = runs
        .iter()
        .filter(|r| is_live(r.status))
        .map(|run| {
            let of_run = |ix: &usize| run_id(&items[*ix].item) == Some(run.id.as_str());
            let prompt =
                |ix: &usize| matches!(items[*ix].item, TurnItem::UserMessage { .. }) && of_run(ix);
            let first_output = (0..items.len()).find(|ix| of_run(ix) && !prompt(ix));
            let at = first_output
                .or_else(|| (0..items.len()).rev().find(prompt).map(|ix| ix + 1))
                .unwrap_or(items.len());
            (at, run)
        })
        .collect();

    // Headers and surviving items, in order, before grouping.
    let mut flat = Vec::new();
    for ix in 0..=items.len() {
        for (_, run) in live.iter().filter(|(at, _)| *at == ix) {
            flat.push(Entry::Header(
                format!("working:{}", run.id),
                DisplayRow::Working {
                    run_id: run.id.clone(),
                    started_at: run.started_at.clone(),
                },
            ));
        }
        if ix == items.len() {
            break;
        }
        if let Some(f) = folds.iter().find(|f| f.anchor == ix) {
            let key = fold_key(&f.run.id);
            let elapsed_ms = match (&f.run.started_at, &f.run.completed_at) {
                (Some(a), Some(b)) => elapsed_ms(a, b),
                _ => None,
            };
            let row = DisplayRow::Fold {
                run_id: f.run.id.clone(),
                elapsed_ms,
                open: open.contains(&key),
            };
            flat.push(Entry::Header(key, row));
        }
        if is_hidden(&items[ix].item) {
            continue;
        }
        let folded_away = folds
            .iter()
            .any(|f| f.hidden.contains(&ix) && !open.contains(&fold_key(&f.run.id)));
        if !folded_away {
            flat.push(Entry::Item(ix));
        }
    }

    // Each output row with whether it is a work-log line (those pack together).
    let mut out: Vec<(PlannedRow, bool)> = Vec::with_capacity(flat.len());
    let planned = |id: String, row: DisplayRow| PlannedRow {
        id,
        row,
        gap: 0.0,
        terminal: false,
    };
    let mut at = 0;
    while at < flat.len() {
        let first = match &flat[at] {
            Entry::Header(id, row) => {
                out.push((planned(id.clone(), row.clone()), false));
                at += 1;
                continue;
            }
            Entry::Item(ix) => *ix,
        };
        let item = &items[first].item;
        let mut members = vec![first];
        if is_tool_like(item) {
            while let Some(Entry::Item(next)) = flat.get(at + members.len()) {
                let next_item = &items[*next].item;
                if !is_tool_like(next_item) || run_id(next_item) != run_id(item) {
                    break;
                }
                members.push(*next);
            }
        }
        at += members.len();
        let source_id = &items[first].source_item_id;
        if members.len() == 1 {
            let mut row = planned(source_id.clone(), DisplayRow::Item(first));
            row.terminal = terminal.contains(&first);
            out.push((row, is_work_line(item)));
            continue;
        }
        let key = format!("group:{source_id}");
        let expanded = open.contains(&key);
        let running = members.iter().rev().copied().find(|&ix| {
            matches!(
                status(&items[ix].item),
                Some(TurnItemStatus::Running | TurnItemStatus::Pending)
            )
        });
        out.push((
            planned(
                key,
                DisplayRow::Group {
                    members: members.clone(),
                    open: expanded,
                    live: running,
                },
            ),
            true,
        ));
        if expanded {
            for ix in members {
                out.push((
                    planned(items[ix].source_item_id.clone(), DisplayRow::Member(ix)),
                    true,
                ));
            }
        }
    }

    let work_line: Vec<bool> = out.iter().map(|(_, w)| *w).collect();
    out.into_iter()
        .enumerate()
        .map(|(i, (mut row, work))| {
            row.gap = match &row.row {
                DisplayRow::Fold { .. } | DisplayRow::Working { .. } => HEADER_GAP,
                DisplayRow::Group { open: true, .. } => 0.0,
                _ if work => {
                    if work_line.get(i + 1) == Some(&true) {
                        0.0
                    } else {
                        BLOCK_GAP
                    }
                }
                DisplayRow::Item(ix)
                    if matches!(items[*ix].item, TurnItem::AssistantMessage { .. })
                        && !row.terminal =>
                {
                    BLOCK_GAP
                }
                _ => TURN_GAP,
            };
            row
        })
        .collect()
}

enum Entry {
    Header(String, DisplayRow),
    Item(usize),
}

pub fn elapsed_ms(start: &str, end: &str) -> Option<i64> {
    let parse = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok();
    Some((parse(end)? - parse(start)?).num_milliseconds().max(0))
}

/// The web's `formatDuration`: `883ms`, `5.2s`, `42s`, `3m 7s`, `1h 2m 3s`.
pub fn format_duration(ms: i64) -> String {
    if ms < 1_000 {
        return format!("{}ms", ms.max(1));
    }
    if ms < 10_000 {
        let tenths = (ms as f64 / 100.0).round() / 10.0;
        return format!("{tenths}s");
    }
    let total = (ms as f64 / 1_000.0).round() as i64;
    if total < 60 {
        return format!("{total}s");
    }
    let (h, m, s) = (total / 3_600, (total % 3_600) / 60, total % 60);
    match (h, m, s) {
        (0, m, 0) => format!("{m}m"),
        (0, m, s) => format!("{m}m {s}s"),
        (h, 0, 0) => format!("{h}h"),
        (h, 0, s) => format!("{h}h {s}s"),
        (h, m, 0) => format!("{h}h {m}m"),
        (h, m, s) => format!("{h}h {m}m {s}s"),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn item(id: &str, run: &str, kind: &str) -> ProjectedTurnItem {
        let value = serde_json::json!({
            "position": 0, "visibility": "visible", "sourceThreadId": "t", "sourceItemId": id,
            "item": {
                "type": kind, "id": id, "threadId": "t", "runId": run, "ordinal": 0,
                "status": "completed", "updatedAt": "2026-01-01T00:00:00Z", "messageId": id,
                "text": "x", "streaming": false, "input": "ls", "fileName": "a.rs",
                "toolName": "Read",
            }
        });
        serde_json::from_value(value).expect("turn item")
    }

    fn run(id: &str, status: &str) -> OrchestrationRun {
        serde_json::from_value(serde_json::json!({
            "id": id, "threadId": "t", "ordinal": 1, "providerInstanceId": "p",
            "modelSelection": { "instanceId": "p", "model": "m" },
            "status": status, "requestedAt": "2026-01-01T00:00:00Z",
            "startedAt": "2026-01-01T00:00:00.000Z", "completedAt": "2026-01-01T00:00:05.200Z",
        }))
        .expect("run")
    }

    fn shape(rows: &[PlannedRow]) -> Vec<(&str, f32)> {
        rows.iter().map(|r| (r.id.as_str(), r.gap)).collect()
    }

    fn turn() -> Vec<ProjectedTurnItem> {
        vec![
            item("u", "r1", "user_message"),
            item("a1", "r1", "assistant_message"),
            item("f", "r1", "file_change"),
            item("c", "r1", "command_execution"),
            item("a2", "r1", "assistant_message"),
        ]
    }

    #[test]
    fn finished_run_folds_its_work_behind_one_row() {
        let items = turn();
        let runs = [run("r1", "completed")];
        let folded = plan_rows(&items, &runs, &HashSet::new());
        assert_eq!(
            shape(&folded),
            [("u", 16.0), ("fold:r1", 6.0), ("a2", 16.0)]
        );
        assert!(matches!(
            folded[1].row,
            DisplayRow::Fold {
                elapsed_ms: Some(5_200),
                open: false,
                ..
            }
        ));
        assert!(folded[2].terminal);
    }

    #[test]
    fn consecutive_tool_calls_group_and_expand() {
        let items = turn();
        let runs = [run("r1", "completed")];
        let mut open = HashSet::from([fold_key("r1")]);
        let rows = plan_rows(&items, &runs, &open);
        assert_eq!(
            shape(&rows),
            [
                ("u", 16.0),
                ("fold:r1", 6.0),
                ("a1", 8.0),
                ("group:f", 8.0),
                ("a2", 16.0)
            ]
        );
        open.insert("group:f".into());
        let rows = plan_rows(&items, &runs, &open);
        assert_eq!(
            shape(&rows)[3..],
            [("group:f", 0.0), ("f", 0.0), ("c", 8.0), ("a2", 16.0)]
        );
        assert_eq!(rows[4].row, DisplayRow::Member(2));
    }

    #[test]
    fn live_run_is_headed_and_workspace_setup_is_hidden() {
        let mut setup = item("w", "r1", "command_execution");
        if let TurnItem::CommandExecution { input, .. } = &mut setup.item {
            *input = "Preparing workspace".into();
        }
        let items = [
            item("u", "r1", "user_message"),
            setup,
            item("c", "r1", "command_execution"),
        ];
        let rows = plan_rows(&items, &[run("r1", "running")], &HashSet::new());
        assert_eq!(shape(&rows), [("u", 16.0), ("working:r1", 6.0), ("c", 8.0)]);
        // Its latest message gets no actions, so reserves no space for them.
        let streaming = [
            item("u", "r1", "user_message"),
            item("a", "r1", "assistant_message"),
        ];
        let rows = plan_rows(&streaming, &[run("r1", "running")], &HashSet::new());
        assert_eq!(shape(&rows), [("u", 16.0), ("working:r1", 6.0), ("a", 8.0)]);
        // Right after sending there is only the prompt: the header follows it.
        let rows = plan_rows(&items[..1], &[run("r1", "starting")], &HashSet::new());
        assert_eq!(shape(&rows), [("u", 16.0), ("working:r1", 6.0)]);
    }

    #[test]
    fn durations_read_like_the_web() {
        assert_eq!(format_duration(883), "883ms");
        assert_eq!(format_duration(5_200), "5.2s");
        assert_eq!(format_duration(42_000), "42s");
        assert_eq!(format_duration(187_000), "3m 7s");
        assert_eq!(format_duration(3_723_000), "1h 2m 3s");
        assert_eq!(format_duration(120_000), "2m");
    }

    #[test]
    fn waiting_guest_messages_follow_the_last_row() {
        let items = [item("u", "r", "user_message")];
        let mut rows = plan_rows(&items, &[], &Default::default());
        let before = rows.len();
        push_guest_rows(&mut rows, ["g1", "g2"].into_iter());
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids[before..], ["guest:g1", "guest:g2"]);
        assert!(rows[..rows.len() - 1].iter().all(|r| r.gap > 0.0));
        assert_eq!(rows.last().map(|r| r.gap), Some(0.0));

        push_guest_rows(&mut rows, std::iter::empty());
        assert_eq!(rows.len(), before + 2);
    }
}
