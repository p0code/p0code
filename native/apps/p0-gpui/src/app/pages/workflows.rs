//! `/workflows`: runs of the server's workflows (`WorkflowsPage`, `WorkflowRunsView`,
//! `WorkflowRunFeed`). A run list with what waits on a person first, and the selected run beside
//! it: its steps, the questions it asks, a pause, and the actions that answer, resume or stop it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use gpui_kit::component::input::InputEvent;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, Hsla, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div,
    px, rgb,
};
use p0_theme as tokens;
use serde_json::{Value, json};

use super::Field;
use super::kit::{self, Load, Tone as ButtonTone};
use super::readable_error;
use super::workflow_data::{
    ListTab, Node, Question, RunDetail, Step, Store, Tone, Update, chip, default_run_id,
    default_tab, duration_ms, group_runs, involves, listed_runs, lists, read_question,
    result_lines, run_now, run_state, step_time,
};
use crate::app::P0App;
use crate::app::sidebar::relative_time;
use crate::bridge::StreamTask;
use crate::settings::ui::{self, icon, text_sm, text_xs};
use crate::theme::AppPalette;
use crate::thread_links::Resolved;

#[derive(Default)]
pub(super) struct State {
    stream: Option<StreamTask>,
    pub store: Arc<Mutex<Store>>,
    /// The list the person picked; until then the one `default_tab` names.
    tab: Option<ListTab>,
    workflow: Option<String>,
    show_skipped: bool,
    /// The run named by a click, as the web's `run` param; else the default run shows.
    selected: Option<String>,
    detail: Load<Box<RunDetail>>,
    /// The run and the store state `detail` was read at.
    detail_key: Option<(String, String)>,
    focus_step: Option<String>,
    reasons: HashMap<String, Field>,
    /// Questions whose reason field is open.
    reasons_open: Vec<String>,
    armed_cancel: Option<String>,
    acting: Option<String>,
    notice: Option<(bool, String)>,
}

impl P0App {
    /// The server's Labs switch for workflows; the page and its palette entry exist only with it.
    pub(crate) fn workflows_enabled(&self) -> bool {
        self.bridge
            .server_settings()
            .is_some_and(|settings| settings["workflowsEnabled"].as_bool() == Some(true))
    }

