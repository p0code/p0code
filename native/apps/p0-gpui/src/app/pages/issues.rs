//! `/issues`: issues from the trackers of every project, grouped by tracker, with the selected
//! one beside the list (`IssuesPage`, `IssueRow`, `IssueDetailPanel`).

use std::time::{Duration, Instant};

use gpui_kit::component::Sizable as _;
use gpui_kit::component::input::{InputEvent, Textarea};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use p0_theme as tokens;
use serde_json::{Value, json};

use super::issue_data::{
    IssueComment, IssueDetail, IssueEntry, IssueList, IssueListResult, REACTIONS, TrackerGroup,
    event_sentence, group_by_tracker, identity, selection_wire, state_icon,
};
use super::kit::{self, Load, Tone};
use super::pull_requests::{merged_color, provider_name};
use super::{AreaField, Field, readable_error};
use crate::app::P0App;
use crate::app::sidebar::relative_time;
use crate::settings::ui::{self, icon, text_sm, text_xs};
use crate::theme::AppPalette;

const STALE_AFTER: Duration = Duration::from_secs(30);
const PAGE: u64 = 50;
const DEBOUNCE: Duration = Duration::from_millis(300);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Who {
    #[default]
    Involves,
    Assigned,
    Authored,
    Mentioned,
}

impl Who {
    fn wire(self) -> &'static str {
        match self {
            Self::Involves => "involves",
            Self::Assigned => "assigned",
            Self::Authored => "authored",
            Self::Mentioned => "mentioned",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Status {
    #[default]
    Open,
    Closed,
    All,
}

impl Status {
    fn wire(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
            Self::All => "all",
        }
    }
}

#[derive(Default)]
pub(super) struct State {
    pub list: Load<IssueList>,
    pub list_error: Option<String>,
    pub read_at: Option<Instant>,
    pub refreshing: bool,
    pub loading_more: bool,
    pub more_error: Option<String>,
    pub generation: u64,
    pub who: Who,
    pub status: Status,
    pub by_created: bool,
    pub host: Option<String>,
    pub label: Option<String>,
    pub assignee: Option<String>,
    pub query: String,
    pub search: Option<Field>,
    pub debounce: u64,
    pub selected: Option<IssueEntry>,
    pub detail: Load<Box<IssueDetail>>,
    pub older: Vec<IssueComment>,
    pub older_cursor: Option<String>,
    pub loading_older: bool,
    /// The threads that link the open issue: id and title.
    pub linked_threads: Vec<(String, String)>,
    pub comment: Option<AreaField>,
    pub commenting: bool,
    pub title_edit: Option<Field>,
    pub body_edit: Option<AreaField>,
    pub acting: bool,
    pub notice: Option<(bool, String)>,
    /// Whose reaction picker is open: a comment's id, or `issue`.
    pub react_picker: Option<String>,
}

impl P0App {
    pub(super) fn enter_issues(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.pages.issues.search.is_none() {
            let field = self.page_field("Search issues", window, cx, |this, event, _, cx| {
                if matches!(event, InputEvent::Change | InputEvent::PressEnter { .. }) {
                    this.pages.issues.debounce += 1;
                    let ticket = this.pages.issues.debounce;
                    let immediate = matches!(event, InputEvent::PressEnter { .. });
                    cx.spawn(async move |this, cx| {
                        if !immediate {
                            cx.background_executor().timer(DEBOUNCE).await;
                        }
                        this.update(cx, |app, cx| {
                            if app.pages.issues.debounce != ticket {
                                return;
                            }
                            let typed = app
                                .pages
                                .issues
                                .search
                                .as_ref()
                                .map(|f| f.input.read(cx).value().trim().to_owned())
                                .unwrap_or_default();
                            if typed != app.pages.issues.query {
                                app.pages.issues.query = typed;
                                app.load_issues(false, false, cx);
                            }
                        })
                        .ok();
                    })
                    .detach();
                }
            });
            self.pages.issues.search = Some(field);
        }
        let s = &self.pages.issues;
        let stale = s.read_at.is_none_or(|at| at.elapsed() >= STALE_AFTER);
        if self.server_capability("issues") && stale && !s.list.is_loading() {
            self.load_issues(false, false, cx);
        }
    }

    fn issue_request(
        &self,
        cursors: Option<&std::collections::HashMap<String, String>>,
        refresh: bool,
    ) -> Value {
        let s = &self.pages.issues;
        let mut payload = json!({
            "state": s.status.wire(),
            "involvement": s.who.wire(),
            "limit": PAGE,
        });
        let map = payload.as_object_mut().expect("an object");
        if let Some(host) = &s.host {
            map.insert("host".into(), host.clone().into());
        }
        if !s.query.is_empty() {
            map.insert("query".into(), s.query.clone().into());
        }
        if let Some(label) = &s.label {
            map.insert("labels".into(), json!([label]));
        }
        if let Some(assignee) = &s.assignee {
            map.insert("assignee".into(), assignee.clone().into());
        }
        if s.by_created {
            map.insert("sort".into(), "created".into());
        }
        if refresh {
            map.insert("refresh".into(), true.into());
        }
        if let Some(cursors) = cursors {
            map.insert("cursors".into(), json!(cursors));
        }
        payload
    }

    /// Reads the first page again, or with `more` the page after what is held.
    pub(super) fn load_issues(&mut self, refresh: bool, more: bool, cx: &mut Context<Self>) {
        let cursors = more
            .then(|| {
                self.pages
                    .issues
                    .list
                    .ready()
                    .map(|l| l.next_cursors.clone())
            })
            .flatten();
        let payload = self.issue_request(cursors.as_ref(), refresh);
        let s = &mut self.pages.issues;
        s.generation += 1;
        let generation = s.generation;
        if more {
            s.loading_more = true;
            s.more_error = None;
        } else {
            s.refreshing = refresh;
            if !matches!(s.list, Load::Ready(_)) {
                s.list = Load::Loading;
            }
        }
        cx.notify();
        self.ask::<IssueListResult, _>(cx, "issues.list", payload, move |app, result, cx| {
            let s = &mut app.pages.issues;
            if s.generation != generation {
                return;
            }
            s.refreshing = false;
            s.loading_more = false;
            match (result, more) {
                (Ok(page), false) => {
                    s.read_at = Some(Instant::now());
                    s.list_error = None;
                    s.list = Load::Ready(IssueList::from_first_page(page));
                }
                (Ok(page), true) => {
                    if let Load::Ready(list) = &mut s.list {
                        list.merge_page(page);
                    }
                }
                (Err(error), true) => s.more_error = Some(readable_error(&error)),
                (Err(error), false) => {
                    let message = readable_error(&error);
                    match &s.list {
                        Load::Ready(_) => s.list_error = Some(message),
                        _ => s.list = Load::Failed(message),
                    }
                }
            }
            let _ = cx;
        });
    }

