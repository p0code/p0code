//! The workspace title row above the chat (`[data-chat-header]` and `ChatHeader` in the web app):
//! a project / thread breadcrumb and the panel toggles.

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{ContextMenuExt as _, DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Anchor, AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    MouseButton, ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    Window, div, px, svg,
};
use p0_theme as tokens;

use super::P0App;
use super::titlebar::titlebar_button;
use crate::right_panel::PanelTab;
use crate::theme::AppPalette;

impl P0App {
    pub(super) fn render_chat_header(
        &self,
        palette: &AppPalette,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let thread = self
            .selected_thread_id
            .as_deref()
            .and_then(|id| self.selected_shell().thread_by_id(id));
        let project = match thread {
            Some(thread) => self
                .selected_shell()
                .projects
                .iter()
                .find(|p| p.id == thread.project_id),
            None => self.draft_project(),
        };
        // The header holds the window controls once the sidebar has slid away.
        let sidebar_hidden = self.sidebar_width() <= 0.0;
        let row = div()
            .id("chat-header")
            .relative()
            .w_full()
            .flex_none()
            .h(px(tokens::WORKSPACE_TOPBAR_HEIGHT))
            .flex()
            .items_center()
            .gap(px(8.0))
            .pl(px(if sidebar_hidden {
                self.titlebar_inset(window)
            } else {
                20.0
            }))
            .pr(px(tokens::WORKSPACE_GUTTER))
            .bg(palette.background)
            .when(sidebar_hidden, |d| {
                d.child(self.render_titlebar_controls(palette, window, cx))
            });

        let crumb = |text: SharedString| {
            div()
                .min_w_0()
                .truncate()
                .text_size(px(tokens::TEXT_SM.size))
                .line_height(px(tokens::TEXT_SM.line_height))
                .font_weight(FontWeight::MEDIUM)
                .child(text)
        };

        let title = self
            .thread
            .projection
            .as_ref()
            .map(|p| p.thread.title.clone())
            .or_else(|| thread.map(|t| t.title.clone()))
            .or_else(|| {
                self.draft_project_id
                    .as_ref()
                    .map(|_| self.i18n.tr("New thread").to_owned())
            });
        let Some(title) = title else {
            // The web's `NoActiveThreadState` header.
            return self
                .drag_region(row, cx)
                .border_b_1()
                .border_color(palette.border)
                .child(
                    div()
                        .text_size(px(tokens::TEXT_XS.size))
                        .text_color(palette.muted_foreground.opacity(0.5))
                        .child(SharedString::from(
                            self.i18n.tr("No active thread").to_owned(),
                        )),
                )
                .into_any_element();
        };

        let mut crumbs = div().flex_1().min_w_0().flex().items_center().gap(px(12.0));
        if let Some(project) = project {
            let name = self.project_label(project);
            let id = project.id.clone();
            let muted = palette.muted_foreground;
            let hover = palette.foreground;
            crumbs = crumbs
                .child(
                    div()
                        .id("header-project")
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .min_w_0()
                        .max_w(px(240.0))
                        .cursor_pointer()
                        .text_color(muted)
                        .hover(move |s| s.text_color(hover))
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.start_new_thread(Some(id.clone()), window, cx)
                        }))
                        .child(self.project_icon(project, 14.0, palette))
                        .child(crumb(name.into())),
                )
                .child(
                    crumb("/".into())
                        .flex_none()
                        .font_weight(FontWeight::NORMAL)
                        .text_color(palette.icon_muted),
                );
        }

        let title = SharedString::from(if title.trim().is_empty() {
            self.i18n.tr("Untitled thread").to_owned()
        } else {
            title
        });
        let title_slot = div().flex_1().min_w(px(40.0)).flex();
        crumbs = crumbs.child(match thread {
            // The title opens the thread's actions, as a click or a right click on the web.
            Some(thread) => {
                let chevron_color = palette.muted_foreground;
                title_slot
                    .child(
                        Button::new("header-title")
                            .text()
                            .min_w_0()
                            .max_w_full()
                            .child(
                                div()
                                    .group("header-title")
                                    .min_w_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(4.0))
                                    .child(crumb(title).text_color(palette.foreground))
                                    .child(
                                        div()
                                            .flex_none()
                                            .invisible()
                                            .group_hover("header-title", |s| s.visible())
                                            .child(
                                                svg()
                                                    .path("icons/chevron-down.svg")
                                                    .size(px(14.0))
                                                    .text_color(chevron_color),
                                            ),
                                    ),
                            )
                            .dropdown_menu_with_anchor(
                                Anchor::TopLeft,
                                self.thread_menu(thread, palette.muted_foreground, cx),
                            ),
                    )
                    .into_any_element()
            }
            None => title_slot
                .child(crumb(title).text_color(palette.foreground))
                .into_any_element(),
        });

        if let Some(id) = thread.map(|t| t.id.clone())
            && let Some(indicator) = self.render_guest_indicator(&id, palette, cx)
        {
            crumbs = crumbs.child(indicator);
        }

        // Both panels belong to a thread; a draft shows the toggles disabled.
        let ready = thread.is_some();
        let terminal_open = self.terminal.is_some();
        let panel_open = ready && self.right_panel.open;
        let details_open = self.details_shown(window);
        let controls = div()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(4.0))
            .child(
                titlebar_button(
                    palette,
                    "header-details",
                    "square-menu",
                    16.0,
                    true,
                    self.i18n.tr("Thread details").to_owned(),
                )
                .when(details_open, |d| d.bg(palette.row_selected))
                .on_click(cx.listener(|this, _, window, cx| this.toggle_details(window, cx))),
            )
            .child(
                titlebar_button(
                    palette,
                    "header-terminal",
                    "panel-bottom",
                    16.0,
                    ready,
                    self.i18n.tr("Toggle terminal drawer").to_owned(),
                )
                .when(terminal_open, |d| d.bg(palette.row_selected))
                .on_click(cx.listener(|this, _, window, cx| this.toggle_terminal(window, cx))),
            )
            .child(
                titlebar_button(
                    palette,
                    "header-panel",
                    "panel-right",
                    16.0,
                    ready,
                    self.i18n.tr("Toggle right panel").to_owned(),
                )
                .when(panel_open, |d| d.bg(palette.row_selected))
                .on_click(cx.listener(|this, _, _, cx| {
                    if this.selected_thread_id.is_some() {
                        this.toggle_right_panel(PanelTab::Diff, cx)
                    }
                })),
            );

        if let Some(thread) = thread
            && !self.selected_env.is_local()
        {
            let env = self.selected_env.clone();
            let id = thread.id.clone();
            let header = self.drag_region(row, cx).child(crumbs).child(controls);
            let share = self
                .can_share_with_guest()
                .then(|| self.text("Share with guest"));
            let elsewhere = self.can_continue_elsewhere(&env, thread).then(|| {
                (
                    self.text("Continue on another machine…"),
                    thread.status.is_active(),
                )
            });
            return if share.is_some() || elsewhere.is_some() {
                let view = cx.entity();
                header
                    .context_menu(move |mut menu, _, _| {
                        if let Some(label) = &share {
                            let (view, env, id) = (view.clone(), env.clone(), id.clone());
                            menu = menu.item(PopupMenuItem::new(label.clone()).on_click(
                                move |_, window, cx| {
                                    view.update(cx, |app, cx| {
                                        app.open_guest_share_in(env.clone(), id.clone(), window, cx)
                                    });
                                },
                            ));
                        }
                        if let Some((label, running)) = &elsewhere {
                            let (view, env, id) = (view.clone(), env.clone(), id.clone());
                            menu = menu.item(
                                PopupMenuItem::new(label.clone())
                                    .disabled(*running)
                                    .on_click(move |_, window, cx| {
                                        view.update(cx, |app, cx| {
                                            app.open_handoff_dialog(
                                                env.clone(),
                                                id.clone(),
                                                None,
                                                window,
                                                cx,
                                            )
                                        });
                                    }),
                            );
                        }
                        menu
                    })
                    .into_any_element()
            } else {
                header.into_any_element()
            };
        }

        match thread {
            Some(thread) => self
                .drag_region(row, cx)
                .child(crumbs)
                .child(controls)
                .context_menu(self.thread_menu(thread, palette.muted_foreground, cx))
                .into_any_element(),
            None => self
                .drag_region(row, cx)
                .child(crumbs)
                .child(controls)
                .into_any_element(),
        }
    }
}
