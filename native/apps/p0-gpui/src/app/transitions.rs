//! What the window is partway through: overlays fading in and out, panels sliding and rows
//! entering the sidebar. Sampled once at the start of each render; a value only asks for another
//! frame while it is moving.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use gpui_kit::{Context, Window};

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
    pub leaving_dialog: Option<Dialog>,
    /// Widths and height as drawn this frame, on their way to open or closed.
    pub sidebar: f32,
    pub right_panel: f32,
    pub terminal: f32,
    pub(super) leaving_terminal: Option<TerminalPane>,
    panel_toggled: Option<Instant>,
    /// What the desktop app's client settings in this home say, until set here.
    desktop_panel_ms: u32,
    known_threads: Option<HashSet<String>>,
    entering: HashMap<String, Instant>,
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
            ..Self::default()
        }
    }

    pub fn is_entering(&self, thread_id: &str) -> bool {
        self.entering.contains_key(thread_id)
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
    }

    /// Marks threads that appeared since the last look, so their rows fade in. The first
    /// listing is not news.
    pub(crate) fn note_new_threads(&mut self) {
        if !self.shell.synchronized {
            return;
        }
        let now = Instant::now();
        // Long enough to outlast the fade, so the row is not cut back to a plain one early.
        self.motion
            .entering
            .retain(|_, at| now.duration_since(*at) < Duration::from_secs(1));
        let current: HashSet<String> = self.shell.threads.iter().map(|t| t.id.clone()).collect();
        if let Some(known) = &self.motion.known_threads {
            for id in current.difference(known) {
                self.motion.entering.insert(id.clone(), now);
            }
        }
        self.motion.known_threads = Some(current);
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
