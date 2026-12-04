//! `/issues`.

use gpui_kit::{AnyElement, Context, IntoElement as _, Window, div};

use crate::app::P0App;
use crate::theme::AppPalette;

#[derive(Default)]
pub(super) struct State {}

impl P0App {
    pub(super) fn enter_issues(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {}

    pub(super) fn render_issues(
        &mut self,
        _palette: &AppPalette,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> (Option<AnyElement>, AnyElement) {
        (None, div().into_any_element())
    }
}
