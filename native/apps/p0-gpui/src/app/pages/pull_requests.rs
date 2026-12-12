//! `/pull-requests`: the list of pull requests the viewer opened or was asked to review, across
//! every project's host (`PullRequestsPage`, `PullRequestsColumn`, `PullRequestRow`), with the
//! selected one beside it (`pr_detail.rs`).

use std::time::{Duration, Instant};

use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, px,
};
use p0_theme as tokens;
use serde_json::{Value, json};

use super::kit::{self, Load, Tone};
use super::pr_data::{
    Activity, Detail, Entry, Filters, Group, Involvement, ListData, ListResult, Sort, StateFilter,
    arrange, entry_key, flat, partition,
};
use super::{AreaField, Field, readable_error};
use crate::app::P0App;
use crate::app::sidebar::relative_time;
use crate::settings::ui::{self, icon, text_sm, text_xs};
use crate::theme::AppPalette;

/// How long a list stays as it was read before opening the page reads it again.
const STALE_AFTER: Duration = Duration::from_secs(30);
const FIRST_PAGE: u64 = 50;
const MAX_PAGE: u64 = 500;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Selection {
    pub project_id: String,
    pub host: String,
    pub repository: String,
    pub number: u64,
}

impl Selection {
    pub fn of(entry: &Entry) -> Self {
        Self {
            project_id: entry.project_id.clone(),
            host: entry.host.clone(),
            repository: entry.repository.clone(),
            number: entry.number,
        }
    }

