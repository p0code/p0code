//! What the main pane shows around the composer when no thread is open: the web's draft hero and
//! no-projects page, and the Add project and Rename dialogs.

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Escape, Input, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Anchor, AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div,
    px, svg,
};
use p0_client::EnvKey;
use p0_theme as tokens;

use super::threads::Dialog;
use super::{P0App, shelves};
use crate::composer::shadow;
use crate::theme::AppPalette;

const HERO_TEXT: f32 = 30.0;

fn icon(name: &str, size: f32, color: gpui_kit::Hsla) -> impl gpui_kit::IntoElement {
    svg()
        .path(SharedString::from(format!("icons/{name}.svg")))
        .flex_none()
        .size(px(size))
        .text_color(color)
}

/// A filled or outlined 32px button with an optional icon.
pub(super) fn action_button(
    palette: &AppPalette,
    id: &'static str,
    icon_name: Option<&str>,
    label: String,
    primary: bool,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let color = if primary {
        palette.primary_foreground
    } else {
        palette.foreground
    };
    div()
        .id(id)
        .h(px(32.0))
        .px(px(12.0))
        .flex()
        .flex_none()
        .items_center()
        .gap(px(8.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .border_1()
        .cursor_pointer()
        .map(|d| {
            if primary {
                d.bg(palette.primary)
                    .border_color(palette.primary)
                    .hover(|s| s.bg(palette.primary.opacity(0.9)))
            } else {
                d.bg(palette.popover)
                    .border_color(palette.input)
                    .hover(|s| s.bg(palette.row_hover))
            }
        })
        .text_size(px(tokens::TEXT_SM.size))
        .font_weight(FontWeight::MEDIUM)
        .text_color(color)
        .children(icon_name.map(|name| icon(name, 16.0, color)))
        .child(SharedString::from(label))
}

impl P0App {
    pub(super) fn tr(&self, s: &str) -> String {
        self.i18n.tr(s).to_owned()
    }

    /// The web's `NoProjectsHero`.
    pub(super) fn render_no_projects(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let scratch = self.scratch_root().is_some();
        let description = if scratch {
            "Add a project, or start without one."
        } else {
            "Add a project to start your first thread."
        };
        let buttons = div()
            .mt(px(24.0))
            .flex()
            .gap(px(8.0))
            .child(
                action_button(
                    palette,
                    "hero-add-project",
                    Some("plus"),
                    self.tr("Add project"),
                    true,
                )
                .on_click(cx.listener(|this, _, window, cx| this.open_add_project(window, cx))),
            )
            .when(scratch, |d| {
                d.child(
                    action_button(
                        palette,
                        "hero-scratch",
                        Some("message-square-dashed"),
                        self.tr("Start without a project"),
                        false,
                    )
                    .on_click(cx.listener(|this, _, _, cx| this.start_scratch_thread(cx))),
                )
            });
        div()
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .px(px(32.0))
            .child(
                div()
                    .text_size(px(tokens::TEXT_XL.size))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(palette.foreground)
                    .child(SharedString::from(self.tr("What should we work on?"))),
            )
            .child(
                div()
                    .mt(px(8.0))
                    .text_size(px(tokens::TEXT_SM.size))
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(self.tr(description))),
            )
            .child(buttons)
            .into_any_element()
    }

    /// The project picker in the draft hero: every project, then Add project.
    fn project_selector(
        &self,
        label: String,
        large: bool,
        muted: gpui_kit::Hsla,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let current = self.draft_project_id.clone();
        let mut projects: Vec<(EnvKey, String, String, bool)> = self
            .picker_groups()
            .iter()
            .map(|g| {
                let here =
                    self.draft_env.is_local() && current.as_deref().is_some_and(|c| g.contains(c));
                (
                    EnvKey::Local,
                    g.representative.id.clone(),
                    self.group_label(g),
                    here,
                )
            })
            .collect();
        // The paired environments' projects, each named with where it is.
        for view in self.bridge.remote_environments() {
            let env = EnvKey::Remote(view.id.clone());
            for project in self
                .shell_of(&env)
                .projects
                .iter()
                .filter(|p| p.archived_at.is_none())
            {
                let here = self.draft_env == env && current.as_deref() == Some(project.id.as_str());
                projects.push((
                    env.clone(),
                    project.id.clone(),
                    format!("{} · {}", project.title, view.label),
                    here,
                ));
            }
        }
        let add = self.tr("Add project");
        let view = cx.entity();
        Button::new("hero-project")
            .text()
            .h(px(if large { 40.0 } else { 24.0 }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .map(|d| {
                        if large {
                            d.text_size(px(HERO_TEXT))
                                .line_height(px(36.0))
                                .font_weight(FontWeight::MEDIUM)
                        } else {
                            d.text_size(px(tokens::TEXT_SM.size))
                        }
                    })
                    .child(SharedString::from(label))
                    .when(!large, |d| d.child(icon("chevron-down", 14.0, muted))),
            )
            .dropdown_menu_with_anchor(Anchor::TopLeft, move |mut menu, _, _| {
                menu = menu.min_w(px(224.0)).max_h(px(320.0)).scrollable(true);
                for (env, id, name, here) in &projects {
                    let (env, id, view) = (env.clone(), id.clone(), view.clone());
                    menu = menu.item(
                        PopupMenuItem::new(SharedString::from(name.clone()))
                            .checked(*here)
                            .on_click(move |_, window, cx| {
                                view.update(cx, |app, cx| {
                                    app.retarget_draft(env.clone(), id.clone(), window, cx)
                                });
                            }),
                    );
                }
                let view = view.clone();
                menu.separator().item(
                    PopupMenuItem::new(SharedString::from(add.clone())).on_click(
                        move |_, window, cx| {
                            view.update(cx, |app, cx| app.open_add_project(window, cx));
                        },
                    ),
                )
            })
            .into_any_element()
    }

    /// The web's `DraftHeroHeadline`, above the composer of a new thread.
    pub(super) fn render_draft_hero(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let project = self.draft_project();
        let remote = (!self.draft_env.is_local())
            .then(|| self.environment_label(&self.draft_env))
            .flatten();
        let scratch = project.is_some_and(|p| self.draft_env.is_local() && self.is_scratch(p));
        let label = match (project, remote) {
            (Some(p), Some(env)) => format!("{} · {env}", p.title),
            (Some(p), None) => self.project_label(p),
            (None, _) => self.tr("Choose a project"),
        };
        let heading = |text: String| {
            div()
                .text_size(px(HERO_TEXT))
                .line_height(px(36.0))
                .text_color(palette.foreground)
                .child(SharedString::from(text))
        };
        let mut column = div()
            .w_full()
            .flex()
            .flex_col()
            .items_center()
            .px(px(16.0))
            .pb(px(24.0))
            .gap(px(8.0));
        if scratch {
            column = column
                .child(heading(self.tr("What should we work on?")))
                .child(
                    div()
                        .text_color(palette.muted_foreground)
                        .child(self.project_selector(label, false, palette.muted_foreground, cx)),
                );
        } else {
            // One sentence for translators; the picker sits where the project name goes.
            let sentence = self.tr("What should we build in {project}?");
            let (before, after) = sentence.split_once("{project}").unwrap_or((&sentence, ""));
            column = column.child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_center()
                    .gap(px(8.0))
                    .child(heading(before.trim().to_owned()))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .child(self.project_selector(label, true, palette.muted_foreground, cx))
                            .child(heading(after.trim_end().to_owned())),
                    ),
            );
            if self.draft_env.is_local() && self.scratch_root().is_some() {
                column = column.child(
                    div()
                        .id("hero-without-project")
                        .cursor_pointer()
                        .text_size(px(tokens::TEXT_SM.size))
                        .text_color(palette.muted_foreground)
                        .hover(|s| s.text_color(palette.foreground))
                        .on_click(cx.listener(|this, _, _, cx| this.start_scratch_thread(cx)))
                        .child(SharedString::from(self.tr("or start without a project"))),
                );
            }
        }
        column.into_any_element()
    }

    /// The custom snooze dialog's mode switch and fields.
    fn render_custom_snooze_fields(
        &self,
        dialog: &Dialog,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Dialog::CustomSnooze {
            by_date,
            date,
            time,
            amount,
            unit,
            calendar,
            ..
        } = dialog
        else {
            return div().into_any_element();
        };
        let label = |text: &str| {
            div()
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(palette.muted_foreground)
                .child(SharedString::from(self.tr(text)))
        };
        let field = |text: &str, input: &gpui_kit::Entity<InputState>| {
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(label(text))
                .child(Input::new(input))
        };
        let mode = |id: &'static str, text: &str, selected: bool, date: bool| {
            action_button(palette, id, None, self.tr(text), selected)
                .flex_1()
                .justify_center()
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(Dialog::CustomSnooze { by_date, error, .. }) = &mut this.dialog {
                        *by_date = date;
                        *error = None;
                    }
                    cx.notify();
                }))
        };
        let unit_button = |id: &'static str, text: &str, value: shelves::CustomUnit| {
            action_button(palette, id, None, self.tr(text), *unit == value).on_click(cx.listener(
                move |this, _, _, cx| {
                    if let Some(Dialog::CustomSnooze { unit, error, .. }) = &mut this.dialog {
                        *unit = value;
                        *error = None;
                    }
                    cx.notify();
                },
            ))
        };
        let fields = if *by_date {
            let open = calendar.is_some();
            let toggle = div()
                .id("snooze-calendar")
                .flex_none()
                .size(px(32.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(tokens::CONTROL_RADIUS))
                .border_1()
                .border_color(palette.input)
                .bg(if open {
                    palette.row_hover
                } else {
                    palette.popover
                })
                .cursor_pointer()
                .hover(|s| s.bg(palette.row_hover))
                .child(
                    svg()
                        .path(SharedString::from("icons/calendar.svg"))
                        .size(px(16.0))
                        .text_color(palette.muted_foreground),
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    if let Some(Dialog::CustomSnooze { calendar, date, .. }) = &mut this.dialog {
                        *calendar = match calendar {
                            Some(_) => None,
                            None => {
                                let typed = date.read(cx).value().to_string();
                                let day =
                                    chrono::NaiveDate::parse_from_str(typed.trim(), "%Y-%m-%d")
                                        .unwrap_or_else(|_| chrono::Local::now().date_naive());
                                Some((chrono::Datelike::year(&day), chrono::Datelike::month(&day)))
                            }
                        };
                    }
                    cx.notify();
                }));
            div()
                .flex()
                .gap(px(12.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(label("Date"))
                        .child(
                            div()
                                .flex()
                                .gap(px(6.0))
                                .child(div().flex_1().min_w_0().child(Input::new(date)))
                                .child(toggle),
                        ),
                )
                .child(field("Time", time))
        } else {
            div()
                .flex()
                .gap(px(12.0))
                .child(field("Snooze for", amount))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(label("Unit"))
                        .child(
                            div()
                                .flex()
                                .gap(px(4.0))
                                .child(unit_button(
                                    "snooze-unit-minutes",
                                    "Minutes",
                                    shelves::CustomUnit::Minutes,
                                ))
                                .child(unit_button(
                                    "snooze-unit-hours",
                                    "Hours",
                                    shelves::CustomUnit::Hours,
                                ))
                                .child(unit_button(
                                    "snooze-unit-days",
                                    "Days",
                                    shelves::CustomUnit::Days,
                                )),
                        ),
                )
        };
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                label("Choose when snoozed threads return to your inbox.")
                    .text_color(palette.muted_foreground),
            )
            .child(
                div()
                    .flex()
                    .gap(px(4.0))
                    .child(mode("snooze-mode-date", "Date and time", *by_date, true))
                    .child(mode("snooze-mode-duration", "Duration", !*by_date, false)),
            )
            .child(fields)
            .children(self.render_snooze_calendar(dialog, palette, cx))
            .into_any_element()
    }

    pub(super) fn render_dialog(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        // Its editor creates inputs, so it needs the window; it closes without fading.
        if matches!(self.dialog, Some(Dialog::ThreadTeam(_))) {
            return self.render_thread_team_dialog(palette, window, cx);
        }
        // A closed dialog is drawn without input while it fades out.
        let (dialog, interactive) = match &self.dialog {
            Some(dialog) => (dialog, true),
            None => (self.motion.leaving_dialog.as_ref()?, false),
        };
        if matches!(dialog, Dialog::ThreadTeam(_)) {
            return None;
        }
        let fade = self.motion.dialog;
        // Neither is a field with a confirm button, so each draws its own.
        match dialog {
            Dialog::GuestShare(d) => {
                return Some(self.render_guest_dialog(d, interactive, palette, cx));
            }
            Dialog::UseInAnotherApp(d) => {
                return Some(self.render_mcp_dialog(d, interactive, palette, cx));
            }
            Dialog::Handoff(d) => {
                return Some(self.render_handoff_dialog(d, interactive, palette, cx));
            }
            Dialog::Rewind(d) => {
                return Some(self.render_rewind_dialog(d, interactive, palette, cx));
            }
            Dialog::ContextBreakdown(d) => {
                return Some(self.render_context_dialog(d, interactive, palette, cx));
            }
            _ => {}
        }
        let (title, input, confirm, error, busy, folder) = match dialog {
            Dialog::AddProject {
                input, error, busy, ..
            } => (
                "Add project",
                Some(input),
                "Add",
                error.clone(),
                *busy,
                true,
            ),
            Dialog::NewProject {
                input, error, busy, ..
            } => (
                "New project",
                Some(input),
                "Create",
                error.clone(),
                *busy,
                false,
            ),
            Dialog::Rename { input, .. } => {
                ("Rename thread", Some(input), "Rename", None, false, false)
            }
            Dialog::CustomSnooze { error, .. } => {
                ("Custom snooze", None, "Snooze", error.clone(), false, false)
            }
            Dialog::CheckoutPullRequest(d) => ("", Some(&d.input), "", None, false, false),
            Dialog::GuestShare(_)
            | Dialog::UseInAnotherApp(_)
            | Dialog::Handoff(_)
            | Dialog::ContextBreakdown(_)
            | Dialog::Rewind(_)
            | Dialog::ThreadTeam(_) => {
                unreachable!("drawn above")
            }
        };
        let pull_request = match dialog {
            Dialog::CheckoutPullRequest(d) => Some(d),
            _ => None,
        };
        let custom = match dialog {
            Dialog::CustomSnooze { .. } => {
                Some(self.render_custom_snooze_fields(dialog, palette, cx))
            }
            _ => None,
        };
        let snooze_settings = matches!(dialog, Dialog::CustomSnooze { .. });
        let mut buttons = div().flex().items_center().gap(px(8.0));
        if snooze_settings {
            buttons = buttons.child(
                action_button(
                    palette,
                    "dialog-snooze-options",
                    Some("settings-2"),
                    self.tr("Edit snooze options"),
                    false,
                )
                .on_click(cx.listener(|this, _, window, cx| {
                    this.close_dialog(window, cx);
                    this.open_settings("/settings/threads", cx);
                })),
            );
        }
        if folder {
            buttons = buttons.child(
                action_button(
                    palette,
                    "dialog-choose-folder",
                    Some("folder-open"),
                    self.tr("Choose folder"),
                    false,
                )
                .on_click(
                    cx.listener(|this, _, window, cx| this.choose_project_folder(window, cx)),
                ),
            );
        }
        buttons = buttons.child(div().flex_1()).child(
            action_button(palette, "dialog-cancel", None, self.tr("Cancel"), false)
                .when(pull_request.is_some_and(|d| d.preparing.is_some()), |d| {
                    d.opacity(0.64)
                })
                .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
        );
        buttons = if let Some(d) = pull_request {
            let ready = d.can_check_out(cx);
            let mode_button = |id: &'static str, mode: &'static str, primary: bool| {
                action_button(
                    palette,
                    id,
                    None,
                    self.pull_request_button_label(d, mode),
                    primary,
                )
                .when(!ready, |b| b.opacity(0.64))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.check_out_pull_request(mode, window, cx)
                }))
            };
            buttons
                .child(mode_button("dialog-pr-local", "local", false))
                .child(mode_button("dialog-pr-worktree", "worktree", true))
        } else {
            buttons.child(
                action_button(palette, "dialog-confirm", None, self.tr(confirm), true)
                    .when(busy, |d| d.opacity(0.64))
                    .on_click(cx.listener(|this, _, window, cx| this.submit_dialog(window, cx))),
            )
        };
        let heading = match pull_request {
            Some(_) => self.pull_request_heading(),
            None => self.tr(title),
        };
        let field_label = match (folder, pull_request) {
            (true, _) => Some(self.tr("Folder path")),
            (_, Some(_)) => Some(self.pull_request_field_label()),
            _ => None,
        };
        let pull_request_body = pull_request
            .map(|d| self.render_pull_request_body(d, palette, cx))
            .unwrap_or_default();
        let card = dialog_card(palette, 448.0, fade)
            .child(
                div()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(SharedString::from(heading)),
            )
            .children(field_label.map(|label| {
                div()
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(label))
            }))
            .children(input.map(Input::new))
            .children(pull_request_body)
            .children(custom)
            .children(error.map(|error| {
                div()
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(palette.error)
                    .child(SharedString::from(error))
            }))
            .child(buttons);
        Some(self.dialog_overlay(card, interactive, palette, cx))
    }

    /// The dimmed page behind a dialog. A press on it or Esc closes the dialog.
    pub(super) fn dialog_overlay(
        &self,
        card: gpui_kit::Stateful<gpui_kit::Div>,
        interactive: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fade = self.motion.dialog;
        div()
            .id("dialog-backdrop")
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .p(px(16.0))
            .bg(palette.backdrop.opacity(palette.backdrop.a * fade))
            .when(interactive, |d| {
                d.occlude()
                    .capture_action(cx.listener(|this, _: &Escape, window, cx| {
                        cx.stop_propagation();
                        this.close_dialog(window, cx);
                    }))
                    .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx)))
            })
            .child(card.on_click(|_, _, cx| cx.stop_propagation()))
            .into_any_element()
    }
}

/// A dialog's popover card.
pub(super) fn dialog_card(
    palette: &AppPalette,
    width: f32,
    fade: f32,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    div()
        .id("dialog-card")
        .occlude()
        .w(px(width))
        .max_w_full()
        .max_h_full()
        .overflow_y_scroll()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .p(px(20.0))
        .rounded(px(tokens::RADIUS_XL))
        .bg(palette.popover)
        .border_1()
        .border_color(palette.border)
        .shadow(shadow(tokens::SHADOW_XS))
        .opacity(fade)
}
