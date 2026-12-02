//! What the window is partway through: overlays fading in and out, panels sliding and rows
//! entering the sidebar. Sampled once at the start of each render; a value only asks for another
//! frame while it is moving.

use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, Instant};

use gpui_kit::{Context, Window};
use p0_protocol::ThreadShell;

use super::list_motion::{self, ListMotion};
use super::{Dialog, P0App, Palette, SIDEBAR_WIDTH, TerminalPane, View};
use crate::motion;
use crate::right_panel::RIGHT_PANEL_WIDTH;
use crate::terminal::DRAWER_HEIGHT;

/// The web's `MAX_PANEL_ANIMATION_DURATION_MS`.
pub(crate) const MAX_PANEL_ANIMATION_MS: u32 = 400;

#[derive(Default)]
pub(crate) struct MotionState {
    /// The modal page last shown, which is still drawn while it fades out.
    pub modal_page: Option<View>,
    pub modal_popup: f32,
    pub modal_backdrop: f32,
    pub palette: f32,
    pub leaving_palette: Option<Palette>,
    pub dialog: f32,
    pub picker: f32,
    pub leaving_dialog: Option<Dialog>,
    /// Widths and height as drawn this frame, on their way to open or closed.
    pub sidebar: f32,
    pub right_panel: f32,
    pub terminal: f32,
    pub(super) leaving_terminal: Option<TerminalPane>,
    panel_toggled: Option<Instant>,
    /// What the desktop app's client settings in this home say, until set here.
    desktop_panel_ms: u32,
    /// The sidebar's cards and its shelf rows, and the rows a card list has just lost.
    pub main: ListMotion,
    pub shelves: ListMotion,
    pub ghosts: HashMap<String, ThreadShell>,
    pub frame: Option<Instant>,
    list_key: Option<(bool, bool, bool, bool, usize)>,
    /// The cards on screen as last laid out, for drawing one that then leaves.
    cached: Vec<ThreadShell>,
}

/// `panelAnimationDurationMs` from the desktop app's `client-settings.json`, which keeps the
/// settings either at the top or under `settings`. Read only; the native client never writes it.
fn desktop_panel_ms(home: &Path) -> u32 {
    let Ok(raw) = std::fs::read_to_string(home.join("client-settings.json")) else {
        return 0;
    };
    let Ok(document) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return 0;
    };
    let settings = document.get("settings").unwrap_or(&document);
    settings["panelAnimationDurationMs"]
        .as_u64()
        .and_then(|ms| u32::try_from(ms).ok())
        .filter(|ms| *ms <= MAX_PANEL_ANIMATION_MS)
        .unwrap_or(0)
}

impl MotionState {
    pub fn new(home: &Path, sidebar_hidden: bool) -> Self {
        Self {
            sidebar: if sidebar_hidden { 0.0 } else { SIDEBAR_WIDTH },
            desktop_panel_ms: desktop_panel_ms(home),
            shelves: ListMotion::new(list_motion::Config {
                moves: false,
                exits: false,
            }),
            ..Self::default()
        }
    }

    /// The instant this frame is drawn for.
    pub fn now(&self) -> Instant {
        self.frame.unwrap_or_else(Instant::now)
    }

    /// Whether anything is still drawn over the chat from a modal.
    pub fn modal_visible(&self) -> bool {
        self.modal_popup > 0.0 || self.modal_backdrop > 0.0
    }
}

impl P0App {
    /// The web's Appearance setting; 0, its default, keeps panels instant.
    pub(crate) fn panel_animation_ms(&self) -> u32 {
        self.prefs
            .panel_animation_duration_ms
            .unwrap_or(self.motion.desktop_panel_ms)
            .min(MAX_PANEL_ANIMATION_MS)
    }

    /// Called when the user opens or closes a panel. Only those slide: switching threads or
    /// starting up shows them where they belong, as the web does.
    pub(crate) fn panel_moved(&mut self) {
        self.motion.panel_toggled = Some(Instant::now());
    }