    pub(super) fn enter_workflows(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {
        if self.pages.workflows.stream.is_some() || !self.workflows_enabled() {
            return;
        }
        let store = self.pages.workflows.store.clone();
        // `changes: true` asks for diffs after the first full frame; a reconnect starts over with
        // a whole one.
        self.pages.workflows.stream = Some(self.bridge.subscribe_stream(
            "workflows.subscribe",
            json!({"changes": true}),
            move |update: Update| store.lock().unwrap().apply(update),
        ));
    }

    /// Reads the open run again when the live picture moved: every frame while it is unended,
    /// once more when its last change landed after it ended.
    fn sync_workflow_detail(&mut self, run_id: &str, store: &Store, cx: &mut Context<Self>) {
        let Some(run) = store.runs.iter().find(|r| r.run_id == run_id) else {
            return;
        };
        let key = if run.ended_at.is_none() {
            format!("v{}", store.version)
        } else {
            run.updated_at.clone()
        };
        let wanted = (run_id.to_owned(), key);
        let s = &mut self.pages.workflows;
        if s.detail_key.as_ref() == Some(&wanted) {
            return;
        }
        if s.detail_key.as_ref().map(|(id, _)| id.as_str()) != Some(run_id) {
            s.detail = Load::Loading;
            s.focus_step = None;
        }
        s.detail_key = Some(wanted.clone());
        let payload = json!({"runId": run_id});
        self.ask::<RunDetail, _>(cx, "workflows.get", payload, move |app, result, _| {
            let s = &mut app.pages.workflows;
            if s.detail_key.as_ref() != Some(&wanted) {
                return;
            }
            match result {
                Ok(detail) => s.detail = Load::Ready(Box::new(detail)),
                Err(error) => {
                    // What is shown stays through a failed refresh.
                    if !matches!(s.detail, Load::Ready(_)) {
                        s.detail = Load::Failed(readable_error(&error));
                    }
                }
            }
        });
    }

    /// One call on a run, then the run is read again.
    fn act_on_run(
        &mut self,
        method: &'static str,
        payload: Value,
        flight: String,
        failed: &str,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.pages.workflows;
        if s.acting.is_some() {
            return;
        }
        s.acting = Some(flight);
        s.notice = None;
        s.armed_cancel = None;
        let failed = self.i18n.tr(failed).to_owned();
        cx.notify();
        self.ask::<Value, _>(cx, method, payload, move |app, result, _| {
            let s = &mut app.pages.workflows;
            s.acting = None;
            match result {
                Ok(_) => s.detail_key = None,
                Err(error) => {
                    s.notice = Some((true, format!("{failed}: {}", readable_error(&error))))
                }
            }
        });
    }

    pub(super) fn render_workflows(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Option<AnyElement>, AnyElement) {
        if !self.workflows_enabled() {
            let open = kit::action(
                palette,
                "workflows-open-labs",
                Some("settings"),
                self.text("Open Labs"),
                ButtonTone::Outline,
                true,
            )
            .on_click(cx.listener(|this, _, _, cx| this.open_settings("/settings/labs", cx)));
            return (
                None,
                kit::empty_state(
                    palette,
                    "workflow",
                    self.text("Workflows are off"),
                    Some(self.text("Turn them on for this server in Settings → Labs.")),
                    vec![open.into_any_element()],
                ),
            );
        }
        let store = self.pages.workflows.store.lock().unwrap().clone();
        if !store.ready {
            return (
                None,
                kit::ghost_rows(palette, 6, Some(self.text("Loading workflow runs…"))),
            );
        }
        let mut banners = div().w_full().flex().flex_col().gap(px(8.0));
        let mut any_banner = false;
        if let Some(problem) = store.definition.as_ref().and_then(|d| d.problem.as_ref()) {
            any_banner = true;
            banners = banners.child(
                kit::banner(palette, palette.warning, palette.warning_surface).child(
                    SharedString::from(format!(
                    "{} {problem}",
                    self.i18n.tr(
                        "A workflow file has a problem. The last version that did keeps running."
                    )
                )),
                ),
            );
        }
        if store.runs.is_empty() {
            let body = kit::empty_state(
                palette,
                "workflow",
                self.text("No workflow runs yet"),
                Some(self.text(
                    "A workflow ties agents, code, schedules and questions to you into one run that survives restarts.",
                )),
                Vec::new(),
            );
            return (None, self.with_banners(any_banner, banners, body));
        }

        let (listed, skipped) = listed_runs(&store.runs, self.pages.workflows.show_skipped);
        let groups = group_runs(&store.workflows, &listed, &store.questions);
        let tab = self
            .pages
            .workflows
            .tab
            .unwrap_or_else(|| default_tab(&groups));
        let (needs, running, all) = lists(&groups);
        let mut nodes = match tab {
            ListTab::NeedsYou => needs.clone(),
            ListTab::Running => running.clone(),
            ListTab::All => all,
        };
        if let Some(workflow) = &self.pages.workflows.workflow {
            nodes.retain(|n| involves(n, workflow));
        }
        let selected_id = self
            .pages
            .workflows
            .selected
            .clone()
            .or_else(|| default_run_id(&groups));
        if let Some(id) = &selected_id {
            self.sync_workflow_detail(id, &store, cx);
        }

        let main = f32::from(window.viewport_size().width) - self.sidebar_width();
        let narrow = main < 720.0;
        let list = self.render_run_list(
            palette,
            &store,
            &groups,
            nodes,
            (needs.len(), running.len()),
            tab,
            skipped,
            selected_id.as_deref(),
            narrow,
            cx,
        );
        let feed = selected_id
            .as_deref()
            .map(|id| self.render_run_feed(palette, &store, id, narrow, window, cx));
        let body = if narrow {
            match (self.pages.workflows.selected.is_some(), feed) {
                (true, Some(feed)) => feed,
                _ => list,
            }
        } else {
            div()
                .size_full()
                .flex()
                .child(list)
                .child(div().flex_1().min_w_0().h_full().children(feed))
                .into_any_element()
        };
        (None, self.with_banners(any_banner, banners, body))
    }

    fn with_banners(&self, any: bool, banners: gpui_kit::Div, body: AnyElement) -> AnyElement {
        if !any {
            return body;
        }
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .w_full()
                    .flex_none()
                    .px(px(16.0))
                    .py(px(8.0))
                    .child(banners),
            )
            .child(div().flex_1().min_h_0().w_full().child(body))
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_run_list(
        &mut self,
        palette: &AppPalette,
        store: &Store,
        groups: &super::workflow_data::Groups,
        nodes: Vec<Node>,
        counts: (usize, usize),
        tab: ListTab,
        skipped: usize,
        selected: Option<&str>,
        narrow: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let _ = counts;
        let view = cx.entity();
        let tab_button = |id: &'static str, this_tab: ListTab, label: &str| {
            let active = tab == this_tab;
            text_xs(div())
                .id(id)
                .h(px(24.0))
                .px(px(10.0))
                .flex()
                .flex_1()
                .items_center()
                .justify_center()
                .rounded(px(tokens::RADIUS_MD))
                .cursor_pointer()
                .font_weight(FontWeight::MEDIUM)
                .when_else(
                    active,
                    |d| d.bg(palette.row_selected).text_color(palette.foreground),
                    |d| {
                        d.text_color(palette.muted_foreground)
                            .hover(|s| s.bg(palette.row_hover))
                    },
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.pages.workflows.tab = Some(this_tab);
                    cx.notify();
                }))
                .child(self.text(label))
        };
        let mut head = div()
            .w_full()
            .flex_none()
            .px(px(12.0))
            .pt(px(12.0))
            .pb(px(8.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .w_full()
                    .flex()
                    .gap(px(2.0))
                    .p(px(2.0))
                    .rounded(px(tokens::RADIUS_LG))
                    .bg(palette.foreground.opacity(0.05))
                    .child(tab_button("wf-tab-needs", ListTab::NeedsYou, "Needs you"))
                    .child(tab_button("wf-tab-running", ListTab::Running, "Running"))
                    .child(tab_button("wf-tab-all", ListTab::All, "All")),
            );
        if groups.workflows.len() > 1 {
            let mut options: Vec<(Option<String>, SharedString)> =
                vec![(None, self.text("All workflows"))];
            options.extend(
                groups
                    .workflows
                    .iter()
                    .map(|s| (Some(s.name.clone()), SharedString::from(s.name.clone()))),
            );
            let view = view.clone();
            head = head.child(ui::select(
                palette,
                "wf-workflow",
                264.0,
                options,
                &self.pages.workflows.workflow,
                move |value, _, cx| {
                    let value = value.clone();
                    view.update(cx, |this, cx| {
                        this.pages.workflows.workflow = value;
                        cx.notify();
                    })
                },
            ));
            if let Some(name) = &self.pages.workflows.workflow
                && let Some(section) = groups.workflows.iter().find(|s| &s.name == name)
            {
                let line = match (&section.triggers, section.invoked_only) {
                    (None, _) => self
                        .i18n
                        .tr("No longer registered on this server")
                        .to_owned(),
                    (_, true) => self.i18n.tr("Runs as part of other workflows").to_owned(),
                    (Some(t), _) if t.is_empty() => self.i18n.tr("Started by hand").to_owned(),
                    (Some(t), _) => self
                        .i18n
                        .tr_format("Starts on {triggers}", &[("triggers", &t.join(", "))]),
                };
                head = head.child(
                    text_xs(div())
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(line)),
                );
            }
        }
        if skipped > 0 && tab == ListTab::All {
            let shown = self.pages.workflows.show_skipped;
            head =
                head.child(
                    text_xs(div())
                        .id("wf-skipped")
                        .cursor_pointer()
                        .text_color(palette.muted_foreground)
                        .hover(|s| s.text_color(palette.foreground))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.pages.workflows.show_skipped = !this.pages.workflows.show_skipped;
                            cx.notify();
                        }))
                        .child(if shown {
                            self.text("Hide skipped")
                        } else {
                            SharedString::from(self.i18n.tr_format(
                                "Show {count} skipped",
                                &[("count", &skipped.to_string())],
                            ))
                        }),
                );
        }

        let mut rows = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .px(px(6.0))
            .pb(px(12.0));
        if nodes.is_empty() {
            let text = if self
                .pages
                .workflows
                .workflow
                .as_ref()
                .and_then(|n| groups.workflows.iter().find(|s| &s.name == n))
                .is_some_and(|s| s.never_ran)
            {
                "Has not run yet."
            } else {
                match tab {
                    ListTab::NeedsYou => "Nothing waits on you.",
                    ListTab::Running => "Nothing is running.",
                    ListTab::All => "No runs yet.",
                }
            };
            rows = rows.child(
                text_xs(div())
                    .px(px(8.0))
                    .py(px(8.0))
                    .text_color(palette.muted_foreground)
                    .child(self.text(text)),
            );
        }
        for node in &nodes {
            for (ix, (n, depth)) in indented(node).into_iter().enumerate() {
                rows = rows.child(self.render_run_row(palette, store, n, depth, ix, selected, cx));
            }
        }
        let list = div()
            .id("wf-list")
            .h_full()
            .flex()
            .flex_col()
            .border_r_1()
            .border_color(palette.border)
            .when(narrow, |d| d.w_full())
            .when(!narrow, |d| d.w(px(288.0)).flex_none())
            .child(head)
            .child(
                div()
                    .id("wf-list-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(rows),
            );
        list.into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_run_row(
        &self,
        palette: &AppPalette,
        store: &Store,
        node: &Node,
        depth: usize,
        ix: usize,
        selected: Option<&str>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let _ = store;
        let (word, tone) = run_state(node);
        let tone_color = tone_color(palette, tone);
        let run_id = node.run.run_id.clone();
        let now = run_now(node, &|t, v| self.i18n.tr_format(t, v));
        let is_selected = selected == Some(run_id.as_str());
        div()
            .id(SharedString::from(format!(
                "wf-run-{ix}-{}",
                node.run.run_id
            )))
            .w_full()
            .pl(px(8.0 + 16.0 * depth as f32))
            .pr(px(8.0))
            .py(px(8.0))
            .rounded(px(tokens::RADIUS_MD))
            .flex()
            .flex_col()
            .gap(px(2.0))
            .cursor_pointer()
            .when_else(
                is_selected,
                |d| d.bg(palette.row_selected),
                |d| d.hover(|s| s.bg(palette.row_hover.opacity(0.6))),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.pages.workflows.selected = Some(run_id.clone());
                this.pages.workflows.notice = None;
                this.pages.workflows.armed_cancel = None;
                cx.notify();
            }))
            .child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(workflow_chip(palette, &node.run.workflow))
                    .child(
                        text_xs(div())
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(node.run.workflow.clone())),
                    )
                    .child(
                        text_xs(div())
                            .flex_none()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(tone_color)
                            .child(self.text(word)),
                    ),
            )
            .child(
                text_sm(div())
                    .w_full()
                    .truncate()
                    .text_color(palette.foreground)
                    .child(SharedString::from(node.run.title.clone())),
            )
            .child(
                text_xs(div())
                    .w_full()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_color(palette.muted_foreground)
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .child(SharedString::from(now)),
                    )
                    .child(div().flex_none().child(SharedString::from(relative_time(
                        &node.run.updated_at,
                        &self.i18n,
                    )))),
            )
            .into_any_element()
    }

    fn render_run_feed(
        &mut self,
        palette: &AppPalette,
        store: &Store,
        run_id: &str,
        narrow: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let listed = store.runs.clone();
        let groups = group_runs(&store.workflows, &listed, &store.questions);
        let node = groups
            .needs_you
            .iter()
            .chain(
                groups
                    .workflows
                    .iter()
                    .flat_map(|s| s.active.iter().chain(s.finished.iter())),
            )
            .flat_map(Node::flatten)
            .find(|n| n.run.run_id == run_id)
            .cloned();
        let Some(node) = node else {
            let back = kit::action(
                palette,
                "wf-back-to-runs",
                None,
                self.text("Back to the runs"),
                ButtonTone::Outline,
                true,
            )
            .on_click(cx.listener(|this, _, _, cx| {
                this.pages.workflows.selected = None;
                cx.notify();
            }));
            return kit::empty_state(
                palette,
                "workflow",
                self.text("This run is not here"),
                Some(self.text("This environment has no run with that link.")),
                vec![back.into_any_element()],
            );
        };
        let run = node.run.clone();
        let (word, tone) = run_state(&node);
        let color = tone_color(palette, tone);
        let ended = run.ended_at.is_some();
        let now_ms = Utc::now().timestamp_millis();

        let mut top = div()
            .w_full()
            .flex_none()
            .px(px(16.0))
            .pt(px(12.0))
            .pb(px(8.0))
            .flex()
            .flex_col()
            .gap(px(6.0));
        if narrow {
            top = top.child(
                ui::ghost_button(palette, "wf-back", "arrow-left", self.text("Runs")).on_click(
                    cx.listener(|this, _, _, cx| {
                        this.pages.workflows.selected = None;
                        cx.notify();
                    }),
                ),
            );
        }
        if let Some(parent) = run
            .parent_run_id
            .as_ref()
            .and_then(|id| store.runs.iter().find(|r| &r.run_id == id))
        {
            let parent_id = parent.run_id.clone();
            top = top.child(
                text_xs(div())
                    .id("wf-parent")
                    .cursor_pointer()
                    .text_color(palette.muted_foreground)
                    .hover(|s| s.text_color(palette.foreground))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.pages.workflows.selected = Some(parent_id.clone());
                        cx.notify();
                    }))
                    .child(SharedString::from(
                        self.i18n
                            .tr_format("Part of {parent}", &[("parent", &parent.title)]),
                    )),
            );
        }
        let stop = (!ended).then(|| {
            let armed = self.pages.workflows.armed_cancel.as_deref() == Some(run.run_id.as_str());
            let busy = self.pages.workflows.acting.is_some();
            let id = run.run_id.clone();
            kit::action(
                palette,
                "wf-stop",
                Some("square"),
                if armed {
                    self.text("Confirm cancel?")
                } else {
                    self.text("Cancel run")
                },
                ButtonTone::Danger,
                !busy,
            )
            .when(!busy, |d| {
                d.on_click(cx.listener(move |this, _, _, cx| {
                    if this.pages.workflows.armed_cancel.as_deref() != Some(id.as_str()) {
                        this.pages.workflows.armed_cancel = Some(id.clone());
                        cx.notify();
                        return;
                    }
                    this.act_on_run(
                        "workflows.cancel",
                        json!({"runId": id}),
                        format!("cancel:{id}"),
                        "Could not cancel the run",
                        cx,
                    );
                }))
            })
        });
        let took = duration_ms(&run.started_at, run.ended_at.as_deref(), now_ms).map(step_time);
        let mut meta = text_xs(div())
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(6.0))
            .text_color(palette.muted_foreground)
            .child(workflow_chip(palette, &run.workflow))
            .child(SharedString::from(run.workflow.clone()))
            .child(SharedString::from(format!(
                "· {}",
                self.i18n.tr_format(
                    "started {time}",
                    &[("time", &relative_time(&run.started_at, &self.i18n))]
                )
            )));
        if let Some(took) = took {
            meta = meta.child(SharedString::from(if ended {
                format!(
                    "· {}",
                    self.i18n
                        .tr_format("took {duration}", &[("duration", &took)])
                )
            } else if run.status == "paused" {
                String::new()
            } else {
                format!(
                    "· {}",
                    self.i18n
                        .tr_format("{duration} so far", &[("duration", &took)])
                )
            }));
        }
        if run.retired {
            meta = meta.child(SharedString::from(format!(
                "· {}",
                self.i18n.tr("its version is no longer registered")
            )));
        }
        top = top
            .child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_size(px(tokens::TEXT_BASE.size))
                            .line_height(px(tokens::TEXT_BASE.line_height))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(palette.foreground)
                            .child(SharedString::from(run.title.clone())),
                    )
                    .child(
                        text_xs(div())
                            .flex_none()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(color)
                            .child(self.text(word)),
                    )
                    .children(stop),
            )
            .child(meta);
        if self.pages.workflows.armed_cancel.as_deref() == Some(run.run_id.as_str()) {
            top = top.child(
                text_xs(div())
                    .text_color(palette.error)
                    .child(SharedString::from(self.i18n.tr_format(
                        "Cancel {title}? Its agents stop and the run cannot be resumed.",
                        &[("title", &run.title)],
                    ))),
            );
        }
        if let Some((failed, text)) = self.pages.workflows.notice.clone() {
            let (c, surface) = if failed {
                (palette.error, palette.error_surface)
            } else {
                (palette.success, palette.card)
            };
            top = top.child(kit::banner(palette, c, surface).child(SharedString::from(text)));
        }

        let mut body = div()
            .w_full()
            .px(px(16.0))
            .pb(px(24.0))
            .flex()
            .flex_col()
            .gap(px(16.0));
        // A pause, then the questions that wait on a person.
        if run.status == "paused" {
            body = body.child(self.render_pause_card(palette, &run, cx));
        }
        for question in &node.questions {
            body =
                body.child(self.render_question_card(palette, &run.run_id, question, window, cx));
        }
        match &self.pages.workflows.detail {
            Load::Idle | Load::Loading => {
                body = body.child(
                    text_sm(div())
                        .text_color(palette.muted_foreground)
                        .child(self.text("Loading steps…")),
                );
            }
            Load::Failed(error) => {
                body = body.child(
                    text_sm(div())
                        .text_color(palette.error)
                        .child(SharedString::from(error.clone())),
                );
            }
            Load::Ready(detail) if detail.run.run_id == run.run_id => {
                let detail = detail.clone();
                body = body.child(self.render_steps(palette, &node, &detail, now_ms, window, cx));
            }
            Load::Ready(_) => {
                body = body.child(
                    text_sm(div())
                        .text_color(palette.muted_foreground)
                        .child(self.text("Loading steps…")),
                );
            }
        }
        div()
            .id("wf-feed")
            .size_full()
            .flex()
            .flex_col()
            .bg(palette.background)
            .child(top)
            .child(
                div()
                    .id("wf-feed-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(body),
            )
            .into_any_element()
    }

    fn render_pause_card(
        &self,
        palette: &AppPalette,
        run: &super::workflow_data::Run,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let step = match &self.pages.workflows.detail {
            Load::Ready(d) => d
                .steps
                .iter()
                .rev()
                .find(|s| s.status == "failed")
                .map(|s| s.name.clone()),
            _ => None,
        };
        let now_ms = Utc::now().timestamp_millis();
        let next = if run.retired {
            self.i18n
                .tr("cannot go on until its workflow version is registered again")
                .to_owned()
        } else if let Some(at) = run.resumes_at.as_deref() {
            match duration_ms(&run.updated_at, Some(at), now_ms) {
                Some(left)
                    if chrono::DateTime::parse_from_rfc3339(at)
                        .is_ok_and(|t| t.timestamp_millis() > now_ms) =>
                {
                    let left = chrono::DateTime::parse_from_rfc3339(at)
                        .map(|t| t.timestamp_millis() - now_ms)
                        .unwrap_or(left);
                    self.i18n.tr_format(
                        "tries again by itself in {duration}",
                        &[("duration", &step_time(left))],
                    )
                }
                _ => self.i18n.tr("about to try again by itself").to_owned(),
            }
        } else {
            self.i18n.tr("waits for you to resume it").to_owned()
        };
        let title = match &step {
            Some(step) => self.i18n.tr_format("Paused at {step}", &[("step", step)]),
            None => self.i18n.tr("Paused").to_owned(),
        };
        let busy = self.pages.workflows.acting.is_some();
        let id = run.run_id.clone();
        let can_resume = !busy && !run.retired;
        div()
            .w_full()
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.error.opacity(0.4))
            .bg(palette.error_surface)
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                text_sm(div())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.error)
                    .child(SharedString::from(title)),
            )
            .child(
                text_xs(div())
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(format!(
                        "{} · {}",
                        relative_time(&run.updated_at, &self.i18n),
                        next
                    ))),
            )
            .children(
                run.detail
                    .clone()
                    .filter(|d| !d.trim().is_empty())
                    .map(|d| {
                        text_sm(div())
                            .text_color(palette.foreground)
                            .child(SharedString::from(d))
                    }),
            )
            .child(text_xs(div()).text_color(palette.muted_foreground).child(
                self.text("Only the failed step runs again; what finished before it is kept."),
            ))
            .child(
                div().flex().child(
                    kit::action(
                        palette,
                        "wf-resume",
                        Some("play"),
                        self.text("Resume"),
                        ButtonTone::Primary,
                        can_resume,
                    )
                    .when(can_resume, |d| {
                        d.on_click(cx.listener(move |this, _, _, cx| {
                            this.act_on_run(
                                "workflows.resume",
                                json!({"runId": id}),
                                format!("resume:{id}"),
                                "Could not resume the run",
                                cx,
                            )
                        }))
                    }),
                ),
            )
            .into_any_element()
    }

    fn render_question_card(
        &mut self,
        palette: &AppPalette,
        run_id: &str,
        question: &Question,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let view = read_question(question);
        let key = format!("{run_id}:{}:{}", question.name, question.asked_at);
        let busy = self.pages.workflows.acting.is_some();
        let reason_open = self.pages.workflows.reasons_open.contains(&key);
        if reason_open && !self.pages.workflows.reasons.contains_key(&key) {
            let field = self.page_field(
                "Why, in a sentence. It goes with whichever answer you pick.",
                window,
                cx,
                |_, _: &InputEvent, _, _| {},
            );
            self.pages.workflows.reasons.insert(key.clone(), field);
        }
        let mut card = div()
            .w_full()
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.warning_accent.opacity(0.5))
            .bg(palette.warning_surface)
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                text_xs(div())
                    .text_color(palette.warning_accent)
                    .font_weight(FontWeight::MEDIUM)
                    .child(SharedString::from(format!(
                        "{} · {}",
                        self.i18n.tr("Needs you"),
                        self.i18n.tr_format(
                            "asked {time}",
                            &[("time", &relative_time(&question.asked_at, &self.i18n))]
                        )
                    ))),
            )
            .child(
                text_sm(div())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(palette.foreground)
                    .child(SharedString::from(view.title.clone())),
            );
        if let Some(body) = &view.body {
            let id = format!("wf-question-{key}");
            card = card.child(self.page_markdown(&id, body, palette, window, cx));
        }
        if !view.links.is_empty() {
            card = card.child(div().flex().flex_wrap().gap(px(8.0)).children(
                view.links.iter().enumerate().map(|(ix, (label, url))| {
                    let url = url.clone();
                    kit::action(
                        palette,
                        SharedString::from(format!("wf-link-{ix}")),
                        Some("external-link"),
                        SharedString::from(label.clone()),
                        ButtonTone::Outline,
                        true,
                    )
                    .on_click(move |_, _, cx| crate::external::open(&url, cx))
                }),
            ));
        }
        let mut choices = div().w_full().flex().flex_col().gap(px(6.0));
        for (ix, choice) in view.choices.iter().enumerate() {
            let (run_id, name, value) = (
                run_id.to_owned(),
                question.name.clone(),
                choice.value.clone(),
            );
            let (needs_reason, key) = (choice.require_reason, key.clone());
            let button = kit::action(
                palette,
                SharedString::from(format!("wf-choice-{key}-{ix}")),
                None,
                SharedString::from(choice.value.clone()),
                if ix == 0 {
                    ButtonTone::Primary
                } else {
                    ButtonTone::Outline
                },
                !busy,
            )
            .when(!busy, |d| {
                d.on_click(cx.listener(move |this, _, _, cx| {
                    let reason = this
                        .pages
                        .workflows
                        .reasons
                        .get(&key)
                        .map(|f| f.input.read(cx).value().trim().to_owned())
                        .unwrap_or_default();
                    if needs_reason && reason.is_empty() {
                        if !this.pages.workflows.reasons_open.contains(&key) {
                            this.pages.workflows.reasons_open.push(key.clone());
                        }
                        this.pages.workflows.notice = Some((
                            true,
                            this.i18n
                                .tr_format("{choice} needs a reason.", &[("choice", &value)]),
                        ));
                        cx.notify();
                        return;
                    }
                    let mut payload = json!({"runId": run_id, "name": name, "choice": value});
                    if !reason.is_empty() {
                        payload["reason"] = reason.into();
                    }
                    this.pages.workflows.reasons.remove(&key);
                    this.pages.workflows.reasons_open.retain(|k| k != &key);
                    this.act_on_run(
                        "workflows.answer",
                        payload,
                        format!("answer:{key}"),
                        "Could not answer the question",
                        cx,
                    );
                }))
            });
            choices = choices.child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(button)
                    .children(choice.description.clone().map(|d| {
                        text_xs(div())
                            .min_w_0()
                            .flex_1()
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(d))
                    })),
            );
        }
        card = card.child(choices);
        if reason_open && let Some(field) = self.pages.workflows.reasons.get(&key) {
            card = card.child(ui::input_fill(&field.input));
        }
        let mut extras = div().flex().items_center().gap(px(12.0));
        if !reason_open {
            let key = key.clone();
            extras = extras.child(
                text_xs(div())
                    .id(SharedString::from(format!("wf-reason-{key}")))
                    .cursor_pointer()
                    .text_color(palette.muted_foreground)
                    .hover(|s| s.text_color(palette.foreground))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.pages.workflows.reasons_open.push(key.clone());
                        cx.notify();
                    }))
                    .child(self.text("Add a reason")),
            );
        }
        if let Some(thread) = question.thread.as_ref()
            && let Some(target) =
                self.agent_thread_target(thread.environment_id.as_deref(), &thread.thread_id)
        {
            extras = extras.child(
                text_xs(div())
                    .id(SharedString::from(format!("wf-ask-agent-{key}")))
                    .cursor_pointer()
                    .text_color(palette.muted_foreground)
                    .hover(|s| s.text_color(palette.foreground))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_resolved(target.clone(), None, cx)
                    }))
                    .child(self.text("Ask the agent first")),
            );
        }
        card.child(extras).into_any_element()
    }

    /// How a workflow agent's thread opens: here, read-only through a link, or not at all.
    fn agent_thread_target(
        &self,
        environment_id: Option<&str>,
        thread_id: &str,
    ) -> Option<Resolved> {
        match environment_id {
            None => Some(Resolved::Local {
                thread_id: thread_id.to_owned(),
            }),
            Some(environment_id) => self.resolve_remote_thread(environment_id, thread_id),
        }
    }

    fn render_steps(
        &mut self,
        palette: &AppPalette,
        node: &Node,
        detail: &RunDetail,
        now_ms: i64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut column = div().w_full().flex().flex_col().gap(px(10.0)).child(
            text_xs(div())
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.muted_foreground)
                .child(self.text("Steps so far")),
        );
        if detail.steps.is_empty() {
            return column
                .child(
                    text_sm(div())
                        .text_color(palette.muted_foreground)
                        .child(self.text("Nothing yet.")),
                )
                .into_any_element();
        }
        let focus = self.pages.workflows.focus_step.clone().or_else(|| {
            // The web focuses what the run waits on, else the step it stopped at, else the latest.
            detail
                .steps
                .iter()
                .rev()
                .find(|s| s.status == "failed")
                .or_else(|| detail.steps.last())
                .map(|s| s.name.clone())
        });
        let mut list = div().w_full().flex().flex_col();
        for (ix, step) in detail.steps.iter().enumerate() {
            let (mark, color) = step_mark(palette, step);
            let aside = step_aside(step, node, &self.i18n);
            let name = step.name.clone();
            let dur =
                duration_ms(&step.started_at, step.ended_at.as_deref(), now_ms).map(step_time);
            list = list.child(
                text_sm(div())
                    .id(SharedString::from(format!("wf-step-{ix}")))
                    .w_full()
                    .px(px(8.0))
                    .py(px(6.0))
                    .rounded(px(tokens::RADIUS_MD))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .cursor_pointer()
                    .when_else(
                        focus.as_deref() == Some(step.name.as_str()),
                        |d| d.bg(palette.row_selected),
                        |d| d.hover(|s| s.bg(palette.row_hover.opacity(0.6))),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.pages.workflows.focus_step = Some(name.clone());
                        cx.notify();
                    }))
                    .child(icon(mark, 14.0, color))
                    .child(
                        div()
                            .flex_none()
                            .max_w(px(220.0))
                            .truncate()
                            .text_color(palette.foreground)
                            .child(SharedString::from(step.name.clone())),
                    )
                    .child(
                        text_xs(div())
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(aside)),
                    )
                    .children(dur.map(|d| {
                        text_xs(div())
                            .flex_none()
                            .font_family("monospace")
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(d))
                    })),
            );
        }
        column = column.child(list);
        if let Some(step) = detail
            .steps
            .iter()
            .find(|s| Some(s.name.as_str()) == focus.as_deref())
        {
            column = column.child(self.render_step_card(palette, step, window, cx));
        }
        column.into_any_element()
    }

    /// The panel "What happened" shows for the step picked: what it said, how it failed and
    /// what it produced.
    fn render_step_card(
        &mut self,
        palette: &AppPalette,
        step: &Step,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut card = div()
            .w_full()
            .p(px(12.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.border.opacity(0.7))
            .bg(palette.card.opacity(0.4))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                text_xs(div())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.muted_foreground)
                    .child(self.text("What happened")),
            )
            .child(
                text_sm(div())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.foreground)
                    .child(SharedString::from(step.name.clone())),
            );
        if step.status == "failed"
            && let Some(detail) = step.detail.as_ref().filter(|d| !d.trim().is_empty())
        {
            card = card.child(
                kit::banner(palette, palette.error, palette.error_surface)
                    .child(SharedString::from(detail.clone())),
            );
        }
        if let Some(said) = step.said.as_ref().filter(|s| !s.trim().is_empty()) {
            let id = format!("wf-said-{}", step.name);
            card = card.child(self.page_markdown(&id, said, palette, window, cx));
        }
        // An answered question reads as a sentence, a withdrawn one as who took it back.
        let answer = (step.kind == "ask")
            .then(|| answer_lines(step, &self.i18n))
            .flatten();
        if let Some(lines) = answer {
            let mut block = div().w_full().flex().flex_col().gap(px(2.0));
            for (ix, line) in lines.into_iter().enumerate() {
                block = block.child(
                    text_sm(div())
                        .text_color(if ix == 0 {
                            palette.foreground
                        } else {
                            palette.muted_foreground
                        })
                        .child(SharedString::from(line)),
                );
            }
            card = card.child(block);
        }
        let lines = if step.kind == "ask" {
            Vec::new()
        } else {
            result_lines(&step.result)
        };
        if step.said.is_none() && !lines.is_empty() {
            let mut facts = div().w_full().flex().flex_col().gap(px(2.0));
            for (label, value) in lines.into_iter().take(12) {
                facts = facts.child(
                    text_xs(div())
                        .w_full()
                        .flex()
                        .gap(px(8.0))
                        .child(
                            div()
                                .flex_none()
                                .text_color(palette.muted_foreground)
                                .children(label.map(SharedString::from)),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .text_color(palette.foreground)
                                .child(SharedString::from(value)),
                        ),
                );
            }
            card = card.child(facts);
        }
        if let Some(thread) = step.thread_id.as_ref() {
            let environment = step.environment_id.as_deref();
            let target = self.agent_thread_target(environment, thread);
            // A thread on another machine says which, by the link's name when it has one.
            let elsewhere = match (&target, environment) {
                (Some(Resolved::Local { .. }), _) | (_, None) => None,
                (Some(Resolved::Linked { label, .. }), _) => Some(
                    self.i18n
                        .tr_format("on {environment}", &[("environment", label)]),
                ),
                (_, Some(id)) => Some(
                    self.i18n
                        .tr_format("Thread on {_gt_value_1}", &[("_gt_value_1", id)]),
                ),
            };
            let mut row = div().flex().items_center().gap(px(8.0));
            if let Some(target) = target {
                let label = if step.status == "running" {
                    self.text("Watch live")
                } else {
                    self.text("Transcript")
                };
                row = row.child(
                    kit::action(
                        palette,
                        "wf-open-thread",
                        Some("message-square"),
                        label,
                        ButtonTone::Outline,
                        true,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_resolved(target.clone(), None, cx)
                    })),
                );
            }
            card = card.child(row.children(elsewhere.map(|text| {
                text_xs(div())
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(text))
            })));
        }
        card.into_any_element()
    }
}

