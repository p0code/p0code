//! The work log's lines (`WorkLog.tsx`, `TimelineWorkEntryRow.tsx`): a muted icon, one line of
//! label, the time on hover, and a detail panel under an expanded line.

use gpui_kit::AnimationExt as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, Hsla, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div,
    px, svg,
};
use p0_protocol::{
    ProjectedTurnItem, RPC_ORCHESTRATION_GET_TURN_ITEM, RPC_PEER_LINKS_THREAD_ITEM,
    RemoteTaskChild, TurnItem, TurnItemStatus,
};

use crate::app::P0App;
use crate::app::find::Marks;
use crate::feed::{format_time, truncate_chars};
use crate::md_view::{BODY_LINE, BODY_SIZE, MdStyle};
use crate::motion;
use crate::theme::AppPalette;
use crate::thread_links::Resolved;
use crate::work_entry::{failed, group_icon, group_summary, icon, label, single_label};

/// Detail panels use the code size with `leading-relaxed`.
const DETAIL_SIZE: f32 = p0_theme::DEFAULT_CODE_FONT_SIZE;
const DETAIL_LINE: f32 = DETAIL_SIZE * 1.625;
const OUTPUT_CHARS: usize = 4_000;

/// A tool call's full record, which the thread stream sends without its output.
pub struct FullItem {
    /// The `updatedAt` it was asked for.
    revision: String,
    /// `None` while loading, and when the request failed.
    item: Option<TurnItem>,
    pub loading: bool,
}

#[derive(serde::Deserialize)]
struct GetTurnItemResult {
    item: Option<TurnItem>,
}

/// Whether the projected item lacks what its detail panel shows.
fn withheld(item: &TurnItem) -> bool {
    matches!(
        item,
        TurnItem::CommandExecution { output: None, .. }
            | TurnItem::DynamicTool { output: None, .. }
            | TurnItem::FileChange { diff_str: None, .. }
    )
}

pub struct WorkLine {
    pub icon: &'static str,
    pub icon_color: Hsla,
    pub label: SharedString,
    pub label_color: Hsla,
    /// `None` for a line with nothing to open.
    pub expanded: Option<bool>,
    pub show_chevron: bool,
    /// Lines inside a group sit closer.
    pub grouped: bool,
    pub time: String,
    /// The line is what the run is doing now, so light sweeps across its label.
    pub shimmer: Option<Hsla>,
}

impl WorkLine {
    pub fn new(icon: &'static str, label: impl Into<SharedString>, palette: &AppPalette) -> Self {
        Self {
            icon,
            icon_color: palette.icon_muted,
            label: label.into(),
            label_color: palette.secondary_label,
            expanded: None,
            show_chevron: true,
            grouped: false,
            time: String::new(),
            shimmer: None,
        }
    }
}

/// The 24px icon column every line starts with.
pub fn icon_slot(icon: &str, color: Hsla) -> gpui_kit::Div {
    div()
        .flex_none()
        .w(px(24.0))
        .h(px(24.0))
        .flex()
        .items_center()
        .justify_center()
        .child(
            svg()
                .path(SharedString::from(format!("icons/{icon}.svg")))
                .size(px(16.0))
                .text_color(color),
        )
}

