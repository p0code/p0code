//! The Storage section of About settings (`AgentStorageUsage` in the web app): how much disk the
//! p0code home folder takes on this computer, and a purge of cached npm downloads and verified
//! device tool installations (`server.inspectStorage`, `server.purgeAgentStorage`).
//!
//! Not here: the same section for each linked machine; this measures the server this window
//! runs against.

use gpui_kit::component::Disableable as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, IntoElement as _, ParentElement as _, Styled as _, div, px,
};
use p0_protocol::StorageUsage;

use crate::app::P0App;
use crate::settings::maintenance::format_bytes;
use crate::settings::ui;
use crate::theme::AppPalette;

#[derive(Default)]
pub struct AgentStorageUiState {
    usage: Option<StorageUsage>,
    pending: bool,
    status: String,
    confirm: bool,
}

impl P0App {
    /// Measures, and when `remove` is set purges first. A purge is followed by a fresh measure,
    /// so the figures shown are what is left.
    fn run_storage(&mut self, remove: bool, cx: &mut Context<Self>) {
        let state = &mut self.settings_ui.agent_storage;
        if state.pending {
            return;
        }
        state.pending = true;
        state.confirm = false;
        state.status.clear();
        let plan = state.usage.as_ref().map(|u| u.plan.clone());
        let asked = self
            .bridge
            .call_in(&p0_client::EnvKey::Local, move |client| async move {
                let purged = match (remove, plan) {
                    (true, Some(plan)) => Some(client.purge_agent_storage(&plan).await),
                    _ => None,
                };
                let usage = client.inspect_storage().await;
                Ok((purged, usage))
            });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                let mut status = Vec::new();
                let mut measured = None;
                match result {
                    Ok((purged, usage)) => {
                        match purged {
                            Some(Ok(freed)) => {
                                status.push(this.i18n.tr_format(
                                    "Recovered {size}.",
                                    &[("size", &format_bytes(freed.bytes_freed))],
                                ));
                                if freed.failed {
                                    status.push(
                                        this.i18n
                                            .tr("Cleanup failed. Refresh and try again.")
                                            .to_owned(),
                                    );
                                }
                            }
                            Some(Err(_)) => status.push(
                                this.i18n
                                    .tr("Cleanup failed. Refresh and try again.")
                                    .to_owned(),
                            ),
                            None => {}
                        }
                        match usage {
                            Ok(usage) => measured = Some(usage),
                            Err(_) => {
                                status.push(this.i18n.tr("Could not measure storage.").to_owned())
                            }
                        }
                    }
                    Err(_) => status.push(this.i18n.tr("Could not measure storage.").to_owned()),
                }
                let state = &mut this.settings_ui.agent_storage;
                state.usage = measured;
                state.pending = false;
                state.status = status.join(" ");
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(crate) fn render_agent_storage(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let machine = self
            .bridge
            .server_config()
            .map(|c| c.environment.label.clone())
            .unwrap_or_default();
        let (usage, pending, confirm, status) = {
            let state = &self.settings_ui.agent_storage;
            (
                state.usage.clone(),
                state.pending,
                state.confirm,
                state.status.clone(),
            )
        };
        let title = self
            .i18n
            .tr_format("Storage on {machine}", &[("machine", &machine)]);
        let measure_label = if pending {
            self.text("Working…")
        } else if usage.is_some() {
            self.text("Refresh")
        } else {
            self.text("Measure storage")
        };
        let mut body = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .p(px(16.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .child(
                        ui::text_sm(div())
                            .font_weight(FontWeight::MEDIUM)
                            .child(title),
                    )
                    .child(
                        ui::button(palette, "storage-measure", measure_label)
                            .disabled(pending)
                            .on_click(cx.listener(|this, _, _, cx| this.run_storage(false, cx))),
                    ),
            );
        if let Some(usage) = &usage {
            let s = &usage.sizes;
            let figures = [
                ("User data", s.userdata),
                ("Worktrees and scratch", s.worktrees),
                ("Tools", s.tools),
                ("Caches", s.caches),
                ("Other", s.other),
            ];
            let mut grid = div().flex().flex_wrap().gap_x(px(28.0)).gap_y(px(8.0));
            for (name, bytes) in figures {
                grid = grid.child(
                    div()
                        .flex()
                        .flex_col()
                        .child(ui::note(palette, self.text(name)))
                        .child(ui::text_sm(div()).child(format_bytes(bytes))),
                );
            }
            body = body
                .child(ui::text_sm(div()).font_weight(FontWeight::MEDIUM).child(
                    self.i18n.tr_format(
                        "{size} in the p0code home folder",
                        &[("size", &format_bytes(usage.total()))],
                    ),
                ))
                .child(grid);
            if confirm {
                body = body
                    .child(ui::note(
                        palette,
                        self.i18n.tr_format(
                            "Remove up to {size} of cached npm downloads and verified device tool installations on {machine}?",
                            &[
                                ("size", &format_bytes(usage.reclaimable)),
                                ("machine", &machine),
                            ],
                        ),
                    ).text_color(palette.warning))
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                ui::button(palette, "storage-purge-cancel", self.text("Cancel"))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.settings_ui.agent_storage.confirm = false;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                ui::button(palette, "storage-purge-confirm", self.text("Remove"))
                                    .text_color(palette.error)
                                    .on_click(
                                        cx.listener(|this, _, _, cx| this.run_storage(true, cx)),
                                    ),
                            ),
                    );
            } else {
                body = body.child(
                    div().child(
                        ui::button(
                            palette,
                            "storage-purge",
                            self.i18n.tr_format(
                                "Purge agent cache and dependencies ({size})",
                                &[("size", &format_bytes(usage.reclaimable))],
                            ),
                        )
                        .disabled(pending || usage.reclaimable <= 0.0)
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.settings_ui.agent_storage.confirm = true;
                            cx.notify();
                        })),
                    ),
                );
            }
            if usage.busy {
                body = body.child(ui::note(
                    palette,
                    self.text("Cleanup is paused while threads are active."),
                ));
            }
        }
        if !status.is_empty() {
            body = body.child(ui::note(palette, status));
        }
        self.section(palette, "Storage")
            .row(body)
            .into_any_element()
    }
}