/// A node and what it invoked, each with how deep it sits.
fn indented(node: &Node) -> Vec<(&Node, usize)> {
    fn walk<'a>(node: &'a Node, depth: usize, out: &mut Vec<(&'a Node, usize)>) {
        out.push((node, depth));
        for child in &node.children {
            walk(child, depth + 1, out);
        }
    }
    let mut out = Vec::new();
    walk(node, 0, &mut out);
    out
}

fn tone_color(palette: &AppPalette, tone: Tone) -> Hsla {
    match tone {
        Tone::Input => palette.warning_accent,
        Tone::Failed => palette.error,
        Tone::Working => palette.info,
        Tone::Quiet => palette.muted_foreground,
        Tone::Done => palette.success,
    }
}

/// The two-letter mark of a workflow, in one of the web's five colors.
fn workflow_chip(palette: &AppPalette, name: &str) -> AnyElement {
    let (letters, tone) = chip(name);
    let base: Hsla = rgb([0x0ea5e9, 0x8b5cf6, 0xf59e0b, 0x10b981, 0xf43f5e][tone]).into();
    div()
        .flex_none()
        .size(px(16.0))
        .rounded(px(tokens::RADIUS_SM))
        .bg(base.opacity(0.18))
        .text_color(if palette.dark {
            base
        } else {
            base.opacity(0.95)
        })
        .text_size(px(9.0))
        .font_weight(FontWeight::BOLD)
        .flex()
        .items_center()
        .justify_center()
        .child(SharedString::from(letters))
        .into_any_element()
}

