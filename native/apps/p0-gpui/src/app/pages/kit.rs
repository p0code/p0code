//! The pieces the pull request, issue and workflow pages share: a loadable value, label chips,
//! state glyphs, the empty and unavailable states and the search field.

use gpui_kit::component::input::{Input, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, ElementId, Entity, FontWeight, Hsla, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, Stateful, Styled as _, div, px, rgb,
};
use p0_theme as tokens;

use crate::settings::ui::{self, icon, text_sm, text_xs};
use crate::theme::AppPalette;

/// A value read from the server: not asked for yet, on its way, here, or refused.
#[derive(Debug, Clone, Default)]
pub(super) enum Load<T> {
    #[default]
    Idle,
    Loading,
    Ready(T),
    Failed(String),
}

impl<T> Load<T> {
    pub fn ready(&self) -> Option<&T> {
        match self {
            Self::Ready(value) => Some(value),
            _ => None,
        }
    }

    pub fn is_loading(&self) -> bool {
        matches!(self, Self::Loading)
    }
}

/// `#rrggbb` (the `#` optional), as forges send label colors.
pub(super) fn hex_color(text: &str) -> Option<Hsla> {
    let digits = text.trim().trim_start_matches('#');
    if digits.len() != 6 {
        return None;
    }
    u32::from_str_radix(digits, 16)
        .ok()
        .map(|value| rgb(value).into())
}

/// A label as the web's `PullRequestLabelChip` draws it: its color as a tint, border and text.
pub(super) fn label_chip(palette: &AppPalette, name: &str, color: Option<&str>) -> AnyElement {
    let tone = color
        .and_then(hex_color)
        .unwrap_or(palette.muted_foreground);
    text_xs(div())
        .flex_none()
        .h(px(18.0))
        .px(px(6.0))
        .rounded(px(999.0))
        .border_1()
        .border_color(tone.opacity(0.45))
        .bg(tone.opacity(0.14))
        .text_color(if palette.dark {
            tone.opacity(0.95)
        } else {
            palette.foreground.opacity(0.85)
        })
        .flex()
        .items_center()
        .child(SharedString::from(name.to_owned()))
        .into_any_element()
}

/// A pill with an icon, for a state or a count.
pub(super) fn badge(
    palette: &AppPalette,
    icon_name: &str,
    label: impl Into<SharedString>,
    tone: Hsla,
) -> AnyElement {
    let _ = palette;
    text_xs(div())
        .flex_none()
        .h(px(22.0))
        .px(px(8.0))
        .gap(px(5.0))
        .rounded(px(999.0))
        .bg(tone.opacity(0.14))
        .text_color(tone)
        .font_weight(FontWeight::MEDIUM)
        .flex()
        .items_center()
        .child(icon(icon_name, 13.0, tone))
        .child(label.into())
        .into_any_element()
}

/// A circle with the author's initial, standing in for the avatar the web loads.
pub(super) fn avatar(palette: &AppPalette, login: &str, size: f32) -> AnyElement {
    let initial = login
        .trim_start_matches('@')
        .chars()
        .next()
        .map(|c| c.to_uppercase().collect::<String>())
        .unwrap_or_else(|| "?".to_owned());
    div()
        .flex_none()
        .size(px(size))
        .rounded(px(999.0))
        .bg(palette.foreground.opacity(0.1))
        .text_color(palette.muted_foreground)
        .text_size(px((size * 0.6).max(8.0)))
        .font_weight(FontWeight::MEDIUM)
        .flex()
        .items_center()
        .justify_center()
        .child(SharedString::from(initial))
        .into_any_element()
}

/// The web's `Empty`: an icon, a title, a sentence and the actions that follow from it.
pub(super) fn empty_state(
    palette: &AppPalette,
    icon_name: &str,
    title: impl Into<SharedString>,
    description: Option<SharedString>,
    actions: Vec<AnyElement>,
) -> AnyElement {
    let mut column = div()
        .w_full()
        .flex_1()
        .min_h(px(240.0))
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(12.0))
        .px(px(24.0))
        .child(
            div()
                .size(px(40.0))
                .rounded(px(tokens::RADIUS_LG))
                .border_1()
                .border_color(palette.border)
                .bg(palette.card.opacity(0.5))
                .flex()
                .items_center()
                .justify_center()
                .child(icon(icon_name, 20.0, palette.muted_foreground)),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .items_center()
                .gap(px(4.0))
                .max_w(px(420.0))
                .child(
                    text_sm(div())
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(palette.foreground)
                        .child(title.into()),
                )
                .children(description.map(|text| {
                    text_xs(div())
                        .text_color(palette.muted_foreground)
                        .text_center()
                        .child(text)
                })),
        );
    if !actions.is_empty() {
        column = column.child(
            div()
                .flex()
                .flex_wrap()
                .justify_center()
                .gap(px(8.0))
                .children(actions),
        );
    }
    column.into_any_element()
}

