//! Keybindings settings (`/settings/keybindings`): reads resolved keybindings from
//! `server.getConfig` and writes changes via `server.upsertKeybinding` / `server.removeKeybinding`.

use std::collections::BTreeMap;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::{
    AnyElement, AppContext as _, Context, Entity, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Subscription,
    Window, div, px,
};
use p0_protocol::{
    KeybindingReplaceTarget, ResolvedKeybindingRule, ServerRemoveKeybindingInput,
    ServerUpsertKeybindingInput,
};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

#[derive(Default)]
pub struct KeybindingsUiState {
    search_input: Option<(Entity<InputState>, Subscription)>,
    editing: Option<EditingBinding>,
    adding: Option<NewBindingForm>,
}

struct EditingBinding {
    row_id: String,
    command: String,
    original_key: String,
    original_when: String,
    key_input: Entity<InputState>,
    when_input: Entity<InputState>,
}

struct NewBindingForm {
    command_input: Entity<InputState>,
    key_input: Entity<InputState>,
    when_input: Entity<InputState>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeybindingRow {
    pub id: String,
    pub command: String,
    pub label: String,
    pub wire_key: String,
    pub display_key: String,
    pub when: String,
    pub is_unassigned: bool,
    pub is_project_script: bool,
    pub group: &'static str,
}

const GROUP_ORDER: [&str; 8] = [
    "Navigation",
    "Threads",
    "Composer",
    "Terminal",
    "Preview & diff",
    "Appearance",
    "Project scripts",
    "Other",
];

pub fn command_group(command: &str) -> &'static str {
    let prefix = command.split('.').next().unwrap_or("");
    match prefix {
        "navigation" | "sidebar" | "rightPanel" | "commandPalette" | "filePicker"
        | "projectSearch" | "editor" => "Navigation",
        "thread" | "chat" | "pullRequest" => "Threads",
        "composer" | "modelPicker" => "Composer",
        "terminal" => "Terminal",
        "preview" | "diff" => "Preview & diff",
        "theme" | "appearance" | "themeEditor" => "Appearance",
        "script" => "Project scripts",
        _ => "Other",
    }
}

