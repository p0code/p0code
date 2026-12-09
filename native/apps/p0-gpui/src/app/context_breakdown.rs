//! What fills a thread's context window (`ThreadDetailsContextBreakdown` in the web app), from
//! the thread menu and the palette. Only Claude reports it. The web shows it in the usage ring's
//! popover; this app has no ring, so it opens in a dialog and counts only when asked, as the web
//! does when the section is opened.

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, FontWeight, Hsla, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div,
    px, rgb,
};
use p0_client::{ClientError, EnvKey};
use p0_protocol::{
    ContextBreakdown, ContextCategoryKind, ContextTool, ThreadShell, context_breakdown_failure,
    format_context_tokens,
};

use p0_theme as tokens;

use super::P0App;
use super::hero::dialog_card;
use super::threads::Dialog;
use crate::settings::ui;
use crate::theme::AppPalette;

enum Counted {
    Counting,
    Done(ContextBreakdown),
    Failed(String),
}

pub(crate) struct ContextDialog {
    env: EnvKey,
    thread_id: String,
    counted: Counted,
    tools_open: bool,
}

/// The eight hues the web gives used rows, in order (Tailwind's `-500`s).
const USED: [u32; 8] = [
    0x3b82f6, 0xf97316, 0x10b981, 0xf59e0b, 0x8b5cf6, 0xec4899, 0x06b6d4, 0x84cc16,
];

fn color_of(palette: &AppPalette, kind: ContextCategoryKind, used_index: usize) -> Hsla {
    match kind {
        ContextCategoryKind::Used => rgb(USED[used_index % USED.len()]).into(),
        ContextCategoryKind::Buffer => palette.muted_foreground.opacity(0.45),
        ContextCategoryKind::Free => palette.foreground.opacity(0.08),
        ContextCategoryKind::Deferred | ContextCategoryKind::Unknown => {
            palette.muted_foreground.opacity(0.2)
        }
    }
}

fn percent(value: f64) -> String {
    format!("{:.1}%", (value * 10.0).round() / 10.0).replace(".0%", "%")
}

impl P0App {
    /// Whether the thread's agent can say what fills its context (Claude only).
    pub(crate) fn can_count_context(&self, env: &EnvKey, thread: &ThreadShell) -> bool {
        self.bridge.server_config_for(env).is_some_and(|config| {
            config.providers.iter().any(|provider| {
                provider.instance_id == thread.model_selection.instance_id
                    && provider.driver == "claudeAgent"
            })
        })
    }