/// Rows of grey bars where the web shows its list ghost; still, since nothing here should
/// repaint on its own.
pub(super) fn ghost_rows(
    palette: &AppPalette,
    rows: usize,
    caption: Option<SharedString>,
) -> AnyElement {
    let bar = |width: f32, height: f32| {
        div()
            .h(px(height))
            .w(px(width))
            .max_w_full()
            .rounded(px(tokens::RADIUS_SM))
            .bg(palette.foreground.opacity(0.07))
    };
    let mut column = div().w_full().flex().flex_col().gap(px(2.0));
    for ix in 0..rows {
        let title = [260.0, 340.0, 200.0, 300.0][ix % 4];
        column = column.child(
            div()
                .w_full()
                .px(px(12.0))
                .py(px(10.0))
                .flex()
                .items_start()
                .gap(px(8.0))
                .child(bar(16.0, 16.0))
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(bar(title, 14.0))
                        .child(bar(title * 0.55, 10.0)),
                ),
        );
    }
    if let Some(caption) = caption {
        column = column.child(
            text_xs(div())
                .w_full()
                .py(px(8.0))
                .text_center()
                .text_color(palette.muted_foreground)
                .child(caption),
        );
    }
    column.into_any_element()
}

/// The search field: a magnifier then the input, filling its line.
pub(super) fn search_field(
    palette: &AppPalette,
    state: &Entity<InputState>,
    min_width: f32,
) -> AnyElement {
    div()
        .flex_1()
        .min_w(px(min_width))
        .h(px(28.0))
        .flex()
        .items_center()
        .gap(px(6.0))
        .px(px(8.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .border_1()
        .border_color(palette.input)
        .bg(if palette.dark {
            palette.input.opacity(0.32)
        } else {
            palette.background
        })
        .child(icon("search", 14.0, palette.muted_foreground))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(text_sm(Input::new(state).appearance(false).px_0()).h(px(26.0))),
        )
        .into_any_element()
}

/// A section label with its count and a rule, as the web's list groups head their rows.
pub(super) fn group_header(
    palette: &AppPalette,
    icon_name: &str,
    label: impl Into<SharedString>,
    count: usize,
) -> AnyElement {
    div()
        .w_full()
        .px(px(12.0))
        .pb(px(4.0))
        .flex()
        .items_center()
        .gap(px(8.0))
        .child(icon(icon_name, 14.0, palette.muted_foreground.opacity(0.7)))
        .child(
            text_xs(div())
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.muted_foreground.opacity(0.7))
                .child(label.into()),
        )
        .child(
            text_xs(div())
                .text_color(palette.muted_foreground.opacity(0.5))
                .child(SharedString::from(count.to_string())),
        )
        .child(div().flex_1().h(px(1.0)).bg(palette.border.opacity(0.6)))
        .into_any_element()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Tone {
    Primary,
    Outline,
    Danger,
}

/// A 28px button. A disabled one is dimmed and takes no click handler from its caller.
pub(super) fn action(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    icon_name: Option<&str>,
    label: impl Into<SharedString>,
    tone: Tone,
    enabled: bool,
) -> Stateful<gpui_kit::Div> {
    let color = match tone {
        Tone::Primary => palette.primary_foreground,
        Tone::Outline => palette.foreground,
        Tone::Danger => palette.error,
    };
    text_sm(div())
        .id(id)
        .h(px(28.0))
        .px(px(10.0))
        .flex()
        .flex_none()
        .items_center()
        .gap(px(6.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .border_1()
        .font_weight(FontWeight::MEDIUM)
        .text_color(color)
        .map(|d| match tone {
            Tone::Primary => d.bg(palette.primary).border_color(palette.primary),
            Tone::Outline => d.bg(palette.popover).border_color(palette.input),
            Tone::Danger => d
                .bg(palette.popover)
                .border_color(palette.error.opacity(0.4)),
        })
        .when(enabled, |d| {
            d.cursor_pointer().hover(|s| match tone {
                Tone::Primary => s.bg(palette.primary.opacity(0.9)),
                _ => s.bg(palette.row_hover),
            })
        })
        .when(!enabled, |d| d.opacity(0.5))
        .children(icon_name.map(|name| icon(name, 14.0, color)))
        .child(label.into())
}

/// A warning or error box, as the web's `Alert`.
pub(super) fn banner(palette: &AppPalette, color: Hsla, surface: Hsla) -> gpui_kit::Div {
    let _ = palette;
    ui::callout(color, surface)
}
