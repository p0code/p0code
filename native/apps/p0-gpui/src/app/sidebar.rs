//! The thread sidebar, laid out like the web app's (`components/Sidebar.tsx`,
//! `components/sidebar/SidebarThreadRow.tsx` card and slim rows, `SidebarChrome.tsx`).

use gpui_kit::component::menu::{ContextMenuExt as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, FontWeight, Hsla, InteractiveElement as _, IntoElement, MouseButton,
    ParentElement as _, SharedString, Stateful, StatefulInteractiveElement as _, Styled as _,
    Window, div, px, svg,
};
use p0_i18n::Key;
use p0_protocol::{ProjectShell, ThreadShell, ThreadStatus};
use p0_theme as tokens;

use super::{P0App, View, flow};
use crate::composer::provider_icon;
use crate::settings::{SECTIONS, web_url};
use crate::theme::AppPalette;
use p0_client::ConnectionState;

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

/// Live settled threads, the most recently settled first (`sortSettledThreads`).
fn settled_threads(threads: &[ThreadShell]) -> Vec<&ThreadShell> {
    let mut out: Vec<&ThreadShell> = threads
        .iter()
        .filter(|t| flow::is_live(t) && is_settled(t))
        .collect();
    out.sort_by(|a, b| {
        settled_timestamp(b)
            .cmp(settled_timestamp(a))
            .then_with(|| a.id.cmp(&b.id))
    });
    out
}

impl P0App {
    /// Threads of the main list in sidebar order: pinned first, then most recently updated.
    fn active_threads(&self) -> Vec<&ThreadShell> {
        if self.group_by_project {
            return self
                .shell
                .projects
                .iter()
                .flat_map(|p| self.shell.threads_for_project(&p.id))
                .filter(|t| !is_settled(t))
                .collect();
        }
        let mut threads: Vec<&ThreadShell> = self
            .shell
            .threads
            .iter()
            .filter(|t| flow::is_live(t) && !is_settled(t))
            .collect();
        threads.sort_by(|a, b| {
            b.pinned_at
                .is_some()
                .cmp(&a.pinned_at.is_some())
                .then_with(|| b.activity_timestamp().cmp(a.activity_timestamp()))
        });
        threads
    }

    /// The settled rows on screen: the first page when expanded, else only the open thread.
    fn shown_settled(&self) -> Vec<&ThreadShell> {
        let settled = settled_threads(&self.shell.threads);
        let open = self.selected_thread_id.as_deref();
        if self.prefs.settled_expanded {
            settled
                .into_iter()
                .enumerate()
                .filter(|(i, t)| *i < self.settled_visible || open == Some(t.id.as_str()))
                .map(|(_, t)| t)
                .collect()
        } else {
            settled
                .into_iter()
                .filter(|t| open == Some(t.id.as_str()))
                .collect()
        }
    }

    /// Every row in the order shown, which next and previous thread step through.
    pub(super) fn sidebar_threads(&self) -> Vec<&ThreadShell> {
        let mut threads = self.active_threads();
        threads.extend(self.shown_settled());
        threads
    }

