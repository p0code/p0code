//! The thread sidebar, laid out like the web app's (`components/Sidebar.tsx`,
//! `components/sidebar/SidebarThreadRow.tsx` card and slim rows, `SidebarChrome.tsx`): pinned
//! cards, active cards, then the Snoozed, Hidden and Settled shelves.

use p0_client::EnvKey;
use std::time::{Duration, Instant};

use chrono::{DateTime, Local, Utc};
use gpui_kit::base::motion::PresenceSample;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{ContextMenuExt as _, DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Anchor, AnyElement, Context, Div, Entity, FontWeight, Hsla, InteractiveElement as _,
    IntoElement, MouseButton, ParentElement as _, SharedString, Stateful,
    StatefulInteractiveElement as _, Styled as _, Window, div, px, rgb, svg,
};
use p0_i18n::{Catalog, Key};
use p0_protocol::{ProjectShell, ThreadShell, ThreadStatus};
use p0_theme as tokens;

use super::drag::{Marker, Over};
use super::inbox;
use super::list_motion::{self, ListMotion};
use super::notify::{self, Status};
use super::order_key;
use super::shelves::{self, Section};
use super::{P0App, PageKind, View, flow};
use crate::a11y::Named as _;
use crate::composer::provider_icon;
use crate::motion;
use crate::motion::Hint as _;
use crate::settings::SECTIONS;
use crate::theme::AppPalette;
use p0_client::ConnectionState;

mod remote;

pub(crate) const SIDEBAR_WIDTH: f32 = 256.0;
const ROW_HEIGHT: f32 = 78.0;
const SLIM_ROW_HEIGHT: f32 = 36.0;
const ICON: f32 = 16.0;
/// The web's `SETTLED_TAIL_INITIAL_COUNT` and `SETTLED_TAIL_PAGE_COUNT`.
pub(super) const SETTLED_INITIAL: usize = 10;
const SETTLED_PAGE: usize = 25;

fn icon(name: &str, size: f32, color: Hsla) -> impl IntoElement {
    svg()
        .path(SharedString::from(format!("icons/{name}.svg")))
        .flex_none()
        .size(px(size))
        .text_color(color)
}

/// A shelf row's id in list motion.
fn shelf_row_key(shelf: Section, thread_id: &str) -> String {
    format!("{shelf:?}:{thread_id}")
}

/// A row drawn where list motion has it: sliding to its place, or fading in.
fn moving_row(motion: &ListMotion, id: &str, now: Instant, row: impl IntoElement) -> AnyElement {
    let (offset, opacity) = (motion.offset(id, now), motion.opacity(id, now));
    if offset == 0.0 && opacity >= 1.0 {
        return row.into_any_element();
    }
    div()
        .flex_none()
        .relative()
        .top(px(offset))
        .opacity(opacity)
        .child(row)
        .into_any_element()
}

/// The web's `thread.settledOverride === "settled"`.
pub(super) fn is_settled(thread: &ThreadShell) -> bool {
    thread.settled_override.as_deref() == Some("settled")
}

/// The web's `hasUnseenCompletion`: a run finished since the thread was last looked at.
pub(super) fn has_unseen_completion(thread: &ThreadShell) -> bool {
    if matches!(
        thread.status,
        ThreadStatus::Interrupted | ThreadStatus::Cancelled
    ) {
        return false;
    }
    match (&thread.latest_run_completed_at, &thread.last_visited_at) {
        (Some(completed), Some(visited)) => completed > visited,
        _ => false,
    }
}

fn settled_timestamp(thread: &ThreadShell) -> &str {
    thread
        .settled_at
        .as_deref()
        .unwrap_or_else(|| thread.activity_timestamp())
}

/// One shelf's live threads in its order: soonest wake, latest hidden, latest settled.
fn shelf_threads(threads: &[ThreadShell], shelf: Section, now: DateTime<Utc>) -> Vec<&ThreadShell> {
    let mut out: Vec<&ThreadShell> = threads
        .iter()
        .filter(|t| flow::is_live(t) && shelves::section(t, now) == shelf)
        .collect();
    out.sort_by(|a, b| {
        match shelf {
            Section::Snoozed => a.snoozed_until.cmp(&b.snoozed_until),
            Section::Hidden => b.snoozed_at.cmp(&a.snoozed_at),
            _ => settled_timestamp(b).cmp(settled_timestamp(a)),
        }
        .then_with(|| a.id.cmp(&b.id))
    });
    out
}

/// The cards of the sidebar's main list and of its Working section.
struct Cards<'a> {
    /// The pinned block, then the rest of the inbox.
    main: Vec<&'a ThreadShell>,
    working: Vec<&'a ThreadShell>,
}

/// Splits live threads into the main list and the Working section, each in the web's order:
/// pinned by their saved order, the inbox by when each came back (or, without the Working
/// section, by its saved order, newest first), and working threads by the last message sent.
/// Project folders list the inbox by the last message sent, as the web's boring sidebar does.
fn split_cards<'a>(
    threads: impl Iterator<Item = &'a ThreadShell>,
    now: DateTime<Utc>,
    tracker: Option<&inbox::InboxTracker>,
    by_send: bool,
) -> Cards<'a> {
    let mut pinned = Vec::new();
    let mut active = Vec::new();
    let mut working = Vec::new();
    for thread in threads.filter(|t| flow::is_live(t)) {
        match shelves::section(thread, now) {
            Section::Pinned => pinned.push(thread),
            Section::Active if tracker.is_some_and(|t| t.is_working(thread)) => {
                working.push(thread)
            }
            Section::Active => active.push(thread),
            _ => {}
        }
    }
    shelves::sort_pinned(&mut pinned);
    match tracker {
        _ if by_send => inbox::sort_by_send(&mut active),
        Some(tracker) => tracker.sort_by_return(&mut active),
        None => order_key::sort_active_by_key(&mut active),
    }
    inbox::sort_by_send(&mut working);
    pinned.extend(active);
    Cards {
        main: pinned,
        working,
    }
}

impl P0App {
    /// Whether running threads fold into the Working section: the setting, and not in project
    /// folders, which already separate the work (the web's boring sidebar has none either).
    pub(super) fn working_shelf_on(&self) -> bool {
        self.prefs.sidebar_working_shelf_enabled && !self.group_by_project
    }

    /// Takes in the shells for the Working section, and arms the timer for the end of the next
    /// grace period.
    pub(super) fn observe_inbox(&mut self, cx: &mut Context<Self>) {
        if self.working_shelf_on() {
            self.inbox
                .observe(&self.shell.threads, Utc::now().timestamp_millis());
        } else {
            self.inbox = Default::default();
        }
        let next = self.inbox.next_deadline();
        if next == self.inbox_timer.as_ref().map(|(at, _)| *at) {
            return;
        }
        self.inbox_timer = next.map(|at| {
            let delay = Duration::from_millis((at - Utc::now().timestamp_millis()).max(0) as u64)
                + Duration::from_millis(50);
            let task = cx.spawn(async move |this, cx| {
                cx.background_executor().timer(delay).await;
                this.update(cx, |app, cx| {
                    app.inbox_timer = None;
                    app.observe_inbox(cx);
                    cx.notify();
                })
                .ok();
            });
            (at, task)
        });
    }

