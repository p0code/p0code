//! The settings frame, laid out like the web's: the "Settings / Page" header, a navigation column
//! with a search field, and the page in a readable column.

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, Context, Div, Entity, Focusable as _, FontWeight,
    InteractiveElement as _, IntoElement, KeyDownEvent, ParentElement as _, PromptLevel,
    SharedString, Stateful, StatefulInteractiveElement as _, Styled as _, Subscription, Window,
    div, px,
};
use p0_theme as tokens;

use super::{LocalPrefs, SECTIONS, Section, find_section, ui, web_control, web_url};
use crate::app::{P0App, SETTINGS_SIZE};
use crate::motion::Hint as _;
use crate::theme::AppPalette;

const NAV_WIDTH: f32 = 240.0;
const NAV_RAIL_WIDTH: f32 = 56.0;
/// The web's readable column (`max-w-4xl`).
const PAGE_MAX_WIDTH: f32 = 896.0;

#[derive(Default)]
pub(crate) struct ShellUiState {
    search: Option<(Entity<InputState>, Subscription)>,
}

fn section_icon(path: &str) -> &'static str {
    match path {
        "/settings/general" => "settings-2",
        "/settings/appearance" => "palette",
        "/settings/chat" => "message-square-text",
        "/settings/diffs" => "file-diff",
        "/settings/keybindings" => "keyboard",
        "/settings/voice" => "mic",
        "/settings/providers" => "bot",
        "/settings/threads" => "messages-square",
        "/settings/browser" => "globe",
        "/settings/devices" => "smartphone",
        "/settings/scheduled-tasks" => "calendar-clock",
        "/settings/projects" => "panels-top-left",
        "/settings/source-control" => "git-branch",
        "/settings/worktrees" => "folder-tree",
        "/settings/deploy" => "rocket",
        "/settings/connections" => "server",
        "/settings/access" => "shield-check",
        "/settings/secrets" => "key-round",
        "/settings/plugins" => "plug",
        "/settings/labs" => "flask-conical",
        "/settings/about" => "info",
        "/settings/archived" => "archive",
        _ => "wrench",
    }
}

pub(crate) fn icon_path(path: &str) -> SharedString {
    if path == "/settings/snap-shot" {
        "glyphs/snap-shot.svg".into()
    } else {
        format!("icons/{}.svg", section_icon(path)).into()
    }
}

/// The page whose navigation row is highlighted. Diagnostics is reached from Maintenance.
fn nav_path(path: &str) -> &str {
    if path == "/settings/diagnostics" {
        "/settings/maintenance"
    } else if path == super::LICENSES_PATH {
        "/settings/about"
    } else {
        path
    }
}

/// What Restore device defaults resets: every preference of this device but the sidebar toggle
/// and what the app remembers about where it was.
fn device_defaults(prefs: &LocalPrefs) -> LocalPrefs {
    LocalPrefs {
        sidebar_hidden: prefs.sidebar_hidden,
        usage_tab: prefs.usage_tab,
        usage_filter: prefs.usage_filter,
        usage_period: prefs.usage_period,
        details_card_hidden: prefs.details_card_hidden,
        diff_file_tree_open: prefs.diff_file_tree_open,
        settled_expanded: prefs.settled_expanded,
        snoozed_expanded: prefs.snoozed_expanded,
        hidden_expanded: prefs.hidden_expanded,
        working_expanded: prefs.working_expanded,
        last_enabled_project_grouping_mode: prefs.last_enabled_project_grouping_mode.clone(),
        last_thread_id: prefs.last_thread_id.clone(),
        last_model: prefs.last_model.clone(),
        applied_default_theme: prefs.applied_default_theme.clone(),
        applied_default_appearance: prefs.applied_default_appearance.clone(),
        file: prefs.file.clone(),
        ..LocalPrefs::default()
    }
}

