//! What the workflow page reads (`packages/contracts/src/workflow.ts`) and its list rules, ported
//! from `packages/client-runtime/src/workflows.ts`: the live store the `workflows.subscribe`
//! stream feeds, the grouping into runs that need a person, run and finished lists, a run's
//! state word and "now" line, and the chip.

use std::collections::HashSet;

use chrono::DateTime;
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Subject {
    pub kind: String,
    pub title: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Run {
    pub run_id: String,
    pub workflow: String,
    pub version: u64,
    pub title: String,
    /// `running`, `waiting`, `paused`, `completed`, `stopped`, `skipped` or `cancelled`.
    pub status: String,
    pub detail: Option<String>,
    pub result: Value,
    pub pauses: u64,
    pub retired: bool,
    pub resumes_at: Option<String>,
    pub parent_run_id: Option<String>,
    pub parent_step: Option<String>,
    pub subject: Option<Subject>,
    pub started_at: String,
    pub updated_at: String,
    pub ended_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct ThreadRef {
    pub thread_id: String,
    pub environment_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Question {
    pub run_id: String,
    pub name: String,
    pub request: Value,
    pub kind: Option<String>,
    pub asked_at: String,
    pub thread: Option<ThreadRef>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Ask {
    pub kind: String,
    pub label: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Summary {
    pub name: String,
    pub version: u64,
    pub triggers: Vec<String>,
    pub asks: Vec<Ask>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Step {
    pub name: String,
    /// `step`, `wait`, `agent`, `ask`, `sleep` or `queue`.
    pub kind: String,
    /// `running`, `completed` or `failed`.
    pub status: String,
    pub attempts: u64,
    pub detail: Option<String>,
    pub thread_id: Option<String>,
    pub environment_id: Option<String>,
    pub result: Value,
    pub said: Option<String>,
    pub started_at: String,
    pub ended_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct RunDetail {
    pub run: Run,
    pub steps: Vec<Step>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct DefinitionInfo {
    pub revision: u64,
    pub problem: Option<String>,
}

/// One frame of `workflows.subscribe`: the whole picture, or what changed since the last frame.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(super) enum Update {
    Changed {
        #[serde(rename = "_tag")]
        _tag: String,
        #[serde(default)]
        runs: Vec<Run>,
        #[serde(default)]
        removed: Vec<String>,
        #[serde(default)]
        questions: Vec<Question>,
        #[serde(default)]
        closed: Vec<Closed>,
    },
    Snapshot {
        #[serde(default)]
        workflows: Vec<Summary>,
        #[serde(default)]
        runs: Vec<Run>,
        #[serde(default)]
        questions: Vec<Question>,
        #[serde(default)]
        definition: Option<DefinitionInfo>,
    },
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Closed {
    pub run_id: String,
    pub name: String,
}

/// What the stream has said so far, merged as `applyWorkflowRunsUpdate` does.
#[derive(Debug, Clone, Default)]
pub(super) struct Store {
    pub ready: bool,
    pub workflows: Vec<Summary>,
    pub runs: Vec<Run>,
    pub questions: Vec<Question>,
    pub definition: Option<DefinitionInfo>,
    /// Counts every frame, so a view of one run knows when to read it again.
    pub version: u64,
}

impl Store {
    pub fn apply(&mut self, update: Update) {
        self.version += 1;
        match update {
            Update::Snapshot {
                workflows,
                runs,
                questions,
                definition,
            } => {
                self.ready = true;
                self.workflows = workflows;
                self.runs = runs;
                self.questions = questions;
                self.definition = definition;
            }
            Update::Changed {
                runs,
                removed,
                questions,
                closed,
                ..
            } => {
                for run in runs {
                    match self.runs.iter_mut().find(|r| r.run_id == run.run_id) {
                        Some(existing) => *existing = run,
                        None => self.runs.push(run),
                    }
                }
                self.runs.retain(|r| !removed.contains(&r.run_id));
                self.questions.retain(|q| {
                    !closed
                        .iter()
                        .any(|c| c.run_id == q.run_id && c.name == q.name)
                });
                for question in questions {
                    match self
                        .questions
                        .iter_mut()
                        .find(|q| q.run_id == question.run_id && q.name == question.name)
                    {
                        Some(existing) => *existing = question,
                        None => self.questions.push(question),
                    }
                }
            }
        }
        // Newest start first (a stable sort keeps what arrived together in order), and the
        // oldest question first.
        self.runs.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        self.questions.sort_by(|a, b| a.asked_at.cmp(&b.asked_at));
    }
}

#[derive(Debug, Clone)]
pub(super) struct Node {
    pub run: Run,
    /// The runs it invoked, in the order they started.
    pub children: Vec<Node>,
    pub questions: Vec<Question>,
}

impl Node {
    fn needs_person(&self) -> bool {
        !self.questions.is_empty()
            || self.run.status == "paused"
            || self.children.iter().any(Node::needs_person)
    }

    pub fn flatten(&self) -> Vec<&Node> {
        let mut out = vec![self];
        for child in &self.children {
            out.extend(child.flatten());
        }
        out
    }
}

#[derive(Debug, Clone, Default)]
pub(super) struct Section {
    pub name: String,
    pub triggers: Option<Vec<String>>,
    pub active: Vec<Node>,
    pub finished: Vec<Node>,
    pub invoked_only: bool,
    pub never_ran: bool,
}

#[derive(Debug, Clone, Default)]
pub(super) struct Groups {
    pub needs_you: Vec<Node>,
    pub workflows: Vec<Section>,
}

type SectionRuns = Vec<(String, Vec<Node>, Vec<Node>)>;

fn section_index(sections: &mut SectionRuns, name: &str) -> usize {
    match sections.iter().position(|(n, _, _)| n == name) {
        Some(i) => i,
        None => {
            sections.push((name.to_owned(), Vec::new(), Vec::new()));
            sections.len() - 1
        }
    }
}

/// `groupWorkflowRuns`: whole pieces of work, with what a person has to act on first.
pub(super) fn group_runs(workflows: &[Summary], runs: &[Run], questions: &[Question]) -> Groups {
    let listed: HashSet<&str> = runs.iter().map(|r| r.run_id.as_str()).collect();
    let mut roots: Vec<&Run> = Vec::new();
    for run in runs {
        match run.parent_run_id.as_deref() {
            Some(parent) if listed.contains(parent) => {}
            _ => roots.push(run),
        }
    }
    fn node(run: &Run, runs: &[Run], questions: &[Question]) -> Node {
        let mut children: Vec<&Run> = runs
            .iter()
            .filter(|r| r.parent_run_id.as_deref() == Some(run.run_id.as_str()))
            .collect();
        children.sort_by(|a, b| a.started_at.cmp(&b.started_at));
        Node {
            run: run.clone(),
            questions: questions
                .iter()
                .filter(|q| q.run_id == run.run_id)
                .cloned()
                .collect(),
            children: children
                .into_iter()
                .map(|c| node(c, runs, questions))
                .collect(),
        }
    }
    let mut needs_you = Vec::new();
    let mut sections: SectionRuns = Vec::new();
    for root in &roots {
        let root = node(root, runs, questions);
        if root.needs_person() {
            needs_you.push(root);
        } else if root.run.ended_at.is_none() {
            let i = section_index(&mut sections, &root.run.workflow);
            sections[i].1.push(root);
        } else {
            let i = section_index(&mut sections, &root.run.workflow);
            sections[i].2.push(root);
        }
    }
    let has_runs: HashSet<&str> = runs.iter().map(|r| r.workflow.as_str()).collect();
    let has_root_runs: HashSet<&str> = roots.iter().map(|r| r.workflow.as_str()).collect();
    let mut names: Vec<String> = Vec::new();
    for name in sections
        .iter()
        .map(|(n, _, _)| n.clone())
        .chain(workflows.iter().map(|w| w.name.clone()))
        .chain(runs.iter().map(|r| r.workflow.clone()))
    {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    let mut out: Vec<Section> = names
        .into_iter()
        .map(|name| {
            let held = sections.iter().find(|(n, _, _)| *n == name);
            Section {
                triggers: workflows
                    .iter()
                    .find(|w| w.name == name)
                    .map(|w| w.triggers.clone()),
                active: held.map(|(_, a, _)| a.clone()).unwrap_or_default(),
                finished: held.map(|(_, _, f)| f.clone()).unwrap_or_default(),
                invoked_only: has_runs.contains(name.as_str())
                    && !has_root_runs.contains(name.as_str()),
                never_ran: !has_runs.contains(name.as_str()),
                name,
            }
        })
        .collect();
    let rank = |s: &Section| {
        if !s.active.is_empty() {
            0
        } else if !s.finished.is_empty() {
            1
        } else {
            2
        }
    };
    out.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| a.name.cmp(&b.name)));
    Groups {
        needs_you,
        workflows: out,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum ListTab {
    #[default]
    NeedsYou,
    Running,
    All,
}

fn by_change(mut nodes: Vec<Node>) -> Vec<Node> {
    nodes.sort_by(|a, b| b.run.updated_at.cmp(&a.run.updated_at));
    nodes
}

/// `workflowRunLists`: the three lists a person switches between.
pub(super) fn lists(groups: &Groups) -> (Vec<Node>, Vec<Node>, Vec<Node>) {
    let needs = by_change(groups.needs_you.clone());
    let running = by_change(
        groups
            .workflows
            .iter()
            .flat_map(|s| s.active.clone())
            .collect(),
    );
    let finished = by_change(
        groups
            .workflows
            .iter()
            .flat_map(|s| s.finished.clone())
            .collect(),
    );
    let all = [needs.clone(), running.clone(), finished].concat();
    (needs, running, all)
}

/// `defaultWorkflowListTab`.
pub(super) fn default_tab(groups: &Groups) -> ListTab {
    if !groups.needs_you.is_empty() {
        ListTab::NeedsYou
    } else if groups.workflows.iter().any(|s| !s.active.is_empty()) {
        ListTab::Running
    } else {
        ListTab::All
    }
}

/// `defaultWorkflowRunId`: the first run that waits on a person, else one under way, else the
/// latest finished.
pub(super) fn default_run_id(groups: &Groups) -> Option<String> {
    let waiting = groups
        .needs_you
        .iter()
        .flat_map(Node::flatten)
        .find(|n| !n.questions.is_empty() || n.run.status == "paused")
        .map(|n| n.run.run_id.clone());
    waiting
        .or_else(|| {
            groups
                .workflows
                .iter()
                .find(|s| !s.active.is_empty())
                .map(|s| s.active[0].run.run_id.clone())
        })
        .or_else(|| {
            groups
                .workflows
                .iter()
                .flat_map(|s| s.finished.iter())
                .max_by(|a, b| a.run.updated_at.cmp(&b.run.updated_at))
                .map(|n| n.run.run_id.clone())
        })
}

/// A node's list entries with whether a skipped top-level run is hidden: `listedWorkflowRuns`.
pub(super) fn listed_runs(runs: &[Run], show_skipped: bool) -> (Vec<Run>, usize) {
    let hidden = |r: &Run| r.status == "skipped" && r.parent_run_id.is_none();
    let skipped = runs.iter().filter(|r| hidden(r)).count();
    (
        runs.iter()
            .filter(|r| show_skipped || !hidden(r))
            .cloned()
            .collect(),
        skipped,
    )
}

/// Whether a run is of this workflow or invoked one.
pub(super) fn involves(node: &Node, workflow: &str) -> bool {
    node.run.workflow == workflow || node.children.iter().any(|c| involves(c, workflow))
}

/// `workflowChip`: two letters and one of five tones, the same every time.
pub(super) fn chip(name: &str) -> (String, usize) {
    let parts: Vec<&str> = name
        .split(|c: char| !c.is_alphanumeric())
        .filter(|p| !p.is_empty())
        .collect();
    let letters: String = if parts.len() > 1 {
        parts[0]
            .chars()
            .take(1)
            .chain(parts[1].chars().take(1))
            .collect()
    } else {
        parts
            .first()
            .copied()
            .unwrap_or(name)
            .chars()
            .take(2)
            .collect()
    };
    let mut hash: u32 = 0;
    for c in name.chars() {
        hash = (hash * 31 + c as u32) % 9973;
    }
    (letters.to_uppercase(), (hash % 5) as usize)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Tone {
    Input,
    Failed,
    Working,
    Quiet,
    Done,
}

/// `workflowRunState`: the one word for a run, with its tone. The words are the web's English.
pub(super) fn run_state(node: &Node) -> (&'static str, Tone) {
    let run = &node.run;
    if !node.questions.is_empty() {
        return ("Needs you", Tone::Input);
    }
    match run.status.as_str() {
        "paused" => ("Paused", Tone::Failed),
        "running" => ("Working", Tone::Working),
        "waiting" => {
            let detail = run.detail.as_deref().unwrap_or("");
            if detail.starts_with("agent ") {
                ("Working", Tone::Working)
            } else if detail.starts_with("sleep ") {
                ("Sleeping", Tone::Quiet)
            } else if detail.starts_with("queue ") {
                ("Queued", Tone::Quiet)
            } else if node.children.iter().any(Node::needs_person) {
                ("Needs you", Tone::Input)
            } else {
                ("Waiting", Tone::Quiet)
            }
        }
        "completed" => ("Done", Tone::Done),
        "stopped" => ("Stopped", Tone::Quiet),
        "skipped" => ("Skipped", Tone::Quiet),
        _ => ("Cancelled", Tone::Quiet),
    }
}

fn first_line(text: &str) -> &str {
    text.trim().lines().next().unwrap_or("").trim()
}

/// The title and choices of a question's free-form request (`readWorkflowQuestion`).
#[derive(Debug, Clone, Default)]
pub(super) struct QuestionView {
    pub title: String,
    pub choices: Vec<Choice>,
    pub body: Option<String>,
    pub links: Vec<(String, String)>,
}

#[derive(Debug, Clone, Default)]
pub(super) struct Choice {
    pub value: String,
    pub description: Option<String>,
    pub require_reason: bool,
}

pub(super) fn read_question(question: &Question) -> QuestionView {
    let request = &question.request;
    let title = request["title"]
        .as_str()
        .filter(|t| !t.trim().is_empty())
        .unwrap_or(&question.name)
        .to_owned();
    let mut choices: Vec<Choice> = request["choiceDetails"]
        .as_array()
        .map(|details| {
            details
                .iter()
                .filter_map(|d| {
                    Some(Choice {
                        value: d["value"].as_str()?.to_owned(),
                        description: d["description"].as_str().map(str::to_owned),
                        require_reason: d["requireReason"].as_bool() == Some(true),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if choices.is_empty() {
        choices = request["choices"]
            .as_array()
            .map(|values| {
                values
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(|value| Choice {
                        value: value.to_owned(),
                        ..Choice::default()
                    })
                    .collect()
            })
            .unwrap_or_default();
    }
    let links = request["links"]
        .as_array()
        .map(|links| {
            links
                .iter()
                .filter_map(|l| {
                    let url = l["url"].as_str()?;
                    (url.starts_with("http://") || url.starts_with("https://")).then(|| {
                        (
                            l["label"].as_str().unwrap_or(url).to_owned(),
                            url.to_owned(),
                        )
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    QuestionView {
        title,
        choices,
        body: request["data"]["body"]
            .as_str()
            .filter(|b| !b.trim().is_empty())
            .map(str::to_owned),
        links,
    }
}

/// A result as lines a person can read: a sentence, or the fields of an object.
pub(super) fn result_lines(result: &Value) -> Vec<(Option<String>, String)> {
    match result {
        Value::Null => Vec::new(),
        Value::Object(map) => map
            .iter()
            .map(|(label, value)| {
                (
                    Some(label.clone()),
                    value
                        .as_str()
                        .map_or_else(|| value.to_string(), str::to_owned),
                )
            })
            .collect(),
        Value::Array(_) => vec![(None, result.to_string())],
        Value::String(text) => vec![(None, text.clone())],
        other => vec![(None, other.to_string())],
    }
}

/// `workflowRunNow`: the line under a run's title. The templates are the web's English text,
/// resolved and filled in by `tr`.
pub(super) fn run_now(node: &Node, tr: &impl Fn(&str, &[(&str, &str)]) -> String) -> String {
    let run = &node.run;
    let detail = run.detail.as_deref().map_or("", str::trim);
    if let Some(asked) = node.questions.first() {
        let more = node.questions.len() - 1;
        let question = read_question(asked).title;
        return if more > 0 {
            tr(
                "Asks: {question} and {more} more",
                &[("question", &question), ("more", &more.to_string())],
            )
        } else {
            tr("Asks: {question}", &[("question", &question)])
        };
    }
    let below: Vec<&Node> = node.children.iter().flat_map(Node::flatten).collect();
    let holding = below
        .iter()
        .find(|c| !c.questions.is_empty() || c.run.status == "paused");
    match run.status.as_str() {
        "paused" => {
            if detail.is_empty() {
                tr("A step failed", &[])
            } else {
                first_line(detail).to_owned()
            }
        }
        "running" => tr("Running its own steps", &[]),
        "waiting" => {
            if let Some(holding) = holding {
                return format!("{}: {}", holding.run.title, run_now(holding, tr));
            }
            if let Some(step) = detail.strip_prefix("agent ") {
                return tr("{step} is working", &[("step", step)]);
            }
            if let Some(step) = detail.strip_prefix("sleep ") {
                return tr("Sleeping at {step}", &[("step", step)]);
            }
            if let Some(pool) = detail.strip_prefix("queue ") {
                return tr("Queued for {pool}", &[("pool", pool)]);
            }
            let open: Vec<&&Node> = below.iter().filter(|c| c.run.ended_at.is_none()).collect();
            if !open.is_empty() {
                return if open.len() == 1 {
                    tr("Runs {run}", &[("run", &open[0].run.title)])
                } else {
                    tr(
                        "{count} runs under way",
                        &[("count", &open.len().to_string())],
                    )
                };
            }
            if detail.is_empty() {
                tr("Waiting", &[])
            } else {
                tr("Waiting for {step}", &[("step", detail)])
            }
        }
        "completed" => match result_lines(&run.result).first() {
            None => tr("Finished", &[]),
            Some((label, value)) => first_line(&match label {
                Some(label) => format!("{label}: {value}"),
                None => value.clone(),
            })
            .to_owned(),
        },
        _ => {
            if detail.is_empty() {
                tr("Ended early", &[])
            } else {
                first_line(detail).to_owned()
            }
        }
    }
}

fn millis(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// `workflowStepTime`: `0.3s`, `9.7s`, `12s`, then minutes.
pub(super) fn step_time(ms: i64) -> String {
    let ms = ms.max(0);
    if ms < 10_000 {
        return format!("{:.1}s", ms as f64 / 1000.0);
    }
    let seconds = ms / 1000;
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        let rest = seconds % 60;
        return if rest == 0 {
            format!("{minutes}m")
        } else {
            format!("{minutes}m {rest}s")
        };
    }
    let hours = minutes / 60;
    let rest = minutes % 60;
    if rest == 0 {
        format!("{hours}h")
    } else {
        format!("{hours}h {rest}m")
    }
}

/// How long a span ran: to its end, or to `now_ms` while it is under way.
pub(super) fn duration_ms(started: &str, ended: Option<&str>, now_ms: i64) -> Option<i64> {
    let start = millis(started)?;
    let end = ended.and_then(millis).unwrap_or(now_ms);
    Some((end - start).max(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn run(id: &str, extra: Value) -> Run {
        let mut value = json!({
            "runId": id, "workflow": "release", "version": 1, "title": format!("Run {id}"),
            "status": "running", "detail": null, "result": null, "pauses": 0, "retired": false,
            "resumesAt": null, "parentRunId": null, "parentStep": null,
            "startedAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
            "endedAt": null,
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    fn question(run_id: &str, name: &str) -> Question {
        serde_json::from_value(json!({
            "runId": run_id, "name": name, "request": {"title": "Ship it?", "choices": ["yes", "no"]},
            "askedAt": "2026-01-01T00:00:00Z", "thread": null,
        }))
        .unwrap()
    }

    fn tr(template: &str, vars: &[(&str, &str)]) -> String {
        let mut out = template.to_owned();
        for (name, value) in vars {
            out = out.replace(&format!("{{{name}}}"), value);
        }
        out
    }

    #[test]
    fn a_snapshot_then_a_change_frame_merge_as_the_web_merges_them() {
        let mut store = Store::default();
        let snapshot: Update = serde_json::from_value(json!({
            "workflows": [{"name": "release", "version": 1, "triggers": ["manual"]}],
            "runs": [{"runId": "a", "workflow": "release", "version": 1,
                "title": "A", "status": "running", "startedAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z", "endedAt": null}],
            "questions": [],
            "definition": {"revision": 3, "problem": null},
        }))
        .unwrap();
        assert!(matches!(snapshot, Update::Snapshot { .. }));
        store.apply(snapshot);
        assert!(store.ready);
        assert_eq!(store.definition.as_ref().unwrap().revision, 3);
        let change: Update = serde_json::from_value(json!({
            "_tag": "changed",
            "runs": [{"runId": "a", "workflow": "release", "version": 1, "title": "A",
                "status": "completed", "startedAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T01:00:00Z", "endedAt": "2026-01-01T01:00:00Z"},
                {"runId": "b", "workflow": "release", "version": 1, "title": "B",
                "status": "running", "startedAt": "2026-01-02T00:00:00Z",
                "updatedAt": "2026-01-02T00:00:00Z", "endedAt": null}],
            "removed": [], "questions": [{"runId": "b", "name": "q", "request": {},
                "askedAt": "2026-01-02T00:00:00Z", "thread": null}],
            "closed": [],
        }))
        .unwrap();
        assert!(matches!(change, Update::Changed { .. }));
        store.apply(change);
        // Newest start first, the changed run replaced, the question added.
        assert_eq!(
            store
                .runs
                .iter()
                .map(|r| r.run_id.as_str())
                .collect::<Vec<_>>(),
            vec!["b", "a"]
        );
        assert_eq!(store.runs[1].status, "completed");
        assert_eq!(store.questions.len(), 1);
        let closing: Update = serde_json::from_value(json!({
            "_tag": "changed", "runs": [], "removed": ["a"], "questions": [],
            "closed": [{"runId": "b", "name": "q"}],
        }))
        .unwrap();
        store.apply(closing);
        assert_eq!(store.runs.len(), 1);
        assert!(store.questions.is_empty());
        assert_eq!(store.version, 3);
    }

    #[test]
    fn what_waits_on_a_person_is_listed_first_with_its_children_nested() {
        let runs = vec![
            run(
                "parent",
                json!({"status": "waiting", "detail": "release/ship"}),
            ),
            run(
                "child",
                json!({"parentRunId": "parent", "startedAt": "2026-01-01T00:00:01Z"}),
            ),
            run("other", json!({"workflow": "nightly"})),
            run(
                "done",
                json!({"workflow": "nightly", "status": "completed", "endedAt": "2026-01-01T00:00:05Z",
                       "updatedAt": "2026-01-01T00:00:05Z"}),
            ),
        ];
        let groups = group_runs(&[], &runs, &[question("child", "ship")]);
        // The child asks, so its parent needs a person, and it is not a row of its own.
        assert_eq!(groups.needs_you.len(), 1);
        assert_eq!(groups.needs_you[0].run.run_id, "parent");
        assert_eq!(groups.needs_you[0].children[0].run.run_id, "child");
        assert_eq!(default_tab(&groups), ListTab::NeedsYou);
        assert_eq!(default_run_id(&groups).as_deref(), Some("child"));
        let (needs, running, all) = lists(&groups);
        assert_eq!(needs.len(), 1);
        assert_eq!(running.len(), 1);
        assert_eq!(running[0].run.run_id, "other");
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn with_nothing_to_answer_the_list_opens_on_what_runs_then_on_everything() {
        let busy = group_runs(&[], &[run("a", json!({}))], &[]);
        assert_eq!(default_tab(&busy), ListTab::Running);
        let idle = group_runs(
            &[],
            &[run(
                "a",
                json!({"status": "completed", "endedAt": "2026-01-01T00:00:01Z"}),
            )],
            &[],
        );
        assert_eq!(default_tab(&idle), ListTab::All);
        assert_eq!(default_run_id(&idle).as_deref(), Some("a"));
        assert_eq!(default_run_id(&Groups::default()), None);
    }

    #[test]
    fn a_workflow_that_never_ran_is_still_listed_and_skipped_runs_hide() {
        let summary = Summary {
            name: "audit".into(),
            triggers: vec!["cron".into()],
            ..Summary::default()
        };
        let groups = group_runs(&[summary], &[run("a", json!({}))], &[]);
        let audit = groups.workflows.iter().find(|s| s.name == "audit").unwrap();
        assert!(audit.never_ran);
        assert_eq!(groups.workflows[0].name, "release");
        let runs = vec![
            run("a", json!({"status": "skipped"})),
            run("b", json!({"status": "skipped", "parentRunId": "a"})),
            run("c", json!({})),
        ];
        let (shown, skipped) = listed_runs(&runs, false);
        assert_eq!((shown.len(), skipped), (2, 1));
        assert_eq!(listed_runs(&runs, true).0.len(), 3);
    }

    #[test]
    fn a_runs_word_follows_what_it_waits_on() {
        let node = |extra: Value, questions: Vec<Question>| Node {
            run: run("a", extra),
            children: vec![],
            questions,
        };
        assert_eq!(
            run_state(&node(json!({}), vec![question("a", "q")])).0,
            "Needs you"
        );
        assert_eq!(
            run_state(&node(json!({"status": "paused"}), vec![])),
            ("Paused", Tone::Failed)
        );
        assert_eq!(
            run_state(&node(
                json!({"status": "waiting", "detail": "agent review"}),
                vec![]
            ))
            .0,
            "Working"
        );
        assert_eq!(
            run_state(&node(
                json!({"status": "waiting", "detail": "sleep night"}),
                vec![]
            ))
            .0,
            "Sleeping"
        );
        assert_eq!(
            run_state(&node(
                json!({"status": "waiting", "detail": "queue gpu"}),
                vec![]
            ))
            .0,
            "Queued"
        );
        assert_eq!(
            run_state(&node(json!({"status": "completed"}), vec![])),
            ("Done", Tone::Done)
        );
        assert_eq!(
            run_state(&node(json!({"status": "cancelled"}), vec![])).0,
            "Cancelled"
        );
    }

    #[test]
    fn the_now_line_says_what_a_run_is_at() {
        let node = |extra: Value, questions: Vec<Question>| Node {
            run: run("a", extra),
            children: vec![],
            questions,
        };
        assert_eq!(
            run_now(&node(json!({}), vec![question("a", "q")]), &tr),
            "Asks: Ship it?"
        );
        assert_eq!(
            run_now(
                &node(json!({}), vec![question("a", "q"), question("a", "r")]),
                &tr
            ),
            "Asks: Ship it? and 1 more"
        );
        assert_eq!(
            run_now(&node(json!({"status": "paused"}), vec![]), &tr),
            "A step failed"
        );
        assert_eq!(
            run_now(
                &node(json!({"status": "paused", "detail": "boom\nmore"}), vec![]),
                &tr
            ),
            "boom"
        );
        assert_eq!(
            run_now(
                &node(
                    json!({"status": "waiting", "detail": "sleep nightly"}),
                    vec![]
                ),
                &tr
            ),
            "Sleeping at nightly"
        );
        assert_eq!(
            run_now(
                &node(
                    json!({"status": "completed", "result": {"shipped": "v2"}}),
                    vec![]
                ),
                &tr
            ),
            "shipped: v2"
        );
        assert_eq!(
            run_now(&node(json!({"status": "completed"}), vec![]), &tr),
            "Finished"
        );
        assert_eq!(
            run_now(&node(json!({"status": "stopped"}), vec![]), &tr),
            "Ended early"
        );
    }

    #[test]
    fn a_waiting_parent_reports_what_holds_it_up() {
        let child = Node {
            run: run(
                "c",
                json!({"title": "Review", "status": "paused", "detail": "no network"}),
            ),
            children: vec![],
            questions: vec![],
        };
        let parent = Node {
            run: run("p", json!({"status": "waiting"})),
            children: vec![child],
            questions: vec![],
        };
        assert_eq!(run_now(&parent, &tr), "Review: no network");
        assert_eq!(run_state(&parent).0, "Needs you");
    }

    #[test]
    fn the_chip_is_the_same_two_letters_and_tone_every_time() {
        assert_eq!(chip("release-notes").0, "RN");
        assert_eq!(chip("audit").0, "AU");
        assert_eq!(chip("release-notes"), chip("release-notes"));
        assert!(chip("anything").1 < 5);
    }

    #[test]
    fn a_question_reads_its_free_form_request() {
        let mut q = question("a", "ship");
        q.request = json!({
            "title": "Deploy?",
            "choiceDetails": [{"value": "yes", "description": "Go"}, {"value": "no", "requireReason": true}],
            "data": {"body": "# Notes"},
            "links": [{"label": "Diff", "url": "https://example.test/d"}, {"label": "Bad", "url": "ftp://x"}],
        });
        let view = read_question(&q);
        assert_eq!(view.title, "Deploy?");
        assert_eq!(view.choices.len(), 2);
        assert_eq!(view.choices[0].description.as_deref(), Some("Go"));
        assert!(view.choices[1].require_reason);
        assert_eq!(view.body.as_deref(), Some("# Notes"));
        assert_eq!(
            view.links,
            vec![("Diff".to_owned(), "https://example.test/d".to_owned())]
        );
        // With neither title nor choice details, the name and plain choices stand in.
        q.request = json!({"choices": ["a"]});
        let view = read_question(&q);
        assert_eq!(view.title, "ship");
        assert_eq!(view.choices[0].value, "a");
    }

    #[test]
    fn durations_read_like_the_web_writes_them() {
        assert_eq!(step_time(300), "0.3s");
        assert_eq!(step_time(9_700), "9.7s");
        assert_eq!(step_time(12_000), "12s");
        assert_eq!(step_time(125_000), "2m 5s");
        assert_eq!(step_time(3_600_000), "1h");
        assert_eq!(
            duration_ms("2026-01-01T00:00:00Z", Some("2026-01-01T00:00:12Z"), 0),
            Some(12_000)
        );
    }
}