    fn cards<'a>(
        &self,
        threads: impl Iterator<Item = &'a ThreadShell>,
        now: DateTime<Utc>,
    ) -> Cards<'a> {
        split_cards(
            threads,
            now,
            self.working_shelf_on().then_some(&self.inbox),
            self.group_by_project,
        )
    }

    /// Threads of the main list in sidebar order.
    pub(super) fn active_threads(&self) -> Vec<&ThreadShell> {
        let now = Utc::now();
        if self.group_by_project {
            return self
                .groups_of(&EnvKey::Local)
                .into_iter()
                .flat_map(|group| {
                    self.cards(
                        self.shell
                            .threads
                            .iter()
                            .filter(|thread| group.contains(&thread.project_id)),
                        now,
                    )
                    .main
                })
                .collect();
        }
        self.cards(self.shell.threads.iter(), now).main
    }

    fn shelf_expanded(&self, shelf: Section) -> bool {
        match shelf {
            Section::Working => self.prefs.working_expanded,
            Section::Snoozed => self.prefs.snoozed_expanded,
            Section::Hidden => self.prefs.hidden_expanded,
            _ => self.prefs.settled_expanded,
        }
    }

    /// A shelf's rows on screen: all (Settled by pages) when expanded, else only the open thread.
    pub(super) fn shown_shelf(&self, shelf: Section) -> Vec<&ThreadShell> {
        let now = Utc::now();
        let threads = match shelf {
            Section::Working => self.cards(self.shell.threads.iter(), now).working,
            _ => shelf_threads(&self.shell.threads, shelf, now),
        };
        let open = self
            .selected_thread_id
            .as_deref()
            .filter(|_| self.selected_env.is_local());
        let expanded = self.shelf_expanded(shelf);
        let limit = match shelf {
            Section::Settled => self.settled_visible,
            _ => usize::MAX,
        };
        threads
            .into_iter()
            .enumerate()
            .filter(|(i, t)| expanded && *i < limit || open == Some(t.id.as_str()))
            .map(|(_, t)| t)
            .collect()
    }

    /// Where the card list puts each row, for list motion. A card is its 78px with 2px above and
    /// below; in project groups a 4px gap and a 32px header come before each group.
    pub(super) fn main_slots(&self) -> Vec<list_motion::Slot> {
        let now = Utc::now();
        let mut slots = Vec::new();
        let mut top = 0.0;
        let mut place = |thread: &ThreadShell, top: &mut f32| {
            slots.push(list_motion::Slot {
                id: thread.id.clone(),
                top: *top,
                height: ROW_HEIGHT + 4.0,
            });
            *top += ROW_HEIGHT + 4.0;
        };
        if self.group_by_project {
            for group in self.groups_of(&EnvKey::Local) {
                top += 4.0 + 32.0;
                for thread in self
                    .cards(
                        self.shell
                            .threads
                            .iter()
                            .filter(|thread| group.contains(&thread.project_id)),
                        now,
                    )
                    .main
                {
                    place(thread, &mut top);
                }
            }
        } else {
            for thread in self.cards(self.shell.threads.iter(), now).main {
                place(thread, &mut top);
            }
        }
        slots
    }

    /// The shelf rows, each keyed by its shelf: a thread that settles leaves one list and joins
    /// another.
    pub(super) fn shelf_slots(&self) -> Vec<list_motion::Slot> {
        let mut slots = Vec::new();
        let mut top = 0.0;
        for shelf in [
            Section::Working,
            Section::Snoozed,
            Section::Hidden,
            Section::Settled,
        ] {
            top += 32.0;
            // Working threads are cards, the other shelves' threads slim rows.
            let height = if shelf == Section::Working {
                ROW_HEIGHT + 4.0
            } else {
                SLIM_ROW_HEIGHT
            };
            for thread in self.shown_shelf(shelf) {
                slots.push(list_motion::Slot {
                    id: shelf_row_key(shelf, &thread.id),
                    top,
                    height,
                });
                top += height;
            }
        }
        slots
    }

    /// Every row in the order shown, which next and previous thread step through.
    pub(super) fn sidebar_threads(&self) -> Vec<&ThreadShell> {
        let mut threads = self.active_threads();
        for shelf in [
            Section::Working,
            Section::Snoozed,
            Section::Hidden,
            Section::Settled,
        ] {
            threads.extend(self.shown_shelf(shelf));
        }
        threads
    }

    pub(super) fn render_sidebar(
        &self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let dark = palette.dark;
        let frame = self.motion.now();
        let mut list = div()
            .relative()
            .flex()
            .flex_col()
            .min_h_full()
            .px(px(tokens::SIDEBAR_CONTENT_INSET))
            .pb(px(tokens::SIDEBAR_CONTENT_INSET));
        let threads = self.active_threads();
        if self.pinned_drop_zone_shown(cx) {
            list = list.child(self.render_pinned_drop_zone(palette, cx));
        }
        let now = Utc::now();
        let [snoozed_count, hidden_count, settled_count] =
            [Section::Snoozed, Section::Hidden, Section::Settled]
                .map(|shelf| shelf_threads(&self.shell.threads, shelf, now).len());
        let working_count = self.cards(self.shell.threads.iter(), now).working.len();
        let shelved = working_count + snoozed_count + hidden_count + settled_count;

        let drafts = self.sidebar_drafts(palette, cx);
        let has_drafts = !drafts.is_empty();
        list = list.children(drafts).when(has_drafts, |list| {
            list.child(div().my(px(6.0)).h(px(1.0)).bg(palette.sidebar_edge))
        });
        let no_projects = self.shell.projects.is_empty();
        if no_projects
            || threads.is_empty() && shelved == 0 && !self.group_by_project && !has_drafts
        {
            // `No threads found` is the web's answer to a search; an empty project list says so.
            let text = if no_projects {
                self.i18n.get(Key::NoProjectsYet)
            } else {
                self.i18n.tr("No threads yet")
            };
            list = list.child(
                div()
                    .pt(px(24.0))
                    .flex()
                    .justify_center()
                    .text_xs()
                    .text_color(palette.sidebar_muted_foreground.opacity(0.75))
                    .child(SharedString::from(text.to_owned())),
            );
            if no_projects && self.shell.synchronized {
                list = list.child(
                    div().pt(px(12.0)).flex().justify_center().child(
                        super::hero::action_button(
                            palette,
                            "sidebar-add-project",
                            Some("plus"),
                            self.i18n.tr("Add project").to_owned(),
                            false,
                        )
                        .on_click(
                            cx.listener(|this, _, window, cx| this.open_add_project(window, cx)),
                        ),
                    ),
                );
            }
        } else if self.group_by_project {
            for group in self.groups_of(&EnvKey::Local) {
                list = list.child(self.render_project_header(group.representative, palette, cx));
                let own = self
                    .shell
                    .threads
                    .iter()
                    .filter(|thread| group.contains(&thread.project_id));
                for thread in self.cards(own, now).main {
                    let row = self.render_thread_card(thread, palette, dark, false, window, cx);
                    list = list.child(moving_row(&self.motion.main, &thread.id, frame, row));
                }
            }
        } else {
            // Cards have one height, so those far out of sight are blanks of that height and
            // only the ones near the viewport are built.
            let shown = self.sidebar_drawn_range();
            let mut top = 0.0;
            for thread in threads {
                let row = if shown.contains(&top) {
                    self.render_thread_card(thread, palette, dark, false, window, cx)
                } else {
                    div().flex_none().h(px(ROW_HEIGHT + 4.0)).into_any_element()
                };
                top += ROW_HEIGHT + 4.0;
                list = list.child(moving_row(&self.motion.main, &thread.id, frame, row));
            }
        }

        // Rows that just left fade out where they stood.
        for (exit, top, opacity) in self.motion.main.leaving(frame) {
            if let Some(thread) = self.motion.ghosts.get(&exit.id) {
                list = list.child(
                    div()
                        .absolute()
                        .top(px(top))
                        .left(px(tokens::SIDEBAR_CONTENT_INSET))
                        .right(px(tokens::SIDEBAR_CONTENT_INSET))
                        .opacity(opacity)
                        .child(self.render_thread_card(thread, palette, dark, true, window, cx)),
                );
            }
        }

        // The shelves sit at the bottom of a short list, as on the web.
        if !no_projects && (shelved > 0 || !self.shell.threads.is_empty()) {
            list = list.child(div().flex_1());
            for (shelf, count) in [
                (Section::Working, working_count),
                (Section::Snoozed, snoozed_count),
                (Section::Hidden, hidden_count),
                (Section::Settled, settled_count),
            ] {
                // Only Settled keeps its header when empty.
                if count == 0 && shelf != Section::Settled {
                    continue;
                }
                list = list.child(self.render_shelf_header(shelf, count, palette, window, cx));
                for thread in self.shown_shelf(shelf) {
                    // Working threads are cards, as in the inbox they return to.
                    let row = if shelf == Section::Working {
                        self.render_thread_card(thread, palette, dark, false, window, cx)
                    } else {
                        self.render_shelf_row(thread, shelf, palette, window, cx)
                            .into_any_element()
                    };
                    let key = shelf_row_key(shelf, &thread.id);
                    list = list.child(moving_row(&self.motion.shelves, &key, frame, row));
                }
            }
            let more = settled_count.saturating_sub(self.settled_visible);
            if self.prefs.settled_expanded && more > 0 {
                list = list.child(self.render_show_more(more.min(SETTLED_PAGE), palette, cx));
            }
        }

        for section in self.render_remote_sections(palette, cx) {
            list = list.child(section);
        }

        div()
            .w(px(SIDEBAR_WIDTH))
            .flex_none()
            .h_full()
            .flex()
            .flex_col()
            .bg(palette.sidebar)
            .border_r_1()
            .border_color(palette.sidebar_edge)
            .child(self.render_sidebar_header(palette, window, cx))
            .child(self.render_sidebar_search(palette, cx))
            .children(self.render_connection_notice(palette, cx))
            .child(
                div().flex_1().min_h_0().child(
                    div()
                        .id("sidebar-scroll")
                        .track_scroll(&self.sidebar_scroll)
                        .size_full()
                        .overflow_y_scroll()
                        .child(list),
                ),
            )
            .child(self.render_sidebar_footer(palette, cx))
    }

    /// Which card tops, counted from the first card, are drawn. The margin covers what sits
    /// above the cards (drafts, the pin zone) and a fast scroll between frames.
    fn sidebar_drawn_range(&self) -> std::ops::Range<f32> {
        let viewport = f32::from(self.sidebar_scroll.bounds().size.height);
        let viewport = if viewport > 0.0 { viewport } else { 2000.0 };
        let scrolled = -f32::from(self.sidebar_scroll.offset().y);
        let margin = viewport + 600.0;
        (scrolled - margin)..(scrolled + viewport + margin)
    }

    /// Where a card is dropped to pin it while nothing is pinned yet (the web's pinned header).
    fn render_pinned_drop_zone(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let zone = Over::Marker(Marker::PinnedHeader);
        let over = self
            .thread_drag
            .as_ref()
            .is_some_and(|d| d.over.as_ref() == Some(&zone));
        let color = palette.sidebar_muted_foreground;
        let strip = div()
            .id("sidebar-pinned-zone")
            .flex_none()
            .h(px(32.0))
            .mx(px(2.0))
            .mb(px(4.0))
            .px(px(8.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(tokens::RADIUS_MD))
            .border_1()
            .border_color(if over {
                palette.primary
            } else {
                palette.sidebar_border
            })
            .when(over, |d| d.bg(palette.sidebar_row_active))
            .text_size(px(tokens::TEXT_XS.size))
            .text_color(color)
            .child(icon("pin", 12.0, color))
            .child(SharedString::from(self.i18n.tr("Pinned").to_owned()));
        self.drop_target(strip, zone, cx)
    }

    /// The 52px title row, which holds the window controls.
    fn render_sidebar_header(
        &self,
        palette: &AppPalette,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let row = div()
            .id("sidebar-header")
            .relative()
            .h(px(tokens::WORKSPACE_TOPBAR_HEIGHT))
            .flex_none()
            .child(self.render_titlebar_controls(palette, window, cx));
        self.drag_region(row, cx)
    }

    fn render_sidebar_search(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let icon_button = |id: &'static str, name: &'static str, active: bool, label: &str| {
            div()
                .id(id)
                .button_named(SharedString::from(self.i18n.tr(label).to_owned()))
                .size(px(tokens::WORKSPACE_TITLEBAR_CONTROL_SIZE))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(tokens::CONTROL_RADIUS))
                .cursor_pointer()
                .when(active, |d| d.bg(palette.sidebar_row_active))
                .hover(|s| s.bg(palette.sidebar_row_hover))
                .child(icon(name, ICON, palette.sidebar_icon))
        };
        div()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(4.0))
            .p(px(tokens::SIDEBAR_CONTENT_INSET))
            .child(
                div()
                    .id("sidebar-search")
                    .button_named(SharedString::from(self.i18n.tr("Search").to_owned()))
                    .flex_1()
                    .min_w_0()
                    .h(px(32.0))
                    .flex()
                    .items_center()
                    .gap(px(tokens::SIDEBAR_CONTROL_GAP))
                    .px(px(8.0))
                    .rounded(px(tokens::RADIUS_MD))
                    .cursor_pointer()
                    .hover(|s| s.bg(palette.sidebar_row_hover))
                    .on_click(cx.listener(|this, _, window, cx| this.toggle_palette(window, cx)))
                    .child(icon("search", ICON, palette.sidebar_icon))
                    .child(
                        div()
                            .text_size(px(tokens::TEXT_SM.size))
                            .line_height(px(tokens::TEXT_SM.line_height))
                            .text_color(palette.sidebar_muted_foreground)
                            .child(SharedString::from(self.i18n.tr("Search").to_owned())),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_none()
                    .child(
                        icon_button(
                            "sidebar-projects",
                            "folder",
                            self.group_by_project,
                            "Projects",
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.group_by_project = !this.group_by_project;
                            cx.notify();
                        })),
                    )
                    .child(
                        icon_button("sidebar-new-thread", "square-pen", false, "New thread")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.start_new_thread(None, window, cx)
                            })),
                    ),
            )
    }

    /// The web shows connection trouble as a banner; a healthy connection shows nothing.
    fn render_connection_notice(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement> {
        if matches!(self.bridge.connection_state(), ConnectionState::Connected) {
            return None;
        }
        Some(
            div()
                .px(px(tokens::SIDEBAR_CONTENT_INSET))
                .pb(px(tokens::SIDEBAR_CONTENT_INSET))
                .child(self.render_connection_chip(palette, cx)),
        )
    }

    fn render_project_header(
        &self,
        project: &ProjectShell,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let new_pid = project.id.clone();
        let target = super::ProjectTarget {
            env: EnvKey::Local,
            id: project.id.clone(),
        };
        let name = self.project_label(project);
        div()
            .id(SharedString::from(format!("proj-{}", project.id)))
            .h(px(32.0))
            .flex_none()
            .mt(px(4.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .px(px(tokens::SIDEBAR_ROW_CONTENT_INSET))
            .rounded(px(tokens::RADIUS_MD))
            .text_xs()
            .font_weight(FontWeight::MEDIUM)
            .text_color(palette.sidebar_muted_foreground)
            .hover(|s| s.bg(palette.sidebar_row_hover))
            .child(self.project_icon(project, 16.0, palette))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(SharedString::from(name)),
            )
            .child(
                crate::settings::ui::ghost_icon_button(
                    palette,
                    format!("proj-settings-{}", project.id),
                    "settings",
                    self.i18n.tr("Project settings").to_owned(),
                )
                .on_click(cx.listener(move |app, _, window, cx| {
                    app.open_project_page(target.clone(), window, cx)
                })),
            )
            .child(
                div()
                    .id(SharedString::from(format!("proj-new-{}", project.id)))
                    .button_named(SharedString::from(self.i18n.tr("New thread").to_owned()))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.start_new_thread(Some(new_pid.clone()), window, cx);
                    }))
                    .child(icon("square-pen", 14.0, palette.sidebar_icon)),
            )
    }

    fn title_of(&self, thread: &ThreadShell) -> String {
        if thread.title.trim().is_empty() {
            self.i18n.get(Key::UntitledThread).to_owned()
        } else {
            thread.title.clone()
        }
    }

    /// Whether the local row is the thread in front: a thread of another environment is not.
    fn is_open(&self, thread: &ThreadShell) -> bool {
        self.is_open_in(&EnvKey::Local, &thread.id)
    }

    fn is_open_in(&self, env: &EnvKey, thread_id: &str) -> bool {
        self.view == View::Chat
            && &self.selected_env == env
            && self.selected_thread_id.as_deref() == Some(thread_id)
    }

    /// The thread's provider logo, faded like the web's compact `ProviderInstanceIcon`.
    fn provider_mark(&self, thread: &ThreadShell, palette: &AppPalette) -> Option<AnyElement> {
        let config = self.bridge.server_config()?;
        let provider = config
            .providers
            .iter()
            .find(|p| p.instance_id == thread.model_selection.instance_id)?;
        Some(
            div()
                .flex_none()
                .opacity(0.6)
                .child(provider_icon(
                    &provider.driver,
                    provider.label(),
                    14.0,
                    palette,
                ))
                .into_any_element(),
        )
    }

    /// A 20px button that takes a row's status slot while the pointer is on the row.
    fn row_action(
        &self,
        id: String,
        icon_name: &str,
        icon_size: f32,
        label: Option<&str>,
        tooltip: &str,
        palette: &AppPalette,
    ) -> Stateful<Div> {
        let tooltip = SharedString::from(self.i18n.tr(tooltip).to_owned());
        let color = palette.muted_foreground;
        let hover = palette.foreground;
        div()
            .id(SharedString::from(id))
            .button_named(tooltip.clone())
            .flex_none()
            .h(px(20.0))
            .px(px(6.0))
            .flex()
            .items_center()
            .gap(px(4.0))
            .rounded(px(tokens::RADIUS_SM))
            .text_size(px(tokens::TEXT_XS.size))
            .text_color(color)
            .cursor_pointer()
            .hover(move |s| s.text_color(hover))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .hint(tooltip.clone())
            .child(icon(icon_name, icon_size, color))
            .children(label.map(|l| SharedString::from(self.i18n.tr(l).to_owned())))
    }

    fn render_thread_card(
        &self,
        thread: &ThreadShell,
        palette: &AppPalette,
        dark: bool,
        ghost: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let tid = thread.id.clone();
        let hover_id = thread.id.clone();
        let active = self.is_open(thread);
        let hovered = !ghost && self.hovered_row.as_deref() == Some(thread.id.as_str());
        let title = self.title_of(thread);
        let project = self.project(&thread.project_id);
        let project_title = project.map(|p| self.project_label(p));
        let status = self.top_status(thread, palette);
        let working = matches!(
            thread.status,
            ThreadStatus::Running
                | ThreadStatus::Starting
                | ThreadStatus::Preparing
                | ThreadStatus::Waiting
                | ThreadStatus::Queued
        );
        // `shouldRecedeSidebarThread`: rows step back unless they need attention.
        let recede = !active
            && thread.status != ThreadStatus::Failed
            && !shelves::is_woke(thread, Utc::now())
            && (working || !has_unseen_completion(thread));

        let secondary = palette.sidebar_secondary_label;
        let meta_text = |text: String| {
            div()
                .text_size(px(tokens::TEXT_XS.size))
                .line_height(px(tokens::TEXT_XS.line_height))
                .child(SharedString::from(text))
        };

        let mut top = div()
            .h(px(20.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .min_w_0();
        if let Some(project) = project {
            top = top.child(self.project_icon(project, 16.0, palette));
        }
        if thread.pinned_at.is_some() {
            top = top.child(self.pin_mark(thread, palette, cx));
        }
        top = top.child(match &project_title {
            Some(project) => meta_text(project.clone())
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(secondary),
            None => div().flex_1(),
        });
        let label = match status {
            Some((label, name, color)) => div()
                .flex_none()
                .flex()
                .items_center()
                .gap(px(4.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(color)
                .child(icon(name, ICON, color))
                .child(meta_text(label))
                .into_any_element(),
            None => div()
                .flex_none()
                .text_color(secondary)
                .child(meta_text(relative_time(
                    thread.activity_timestamp(),
                    &self.i18n,
                )))
                .into_any_element(),
        };
        let woke = shelves::is_woke(thread, Utc::now());
        let label = if woke {
            self.dismissable_woke(thread, label, cx)
        } else {
            label
        };
        let can_settle = self.server_capability("threadSettlement");
        let can_snooze = self.server_capability("threadSnooze") && shelves::can_snooze(thread);
        let menu_open = self.snooze_menu_row.as_deref() == Some(thread.id.as_str());
        let actions = (!ghost && (can_settle || can_snooze)).then(|| {
            let shown = motion::presence(
                format!("row-actions-{}", thread.id),
                hovered || menu_open,
                motion::FAST,
                motion::ease_in_out(),
                window,
                cx,
            );
            let mut group = div().flex_none().flex().items_center();
            if can_snooze {
                group = group.child(self.snooze_button(thread, palette, cx));
            }
            if can_settle {
                let settle_id = thread.id.clone();
                group = group.child(
                    self.row_action(
                        format!("settle-{}", thread.id),
                        "check",
                        14.0,
                        Some("Settle"),
                        "Settle thread",
                        palette,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.bridge.settle_thread(&EnvKey::Local, settle_id.clone());
                    })),
                );
            }
            (group.into_any_element(), shown)
        });
        let label = self
            .drop_badge(&thread.id, palette)
            .map_or(label, IntoElement::into_any_element);
        top = top.child(status_slot(label, actions, woke));

        let title_color = if recede {
            palette.sidebar_foreground.opacity(0.75)
        } else {
            palette.sidebar_foreground
        };
        let mut meta = div()
            .mt(px(2.0))
            .h(px(16.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_color(secondary);
        if let Some(host) = machine_label() {
            meta = meta
                .child(icon("monitor", 14.0, palette.icon_muted))
                .child(meta_text(host).flex_1().min_w_0().truncate());
        } else {
            meta = meta.child(div().flex_1());
        }
        meta = meta.children(self.provider_mark(thread, palette));

        let ring = if active && !dark { 1.0 } else { 0.0 };
        let id = if ghost { "thread-ghost" } else { "thread-row" };
        let row = div()
            .id(SharedString::from(format!("{id}-{}", thread.id)))
            .button_named(SharedString::from(self.title_of(thread)))
            .h(px(ROW_HEIGHT))
            // The web's light ring is inset; a GPUI border takes layout space, so the
            // padding gives that pixel back.
            .px(px(tokens::SIDEBAR_ROW_CONTENT_INSET - ring))
            .py(px(tokens::SIDEBAR_CONTENT_INSET - ring))
            .rounded(px(tokens::RADIUS_MD))
            .when(active, |d| {
                d.bg(palette.sidebar_row_active).when(!dark, |d| {
                    d.border_1()
                        .border_color(palette.sidebar_border.opacity(0.7))
                })
            })
            .child(top)
            .child(
                div()
                    .mt(px(4.0))
                    .h(px(20.0))
                    .truncate()
                    .text_size(px(tokens::TEXT_SM.size))
                    .line_height(px(tokens::TEXT_SM.line_height))
                    .font_weight(if recede {
                        FontWeight::NORMAL
                    } else {
                        FontWeight::MEDIUM
                    })
                    .text_color(title_color)
                    .child(SharedString::from(title)),
            )
            .child(meta);
        // A row that is leaving is only a picture of what it was.
        if ghost {
            return div().flex_none().py(px(2.0)).child(row).into_any_element();
        }
        let menu = self.thread_menu(thread, palette.muted_foreground, cx);
        let row = row
            .cursor_pointer()
            .when(!active, |d| d.hover(|s| s.bg(palette.sidebar_row_hover)))
            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                this.hover_row(&hover_id, *hovered, cx)
            }))
            .on_click(cx.listener(move |this, _, _, cx| this.open_thread(tid.clone(), cx)));
        // A running card in the Working section only drags as chat context on the web.
        let row = if self.thread_drag_enabled() && self.inbox.is_working(thread) {
            row
        } else {
            self.draggable(row, thread, palette, self.title_of(thread), cx)
        };
        let dragged = self.thread_drag.as_ref().is_some_and(|d| d.id == thread.id);
        div()
            .flex_none()
            .relative()
            .py(px(2.0))
            .when(dragged, |d| d.opacity(0.5))
            .child(row.context_menu(menu))
            .children(self.drop_line(&Over::Thread(thread.id.clone()), palette))
            .into_any_element()
    }

    fn hover_row(&mut self, id: &str, hovered: bool, cx: &mut Context<Self>) {
        if hovered {
            self.hovered_row = Some(id.to_owned());
        } else if self.hovered_row.as_deref() == Some(id) {
            self.hovered_row = None;
        }
        cx.notify();
    }

    /// The web's `CollapsibleSectionHeader`: label, count and a chevron.
    fn render_shelf_header(
        &self,
        shelf: Section,
        count: usize,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let expanded = self.shelf_expanded(shelf);
        let (id, label) = match shelf {
            Section::Working => ("sidebar-working", "Working"),
            Section::Snoozed => ("sidebar-snoozed", "Snoozed"),
            Section::Hidden => ("sidebar-hidden", "Hidden"),
            _ => ("sidebar-settled", "Settled"),
        };
        let settle_zone = Over::Marker(Marker::SettledPlaceholder);
        let over_zone = shelf == Section::Settled
            && self
                .thread_drag
                .as_ref()
                .is_some_and(|d| d.over.as_ref() == Some(&settle_zone));
        let header = div()
            .id(id)
            .button_named(SharedString::from(format!(
                "{} ({count})",
                self.i18n.tr(label)
            )))
            .flex_none()
            .h(px(32.0))
            .mx(px(2.0))
            .when(over_zone, |d| d.bg(palette.sidebar_row_active))
            .px(px(8.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(tokens::RADIUS_MD))
            .cursor_pointer()
            .text_size(px(tokens::TEXT_XS.size))
            .font_weight(FontWeight::MEDIUM)
            .text_color(palette.sidebar_muted_foreground)
            .on_click(cx.listener(move |this, _, window, cx| {
                let mut prefs = this.prefs.clone();
                match shelf {
                    Section::Working => prefs.working_expanded = !prefs.working_expanded,
                    Section::Snoozed => prefs.snoozed_expanded = !prefs.snoozed_expanded,
                    Section::Hidden => prefs.hidden_expanded = !prefs.hidden_expanded,
                    _ => {
                        prefs.settled_expanded = !prefs.settled_expanded;
                        this.settled_visible = SETTLED_INITIAL;
                    }
                }
                this.set_prefs(prefs, window, cx);
            }))
            .child(SharedString::from(self.i18n.tr(label).to_owned()))
            .child(div().flex_1())
            .child(
                div()
                    .font_weight(FontWeight::NORMAL)
                    .child(SharedString::from(count.to_string())),
            )
            // The web turns one chevron a quarter (`transition-transform`) rather than swapping two.
            .child(motion::turned_icon(
                "chevron-down",
                12.0,
                palette.sidebar_muted_foreground,
                motion::ease_to(
                    format!("shelf-chevron-{id}"),
                    if expanded {
                        0.0
                    } else {
                        -std::f32::consts::FRAC_PI_2
                    },
                    motion::FAST,
                    motion::ease_in_out(),
                    window,
                    cx,
                ),
            ));
        // Dropping on the Settled header settles the card, as on the web.
        if shelf == Section::Settled {
            self.drop_target(header, settle_zone, cx)
        } else {
            header
        }
    }

    /// The web's slim shelf row: project mark, title, and when it settled or wakes.
    fn render_shelf_row(
        &self,
        thread: &ThreadShell,
        shelf: Section,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let tid = thread.id.clone();
        let hover_id = thread.id.clone();
        let active = self.is_open(thread);
        let hovered = self.hovered_row.as_deref() == Some(thread.id.as_str());
        let lit = active || hovered;
        let color = if lit {
            palette.sidebar_foreground
        } else {
            palette.sidebar_secondary_label
        };
        let mark = self.project(&thread.project_id).map(|p| {
            self.project_icon(p, 16.0, palette)
                .opacity(if lit { 1.0 } else { 0.4 })
        });
        let asleep = matches!(shelf, Section::Snoozed | Section::Hidden);
        let capability = if asleep {
            "threadSnooze"
        } else {
            "threadSettlement"
        };
        let text = match &thread.snoozed_until {
            Some(until) if asleep => shelves::wake_label(until, Utc::now(), &self.i18n),
            _ => relative_time(settled_timestamp(thread), &self.i18n),
        };
        let label = div()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(4.0))
            .text_size(px(tokens::TEXT_XS.size))
            .text_color(palette.sidebar_secondary_label)
            .when(shelf == Section::Snoozed, |d| {
                d.child(icon("alarm-clock", 12.0, palette.sidebar_secondary_label))
            })
            .child(SharedString::from(text))
            .into_any_element();
        let actions = self.server_capability(capability).then(|| {
            let id = thread.id.clone();
            let (action, icon_name, tip) = if asleep {
                ("wake", "alarm-clock-off", "Wake thread")
            } else {
                ("unsettle", "undo-2", "Un-settle thread")
            };
            let shown = motion::presence(
                format!("row-actions-{}", thread.id),
                hovered,
                motion::FAST,
                motion::ease_in_out(),
                window,
                cx,
            );
            let button = self
                .row_action(
                    format!("{action}-{}", thread.id),
                    icon_name,
                    14.0,
                    None,
                    tip,
                    palette,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    if asleep {
                        this.bridge.unsnooze_thread(&EnvKey::Local, id.clone());
                    } else {
                        this.bridge.unsettle_thread(&EnvKey::Local, id.clone());
                    }
                }));
            (button.into_any_element(), shown)
        });
        let label = self
            .drop_badge(&thread.id, palette)
            .map_or(label, IntoElement::into_any_element);
        let slot = status_slot(label, actions, false);
        let menu = self.thread_menu(thread, palette.muted_foreground, cx);
        let dragged = self.thread_drag.as_ref().is_some_and(|d| d.id == thread.id);
        let line = self.drop_line(&Over::Thread(thread.id.clone()), palette);
        let row = div()
            .id(SharedString::from(format!("thread-row-{}", thread.id)))
            .button_named(SharedString::from(self.title_of(thread)))
            .flex_none()
            .h(px(SLIM_ROW_HEIGHT))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .rounded(px(tokens::RADIUS_MD))
            .cursor_pointer()
            .when(active, |d| d.bg(palette.sidebar_row_active))
            .when(!active, |d| d.hover(|s| s.bg(palette.sidebar_row_hover)))
            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                this.hover_row(&hover_id, *hovered, cx)
            }))
            .on_click(cx.listener(move |this, _, _, cx| this.open_thread(tid.clone(), cx)))
            .children(mark)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(tokens::TEXT_SM.size))
                    .text_color(color)
                    .child(SharedString::from(self.title_of(thread))),
            )
            .child(slot);
        let row = self.draggable(row, thread, palette, self.title_of(thread), cx);
        div()
            .flex_none()
            .relative()
            .when(dragged, |d| d.opacity(0.5))
            .child(row.context_menu(menu))
            .children(line)
    }

    fn render_show_more(
        &self,
        count: usize,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        div()
            .id("sidebar-settled-more")
            .button_named(SharedString::from(
                self.i18n
                    .tr_format("Show {count} more", &[("count", &count.to_string())]),
            ))
            .flex_none()
            .h(px(SLIM_ROW_HEIGHT))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .rounded(px(tokens::RADIUS_MD))
            .cursor_pointer()
            .text_size(px(tokens::TEXT_SM.size))
            .text_color(palette.sidebar_muted_foreground)
            .hover(|s| s.bg(palette.sidebar_row_hover))
            .on_click(cx.listener(|this, _, _, cx| {
                this.settled_visible += SETTLED_PAGE;
                cx.notify();
            }))
            .child(icon("chevron-down", ICON, palette.sidebar_muted_foreground))
            .child(SharedString::from(self.i18n.tr_format(
                "Show {count} more",
                &[("count", &count.to_string())],
            )))
    }

    /// A pinned row's mark. With pinning on the server it is the unpin action: the pin turns into
    /// a crossed one under the pointer.
    fn pin_mark(
        &self,
        thread: &ThreadShell,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let muted = palette.muted_foreground.opacity(0.65);
        if !self.server_capability("threadPinning") {
            return icon("pin", 12.0, muted).into_any_element();
        }
        let id = thread.id.clone();
        let group = SharedString::from(format!("unpin-{}", thread.id));
        div()
            .id(group.clone())
            .button_named(SharedString::from(self.i18n.tr("Unpin thread").to_owned()))
            .group(group.clone())
            .relative()
            .flex_none()
            .size(px(12.0))
            .cursor_pointer()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .hint(SharedString::from(self.i18n.tr("Unpin thread").to_owned()))
            .on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.unpin_thread_asking(id.clone(), window, cx);
            }))
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .group_hover(group.clone(), |s| s.invisible())
                    .child(icon("pin", 12.0, muted)),
            )
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .invisible()
                    .group_hover(group, |s| s.visible())
                    .child(icon("pin-off", 12.0, palette.sidebar_foreground)),
            )
            .into_any_element()
    }

    /// The Woke status is a button: pressing it marks the wake as seen without opening the thread.
    fn dismissable_woke(
        &self,
        thread: &ThreadShell,
        label: AnyElement,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = thread.id.clone();
        let seen_to = shelves::woke_at(thread, Utc::now())
            .map(|woke| woke.to_owned().max(thread.updated_at.clone()));
        div()
            .id(SharedString::from(format!("woke-{}", thread.id)))
            .button_named(SharedString::from(
                self.i18n.tr("Dismiss Woke notification").to_owned(),
            ))
            .flex_none()
            .cursor_pointer()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .hint(SharedString::from(
                self.i18n.tr("Dismiss Woke notification").to_owned(),
            ))
            .on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                if let Some(seen_to) = &seen_to {
                    this.bridge
                        .visit_thread(&EnvKey::Local, id.clone(), seen_to.clone(), false);
                }
            }))
            .child(label)
            .into_any_element()
    }

    /// The clock on a hovered card: the snooze presets, as the web's `SnoozeMenuButton`. The
    /// row keeps its actions on screen while the menu is open.
    fn snooze_button(
        &self,
        thread: &ThreadShell,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let view = cx.entity();
        let id = thread.id.clone();
        let settings = self.snooze_presets();
        let i18n = self.i18n.clone();
        let clock_24h = self.prefs.timestamp_format == "24-hour";
        let muted = palette.muted_foreground;
        let label = SharedString::from(self.i18n.tr("Snooze thread").to_owned());
        let (menu_view, menu_id) = (view.clone(), id.clone());
        div()
            .id(SharedString::from(format!("snooze-slot-{}", thread.id)))
            .flex_none()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                Button::new(SharedString::from(format!("snooze-{}", thread.id)))
                    .text()
                    .compact()
                    .h(px(20.0))
                    .px(px(6.0))
                    .accessibility_label(label.clone())
                    .tooltip(label)
                    .tooltip_show_delay(motion::TOOLTIP_DELAY)
                    .child(icon("clock", 12.0, muted))
                    .dropdown_menu_with_anchor(Anchor::TopRight, move |menu, _, _| {
                        snooze_items(
                            menu.min_w(px(240.0)),
                            &menu_view,
                            &menu_id,
                            &settings,
                            &i18n,
                            clock_24h,
                            muted,
                        )
                    })
                    .on_open_change(move |open, _, cx| {
                        let id = id.clone();
                        view.update(cx, |app, cx| {
                            if *open {
                                app.snooze_menu_row = Some(id);
                            } else if app.snooze_menu_row.as_deref() == Some(id.as_str()) {
                                app.snooze_menu_row = None;
                            }
                            cx.notify();
                        });
                    }),
            )
            .into_any_element()
    }

    /// A thread's actions, as the web's thread context menu lists the ones the client has.
    /// The thread's right-click menu. What it offers is worked out when it opens, not on every
    /// frame for every card.
    pub(super) fn thread_menu(
        &self,
        thread: &ThreadShell,
        muted: Hsla,
        cx: &mut Context<Self>,
    ) -> impl Fn(PopupMenu, &mut Window, &mut gpui_kit::Context<PopupMenu>) -> PopupMenu + 'static + use<>
    {
        let view = cx.entity();
        let id = thread.id.clone();
        move |menu, window, cx| {
            let app = view.read(cx);
            let Some(thread) = app
                .shell_of(&EnvKey::Local)
                .thread_by_id(&id)
                .or_else(|| app.selected_shell().thread_by_id(&id))
            else {
                return menu;
            };
            let build = app.thread_menu_items(thread, muted, view.clone());
            build(menu, window, cx)
        }
    }

    fn thread_menu_items(
        &self,
        thread: &ThreadShell,
        muted: Hsla,
        view: gpui_kit::Entity<P0App>,
    ) -> impl Fn(PopupMenu, &mut Window, &mut gpui_kit::Context<PopupMenu>) -> PopupMenu + 'static + use<>
    {
        let id = thread.id.clone();
        let project = super::ProjectTarget {
            env: EnvKey::Local,
            id: thread.project_id.clone(),
        };
        let label = |s: &str| SharedString::from(self.i18n.tr(s).to_owned());
        let (rename, archive, delete) = (label("Rename thread"), label("Archive"), label("Delete"));
        let project_settings = label("Project settings");
        let share = self
            .can_share_with_guest_in(&p0_client::EnvKey::Local)
            .then(|| label("Share with guest"));
        let continue_elsewhere = self
            .can_continue_elsewhere(&p0_client::EnvKey::Local, thread)
            .then(|| {
                (
                    label("Continue on another machine…"),
                    thread.status.is_active(),
                )
            });
        let team = self
            .can_set_thread_team(&p0_client::EnvKey::Local)
            .then(|| label("Thread team"));
        let context = self
            .can_count_context(&p0_client::EnvKey::Local, thread)
            .then(|| label("What fills the context"));
        let pin = self.server_capability("threadPinning").then(|| {
            let pinned = thread.pinned_at.is_some();
            (
                label(if pinned { "Unpin thread" } else { "Pin thread" }),
                pinned,
            )
        });
        let settle = self.server_capability("threadSettlement").then(|| {
            let settled = is_settled(thread);
            (label(if settled { "Un-settle" } else { "Settle" }), settled)
        });
        let can_snooze = self.server_capability("threadSnooze");
        let wake =
            (can_snooze && shelves::is_snoozed(thread, Utc::now())).then(|| label("Wake thread"));
        let snooze = (can_snooze && wake.is_none()).then(|| {
            (
                label("Snooze"),
                !shelves::can_snooze(thread),
                self.snooze_presets(),
            )
        });
        let i18n = self.i18n.clone();
        let clock_24h = self.prefs.timestamp_format == "24-hour";
        move |menu, window, cx| {
            let item =
                |text: SharedString,
                 run: fn(&mut P0App, String, &mut Window, &mut Context<P0App>)| {
                    let (view, id) = (view.clone(), id.clone());
                    PopupMenuItem::new(text).on_click(move |_, window, cx| {
                        view.update(cx, |app, cx| run(app, id.clone(), window, cx));
                    })
                };
            let mut menu = menu.min_w(px(176.0));
            let (project_view, target) = (view.clone(), project.clone());
            menu = menu.item(PopupMenuItem::new(project_settings.clone()).on_click(
                move |_, window, cx| {
                    project_view.update(cx, |app, cx| {
                        app.open_project_page(target.clone(), window, cx)
                    });
                },
            ));
            if let Some((text, pinned)) = &pin {
                menu = menu.item(item(
                    text.clone(),
                    if *pinned {
                        P0App::unpin_thread_asking
                    } else {
                        |app, id, _, _| app.bridge.pin_thread(&EnvKey::Local, id)
                    },
                ));
            }
            if let Some((text, settled)) = &settle {
                menu = menu.item(item(
                    text.clone(),
                    if *settled {
                        |app, id, _, _| app.bridge.unsettle_thread(&EnvKey::Local, id)
                    } else {
                        |app, id, _, _| app.bridge.settle_thread(&EnvKey::Local, id)
                    },
                ));
            }
            if let Some(text) = &wake {
                menu = menu.item(item(text.clone(), |app, id, _, _| {
                    app.bridge.unsnooze_thread(&EnvKey::Local, id)
                }));
            }
            if let Some((text, blocked, settings)) = &snooze {
                if *blocked {
                    menu = menu.item(PopupMenuItem::new(text.clone()).disabled(true));
                } else {
                    let (view, id) = (view.clone(), id.clone());
                    let (settings, i18n) = (settings.clone(), i18n.clone());
                    menu = menu.submenu(text.clone(), window, cx, move |menu, _, _| {
                        snooze_items(
                            menu.min_w(px(240.0)),
                            &view,
                            &id,
                            &settings,
                            &i18n,
                            clock_24h,
                            muted,
                        )
                    });
                }
            }
            let mut menu = menu
                .separator()
                .item(item(rename.clone(), P0App::open_rename));
            if let Some(text) = &share {
                menu = menu.item(item(text.clone(), |app, id, window, cx| {
                    app.open_guest_share_in(p0_client::EnvKey::Local, id, window, cx);
                }));
            }
            if let Some((text, running)) = &continue_elsewhere {
                menu = if *running {
                    menu.item(PopupMenuItem::new(text.clone()).disabled(true))
                } else {
                    menu.item(item(text.clone(), |app, id, window, cx| {
                        app.open_handoff_dialog(p0_client::EnvKey::Local, id, None, window, cx);
                    }))
                };
            }
            if let Some(text) = &team {
                menu = menu.item(item(text.clone(), |app, id, window, cx| {
                    app.open_thread_team(id, window, cx);
                }));
            }
            if let Some(text) = &context {
                menu = menu.item(item(text.clone(), |app, id, window, cx| {
                    app.open_context_breakdown(p0_client::EnvKey::Local, id, window, cx);
                }));
            }
            menu.item(item(archive.clone(), P0App::archive_thread_asking))
                .separator()
                .item(item(delete.clone(), P0App::delete_thread_asking))
        }
    }

    /// Whether the connected server reports `name` among its capabilities.
    fn snooze_presets(&self) -> Vec<shelves::PresetSetting> {
        self.bridge
            .read_settings(&p0_client::EnvKey::Local, |s| {
                shelves::preset_settings(Some(s))
            })
            .unwrap_or_else(|| shelves::preset_settings(None))
    }

    pub(crate) fn server_capability(&self, name: &str) -> bool {
        self.bridge
            .server_config()
            .is_some_and(|c| c.environment.capabilities[name].as_bool() == Some(true))
    }

    /// The web row's status slot (`topStatus`): label, lucide icon and color.
    fn top_status(
        &self,
        thread: &ThreadShell,
        palette: &AppPalette,
    ) -> Option<(String, &'static str, Hsla)> {
        let status = |label: &str, name, color| Some((self.i18n.tr(label).to_owned(), name, color));
        match notify::status_of(thread) {
            Status::Approval => status("Approval", "shield-alert", palette.warning),
            Status::Input => status(
                "Input",
                "message-circle-question-mark",
                rgb(if palette.dark { 0xa3b3ff } else { 0x4f39f6 }).into(),
            ),
            // A guest is waiting on the owner; the agent's own requests come first.
            Status::Request => status("Request", "user-round", palette.guest_foreground),
            Status::Preparing => status("Setting up", "loader-circle", palette.info),
            Status::Working => status("Working", "loader-circle", palette.info),
            Status::Waiting => status("Waiting", "clock", palette.sidebar_muted_foreground),
            Status::Limited => status("Limited", "circle-alert", palette.warning),
            Status::Failed => status("Failed", "circle-alert", palette.error),
            Status::Ready if shelves::is_woke(thread, Utc::now()) => {
                status("Woke", "alarm-clock", palette.warning)
            }
            Status::Ready if has_unseen_completion(thread) => {
                status("Done", "circle-check", palette.success)
            }
            Status::Ready => None,
        }
    }

    /// Settings and Usage open over the chat; pull requests and issues take the main pane.
    fn render_sidebar_footer(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let button = |id: &'static str, name: &str, label: &str| {
            let label = SharedString::from(self.i18n.tr(label).to_owned());
            div()
                .id(id)
                .button_named(label.clone())
                .size(px(32.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(tokens::CONTROL_RADIUS))
                .cursor_pointer()
                .hover(|s| s.bg(palette.sidebar_row_hover))
                .hint(label)
                .child(icon(name, ICON, palette.sidebar_icon))
        };
        let mut footer =
            div()
                .flex_none()
                .flex()
                .items_center()
                .gap(px(4.0))
                .pt(px(4.0))
                .px(px(tokens::SIDEBAR_CONTENT_INSET))
                .pb(px(tokens::SIDEBAR_CONTENT_INSET))
                .child(button("sidebar-settings", "settings", "Settings").on_click(
                    cx.listener(|this, _, _, cx| this.open_settings(SECTIONS[0].path, cx)),
                ));
        for (id, kind) in [
            ("sidebar-pull-requests", PageKind::PullRequests),
            ("sidebar-issues", PageKind::Issues),
        ] {
            if self.page_reachable(kind) {
                footer = footer.child(button(id, kind.icon(), kind.title()).on_click(
                    cx.listener(move |this, _, window, cx| this.open_page(kind, window, cx)),
                ));
            }
        }
        footer.child(
            button("sidebar-usage", "chart-no-axes-column", "Usage")
                .on_click(cx.listener(|this, _, _, cx| this.open_usage(cx))),
        )
    }
}