    /// `PullRequestRef`.
    pub fn wire(&self) -> Value {
        json!({
            "projectId": self.project_id,
            "host": self.host,
            "repository": self.repository,
            "number": self.number,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Tab {
    #[default]
    Summary,
    Timeline,
}

pub(super) struct State {
    pub list: Load<ListData>,
    /// The groups as the sort and filters arrange them.
    pub shown: Vec<Group>,
    pub list_error: Option<String>,
    pub refreshing: bool,
    pub loading_more: bool,
    pub read_at: Option<Instant>,
    /// The list and the open pull request are read on their own, so each drops only its own
    /// stale answers.
    pub list_generation: u64,
    pub detail_generation: u64,
    pub page_size: u64,
    pub state: StateFilter,
    pub involvement: Involvement,
    pub sort: Sort,
    pub host: Option<String>,
    pub filters: Filters,
    pub query: String,
    pub search: Option<Field>,
    pub selected: Option<Selection>,
    pub detail: Load<Box<Detail>>,
    pub activity: Load<Box<Activity>>,
    pub tab: Tab,
    pub comment: Option<AreaField>,
    pub commenting: bool,
    /// The threads that link the open pull request: id and title.
    pub linked_threads: Vec<(String, String)>,
    /// A checkout for a new thread is under way.
    pub starting: bool,
    /// Host actions under way, each with the pull request it was pressed on.
    pub acting: Vec<(Selection, &'static str)>,
    /// An action that asks to be pressed twice, as the web's inline confirm does.
    pub armed: Option<&'static str>,
    pub merge_method: Option<String>,
    /// What the last action said: whether it failed, and the sentence.
    pub notice: Option<(bool, String)>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            list: Load::Idle,
            shown: Vec::new(),
            list_error: None,
            refreshing: false,
            loading_more: false,
            read_at: None,
            list_generation: 0,
            detail_generation: 0,
            page_size: FIRST_PAGE,
            state: StateFilter::Open,
            involvement: Involvement::All,
            sort: Sort::Ready,
            host: None,
            filters: Filters::default(),
            query: String::new(),
            search: None,
            selected: None,
            detail: Load::Idle,
            activity: Load::Idle,
            tab: Tab::Summary,
            comment: None,
            commenting: false,
            linked_threads: Vec::new(),
            starting: false,
            acting: Vec::new(),
            armed: None,
            merge_method: None,
            notice: None,
        }
    }
}

impl State {
    /// The action under way on the open pull request.
    pub(super) fn acting_here(&self) -> Option<&'static str> {
        self.acting
            .iter()
            .find(|(on, _)| Some(on) == self.selected.as_ref())
            .map(|(_, action)| *action)
    }

    /// Marks `action` under way on `on`; false while that pull request already has one.
    pub(super) fn begin_action(&mut self, on: &Selection, action: &'static str) -> bool {
        if self.acting.iter().any(|(busy, _)| busy == on) {
            return false;
        }
        self.acting.push((on.clone(), action));
        true
    }

    /// Ends the action on `on`; true while it is still the open pull request.
    pub(super) fn finish_action(&mut self, on: &Selection) -> bool {
        self.acting.retain(|(busy, _)| busy != on);
        self.selected.as_ref() == Some(on)
    }
}

/// The merged violet of the web's `text-violet-*` for a merged pull request.
pub(super) fn merged_color(palette: &AppPalette) -> gpui_kit::Hsla {
    if palette.dark {
        gpui_kit::rgb(0xc4b5fd).into()
    } else {
        gpui_kit::rgb(0x7c3aed).into()
    }
}

/// `PULL_REQUEST_STATE_PRESENTATION`: icon, English label and color.
pub(super) fn state_look(
    palette: &AppPalette,
    state: &str,
    is_draft: bool,
) -> (&'static str, &'static str, gpui_kit::Hsla) {
    match state {
        "merged" => ("git-merge", "Merged", merged_color(palette)),
        "closed" => ("git-pull-request-closed", "Closed", palette.error),
        _ if is_draft => ("git-pull-request-draft", "Draft", palette.muted_foreground),
        _ => ("git-pull-request", "Open", palette.success),
    }
}

pub(super) fn provider_name(kind: &str) -> String {
    match kind {
        "github" => "GitHub".to_owned(),
        "gitlab" => "GitLab".to_owned(),
        "forgejo" => "Forgejo".to_owned(),
        "gitea" => "Gitea".to_owned(),
        "azure-devops" => "Azure DevOps".to_owned(),
        "bitbucket" => "Bitbucket".to_owned(),
        other => other.to_owned(),
    }
}

impl P0App {
    pub(super) fn enter_pull_requests(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.pages.pull_requests.search.is_none() {
            let field = self.page_field(
                "Search pull requests, or label:bug",
                window,
                cx,
                |this, event, _, cx| {
                    if matches!(
                        event,
                        gpui_kit::component::input::InputEvent::PressEnter { .. }
                    ) {
                        let text = this
                            .pages
                            .pull_requests
                            .search
                            .as_ref()
                            .map(|f| f.input.read(cx).value().trim().to_owned())
                            .unwrap_or_default();
                        if text != this.pages.pull_requests.query {
                            this.pages.pull_requests.query = text;
                            this.pages.pull_requests.page_size = FIRST_PAGE;
                            this.load_pull_requests(false, cx);
                        }
                    }
                },
            );
            self.pages.pull_requests.search = Some(field);
        }
        let stale = self
            .pages
            .pull_requests
            .read_at
            .is_none_or(|at| at.elapsed() >= STALE_AFTER);
        if self.server_capability("pullRequests")
            && stale
            && !self.pages.pull_requests.list.is_loading()
        {
            self.load_pull_requests(false, cx);
        }
    }

    /// Reads the list again. `refresh` first tells the server to drop what it holds (the web's
    /// refresh button).
    pub(super) fn load_pull_requests(&mut self, refresh: bool, cx: &mut Context<Self>) {
        let s = &mut self.pages.pull_requests;
        s.list_generation += 1;
        let generation = s.list_generation;
        s.refreshing = refresh;
        if !matches!(s.list, Load::Ready(_)) {
            s.list = Load::Loading;
        }
        let partitioned = s.involvement == Involvement::All && s.query.is_empty();
        let request = |involvement: &str| {
            let mut payload = json!({
                "state": s.state.wire(),
                "involvement": involvement,
                "limit": s.page_size,
            });
            let map = payload.as_object_mut().expect("an object");
            if !s.filters.is_empty() {
                map.insert("filters".into(), s.filters.wire());
            }
            if let Some(host) = &s.host {
                map.insert("host".into(), host.clone().into());
            }
            if !s.query.is_empty() {
                map.insert("query".into(), s.query.clone().into());
            }
            payload
        };
        let asked = if partitioned {
            vec![request("authored"), request("reviewing")]
        } else {
            vec![request(s.involvement.wire())]
        };
        let bridge = self.bridge.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            if refresh {
                let _ = bridge
                    .query_local::<_, Value>("pullRequests.invalidate", json!({}))
                    .await;
            }
            let pending: Vec<_> = asked
                .into_iter()
                .map(|payload| bridge.query_local::<_, ListResult>("pullRequests.list", payload))
                .collect();
            let mut answers = Vec::new();
            for fetch in pending {
                answers.push(fetch.await);
            }
            this.update(cx, |app, cx| {
                app.finish_pull_request_list(generation, partitioned, answers, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn finish_pull_request_list(
        &mut self,
        generation: u64,
        partitioned: bool,
        answers: Vec<Result<ListResult, String>>,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.pages.pull_requests;
        if s.list_generation != generation {
            return;
        }
        s.refreshing = false;
        s.loading_more = false;
        let mut results = Vec::new();
        let mut failure = None;
        for answer in answers {
            match answer {
                Ok(result) => results.push(result),
                Err(error) => failure = Some(readable_error(&error)),
            }
        }
        if results.is_empty() {
            let message = failure.unwrap_or_default();
            match &s.list {
                // What was read before stays up, with the failure above it.
                Load::Ready(_) => s.list_error = Some(message),
                _ => s.list = Load::Failed(message),
            }
            return;
        }
        s.list_error = failure;
        s.read_at = Some(Instant::now());
        let mut data = ListData::default();
        let mut lists = results.into_iter();
        let first = lists.next().expect("one result");
        data.providers = first.providers.clone();
        data.viewers = first.viewers.clone();
        data.errors = first.errors.clone();
        data.truncated = first.truncated;
        let second = lists.next();
        data.groups = if partitioned {
            let authored = first.entries;
            let reviewing = second.map(|r| r.entries).unwrap_or_default();
            if let Some(r) = lists.next() {
                data.errors.extend(r.errors);
            }
            partition(authored, reviewing)
        } else {
            flat(first.entries)
        };
        // GitHub's listing carries no line counts; they are asked for apart, as the web does, so
        // the rows are not held back by them.
        let refs: Vec<Value> = data
            .groups
            .iter()
            .flat_map(|g| g.entries.iter())
            .filter(|e| e.additions + e.deletions == 0)
            .take(500)
            .map(|e| Selection::of(e).wire())
            .collect();
        s.list = Load::Ready(data);
        self.rearrange_pull_requests();
        if !refs.is_empty() {
            self.ask::<Value, _>(
                cx,
                "pullRequests.listStats",
                json!({ "refs": refs }),
                move |app, result, _| {
                    let s = &mut app.pages.pull_requests;
                    if s.list_generation != generation {
                        return;
                    }
                    let Ok(result) = result else { return };
                    let stats = result["stats"].as_array().cloned().unwrap_or_default();
                    if let Load::Ready(data) = &mut s.list {
                        for stat in &stats {
                            for group in &mut data.groups {
                                for entry in &mut group.entries {
                                    if entry.project_id == stat["projectId"].as_str().unwrap_or("")
                                        && entry.repository
                                            == stat["repository"].as_str().unwrap_or("")
                                        && entry.number == stat["number"].as_u64().unwrap_or(0)
                                    {
                                        entry.additions = stat["additions"].as_u64().unwrap_or(0);
                                        entry.deletions = stat["deletions"].as_u64().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    app.rearrange_pull_requests();
                },
            );
        }
        // The open pull request is read again with the list, so it does not outlive what changed.
        if let Some(selected) = self.pages.pull_requests.selected.clone()
            && matches!(self.pages.pull_requests.detail, Load::Idle)
        {
            self.read_pull_request(selected, cx);
        }
    }

    /// Sorts and filters what the list holds.
    pub(super) fn rearrange_pull_requests(&mut self) {
        let s = &mut self.pages.pull_requests;
        s.shown = match &s.list {
            Load::Ready(data) => {
                arrange(data.groups.clone(), &s.filters, s.sort, !s.query.is_empty())
            }
            _ => Vec::new(),
        };
    }

    pub(super) fn select_pull_request(&mut self, selection: Selection, cx: &mut Context<Self>) {
        if self.pages.pull_requests.selected.as_ref() == Some(&selection) {
            return;
        }
        self.read_pull_request(selection, cx);
        cx.notify();
    }

    pub(super) fn close_pull_request(&mut self, cx: &mut Context<Self>) {
        let s = &mut self.pages.pull_requests;
        s.selected = None;
        s.detail = Load::Idle;
        s.activity = Load::Idle;
        s.notice = None;
        s.armed = None;
        s.detail_generation += 1;
        cx.notify();
    }

    /// Reads the detail and the activity of one pull request.
    pub(super) fn read_pull_request(&mut self, selection: Selection, cx: &mut Context<Self>) {
        let s = &mut self.pages.pull_requests;
        let same = s.selected.as_ref() == Some(&selection);
        s.selected = Some(selection.clone());
        s.detail_generation += 1;
        let generation = s.detail_generation;
        if !same {
            s.detail = Load::Loading;
            s.activity = Load::Loading;
            s.tab = Tab::Summary;
            s.notice = None;
            s.armed = None;
            s.merge_method = None;
        }
        if !same {
            s.linked_threads.clear();
        }
        let bridge = self.bridge.clone();
        let payload = selection.wire();
        let linked = bridge.query_local::<_, Value>("pullRequests.linkedThreads", payload.clone());
        cx.spawn(async move |this, cx| {
            let detail = bridge.query_local::<_, Detail>("pullRequests.detail", payload.clone());
            let activity = bridge.query_local::<_, Activity>("pullRequests.activity", payload);
            let detail = detail.await;
            let activity = activity.await;
            let linked = linked.await;
            this.update(cx, |app, cx| {
                let s = &mut app.pages.pull_requests;
                if s.detail_generation != generation {
                    return;
                }
                s.linked_threads = linked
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
                s.detail = match detail {
                    Ok(d) => Load::Ready(Box::new(d)),
                    Err(e) => Load::Failed(readable_error(&e)),
                };
                s.activity = match activity {
                    Ok(a) => Load::Ready(Box::new(a)),
                    Err(e) => Load::Failed(readable_error(&e)),
                };
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn render_pull_requests(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Option<AnyElement>, AnyElement) {
        let refreshing = self.pages.pull_requests.refreshing;
        let refresh = ui::refresh_button(
            palette,
            "pr-refresh",
            self.text("Refresh pull requests"),
            refreshing,
        )
        .on_click(cx.listener(|this, _, _, cx| {
            if !this.pages.pull_requests.refreshing {
                this.load_pull_requests(true, cx)
            }
        }));
        let controls = Some(refresh.into_any_element());

        let main = f32::from(window.viewport_size().width) - self.sidebar_width();
        let selected = self.pages.pull_requests.selected.is_some();
        let narrow = main < 760.0;
        let list = self.render_pr_list_column(palette, cx);
        let body = if !self.server_capability("pullRequests") {
            kit::empty_state(
                palette,
                "git-pull-request",
                self.text("Pull requests unavailable"),
                Some(self.text("Update your p0code servers to browse pull requests.")),
                Vec::new(),
            )
        } else if selected && narrow {
            self.render_pr_detail(palette, window, cx)
        } else if selected {
            let panel_width = (main * 0.5).clamp(420.0, 680.0);
            div()
                .size_full()
                .flex()
                .child(list)
                .child(
                    div()
                        .flex_none()
                        .w(px(panel_width))
                        .h_full()
                        .border_l_1()
                        .border_color(palette.border)
                        .child(self.render_pr_detail(palette, window, cx)),
                )
                .into_any_element()
        } else {
            list
        };
        (controls, body)
    }

    fn render_pr_list_column(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let s = &self.pages.pull_requests;
        let search = s
            .search
            .as_ref()
            .map(|field| kit::search_field(palette, &field.input, 160.0));
        let view = cx.entity();

        let sort = {
            let view = view.clone();
            let options = Sort::ALL
                .iter()
                .map(|(value, label)| (*value, self.text(label)))
                .collect();
            ui::select(
                palette,
                "pr-sort",
                168.0,
                options,
                &s.sort,
                move |value, _, cx| {
                    let value = *value;
                    view.update(cx, |this, cx| {
                        this.pages.pull_requests.sort = value;
                        this.rearrange_pull_requests();
                        cx.notify();
                    })
                },
            )
        };
        let state = {
            let view = view.clone();
            let options = [
                (StateFilter::All, "All"),
                (StateFilter::Open, "Open"),
                (StateFilter::Closed, "Closed"),
                (StateFilter::Merged, "Merged"),
            ]
            .map(|(v, l)| (v, self.text(l)))
            .to_vec();
            ui::select(
                palette,
                "pr-state",
                104.0,
                options,
                &s.state,
                move |value, _, cx| {
                    let value = *value;
                    view.update(cx, |this, cx| {
                        this.pages.pull_requests.state = value;
                        this.pages.pull_requests.page_size = FIRST_PAGE;
                        this.load_pull_requests(false, cx);
                    })
                },
            )
        };
        let involvement = {
            let view = view.clone();
            let options = [
                (Involvement::All, "All"),
                (Involvement::Reviewing, "Reviewing"),
                (Involvement::Authored, "Authored"),
            ]
            .map(|(v, l)| (v, self.text(l)))
            .to_vec();
            ui::select(
                palette,
                "pr-involvement",
                120.0,
                options,
                &s.involvement,
                move |value, _, cx| {
                    let value = *value;
                    view.update(cx, |this, cx| {
                        this.pages.pull_requests.involvement = value;
                        this.pages.pull_requests.page_size = FIRST_PAGE;
                        this.load_pull_requests(false, cx);
                    })
                },
            )
        };
        let filters = self.render_pr_filters(palette, cx);
        let host = self.render_pr_host_filter(palette, cx);

        let toolbar = div()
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
            .child(state)
            .child(involvement)
            .child(sort)
            .child(filters)
            .children(host);

        let body = self.render_pr_rows(palette, cx);
        div()
            .id("pr-list")
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(toolbar)
            .child(
                div()
                    .id("pr-list-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px(px(8.0))
                    .pb(px(16.0))
                    .child(body),
            )
            .into_any_element()
    }

    /// Draft, review and checks, which the web keeps in its Filters menu.
    fn render_pr_filters(&self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let view = cx.entity();
        let s = &self.pages.pull_requests;
        let mut row = div().flex().items_center().gap(px(8.0));
        let make = |id: &'static str,
                    width: f32,
                    choices: Vec<(Option<&'static str>, String)>,
                    current: Option<&'static str>,
                    set: fn(&mut Filters, Option<&'static str>)| {
            let view = view.clone();
            let options = choices
                .into_iter()
                .map(|(v, l)| (v, SharedString::from(l)))
                .collect();
            ui::select(
                palette,
                id,
                width,
                options,
                &current,
                move |value, _, cx| {
                    let value = *value;
                    view.update(cx, |this, cx| {
                        set(&mut this.pages.pull_requests.filters, value);
                        this.pages.pull_requests.page_size = FIRST_PAGE;
                        this.load_pull_requests(false, cx);
                    })
                },
            )
        };
        let t = |english: &str| self.i18n.tr(english).to_owned();
        row = row
            .child(make(
                "pr-draft",
                132.0,
                vec![
                    (None, t("Draft")),
                    (Some("only"), t("Drafts only")),
                    (Some("hide"), t("Hide drafts")),
                ],
                s.filters.draft,
                |f, v| f.draft = v,
            ))
            .child(make(
                "pr-review",
                148.0,
                vec![
                    (None, t("Review")),
                    (Some("approved"), t("Approved")),
                    (Some("changes-requested"), t("Changes requested")),
                    (Some("review-required"), t("Awaiting review")),
                    (Some("none"), t("No review")),
                ],
                s.filters.review,
                |f, v| f.review = v,
            ))
            .child(make(
                "pr-checks",
                124.0,
                vec![
                    (None, t("Checks")),
                    (Some("passing"), t("Passing")),
                    (Some("failing"), t("Failing")),
                ],
                s.filters.checks,
                |f, v| f.checks = v,
            ));
        row.into_any_element()
    }

    /// "Filter by provider": only when more than one host answered.
    fn render_pr_host_filter(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let s = &self.pages.pull_requests;
        let data = s.list.ready()?;
        if data.providers.len() < 2 {
            return None;
        }
        let view = cx.entity();
        let mut options: Vec<(Option<String>, SharedString)> = vec![(None, self.text("All"))];
        for provider in &data.providers {
            options.push((
                Some(provider.host.clone()),
                SharedString::from(format!(
                    "{} ({})",
                    provider.host,
                    provider_name(&provider.kind)
                )),
            ));
        }
        Some(ui::select(
            palette,
            "pr-host",
            176.0,
            options,
            &s.host,
            move |value, _, cx| {
                let value = value.clone();
                view.update(cx, |this, cx| {
                    this.pages.pull_requests.host = value;
                    this.pages.pull_requests.page_size = FIRST_PAGE;
                    this.load_pull_requests(false, cx);
                })
            },
        ))
    }

    fn render_pr_rows(&mut self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let s = &self.pages.pull_requests;
        match &s.list {
            Load::Idle | Load::Loading => {
                return kit::ghost_rows(palette, 7, Some(self.text("Loading pull requests…")));
            }
            Load::Failed(error) => {
                let retry = kit::action(
                    palette,
                    "pr-retry",
                    Some("refresh-cw"),
                    self.text("Retry"),
                    Tone::Outline,
                    true,
                )
                .on_click(cx.listener(|this, _, _, cx| this.load_pull_requests(true, cx)));
                return kit::empty_state(
                    palette,
                    "git-pull-request",
                    self.text("Could not load pull requests"),
                    Some(SharedString::from(error.clone())),
                    vec![retry.into_any_element()],
                );
            }
            Load::Ready(_) => {}
        }
        let data = s.list.ready().expect("ready");
        let mut column = div().w_full().flex().flex_col().gap(px(12.0));
        if let Some(error) = &s.list_error {
            let text = self.i18n.tr_format(
                "{error} Showing the last pull requests loaded.",
                &[("error", error)],
            );
            column = column.child(
                kit::banner(palette, palette.warning, palette.warning_surface)
                    .child(SharedString::from(text))
                    .child(
                        kit::action(
                            palette,
                            "pr-banner-retry",
                            None,
                            self.text("Retry"),
                            Tone::Outline,
                            true,
                        )
                        .on_click(cx.listener(|this, _, _, cx| this.load_pull_requests(true, cx))),
                    ),
            );
        }
        for error in &data.errors {
            column = column.child(
                kit::banner(palette, palette.error, palette.error_surface).child(
                    SharedString::from(format!("{}: {}", error.project_title, error.message)),
                ),
            );
        }
        if s.shown.is_empty() {
            column = column.child(self.render_pr_empty(palette, cx));
            return column.into_any_element();
        }
        let shown: Vec<Group> = s.shown.clone();
        let selected = s.selected.clone();
        let show_provider = data.providers.len() > 1;
        for (gix, group) in shown.iter().enumerate() {
            let mut block = div().w_full().flex().flex_col().gap(px(2.0));
            if !group.label.is_empty() {
                block = block.child(kit::group_header(
                    palette,
                    group.icon,
                    self.text(group.label),
                    group.entries.len(),
                ));
            }
            for (ix, entry) in group.entries.iter().enumerate() {
                let is_selected = selected.as_ref() == Some(&Selection::of(entry));
                block = block.child(self.render_pr_row(
                    palette,
                    format!("pr-row-{gix}-{ix}-{}", entry_key(entry).len()),
                    entry,
                    is_selected,
                    show_provider,
                    cx,
                ));
            }
            column = column.child(block);
        }
        if data.truncated {
            let more = if s.loading_more {
                text_xs(div())
                    .py(px(12.0))
                    .text_color(palette.muted_foreground)
                    .child(self.text("Loading more"))
                    .into_any_element()
            } else if s.page_size < MAX_PAGE {
                kit::action(
                    palette,
                    "pr-more",
                    None,
                    self.text("Load more pull requests"),
                    Tone::Outline,
                    true,
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    let s = &mut this.pages.pull_requests;
                    s.page_size = (s.page_size * 2).min(MAX_PAGE);
                    s.loading_more = true;
                    this.load_pull_requests(false, cx);
                }))
                .into_any_element()
            } else {
                text_xs(div())
                    .py(px(12.0))
                    .text_color(palette.muted_foreground)
                    .child(self.text("Narrow your search to find more pull requests."))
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

    fn render_pr_empty(&self, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let s = &self.pages.pull_requests;
        if self.shell.projects.is_empty() {
            return kit::empty_state(
                palette,
                "git-pull-request",
                self.text("No projects in this workspace"),
                Some(
                    self.text(
                        "Add a project, and the pull requests from its repository appear here.",
                    ),
                ),
                Vec::new(),
            );
        }
        let refreshing = s.refreshing;
        let check = kit::action(
            palette,
            "pr-check-again",
            Some("refresh-cw"),
            if refreshing {
                self.text("Checking...")
            } else {
                self.text("Check again")
            },
            Tone::Outline,
            !refreshing,
        )
        .on_click(cx.listener(|this, _, _, cx| this.load_pull_requests(true, cx)))
        .into_any_element();
        if !s.query.is_empty() {
            let shown: String = s.query.chars().take(48).collect();
            let clear = kit::action(
                palette,
                "pr-clear-search",
                Some("search"),
                self.text("Clear search"),
                Tone::Outline,
                true,
            )
            .on_click(cx.listener(|this, _, window, cx| {
                this.pages.pull_requests.query.clear();
                if let Some(field) = &this.pages.pull_requests.search {
                    field
                        .input
                        .update(cx, |input, cx| input.set_value("", window, cx));
                }
                this.load_pull_requests(false, cx);
            }))
            .into_any_element();
            return kit::empty_state(
                palette,
                "git-pull-request",
                SharedString::from(
                    self.i18n
                        .tr_format("Nothing matches “{query}”", &[("query", &shown)]),
                ),
                Some(self.text(
                    "The hosts were searched for it. Try fewer words, or search by number, author or branch.",
                )),
                vec![clear, check],
            );
        }
        let filtered = s.state != StateFilter::Open
            || s.involvement != Involvement::All
            || s.host.is_some()
            || !s.filters.is_empty();
        let (title, description) = if filtered {
            (
                "No pull requests match these filters",
                "Change the filters to see more.",
            )
        } else {
            (
                "No open pull requests",
                "Pull requests you open or are asked to review show up here.",
            )
        };
        kit::empty_state(
            palette,
            "git-pull-request",
            self.text(title),
            Some(self.text(description)),
            vec![check],
        )
    }

    fn render_pr_row(
        &self,
        palette: &AppPalette,
        id: String,
        entry: &Entry,
        selected: bool,
        show_provider: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (glyph, _, tone) = state_look(palette, &entry.state, entry.is_draft);
        let selection = Selection::of(entry);
        let login = entry
            .author
            .as_ref()
            .map_or("ghost".to_owned(), |a| a.login.clone());

        let mut signals = div().flex_none().flex().items_center().gap(px(4.0));
        if let Some(checks) = entry.checks_state.as_deref() {
            let (name, color) = match checks {
                "passing" => ("circle-check", palette.success),
                "failing" => ("circle-x", palette.error),
                _ => ("circle-dashed", palette.warning),
            };
            signals = signals.child(icon(name, 13.0, color));
        }
        if let Some(decision) = entry.review_decision.as_deref() {
            let (name, color) = match decision {
                "approved" => ("check", palette.success),
                "changes-requested" => ("message-square-warning", palette.error),
                _ => ("eye", palette.muted_foreground),
            };
            signals = signals.child(icon(name, 13.0, color));
        }
        if entry.mergeability == "conflicting" && entry.state == "open" {
            signals = signals.child(icon("triangle-alert", 13.0, palette.warning));
        }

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
        if show_provider {
            meta = meta.child(
                div()
                    .flex_none()
                    .child(SharedString::from(provider_name(&entry.provider))),
            );
        }
        meta = meta.child(
            div()
                .min_w_0()
                .truncate()
                .child(SharedString::from(entry.repository.clone())),
        );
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

        let lines = if entry.additions + entry.deletions > 0 {
            Some(
                text_xs(div())
                    .flex_none()
                    .flex()
                    .gap(px(4.0))
                    .font_family("monospace")
                    .child(
                        div()
                            .text_color(palette.success)
                            .child(SharedString::from(format!("+{}", entry.additions))),
                    )
                    .child(
                        div()
                            .text_color(palette.error)
                            .child(SharedString::from(format!("−{}", entry.deletions))),
                    ),
            )
        } else {
            None
        };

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
                cx.listener(move |this, _, _, cx| this.select_pull_request(selection.clone(), cx)),
            )
            .child(div().pt(px(2.0)).child(icon(glyph, 16.0, tone)))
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
                                    .child(SharedString::from(format!("#{}", entry.number))),
                            )
                            .child(
                                text_sm(div())
                                    .min_w_0()
                                    .truncate()
                                    .text_color(palette.foreground)
                                    .child(SharedString::from(entry.title.clone())),
                            )
                            .child(signals)
                            .child(div().flex_1())
                            .children(lines),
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
}

use gpui_kit::prelude::FluentBuilder as _;

#[cfg(test)]
mod tests {
    use super::*;

    fn pull_request(number: u64) -> Selection {
        Selection {
            project_id: "p".into(),
            host: "github.com".into(),
            repository: "o/r".into(),
            number,
        }
    }

    #[test]
    fn an_action_belongs_to_the_pull_request_it_was_pressed_on() {
        let (first, second) = (pull_request(1), pull_request(2));
        let mut state = State {
            selected: Some(first.clone()),
            ..State::default()
        };
        assert!(state.begin_action(&first, "merge"));
        assert!(!state.begin_action(&first, "merge"), "a double click");
        state.selected = Some(second.clone());
        assert_eq!(state.acting_here(), None);
        assert!(state.begin_action(&second, "close"));
        assert!(!state.finish_action(&first), "the user moved on");
        assert_eq!(state.acting_here(), Some("close"));
        assert!(state.finish_action(&second));
    }
}