/// The web's names of the settings Restore device defaults would change.
fn changed_labels(prefs: &LocalPrefs) -> Vec<&'static str> {
    let d = LocalPrefs::default();
    [
        (prefs.theme != d.theme || prefs.themes != d.themes, "Theme"),
        (
            prefs.diff_color_scheme != d.diff_color_scheme,
            "Diff colors",
        ),
        (prefs.language != d.language, "Language"),
        (
            prefs.panel_animation_duration_ms != d.panel_animation_duration_ms,
            "Panel animations",
        ),
        (prefs.timestamp_format != d.timestamp_format, "Time format"),
        (
            prefs.usage_display_mode != d.usage_display_mode,
            "Show usage as",
        ),
        (
            prefs.notification_mode != d.notification_mode,
            "Thread notifications",
        ),
        (
            prefs.in_app_notifications_enabled != d.in_app_notifications_enabled,
            "In-app notifications",
        ),
        (
            prefs.sidebar_project_grouping_mode != d.sidebar_project_grouping_mode,
            "Project Grouping",
        ),
        (
            prefs.sidebar_project_sort_order != d.sidebar_project_sort_order,
            "Project order",
        ),
        (
            prefs.sidebar_working_shelf_enabled != d.sidebar_working_shelf_enabled,
            "Working section",
        ),
        (
            prefs.diff_files_collapsed != d.diff_files_collapsed,
            "Default diff file state",
        ),
        (
            prefs.diff_ignore_whitespace != d.diff_ignore_whitespace,
            "Diff whitespace changes",
        ),
        (prefs.diff_layout != d.diff_layout, "Diff layout"),
        (prefs.word_wrap != d.word_wrap, "Word wrap"),
        (
            prefs.proactive_panels_enabled != d.proactive_panels_enabled,
            "Open pull requests and changes panels proactively",
        ),
        (
            prefs.pull_request_links_open_in_app != d.pull_request_links_open_in_app,
            "Open pull requests in p0code",
        ),
        (
            prefs.show_skills_in_slash_menu != d.show_skills_in_slash_menu,
            "Show skills in slash menu",
        ),
        (prefs.send_shortcut != d.send_shortcut, "Send shortcut"),
        (
            prefs.follow_up_behavior != d.follow_up_behavior,
            "Follow-up behavior",
        ),
        (
            prefs.tool_call_visibility != d.tool_call_visibility,
            "Tool calls in chat",
        ),
        (
            prefs.confirm_thread_unpin != d.confirm_thread_unpin,
            "Unpin confirmation",
        ),
        (
            prefs.confirm_thread_archive != d.confirm_thread_archive,
            "Archive confirmation",
        ),
        (
            prefs.confirm_terminal_close != d.confirm_terminal_close,
            "Terminal close confirmation",
        ),
        (
            prefs.confirm_thread_delete != d.confirm_thread_delete,
            "Delete confirmation",
        ),
    ]
    .into_iter()
    .filter_map(|(changed, label)| changed.then_some(label))
    .collect()
}

impl P0App {
    pub(crate) fn render_settings(
        &mut self,
        path: &'static str,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let section = find_section(path).unwrap_or(&SECTIONS[0]);
        self.focus_modal(window, cx);
        let search = self.settings_search(window, cx);
        let bounds = self.modal_bounds(window, SETTINGS_SIZE);
        // The web's navigation is an icon rail below its `md` breakpoint.
        let rail = f32::from(window.viewport_size().width) < 768.0;

        let header = self.render_settings_header(section, bounds.sheet, palette, cx);
        let nav = self
            .render_settings_nav(section, &search, rail, palette, cx)
            .rounded_tl(px(bounds.inner_radius()))
            .rounded_bl(px(bounds.inner_radius()));
        let body = self.render_settings_body(section, palette, window, cx);

        let mut column = div()
            .w_full()
            .max_w(px(PAGE_MAX_WIDTH))
            .flex_none()
            .flex()
            .flex_col()
            .gap(px(32.0))
            // The web reserves a 6px scrollbar gutter on each side of its 24px padding.
            .px(px(30.0))
            .pt(px(24.0))
            .pb(px(48.0));
        if let Some(notice) = self.bridge.notice() {
            let bridge = self.bridge.clone();
            column = column.child(
                ui::callout(palette.error, palette.error_surface).child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .child(div().min_w_0().child(SharedString::from(notice)))
                        .child(
                            div()
                                .id("settings-dismiss-notice")
                                .flex_none()
                                .cursor_pointer()
                                .on_click(cx.listener(move |_, _, _, _| bridge.clear_notice()))
                                .child(ui::icon("x", 14.0, palette.error)),
                        ),
                ),
            );
        }
        let column = column.child(body);