fn step_mark(palette: &AppPalette, step: &Step) -> (&'static str, Hsla) {
    match (step.status.as_str(), step.kind.as_str()) {
        ("failed", _) => ("circle-alert", palette.error),
        ("completed", _) => ("circle-check", palette.success),
        (_, "ask") => ("circle-question-mark", palette.warning_accent),
        (_, "sleep") => ("clock", palette.muted_foreground),
        (_, "queue") => ("hourglass", palette.muted_foreground),
        _ => ("loader-circle", palette.info),
    }
}

/// The short note beside a step: why it failed, what an agent said, how a question was answered.
fn step_aside(step: &Step, node: &Node, i18n: &p0_i18n::Catalog) -> String {
    let first_sentence = |text: &str| -> String {
        let line = text.trim().lines().next().unwrap_or("").trim().to_owned();
        match line.find(". ") {
            Some(end) => line[..=end].trim_end().to_owned(),
            None => line,
        }
    };
    if step.status == "failed" {
        return step
            .detail
            .as_deref()
            .map(first_sentence)
            .unwrap_or_default();
    }
    match step.kind.as_str() {
        "agent" => match (&step.said, step.status.as_str()) {
            (Some(said), _) => first_sentence(said),
            (None, "running") => i18n.tr("working").to_owned(),
            _ => String::new(),
        },
        "ask" => {
            if step.status == "running" {
                return i18n.tr("Asks you").to_owned();
            }
            if let Some(choice) = step.result["choice"].as_str() {
                return match step.result["answeredBy"].as_str() {
                    Some(who) => {
                        i18n.tr_format("{who} said {choice}", &[("who", who), ("choice", choice)])
                    }
                    None => i18n.tr_format("You said {choice}", &[("choice", choice)]),
                };
            }
            match step.result["withdrawn"]["by"].as_str() {
                Some(by) => i18n.tr_format("withdrawn by {by}", &[("by", by)]),
                None => i18n.tr("nobody answered").to_owned(),
            }
        }
        "sleep" => step.detail.clone().unwrap_or_default(),
        "wait" => node
            .children
            .iter()
            .find(|c| c.run.parent_step.as_deref() == Some(step.name.as_str()))
            .map(|c| c.run.title.clone())
            .unwrap_or_default(),
        _ => result_lines(&step.result)
            .first()
            .map(|(label, value)| {
                first_sentence(&match label {
                    Some(label) => format!("{label}: {value}"),
                    None => value.clone(),
                })
            })
            .unwrap_or_default(),
    }
}

