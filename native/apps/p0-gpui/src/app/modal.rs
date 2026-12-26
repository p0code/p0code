//! The web's `AppRouteModal`: Settings and Usage open as a large popup over the chat, which stays
//! rendered behind a backdrop. Esc, the close button or a press on the backdrop leaves it.

use gpui_kit::component::FocusTrapElement as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, BoxShadow, Context, FocusHandle, InteractiveElement as _, IntoElement,
    KeyDownEvent, ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    Window, div, point, px,
};
use p0_theme as tokens;

use super::{P0App, View};
use crate::a11y::Named as _;
use crate::motion::Hint as _;
use crate::settings::ui;
use crate::theme::AppPalette;

/// The web's `--app-modal-titlebar-height`: the strip the macOS traffic lights sit in. Linux and
/// Windows keep the system's title bar, so nothing is drawn over the page there.
const NATIVE_TITLEBAR: f32 = if cfg!(target_os = "macos") { 52.0 } else { 0.0 };

/// The popup's `max-w` and `max-h` classes.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ModalSize {
    max_width: f32,
    max_height: f32,
    /// The share of the window height it stops at.
    height_share: f32,
}

/// `sm:max-w-[68rem] sm:max-h-[min(80dvh,60rem)]`.
pub(crate) const SETTINGS_SIZE: ModalSize = ModalSize {
    max_width: 1088.0,
    max_height: 960.0,
    height_share: 0.8,
};

/// `sm:max-w-[80rem] sm:max-h-[60rem]`.
pub(crate) const USAGE_SIZE: ModalSize = ModalSize {
    max_width: 1280.0,
    max_height: 960.0,
    height_share: 1.0,
};

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ModalBounds {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    /// Below `sm` the popup fills the window and leaves the titlebar strip empty.
    pub sheet: bool,
    pub top_inset: f32,
}

impl ModalBounds {
    /// The radius of the popup's content corners, inside its 1px border.
    pub fn inner_radius(&self) -> f32 {
        if self.sheet {
            0.0
        } else {
            tokens::RADIUS_X2XL - 1.0
        }
    }
}

/// The viewport's `sm:p-6 sm:pt-(--app-modal-sm-top) lg:p-10` with the popup centered in it.
pub(crate) fn modal_bounds(
    window_width: f32,
    window_height: f32,
    titlebar: f32,
    size: ModalSize,
) -> ModalBounds {
    if window_width < 640.0 {
        return ModalBounds {
            x: 0.0,
            y: 0.0,
            width: window_width,
            height: window_height,
            sheet: true,
            top_inset: titlebar,
        };
    }
    let (side, top) = if window_width >= 1024.0 {
        (40.0, 40.0)
    } else {
        (24.0, titlebar.max(24.0))
    };
    let room_width = window_width - 2.0 * side;
    let room_height = (window_height - top - side).max(0.0);
    let width = room_width.min(size.max_width);
    let height = room_height
        .min(size.max_height)
        .min(window_height * size.height_share);
    ModalBounds {
        x: side + (room_width - width) / 2.0,
        y: top + (room_height - height) / 2.0,
        width,
        height,
        sheet: false,
        top_inset: 0.0,
    }
}

pub(crate) struct ModalState {
    /// The popup's own focus, where keyboard focus starts and Tab stays.
    pub focus: FocusHandle,
    /// Set when a page opens, so the popup takes keyboard focus on its next render.
    pub take_focus: bool,
    /// A popup rendered, so leaving it hands keyboard focus back.
    pub shown: bool,
    /// What had focus when the popup opened, if it still exists once it closes.
    pub opener: Option<FocusHandle>,
}

impl ModalState {
    pub fn new(focus: FocusHandle) -> Self {
        Self {
            focus,
            take_focus: false,
            shown: false,
            opener: None,
        }
    }
}

impl P0App {
    pub(crate) fn modal_open(&self) -> bool {
        matches!(self.view, View::Settings(_) | View::Usage)
    }

    /// Opens a modal page over the chat, closing what would paint above it.
    pub(crate) fn open_modal(&mut self, view: View, cx: &mut Context<Self>) {
        self.pages.behind = match self.view {
            View::Page(_) | View::Project => Some(self.view),
            View::Settings(_) | View::Usage => self.pages.behind,
            View::Chat => None,
        };
        self.view = view;
        self.palette = None;
        self.details_popover = false;
        self.model_picker.close_menus();
        self.modal.take_focus = true;
        cx.notify();
    }

    /// Back to the page that opened the modal.
    pub(crate) fn close_modal(&mut self, cx: &mut Context<Self>) {
        if !self.modal_open() {
            return;
        }
        self.view = self.pages.behind.take().unwrap_or(View::Chat);
        self.history.leave_modal();
        cx.notify();
    }

