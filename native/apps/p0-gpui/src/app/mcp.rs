//! "Use p0code in another app (MCP)" (`UseInAnotherAppDialog.tsx`): pick the app, pick what it may
//! do, then hand it the server's MCP address and a one-use code. The app signs in on a page the
//! server serves, where that code approves it, so no consent page is needed here.

use std::time::Duration;

use chrono::{DateTime, Utc};
use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, ClipboardItem, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Task, Window,
    div, px,
};
use p0_client::ServerAddress;
use p0_theme as tokens;
use zeroize::Zeroizing;

use super::P0App;
use super::hero::dialog_card;
use super::mcp_apps::{APPS, Handoff, McpApp, OTHER_STEPS, fill};
use super::threads::Dialog;
use crate::a11y::Named as _;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The levels an app's sign-in can be given, in the web's order, with their words.
const LEVELS: [(&str, &str); 5] = [
    ("read-only", "Read only"),
    ("approval-required", "Supervised"),
    ("auto-accept-edits", "Auto-accept edits"),
    ("auto", "Auto"),
    ("full-access", "Full access"),
];
/// The level the Access step starts at.
const DEFAULT_LEVEL: &str = "auto";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    App,
    Access,
    Connect,
}

#[derive(Debug, Clone, Copy)]
enum Choice {
    App(&'static McpApp),
    Other,
}

enum CodeState {
    None,
    Getting,
    /// Shown while it lives; the second value counts it down.
    Got {
        code: Zeroizing<String>,
        expires: DateTime<Utc>,
        _tick: Task<()>,
    },
    Failed,
}

pub(crate) struct McpDialog {
    step: Step,
    choice: Option<Choice>,
    level: &'static str,
    another_way: bool,
    code: CodeState,
    /// The row whose copy button shows its check.
    copied: Option<&'static str>,
}

fn level_label(level: &str) -> &'static str {
    LEVELS
        .iter()
        .find(|(value, _)| *value == level)
        .map_or("Read only", |(_, label)| label)
}

/// Where apps reach this server: through the relay (or an origin set by hand), else the address
/// this client uses when that is a network one. A socket file is no address for another app.
pub(super) fn mcp_url(public_origin: Option<&str>, server: &ServerAddress) -> Option<String> {
    match (public_origin, server) {
        (Some(origin), _) => Some(format!("{}/mcp", origin.trim_end_matches('/'))),
        (None, ServerAddress::Url(_)) => Some(server.http_url("/mcp")),
        (None, ServerAddress::Socket(_)) => None,
    }
}

fn countdown(expires: DateTime<Utc>, now: DateTime<Utc>) -> Option<String> {
    let left = (expires - now).num_seconds();
    (left > 0).then(|| format!("{}:{:02}", left / 60, left % 60))
}

impl P0App {
    pub(crate) fn open_use_in_another_app(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.palette = None;
        self.dialog = Some(Dialog::UseInAnotherApp(Box::new(McpDialog {
            step: Step::App,
            choice: None,
            level: DEFAULT_LEVEL,
            another_way: false,
            code: CodeState::None,
            copied: None,
        })));
        window.focus(&self.focus, cx);
        self.bridge.refresh_relay();
        self.bridge.refresh_peer_links();
        cx.notify();
    }