pub fn command_label(command: &str) -> String {
    let known = match command {
        "workspace.focusNext" => Some("Focus Next Workspace Area"),
        "workspace.focusPrevious" => Some("Focus Previous Workspace Area"),
        "sidebar.toggle" => Some("Sidebar: Toggle"),
        "navigation.back" => Some("Navigation: Back"),
        "navigation.forward" => Some("Navigation: Forward"),
        "terminal.toggle" => Some("Terminal: Toggle"),
        "terminal.split" => Some("Terminal: Split"),
        "terminal.splitVertical" => Some("Terminal: Split Vertical"),
        "terminal.new" => Some("Terminal: New"),
        "terminal.close" => Some("Terminal: Close"),
        "terminal.previous" => Some("Terminal: Previous"),
        "terminal.next" => Some("Terminal: Next"),
        "rightPanel.toggle" => Some("Right Panel: Toggle"),
        "rightPanel.new" => Some("Right Panel: New"),
        "threadPanel.toggle" => Some("Thread Panel: Toggle"),
        "rightPanel.toggleMaximized" => Some("Right Panel: Toggle Maximized"),
        "rightPanel.close" => Some("Right Panel: Close"),
        "view.reopenClosed" => Some("Reopen Closed Tab"),
        "pullRequest.copyNumber" => Some("Pull Request: Copy Number"),
        "diff.toggle" => Some("Diff: Toggle"),
        "preview.toggle" => Some("Preview: Toggle"),
        "preview.refresh" => Some("Preview: Refresh"),
        "preview.focusUrl" => Some("Preview: Focus URL"),
        "preview.zoomIn" => Some("Preview: Zoom In"),
        "preview.zoomOut" => Some("Preview: Zoom Out"),
        "preview.resetZoom" => Some("Preview: Reset Zoom"),
        "preview.find" => Some("Preview: Find on Page"),
        "commandPalette.toggle" => Some("Command Palette: Toggle"),
        "filePicker.toggle" => Some("File Picker: Toggle"),
        "projectSearch.toggle" => Some("Project Search: Toggle"),
        "usage.open" => Some("Usage: Toggle"),
        "usage.cost" => Some("Usage: Cost"),
        "usage.tokens" => Some("Usage: Tokens"),
        "usage.limits" => Some("Usage: Limits"),
        "usage.period.day" => Some("Usage: Period: Past 24h"),
        "usage.period.week" => Some("Usage: Period: 7 days"),
        "usage.period.month" => Some("Usage: Period: 30 days"),
        "usage.period.quarter" => Some("Usage: Period: 90 days"),
        "usage.period.year" => Some("Usage: Period: 365 days"),
        "theme.select" => Some("Theme: Select"),
        "appearance.cycle" => Some("Appearance: Cycle"),
        "accountProfile.previous" => Some("Account Profile: Previous"),
        "accountProfile.next" => Some("Account Profile: Next"),
        "accountProfile.jump.last" => Some("Account Profile: Switch to Last"),
        "accountProfile.cycle" => Some("Account Profile: Cycle"),
        "themeEditor.toggle" => Some("Theme Editor: Toggle"),
        "composer.stash" => Some("Composer: Stash"),
        "composer.sendAlternate" => Some("Composer: Opposite Queue or Steer Action"),
        "composer.sendBackground" => Some("Composer: Start in Background"),
        "composer.sendAndNewThread" => Some("Composer: Send and Start New Thread"),
        "composer.dictation" => Some("Composer: Start or Finish Dictation"),
        "composer.host" => Some("Composer: Host"),
        "composer.cycleHost" => Some("Composer: Cycle Host"),
        "composer.effort" => Some("Composer: Effort"),
        "composer.increaseEffort" => Some("Composer: Increase Effort"),
        "composer.decreaseEffort" => Some("Composer: Decrease Effort"),
        "composer.mode" => Some("Composer: Mode"),
        "composer.workspace" => Some("Composer: Workspace"),
        "composer.previousWorktree" => Some("Composer: Previous Worktree"),
        "composer.branch" => Some("Composer: Branch"),
        "chat.new" => Some("Chat: New"),
        "chat.newLocal" => Some("Chat: New Local"),
        "chat.newWithoutProject" => Some("Chat: New Without Project"),
        "chat.find" => Some("Chat: Find"),
        "editor.openFavorite" => Some("Editor: Open Favorite"),
        "modelPicker.toggle" => Some("Model Picker: Toggle"),
        "modelPicker.previousProvider" => Some("Model Picker: Previous Provider"),
        "modelPicker.nextProvider" => Some("Model Picker: Next Provider"),
        "thread.stop" => Some("Thread: Stop"),
        "thread.steerQueuedMessage" => Some("Queue: Send First Queued Message"),
        "thread.editQueuedMessage" => Some("Queue: Edit Last Queued Message"),
        "thread.previous" => Some("Thread: Previous"),
        "thread.next" => Some("Thread: Next"),
        "thread.copyReference" => Some("Pull Request: Copy Link or Thread"),
        "thread.settle" => Some("Thread: Settle"),
        "thread.pin" => Some("Thread: Pin"),
        "thread.hide" => Some("Thread: Hide or Bring Back"),
        "thread.regenerateTitle" => Some("Thread: Regenerate Title"),
        "thread.undo" => Some("Thread: Undo"),
        _ => None,
    };
    if let Some(label) = known {
        return label.to_owned();
    }
    if let Some(n) = command.strip_prefix("accountProfile.jump.") {
        return format!("Account Profile: Switch to {n}");
    }
    if let Some(n) = command.strip_prefix("thread.jump.") {
        return format!("Thread: Jump: {n}");
    }
    if let Some(n) = command.strip_prefix("modelPicker.jump.") {
        return format!("Model Picker: Jump: {n}");
    }
    if let Some(rest) = command
        .strip_prefix("script.")
        .and_then(|s| s.strip_suffix(".run"))
    {
        return format!("Run Script: {}", title_case_segment(rest));
    }
    command
        .split('.')
        .map(title_case_segment)
        .collect::<Vec<_>>()
        .join(": ")
}

fn title_case_segment(segment: &str) -> String {
    let mut words = Vec::new();
    for part in segment.split(['-', '_', ' ']) {
        if part.is_empty() {
            continue;
        }
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            let mut word = first.to_uppercase().to_string();
            word.push_str(chars.as_str());
            words.push(word);
        }
    }
    words.join(" ")
}

