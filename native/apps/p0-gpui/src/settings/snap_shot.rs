//! SnapShots settings (`/settings/snap-shot`): capturing another app's window into a draft.
//!
//! Capture is a desktop-app feature: it needs the Electron shell's window capture and the
//! compositor helpers beside it (`native/hyprland-snap-shot`, `native/kde-snap-shot`), none of
//! which this client has. The page shows what the web shows without the desktop bridge, the row
//! and its "Only available in the desktop app." message, and says why, with no control: the
//! preferences (shortcut, sound, flash, animations, app text) would change nothing here.

use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _};

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::AppPalette;

impl P0App {
    pub(crate) fn render_snap_shot_settings(
        &mut self,
        palette: &AppPalette,
        _cx: &mut Context<Self>,
    ) -> AnyElement {
        let row = self
            .row(
                palette,
                "Enable snapshots",
                "Capture a window and attach it to your current draft.",
            )
            .control(ui::note(
                palette,
                self.text("Only available in the desktop app."),
            ))
            .below(ui::note(
                palette,
                "This client cannot capture another app's window, so it has no snapshot settings. Turn snapshots on in the desktop app.",
            ));
        ui::page()
            .child(self.section(palette, "SnapShots").row(row))
            .into_any_element()
    }
}