/// A row's status slot. The label gives way to the row's actions while the pointer is on the row;
/// the actions take its place in the layout, and both fade over 150ms as the web's
/// `transition-opacity` does. `pinned_label` keeps the label beside them (a Woke status stays).
fn status_slot(
    label: AnyElement,
    actions: Option<(AnyElement, PresenceSample)>,
    pinned_label: bool,
) -> AnyElement {
    let Some((actions, shown)) = actions.filter(|(_, shown)| shown.should_render()) else {
        return label;
    };
    let fade = shown.progress;
    let label = if pinned_label {
        label
    } else {
        div()
            .absolute()
            .top_0()
            .right_0()
            .h_full()
            .flex()
            .items_center()
            .opacity(1.0 - fade)
            .child(label)
            .into_any_element()
    };
    div()
        .relative()
        .flex_none()
        .flex()
        .items_center()
        .justify_end()
        .child(label)
        .child(div().opacity(fade).child(actions))
        .into_any_element()
}

/// The snooze menu's items: the presets with their wake times, "Until I bring it back", then
/// Custom…, which asks for a date and time or a duration.
fn snooze_items(
    mut menu: PopupMenu,
    view: &Entity<P0App>,
    id: &str,
    settings: &[shelves::PresetSetting],
    i18n: &Catalog,
    clock_24h: bool,
    muted: Hsla,
) -> PopupMenu {
    let entry = |label: String, when: Option<String>| {
        let label = SharedString::from(label);
        PopupMenuItem::element(move |_, _| {
            div()
                .w_full()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(16.0))
                .child(label.clone())
                .children(when.clone().map(|when| {
                    div()
                        .text_size(px(tokens::TEXT_XS.size))
                        .text_color(muted)
                        .child(SharedString::from(when))
                }))
        })
    };
    let snooze_until = |view: &Entity<P0App>, id: &str, until: Option<String>| {
        let (view, id) = (view.clone(), id.to_owned());
        move |_: &gpui_kit::ClickEvent, _: &mut Window, cx: &mut gpui_kit::App| {
            view.update(cx, |app, _| {
                app.bridge
                    .snooze_thread(&EnvKey::Local, id.clone(), until.clone())
            });
        }
    };
    for preset in shelves::presets(settings, &Local::now(), clock_24h, i18n) {
        // A duration starts when picked; a set time keeps what was shown.
        let until = match preset.setting {
            shelves::PresetSetting::After { .. } => {
                shelves::resolve_preset(&preset.setting, &Local::now(), clock_24h, i18n)
                    .map_or(preset.until, |p| p.until)
            }
            shelves::PresetSetting::At { .. } => preset.until,
        };
        let until = until.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let click = {
            let (view, id, setting) = (view.clone(), id.to_owned(), preset.setting.clone());
            let i18n = i18n.clone();
            move |_: &gpui_kit::ClickEvent, _: &mut Window, cx: &mut gpui_kit::App| {
                let picked = match &setting {
                    shelves::PresetSetting::After { .. } => {
                        shelves::resolve_preset(&setting, &Local::now(), clock_24h, &i18n)
                            .map_or(until.clone(), |p| {
                                p.until.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                            })
                    }
                    shelves::PresetSetting::At { .. } => until.clone(),
                };
                view.update(cx, |app, _| {
                    app.bridge
                        .snooze_thread(&EnvKey::Local, id.clone(), Some(picked))
                });
            }
        };
        menu = menu.item(entry(preset.label, Some(preset.when)).on_click(click));
    }
    menu = menu.item(
        entry(i18n.tr("Until I bring it back").to_owned(), None)
            .on_click(snooze_until(view, id, None)),
    );
    let (view, id) = (view.clone(), id.to_owned());
    menu.separator().item(
        PopupMenuItem::new(SharedString::from(i18n.tr("Custom…").to_owned())).on_click(
            move |_, window, cx| {
                let (view, id) = (view.clone(), id.clone());
                // After the menu has closed and handed focus back.
                window.defer(cx, move |window, cx| {
                    view.update(cx, |app, cx| app.open_custom_snooze(id, window, cx));
                });
            },
        ),
    )
}