pub fn build_rows(rules: &[ResolvedKeybindingRule]) -> Vec<KeybindingRow> {
    let mut by_id = BTreeMap::new();
    for rule in rules {
        let wire_key = rule.shortcut.to_wire_key();
        let when = rule
            .when_ast
            .as_ref()
            .map(|n| n.to_expression())
            .unwrap_or_default();
        let id = format!("{}\0{}\0{}", rule.command, wire_key, when);
        by_id.insert(
            id.clone(),
            KeybindingRow {
                id,
                command: rule.command.clone(),
                label: command_label(&rule.command),
                display_key: rule.shortcut.display_label(),
                wire_key,
                is_unassigned: when == "false",
                when,
                is_project_script: rule.command.starts_with("script."),
                group: command_group(&rule.command),
            },
        );
    }
    let mut rows: Vec<KeybindingRow> = by_id.into_values().collect();
    // Like the web, a group lists its commands by name.
    rows.sort_by(|a, b| a.label.cmp(&b.label).then(a.wire_key.cmp(&b.wire_key)));
    rows
}

pub fn filter_rows(rows: Vec<KeybindingRow>, query: &str) -> Vec<KeybindingRow> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return rows;
    }
    rows.into_iter()
        .filter(|row| {
            row.command.to_ascii_lowercase().contains(&q)
                || row.label.to_ascii_lowercase().contains(&q)
                || row.wire_key.to_ascii_lowercase().contains(&q)
                || row.display_key.to_ascii_lowercase().contains(&q)
                || row.when.to_ascii_lowercase().contains(&q)
        })
        .collect()
}

pub fn group_rows(rows: Vec<KeybindingRow>) -> Vec<(&'static str, Vec<KeybindingRow>)> {
    let mut buckets: BTreeMap<&'static str, Vec<KeybindingRow>> = BTreeMap::new();
    for row in rows {
        buckets.entry(row.group).or_default().push(row);
    }
    GROUP_ORDER
        .iter()
        .filter_map(|group| buckets.remove(group).map(|items| (*group, items)))
        .collect()
}

/// The key caps of a shortcut label: `Ctrl+Shift+F` is three, `Ctrl++` is `Ctrl` and `+`.
fn key_caps(label: &str) -> Vec<String> {
    let (modifiers, key) = match label.strip_suffix('+') {
        Some(rest) => (rest.strip_suffix('+').unwrap_or(rest), Some("+")),
        None => (label, None),
    };
    modifiers
        .split('+')
        .chain(key)
        .filter(|part| !part.is_empty())
        .map(|part| {
            // Function keys read as the key cap does: F6.
            let function_key = part
                .strip_prefix('f')
                .is_some_and(|n| n.parse::<u8>().is_ok());
            if function_key {
                part.to_uppercase()
            } else {
                part.to_owned()
            }
        })
        .collect()
}

impl P0App {
    pub(crate) fn render_keybindings(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let search_input = if let Some((input, _)) = &self.settings_ui.keybindings.search_input {
            input.clone()
        } else {
            let placeholder = self.text("Search keybindings");
            let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
            let sub = cx.subscribe_in(&input, window, |_, _, event: &InputEvent, _, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            });
            self.settings_ui.keybindings.search_input = Some((input.clone(), sub));
            input
        };
        let query = search_input.read(cx).value().to_string();

        let Some(config) = self.bridge.server_config() else {
            return self.loading_note(palette);
        };

