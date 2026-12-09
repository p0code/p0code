//! The command palette window, laid out like the web's: a search field, headed groups of rows
//! with icons, shortcuts and submenu arrows, and a footer of key hints.

use gpui_kit::component::command::{Command, CommandGroup, CommandItem, CommandState};
use gpui_kit::component::input::{Backspace, Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, AppContext as _, BoxShadow, Context, Entity, FontWeight, HighlightStyle, Hsla,
    InteractiveElement as _, IntoElement as _, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, StyledText, Subscription, Window, div, point, px,
    svg,
};
use p0_client::EnvKey;
use p0_i18n::Key;
use p0_protocol::ThreadShell;
use p0_theme as tokens;

use super::{P0App, PageKind};
use crate::composer::available_models;
use crate::palette::{
    PaletteAction, PaletteGroup, PaletteItem, PaletteMenu, sections, shortcut_label,
};
use crate::right_panel::PanelTab;
use crate::settings::{SECTIONS, section_icon_path};
use crate::theme::AppPalette;

/// The web's `max-w-xl` dialog.
const WIDTH: f32 = 576.0;
const MAX_HEIGHT: f32 = 420.0;
/// The search field's block and the footer, which the list shares the height with.
const SEARCH_HEIGHT: f32 = 49.0;
const FOOTER_HEIGHT: f32 = 41.0;

pub struct Palette {
    state: Entity<CommandState>,
    input: Entity<InputState>,
    items: Vec<PaletteItem>,
    menu: Option<PaletteMenu>,
    sections: Vec<(PaletteGroup, Vec<usize>)>,
    _sub: Subscription,
}

/// Everything one row draws, owned by its element builder.
struct RowView {
    label: SharedString,
    strong: Option<String>,
    detail: Option<SharedString>,
    icon: Option<SharedString>,
    /// The project's initials and tint.
    monogram: Option<(SharedString, Hsla)>,
    shortcut: Option<SharedString>,
    submenu: bool,
}

fn draw_row(row: &RowView, colors: &AppPalette) -> AnyElement {
    let monogram = |size: f32| {
        row.monogram.as_ref().map(|(text, tint)| {
            div()
                .flex_none()
                .size(px(size))
                .rounded(px(tokens::RADIUS_SM))
                .flex()
                .items_center()
                .justify_center()
                .bg(tint.opacity(0.14))
                .text_color(*tint)
                .text_size(px(size * 0.5))
                .line_height(px(size * 0.5))
                .font_weight(FontWeight::BOLD)
                .child(text.clone())
        })
    };
    let icon_slot = div()
        .flex_none()
        .w(px(16.0))
        .h(px(20.0))
        .flex()
        .items_center()
        .justify_center();
    let leading = match &row.icon {
        Some(path) => icon_slot.child(
            svg()
                .path(path.clone())
                .size(px(16.0))
                .text_color(colors.muted_foreground),
        ),
        None => icon_slot.children(monogram(16.0)),
    };
    let bold = row.strong.as_ref().and_then(|strong| {
        let start = row.label.find(strong.as_str())?;
        Some((
            start..start + strong.len(),
            HighlightStyle {
                font_weight: Some(FontWeight::SEMIBOLD),
                ..Default::default()
            },
        ))
    });
    let mut text = div().flex_1().min_w_0().flex().flex_col().child(
        div()
            .truncate()
            .line_height(px(tokens::TEXT_SM.line_height))
            .child(StyledText::new(row.label.clone()).with_highlights(bold)),
    );
    if let Some(detail) = &row.detail {
        text = text.child(
            div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .text_size(px(tokens::TEXT_XS.size))
                .line_height(px(tokens::TEXT_XS.line_height))
                .text_color(colors.muted_foreground.opacity(0.7))
                .when(row.icon.is_some(), |d| d.children(monogram(12.0)))
                .child(div().min_w_0().truncate().child(detail.clone())),
        );
    }
    div()
        .flex_1()
        .min_w_0()
        .flex()
        .items_start()
        .gap(px(8.0))
        .child(leading)
        .child(text)
        .children(row.shortcut.clone().map(|shortcut| {
            div()
                .flex_none()
                .text_size(px(tokens::TEXT_XS.size))
                .line_height(px(tokens::TEXT_SM.line_height))
                .font_weight(FontWeight::MEDIUM)
                .text_color(colors.secondary_label)
                .child(shortcut)
        }))
        .when(row.submenu, |d| {
            d.child(
                svg()
                    .path("icons/chevron-right.svg")
                    .flex_none()
                    .mt(px(2.0))
                    .size(px(16.0))
                    .text_color(colors.muted_foreground.opacity(0.7)),
            )
        })
        .into_any_element()
}