    fn select_issue(&mut self, entry: IssueEntry, cx: &mut Context<Self>) {
        let s = &mut self.pages.issues;
        s.selected = Some(entry.clone());
        s.detail = Load::Loading;
        s.older.clear();
        s.older_cursor = None;
        s.linked_threads.clear();
        s.title_edit = None;
        s.body_edit = None;
        s.notice = None;
        self.read_issue(entry, false, cx);
        cx.notify();
    }

    fn close_issue(&mut self, cx: &mut Context<Self>) {
        let s = &mut self.pages.issues;
        s.selected = None;
        s.detail = Load::Idle;
        s.generation += 1;
        cx.notify();
    }

    /// Reads the issue (`refresh` asks the tracker rather than the server's copy) and the
    /// threads that link it.
    fn read_issue(&mut self, entry: IssueEntry, refresh: bool, cx: &mut Context<Self>) {
        let mut payload = selection_wire(&entry);
        if refresh {
            payload
                .as_object_mut()
                .expect("an object")
                .insert("refresh".into(), true.into());
        }
        let linked = self.server_capability("issueLinkedThreads");
        let key = json!({
            "tracker": entry.tracker, "host": entry.host, "scope": entry.scope, "key": entry.key,
        });
        let selected = identity(&entry);
        self.ask::<IssueDetail, _>(cx, "issues.detail", payload, move |app, result, cx| {
            let s = &mut app.pages.issues;
            if s.selected.as_ref().map(identity).as_deref() != Some(selected.as_str()) {
                return;
            }
            match result {
                Ok(detail) => {
                    s.older_cursor = detail.comments_cursor.clone();
                    s.older.clear();
                    s.detail = Load::Ready(Box::new(detail));
                }
                Err(error) => match &s.detail {
                    // What is shown stays, with the failure above it.
                    Load::Ready(_) => s.notice = Some((true, readable_error(&error))),
                    _ => s.detail = Load::Failed(readable_error(&error)),
                },
            }
            let _ = cx;
        });
        if linked {
            let selected = identity(&entry);
            self.ask::<Value, _>(cx, "issues.linkedThreads", key, move |app, result, _| {
                let s = &mut app.pages.issues;
                if s.selected.as_ref().map(identity).as_deref() != Some(selected.as_str()) {
                    return;
                }
                s.linked_threads = result
                    .ok()
                    .and_then(|v| v["threads"].as_array().cloned())
                    .unwrap_or_default()
                    .iter()
                    .filter(|t| t["archivedAt"].is_null())
                    .filter_map(|t| {
                        Some((
                            t["id"].as_str()?.to_owned(),
                            t["title"].as_str()?.to_owned(),
                        ))
                    })
                    .collect();
            });
        }
    }

    pub(super) fn render_issues(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Option<AnyElement>, AnyElement) {
        let refreshing = self.pages.issues.refreshing;
        let refresh = ui::refresh_button(
            palette,
            "issues-refresh",
            self.text("Refresh issues"),
            refreshing,
        )
        .on_click(cx.listener(|this, _, _, cx| {
            if !this.pages.issues.refreshing {
                this.load_issues(true, false, cx)
            }
        }));
        let main = f32::from(window.viewport_size().width) - self.sidebar_width();
        let selected = self.pages.issues.selected.is_some();
        let narrow = main < 760.0;
        let body = if !self.server_capability("issues") {
            kit::empty_state(
                palette,
                "circle-dot",
                self.text("Issues unavailable"),
                Some(self.text("Update this environment's p0code server to browse issues.")),
                Vec::new(),
            )
        } else if selected && narrow {
            self.render_issue_detail(palette, window, cx)
        } else {
            let list = self.render_issue_list(palette, cx);
            if selected {
                let width = (main * 0.5).clamp(420.0, 680.0);
                div()
                    .size_full()
                    .flex()
                    .child(list)
                    .child(
                        div()
                            .flex_none()
                            .w(px(width))
                            .h_full()
                            .border_l_1()
                            .border_color(palette.border)
                            .child(self.render_issue_detail(palette, window, cx)),
                    )
                    .into_any_element()
            } else {
                list
            }
        };
        (Some(refresh.into_any_element()), body)
    }

    fn render_issue_list(&mut self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let s = &self.pages.issues;
        let view = cx.entity();
        let search = s
            .search
            .as_ref()
            .map(|field| kit::search_field(palette, &field.input, 160.0));
        let select_state = {
            let view = view.clone();
            let options = [
                (Status::Open, "Open"),
                (Status::Closed, "Closed"),
                (Status::All, "All"),
            ]
            .map(|(v, l)| (v, self.text(l)))
            .to_vec();
            ui::select(
                palette,
                "issues-status",
                104.0,
                options,
                &s.status,
                move |value, _, cx| {
                    let value = *value;
                    view.update(cx, |this, cx| {
                        this.pages.issues.status = value;
                        this.load_issues(false, false, cx);
                    })
                },
            )
        };
        let select_who = {
            let view = view.clone();
            let options = [
                (Who::Involves, "Involving me"),
                (Who::Assigned, "Assigned to me"),
                (Who::Authored, "Opened by me"),
                (Who::Mentioned, "Mentioning me"),
            ]
            .map(|(v, l)| (v, self.text(l)))
            .to_vec();
            ui::select(
                palette,
                "issues-who",
                144.0,
                options,
                &s.who,
                move |value, _, cx| {
                    let value = *value;
                    view.update(cx, |this, cx| {
                        this.pages.issues.who = value;
                        this.load_issues(false, false, cx);
                    })
                },
            )
        };
        let select_sort = {
            let view = view.clone();
            let options = [(false, "Recently updated"), (true, "Newest")]
                .map(|(v, l)| (v, self.text(l)))
                .to_vec();
            ui::select(
                palette,
                "issues-sort",
                160.0,
                options,
                &s.by_created,
                move |value, _, cx| {
                    let value = *value;
                    view.update(cx, |this, cx| {
                        this.pages.issues.by_created = value;
                        this.load_issues(false, false, cx);
                    })
                },
            )
        };
        // Labels and assignees offered are those of the rows read.
        let (labels, assignees, hosts) = match s.list.ready() {
            Some(list) => {
                let mut labels: Vec<String> = Vec::new();
                let mut assignees: Vec<String> = Vec::new();
                for entry in &list.entries {
                    for label in &entry.labels {
                        if !labels.contains(&label.name) {
                            labels.push(label.name.clone());
                        }
                    }
                    for who in &entry.assignees {
                        if !assignees.contains(&who.login) {
                            assignees.push(who.login.clone());
                        }
                    }
                }
                labels.sort();
                assignees.sort();
                let mut hosts: Vec<(String, String)> = Vec::new();
                for tracker in &list.trackers {
                    if !hosts.iter().any(|(h, _)| *h == tracker.host) {
                        hosts.push((tracker.host.clone(), tracker.tracker.clone()));
                    }
                }
                (labels, assignees, hosts)
            }
            None => (Vec::new(), Vec::new(), Vec::new()),
        };
        let mut toolbar = div()
            .w_full()
            .flex_none()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.0))
            .px(px(16.0))
            .pt(px(12.0))
            .pb(px(8.0))
            .children(search)
            .child(select_state)
            .child(select_who)
            .child(select_sort);
        if s.label.is_some() || !labels.is_empty() {
            let view = view.clone();
            let mut options: Vec<(Option<String>, SharedString)> =
                vec![(None, self.text("Labels"))];
            options.extend(
                labels
                    .iter()
                    .map(|l| (Some(l.clone()), SharedString::from(l.clone()))),
            );
            if let Some(current) = &s.label
                && !labels.contains(current)
            {
                options.push((Some(current.clone()), SharedString::from(current.clone())));
            }
            toolbar = toolbar.child(ui::select(
                palette,
                "issues-label",
                144.0,
                options,
                &s.label,
                move |value, _, cx| {
                    let value = value.clone();
                    view.update(cx, |this, cx| {
                        this.pages.issues.label = value;
                        this.load_issues(false, false, cx);
                    })
                },
            ));
        }
        if s.assignee.is_some() || !assignees.is_empty() {
            let view = view.clone();
            let mut options: Vec<(Option<String>, SharedString)> =
                vec![(None, self.text("Assignee"))];
            options.extend(
                assignees
                    .iter()
                    .map(|l| (Some(l.clone()), SharedString::from(l.clone()))),
            );
            if let Some(current) = &s.assignee
                && !assignees.contains(current)
            {
                options.push((Some(current.clone()), SharedString::from(current.clone())));
            }
            toolbar = toolbar.child(ui::select(
                palette,
                "issues-assignee",
                144.0,
                options,
                &s.assignee,
                move |value, _, cx| {
                    let value = value.clone();
                    view.update(cx, |this, cx| {
                        this.pages.issues.assignee = value;
                        this.load_issues(false, false, cx);
                    })
                },
            ));
        }
        if hosts.len() > 1 {
            let view = view.clone();
            let mut options: Vec<(Option<String>, SharedString)> = vec![(None, self.text("All"))];
            options.extend(hosts.iter().map(|(host, tracker)| {
                (
                    Some(host.clone()),
                    SharedString::from(format!("{host} ({})", provider_name(tracker))),
                )
            }));
            toolbar = toolbar.child(ui::select(
                palette,
                "issues-host",
                176.0,
                options,
                &s.host,
                move |value, _, cx| {
                    let value = value.clone();
                    view.update(cx, |this, cx| {
                        this.pages.issues.host = value;
                        this.load_issues(false, false, cx);
                    })
                },
            ));
        }