        let add = ui::icon_label_button(
            palette,
            "kb-add-toggle",
            "plus",
            self.text("Add keybinding"),
        )
        .on_click(cx.listener(|this, _, window, cx| {
            this.toggle_new_keybinding(window, cx);
        }));
        let open_file = config.keybindings_config_path.clone().map(|path| {
            ui::icon_button(
                palette,
                "kb-open-file",
                "file-braces",
                self.text("Open keybindings.json"),
            )
            .on_click(move |_, _, cx| cx.open_with_system(std::path::Path::new(&path)))
        });
        let toolbar = div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div().flex_1().min_w_0().child(
                    ui::text_sm(Input::new(&search_input))
                        .h(px(32.0))
                        .prefix(ui::icon("search", 14.0, palette.muted_foreground)),
                ),
            )
            .child(add)
            .children(open_file);
        let mut head = ui::section(palette, self.text("Keybindings")).row(toolbar);
        if !config.issues.is_empty() {
            head = head.action(ui::icon("triangle-alert", 14.0, palette.warning_accent));
        }
        let mut page = ui::page().child(head);

        if !config.issues.is_empty() {
            let mut issues = ui::callout(palette.warning, palette.warning_surface);
            for issue in &config.issues {
                let message = issue
                    .get("message")
                    .and_then(serde_json::Value::as_str)
                    .map(|m| SharedString::from(m.to_owned()))
                    .unwrap_or_else(|| self.text("Invalid keybindings configuration entry"));
                issues = issues.child(message);
            }
            page = page.child(issues);
        }

        if let Some(form) = &self.settings_ui.keybindings.adding {
            let fields = [
                ("Command", form.command_input.clone()),
                (
                    "Shortcut (e.g. mod+k, ctrl+shift+p)",
                    form.key_input.clone(),
                ),
                ("When", form.when_input.clone()),
            ];
            let mut section = self.section(palette, "New keybinding");
            for (label, input) in fields {
                section = section.row(
                    self.row(palette, label, "")
                        .control(ui::input(&input, 280.0)),
                );
            }
            let actions = div()
                .w_full()
                .px(px(16.0))
                .py(px(12.0))
                .flex()
                .justify_end()
                .gap(px(8.0))
                .child(
                    ui::button(palette, "kb-new-cancel", self.text("Cancel")).on_click(
                        cx.listener(|this, _, _, cx| {
                            this.settings_ui.keybindings.adding = None;
                            cx.notify();
                        }),
                    ),
                )
                .child(
                    Button::new("kb-new-save")
                        .label(self.text("Save"))
                        .h(px(28.0))
                        .primary()
                        .on_click(cx.listener(|this, _, _, cx| this.save_new_keybinding(cx))),
                );
            page = page.child(section.row(actions));
        }

        let groups = group_rows(filter_rows(build_rows(&config.keybindings), &query));
        if groups.is_empty() {
            return page
                .child(
                    ui::note(palette, self.text("No keybindings match your search.")).px(px(16.0)),
                )
                .into_any_element();
        }
        for (group_name, items) in groups {
            let rows: Vec<AnyElement> = items
                .into_iter()
                .enumerate()
                .map(|(ix, row)| self.render_keybinding_row(group_name, ix, row, palette, cx))
                .collect();
            page = page.child(self.section(palette, group_name).rows(rows));
        }
        page.into_any_element()
    }

    fn toggle_new_keybinding(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings_ui.keybindings.adding.take().is_none() {
            self.settings_ui.keybindings.editing = None;
            let command_input =
                cx.new(|cx| InputState::new(window, cx).placeholder("commandPalette.toggle"));
            command_input.update(cx, |s, cx| s.focus(window, cx));
            let when = self.text("Optional when clause (e.g. !terminalFocus)");
            self.settings_ui.keybindings.adding = Some(NewBindingForm {
                command_input,
                key_input: cx.new(|cx| InputState::new(window, cx).placeholder("mod+k")),
                when_input: cx.new(|cx| InputState::new(window, cx).placeholder(when)),
            });
        }
        cx.notify();
    }

    fn render_keybinding_row(
        &self,
        group_name: &'static str,
        ix: usize,
        row: KeybindingRow,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let editing = self
            .settings_ui
            .keybindings
            .editing
            .as_ref()
            .filter(|e| e.row_id == row.id);
        let hover_group = SharedString::from(format!("kb-{group_name}-{ix}"));

        let when = if row.is_unassigned {
            self.text("Unassigned")
        } else if row.when.is_empty() {
            self.text("Always")
        } else {
            SharedString::from(row.when.clone())
        };
        let text = div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(
                ui::text_sm(div())
                    .truncate()
                    .font_weight(FontWeight::MEDIUM)
                    .child(SharedString::from(row.label.clone())),
            )
            .child(
                ui::text_xs(div())
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_color(palette.muted_foreground)
                    .child(self.text("When"))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .font_family(crate::theme::mono_family())
                            .text_size(px(11.0))
                            .child(when),
                    ),
            );

        let edit_row = row.clone();
        let mut keys = div()
            .id(SharedString::from(format!("kb-keys-{group_name}-{ix}")))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(4.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .hover(|s| s.bg(palette.row_hover))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.start_editing_keybinding(&edit_row, window, cx)
            }));
        if row.is_unassigned {
            keys = keys.child(ui::kbd(palette, self.text("Unassigned")).px(px(8.0)));
        } else {
            for cap in key_caps(&row.display_key) {
                keys = keys.child(ui::kbd(palette, cap).px(px(8.0)));
            }
        }

        let target = row.clone();
        let (action_icon, action_label) = if row.is_unassigned || row.is_project_script {
            ("trash-2", "Remove")
        } else {
            ("x", "Unassign")
        };
        let unassign = div()
            .flex_none()
            .invisible()
            .group_hover(hover_group.clone(), |s| s.visible())
            .child(
                ui::icon_button(
                    palette,
                    SharedString::from(format!("kb-remove-{group_name}-{ix}")),
                    action_icon,
                    self.text(action_label),
                )
                .on_click(cx.listener(move |this, _, _, cx| this.unassign_keybinding(&target, cx))),
            );

        let mut block = div()
            .group(hover_group)
            .w_full()
            .px(px(16.0))
            .py(px(15.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .child(text)
                    .children(editing.is_none().then_some(unassign))
                    .child(keys),
            );

        if let Some(edit) = editing {
            let removed = row.clone();
            block = block
                .child(
                    div()
                        .flex()
                        .gap(px(8.0))
                        .child(ui::input_fill(&edit.key_input))
                        .child(ui::input_fill(&edit.when_input)),
                )
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(8.0))
                        .child(
                            Button::new(SharedString::from(format!("kb-del-{group_name}-{ix}")))
                                .label(self.text("Remove"))
                                .h(px(28.0))
                                .danger()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.settings_ui.keybindings.editing = None;
                                    this.remove_keybinding_row(&removed, cx);
                                })),
                        )
                        .child(
                            ui::button(
                                palette,
                                SharedString::from(format!("kb-cancel-{group_name}-{ix}")),
                                self.text("Cancel"),
                            )
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.settings_ui.keybindings.editing = None;
                                cx.notify();
                            })),
                        )
                        .child(
                            Button::new(SharedString::from(format!("kb-save-{group_name}-{ix}")))
                                .label(self.text("Save"))
                                .h(px(28.0))
                                .primary()
                                .on_click(
                                    cx.listener(|this, _, _, cx| this.save_edited_keybinding(cx)),
                                ),
                        ),
                );
        }
        block.into_any_element()
    }

    fn remove_keybinding_row(&mut self, row: &KeybindingRow, cx: &mut Context<Self>) {
        self.bridge.remove_keybinding(ServerRemoveKeybindingInput {
            key: row.wire_key.clone(),
            command: row.command.clone(),
            when: (!row.when.is_empty()).then(|| row.when.clone()),
        });
        cx.notify();
    }

    /// Unassigning keeps the command listed (`when: false`); a row that is already unassigned, or
    /// a project script's, is removed.
    fn unassign_keybinding(&mut self, row: &KeybindingRow, cx: &mut Context<Self>) {
        if row.is_unassigned || row.is_project_script {
            return self.remove_keybinding_row(row, cx);
        }
        self.bridge.upsert_keybinding(ServerUpsertKeybindingInput {
            key: row.wire_key.clone(),
            command: row.command.clone(),
            when: Some("false".to_owned()),
            replace: Some(KeybindingReplaceTarget {
                key: row.wire_key.clone(),
                command: row.command.clone(),
                when: (!row.when.is_empty()).then(|| row.when.clone()),
            }),
        });
        cx.notify();
    }

    fn start_editing_keybinding(
        &mut self,
        row: &KeybindingRow,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.settings_ui.keybindings.adding = None;
        let initial_key = row.wire_key.clone();
        let initial_when = if row.is_unassigned {
            String::new()
        } else {
            row.when.clone()
        };
        let key_input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder("mod+k");
            state.set_value(initial_key, window, cx);
            state
        });
        key_input.update(cx, |s, cx| s.focus(window, cx));
        let when_placeholder = self.i18n.tr("When (optional)").to_owned();
        let when_input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(when_placeholder);
            state.set_value(initial_when, window, cx);
            state
        });
        self.settings_ui.keybindings.editing = Some(EditingBinding {
            row_id: row.id.clone(),
            command: row.command.clone(),
            original_key: row.wire_key.clone(),
            original_when: row.when.clone(),
            key_input,
            when_input,
        });
        cx.notify();
    }

    fn save_edited_keybinding(&mut self, cx: &mut Context<Self>) {
        let Some(edit) = self.settings_ui.keybindings.editing.take() else {
            return;
        };
        let key = edit.key_input.read(cx).value().trim().to_owned();
        if key.is_empty() {
            self.settings_ui.keybindings.editing = Some(edit);
            return;
        }
        let when_raw = edit.when_input.read(cx).value().trim().to_owned();
        self.bridge.upsert_keybinding(ServerUpsertKeybindingInput {
            key,
            command: edit.command.clone(),
            when: (!when_raw.is_empty()).then_some(when_raw),
            replace: Some(KeybindingReplaceTarget {
                key: edit.original_key,
                command: edit.command,
                when: (!edit.original_when.is_empty()).then_some(edit.original_when),
            }),
        });
        cx.notify();
    }

    fn save_new_keybinding(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.settings_ui.keybindings.adding.as_ref() else {
            return;
        };
        let command = form.command_input.read(cx).value().trim().to_owned();
        let key = form.key_input.read(cx).value().trim().to_owned();
        let when_raw = form.when_input.read(cx).value().trim().to_owned();
        if command.is_empty() || key.is_empty() {
            return;
        }
        self.settings_ui.keybindings.adding = None;
        self.bridge.upsert_keybinding(ServerUpsertKeybindingInput {
            key,
            command,
            when: (!when_raw.is_empty()).then_some(when_raw),
            replace: None,
        });
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p0_protocol::{KeybindingShortcut, KeybindingWhenNode};

    fn sample_rule(
        command: &str,
        key: &str,
        when: Option<KeybindingWhenNode>,
    ) -> ResolvedKeybindingRule {
        ResolvedKeybindingRule {
            command: command.to_owned(),
            shortcut: KeybindingShortcut {
                key: key.to_owned(),
                meta_key: false,
                ctrl_key: false,
                shift_key: false,
                alt_key: false,
                mod_key: true,
            },
            when_ast: when,
        }
    }

    #[test]
    fn groups_and_filters_keybindings() {
        let rules = vec![
            sample_rule(
                "commandPalette.toggle",
                "k",
                Some(KeybindingWhenNode::Not {
                    node: Box::new(KeybindingWhenNode::Identifier {
                        name: "terminalFocus".to_owned(),
                    }),
                }),
            ),
            sample_rule("terminal.toggle", "j", None),
            sample_rule("script.run-tests.run", "r", None),
            sample_rule(
                "sidebar.toggle",
                "b",
                Some(KeybindingWhenNode::Identifier {
                    name: "false".to_owned(),
                }),
            ),
        ];

        let rows = build_rows(&rules);
        assert_eq!(rows.len(), 4);
        assert!(
            rows.iter()
                .any(|r| r.command == "sidebar.toggle" && r.is_unassigned)
        );
        assert!(
            rows.iter()
                .any(|r| r.command == "commandPalette.toggle" && r.when == "!terminalFocus")
        );
        assert!(
            rows.iter()
                .any(|r| r.command == "script.run-tests.run" && r.label == "Run Script: Run Tests")
        );

        let filtered = filter_rows(rows.clone(), "palette");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].command, "commandPalette.toggle");

        let grouped = group_rows(rows);
        let group_names: Vec<&str> = grouped.iter().map(|(g, _)| *g).collect();
        assert_eq!(
            group_names,
            vec!["Navigation", "Terminal", "Project scripts"]
        );
    }

    #[test]
    fn splits_shortcut_labels_into_key_caps() {
        assert_eq!(key_caps("Ctrl+Shift+F"), ["Ctrl", "Shift", "F"]);
        assert_eq!(key_caps("Ctrl++"), ["Ctrl", "+"]);
        assert_eq!(key_caps("⌘K"), ["⌘K"]);
        assert_eq!(key_caps("Shift+f6"), ["Shift", "F6"]);
    }

    #[test]
    fn shortcut_wire_key_and_when_expression_round_trip() {
        let shortcut = KeybindingShortcut {
            key: " ".to_owned(),
            meta_key: false,
            ctrl_key: false,
            shift_key: true,
            alt_key: true,
            mod_key: true,
        };
        assert_eq!(shortcut.to_wire_key(), "mod+alt+shift+space");

        let ast = KeybindingWhenNode::And {
            left: Box::new(KeybindingWhenNode::Not {
                node: Box::new(KeybindingWhenNode::Identifier {
                    name: "terminalFocus".to_owned(),
                }),
            }),
            right: Box::new(KeybindingWhenNode::Or {
                left: Box::new(KeybindingWhenNode::Identifier {
                    name: "isDesktop".to_owned(),
                }),
                right: Box::new(KeybindingWhenNode::Identifier {
                    name: "isWeb".to_owned(),
                }),
            }),
        };
        assert_eq!(
            ast.to_expression(),
            "!terminalFocus && (isDesktop || isWeb)"
        );
    }
}
