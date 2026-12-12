//! The paired environments in the sidebar: under each one's name, its projects and threads.
//! Rows open the thread in that environment; the card actions of the local list (pin, snooze,
//! settle, drag) are not offered here, because each of them is a call on one environment's own
//! threads and only the local list has been taught to say which.

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, div, px,
};
use p0_client::{ConnectionState, EnvKey};
use p0_theme as tokens;

use super::{SLIM_ROW_HEIGHT, icon, relative_time};
use crate::a11y::Named as _;
use crate::app::P0App;
use crate::bridge::{RemoteState, RemoteView};
use crate::theme::AppPalette;

impl P0App {
    /// One block per paired environment that is switched on.
    pub(super) fn render_remote_sections(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        self.bridge
            .remote_environments()
            .into_iter()
            .filter(|view| view.enabled)
            .map(|view| self.render_remote_section(&view, palette, cx))
            .collect()
    }

    fn render_remote_section(
        &self,
        view: &RemoteView,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let env = EnvKey::Remote(view.id.clone());
        let shell = self.shell_of(&env);
        let (dot, note) = match &view.state {
            RemoteState::Connection(ConnectionState::Connected) => (palette.success, None),
            RemoteState::Connection(ConnectionState::Connecting)
            | RemoteState::Connection(ConnectionState::Reconnecting { .. })
            | RemoteState::Connection(ConnectionState::SignedOutElsewhere { .. }) => {
                (palette.warning, Some(self.i18n.tr("Reconnecting")))
            }
            RemoteState::Off | RemoteState::Connection(ConnectionState::Disconnected) => (
                palette.muted_foreground.opacity(0.4),
                Some(self.i18n.tr("Not connected")),
            ),
            _ => (palette.error, Some(self.i18n.tr("Connection failed"))),
        };
        let mut section = div().flex_none().flex().flex_col().mt(px(12.0)).child(
            div()
                .id(SharedString::from(format!("env-{}", view.id)))
                .h(px(28.0))
                .flex_none()
                .flex()
                .items_center()
                .gap(px(8.0))
                .px(px(tokens::SIDEBAR_ROW_CONTENT_INSET))
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(palette.sidebar_muted_foreground)
                .child(div().flex_none().size(px(8.0)).rounded_full().bg(dot))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .child(SharedString::from(view.label.clone())),
                )
                .children(note.map(|note| {
                    div()
                        .flex_none()
                        .font_weight(FontWeight::NORMAL)
                        .child(SharedString::from(note.to_owned()))
                })),
        );
        for project in shell.projects.iter().filter(|p| p.archived_at.is_none()) {
            let threads: Vec<_> = shell
                .threads_for_project(&project.id)
                .into_iter()
                .filter(|thread| !super::is_settled(thread) && thread.snoozed_until.is_none())
                .collect();
            let (new_env, new_project) = (env.clone(), project.id.clone());
            let target = crate::app::ProjectTarget {
                env: env.clone(),
                id: project.id.clone(),
            };
            section = section.child(
                div()
                    .id(SharedString::from(format!(
                        "remote-project-{}-{}",
                        view.id, project.id
                    )))
                    .h(px(28.0))
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .px(px(tokens::SIDEBAR_ROW_CONTENT_INSET))
                    .text_xs()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.sidebar_muted_foreground)
                    .child(self.project_icon_in(&env, project, 14.0, palette))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(SharedString::from(project.title.clone())),
                    )
                    .child(
                        crate::settings::ui::ghost_icon_button(
                            palette,
                            format!("remote-project-settings-{}-{}", view.id, project.id),
                            "settings",
                            self.i18n.tr("Project settings").to_owned(),
                        )
                        .on_click(cx.listener(
                            move |app, _, window, cx| {
                                app.open_project_page(target.clone(), window, cx)
                            },
                        )),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!(
                                "remote-project-new-{}-{}",
                                view.id, project.id
                            )))
                            .button_named(SharedString::from(self.i18n.tr("New thread").to_owned()))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_draft_in(new_env.clone(), new_project.clone(), window, cx)
                            }))
                            .child(icon("square-pen", 14.0, palette.sidebar_icon)),
                    ),
            );
            for thread in threads {
                let active = self.is_open_in(&env, &thread.id);
                let (tid, open_env) = (thread.id.clone(), env.clone());
                let status = self.top_status(thread, palette);
                let title = self.title_of(thread);
                let color = if active {
                    palette.sidebar_foreground
                } else {
                    palette.sidebar_secondary_label
                };
                let label = match status {
                    Some((text, name, color)) => div()
                        .flex_none()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(tokens::TEXT_XS.size))
                        .text_color(color)
                        .child(icon(name, 12.0, color))
                        .child(SharedString::from(text))
                        .into_any_element(),
                    None => div()
                        .flex_none()
                        .text_size(px(tokens::TEXT_XS.size))
                        .text_color(palette.sidebar_secondary_label)
                        .child(SharedString::from(relative_time(
                            &thread.updated_at,
                            &self.i18n,
                        )))
                        .into_any_element(),
                };
                section = section.child(
                    div()
                        .id(SharedString::from(format!(
                            "remote-thread-{}-{}",
                            view.id, thread.id
                        )))
                        .button_named(SharedString::from(title.clone()))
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
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.open_thread_in(open_env.clone(), tid.clone(), cx)
                        }))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(tokens::TEXT_SM.size))
                                .text_color(color)
                                .child(SharedString::from(title)),
                        )
                        .child(label),
                );
            }
        }
        section.into_any_element()
    }
}
