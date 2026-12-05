//! One top bar: on macOS the window has no title strip, so the traffic lights sit in the app's
//! own 52px header row beside the sidebar toggle and the back and forward arrows. Linux and
//! Windows keep the system's title bar. Also the app's display name and macOS menu.

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, Context, Div, InteractiveElement as _, IntoElement, KeyBinding, Menu, MenuItem,
    MouseButton, MouseMoveEvent, ParentElement as _, SharedString, Stateful,
    StatefulInteractiveElement as _, Styled as _, SystemMenuType, TitlebarOptions, Window,
    WindowOptions, actions, div, point, px, svg,
};
use p0_i18n::{APP_NAME, Catalog};
use p0_theme as tokens;

use super::{NavigateBack, NavigateForward, P0App};
use crate::a11y::Named as _;
use crate::theme::AppPalette;

/// Distinct from the Electron app's, so window managers and settings do not mix the two up.
const APP_ID: &str = "p0code-gpui";
const APP_IDENTIFIER: &str = "dev.p0code.gpui";

actions!(p0, [Quit, HideApp, HideOtherApps, ShowAllApps, AboutApp]);

/// Where the title row's controls start: past the traffic lights, which fullscreen hides
/// (the web's `--workspace-controls-left`).
fn controls_left(macos: bool, fullscreen: bool) -> f32 {
    if macos && !fullscreen { 90.0 } else { 12.0 }
}

/// The gap between the toggle and the arrows, which puts them where the web's header content
/// starts (`--workspace-titlebar-content-left`).
const ARROWS_GAP: f32 = tokens::WORKSPACE_TITLEBAR_CONTROL_GAP - 1.0;

/// Where a header's own content starts when it carries the toggle and both arrows.
fn content_left(controls_left: f32) -> f32 {
    let button = tokens::WORKSPACE_TITLEBAR_CONTROL_SIZE;
    controls_left + 1.0 + 3.0 * button + ARROWS_GAP + tokens::WORKSPACE_TITLEBAR_CONTROL_GAP
}

pub(crate) fn window_options() -> WindowOptions {
    let macos = cfg!(target_os = "macos");
    WindowOptions {
        titlebar: Some(TitlebarOptions {
            title: Some(APP_NAME.into()),
            appears_transparent: macos,
            // Centered in the 52px row, where the desktop app puts them.
            traffic_light_position: macos.then(|| point(px(16.0), px(19.0))),
        }),
        // The headers move the window themselves.
        app_owns_titlebar_drag: macos,
        app_id: Some(APP_ID.into()),
        ..Default::default()
    }
}

/// Names the process for the system: notifications, the Windows app id and the macOS menu bar.
pub(crate) fn install_identity(cx: &mut App, i18n: &Catalog) {
    cx.set_app_identity(APP_IDENTIFIER, APP_NAME);
    cx.on_action(|_: &Quit, cx| cx.quit());
    cx.on_action(|_: &HideApp, cx| cx.hide());
    cx.on_action(|_: &HideOtherApps, cx| cx.hide_other_apps());
    cx.on_action(|_: &ShowAllApps, cx| cx.unhide_other_apps());
    if !cfg!(target_os = "macos") {
        return;
    }
    cx.bind_keys([
        KeyBinding::new("cmd-q", Quit, None),
        KeyBinding::new("cmd-h", HideApp, None),
        KeyBinding::new("alt-cmd-h", HideOtherApps, None),
    ]);
    let named = |text: &str| i18n.tr_format(text, &[("app", APP_NAME)]);
    cx.set_menus([Menu::new(APP_NAME).items([
        MenuItem::action(named("About {app}"), AboutApp),
        MenuItem::separator(),
        MenuItem::os_submenu(named("Services"), SystemMenuType::Services),
        MenuItem::separator(),
        MenuItem::action(named("Hide {app}"), HideApp),
        MenuItem::action(named("Hide Others"), HideOtherApps),
        MenuItem::action(named("Show All"), ShowAllApps),
        MenuItem::separator(),
        MenuItem::action(named("Quit {app}"), Quit),
    ])]);
    cx.activate(true);
}