    pub(super) fn render_sidebar(
        &self,
        palette: &AppPalette,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let dark = palette.dark;
        let mut list = div()
            .flex()
            .flex_col()
            .min_h_full()
            .px(px(tokens::SIDEBAR_CONTENT_INSET))
            .pb(px(tokens::SIDEBAR_CONTENT_INSET));
        let threads = self.active_threads();
        let settled_count = settled_threads(&self.shell.threads).len();

        let no_projects = self.shell.projects.is_empty();
        if no_projects || threads.is_empty() && settled_count == 0 && !self.group_by_project {
            let key = if no_projects {
                Key::NoProjectsYet
            } else {
                Key::NoThreadsFound
            };
            list = list.child(
                div()
                    .pt(px(24.0))
                    .flex()
                    .justify_center()
                    .text_xs()
                    .text_color(palette.sidebar_muted_foreground.opacity(0.75))
                    .child(SharedString::from(self.i18n.get(key).to_owned())),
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
            for project in &self.shell.projects {
                list = list.child(self.render_project_header(project, palette, cx));
                for thread in self.shell.threads_for_project(&project.id) {
                    if !is_settled(thread) {
                        list = list.child(self.render_thread_card(thread, palette, dark, cx));
                    }
                }
            }
        } else {
            for thread in threads {
                list = list.child(self.render_thread_card(thread, palette, dark, cx));
            }
        }

        // The Settled shelf sits at the bottom of a short list, as on the web.
        if !no_projects && (settled_count > 0 || !self.shell.threads.is_empty()) {
            list = list.child(div().flex_1()).child(self.render_settled_header(
                settled_count,
                palette,
                cx,
            ));
            for thread in self.shown_settled() {
                list = list.child(self.render_settled_row(thread, palette, cx));
            }
            let hidden = settled_count.saturating_sub(self.settled_visible);
            if self.prefs.settled_expanded && hidden > 0 {
                list = list.child(self.render_show_more(hidden.min(SETTLED_PAGE), palette, cx));
            }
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
                        .size_full()
                        .overflow_y_scroll()
                        .child(list),
                ),
            )
            .child(self.render_sidebar_footer(palette, cx))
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
        let icon_button = |id: &'static str, name: &'static str, active: bool| {
            div()
                .id(id)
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
                        icon_button("sidebar-projects", "folder", self.group_by_project).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.group_by_project = !this.group_by_project;
                                cx.notify();
                            }),
                        ),
                    )
                    .child(
                        icon_button("sidebar-new-thread", "square-pen", false).on_click(
                            cx.listener(|this, _, window, cx| {
                                this.start_new_thread(None, window, cx)
                            }),
                        ),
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
            .child(self.project_monogram(&name, 16.0, palette))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(SharedString::from(name)),
            )
            .child(
                div()
                    .id(SharedString::from(format!("proj-new-{}", project.id)))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.start_new_thread(Some(new_pid.clone()), window, cx);
                    }))
                    .child(icon("square-pen", 14.0, palette.sidebar_icon)),
            )
    }

    pub(super) fn project_monogram(&self, title: &str, size: f32, palette: &AppPalette) -> Div {
        let (text, color) = tokens::project_identity(title);
        let tint: Hsla = gpui_kit::rgba(if palette.dark {
            color.dark
        } else {
            color.light
        })
        .into();
        div()
            .flex_none()
            .size(px(size))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(size / 4.0))
            .bg(tint.opacity(0.14))
            .text_color(tint)
            .text_size(px(size * 0.515625))
            .font_weight(FontWeight::BOLD)
            .child(SharedString::from(text))
    }

    fn title_of(&self, thread: &ThreadShell) -> String {
        if thread.title.trim().is_empty() {
            self.i18n.get(Key::UntitledThread).to_owned()
        } else {
            thread.title.clone()
        }
    }

    fn is_open(&self, thread: &ThreadShell) -> bool {
        self.view == View::Chat && self.selected_thread_id.as_deref() == Some(thread.id.as_str())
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
            .tooltip(move |window, cx| Tooltip::new(tooltip.clone()).build(window, cx))
            .child(icon(icon_name, icon_size, color))
            .children(label.map(|l| SharedString::from(self.i18n.tr(l).to_owned())))
    }

    fn render_thread_card(
        &self,
        thread: &ThreadShell,
        palette: &AppPalette,
        dark: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let tid = thread.id.clone();
        let hover_id = thread.id.clone();
        let active = self.is_open(thread);
        let hovered = self.hovered_row.as_deref() == Some(thread.id.as_str());
        let title = self.title_of(thread);
        let project_title = self
            .project(&thread.project_id)
            .map(|p| self.project_label(p));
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
        if let Some(project) = &project_title {
            top = top.child(self.project_monogram(project, 16.0, palette));
        }
        if thread.pinned_at.is_some() {
            top = top.child(icon("pin", 12.0, palette.muted_foreground.opacity(0.65)));
        }
        top = top.child(match &project_title {
            Some(project) => meta_text(project.clone())
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(secondary),
            None => div().flex_1(),
        });
        let can_settle = self.server_capability("threadSettlement");
        top = top.child(if hovered && can_settle {
            let settle_id = thread.id.clone();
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
                this.bridge.settle_thread(settle_id.clone());
            }))
            .into_any_element()
        } else {
            match status {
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
            }
        });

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
        let menu = self.thread_menu(thread, cx);
        div().flex_none().py(px(2.0)).child(
            div()
                .id(SharedString::from(format!("thread-row-{}", thread.id)))
                .h(px(ROW_HEIGHT))
                // The web's light ring is inset; a GPUI border takes layout space, so the
                // padding gives that pixel back.
                .px(px(tokens::SIDEBAR_ROW_CONTENT_INSET - ring))
                .py(px(tokens::SIDEBAR_CONTENT_INSET - ring))
                .rounded(px(tokens::RADIUS_MD))
                .cursor_pointer()
                .when(active, |d| {
                    d.bg(palette.sidebar_row_active).when(!dark, |d| {
                        d.border_1()
                            .border_color(palette.sidebar_border.opacity(0.7))
                    })
                })
                .when(!active, |d| d.hover(|s| s.bg(palette.sidebar_row_hover)))
                .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                    this.hover_row(&hover_id, *hovered, cx)
                }))
                .on_click(cx.listener(move |this, _, _, cx| this.open_thread(tid.clone(), cx)))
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
                .child(meta)
                .context_menu(menu),
        )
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
    fn render_settled_header(
        &self,
        count: usize,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let expanded = self.prefs.settled_expanded;
        div()
            .id("sidebar-settled")
            .flex_none()
            .h(px(32.0))
            .mx(px(2.0))
            .px(px(8.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(tokens::RADIUS_MD))
            .cursor_pointer()
            .text_size(px(tokens::TEXT_XS.size))
            .font_weight(FontWeight::MEDIUM)
            .text_color(palette.sidebar_muted_foreground)
            .on_click(cx.listener(|this, _, window, cx| {
                let mut prefs = this.prefs.clone();
                prefs.settled_expanded = !prefs.settled_expanded;
                this.settled_visible = SETTLED_INITIAL;
                this.set_prefs(prefs, window, cx);
            }))
            .child(SharedString::from(self.i18n.tr("Settled").to_owned()))
            .child(div().flex_1())
            .child(
                div()
                    .font_weight(FontWeight::NORMAL)
                    .child(SharedString::from(count.to_string())),
            )
            .child(icon(
                if expanded {
                    "chevron-down"
                } else {
                    "chevron-right"
                },
                12.0,
                palette.sidebar_muted_foreground,
            ))
    }

    /// The web's slim settled row: project mark, title and when it settled.
    fn render_settled_row(
        &self,
        thread: &ThreadShell,
        palette: &AppPalette,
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
            self.project_monogram(&self.project_label(p), 16.0, palette)
                .opacity(if lit { 1.0 } else { 0.4 })
        });
        let slot = if hovered && self.server_capability("threadSettlement") {
            let id = thread.id.clone();
            self.row_action(
                format!("unsettle-{}", thread.id),
                "undo-2",
                14.0,
                None,
                "Un-settle thread",
                palette,
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                this.bridge.unsettle_thread(id.clone());
            }))
            .into_any_element()
        } else {
            div()
                .flex_none()
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(palette.sidebar_secondary_label)
                .child(SharedString::from(relative_time(
                    settled_timestamp(thread),
                    &self.i18n,
                )))
                .into_any_element()
        };
        let menu = self.thread_menu(thread, cx);
        div()
            .id(SharedString::from(format!("thread-row-{}", thread.id)))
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
            .child(slot)
            .context_menu(menu)
    }

    fn render_show_more(
        &self,
        count: usize,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        div()
            .id("sidebar-settled-more")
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

    /// A thread's actions, as the web's thread context menu lists the ones the client has.
    pub(super) fn thread_menu(
        &self,
        thread: &ThreadShell,
        cx: &mut Context<Self>,
    ) -> impl Fn(PopupMenu, &mut Window, &mut gpui_kit::Context<PopupMenu>) -> PopupMenu + 'static + use<>
    {
        let view = cx.entity();
        let id = thread.id.clone();
        let label = |s: &str| SharedString::from(self.i18n.tr(s).to_owned());
        let (rename, archive, delete) = (label("Rename thread"), label("Archive"), label("Delete"));
        let settle = self.server_capability("threadSettlement").then(|| {
            let settled = is_settled(thread);
            (label(if settled { "Un-settle" } else { "Settle" }), settled)
        });
        move |menu, _, _| {
            let item =
                |text: SharedString,
                 run: fn(&mut P0App, String, &mut Window, &mut Context<P0App>)| {
                    let (view, id) = (view.clone(), id.clone());
                    PopupMenuItem::new(text).on_click(move |_, window, cx| {
                        view.update(cx, |app, cx| run(app, id.clone(), window, cx));
                    })
                };
            let mut menu = menu
                .min_w(px(176.0))
                .item(item(rename.clone(), P0App::open_rename));
            if let Some((text, settled)) = &settle {
                menu = menu.item(item(
                    text.clone(),
                    if *settled {
                        |app, id, _, _| app.bridge.unsettle_thread(id)
                    } else {
                        |app, id, _, _| app.bridge.settle_thread(id)
                    },
                ));
            }
            menu.item(item(archive.clone(), P0App::archive_thread_asking))
                .separator()
                .item(item(delete.clone(), P0App::delete_thread_asking))
        }
    }

    /// Whether the connected server reports `name` among its capabilities.
    fn server_capability(&self, name: &str) -> bool {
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
        if thread.pending_runtime_request.is_some() {
            return status("Approval", "shield-alert", palette.warning);
        }
        match thread.status {
            ThreadStatus::Preparing | ThreadStatus::Starting => {
                status("Setting up", "loader-circle", palette.info)
            }
            ThreadStatus::Running => status("Working", "loader-circle", palette.info),
            ThreadStatus::Waiting | ThreadStatus::Queued => {
                status("Waiting", "clock", palette.sidebar_muted_foreground)
            }
            ThreadStatus::Failed => status("Failed", "circle-alert", palette.error),
            _ if has_unseen_completion(thread) => status("Done", "circle-check", palette.success),
            _ => None,
        }
    }

    /// Settings and the web's pull request, issue and usage pages, which open in the browser.
    fn render_sidebar_footer(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let button = |id: &'static str, name: &str, label: &str| {
            let label = SharedString::from(self.i18n.tr(label).to_owned());
            div()
                .id(id)
                .size(px(32.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(tokens::CONTROL_RADIUS))
                .cursor_pointer()
                .hover(|s| s.bg(palette.sidebar_row_hover))
                .tooltip(move |window, cx| Tooltip::new(label.clone()).build(window, cx))
                .child(icon(name, ICON, palette.sidebar_icon))
        };
        let page = |id: &'static str, name: &str, label: &str, path: &str| {
            let url = web_url(self.bridge.base_url(), path);
            button(id, name, label).on_click(move |_, _, cx| cx.open_url(&url))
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
        if self.server_capability("pullRequests") {
            footer = footer.child(page(
                "sidebar-pull-requests",
                "git-pull-request-arrow",
                "Pull requests",
                "/pull-requests",
            ));
        }
        if self.server_capability("issues") {
            footer = footer.child(page("sidebar-issues", "circle-dot", "Issues", "/issues"));
        }
        footer.child(page(
            "sidebar-usage",
            "chart-no-axes-column",
            "Usage",
            "/usage",
        ))
    }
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
        let ids: Vec<&str> = settled_threads(&threads)
            .iter()
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(ids, ["new", "old"]);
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