    pub(crate) fn open_context_breakdown(
        &mut self,
        env: EnvKey,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.palette = None;
        self.dialog = Some(Dialog::ContextBreakdown(Box::new(ContextDialog {
            env: env.clone(),
            thread_id: thread_id.clone(),
            counted: Counted::Counting,
            tools_open: false,
        })));
        window.focus(&self.focus, cx);
        let asked = self.bridge.call_in(&env, {
            let thread_id = thread_id.clone();
            move |client| async move { client.thread_context_breakdown(&thread_id).await }
        });
        cx.spawn(async move |this, cx| {
            let result = asked.await;
            let _ = this.update(cx, |this, cx| {
                let failure = result.as_ref().err().map(|err| {
                    let reason = match err {
                        ClientError::Rpc { error, .. } => error
                            .as_ref()
                            .and_then(|e| e["reason"].as_str())
                            .unwrap_or_default(),
                        _ => "",
                    };
                    this.i18n.tr(context_breakdown_failure(reason)).to_owned()
                });
                let Some(Dialog::ContextBreakdown(dialog)) = &mut this.dialog else {
                    return;
                };
                if dialog.env != env || dialog.thread_id != thread_id {
                    return;
                }
                dialog.counted = match (result, failure) {
                    (Ok(found), _) => Counted::Done(found),
                    (Err(_), failure) => Counted::Failed(failure.unwrap_or_default()),
                };
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn tool_rows(&self, palette: &AppPalette, tools: &[&ContextTool]) -> AnyElement {
        let mut list = div().flex().flex_col().gap(px(2.0));
        for tool in tools {
            list = list.child(
                div()
                    .flex()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        ui::text_xs(div())
                            .min_w_0()
                            .truncate()
                            .text_color(palette.muted_foreground)
                            .child(SharedString::from(tool.name.clone())),
                    )
                    .child(
                        ui::text_xs(div())
                            .text_color(palette.muted_foreground)
                            .child(format_context_tokens(tool.tokens)),
                    ),
            );
        }
        list.into_any_element()
    }

    pub(super) fn render_context_dialog(
        &self,
        dialog: &ContextDialog,
        interactive: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut card = dialog_card(palette, 420.0, self.motion.dialog).child(
            div()
                .text_size(px(tokens::TEXT_BASE.size))
                .font_weight(FontWeight::SEMIBOLD)
                .child(self.text("What fills the context")),
        );
        match &dialog.counted {
            Counted::Counting => {
                card = card.child(
                    ui::text_sm(div())
                        .text_color(palette.muted_foreground)
                        .child(self.text("Counting…")),
                );
            }
            Counted::Failed(message) => {
                card = card.child(ui::note(palette, message.clone()).text_color(palette.error));
            }
            Counted::Done(data) => {
                let used_percent = data.percent_of(data.total_tokens).map(percent);
                card = card.child(
                    div()
                        .flex()
                        .items_baseline()
                        .justify_between()
                        .gap(px(8.0))
                        .child(ui::text_sm(div()).font_weight(FontWeight::MEDIUM).child(
                            self.i18n.tr_format(
                                "{percent} used",
                                &[("percent", &used_percent.unwrap_or_default())],
                            ),
                        ))
                        .child(
                            ui::text_sm(div())
                                .text_color(palette.muted_foreground)
                                .child(format!(
                                    "{} / {}",
                                    format_context_tokens(data.total_tokens),
                                    format_context_tokens(data.max_tokens)
                                )),
                        ),
                );
                let rows = data.rows();
                let mut bar = div()
                    .flex()
                    .h(px(6.0))
                    .w_full()
                    .overflow_hidden()
                    .rounded_full()
                    .bg(palette.foreground.opacity(0.08));
                for (index, category) in &rows {
                    if matches!(
                        category.kind,
                        ContextCategoryKind::Used | ContextCategoryKind::Buffer
                    ) {
                        let share = (category.tokens / data.max_tokens.max(1.0)).clamp(0.0, 1.0);
                        bar = bar.child(
                            div()
                                .h_full()
                                .w(gpui_kit::relative(share as f32))
                                .bg(color_of(palette, category.kind, *index)),
                        );
                    }
                }
                card = card.child(bar);
                let mut list = div().flex().flex_col().gap(px(4.0));
                for (index, category) in &rows {
                    let share = if category.kind == ContextCategoryKind::Deferred {
                        String::new()
                    } else {
                        data.percent_of(category.tokens)
                            .map(percent)
                            .unwrap_or_default()
                    };
                    list = list.child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .flex_none()
                                    .size(px(8.0))
                                    .rounded(px(2.0))
                                    .bg(color_of(palette, category.kind, *index)),
                            )
                            .child(
                                ui::text_xs(div())
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .when(category.kind != ContextCategoryKind::Used, |d| {
                                        d.text_color(palette.muted_foreground)
                                    })
                                    .child(SharedString::from(category.name.clone())),
                            )
                            .child(
                                ui::text_xs(div())
                                    .text_color(palette.muted_foreground)
                                    .child(format_context_tokens(category.tokens)),
                            )
                            .child(
                                ui::text_xs(div())
                                    .w(px(44.0))
                                    .text_right()
                                    .text_color(palette.muted_foreground)
                                    .child(share),
                            ),
                    );
                }
                card = card.child(list);
                if !data.mcp_tools.is_empty() {
                    let mut tools: Vec<&ContextTool> = data.mcp_tools.iter().collect();
                    tools.sort_by(|a, b| b.tokens.total_cmp(&a.tokens));
                    let open = dialog.tools_open;
                    let mut section = div().flex().flex_col().gap(px(4.0)).child(
                        div()
                            .id("context-tools")
                            .flex()
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .text_color(palette.muted_foreground)
                            .child(ui::text_xs(div()).child(self.i18n.tr_format(
                                "MCP tools ({count})",
                                &[("count", &tools.len().to_string())],
                            )))
                            .child(ui::icon(
                                if open { "chevron-up" } else { "chevron-down" },
                                14.0,
                                palette.muted_foreground,
                            ))
                            .on_click(cx.listener(|this, _, _, cx| {
                                if let Some(Dialog::ContextBreakdown(d)) = &mut this.dialog {
                                    d.tools_open = !d.tools_open;
                                    cx.notify();
                                }
                            })),
                    );
                    if open {
                        let now: Vec<_> = tools.iter().copied().filter(|t| !t.deferred).collect();
                        let later: Vec<_> = tools.iter().copied().filter(|t| t.deferred).collect();
                        section = section.child(self.tool_rows(palette, &now));
                        if !later.is_empty() {
                            section = section
                                .child(ui::note(palette, self.text("Loaded on demand")))
                                .child(self.tool_rows(palette, &later));
                        }
                    }
                    card = card.child(section);
                }
            }
        }
        card = card.child(
            div().flex().justify_end().child(
                ui::button(palette, "context-close", self.text("Close"))
                    .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
            ),
        );
        self.dialog_overlay(card, interactive, palette, cx)
    }
}