impl P0App {
    fn project_title(&self, project_id: &str) -> Option<String> {
        self.shell
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .map(|p| p.title.clone())
    }

    fn palette_items(&self) -> Vec<PaletteItem> {
        let t = |s: &str| self.i18n.tr(s).to_owned();
        let item = |group, label: String, action| PaletteItem {
            group,
            label,
            detail: String::new(),
            show_detail: false,
            strong: None,
            icon: None,
            project: None,
            shortcut: None,
            action,
        };
        let mut items = Vec::new();
        let mut action = |label: String, icon: &str, key: Option<&str>, run: PaletteAction| {
            let mut row = item(PaletteGroup::Actions, label, run);
            row.icon = Some(format!("icons/{icon}.svg"));
            row.shortcut = key.map(shortcut_label);
            items.push(row);
        };

        let current = self
            .selected_thread_id
            .as_deref()
            .and_then(|id| self.selected_shell().thread_by_id(id))
            .map(|thread| thread.project_id.as_str())
            .or(self.draft_project_id.as_deref())
            .and_then(|id| Some((id.to_owned(), self.project_title(id)?)));
        if let Some((id, title)) = &current {
            action(
                self.i18n
                    .tr_format("New thread in {project}", &[("project", title)]),
                "square-pen",
                Some("N"),
                PaletteAction::NewThreadIn(id.clone()),
            );
        }
        if !self.shell.projects.is_empty() {
            action(
                t("New thread in..."),
                "square-pen",
                None,
                PaletteAction::OpenMenu(PaletteMenu::Projects),
            );
        }
        if self.can_create_new_project() {
            action(
                t("New project"),
                "folder-git-2",
                None,
                PaletteAction::NewProject,
            );
        }
        action(
            t("Add project"),
            "folder-plus",
            None,
            PaletteAction::AddProject,
        );
        if self.scratch_root().is_some() {
            action(
                t("New thread without a project"),
                "message-square-dashed",
                None,
                PaletteAction::NewScratchThread,
            );
        }
        action(
            t("Toggle Sidebar"),
            "panel-left",
            Some("B"),
            PaletteAction::ToggleSidebar,
        );
        action(
            t("Focus composer"),
            "text-cursor-input",
            Some("L"),
            PaletteAction::FocusComposer,
        );
        action(
            t("Terminal"),
            "terminal",
            Some("J"),
            PaletteAction::ToggleTerminal,
        );
        action(
            t("Changes"),
            "file-diff",
            Some("D"),
            PaletteAction::TogglePanel(PanelTab::Diff),
        );
        action(
            t("Files"),
            "folder",
            None,
            PaletteAction::TogglePanel(PanelTab::Files),
        );
        action(
            t("Preview"),
            "globe",
            None,
            PaletteAction::TogglePanel(PanelTab::Preview),
        );
        let config = self.bridge.server_config_for(self.composer_env());
        let models = available_models(config.as_deref());
        if !models.is_empty() {
            action(
                t("Models"),
                "box",
                None,
                PaletteAction::OpenMenu(PaletteMenu::Models),
            );
        }
        action(
            t("Change appearance"),
            "palette",
            None,
            PaletteAction::OpenSettings("/settings/appearance"),
        );
        action(
            t("Open settings"),
            "settings",
            Some(","),
            PaletteAction::OpenSettings(SECTIONS[0].path),
        );
        for kind in PageKind::ALL {
            if self.page_reachable(kind) {
                action(
                    t(kind.palette_title()),
                    kind.icon(),
                    None,
                    PaletteAction::OpenPage(kind),
                );
            }
        }
        let context_project = self
            .project_page
            .target
            .as_ref()
            .filter(|_| self.view == super::View::Project)
            .cloned()
            .or_else(|| {
                self.selected_project_id
                    .as_ref()
                    .map(|id| super::ProjectTarget {
                        env: self.selected_env.clone(),
                        id: id.clone(),
                    })
            })
            .or_else(|| {
                self.draft_project_id
                    .as_ref()
                    .map(|id| super::ProjectTarget {
                        env: self.draft_env.clone(),
                        id: id.clone(),
                    })
            })
            .or_else(|| {
                self.shell.projects.first().map(|p| super::ProjectTarget {
                    env: EnvKey::Local,
                    id: p.id.clone(),
                })
            });
        if let Some(target) = context_project {
            action(
                t("Project settings"),
                "folder",
                None,
                PaletteAction::OpenProject(target),
            );
        }
        action(
            t("Open usage"),
            "chart-no-axes-column",
            Some("U"),
            PaletteAction::OpenUsage,
        );
        if let Some(id) = self
            .selected_thread_id
            .clone()
            .filter(|_| self.linked.is_none() && self.can_share_with_guest())
        {
            action(
                t("Share with guest"),
                "user-plus",
                None,
                PaletteAction::ShareWithGuest(id),
            );
        }
        if let Some(id) = self
            .selected_thread_id
            .clone()
            .filter(|_| self.linked.is_none())
            .filter(|id| {
                self.selected_shell().thread_by_id(id).is_some_and(|t| {
                    self.can_continue_elsewhere(&self.selected_env, t) && !t.status.is_active()
                })
            })
        {
            action(
                t("Continue on another machine…"),
                "monitor-up",
                None,
                PaletteAction::ContinueElsewhere(id),
            );
        }
        if let Some(id) = self
            .selected_thread_id
            .clone()
            .filter(|_| self.linked.is_none() && self.can_set_thread_team(&self.selected_env))
            .filter(|id| self.selected_shell().thread_by_id(id).is_some())
        {
            action(
                t("Thread team"),
                "users",
                None,
                PaletteAction::ThreadTeam(id),
            );
        }
        if let Some(id) = self
            .selected_thread_id
            .clone()
            .filter(|_| self.linked.is_none())
            .filter(|id| {
                self.selected_shell()
                    .thread_by_id(id)
                    .is_some_and(|t| self.can_count_context(&self.selected_env, t))
            })
        {
            action(
                t("What fills the context"),
                "gauge",
                None,
                PaletteAction::ContextBreakdown(id),
            );
        }
        action(
            t("Use p0code in another app (MCP)"),
            "plug",
            None,
            PaletteAction::UseInAnotherApp,
        );
        action(t("Reconnect"), "refresh-cw", None, PaletteAction::Reconnect);
        if let Some(first) = items.first_mut() {
            first.strong = current.map(|(_, title)| title);
        }

        if self.can_create_new_project() {
            let mut row = item(
                PaletteGroup::Projects,
                t("New project"),
                PaletteAction::NewProject,
            );
            row.detail = t("Start a new Git repository from a name");
            row.icon = Some("icons/folder-git-2.svg".to_owned());
            items.push(row);
        }
        for group in self.picker_groups() {
            let label = self.group_label(&group);
            let mut row = item(
                PaletteGroup::Projects,
                label.clone(),
                PaletteAction::NewThreadIn(group.representative.id.clone()),
            );
            row.detail = t("New thread");
            row.project = Some(label);
            items.push(row);
        }
        for model in models {
            let mut row = item(
                PaletteGroup::Models,
                format!("{} · {}", model.provider_label, model.model_label),
                PaletteAction::SwitchModel(model.to_selection()),
            );
            row.detail = model.model_slug.clone();
            row.icon = Some("icons/box.svg".to_owned());
            items.push(row);
        }
        for section in &SECTIONS {
            let mut row = item(
                PaletteGroup::Settings,
                t(section.label),
                PaletteAction::OpenSettings(section.path),
            );
            row.detail = t("Settings");
            row.icon = Some(section_icon_path(section.path).to_string());
            items.push(row);
        }

        let mut threads: Vec<&ThreadShell> = self
            .shell
            .threads
            .iter()
            .filter(|t| t.deleted_at.is_none() && t.archived_at.is_none())
            .collect();
        threads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        for thread in threads {
            let title = if thread.title.trim().is_empty() {
                self.i18n.get(Key::UntitledThread).to_owned()
            } else {
                thread.title.clone()
            };
            let mut row = item(
                PaletteGroup::Threads,
                title,
                PaletteAction::OpenThread(thread.id.clone()),
            );
            let project = self.project_title(&thread.project_id);
            row.detail = [
                project.clone(),
                thread.branch.clone(),
                Some(super::sidebar::relative_time(
                    &thread.updated_at,
                    &self.i18n,
                )),
            ]
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
            row.show_detail = true;
            row.icon = Some("icons/message-square.svg".to_owned());
            row.project = project;
            items.push(row);
        }
        // The paired environments' projects and threads, each marked with where it is.
        for view in self.bridge.remote_environments() {
            let env = EnvKey::Remote(view.id.clone());
            let shell = self.shell_of(&env);
            for project in shell.projects.iter().filter(|p| p.archived_at.is_none()) {
                let mut row = item(
                    PaletteGroup::Projects,
                    format!("{} · {}", project.title, view.label),
                    PaletteAction::NewThreadInRemote(view.id.clone(), project.id.clone()),
                );
                row.detail = t("New thread");
                row.project = Some(project.title.clone());
                items.push(row);
            }
            let mut threads: Vec<&ThreadShell> = shell
                .threads
                .iter()
                .filter(|t| t.deleted_at.is_none() && t.archived_at.is_none())
                .collect();
            threads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
            for thread in threads {
                let title = if thread.title.trim().is_empty() {
                    self.i18n.get(Key::UntitledThread).to_owned()
                } else {
                    thread.title.clone()
                };
                let mut row = item(
                    PaletteGroup::Threads,
                    title,
                    PaletteAction::OpenRemoteThread(view.id.clone(), thread.id.clone()),
                );
                let project = shell
                    .projects
                    .iter()
                    .find(|p| p.id == thread.project_id)
                    .map(|p| p.title.clone());
                row.detail = [
                    project.clone(),
                    Some(view.label.clone()),
                    Some(super::sidebar::relative_time(
                        &thread.updated_at,
                        &self.i18n,
                    )),
                ]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
                row.show_detail = true;
                row.icon = Some("icons/message-square.svg".to_owned());
                row.project = project;
                items.push(row);
            }
        }
        items
    }