/// The machine line of a row. The web names the thread's environment; the native client only
/// talks to its local server, so that is this host.
pub(super) fn machine_label() -> Option<String> {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .map(|h| h.trim().to_owned())
        .filter(|h| !h.is_empty())
}

/// The web row's compact age: `now`, `5m`, `3h`, `2d`.
pub(super) fn relative_time(iso: &str, i18n: &p0_i18n::Catalog) -> String {
    let Some(then) = parse_unix_seconds(iso) else {
        return String::new();
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(then);
    let minutes = (now - then).max(0) / 60;
    let (count, unit) = match minutes {
        0 => return i18n.tr("now").to_owned(),
        1..60 => (minutes, "{count}m"),
        60..1440 => (minutes / 60, "{count}h"),
        _ => (minutes / 1440, "{count}d"),
    };
    i18n.tr_format(unit, &[("count", &count.to_string())])
}

/// Seconds since the epoch for an RFC 3339 UTC timestamp (`2026-01-02T03:04:05.678Z`).
fn parse_unix_seconds(iso: &str) -> Option<i64> {
    let num = |r: std::ops::Range<usize>| iso.get(r)?.parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    // Days from civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3600 + mm * 60 + ss)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn thread(id: &str, extra: serde_json::Value) -> ThreadShell {
        let mut value = json!({
            "id": id, "projectId": "p", "title": id, "providerInstanceId": "codex",
            "modelSelection": {"instanceId": "codex", "model": "a"},
            "runtimeMode": "full-access", "interactionMode": "default", "status": "completed",
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn done_shows_only_for_a_run_that_finished_unseen() {
        let finished = |visited: Option<&str>, status: &str| {
            has_unseen_completion(&thread(
                "t",
                json!({"latestRunCompletedAt": "2026-01-02T00:00:00Z",
                       "lastVisitedAt": visited, "status": status}),
            ))
        };
        assert!(finished(Some("2026-01-01T00:00:00Z"), "completed"));
        assert!(!finished(Some("2026-01-03T00:00:00Z"), "completed"));
        assert!(!finished(None, "completed"));
        assert!(!finished(Some("2026-01-01T00:00:00Z"), "interrupted"));
    }

    #[test]
    fn settled_threads_list_the_latest_settled_first() {
        let settled =
            |id: &str, at: &str| thread(id, json!({"settledOverride": "settled", "settledAt": at}));
        let threads = [
            settled("old", "2026-01-02T00:00:00Z"),
            thread("active", json!({})),
            settled("new", "2026-01-03T00:00:00Z"),
        ];
        let now = Utc::now();
        let ids = |shelf| {
            shelf_threads(&threads, shelf, now)
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(Section::Settled), ["new", "old"]);
    }

    #[test]
    fn pinned_cards_lead_and_shelved_threads_leave_the_list() {
        let pinned = |id: &str, key: Option<&str>| {
            thread(
                id,
                json!({"pinnedAt": "2026-01-02T00:00:00Z", "pinOrderKey": key}),
            )
        };
        let threads = [
            thread("plain", json!({"updatedAt": "2026-01-05T00:00:00Z"})),
            pinned("second", Some("b")),
            pinned("unordered", None),
            pinned("first", Some("a")),
            thread("asleep", json!({"snoozedUntil": "9000-01-01T00:00:00Z"})),
            thread("settled", json!({"settledOverride": "settled"})),
        ];
        let ids: Vec<&str> = split_cards(threads.iter(), Utc::now(), None, false)
            .main
            .iter()
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(ids, ["first", "second", "unordered", "plain"]);
    }

    #[test]
    fn parses_utc_timestamps() {
        assert_eq!(parse_unix_seconds("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_unix_seconds("2026-11-28T05:54:42.930Z"),
            Some(1_795_845_282)
        );
        assert_eq!(parse_unix_seconds("garbage"), None);
    }
}