        let surface = self.modal.focus.clone();
        let search_field = search.clone();
        let search_focus = search.read(cx).focus_handle(cx);
        let content = div()
            .id("settings")
            // The first Escape in a filled search field clears it, before the popup closes.
            .on_key_down(cx.listener(move |_, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape"
                    && search_field.focus_handle(cx).is_focused(window)
                    && !search_field.read(cx).value().is_empty()
                {
                    search_field.update(cx, |s, cx| s.set_value("", window, cx));
                    cx.notify();
                    cx.stop_propagation();
                }
            }))
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .child(nav)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .flex()
                    .flex_col()
                    .child(header)
                    .child(
                        div()
                            // A new id per page starts each page at its top.
                            .id(SharedString::from(format!(
                                "settings-body-{}",
                                section.path
                            )))
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .overflow_y_scroll()
                            .flex()
                            .flex_col()
                            .items_center()
                            .child(column),
                    ),
            )
            .into_any_element();
        let label = SharedString::from(self.i18n.tr("Settings").to_owned());
        let modal = self.render_app_modal(label, bounds, content, palette, cx);
        // Above the popup, which holds focus until a control takes it.
        div()
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .on_key_down(cx.listener(move |_, event: &KeyDownEvent, window, cx| {
                // Only from the page itself, so typing a slash into a field stays typing.
                if event.keystroke.key == "/" && !rail && surface.is_focused(window) {
                    window.focus(&search_focus, cx);
                    cx.stop_propagation();
                }
            }))
            .child(modal)
            .into_any_element()
    }

    fn settings_search(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some((input, _)) = &self.settings_ui.shell.search {
            return input.clone();
        }
        let placeholder = self.i18n.tr("Search").to_owned();
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let sub = cx.subscribe_in(&input, window, |this, input, event: &InputEvent, _, cx| {
            match event {
                InputEvent::Change => cx.notify(),
                // Enter opens the first match.
                InputEvent::PressEnter { .. } => {
                    let query = input.read(cx).value().to_lowercase();
                    let first = SECTIONS.iter().find(|s| {
                        !query.trim().is_empty() && this.section_matches(s, query.trim())
                    });
                    if let Some(first) = first {
                        this.select_settings_section(first.path, cx);
                    }
                }
                _ => {}
            }
        });
        self.settings_ui.shell.search = Some((input.clone(), sub));
        input
    }

    /// The page's name, or any setting on it, matches the query (the web's settings search).
    fn section_matches(&self, section: &Section, query: &str) -> bool {
        self.i18n.tr(section.label).to_lowercase().contains(query)
            || section.label.to_lowercase().contains(query)
            || !self.setting_hits(section, query).is_empty()
    }

    /// The settings on a page that match the query.
    fn setting_hits(&self, section: &Section, query: &str) -> Vec<&'static str> {
        let translate = |text: &str| self.i18n.tr(text).to_owned();
        super::search::hits(query, section.path, section.label, &translate)
    }

    fn render_settings_header(
        &mut self,
        section: &'static Section,
        sheet: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Div {
        let crumb = |text: &str| {
            ui::text_sm(div())
                .font_weight(FontWeight::MEDIUM)
                .child(SharedString::from(self.i18n.tr(text).to_owned()))
        };
        let breadcrumb = div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(crumb("Settings").text_color(palette.muted_foreground))
            .child(
                crumb("/")
                    .font_weight(FontWeight::NORMAL)
                    .text_color(palette.icon_muted),
            )
            .child(crumb(section.label).min_w_0().truncate());

        let mut actions = div().flex_none().flex().items_center().gap(px(4.0));
        if section.path == "/settings/general" {
            let unchanged = changed_labels(&self.prefs).is_empty();
            let label = self.i18n.tr("Restore device defaults").to_owned();
            // A sheet has room for the icon alone, as below the web's `sm`.
            let shown = if sheet { String::new() } else { label.clone() };
            actions = actions.child(
                ui::ghost_button(palette, "settings-restore", "rotate-ccw", shown)
                    .accessibility_label(label)
                    .when(unchanged, |b| b.opacity(0.64))
                    .on_click(
                        cx.listener(|this, _, window, cx| this.restore_device_defaults(window, cx)),
                    ),
            );
        }
        actions = actions.child(self.render_modal_close(palette, cx));
        // The web's `--settings-header-height`.
        div()
            .w_full()
            .flex_none()
            .h(px(48.0))
            .pl(px(20.0))
            .pr(px(8.0))
            .border_b_1()
            .border_color(palette.border)
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(breadcrumb)
            .child(actions)
    }

    fn restore_device_defaults(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let labels = changed_labels(&self.prefs);
        if labels.is_empty() {
            return;
        }
        let names: Vec<&str> = labels.iter().map(|l| self.i18n.tr(l)).collect();
        let detail = self.i18n.tr_format(
            "This will reset: {settings}.",
            &[("settings", &names.join(", "))],
        );
        let answer = window.prompt(
            PromptLevel::Warning,
            self.i18n.tr("Restore default settings?"),
            Some(&detail),
            &[
                self.i18n.tr("Restore device defaults"),
                self.i18n.tr("Cancel"),
            ],
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            if answer.await != Ok(0) {
                return;
            }
            let _ = this.update_in(cx, |this, window, cx| {
                let prefs = device_defaults(&this.prefs);
                this.set_prefs(prefs, window, cx);
            });
        })
        .detach();
    }

    pub(crate) fn render_project_settings_nav(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let projects = find_section("/settings/projects").unwrap_or(&SECTIONS[0]);
        let search = self.settings_search(window, cx);
        let rail = f32::from(window.viewport_size().width) < 1000.0;
        self.render_settings_nav(projects, &search, rail, palette, cx)
    }

    fn render_settings_nav(
        &mut self,
        current: &'static Section,
        search: &Entity<InputState>,
        rail: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        // The rail has no search field, so it never filters.
        let query = if rail {
            String::new()
        } else {
            search.read(cx).value().to_lowercase()
        };
        let query = query.trim();
        // Rows the web only lists when the server offers what they configure.
        let secrets = self
            .bridge
            .server_config()
            .is_some_and(|config| config.feature_flags["secretProviders"].as_bool() == Some(true));
        // Diagnostics has no row of its own; a search that finds something on it lists it.
        let searching = !query.is_empty();
        let listed = |s: &&Section| {
            (s.path != "/settings/diagnostics" || searching)
                && (s.path != "/settings/secrets" || secrets)
        };

        let field = div()
            .h(px(32.0))
            .flex_none()
            .px(px(8.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(ui::icon("search", 16.0, palette.sidebar_muted_foreground))
            .child(
                ui::text_sm(div())
                    .flex_1()
                    .min_w_0()
                    .child(Input::new(search).appearance(false).px_0()),
            )
            .child(ui::kbd(palette, "/"));

        let mut list = div().flex().flex_col();
        let mut last_group: Option<Option<&str>> = None;
        let mut any = false;
        for section in SECTIONS.iter().filter(listed) {
            if !query.is_empty() && !self.section_matches(section, query) {
                continue;
            }
            // Maintenance onwards is a group of its own, like the web's hidden "More" heading.
            let group = if section.path == "/settings/maintenance" {
                Some("")
            } else {
                section.group
            };
            let new_group = match last_group {
                None => true,
                Some(last) => group.is_some() && group != last,
            };
            let first = !any;
            if new_group {
                if !first {
                    list = list.child(div().h(px(12.0)));
                }
                if rail && !first {
                    list = list.child(div().h(px(1.0)).mb(px(8.0)).bg(palette.sidebar_border));
                }
                if let Some(heading) = section.group.filter(|_| !rail) {
                    list = list.child(
                        ui::text_xs(div())
                            .px(px(8.0))
                            .mb(px(4.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(palette.sidebar_muted_foreground.opacity(0.8))
                            .child(SharedString::from(self.i18n.tr(heading).to_owned())),
                    );
                }
                last_group = Some(group);
            }
            any = true;
            let selected = section.path == nav_path(current.path);
            let color = if selected {
                palette.sidebar_foreground
            } else {
                palette.sidebar_muted_foreground.opacity(0.8)
            };
            let target = section.path;
            list = list.child(
                ui::text_sm(div())
                    .id(SharedString::from(format!("settings-nav-{}", section.path)))
                    .h(px(32.0))
                    .flex_none()
                    .mb(px(4.0))
                    .px(px(tokens::SIDEBAR_ROW_CONTENT_INSET))
                    .rounded(px(tokens::CONTROL_RADIUS))
                    .flex()
                    .items_center()
                    .gap(px(tokens::SIDEBAR_CONTROL_GAP))
                    .cursor_pointer()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(color)
                    .when(selected, |d| d.bg(palette.sidebar_row_selected))
                    .when(!selected, |d| d.hover(|s| s.bg(palette.sidebar_row_hover)))
                    .on_click(
                        cx.listener(move |this, _, _, cx| this.select_settings_section(target, cx)),
                    )
                    .when(rail, |d| {
                        let tip = SharedString::from(self.i18n.tr(section.label).to_owned());
                        d.justify_center().hint(tip)
                    })
                    .child(
                        gpui_kit::svg()
                            .path(icon_path(section.path))
                            .flex_none()
                            .size(px(16.0))
                            .text_color(if selected {
                                palette.sidebar_foreground
                            } else {
                                palette.sidebar_icon
                            }),
                    )
                    .when(!rail, |d| {
                        d.child(
                            div()
                                .min_w_0()
                                .truncate()
                                .child(SharedString::from(self.i18n.tr(section.label).to_owned())),
                        )
                    }),
            );
            // The settings that matched, when it was not the page's own name that did.
            let named = self.i18n.tr(section.label).to_lowercase().contains(query)
                || section.label.to_lowercase().contains(query);
            if searching && !rail && !named {
                let hits = self.setting_hits(section, query);
                let mut found = div()
                    .id(SharedString::from(format!("settings-hits-{target}")))
                    .cursor_pointer()
                    .on_click(
                        cx.listener(move |this, _, _, cx| this.select_settings_section(target, cx)),
                    )
                    .hover(|style| style.bg(palette.sidebar_row_hover))
                    .rounded(px(tokens::CONTROL_RADIUS))
                    .flex()
                    .flex_col()
                    .pl(px(tokens::SIDEBAR_ROW_CONTENT_INSET + 24.0))
                    .pr(px(tokens::SIDEBAR_ROW_CONTENT_INSET))
                    .mb(px(4.0));
                for title in hits.iter().take(3) {
                    found = found.child(
                        ui::text_xs(div())
                            .truncate()
                            .text_color(palette.sidebar_muted_foreground)
                            .child(SharedString::from(self.i18n.tr(title).to_owned())),
                    );
                }
                if hits.len() > 3 {
                    found = found.child(
                        ui::text_xs(div())
                            .text_color(palette.sidebar_muted_foreground.opacity(0.7))
                            .child(SharedString::from(format!("+{}", hits.len() - 3))),
                    );
                }
                list = list.child(found);
            }
        }
        if !any {
            list = list.child(
                ui::text_xs(div())
                    .py(px(24.0))
                    .flex()
                    .justify_center()
                    .text_color(palette.sidebar_muted_foreground)
                    .child(SharedString::from(
                        self.i18n.tr("No settings found").to_owned(),
                    )),
            );
        }

        // The search field stays put; the list scrolls under it.
        div()
            .id("settings-nav")
            .w(px(if rail { NAV_RAIL_WIDTH } else { NAV_WIDTH }))
            .flex_none()
            .h_full()
            .min_h_0()
            .bg(palette.sidebar)
            .border_r_1()
            .border_color(palette.border)
            .flex()
            .flex_col()
            .when(!rail, |d| {
                d.child(
                    div()
                        .flex_none()
                        .px(px(tokens::SIDEBAR_CONTENT_INSET))
                        .pt(px(tokens::SIDEBAR_CONTENT_INSET))
                        .pb(px(tokens::SIDEBAR_CONTENT_INSET))
                        .child(field),
                )
            })
            .child(
                div().flex_1().min_h_0().child(
                    div()
                        .id("settings-nav-list")
                        .size_full()
                        .px(px(tokens::SIDEBAR_CONTENT_INSET))
                        .when(rail, |d| d.pt(px(tokens::SIDEBAR_CONTENT_INSET)))
                        .pb(px(tokens::SIDEBAR_CONTENT_INSET))
                        .child(list)
                        .overflow_y_scrollbar(),
                ),
            )
    }

    fn render_settings_body(
        &mut self,
        section: &'static Section,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match section.path {
            "/settings/general" => self.render_general(palette, cx).into_any_element(),
            "/settings/appearance" => self.render_appearance(palette, cx).into_any_element(),
            "/settings/chat" => self.render_chat_settings(palette, cx).into_any_element(),
            "/settings/diffs" => self.render_diffs_settings(palette, cx).into_any_element(),
            "/settings/keybindings" => self
                .render_keybindings(palette, window, cx)
                .into_any_element(),
            "/settings/tools" => self.render_tools(palette, window, cx),
            "/settings/providers" => self
                .render_providers(palette, window, cx)
                .into_any_element(),
            "/settings/threads" => self
                .render_threads_settings(palette, window, cx)
                .into_any_element(),
            "/settings/scheduled-tasks" => {
                self.render_scheduled_tasks(palette, cx).into_any_element()
            }
            "/settings/projects" => self
                .render_projects_settings(palette, cx)
                .into_any_element(),
            "/settings/source-control" => self
                .render_source_control_settings(palette, window, cx)
                .into_any_element(),
            "/settings/worktrees" => self
                .render_worktrees_settings(palette, window, cx)
                .into_any_element(),
            "/settings/connections" => self.render_connections(palette, cx).into_any_element(),
            "/settings/snap-shot" => self
                .render_snap_shot_settings(palette, cx)
                .into_any_element(),
            "/settings/voice" => self.render_voice(palette, window, cx).into_any_element(),
            "/settings/browser" => self.render_browser_settings(palette, cx).into_any_element(),
            "/settings/devices" => self.render_devices(palette, window, cx).into_any_element(),
            "/settings/deploy" => self.render_deploy(palette, window, cx).into_any_element(),
            "/settings/secrets" => self.render_secrets(palette, window, cx).into_any_element(),
            "/settings/access" => self.render_access_settings(palette, cx).into_any_element(),
            "/settings/plugins" => self.render_plugins(palette, window, cx).into_any_element(),
            "/settings/maintenance" => self
                .render_maintenance(palette, window, cx)
                .into_any_element(),
            "/settings/labs" => self.render_labs(palette, window, cx).into_any_element(),
            "/settings/about" => self.render_about(palette, cx).into_any_element(),
            "/settings/archived" => self.render_archived(palette, cx).into_any_element(),
            "/settings/diagnostics" => self.render_diagnostics(palette, cx).into_any_element(),
            super::LICENSES_PATH => self.render_licenses(palette, window, cx).into_any_element(),
            _ => {
                let url = web_url(self.bridge.server(), section.path);
                ui::section(palette, self.i18n.tr(section.label).to_owned())
                    .row(
                        ui::row(
                            palette,
                            self.i18n.tr("Not in the native client yet.").to_owned(),
                        )
                        .control(web_control(url, |url| {
                            ui::button(
                                palette,
                                "settings-open-web",
                                self.i18n.tr("Open in browser").to_owned(),
                            )
                            .on_click(move |_, _, cx| crate::external::open(&url, cx))
                        })),
                    )
                    .into_any_element()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_resets_every_listed_preference_and_keeps_the_sidebar() {
        let prefs = LocalPrefs {
            theme: crate::theme::ThemePreference::Dark,
            language: Some("ja".to_owned()),
            sidebar_hidden: true,
            confirm_thread_delete: false,
            ..LocalPrefs::default()
        };
        assert_eq!(
            changed_labels(&prefs),
            ["Theme", "Language", "Delete confirmation"]
        );
        let restored = device_defaults(&prefs);
        assert!(restored.sidebar_hidden);
        assert!(changed_labels(&restored).is_empty());
    }
}