/// What an `ask` step's result says: who chose what, why, and when; or who withdrew it.
fn answer_lines(step: &Step, i18n: &p0_i18n::Catalog) -> Option<Vec<String>> {
    let result = &step.result;
    if let Some(choice) = result["choice"].as_str() {
        let who = result["answeredBy"].as_str().unwrap_or("");
        let mut lines = vec![if who.is_empty() {
            i18n.tr_format("You said {choice}", &[("choice", choice)])
        } else {
            i18n.tr_format("{who} said {choice}", &[("who", who), ("choice", choice)])
        }];
        if let Some(reason) = result["reason"].as_str().filter(|r| !r.trim().is_empty()) {
            lines.push(reason.to_owned());
        }
        if let Some(at) = result["answeredAt"].as_str() {
            lines.push(i18n.tr_format("answered {time}", &[("time", &relative_time(at, i18n))]));
        }
        return Some(lines);
    }
    let withdrawn = &result["withdrawn"];
    let by = withdrawn["by"].as_str()?;
    Some(vec![
        match withdrawn["reason"].as_str().filter(|r| !r.is_empty()) {
            Some(reason) => i18n.tr_format(
                "Withdrawn by {by}: {reason}",
                &[("by", by), ("reason", reason)],
            ),
            None => i18n.tr_format("Withdrawn by {by}.", &[("by", by)]),
        },
    ])
}