    fn edit_mcp(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut McpDialog)) {
        if let Some(Dialog::UseInAnotherApp(dialog)) = &mut self.dialog {
            change(dialog);
            cx.notify();
        }
    }

    /// "Get code" mints on click; the code is never copied or sent anywhere by itself.
    fn get_approval_code(&mut self, cx: &mut Context<Self>) {
        let Some(Dialog::UseInAnotherApp(dialog)) = &mut self.dialog else {
            return;
        };
        if matches!(dialog.code, CodeState::Getting) {
            return;
        }
        dialog.code = CodeState::Getting;
        let level = dialog.level;
        let request = self
            .bridge
            .call(move |client| async move { client.create_mcp_approval_code(level).await });
        cx.spawn(async move |this, cx| {
            let result = request.await;
            let _ = this.update(cx, |this, cx| {
                let code = match result {
                    // A server that ignored the level would hand out a general code.
                    Ok(minted) if minted.access.as_deref() == Some(level) => {
                        match DateTime::parse_from_rfc3339(&minted.expires_at) {
                            Ok(expires) => CodeState::Got {
                                code: Zeroizing::new(minted.credential),
                                expires: expires.with_timezone(&Utc),
                                _tick: this.tick_every_second(cx),
                            },
                            Err(_) => CodeState::Failed,
                        }
                    }
                    _ => CodeState::Failed,
                };
                this.edit_mcp(cx, |dialog| {
                    if dialog.level == level {
                        dialog.code = code;
                    }
                });
            });
        })
        .detach();
        cx.notify();
    }

    fn tick_every_second(&self, cx: &mut Context<Self>) -> Task<()> {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
            }
        })
    }

    pub(super) fn render_mcp_dialog(
        &self,
        dialog: &McpDialog,
        interactive: bool,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let relay = self.bridge.relay();
        let url = mcp_url(
            relay
                .status
                .as_ref()
                .and_then(|s| s.public_origin.as_deref()),
            self.bridge.server(),
        );
        let label = self
            .bridge
            .server_config()
            .map_or_else(|| "p0code".to_owned(), |c| c.environment.label.clone());
        let title = format!("{} · {label}", self.tr("Use p0code in another app (MCP)"));
        let mut card = dialog_card(palette, 480.0, self.motion.dialog).child(
            div()
                .text_size(px(tokens::TEXT_BASE.size))
                .font_weight(FontWeight::SEMIBOLD)
                .child(SharedString::from(title)),
        );

        let Some(url) = url else {
            let waiting = relay.status.is_none() && relay.status_error.is_none();
            let card = if waiting {
                card.child(ui::note(palette, self.text("Loading…")))
            } else {
                card.child(ui::text_sm(div()).child(self.text(
                    "Other apps reach this server through a self-hosted relay, and none is linked.",
                )))
                .child(ui::note(
                    palette,
                    self.text("Link a self-hosted relay in Settings → Sharing & access."),
                ))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(8.0))
                        .child(
                            ui::button(palette, "mcp-close", self.text("Cancel")).on_click(
                                cx.listener(|this, _, window, cx| this.close_dialog(window, cx)),
                            ),
                        )
                        .child(
                            ui::button(palette, "mcp-open-relay", self.text("Open settings"))
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.open_relay_settings(window, cx)
                                })),
                        ),
                )
            };
            return self.dialog_overlay(card, interactive, palette, cx);
        };

        card = card.child(self.mcp_steps(dialog.step, palette, cx));
        card = match (dialog.step, dialog.choice) {
            (Step::App, _) => card.child(self.mcp_app_step(dialog, palette, cx)),
            (Step::Access, choice) => card.child(self.mcp_access_step(dialog, choice, palette, cx)),
            (Step::Connect, Some(choice)) => {
                card.child(self.mcp_connect_step(dialog, choice, &url, &label, palette, cx))
            }
            (Step::Connect, None) => card,
        };

        let mut footer = div().flex().items_center().gap(px(8.0));
        if dialog.step == Step::Connect {
            footer = footer.child(
                ui::ghost_label_button(palette, "mcp-manage", self.text("Manage access")).on_click(
                    cx.listener(|this, _, window, cx| {
                        this.close_dialog(window, cx);
                        this.open_settings("/settings/access", cx);
                    }),
                ),
            );
        }
        footer = footer.child(div().flex_1());
        if dialog.step == Step::Access {
            footer =
                footer.child(ui::button(palette, "mcp-back", self.text("Back")).on_click(
                    cx.listener(|this, _, _, cx| this.edit_mcp(cx, |d| d.step = Step::App)),
                ));
        }
        let footer = if dialog.step == Step::Connect {
            footer.child(
                Button::new("mcp-done")
                    .label(self.text("Done"))
                    .h(px(28.0))
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| this.close_dialog(window, cx))),
            )
        } else {
            footer.child(
                Button::new("mcp-next")
                    .label(self.text("Next"))
                    .h(px(28.0))
                    .primary()
                    .disabled(dialog.step == Step::App && dialog.choice.is_none())
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.edit_mcp(cx, |d| {
                            d.step = match d.step {
                                Step::App => Step::Access,
                                _ => Step::Connect,
                            };
                            d.another_way = matches!(d.choice, Some(Choice::Other));
                            d.code = CodeState::None;
                        })
                    })),
            )
        };
        self.dialog_overlay(card.child(footer), interactive, palette, cx)
    }

    /// "App · Access · Connect"; a step already passed can be gone back to.
    fn mcp_steps(&self, current: Step, palette: &AppPalette, cx: &mut Context<Self>) -> AnyElement {
        let steps = [
            (Step::App, "App"),
            (Step::Access, "Access"),
            (Step::Connect, "Connect"),
        ];
        let shown = steps.iter().position(|(s, _)| *s == current).unwrap_or(0);
        let mut row = ui::text_xs(div()).flex().items_center().gap(px(8.0));
        for (ix, (step, label)) in steps.into_iter().enumerate() {
            if ix > 0 {
                row = row.child(div().text_color(palette.icon_muted).child("›"));
            }
            let label = self.text(label);
            row = row.child(
                div()
                    .id(("mcp-step", ix))
                    .button_named(label.clone())
                    .text_color(if ix == shown {
                        palette.foreground
                    } else {
                        palette.muted_foreground
                    })
                    .when(ix == shown, |d| d.font_weight(FontWeight::SEMIBOLD))
                    .when(ix < shown, |d| {
                        d.cursor_pointer().on_click(
                            cx.listener(move |this, _, _, cx| this.edit_mcp(cx, |d| d.step = step)),
                        )
                    })
                    .child(label),
            );
        }
        row.into_any_element()
    }

    fn mcp_app_step(
        &self,
        dialog: &McpDialog,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let chosen =
            |app: &McpApp| matches!(dialog.choice, Some(Choice::App(a)) if a.name == app.name);
        let tile =
            |id: usize, label: SharedString, picked: bool, choice: Choice, this: &Self| {
                let _ = this;
                div()
                    .id(("mcp-app", id))
                    .button_named(label.clone())
                    .h(px(36.0))
                    .px(px(8.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(tokens::RADIUS_LG))
                    .border_1()
                    .border_color(if picked {
                        palette.primary
                    } else {
                        palette.border
                    })
                    .when(picked, |d| d.bg(palette.primary.opacity(0.08)))
                    .when(!picked, |d| d.hover(|s| s.bg(palette.row_hover)))
                    .cursor_pointer()
                    .child(
                        ui::text_xs(div())
                            .font_weight(FontWeight::MEDIUM)
                            .truncate()
                            .child(label),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.edit_mcp(cx, |d| d.choice = Some(choice))
                    }))
            };
        let mut grid = div().flex().flex_wrap().gap(px(8.0));
        for (ix, app) in APPS.iter().enumerate() {
            grid = grid
                .child(tile(ix, app.name.into(), chosen(app), Choice::App(app), self).w(px(104.0)));
        }
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                ui::text_sm(div())
                    .font_weight(FontWeight::MEDIUM)
                    .child(self.text("Which app?")),
            )
            .child(grid)
            .child(
                tile(
                    APPS.len(),
                    self.text("Something else…"),
                    matches!(dialog.choice, Some(Choice::Other)),
                    Choice::Other,
                    self,
                )
                .w_full(),
            )
            .into_any_element()
    }

    fn mcp_access_step(
        &self,
        dialog: &McpDialog,
        choice: Option<Choice>,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let heading = match choice {
            Some(Choice::App(app)) => self
                .i18n
                .tr_format("What can {app} do?", &[("app", app.name)]),
            _ => self.tr("What can the app do?"),
        };
        let mut list = div().flex().flex_col().gap(px(6.0)).child(
            ui::text_sm(div())
                .font_weight(FontWeight::MEDIUM)
                .child(SharedString::from(heading)),
        );
        for (ix, (level, label)) in LEVELS.into_iter().enumerate() {
            let picked = dialog.level == level;
            let label = self.text(label);
            list = list.child(
                div()
                    .id(("mcp-level", ix))
                    .button_named(label.clone())
                    .px(px(12.0))
                    .py(px(8.0))
                    .rounded(px(tokens::RADIUS_LG))
                    .border_1()
                    .border_color(if picked {
                        palette.primary
                    } else {
                        palette.border
                    })
                    .when(picked, |d| d.bg(palette.primary.opacity(0.08)))
                    .when(!picked, |d| d.hover(|s| s.bg(palette.row_hover)))
                    .cursor_pointer()
                    .child(
                        ui::text_sm(div())
                            .font_weight(FontWeight::MEDIUM)
                            .child(label),
                    )
                    .when(level == "full-access", |d| {
                        d.child(ui::note(
                            palette,
                            self.text("Runs commands and edits files without asking"),
                        ))
                    })
                    .on_click(
                        cx.listener(move |this, _, _, cx| this.edit_mcp(cx, |d| d.level = level)),
                    ),
            );
        }
        list.into_any_element()
    }

    fn mcp_connect_step(
        &self,
        dialog: &McpDialog,
        choice: Choice,
        url: &str,
        environment: &str,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let app = match choice {
            Choice::App(app) => Some(app),
            Choice::Other => None,
        };
        let mut body = div().flex().flex_col().gap(px(12.0));
        let steps_view = dialog.another_way || app.is_none();
        if !steps_view && let Some(app) = app {
            body = body.child(self.mcp_primary_action(app, url, palette, cx));
        }
        body = body.child(self.copy_row("mcp-url", "URL", url, dialog, palette, cx));
        if steps_view {
            if let Some(Handoff::CopyMessage { message, .. }) = app.map(|a| a.handoff) {
                let message = fill(message, url);
                body = body.child(self.copy_row(
                    "mcp-message",
                    "Message",
                    &message,
                    dialog,
                    palette,
                    cx,
                ));
            }
            let steps: &[&str] = app.map_or(&OTHER_STEPS, |a| a.steps);
            body = body.child(div().flex().flex_col().gap(px(4.0)).children(
                steps.iter().enumerate().map(|(ix, step)| {
                    ui::text_sm(div())
                        .flex()
                        .gap(px(8.0))
                        .child(
                            div()
                                .flex_none()
                                .child(SharedString::from(format!("{}.", ix + 1))),
                        )
                        .child(div().flex_1().min_w_0().child(self.text(step)))
                }),
            ));
            body = match app {
                None => body.child(ui::note(
                    palette,
                    self.text("Apps that require their own client ID cannot connect."),
                )),
                Some(app) => match app.docs {
                    Some(docs) => body.child(self.text_button(
                        "mcp-docs",
                        self.i18n.tr_format("{app} help", &[("app", app.name)]),
                        palette,
                        cx.listener(move |_, _, _, cx| crate::external::open(docs, cx)),
                    )),
                    None => body,
                },
            };
        }
        body = body.child(self.mcp_code(dialog, environment, palette, cx));
        if let Some(app) = app {
            let label = if !dialog.another_way {
                "Set up another way"
            } else if matches!(app.handoff, Handoff::Commands(_)) {
                "Back to commands"
            } else {
                "Back to one click"
            };
            body = body.child(self.text_button(
                "mcp-another",
                self.tr(label),
                palette,
                cx.listener(|this, _, _, cx| this.edit_mcp(cx, |d| d.another_way = !d.another_way)),
            ));
        }
        body.children(self.mcp_linked_line(dialog.level, palette))
            .into_any_element()
    }

    fn mcp_primary_action(
        &self,
        app: &'static McpApp,
        url: &str,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let note = app.note.map(|note| ui::note(palette, self.text(note)));
        let named = |key: &str| self.i18n.tr_format(key, &[("app", app.name)]);
        let (label, link, copy) = match app.handoff {
            Handoff::Open(link) => (named("Open in {app}"), fill(link, url), None),
            Handoff::CopyUrl(link) => (
                named("Copy URL and open {app}"),
                link.to_owned(),
                Some(url.to_owned()),
            ),
            Handoff::CopyMessage { link, message } => (
                named("Copy message and open {app}"),
                link.to_owned(),
                Some(fill(message, url)),
            ),
            Handoff::Commands(commands) => {
                return div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .children(commands.iter().enumerate().map(|(ix, command)| {
                        let command = fill(command, url);
                        let copy = command.clone();
                        div()
                            .flex()
                            .items_start()
                            .gap(px(8.0))
                            .child(
                                ui::text_xs(div())
                                    .flex_1()
                                    .min_w_0()
                                    .px(px(10.0))
                                    .py(px(6.0))
                                    .rounded(px(tokens::RADIUS_LG))
                                    .bg(palette.code_bg)
                                    .font_family(crate::theme::mono_family())
                                    .child(SharedString::from(command)),
                            )
                            .child(
                                ui::ghost_icon_button(
                                    palette,
                                    ("mcp-command", ix),
                                    "copy",
                                    self.text("Copy"),
                                )
                                .on_click(move |_, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))
                                }),
                            )
                    }))
                    .child(ui::note(palette, named("Run these where {app} runs.")))
                    .children(note)
                    .into_any_element();
            }
        };
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                Button::new("mcp-open-app")
                    .label(SharedString::from(label))
                    .w_full()
                    .h(px(32.0))
                    .primary()
                    .on_click(cx.listener(move |_, _, _, cx| {
                        if let Some(text) = &copy {
                            cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
                        }
                        crate::external::open(&link, cx);
                    })),
            )
            .children(note)
            .into_any_element()
    }

    fn copy_row(
        &self,
        id: &'static str,
        label: &str,
        value: &str,
        dialog: &McpDialog,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let copied = dialog.copied == Some(id);
        let value_owned = Zeroizing::new(value.to_owned());
        let label = self.text(label);
        div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(tokens::RADIUS_LG))
            .border_1()
            .border_color(palette.border)
            .child(ui::note(palette, label.clone()).flex_none())
            .child(
                ui::text_sm(div())
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(crate::theme::mono_family())
                    .child(SharedString::from(value.to_owned())),
            )
            .child(
                ui::ghost_icon_button(
                    palette,
                    id,
                    if copied { "check" } else { "copy" },
                    SharedString::from(self.i18n.tr_format("Copy {label}", &[("label", &label)])),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    cx.write_to_clipboard(ClipboardItem::new_string(value_owned.to_string()));
                    this.edit_mcp(cx, |d| d.copied = Some(id));
                })),
            )
            .into_any_element()
    }

    fn text_button(
        &self,
        id: &'static str,
        label: String,
        palette: &AppPalette,
        on_click: impl Fn(&gpui_kit::ClickEvent, &mut Window, &mut gpui_kit::App) + 'static,
    ) -> AnyElement {
        div()
            .flex()
            .child(
                ui::ghost_label_button(palette, id, SharedString::from(label)).on_click(on_click),
            )
            .into_any_element()
    }

    fn mcp_code(
        &self,
        dialog: &McpDialog,
        environment: &str,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let level = self.tr(level_label(dialog.level));
        let live = match &dialog.code {
            CodeState::Got { code, expires, .. } => {
                countdown(*expires, Utc::now()).map(|left| (code.as_str(), left))
            }
            _ => None,
        };
        let mut block = div().flex().flex_col().gap(px(6.0));
        let mut head = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(
                ui::text_sm(div()).child(SharedString::from(
                    self.i18n
                        .tr_format("Code to approve {level}", &[("level", &level)]),
                )),
            );
        if live.is_none() {
            let getting = matches!(dialog.code, CodeState::Getting);
            let label = if getting {
                "Getting code…"
            } else if matches!(dialog.code, CodeState::None) {
                "Get code"
            } else {
                "New code"
            };
            head = head.child(
                ui::button(palette, "mcp-get-code", self.text(label))
                    .disabled(getting)
                    .on_click(cx.listener(|this, _, _, cx| this.get_approval_code(cx))),
            );
        }
        block = block.child(head);
        match (&dialog.code, live) {
            (_, Some((code, left))) => block
                .child(self.copy_row("mcp-code", "Code", code, dialog, palette, cx))
                .child(ui::note(
                    palette,
                    self.i18n
                        .tr_format("Expires {time} · one use", &[("time", &left)]),
                )),
            (CodeState::Got { .. }, None) => {
                block.child(ui::note(palette, self.text("The code expired.")))
            }
            (CodeState::Failed, None) => block.child(
                ui::note(
                    palette,
                    self.i18n.tr_format(
                        "Could not get a code from {environment}. Try again.",
                        &[("environment", environment)],
                    ),
                )
                .text_color(palette.error),
            ),
            _ => block,
        }
        .into_any_element()
    }

    /// Machines this server links to, at the level a call forwarded there gets.
    fn mcp_linked_line(&self, level: &str, palette: &AppPalette) -> Option<AnyElement> {
        let enabled = self
            .bridge
            .server_settings()
            .is_some_and(|s| s["linkedEnvironmentsEnabled"].as_bool() == Some(true));
        let links = self
            .bridge
            .peer_links()
            .filter(|l| enabled && !l.is_empty())?;
        let rank = |level: &str| LEVELS.iter().position(|(v, _)| *v == level).unwrap_or(0);
        let named: Vec<String> = links
            .iter()
            .map(|link| {
                // A forwarded call keeps the lower of the app's level and the link's own.
                let kept = if rank(&link.access) < rank(level) {
                    link.access.as_str()
                } else {
                    level
                };
                let state = if link.status == "expired" {
                    self.tr("Expired")
                } else {
                    self.tr(level_label(kept))
                };
                format!("{} · {state}", link.label)
            })
            .collect();
        Some(
            ui::note(
                palette,
                self.i18n.tr_format(
                    "Linked: {environments}",
                    &[("environments", &named.join(", "))],
                ),
            )
            .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn another_app_needs_an_address_it_can_reach() {
        let socket = ServerAddress::Socket("/run/p0d.sock".into());
        assert_eq!(mcp_url(None, &socket), None);
        assert_eq!(
            mcp_url(Some("https://a.relay.example"), &socket).as_deref(),
            Some("https://a.relay.example/mcp")
        );
        assert_eq!(
            mcp_url(None, &"http://127.0.0.1:3773".into()).as_deref(),
            Some("http://127.0.0.1:3773/mcp")
        );
    }

    #[test]
    fn a_code_counts_down_and_then_is_gone() {
        let at = |s: i64| DateTime::from_timestamp(s, 0).unwrap();
        assert_eq!(countdown(at(305), at(0)).as_deref(), Some("5:05"));
        assert_eq!(countdown(at(60), at(59)).as_deref(), Some("0:01"));
        assert_eq!(countdown(at(60), at(60)), None);
    }
}