pub fn work_line(
    id: &str,
    line: WorkLine,
    palette: &AppPalette,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let group = SharedString::from(format!("row-{id}"));
    let mut el = div()
        .id(SharedString::from(format!("line-{id}")))
        .group(group.clone())
        .relative()
        .w_full()
        .px(px(2.0))
        .py(px(if line.grouped { 0.0 } else { 2.0 }))
        .flex()
        .items_center()
        .gap(px(6.0))
        .text_size(px(BODY_SIZE))
        .line_height(px(BODY_LINE))
        .child(icon_slot(line.icon, line.icon_color))
        .child({
            let label = div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(line.label_color);
            match line.shimmer {
                Some(lit) => {
                    let (text, base) = (line.label, line.label_color);
                    label
                        .with_animation(
                            SharedString::from(format!("shimmer-{id}")),
                            motion::shimmer_animation(),
                            move |label, delta| {
                                let progress = motion::shimmer_progress(delta);
                                label.child(motion::shimmer_text(&text, progress, base, lit))
                            },
                        )
                        .into_any_element()
                }
                None => label.child(line.label).into_any_element(),
            }
        });
    if line.expanded.is_some() {
        el = el.cursor_pointer();
        if line.show_chevron {
            el = el.child(
                div()
                    .flex_none()
                    .size(px(16.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        svg()
                            .path(if line.expanded == Some(true) {
                                "icons/chevron-down.svg"
                            } else {
                                "icons/chevron-right.svg"
                            })
                            .size(px(12.0))
                            .text_color(palette.icon_muted.opacity(0.7)),
                    ),
            );
        }
    }
    if !line.time.is_empty() {
        // Out of flow, so a hidden time takes no room from the label; on hover it covers the
        // label's end.
        let chevron = if line.expanded.is_some() && line.show_chevron {
            22.0
        } else {
            0.0
        };
        el = el.child(
            div()
                .absolute()
                .top_0()
                .bottom_0()
                .right(px(2.0 + chevron))
                .pl(px(8.0))
                .flex()
                .items_center()
                .bg(palette.background)
                .text_size(px(p0_theme::TEXT_XS.size))
                .text_color(palette.muted_foreground)
                .invisible()
                .group_hover(group, |s| s.visible())
                .child(SharedString::from(line.time)),
        );
    }
    el
}

/// The scrolling mono block under a tool line.
fn detail_panel(id: &str) -> gpui_kit::Stateful<gpui_kit::Div> {
    div()
        .id(SharedString::from(format!("detail-{id}")))
        .w_full()
        .max_h(px(256.0))
        .overflow_y_scroll()
        .mt(px(2.0))
        .mb(px(6.0))
        .px(px(2.0))
        .flex()
        .flex_col()
        .gap(px(8.0))
        .font_family(crate::theme::mono_family())
        .text_size(px(DETAIL_SIZE))
        .line_height(px(DETAIL_LINE))
}

fn text_block(text: &str, color: Hsla) -> gpui_kit::Div {
    div()
        .text_color(color)
        .child(SharedString::from(truncate_chars(
            text.trim_end(),
            OUTPUT_CHARS,
        )))
}

/// The prose inside a tool's output, whatever envelope the provider wraps it in.
fn output_text(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => String::new(),
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(items) => items
            .iter()
            .map(output_text)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        serde_json::Value::Object(map) => match map.get("text").or_else(|| map.get("content")) {
            Some(inner) => output_text(inner),
            None => serde_json::to_string_pretty(value).unwrap_or_default(),
        },
        other => other.to_string(),
    }
}

/// A unified diff with added and removed lines colored.
fn diff_block(diff: &str, palette: &AppPalette) -> gpui_kit::Div {
    let mut block = div().flex().flex_col();
    for line in diff.lines().take(200) {
        let color = match line.as_bytes().first() {
            _ if line.starts_with("+++") || line.starts_with("---") => palette.muted_foreground,
            Some(b'+') => palette.success,
            Some(b'-') => palette.error,
            Some(b'@') => palette.info,
            _ => palette.secondary_label,
        };
        // An empty line still takes its height.
        let text = if line.is_empty() { " " } else { line };
        block = block.child(
            div()
                .text_color(color)
                .child(SharedString::from(text.to_owned())),
        );
    }
    block
}

impl P0App {
    fn workspace_root(&self) -> Option<String> {
        self.thread_cwd(self.thread.thread_id.as_deref()?)
    }

    /// The item an expanded line shows: the fetched record once it has arrived. Asks for it
    /// once per revision.
    fn full_item(&mut self, row: &ProjectedTurnItem, cx: &mut Context<Self>) -> (TurnItem, bool) {
        let item = &row.item;
        let Some(item_id) = item.id().filter(|_| withheld(item)) else {
            return (item.clone(), false);
        };
        let id = row.source_item_id.clone();
        let revision = item.updated_at().to_owned();
        if let Some(full) = self.feed.details.get(&id)
            && full.revision == revision
        {
            return (
                full.item.clone().unwrap_or_else(|| item.clone()),
                full.loading,
            );
        }
        let thread_id = row.source_thread_id.clone();
        let item_id = item_id.to_owned();
        // A linked environment's records are read through the link.
        let (method, payload) = match self.linked.as_ref().filter(|_| self.reading_linked()) {
            Some(target) => (
                RPC_PEER_LINKS_THREAD_ITEM,
                serde_json::json!({
                    "environmentId": target.environment_id,
                    "threadId": thread_id,
                    "itemId": item_id,
                }),
            ),
            None => (
                RPC_ORCHESTRATION_GET_TURN_ITEM,
                serde_json::json!({ "threadId": thread_id, "itemId": item_id }),
            ),
        };
        let fetch =
            self.bridge
                .query_in::<_, GetTurnItemResult>(&self.selected_env, method, payload);
        self.feed.details.insert(
            id.clone(),
            FullItem {
                revision: revision.clone(),
                item: None,
                loading: true,
            },
        );
        cx.spawn(async move |this, cx| {
            let result = fetch.await;
            let _ = this.update(cx, |this, cx| {
                let Some(full) = this.feed.details.get_mut(&id) else {
                    return;
                };
                if full.revision != revision {
                    return;
                }
                full.loading = false;
                full.item = result.ok().and_then(|r| r.item);
                this.sync_feed(cx);
                cx.notify();
            });
        })
        .detach();
        (item.clone(), true)
    }

