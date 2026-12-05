//! GPUI keeps the last pointer position when the pointer leaves the window, so `.hover()` styles
//! stay lit on whatever it last crossed: two rows can look selected. Moving the stored position
//! off the window clears them.

use gpui_kit::{
    DispatchPhase, IntoElement, MouseExitEvent, MouseMoveEvent, PlatformInput, Styled as _, canvas,
    point, px,
};

pub(super) fn clear_hover_on_exit() -> impl IntoElement {
    canvas(
        |_, _, _| (),
        |_, _, window, _| {
            window.on_mouse_event(|event: &MouseExitEvent, phase, window, cx| {
                // A drag that leaves the window keeps its position.
                if phase != DispatchPhase::Bubble || event.pressed_button.is_some() {
                    return;
                }
                let outside = MouseMoveEvent {
                    position: point(px(-1.0), px(-1.0)),
                    pressed_button: None,
                    modifiers: event.modifiers,
                };
                window.defer(cx, move |window, cx| {
                    window.dispatch_event(PlatformInput::MouseMove(outside), cx);
                });
            });
        },
    )
    .absolute()
    .size_0()
}
