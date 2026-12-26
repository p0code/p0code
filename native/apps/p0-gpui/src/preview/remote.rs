use std::cell::Cell;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use gpui_kit::StyledImage as _;
use gpui_kit::{
    Bounds, ClickEvent, FocusHandle, Image, InteractiveElement as _, IntoElement, KeyDownEvent,
    ObjectFit, ParentElement as _, Pixels, StatefulInteractiveElement as _, Styled as _, canvas,
    div,
};
use serde::Deserialize;
use serde_json::Value;

use crate::bridge::StreamTask;
use tokio::sync::mpsc;

#[derive(Default)]
pub struct RemoteFrame {
    pub image: Option<Arc<Image>>,
    pub error: Option<String>,
    pub viewport: Option<(u32, u32)>,
}

pub struct RemotePreview {
    pub frame: Arc<Mutex<RemoteFrame>>,
    pub input: mpsc::Sender<Value>,
}

pub fn view(
    image: Arc<Image>,
    viewport: Option<(u32, u32)>,
    input: mpsc::Sender<Value>,
    focus: FocusHandle,
) -> impl IntoElement {
    let bounds = Rc::new(Cell::<Option<Bounds<Pixels>>>::default());
    let measure = bounds.clone();
    let keyboard = input.clone();
    div()
        .id("remote-preview-frame")
        .role(gpui_kit::Role::Group)
        .relative()
        .flex_1()
        .min_h_0()
        .track_focus(&focus)
        .child(
            gpui_kit::img(image)
                .size_full()
                .object_fit(ObjectFit::Contain),
        )
        .child(
            canvas(
                move |bounds, _, _| measure.set(Some(bounds)),
                |_, (), _, _| {},
            )
            .absolute()
            .inset_0(),
        )
        .on_click(move |event: &ClickEvent, window, cx| {
            let (Some(bounds), Some((width, height))) = (bounds.get(), viewport) else {
                return;
            };
            let (width, height) = (width as f32, height as f32);
            let (box_w, box_h) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
            let scale = (box_w / width).min(box_h / height);
            if scale <= 0.0 {
                return;
            }
            let point = event.position() - bounds.origin;
            let x = (f32::from(point.x) - (box_w - width * scale) / 2.0) / scale;
            let y = (f32::from(point.y) - (box_h - height * scale) / 2.0) / scale;
            if !(0.0..width).contains(&x) || !(0.0..height).contains(&y) {
                return;
            }
            window.focus(&focus, cx);
            for (action, buttons) in [("down", 1), ("up", 0)] {
                let _ = input.try_send(serde_json::json!({
                    "type": "mouse", "action": action, "x": x, "y": y, "button": "left",
                    "buttons": buttons, "clickCount": event.click_count(), "modifiers": 0,
                }));
            }
        })
        .on_key_down(move |event: &KeyDownEvent, _, cx| {
            let key = &event.keystroke;
            if !key.modifiers.control
                && !key.modifiers.platform
                && !key.modifiers.alt
                && let Some(text) = key.key_char.as_deref()
                && !text.chars().any(char::is_control)
            {
                let _ = keyboard.try_send(serde_json::json!({ "type": "text", "text": text }));
                cx.stop_propagation();
                return;
            }
            let (name, code) = match key.key.as_str() {
                "enter" => ("Enter", 13),
                "backspace" => ("Backspace", 8),
                "tab" => ("Tab", 9),
                "escape" => ("Escape", 27),
                "up" => ("ArrowUp", 38),
                "down" => ("ArrowDown", 40),
                "left" => ("ArrowLeft", 37),
                "right" => ("ArrowRight", 39),
                _ => return,
            };
            for action in ["down", "up"] {
                let _ = keyboard.try_send(serde_json::json!({
                    "type": "key", "action": action, "key": name, "code": name, "keyCode": code,
                    "modifiers": if key.modifiers.shift { 8 } else { 0 },
                }));
            }
            cx.stop_propagation();
        })
}

#[derive(Deserialize)]
pub struct DiscoveredPorts {
    pub servers: Vec<DiscoveredPort>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPort {
    pub port: u16,
    pub url: String,
    pub process_name: Option<String>,
    pub terminal: Option<PortOwner>,
    pub agent: Option<PortOwner>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortOwner {
    pub thread_id: String,
}

pub struct RemotePorts {
    pub urls: Arc<Mutex<Vec<(u16, String, String)>>>,
    pub _task: StreamTask,
}