        let rows = self.render_issue_rows(palette, cx);
        div()
            .id("issues-list")
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(toolbar)
            .child(
                div()
                    .id("issues-list-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px(px(8.0))
                    .pb(px(16.0))
                    .child(rows),
            )
            .into_any_element()
    }

    fn render_issue_rows(&mut self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let s = &self.pages.issues;
        match &s.list {
            Load::Idle | Load::Loading => {
                return kit::ghost_rows(palette, 7, Some(self.text("Loading issues…")));
            }
            Load::Failed(error) => {
                let retry = kit::action(
                    palette,
                    "issues-retry",
                    Some("refresh-cw"),
                    self.text("Retry"),
                    Tone::Outline,
                    true,
                )
                .on_click(cx.listener(|this, _, _, cx| this.load_issues(true, false, cx)));
                return kit::empty_state(
                    palette,
                    "circle-dot",
                    self.text("Could not load issues"),
                    Some(SharedString::from(error.clone())),
                    vec![retry.into_any_element()],
                );
            }
            Load::Ready(_) => {}
        }
        let list = s.list.ready().expect("ready");
        let groups = group_by_tracker(list, &s.query, s.by_created);
        let mut column = div().w_full().flex().flex_col().gap(px(16.0));
        if let Some(error) = &s.list_error {
            column = column.child(
                kit::banner(palette, palette.warning, palette.warning_surface)
                    .child(SharedString::from(self.i18n.tr_format(
                        "{error} Showing the issues that loaded.",
                        &[("error", error)],
                    )))
                    .child(
                        kit::action(
                            palette,
                            "issues-banner-retry",
                            None,
                            self.text("Retry"),
                            Tone::Outline,
                            true,
                        )
                        .on_click(cx.listener(|this, _, _, cx| this.load_issues(true, false, cx))),
                    ),
            );
        }
        if groups.is_empty() {
            column = column.child(kit::empty_state(
                palette,
                "circle-dot",
                self.text("No trackers to read"),
                Some(self.text("Add a project whose remote is on a supported tracker.")),
                Vec::new(),
            ));
            return column.into_any_element();
        }
        let selected = s.selected.as_ref().map(identity);
        let many_groups = groups.len() > 1;
        for (gix, group) in groups.iter().enumerate() {
            column = column.child(self.render_issue_group(
                palette,
                gix,
                group,
                many_groups,
                selected.as_deref(),
                cx,
            ));
        }
        if list.has_more() {
            let more = if s.loading_more {
                text_xs(div())
                    .py(px(12.0))
                    .text_color(palette.muted_foreground)
                    .child(self.text("Loading…"))
                    .into_any_element()
            } else {
                div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(6.0))
                    .children(s.more_error.clone().map(|e| {
                        text_xs(div())
                            .text_color(palette.error)
                            .child(SharedString::from(e))
                    }))
                    .child(
                        kit::action(
                            palette,
                            "issues-more",
                            None,
                            if s.more_error.is_some() {
                                self.text("Retry")
                            } else {
                                self.text("Load more")
                            },
                            Tone::Outline,
                            true,
                        )
                        .on_click(cx.listener(|this, _, _, cx| this.load_issues(false, true, cx))),
                    )
                    .into_any_element()
            };
            column = column.child(
                div()
                    .w_full()
                    .flex()
                    .justify_center()
                    .py(px(8.0))
                    .child(more),
            );
        }
        column.into_any_element()
    }

    fn render_issue_group(
        &self,
        palette: &AppPalette,
        gix: usize,
        group: &TrackerGroup,
        many_groups: bool,
        selected: Option<&str>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = provider_name(&group.tracker);
        let host_part = if group.host.is_empty() || group.host.to_lowercase() == name.to_lowercase()
        {
            String::new()
        } else {
            format!(" · {}", group.host)
        };
        let projects = group
            .info
            .as_ref()
            .map(|i| i.project_count)
            .filter(|n| *n > 0)
            .map(|n| {
                format!(
                    " · {}",
                    crate::work_entry::plural(
                        &self.i18n,
                        "{count, plural, one {{count} project} other {{count} projects}}",
                        n as usize,
                    )
                )
            })
            .unwrap_or_default();
        let mut block = div().w_full().flex().flex_col().gap(px(2.0)).child(
            text_xs(div())
                .w_full()
                .px(px(12.0))
                .pb(px(4.0))
                .flex()
                .items_center()
                .gap(px(8.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.muted_foreground)
                .child(icon("circle-dot", 14.0, palette.muted_foreground))
                .child(SharedString::from(format!("{name}{host_part}{projects}")))
                .child(div().flex_1().h(px(1.0)).bg(palette.border.opacity(0.6))),
        );
        let note = |text: String, color: gpui_kit::Hsla| {
            text_xs(div())
                .w_full()
                .px(px(12.0))
                .py(px(6.0))
                .text_color(color)
                .child(SharedString::from(text))
        };
        if let Some(info) = &group.info
            && !info.configured
        {
            block = block.child(note(
                info.detail.clone().unwrap_or_else(|| {
                    self.i18n
                        .tr("This tracker cannot be read right now.")
                        .to_owned()
                }),
                palette.muted_foreground,
            ));
        }
        for error in &group.errors {
            block = block.child(note(
                format!("{}: {}", error.project_title, error.message),
                palette.error,
            ));
        }
        if group.entries.is_empty()
            && group.errors.is_empty()
            && group.info.as_ref().is_none_or(|i| i.configured)
        {
            let text = if self.pages.issues.query.is_empty() {
                self.i18n.tr("No issues under these filters.")
            } else {
                self.i18n.tr("Nothing matches that.")
            };
            block = block.child(note(text.to_owned(), palette.muted_foreground));
        }
        let scopes: Vec<&str> = {
            let mut scopes: Vec<&str> = group.entries.iter().map(|e| e.scope.as_str()).collect();
            scopes.sort_unstable();
            scopes.dedup();
            scopes
        };
        for (ix, entry) in group.entries.iter().enumerate() {
            block = block.child(self.render_issue_row(
                palette,
                format!("issue-row-{gix}-{ix}"),
                entry,
                selected == Some(identity(entry).as_str()),
                many_groups,
                scopes.len() > 1,
                cx,
            ));
        }
        block.into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_issue_row(
        &self,
        palette: &AppPalette,
        id: String,
        entry: &IssueEntry,
        selected: bool,
        _show_tracker: bool,
        show_scope: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let tone = state_tone(palette, &entry.state);
        let login = entry
            .author
            .as_ref()
            .map_or("ghost".to_owned(), |a| a.login.clone());
        let mut meta = div()
            .min_w_0()
            .flex_1()
            .flex()
            .items_center()
            .gap(px(6.0))
            .overflow_hidden()
            .text_color(palette.muted_foreground)
            .child(kit::avatar(palette, &login, 14.0))
            .child(div().flex_none().child(SharedString::from(login)));
        if show_scope {
            meta = meta.child(
                div()
                    .min_w_0()
                    .truncate()
                    .child(SharedString::from(entry.scope.clone())),
            );
        }
        for label in entry.labels.iter().take(3) {
            meta = meta.child(kit::label_chip(
                palette,
                &label.name,
                label.color.as_deref(),
            ));
        }
        if entry.labels.len() > 3 {
            meta = meta.child(SharedString::from(format!("+{}", entry.labels.len() - 3)));
        }
        let entry_for_click = entry.clone();
        div()
            .id(SharedString::from(id))
            .w_full()
            .px(px(12.0))
            .py(px(10.0))
            .rounded(px(tokens::RADIUS_MD))
            .flex()
            .items_start()
            .gap(px(8.0))
            .cursor_pointer()
            .when_else(
                selected,
                |d| d.bg(palette.row_selected),
                |d| d.hover(|s| s.bg(palette.row_hover.opacity(0.6))),
            )
            .on_click(
                cx.listener(move |this, _, _, cx| this.select_issue(entry_for_click.clone(), cx)),
            )
            .child(
                div()
                    .pt(px(2.0))
                    .child(icon(state_icon(&entry.state), 16.0, tone)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                text_xs(div())
                                    .flex_none()
                                    .font_family("monospace")
                                    .text_color(palette.muted_foreground)
                                    .child(SharedString::from(entry.display_key.clone())),
                            )
                            .child(
                                text_sm(div())
                                    .min_w_0()
                                    .truncate()
                                    .text_color(palette.foreground)
                                    .child(SharedString::from(entry.title.clone())),
                            )
                            .child(div().flex_1())
                            .children(
                                entry
                                    .assignees
                                    .iter()
                                    .take(3)
                                    .map(|a| kit::avatar(palette, &a.login, 16.0)),
                            )
                            .children((entry.comment_count > 0).then(|| {
                                text_xs(div())
                                    .flex_none()
                                    .flex()
                                    .items_center()
                                    .gap(px(3.0))
                                    .text_color(palette.muted_foreground)
                                    .child(icon("message-square", 12.0, palette.muted_foreground))
                                    .child(SharedString::from(entry.comment_count.to_string()))
                            })),
                    )
                    .child(
                        text_xs(div())
                            .w_full()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(meta)
                            .child(
                                div()
                                    .flex_none()
                                    .text_color(palette.muted_foreground)
                                    .child(SharedString::from(relative_time(
                                        &entry.updated_at,
                                        &self.i18n,
                                    ))),
                            ),
                    ),
            )
            .into_any_element()
    }

    fn render_issue_detail(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(entry) = self.pages.issues.selected.clone() else {
            return div().into_any_element();
        };
        let close = |this: &Self, id: &'static str, cx: &mut Context<Self>| {
            ui::icon_button(palette, id, "x", this.text("Close"))
                .on_click(cx.listener(|this, _, _, cx| this.close_issue(cx)))
        };
        let detail = match &self.pages.issues.detail {
            Load::Ready(detail) => (**detail).clone(),
            Load::Failed(error) => {
                let again = entry.clone();
                return kit::empty_state(
                    palette,
                    "circle-dot",
                    self.text("Could not load this issue"),
                    Some(SharedString::from(error.clone())),
                    vec![
                        kit::action(
                            palette,
                            "issue-detail-retry",
                            Some("refresh-cw"),
                            self.text("Retry"),
                            Tone::Outline,
                            true,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.pages.issues.detail = Load::Loading;
                            this.read_issue(again.clone(), true, cx);
                            cx.notify();
                        }))
                        .into_any_element(),
                        close(self, "issue-detail-close", cx).into_any_element(),
                    ],
                );
            }
            Load::Idle | Load::Loading => {
                // The list row seeds what is known while the detail loads.
                let tone = state_tone(palette, &entry.state);
                return div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .w_full()
                            .flex_none()
                            .px(px(16.0))
                            .py(px(10.0))
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(icon(state_icon(&entry.state), 16.0, tone))
                            .child(
                                text_xs(div())
                                    .font_family("monospace")
                                    .text_color(palette.muted_foreground)
                                    .child(SharedString::from(entry.display_key.clone())),
                            )
                            .child(div().flex_1())
                            .child(close(self, "issue-detail-close", cx)),
                    )
                    .child(
                        div()
                            .px(px(16.0))
                            .pb(px(8.0))
                            .text_size(px(tokens::TEXT_BASE.size))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(palette.foreground)
                            .child(SharedString::from(entry.title.clone())),
                    )
                    .child(kit::ghost_rows(
                        palette,
                        3,
                        Some(self.text("Loading issue")),
                    ))
                    .into_any_element();
            }
        };

        let tone = state_tone(palette, &detail.state);
        let open_url = detail.url.clone();
        let host_name = provider_name(&detail.tracker);
        let state_control: AnyElement = {
            let others: Vec<String> = detail
                .other_states()
                .iter()
                .map(|s| s.name.clone())
                .collect();
            if others.is_empty() {
                kit::badge(
                    palette,
                    state_icon(&detail.state),
                    SharedString::from(detail.state.name.clone()),
                    tone,
                )
            } else {
                let view = cx.entity();
                let mut options: Vec<(String, SharedString)> = vec![(
                    detail.state.name.clone(),
                    SharedString::from(detail.state.name.clone()),
                )];
                options.extend(
                    others
                        .iter()
                        .map(|n| (n.clone(), SharedString::from(n.clone()))),
                );
                let current = detail.state.name.clone();
                let reference = detail.reference();
                ui::select(
                    palette,
                    "issue-state",
                    152.0,
                    options,
                    &current,
                    move |value, _, cx| {
                        let (value, reference) = (value.clone(), reference.clone());
                        view.update(cx, |this, cx| this.set_issue_state(reference, value, cx))
                    },
                )
            }
        };
        let top = div()
            .w_full()
            .flex_none()
            .px(px(16.0))
            .py(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(state_control)
            .child(
                text_xs(div())
                    .min_w_0()
                    .truncate()
                    .font_family("monospace")
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(format!(
                        "{} {}",
                        detail.scope, detail.display_key
                    ))),
            )
            .child(div().flex_1())
            .child(
                ui::icon_label_button(
                    palette,
                    "issue-open-host",
                    "external-link",
                    SharedString::from(
                        self.i18n
                            .tr_format("Open on {provider}", &[("provider", &host_name)]),
                    ),
                )
                .on_click(move |_, _, cx| crate::external::open(&open_url, cx)),
            )
            .child(
                ui::icon_button(
                    palette,
                    "issue-refresh",
                    "refresh-cw",
                    self.text("Refresh issue"),
                )
                .on_click({
                    let entry = entry.clone();
                    cx.listener(move |this, _, _, cx| this.read_issue(entry.clone(), true, cx))
                }),
            )
            .child(close(self, "issue-detail-close", cx));

        let notice = self.pages.issues.notice.clone().map(|(failed, text)| {
            let (color, surface) = if failed {
                (palette.error, palette.error_surface)
            } else {
                (palette.success, palette.card)
            };
            div()
                .w_full()
                .px(px(16.0))
                .pb(px(8.0))
                .child(kit::banner(palette, color, surface).child(SharedString::from(text)))
        });

        let header = self.render_issue_header(palette, &detail, cx);
        let body = self.render_issue_body(palette, &detail, window, cx);
        let activity = self.render_issue_activity(palette, &detail, window, cx);
        let composer = detail
            .can_comment()
            .then(|| self.render_issue_composer(palette, &detail, window, cx));

        div()
            .id("issue-detail")
            .size_full()
            .flex()
            .flex_col()
            .bg(palette.background)
            .child(top)
            .child(
                div()
                    .id("issue-detail-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .children(notice)
                    .child(header)
                    .child(
                        div()
                            .w_full()
                            .px(px(16.0))
                            .pb(px(16.0))
                            .flex()
                            .flex_col()
                            .gap(px(20.0))
                            .child(body)
                            .child(activity),
                    ),
            )
            .children(composer)
            .into_any_element()
    }

    fn render_issue_header(
        &mut self,
        palette: &AppPalette,
        detail: &IssueDetail,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let editing = self.pages.issues.title_edit.is_some();
        let title: AnyElement = if let Some(field) = &self.pages.issues.title_edit {
            let reference = detail.reference();
            let input = field.input.clone();
            div()
                .w_full()
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(ui::input_fill(&field.input))
                .child(
                    kit::action(
                        palette,
                        "issue-title-save",
                        None,
                        self.text("Save"),
                        Tone::Primary,
                        true,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let text = input.read(cx).value().trim().to_owned();
                        this.save_issue_title(reference.clone(), text, cx)
                    })),
                )
                .child(
                    kit::action(
                        palette,
                        "issue-title-cancel",
                        None,
                        self.text("Cancel"),
                        Tone::Outline,
                        true,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.pages.issues.title_edit = None;
                        cx.notify();
                    })),
                )
                .into_any_element()
        } else {
            let mut row = div().w_full().flex().items_start().gap(px(8.0)).child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .line_height(px(tokens::TEXT_BASE.line_height))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(palette.foreground)
                    .child(SharedString::from(detail.title.clone())),
            );
            if detail.can_edit() {
                let title = detail.title.clone();
                row = row.child(
                    ui::icon_button(
                        palette,
                        "issue-title-edit",
                        "pen-line",
                        self.text("Edit title"),
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        let field = this.page_field("Issue title", window, cx, |_, _, _, _| {});
                        field
                            .input
                            .update(cx, |input, cx| input.set_value(title.clone(), window, cx));
                        this.pages.issues.title_edit = Some(field);
                        cx.notify();
                    })),
                );
            }
            row.into_any_element()
        };
        let _ = editing;
        let author = detail
            .author
            .as_ref()
            .map_or("ghost".to_owned(), |a| a.login.clone());
        let mut meta = text_xs(div())
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.0))
            .text_color(palette.muted_foreground)
            .child(kit::avatar(palette, &author, 14.0))
            .child(SharedString::from(author))
            .child(SharedString::from(self.i18n.tr_format(
                "opened {time}",
                &[("time", &relative_time(&detail.created_at, &self.i18n))],
            )));
        if let Some(closed) = &detail.closed_at {
            meta = meta.child(SharedString::from(self.i18n.tr_format(
                "closed {time}",
                &[("time", &relative_time(closed, &self.i18n))],
            )));
        }
        if !detail.writable {
            meta = meta.child(self.text("Read-only"));
        }
        let people = |label: &str, empty: &str, items: Vec<AnyElement>| {
            div()
                .w_full()
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(8.0))
                .child(
                    text_xs(div())
                        .w(px(72.0))
                        .flex_none()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(label.to_owned())),
                )
                .when(items.is_empty(), |d| {
                    d.child(
                        text_xs(div())
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(empty.to_owned())),
                    )
                })
                .children(items)
        };
        let labels = detail
            .labels
            .iter()
            .map(|l| kit::label_chip(palette, &l.name, l.color.as_deref()))
            .collect();
        let assignees = detail
            .assignees
            .iter()
            .map(|a| {
                text_xs(div())
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(kit::avatar(palette, &a.login, 16.0))
                    .child(SharedString::from(a.login.clone()))
                    .into_any_element()
            })
            .collect();
        div()
            .w_full()
            .px(px(16.0))
            .pb(px(16.0))
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(title)
            .child(meta)
            .child(people(self.i18n.tr("Labels"), self.i18n.tr("None"), labels))
            .child(people(
                self.i18n.tr("Assignees"),
                self.i18n.tr("None"),
                assignees,
            ))
            .into_any_element()
    }

    fn render_issue_body(
        &mut self,
        palette: &AppPalette,
        detail: &IssueDetail,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut section = div().w_full().flex().flex_col().gap(px(8.0));
        let mut heading = div()
            .w_full()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                text_xs(div())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.muted_foreground)
                    .child(self.text("Description")),
            )
            .child(div().flex_1());
        if detail.can_edit() && self.pages.issues.body_edit.is_none() {
            let body = detail.body.clone();
            heading = heading.child(
                ui::icon_button(
                    palette,
                    "issue-body-edit",
                    "pen-line",
                    self.text("Edit description"),
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    let field = this.page_area("Description", window, cx, |_, _, _, _| {});
                    field
                        .input
                        .update(cx, |input, cx| input.set_value(body.clone(), window, cx));
                    this.pages.issues.body_edit = Some(field);
                    cx.notify();
                })),
            );
        }
        section = section.child(heading);
        if let Some(field) = &self.pages.issues.body_edit {
            let reference = detail.reference();
            let input = field.input.clone();
            section = section
                .child(
                    div()
                        .w_full()
                        .px(px(10.0))
                        .py(px(6.0))
                        .rounded(px(tokens::RADIUS_LG))
                        .border_1()
                        .border_color(palette.input)
                        .child(Textarea::new(&field.input).appearance(false).xsmall()),
                )
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(8.0))
                        .child(
                            kit::action(
                                palette,
                                "issue-body-cancel",
                                None,
                                self.text("Cancel"),
                                Tone::Outline,
                                true,
                            )
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.pages.issues.body_edit = None;
                                cx.notify();
                            })),
                        )
                        .child(
                            kit::action(
                                palette,
                                "issue-body-save",
                                None,
                                self.text("Save"),
                                Tone::Primary,
                                true,
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    let text = input.read(cx).value().to_string();
                                    this.save_issue_body(reference.clone(), text, cx)
                                },
                            )),
                        ),
                );
        } else if detail.body.trim().is_empty() {
            section = section.child(
                text_sm(div())
                    .italic()
                    .text_color(palette.muted_foreground)
                    .child(self.text("No description provided.")),
            );
        } else {
            let id = format!("issue-body-{}-{}", detail.project_id, detail.key);
            section = section.child(self.page_markdown(&id, &detail.body, palette, window, cx));
        }
        if let Some(reactions) = &detail.reactions {
            section = section.child(self.render_reactions(palette, detail, None, reactions, cx));
        }
        let mut column = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(20.0))
            .child(section);

        if !detail.linked_pull_requests.is_empty() {
            let mut block = div().w_full().flex().flex_col().gap(px(4.0)).child(
                text_xs(div())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.muted_foreground)
                    .child(self.text("Linked pull requests")),
            );
            for (ix, pr) in detail.linked_pull_requests.iter().enumerate() {
                let (glyph, _, tone) =
                    super::pull_requests::state_look(palette, &pr.state, pr.is_draft);
                let url = pr.url.clone();
                let reference = if pr.repository == detail.scope {
                    format!("#{}", pr.number)
                } else {
                    format!("{}#{}", pr.repository, pr.number)
                };
                block = block.child(
                    text_sm(div())
                        .id(SharedString::from(format!("issue-linked-pr-{ix}")))
                        .w_full()
                        .px(px(8.0))
                        .py(px(6.0))
                        .rounded(px(tokens::RADIUS_MD))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .cursor_pointer()
                        .hover(|s| s.bg(palette.row_hover))
                        .on_click(move |_, _, cx| crate::external::open(&url, cx))
                        .child(icon(glyph, 14.0, tone))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .child(SharedString::from(pr.title.clone())),
                        )
                        .children(pr.closes_issue.then(|| {
                            text_xs(div())
                                .flex_none()
                                .text_color(palette.muted_foreground)
                                .child(self.text("Closes this issue"))
                        }))
                        .child(
                            text_xs(div())
                                .flex_none()
                                .font_family("monospace")
                                .text_color(palette.muted_foreground)
                                .child(SharedString::from(reference)),
                        ),
                );
            }
            column = column.child(block);
        }

        if !self.pages.issues.linked_threads.is_empty() {
            let mut block = div().w_full().flex().flex_col().gap(px(4.0)).child(
                text_xs(div())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.muted_foreground)
                    .child(self.text("Linked threads")),
            );
            for (ix, (id, title)) in self.pages.issues.linked_threads.iter().enumerate() {
                let id = id.clone();
                block = block.child(
                    text_sm(div())
                        .id(SharedString::from(format!("issue-linked-thread-{ix}")))
                        .w_full()
                        .px(px(8.0))
                        .py(px(6.0))
                        .rounded(px(tokens::RADIUS_MD))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .cursor_pointer()
                        .hover(|s| s.bg(palette.row_hover))
                        .on_click(
                            cx.listener(move |this, _, _, cx| this.open_thread(id.clone(), cx)),
                        )
                        .child(icon("message-square", 14.0, palette.muted_foreground))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .child(SharedString::from(title.clone())),
                        ),
                );
            }
            column = column.child(block);
        }
        column.into_any_element()
    }

    /// The reaction pills: a pressed one is the viewer's, and pressing it takes it back. A plus
    /// opens the eight reactions the tracker knows, to add one.
    fn render_reactions(
        &self,
        palette: &AppPalette,
        detail: &IssueDetail,
        subject: Option<String>,
        reactions: &[super::issue_data::Reaction],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let can = detail.can_react();
        let reference = detail.reference();
        let id_base = subject.clone().unwrap_or_else(|| "issue".to_owned());
        let picker_open = self.pages.issues.react_picker.as_deref() == Some(id_base.as_str());
        let pill = |name: &'static str,
                    glyph: &'static str,
                    count: u64,
                    mine: bool,
                    cx: &mut Context<Self>| {
            let (reference, subject, id_base) =
                (reference.clone(), subject.clone(), id_base.clone());
            let mut pill = text_xs(div())
                .id(SharedString::from(format!("react-{id_base}-{name}")))
                .h(px(24.0))
                .px(px(8.0))
                .flex()
                .items_center()
                .gap(px(4.0))
                .rounded(px(999.0))
                .border_1()
                .border_color(if mine {
                    palette.primary
                } else {
                    palette.border
                })
                .bg(if mine {
                    palette.primary.opacity(0.12)
                } else {
                    palette.card.opacity(0.4)
                })
                .child(SharedString::from(glyph))
                .children((count > 0).then(|| SharedString::from(count.to_string())));
            if can {
                pill = pill
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.pages.issues.react_picker = None;
                        this.react_to_issue(reference.clone(), subject.clone(), name, !mine, cx)
                    }));
            }
            pill
        };
        let mut row = div()
            .w_full()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(6.0));
        for (name, glyph) in REACTIONS {
            if let Some(current) = reactions.iter().find(|r| r.content == name) {
                row = row.child(pill(
                    name,
                    glyph,
                    current.count,
                    current.viewer_has_reacted,
                    cx,
                ));
            }
        }
        if can {
            let key = id_base.clone();
            row = row.child(
                ui::icon_button(
                    palette,
                    SharedString::from(format!("react-add-{id_base}")),
                    "plus",
                    self.text("Add a reaction"),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    let open = this.pages.issues.react_picker.as_deref() == Some(key.as_str());
                    this.pages.issues.react_picker = (!open).then(|| key.clone());
                    cx.notify();
                })),
            );
        }
        let mut column = div().w_full().flex().flex_col().gap(px(6.0)).child(row);
        if picker_open {
            let mut choices = div().w_full().flex().flex_wrap().gap(px(6.0));
            for (name, glyph) in REACTIONS {
                let current = reactions.iter().find(|r| r.content == name);
                choices = choices.child(pill(
                    name,
                    glyph,
                    0,
                    current.is_some_and(|r| r.viewer_has_reacted),
                    cx,
                ));
            }
            column = column.child(choices);
        }
        column.into_any_element()
    }

    fn render_issue_activity(
        &mut self,
        palette: &AppPalette,
        detail: &IssueDetail,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let s = &self.pages.issues;
        let mut comments: Vec<IssueComment> = s.older.clone();
        comments.extend(detail.comments.iter().cloned());
        enum Item<'a> {
            Comment(&'a IssueComment),
            Event(&'a super::issue_data::IssueEvent),
        }
        let mut items: Vec<(&str, Item)> = Vec::new();
        for comment in &comments {
            items.push((comment.created_at.as_str(), Item::Comment(comment)));
        }
        for event in &detail.events {
            items.push((event.created_at.as_str(), Item::Event(event)));
        }
        items.sort_by(|a, b| a.0.cmp(b.0));
        let title = if detail.comments.len() + s.older.len() > 0 {
            self.i18n.tr_format(
                "Activity ({count})",
                &[("count", &(comments.len()).to_string())],
            )
        } else {
            self.i18n.tr("Activity").to_owned()
        };
        let mut column = div().w_full().flex().flex_col().gap(px(10.0)).child(
            text_xs(div())
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.muted_foreground)
                .child(SharedString::from(title)),
        );
        if s.older_cursor.is_some() {
            let reference = detail.reference();
            let cursor = s.older_cursor.clone();
            column = column.child(
                kit::action(
                    palette,
                    "issue-older",
                    None,
                    if s.loading_older {
                        self.text("Loading…")
                    } else {
                        self.text("Load older comments")
                    },
                    Tone::Outline,
                    !s.loading_older,
                )
                .when(!s.loading_older, |d| {
                    d.on_click(cx.listener(move |this, _, _, cx| {
                        this.load_older_comments(reference.clone(), cursor.clone(), cx)
                    }))
                }),
            );
        }
        if items.is_empty() {
            return column
                .child(
                    text_sm(div())
                        .text_color(palette.muted_foreground)
                        .child(self.text("Nothing has happened here yet.")),
                )
                .into_any_element();
        }
        let key = format!("{}-{}", detail.project_id, detail.key);
        let i18n = self.i18n.clone();
        enum Prepared {
            Comment(IssueComment),
            Event {
                who: String,
                sentence: String,
                when: String,
            },
        }
        let mut prepared: Vec<Prepared> = Vec::new();
        for (_, item) in &items {
            match item {
                Item::Comment(c) => prepared.push(Prepared::Comment((*c).clone())),
                Item::Event(e) => {
                    let who = e
                        .actor
                        .as_ref()
                        .map_or("ghost".to_owned(), |a| a.login.clone());
                    let tr = |template: &str, vars: &[(&str, &str)]| i18n.tr_format(template, vars);
                    prepared.push(Prepared::Event {
                        who,
                        sentence: event_sentence(e, &tr),
                        when: relative_time(&e.created_at, &i18n),
                    });
                }
            }
        }
        for (ix, item) in prepared.into_iter().enumerate() {
            if let Prepared::Comment(comment) = item {
                let who = comment
                    .author
                    .as_ref()
                    .map_or("ghost".to_owned(), |a| a.login.clone());
                let id = format!("issue-comment-{key}-{ix}");
                let body = self.page_markdown(&id, &comment.body, palette, window, cx);
                let reactions = comment.reactions.as_ref().map(|r| {
                    self.render_reactions(palette, detail, Some(comment.id.clone()), r, cx)
                });
                column = column.child(
                    div()
                        .w_full()
                        .rounded(px(tokens::RADIUS_LG))
                        .border_1()
                        .border_color(palette.border.opacity(0.7))
                        .flex()
                        .flex_col()
                        .child(
                            text_xs(div())
                                .w_full()
                                .px(px(12.0))
                                .py(px(8.0))
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .bg(palette.card.opacity(0.4))
                                .text_color(palette.muted_foreground)
                                .child(kit::avatar(palette, &who, 16.0))
                                .child(
                                    div()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(palette.foreground)
                                        .child(SharedString::from(who)),
                                )
                                .child(div().flex_1())
                                .child(SharedString::from(relative_time(
                                    &comment.created_at,
                                    &self.i18n,
                                ))),
                        )
                        .child(
                            div()
                                .w_full()
                                .px(px(12.0))
                                .py(px(8.0))
                                .flex()
                                .flex_col()
                                .gap(px(8.0))
                                .child(body)
                                .children(reactions),
                        ),
                );
            } else if let Prepared::Event {
                who,
                sentence,
                when,
            } = item
            {
                column = column.child(
                    text_xs(div())
                        .w_full()
                        .px(px(4.0))
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .text_color(palette.muted_foreground)
                        .child(icon("circle-dot", 12.0, palette.muted_foreground))
                        .child(
                            div()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(palette.foreground)
                                .child(SharedString::from(who)),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .child(SharedString::from(sentence)),
                        )
                        .child(div().flex_1())
                        .child(SharedString::from(when)),
                );
            }
        }
        column.into_any_element()
    }

    fn render_issue_composer(
        &mut self,
        palette: &AppPalette,
        detail: &IssueDetail,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.pages.issues.comment.is_none() {
            let field = self.page_area("Leave a comment", window, cx, |this, event, _, cx| {
                if let InputEvent::PressEnter {
                    secondary: true, ..
                } = event
                {
                    this.submit_issue_comment(cx);
                }
            });
            self.pages.issues.comment = Some(field);
        }
        let field = self.pages.issues.comment.as_ref().expect("a field");
        let empty = field.input.read(cx).value().trim().is_empty();
        let posting = self.pages.issues.commenting;
        let _ = detail;
        div()
            .flex_none()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .border_t_1()
            .border_color(palette.border)
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .w_full()
                    .px(px(10.0))
                    .py(px(6.0))
                    .rounded(px(tokens::RADIUS_LG))
                    .border_1()
                    .border_color(palette.input)
                    .bg(palette.card.opacity(0.4))
                    .child(Textarea::new(&field.input).appearance(false).xsmall()),
            )
            .child(
                div().flex().justify_end().child(
                    kit::action(
                        palette,
                        "issue-comment-post",
                        Some("send"),
                        if posting {
                            self.text("Posting comment")
                        } else {
                            self.text("Comment")
                        },
                        Tone::Primary,
                        !empty && !posting,
                    )
                    .when(!empty && !posting, |d| {
                        d.on_click(cx.listener(|this, _, _, cx| this.submit_issue_comment(cx)))
                    }),
                ),
            )
            .into_any_element()
    }

    fn submit_issue_comment(&mut self, cx: &mut Context<Self>) {
        let s = &self.pages.issues;
        let (Some(field), Load::Ready(detail)) = (s.comment.as_ref(), &s.detail) else {
            return;
        };
        let body = field.input.read(cx).value().to_string();
        if body.trim().is_empty() || s.commenting {
            return;
        }
        let entry = s.selected.clone();
        let mut payload = detail.reference();
        payload
            .as_object_mut()
            .expect("an object")
            .insert("body".into(), body.into());
        self.pages.issues.commenting = true;
        let failed = self.i18n.tr("The comment could not be posted").to_owned();
        cx.notify();
        self.ask::<Value, _>(cx, "issues.comment", payload, move |app, result, cx| {
            app.pages.issues.commenting = false;
            match result {
                Ok(_) => {
                    // A new field takes the form's place, empty.
                    app.pages.issues.comment = None;
                    app.pages.issues.notice = None;
                    if let Some(entry) = entry {
                        app.read_issue(entry, true, cx);
                    }
                    app.load_issues(false, false, cx);
                }
                Err(error) => {
                    app.pages.issues.notice =
                        Some((true, format!("{failed}: {}", readable_error(&error))));
                }
            }
        });
    }

    fn set_issue_state(&mut self, reference: Value, state: String, cx: &mut Context<Self>) {
        let mut payload = reference;
        payload
            .as_object_mut()
            .expect("an object")
            .insert("state".into(), state.into());
        let failed = self.i18n.tr("The state could not be changed").to_owned();
        self.write_issue("issues.setState", payload, failed, cx);
    }

    fn save_issue_title(&mut self, reference: Value, title: String, cx: &mut Context<Self>) {
        let current = match &self.pages.issues.detail {
            Load::Ready(d) => d.title.clone(),
            _ => return,
        };
        self.pages.issues.title_edit = None;
        if title.is_empty() || title == current {
            cx.notify();
            return;
        }
        let mut payload = reference;
        payload
            .as_object_mut()
            .expect("an object")
            .insert("title".into(), title.into());
        let failed = self.i18n.tr("The issue could not be updated").to_owned();
        self.write_issue("issues.update", payload, failed, cx);
    }

    fn save_issue_body(&mut self, reference: Value, body: String, cx: &mut Context<Self>) {
        self.pages.issues.body_edit = None;
        let mut payload = reference;
        payload
            .as_object_mut()
            .expect("an object")
            .insert("body".into(), body.into());
        let failed = self.i18n.tr("The issue could not be updated").to_owned();
        self.write_issue("issues.update", payload, failed, cx);
    }

    fn react_to_issue(
        &mut self,
        reference: Value,
        subject: Option<String>,
        content: &'static str,
        reacted: bool,
        cx: &mut Context<Self>,
    ) {
        let mut payload = reference;
        let map = payload.as_object_mut().expect("an object");
        map.insert("content".into(), content.into());
        map.insert("reacted".into(), reacted.into());
        if let Some(subject) = subject {
            map.insert("subjectId".into(), subject.into());
        }
        let failed = self.i18n.tr("The reaction could not be saved").to_owned();
        self.write_issue("issues.react", payload, failed, cx);
    }

    /// One write, then the issue and the list are read again.
    fn write_issue(
        &mut self,
        method: &'static str,
        payload: Value,
        failed: String,
        cx: &mut Context<Self>,
    ) {
        let Some(entry) = self.pages.issues.selected.clone() else {
            return;
        };
        if self.pages.issues.acting {
            return;
        }
        self.pages.issues.acting = true;
        self.pages.issues.notice = None;
        cx.notify();
        self.ask::<Value, _>(cx, method, payload, move |app, result, cx| {
            app.pages.issues.acting = false;
            match result {
                Ok(_) => {
                    app.read_issue(entry, true, cx);
                    app.load_issues(false, false, cx);
                }
                Err(error) => {
                    app.pages.issues.notice =
                        Some((true, format!("{failed}: {}", readable_error(&error))));
                }
            }
        });
    }

    fn load_older_comments(
        &mut self,
        reference: Value,
        cursor: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let Some(cursor) = cursor else { return };
        let mut payload = reference;
        payload
            .as_object_mut()
            .expect("an object")
            .insert("cursor".into(), cursor.into());
        self.pages.issues.loading_older = true;
        cx.notify();
        let failed = self.i18n.tr("Older comments could not be read").to_owned();
        self.ask::<Value, _>(cx, "issues.comments", payload, move |app, result, _| {
            let s = &mut app.pages.issues;
            s.loading_older = false;
            match result {
                Ok(page) => {
                    let older: Vec<IssueComment> =
                        serde_json::from_value(page["comments"].clone()).unwrap_or_default();
                    // Older pages join in front, each comment once.
                    let known: Vec<String> = s.older.iter().map(|c| c.id.clone()).collect();
                    let mut joined: Vec<IssueComment> = older
                        .into_iter()
                        .filter(|c| !known.contains(&c.id))
                        .collect();
                    joined.extend(std::mem::take(&mut s.older));
                    s.older = joined;
                    s.older_cursor = page["nextCursor"].as_str().map(str::to_owned);
                }
                Err(error) => {
                    s.notice = Some((true, format!("{failed}: {}", readable_error(&error))))
                }
            }
        });
    }
}

/// The glyph color of a state: open, closed as done (violet) or not planned (muted).
fn state_tone(palette: &AppPalette, state: &super::issue_data::IssueState) -> gpui_kit::Hsla {
    if state.category == "open" {
        palette.success
    } else if state_icon(state) == "circle-slash" {
        palette.muted_foreground
    } else {
        merged_color(palette)
    }
}