    pub(crate) fn sample_motion(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let page = self.modal_open().then_some(self.view);
        if page.is_some() {
            self.motion.modal_page = page;
        }
        let open = page.is_some();
        self.motion.modal_popup = motion::presence(
            "app-modal",
            open,
            motion::FAST,
            motion::ease_out(),
            window,
            cx,
        )
        .progress;
        self.motion.modal_backdrop = motion::presence(
            "app-modal-backdrop",
            open,
            motion::DIALOG,
            motion::ease_in_out(),
            window,
            cx,
        )
        .progress;

        let palette = motion::presence(
            "palette",
            self.palette.is_some(),
            motion::DIALOG,
            motion::ease_in_out(),
            window,
            cx,
        );
        self.motion.palette = palette.progress;
        if !palette.should_render() {
            self.motion.leaving_palette = None;
        }
        let picker = motion::presence(
            "model-picker",
            self.model_picker.open,
            motion::FAST,
            motion::ease_out(),
            window,
            cx,
        );
        self.motion.picker = picker.progress;
        if !picker.should_render() {
            self.model_picker.release();
        }
        let dialog = motion::presence(
            "dialog",
            self.dialog.is_some(),
            motion::DIALOG,
            motion::ease_in_out(),
            window,
            cx,
        );
        self.motion.dialog = dialog.progress;
        if !dialog.should_render() {
            self.motion.leaving_dialog = None;
        }

        let setting = Duration::from_millis(u64::from(self.panel_animation_ms()));
        // A margin past the duration, so the last frame is not cut short.
        let slide = match self.motion.panel_toggled {
            Some(at) if at.elapsed() < setting + Duration::from_millis(100) => setting,
            _ => Duration::ZERO,
        };
        let sidebar = if self.prefs.sidebar_hidden {
            0.0
        } else {
            SIDEBAR_WIDTH
        };
        let right_panel = if self.right_panel.open && self.selected_thread_id.is_some() {
            RIGHT_PANEL_WIDTH
        } else {
            0.0
        };
        let terminal = if self.terminal.is_some() {
            DRAWER_HEIGHT
        } else {
            0.0
        };
        let mut ease = |id: &'static str, target: f32| {
            motion::ease_to(id, target, slide, motion::ease_out(), window, cx)
        };
        self.motion.sidebar = ease("sidebar-width", sidebar);
        self.motion.right_panel = ease("right-panel-width", right_panel);
        self.motion.terminal = ease("terminal-height", terminal);
        if self.motion.terminal <= 0.0 || self.terminal.is_some() {
            self.motion.leaving_terminal = None;
        }
        self.sample_list_motion(window, cx);
    }

    /// Works out which sidebar rows moved, arrived or left since the last frame, and asks for
    /// another frame only while one is still moving.
    fn sample_list_motion(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let now = Instant::now();
        self.motion.frame = Some(now);
        if !self.shell.synchronized {
            return;
        }
        let animate = !cx.reduce_motion();
        // Regrouping or opening a shelf rearranges everything at once; that is not motion.
        let key = (
            self.group_by_project,
            self.prefs.snoozed_expanded,
            self.prefs.hidden_expanded,
            self.prefs.settled_expanded,
            self.settled_visible,
        );
        if self.motion.list_key != Some(key) {
            self.motion.list_key = Some(key);
            self.motion.main.reset();
            self.motion.shelves.reset();
        }
        let slots = self.main_slots();
        if self.motion.main.differs(&slots) {
            // A row that leaves is drawn from what it was, not from where it went.
            let before = std::mem::take(&mut self.motion.cached);
            for id in self.motion.main.update(slots, now, animate) {
                if let Some(thread) = before.iter().find(|t| t.id == id) {
                    self.motion.ghosts.insert(id, thread.clone());
                }
            }
            self.motion.cached = self.active_threads().into_iter().cloned().collect();
        }
        let slots = self.shelf_slots();
        if self.motion.shelves.differs(&slots) {
            self.motion.shelves.update(slots, now, animate);
        }
        self.motion.main.settle(now);
        self.motion.shelves.settle(now);
        if !self.motion.main.exiting() {
            self.motion.ghosts.clear();
        }
        if self.motion.main.active(now) || self.motion.shelves.active(now) {
            window.request_animation_frame();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_desktop_apps_panel_setting_in_either_shape() {
        let home = std::env::temp_dir().join(format!("p0-motion-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let file = home.join("client-settings.json");
        let read = |raw: &str| {
            std::fs::write(&file, raw).unwrap();
            desktop_panel_ms(&home)
        };
        assert_eq!(read(r#"{"panelAnimationDurationMs":200}"#), 200);
        assert_eq!(
            read(r#"{"settings":{"panelAnimationDurationMs":150}}"#),
            150
        );
        assert_eq!(read(r#"{"panelAnimationDurationMs":9000}"#), 0);
        assert_eq!(read("not json"), 0);
        let _ = std::fs::remove_dir_all(&home);
    }
}
