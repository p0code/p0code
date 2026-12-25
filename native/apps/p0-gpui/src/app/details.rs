//! The thread details card beside the chat (`ThreadDetailsCard`): where the thread runs, its
//! folder, branch and changes. It docks when the chat keeps its width beside it, and otherwise
//! opens over the chat from the header toggle.

use std::path::PathBuf;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, Stateful, StatefulInteractiveElement as _, Styled as _,
    Window, div, px, svg,
};
use p0_theme as tokens;

use super::P0App;
use super::sidebar::machine_label;
use crate::composer::shadow;
use crate::diff_panel::DiffSource;
use crate::feed::chat_lane;
use crate::right_panel::PanelTab;
use crate::theme::AppPalette;

fn icon(name: &str, color: gpui_kit::Hsla) -> impl gpui_kit::IntoElement {
    svg()
        .path(SharedString::from(format!("icons/{name}.svg")))
        .flex_none()
        .size(px(16.0))
        .text_color(color)
}

/// One 32px line of the card; clickable when given an `on_click`.
fn row(palette: &AppPalette, id: &'static str, glyph: &str, label: String) -> Stateful<Div> {
    div()
        .id(id)
        .h(px(32.0))
        .flex_none()
        .px(px(10.0))
        .flex()
        .items_center()
        .gap(px(10.0))
        .rounded(px(tokens::RADIUS_LG))
        .text_size(px(13.0))
        .font_weight(FontWeight::MEDIUM)
        .text_color(palette.foreground.opacity(0.8))
        .child(icon(glyph, palette.muted_foreground))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .child(SharedString::from(label)),
        )
}

fn clickable(row: Stateful<Div>, palette: &AppPalette) -> Stateful<Div> {
    let hover = palette.foreground.opacity(0.05);
    row.cursor_pointer().hover(move |s| s.bg(hover))
}

impl P0App {
    /// Whether the main pane, without the right panel, has room to dock the card.
    fn details_fit(&self, window: &Window) -> bool {
        !self.right_panel.open && {
            let width = f32::from(window.viewport_size().width) - self.sidebar_width();
            // `chat_lane` shifts the column left only when the card fits beside it.
            chat_lane(width).0 + chat_lane(width).1
                <= width - tokens::THREAD_DETAILS_PANEL_WIDTH - tokens::WORKSPACE_GUTTER
        }
    }

    /// The card has something to describe: an open thread or a draft.
    fn has_details(&self) -> bool {
        self.selected_thread_id.is_some() || self.draft_project_id.is_some()
    }

    pub(crate) fn details_docked(&self, window: &Window) -> bool {
        !self.prefs.details_card_hidden && self.has_details() && self.details_fit(window)
    }

    pub(super) fn details_shown(&self, window: &Window) -> bool {
        self.details_docked(window)
            || self.details_popover && self.has_details() && !self.details_fit(window)
    }

    pub(super) fn toggle_details(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.details_fit(window) {
            let mut prefs = self.prefs.clone();
            prefs.details_card_hidden = !prefs.details_card_hidden;
            self.set_prefs(prefs, window, cx);
        } else {
            self.details_popover = !self.details_popover;
            cx.notify();
        }
    }

    pub(super) fn render_details_card(
        &self,
        palette: &AppPalette,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.details_shown(window) {
            return None;
        }
        let thread = self
            .selected_thread_id
            .as_deref()
            .and_then(|id| self.selected_shell().thread_by_id(id));
        let folder = match thread {
            Some(thread) => self.thread_cwd(&thread.id),
            None => self.draft_project_root(),
        };
        let t = |s: &str| self.i18n.tr(s).to_owned();
        let section = || div().flex().flex_col().px(px(8.0)).pt(px(8.0)).pb(px(10.0));

        // A remote thread says where it lives; its folder, files and changes are on that machine.
        let here = if thread.is_some() {
            &self.selected_env
        } else {
            &self.draft_env
        };
        let machine_name = if here.is_local() {
            machine_label()
        } else {
            self.environment_label(here)
        };
        let mut machine = row(
            palette,
            "details-machine",
            "monitor",
            machine_name.unwrap_or_else(|| t("This machine")),
        );
        if let Some(folder) = folder.filter(|_| here.is_local()).map(PathBuf::from) {
            machine = machine.child(
                div()
                    .id("details-open-folder")
                    .size(px(24.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(tokens::RADIUS_MD))
                    .cursor_pointer()
                    .hover(|s| s.bg(palette.row_hover))
                    .on_click(move |_, _, cx| cx.open_with_system(&folder))
                    .child(icon("folder", palette.muted_foreground)),
            );
        }
        let mut workspace = section().child(machine);
        let mut git = None;
        // Files and changes belong to a thread's folder; a draft has none yet.
        if let Some(thread) = thread {
            if thread.worktree_path.is_some() || self.thread_cwd(&thread.id).is_some() {
                workspace = workspace.child(
                    clickable(
                        row(palette, "details-files", "folder-open", t("Open in Files")),
                        palette,
                    )
                    .on_click(
                        cx.listener(|this, _, _, cx| this.show_right_panel(PanelTab::Files, cx)),
                    ),
                );
            }
            let branch = self
                .thread
                .projection
                .as_ref()
                .and_then(|p| p.thread.branch.clone())
                .or_else(|| thread.branch.clone());
            git = Some(
                section()
                    .border_t_1()
                    .border_color(palette.border.opacity(0.65))
                    .children(
                        branch.map(|branch| row(palette, "details-branch", "git-branch", branch)),
                    )
                    .child({
                        clickable(
                            row(palette, "details-changes", "file-diff", t("Changes")),
                            palette,
                        )
                        .child(
                            div()
                                .font_weight(FontWeight::NORMAL)
                                .text_color(palette.muted_foreground)
                                .child(SharedString::from(t("Uncommitted"))),
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.show_right_panel(PanelTab::Diff, cx);
                            this.pick_diff_source(DiffSource::WorkingTree, cx);
                        }))
                    }),
            );
        }
        Some(
            div()
                .id("thread-details")
                .absolute()
                .top(px(tokens::WORKSPACE_TOPBAR_HEIGHT
                    + 12.0
                    + if self.find_open() {
                        super::find::BAR_RESERVED
                    } else {
                        0.0
                    }))
                .right(px(tokens::WORKSPACE_GUTTER))
                .w(px(tokens::THREAD_DETAILS_PANEL_WIDTH))
                .occlude()
                .flex()
                .flex_col()
                .rounded(px(16.0))
                .bg(palette.popover)
                .border_1()
                .border_color(palette.border)
                .shadow(shadow(tokens::SHADOW_XS))
                .when(!self.details_fit(window), |d| {
                    d.on_mouse_down_out(cx.listener(|this, _, _, cx| {
                        this.details_popover = false;
                        cx.notify();
                    }))
                })
                .child(workspace)
                .children(git)
                .into_any_element(),
        )
    }
}