    /// How a task run on a linked environment's thread opens: read-only through the link, as a
    /// thread here when it is one, or not at all.
    pub(crate) fn remote_task_target(&self, remote: &RemoteTaskChild) -> Option<Resolved> {
        // A linked thread's own tasks are not this client's to follow.
        if self.reading_linked() {
            return None;
        }
        self.resolve_remote_thread(&remote.environment_id, &remote.thread_id)
    }

    /// Under a delegated task: the machine it runs on, and the way to its thread.
    fn render_remote_task(
        &self,
        id: &str,
        remote: &RemoteTaskChild,
        title: Option<String>,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let row = div()
            .pl(px(30.0))
            .pb(px(2.0))
            .flex()
            .text_size(px(p0_theme::TEXT_XS.size))
            .text_color(palette.muted_foreground);
        let label = [("label", remote.label.as_str())];
        let Some(target) = self.remote_task_target(remote) else {
            let on = self
                .i18n
                .tr_format("on {environment}", &[("environment", &remote.label)]);
            return row.child(SharedString::from(on)).into_any_element();
        };
        let text = match target {
            Resolved::Linked { .. } => self.i18n.tr_format("Read the thread on {label}", &label),
            _ => self.i18n.tr_format("Open on {label}", &label),
        };
        let title = title.or_else(|| remote.title.clone());
        let hover = palette.foreground;
        row.child(
            div()
                .id(SharedString::from(format!("remote-task-{id}")))
                .flex()
                .items_center()
                .gap(px(4.0))
                .cursor_pointer()
                .hover(move |s| s.text_color(hover))
                .child(SharedString::from(text))
                .child(
                    svg()
                        .path("icons/arrow-up-right.svg")
                        .size(px(12.0))
                        .text_color(palette.muted_foreground),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.open_resolved(target.clone(), title.clone(), cx)
                })),
        )
        .into_any_element()
    }

    /// "Changed 1 file and ran 1 command"; while a call runs, that call.
    pub(crate) fn render_group(
        &self,
        key: &str,
        members: &[usize],
        open: bool,
        live: Option<usize>,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(projection) = self.thread.projection.as_ref() else {
            return div().into_any_element();
        };
        let rows: Vec<&ProjectedTurnItem> = members
            .iter()
            .filter_map(|ix| projection.visible_turn_items.get(*ix))
            .collect();
        let items: Vec<&TurnItem> = rows.iter().map(|r| &r.item).collect();
        let root = self.workspace_root();
        let live = live.and_then(|ix| projection.visible_turn_items.get(ix));
        let (icon_name, text) = match live {
            Some(row) => (
                icon(&row.item),
                label(&row.item, &self.i18n, root.as_deref()),
            ),
            None => (group_icon(&items), group_summary(&items, &self.i18n)),
        };
        let mut line = WorkLine::new(icon_name, text, palette);
        if items.last().is_some_and(|i| failed(i)) {
            line.icon_color = palette.error;
        }
        line.shimmer = live.map(|_| palette.foreground);
        line.expanded = Some(open);
        line.show_chevron = false;
        line.time = rows.first().map_or_else(String::new, |r| {
            format_time(
                r.item.updated_at(),
                &self.prefs.timestamp_format,
                &self.i18n,
            )
        });
        let key_owned = key.to_owned();
        work_line(key, line, palette)
            .on_click(
                cx.listener(move |this, _, _, cx| this.toggle_item_expanded(key_owned.clone(), cx)),
            )
            .into_any_element()
    }

    /// One tool call, thought, todo update or notice; `grouped` inside an expanded group.
    pub(crate) fn render_work_item(
        &mut self,
        row: &ProjectedTurnItem,
        grouped: bool,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = row.source_item_id.clone();
        let expanded = self.expanded_items.contains(&id);
        let root = self.workspace_root();
        let item = &row.item;
        let loading_label = SharedString::from(self.i18n.get(p0_i18n::Key::Loading).to_owned());
        let text = if grouped {
            label(item, &self.i18n, root.as_deref())
        } else {
            single_label(item, &self.i18n, root.as_deref())
        };
        let mut line = WorkLine::new(icon(item), text, palette);
        line.grouped = grouped;
        if crate::timeline::status(item) == Some(TurnItemStatus::Running) {
            line.shimmer = Some(palette.foreground);
        }
        line.time = format_time(item.updated_at(), &self.prefs.timestamp_format, &self.i18n);
        if failed(item) {
            line.icon_color = palette.error;
        }

        // The detail an expanded line shows; building it only when open keeps scrolling cheap.
        let (full, loading) = match expanded {
            true => self.full_item(row, cx),
            false => (row.item.clone(), false),
        };
        let item = &full;
        let detail: Option<AnyElement>;
        let expandable;
        match item {
            TurnItem::Reasoning {
                text,
                streaming,
                status,
                ..
            } => {
                expandable = true;
                if expanded {
                    let running = *streaming || *status == TurnItemStatus::Running;
                    line.label = SharedString::from(
                        self.i18n
                            .tr(if running { "Thinking" } else { "Thought" })
                            .to_owned(),
                    );
                    let blocks = self.md_cache.get_or_parse(&id, text);
                    detail = Some(
                        div()
                            .pl(px(30.0))
                            .pr(px(2.0))
                            .py(px(4.0))
                            .child(self.render_markdown(
                                &id,
                                &blocks,
                                MdStyle {
                                    text: palette.foreground,
                                    user: false,
                                    fade_new: false,
                                },
                                palette,
                                window,
                                cx,
                            ))
                            .into_any_element(),
                    );
                } else {
                    detail = None;
                }
            }
            TurnItem::CommandExecution { input, output, .. } => {
                expandable = true;
                detail = expanded.then(|| {
                    let command = self.highlighted(
                        &id,
                        "sh",
                        input.trim_end(),
                        &Marks::default(),
                        palette,
                        cx,
                    );
                    let mut panel = detail_panel(&id).child(command);
                    if let Some(out) = output.as_deref().filter(|o| !o.trim().is_empty()) {
                        panel = panel.child(text_block(out, palette.secondary_label));
                    }
                    panel.into_any_element()
                });
            }
            TurnItem::FileChange {
                file_name,
                diff_str,
                ..
            } => {
                expandable = true;
                detail = expanded.then(|| {
                    let panel = detail_panel(&id);
                    match diff_str.as_deref().filter(|d| !d.is_empty()) {
                        Some(diff) => panel.child(diff_block(diff, palette)),
                        None => panel.child(text_block(file_name, palette.secondary_label)),
                    }
                    .into_any_element()
                });
            }
            TurnItem::FileSearch { pattern, .. } => {
                let pattern = pattern.clone().unwrap_or_default();
                expandable = !pattern.is_empty();
                detail = expanded.then(|| {
                    detail_panel(&id)
                        .child(text_block(&pattern, palette.secondary_label))
                        .into_any_element()
                });
            }
            TurnItem::WebSearch { patterns, .. } => {
                let patterns = patterns.as_ref().map(|p| p.join("\n")).unwrap_or_default();
                expandable = !patterns.is_empty();
                detail = expanded.then(|| {
                    detail_panel(&id)
                        .child(text_block(&patterns, palette.secondary_label))
                        .into_any_element()
                });
            }
            TurnItem::DynamicTool { input, output, .. } => {
                expandable = true;
                detail = expanded.then(|| {
                    let input = serde_json::to_string_pretty(input).unwrap_or_default();
                    let input = self
                        .i18n
                        .tr_format("Tool input\n{input}", &[("input", &input)]);
                    let mut panel =
                        detail_panel(&id).child(text_block(&input, palette.secondary_label));
                    let out = output.as_ref().map(output_text).unwrap_or_default();
                    if !out.is_empty() {
                        panel = panel.child(text_block(&out, palette.secondary_label));
                    }
                    panel.into_any_element()
                });
            }
            TurnItem::Subagent {
                subagent_id,
                prompt,
                result,
                ..
            } => {
                line.label = SharedString::from(match prompt.is_empty() {
                    true => subagent_id.clone(),
                    false => crate::work_entry::flatten(prompt, 160),
                });
                expandable = true;
                detail = expanded.then(|| {
                    let mut panel =
                        detail_panel(&id).child(text_block(prompt, palette.secondary_label));
                    if let Some(result) = result {
                        panel = panel.child(text_block(result, palette.foreground));
                    }
                    panel.into_any_element()
                });
            }
            TurnItem::TodoList {
                steps, explanation, ..
            } => {
                line.label_color = palette.foreground.opacity(0.8);
                expandable = !steps.is_empty();
                detail = expanded.then(|| {
                    let mut list = div()
                        .pl(px(30.0))
                        .py(px(4.0))
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .text_size(px(BODY_SIZE))
                        .line_height(px(BODY_LINE));
                    if let Some(explanation) = explanation {
                        list = list.child(
                            div()
                                .text_color(palette.muted_foreground)
                                .child(SharedString::from(explanation.clone())),
                        );
                    }
                    for step in steps {
                        let (mark, color) = match step.status.as_str() {
                            "completed" => ("circle-check", palette.success),
                            "running" => ("circle-dot", palette.info),
                            _ => ("circle", palette.icon_muted),
                        };
                        list = list.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .child(
                                    svg()
                                        .path(SharedString::from(format!("icons/{mark}.svg")))
                                        .flex_none()
                                        .size(px(14.0))
                                        .text_color(color),
                                )
                                .child(
                                    div()
                                        .min_w_0()
                                        .text_color(palette.foreground.opacity(0.9))
                                        .child(SharedString::from(step.text.clone())),
                                ),
                        );
                    }
                    list.into_any_element()
                });
            }
            TurnItem::SystemNotice { message, level, .. } => {
                line.label = SharedString::from(message.clone());
                if level.as_deref() != Some("info") {
                    line.icon_color = palette.warning_accent;
                    line.label_color = palette.warning;
                }
                expandable = false;
                detail = None;
            }
            TurnItem::Notification {
                summary,
                detail: body,
                ..
            } => {
                line.label = SharedString::from(summary.clone());
                let body = body.clone().unwrap_or_default();
                expandable = !body.is_empty();
                detail = expanded.then(|| {
                    detail_panel(&id)
                        .child(text_block(&body, palette.secondary_label))
                        .into_any_element()
                });
            }
            TurnItem::Error { title, failure, .. } => {
                line.label = SharedString::from(
                    title
                        .clone()
                        .unwrap_or_else(|| self.i18n.get(p0_i18n::Key::Error).to_owned()),
                );
                line.icon_color = palette.error;
                line.label_color = palette.error;
                // The message always shows: it is the point of the row.
                return div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .child(work_line(&id, line, palette).font_weight(FontWeight::MEDIUM))
                    .child(
                        div()
                            .pl(px(30.0))
                            .py(px(4.0))
                            .text_size(px(BODY_SIZE))
                            .line_height(px(BODY_LINE))
                            .text_color(palette.foreground.opacity(0.8))
                            .child(SharedString::from(failure.message.clone())),
                    )
                    .into_any_element();
            }
            _ => {
                expandable = false;
                detail = None;
            }
        }
        line.expanded = expandable.then_some(expanded);
        let mut head = work_line(&id, line, palette);
        if expandable {
            let key = id.clone();
            head = head.on_click(
                cx.listener(move |this, _, _, cx| this.toggle_item_expanded(key.clone(), cx)),
            );
        }
        let mut out = div().w_full().flex().flex_col().child(head);
        if let TurnItem::Subagent {
            remote_child: Some(remote),
            title,
            ..
        } = item
        {
            out = out.child(self.render_remote_task(&id, remote, title.clone(), palette, cx));
        }
        if let Some(detail) = detail {
            out = out.child(detail);
        }
        if loading {
            out = out.child(
                div()
                    .px(px(2.0))
                    .pb(px(6.0))
                    .text_size(px(DETAIL_SIZE))
                    .text_color(palette.muted_foreground)
                    .child(loading_label),
            );
        }
        out.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_output_reads_as_text() {
        let output = serde_json::json!([
            { "type": "content", "content": { "type": "text", "text": "one" } },
            { "type": "content", "content": { "type": "text", "text": "two" } },
        ]);
        assert_eq!(output_text(&output), "one\ntwo");
        assert_eq!(output_text(&serde_json::Value::Null), "");
    }
}