/// The menu bar's bold name comes from the process, which for a bare binary is the file name.
#[cfg(target_os = "macos")]
pub(crate) fn set_process_name() {
    use objc2_foundation::{NSProcessInfo, NSString};
    NSProcessInfo::processInfo().setProcessName(&NSString::from_str(APP_NAME));
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn set_process_name() {}

/// A 28px ghost button in a title row. It takes its press, so it never starts a window move.
pub(super) fn titlebar_button(
    palette: &AppPalette,
    id: &'static str,
    icon: &str,
    size: f32,
    enabled: bool,
    label: impl Into<SharedString>,
) -> Stateful<Div> {
    div()
        .id(id)
        .button_named(label)
        .size(px(tokens::WORKSPACE_TITLEBAR_CONTROL_SIZE))
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(px(tokens::CONTROL_RADIUS))
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .map(|d| {
            if enabled {
                d.cursor_pointer().hover(|s| s.bg(palette.row_hover))
            } else {
                d.opacity(0.4)
            }
        })
        .child(
            svg()
                .path(SharedString::from(format!("icons/{icon}.svg")))
                .size(px(size))
                .text_color(palette.foreground),
        )
}

impl P0App {
    /// The left padding of the leftmost header row, which holds the window controls.
    pub(crate) fn titlebar_inset(&self, window: &Window) -> f32 {
        content_left(controls_left(
            cfg!(target_os = "macos"),
            window.is_fullscreen(),
        ))
    }

    /// The sidebar toggle and the back and forward arrows, placed over the leftmost header row.
    pub(crate) fn render_titlebar_controls(
        &self,
        palette: &AppPalette,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let left = controls_left(cfg!(target_os = "macos"), window.is_fullscreen());
        let size = tokens::WORKSPACE_TITLEBAR_CONTROL_SIZE;
        let top = (tokens::WORKSPACE_TOPBAR_HEIGHT - size) / 2.0;
        let toggle_icon = if self.prefs.sidebar_hidden {
            "panel-left"
        } else {
            "panel-left-close"
        };
        let exists = |place: &super::history::Place| self.place_exists(place);
        let back = self.history.can_go(false, exists);
        let forward = self.history.can_go(true, exists);
        div()
            .absolute()
            .top(px(top))
            .left(px(left + 1.0))
            .flex()
            .items_center()
            .child(
                titlebar_button(
                    palette,
                    "sidebar-toggle",
                    toggle_icon,
                    16.0,
                    true,
                    self.i18n.tr("Toggle sidebar").to_owned(),
                )
                .on_click(cx.listener(|this, _, window, cx| this.toggle_sidebar(window, cx))),
            )
            .child(div().w(px(ARROWS_GAP)))
            .child(
                titlebar_button(
                    palette,
                    "navigate-back",
                    "arrow-left",
                    14.0,
                    back,
                    self.i18n.tr("Go back").to_owned(),
                )
                .on_click(cx.listener(|_, _, window, cx| {
                    window.dispatch_action(Box::new(NavigateBack), cx)
                })),
            )
            .child(
                titlebar_button(
                    palette,
                    "navigate-forward",
                    "arrow-right",
                    14.0,
                    forward,
                    self.i18n.tr("Go forward").to_owned(),
                )
                .on_click(cx.listener(|_, _, window, cx| {
                    window.dispatch_action(Box::new(NavigateForward), cx)
                })),
            )
    }

    /// Lets a header row move the window and zoom it on a double click, where the app draws the
    /// title bar itself.
    pub(crate) fn drag_region(&self, row: Stateful<Div>, cx: &mut Context<Self>) -> Stateful<Div> {
        if !cfg!(target_os = "macos") {
            return row;
        }
        row.on_mouse_down(
            MouseButton::Left,
            cx.listener(|this, _, window, _| this.titlebar_pressed = !window.default_prevented()),
        )
        .on_mouse_up(
            MouseButton::Left,
            cx.listener(|this, _, _, _| this.titlebar_pressed = false),
        )
        .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, window, _| {
            if std::mem::take(&mut this.titlebar_pressed)
                && event.pressed_button == Some(MouseButton::Left)
            {
                window.start_window_move();
            }
        }))
        .on_click(|event, window, _| {
            if event.click_count() == 2 {
                window.titlebar_double_click();
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_embedded_plist_names_the_app_without_claiming_a_bundle() {
        let plist = include_str!("../../macos/Info.plist");
        assert!(plist.contains(&format!("<string>{APP_NAME}</string>")));
        assert!(!plist.contains("CFBundleIdentifier"));
    }

    #[test]
    fn controls_clear_the_traffic_lights_only_where_they_show() {
        assert_eq!(controls_left(true, false), 90.0);
        assert_eq!(controls_left(true, true), 12.0);
        assert_eq!(controls_left(false, false), 12.0);
        // Past the last traffic light (16 + 3 × 14 + 2 × 9 = 76).
        assert!(controls_left(true, false) > 76.0);
        // A header clears the toggle, both arrows and the gaps around them.
        assert_eq!(content_left(12.0), 120.0);
    }
}