    pub(crate) fn modal_bounds(&self, window: &Window, size: ModalSize) -> ModalBounds {
        let viewport = window.viewport_size();
        modal_bounds(
            f32::from(viewport.width),
            f32::from(viewport.height),
            NATIVE_TITLEBAR,
            size,
        )
    }

    /// Moves keyboard focus into the popup when it opens, remembering where it came from.
    pub(crate) fn focus_modal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // A page fading out is only being drawn; focus has already left it.
        if !self.modal_open() {
            return;
        }
        if !self.modal.shown {
            self.modal.opener = window.focused(cx);
        }
        self.modal.shown = true;
        if std::mem::take(&mut self.modal.take_focus) {
            let focus = self.modal.focus.clone();
            window.focus(&focus, cx);
        }
    }

    /// The backdrop and popup around a modal page's content.
    pub(crate) fn render_app_modal(
        &mut self,
        label: SharedString,
        bounds: ModalBounds,
        content: AnyElement,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let interactive = self.modal_open();
        let fade = self.motion.modal_popup;
        let shadow = BoxShadow {
            // Faded faster than the popup, which would otherwise show it through.
            color: gpui_kit::black().opacity(0.4 * fade * fade),
            offset: point(px(0.0), px(25.0)),
            blur_radius: px(50.0),
            spread_radius: px(-12.0),
            inset: false,
        };
        let popup = div()
            .id("app-modal")
            .role(gpui_kit::Role::Dialog)
            .aria_label(label)
            .absolute()
            .left(px(bounds.x))
            .top(px(bounds.y))
            .w(px(bounds.width))
            .h(px(bounds.height))
            .opacity(fade)
            .when(interactive, |d| d.occlude())
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(palette.background)
            .text_color(palette.foreground)
            .when(!bounds.sheet, |d| {
                d.rounded(px(tokens::RADIUS_X2XL))
                    .border_1()
                    .border_color(palette.border)
                    .shadow(vec![shadow])
            })
            // The emptied strip still moves the window, as the titlebar it replaces does.
            .when(bounds.top_inset > 0.0, |d| {
                let strip = div()
                    .id("app-modal-titlebar")
                    .w_full()
                    .flex_none()
                    .h(px(bounds.top_inset));
                d.child(self.drag_region(strip, cx))
            })
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| {
                // A held Escape that closed a menu inside must not close the page too.
                if event.keystroke.key == "escape" && !event.is_held {
                    this.close_modal(cx);
                } else if this.view == View::Usage && !event.is_held {
                    this.usage_shortcut(event, cx);
                }
            }))
            .child(content);
        let trapped = popup.focus_trap("app-modal-trap", &self.modal.focus);
        div()
            .id("app-modal-backdrop")
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .bg(palette
                .backdrop
                .opacity(palette.backdrop.a * self.motion.modal_backdrop))
            .when(interactive, |d| {
                d.occlude()
                    // A press and release both on the backdrop: a text selection that ends
                    // there is not one.
                    .on_click(cx.listener(|this, _, _, cx| this.close_modal(cx)))
            })
            .child(trapped)
            .into_any_element()
    }

    /// The header's close button.
    pub(crate) fn render_modal_close(
        &self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let tip = SharedString::from(self.i18n.tr("Close (Esc)").to_owned());
        div()
            .id("app-modal-close")
            .button_named(SharedString::from(self.i18n.tr("Close").to_owned()))
            .size(px(tokens::WORKSPACE_TITLEBAR_CONTROL_SIZE))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(tokens::CONTROL_RADIUS))
            .cursor_pointer()
            .hover(|s| s.bg(palette.row_hover))
            .hint(tip)
            .on_click(cx.listener(|this, _, _, cx| this.close_modal(cx)))
            .child(ui::icon("x", 16.0, palette.foreground))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_large_window_centers_settings_at_the_web_size() {
        let b = modal_bounds(1440.0, 900.0, 0.0, SETTINGS_SIZE);
        assert_eq!((b.width, b.height), (1088.0, 720.0));
        assert_eq!((b.x, b.y), (176.0, 90.0));
        assert!(!b.sheet);
        let usage = modal_bounds(1440.0, 900.0, 0.0, USAGE_SIZE);
        assert_eq!((usage.width, usage.height, usage.y), (1280.0, 820.0, 40.0));
    }

    #[test]
    fn a_mid_window_clears_the_traffic_lights_and_a_small_one_becomes_a_sheet() {
        let mid = modal_bounds(900.0, 600.0, 52.0, USAGE_SIZE);
        assert_eq!((mid.x, mid.width), (24.0, 852.0));
        assert_eq!((mid.y, mid.height), (52.0, 524.0));
        let small = modal_bounds(600.0, 500.0, 52.0, SETTINGS_SIZE);
        assert!(small.sheet);
        assert_eq!(
            (small.width, small.height, small.top_inset),
            (600.0, 500.0, 52.0)
        );
        assert_eq!(small.inner_radius(), 0.0);
    }
}
