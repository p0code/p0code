//! Chat settings (`/settings/chat`): composer send shortcut, follow-up behavior,
//! slash-menu skills, and tool call visibility (persisted in `LocalPrefs`).

use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

const SEND_SHORTCUTS: [(&str, &str); 3] = [
    ("enter", "Enter"),
    ("mod-enter-multiline", "Mod + Enter for multiline prompts"),
    ("mod-enter", "Mod + Enter always"),
];

const FOLLOW_UP_MODES: [(&str, &str); 2] = [("steer", "Steer"), ("queue", "Queue")];

const TOOL_VISIBILITY_MODES: [(&str, &str); 4] = [
    ("showAll", "Show all"),
    ("hideSuccessful", "Hide successful"),
    ("hideAll", "Hide all"),
    ("zen", "Zen"),
];

impl P0App {
    pub(crate) fn render_chat_settings(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let send = self.select_of(
            palette,
            "chat-send",
            224.0,
            &SEND_SHORTCUTS.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.send_shortcut.clone(),
            |this, value, window, cx| this.update_prefs(|p| p.send_shortcut = value, window, cx),
            cx,
        );
        let skills = self.switch_of(
            palette,
            "chat-skills",
            "Show skills in slash menu",
            self.prefs.show_skills_in_slash_menu,
            |this, on, window, cx| {
                this.update_prefs(|p| p.show_skills_in_slash_menu = on, window, cx)
            },
            cx,
        );
        let follow_up = self.select_of(
            palette,
            "chat-follow-up",
            176.0,
            &FOLLOW_UP_MODES.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.follow_up_behavior.clone(),
            |this, value, window, cx| {
                this.update_prefs(|p| p.follow_up_behavior = value, window, cx)
            },
            cx,
        );
        let tools = self.select_of(
            palette,
            "chat-tools",
            176.0,
            &TOOL_VISIBILITY_MODES.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.tool_call_visibility.clone(),
            |this, value, window, cx| {
                this.update_prefs(|p| p.tool_call_visibility = value, window, cx)
            },
            cx,
        );
        ui::page()
            .child(
                self.section(palette, "Composer")
                    .row(
                        self.row(
                            palette,
                            "Send shortcut",
                            "Choose when Enter sends a prompt or inserts a new line",
                        )
                        .control(send),
                    )
                    .row(
                        self.row(palette, "Show skills in slash menu", "")
                            .control(skills),
                    ),
            )
            .child(
                self.section(palette, "Follow-ups")
                    .row(self.row(palette, "Follow-up behavior", "").control(follow_up)),
            )
            .child(self.section(palette, "Activity").row(
                self.row(
                    palette,
                    "Tool calls in chat",
                    "Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show.",
                )
                .control(tools),
            ))
            .into_any_element()
    }
}