    pub(super) fn toggle_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.palette.is_some() {
            return self.close_palette(window, cx);
        }
        let placeholder = self
            .i18n
            .tr("Search commands, projects, and threads...")
            .to_owned();
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let sub = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::Change) {
                this.palette_refresh(window, cx);
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        let items = self.palette_items();
        self.palette = Some(Palette {
            state: cx.new(|cx| CommandState::new(window, cx)),
            sections: sections("", None, &items),
            input,
            items,
            menu: None,
            _sub: sub,
        });
        cx.notify();
    }

    fn close_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Kept while it fades out.
        self.motion.leaving_palette = self.palette.take();
        window.focus(&self.focus, cx);
        // Over settings, the page takes the keyboard back.
        self.modal.take_focus = self.modal_open();
        cx.notify();
    }

    /// Lists the rows for the current query and menu, with the first one highlighted.
    fn palette_refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(p) = self.palette.as_mut() else {
            return;
        };
        let query = p.input.read(cx).value();
        p.sections = sections(&query, p.menu, &p.items);
        // A fresh list state starts at the first row.
        p.state = cx.new(|cx| CommandState::new(window, cx));
        cx.notify();
    }

    fn palette_menu(
        &mut self,
        menu: Option<PaletteMenu>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let placeholder = self.i18n.tr(if menu.is_some() {
            "Search..."
        } else {
            "Search commands, projects, and threads..."
        });
        let placeholder = placeholder.to_owned();
        let Some(p) = self.palette.as_mut() else {
            return;
        };
        p.menu = menu;
        p.input.update(cx, |input, cx| {
            input.set_value("", window, cx);
            input.set_placeholder(placeholder, window, cx);
        });
        self.palette_refresh(window, cx);
    }

    fn palette_confirm(
        &mut self,
        section: usize,
        row: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(action) = self.palette.as_ref().and_then(|p| {
            let ix = *p.sections.get(section)?.1.get(row)?;
            Some(p.items.get(ix)?.action.clone())
        }) else {
            return;
        };
        if let PaletteAction::OpenMenu(menu) = action {
            return self.palette_menu(Some(menu), window, cx);
        }
        self.close_palette(window, cx);
        // These act on the page behind a modal, so it closes first.
        if matches!(
            action,
            PaletteAction::ToggleSidebar
                | PaletteAction::FocusComposer
                | PaletteAction::ToggleTerminal
                | PaletteAction::TogglePanel(_)
                | PaletteAction::SwitchModel(_)
        ) {
            self.close_modal(cx);
        }
        match action {
            PaletteAction::OpenThread(id) => self.open_thread(id, cx),
            PaletteAction::OpenRemoteThread(env, id) => {
                self.open_thread_in(EnvKey::Remote(env), id, cx)
            }
            PaletteAction::NewThreadInRemote(env, project) => {
                self.open_draft_in(EnvKey::Remote(env), project, window, cx)
            }
            PaletteAction::NewThreadIn(project) => self.start_new_thread(Some(project), window, cx),
            PaletteAction::NewScratchThread => self.start_scratch_thread(cx),
            PaletteAction::AddProject => self.open_add_project(window, cx),
            PaletteAction::NewProject => self.open_new_project(window, cx),
            PaletteAction::ShareWithGuest(id) => self.open_guest_share(id, window, cx),
            PaletteAction::ThreadTeam(id) => self.open_thread_team(id, window, cx),
            PaletteAction::ContextBreakdown(id) => {
                let env = self.selected_env.clone();
                self.open_context_breakdown(env, id, window, cx)
            }
            PaletteAction::ContinueElsewhere(id) => {
                let env = self.selected_env.clone();
                self.open_handoff_dialog(env, id, None, window, cx)
            }
            PaletteAction::UseInAnotherApp => self.open_use_in_another_app(window, cx),
            PaletteAction::SwitchModel(selection) => self.pick_model(selection, cx),
            PaletteAction::OpenSettings(path) => self.open_settings(path, cx),
            PaletteAction::OpenProject(target) => self.open_project_page(target, window, cx),
            PaletteAction::OpenUsage => self.open_usage(cx),
            PaletteAction::OpenPage(kind) => {
                self.close_modal(cx);
                self.open_page(kind, window, cx)
            }
            PaletteAction::ToggleSidebar => self.toggle_sidebar(window, cx),
            PaletteAction::FocusComposer => self.focus_composer(window, cx),
            PaletteAction::ToggleTerminal => self.toggle_terminal(window, cx),
            PaletteAction::TogglePanel(tab) => self.toggle_right_panel(tab, cx),
            PaletteAction::Reconnect => self.bridge.reconnect_now(),
            PaletteAction::OpenMenu(_) => {}
        }
        cx.notify();
    }

    fn palette_row(&self, item: &PaletteItem, colors: &AppPalette) -> CommandItem {
        let view = RowView {
            label: item.label.clone().into(),
            strong: item.strong.clone(),
            detail: item.show_detail.then(|| item.detail.clone().into()),
            icon: item.icon.clone().map(SharedString::from),
            monogram: item.project.as_deref().map(|title| {
                let (text, color) = tokens::project_identity(title);
                let tint = if colors.dark { color.dark } else { color.light };
                (text.into(), gpui_kit::rgba(tint).into())
            }),
            shortcut: item.shortcut.clone().map(SharedString::from),
            submenu: matches!(item.action, PaletteAction::OpenMenu(_)),
        };
        let colors = *colors;
        CommandItem::new()
            .label(item.label.clone())
            .child(move |_, _| draw_row(&view, &colors))
    }

    fn palette_footer(&self, in_menu: bool, colors: &AppPalette) -> AnyElement {
        let cap = || {
            div()
                .flex_none()
                .h(px(20.0))
                .min_w(px(20.0))
                .px(px(4.0))
                .rounded(px(tokens::RADIUS_SM))
                .flex()
                .items_center()
                .justify_center()
                .bg(colors.foreground.opacity(0.08))
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(colors.foreground)
        };
        let key = |text: &str| cap().child(SharedString::from(text.to_owned()));
        let arrow = |name: &str| {
            cap().child(
                svg()
                    .path(SharedString::from(format!("icons/{name}.svg")))
                    .size(px(12.0))
                    .text_color(colors.foreground),
            )
        };
        let hint = |keys: Vec<gpui_kit::Div>, label: &str| {
            div()
                .flex()
                .items_center()
                .gap(px(4.0))
                .children(keys)
                .child(SharedString::from(self.i18n.tr(label).to_owned()))
        };
        div()
            .w_full()
            .h(px(FOOTER_HEIGHT))
            .px(px(tokens::COMMAND_CONTENT_INSET))
            .border_t_1()
            .border_color(colors.foreground.opacity(0.07))
            .bg(colors.foreground.opacity(0.025))
            .flex()
            .items_center()
            .gap(px(12.0))
            .text_size(px(tokens::TEXT_SM.size))
            .line_height(px(tokens::TEXT_SM.line_height))
            .font_weight(FontWeight::MEDIUM)
            .text_color(colors.muted_foreground)
            .child(hint(
                vec![arrow("arrow-up"), arrow("arrow-down")],
                "Navigate",
            ))
            .child(hint(vec![key("Enter")], "Select"))
            .when(in_menu, |d| d.child(hint(vec![key("Backspace")], "Back")))
            .child(hint(vec![key("Esc")], "Close"))
            .into_any_element()
    }

    pub(super) fn render_palette(
        &self,
        colors: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        // A closed palette is drawn without input while it fades out.
        let (p, interactive) = match &self.palette {
            Some(p) => (p, true),
            None => (self.motion.leaving_palette.as_ref()?, false),
        };
        let fade = self.motion.palette;
        let searching = !p.input.read(cx).value().trim().is_empty();
        let viewport = f32::from(window.viewport_size().height);
        // The web places the dialog a tenth of the way down.
        let top = (viewport * 0.1).max(16.0);
        let list_height =
            MAX_HEIGHT.min(viewport - 2.0 * top) - SEARCH_HEIGHT - FOOTER_HEIGHT - 4.0;

        let input = p.input.clone();
        let muted = colors.icon_muted;
        let empty_text = SharedString::from(
            self.i18n
                .tr("No matching commands, projects, or threads.")
                .to_owned(),
        );
        let empty_color = colors.muted_foreground;
        let view = cx.entity();
        let on_confirm = view.clone();
        let on_cancel = view;
        let mut command = Command::new(&p.state)
            .searchable(false)
            .filterable(false)
            .bordered(false)
            .bg(Hsla::transparent_black())
            .px(px(4.0))
            // Rows take their 4px corners from this, less the list's inset.
            .rounded(px(8.0))
            .max_h(px(list_height.max(0.0)))
            .header(move |_, _, _| {
                div()
                    .w_full()
                    .h(px(SEARCH_HEIGHT))
                    .px(px(14.0))
                    .pt(px(6.0))
                    .child(
                        div()
                            .h(px(36.0))
                            .flex()
                            .items_center()
                            .gap(px(7.0))
                            .child(
                                svg()
                                    .path("icons/search.svg")
                                    .flex_none()
                                    .size(px(16.0))
                                    .text_color(muted),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_size(px(tokens::TEXT_SM.size))
                                    .child(Input::new(&input).appearance(false).px_0()),
                            ),
                    )
            })
            .empty(move |_, _, _| {
                div()
                    .w_full()
                    .py(px(40.0))
                    .flex()
                    .justify_center()
                    .text_size(px(tokens::TEXT_SM.size))
                    .text_color(empty_color)
                    .child(empty_text.clone())
            })
            .on_confirm(move |ix, window, cx| {
                on_confirm.update(cx, |this, cx| {
                    this.palette_confirm(ix.section, ix.row, window, cx)
                });
            })
            .on_cancel(move |window, cx| {
                on_cancel.update(cx, |this, cx| this.close_palette(window, cx));
            });
        for (group, rows) in &p.sections {
            let heading = self.i18n.tr(group.heading(searching)).to_owned();
            command = command.group(
                CommandGroup::new().label(heading).items(
                    rows.iter()
                        .filter_map(|&ix| p.items.get(ix))
                        .map(|item| self.palette_row(item, colors)),
                ),
            );
        }

        let in_menu = p.menu.is_some();
        let dialog = div()
            .id("palette")
            .w(px(WIDTH))
            .max_w_full()
            .flex()
            .flex_col()
            .rounded(px(tokens::RADIUS_X2XL))
            .bg(colors.background)
            .border_1()
            .border_color(colors.foreground.opacity(0.1))
            .shadow(vec![BoxShadow {
                // gpui spreads this wider than the browser, so it is lighter than the web's .65.
                color: Hsla::black().opacity(0.4 * fade * fade),
                offset: point(px(0.0), px(24.0)),
                blur_radius: px(64.0),
                spread_radius: px(-24.0),
                inset: false,
            }])
            .overflow_hidden()
            .opacity(fade)
            .on_click(|_, _, cx| cx.stop_propagation())
            // Backspace in an empty field leaves a submenu.
            .capture_action(cx.listener(|this, _: &Backspace, window, cx| {
                let leave = this
                    .palette
                    .as_ref()
                    .is_some_and(|p| p.menu.is_some() && p.input.read(cx).value().is_empty());
                if leave {
                    cx.stop_propagation();
                    this.palette_menu(None, window, cx);
                }
            }))
            .child(command)
            .child(self.palette_footer(in_menu, colors));

        Some(
            div()
                .id("palette-backdrop")
                .absolute()
                .inset_0()
                .flex()
                .justify_center()
                .items_start()
                .px(px(16.0))
                .pt(px(top))
                // The web also blurs what is behind; gpui cannot.
                .bg(colors.backdrop.opacity(colors.backdrop.a * fade))
                .when(interactive, |d| {
                    d.occlude()
                        .on_click(cx.listener(|this, _, window, cx| this.close_palette(window, cx)))
                })
                .child(dialog)
                .into_any_element(),
        )
    }
}
