//! `/workflows`.

use gpui_kit::{AnyElement, Context, IntoElement as _, Window, div};

use crate::app::P0App;
use crate::theme::AppPalette;

#[derive(Default)]
pub(super) struct State {}

impl P0App {
    /// The server's Labs switch for workflows; the page and its palette entry exist only with it.
    pub(crate) fn workflows_enabled(&self) -> bool {
        self.bridge
            .server_settings()
            .is_some_and(|settings| settings["workflowsEnabled"].as_bool() == Some(true))
    }

    pub(super) fn enter_workflows(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {}

    pub(super) fn render_workflows(
        &mut self,
        _palette: &AppPalette,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> (Option<AnyElement>, AnyElement) {
        (None, div().into_any_element())
    }
}
