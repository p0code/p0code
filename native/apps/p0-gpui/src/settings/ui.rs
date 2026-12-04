//! The settings building blocks, sized like the web's (`settingsLayout.tsx` and the
//! `components/ui` controls): a titled section holding a bordered card of rows.

use std::rc::Rc;

use gpui_kit::base::{Switch as BaseSwitch, SwitchThumb, SwitchTrack};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Anchor, AnyElement, App, AppContext as _, BoxShadow, Context, ElementId, Entity, FontWeight,
    Hsla, InteractiveElement as _, IntoElement, ParentElement, RenderOnce, SharedString, Styled,
    Window, div, point, px, svg,
};
use p0_theme as tokens;

use crate::app::P0App;
use crate::motion;
use crate::settings::LocalPrefs;
use crate::theme::AppPalette;

/// The web's `text-sm`.
pub(crate) fn text_sm<E: Styled>(el: E) -> E {
    el.text_size(px(tokens::TEXT_SM.size))
        .line_height(px(tokens::TEXT_SM.line_height))
}

/// The web's `text-xs`.
pub(crate) fn text_xs<E: Styled>(el: E) -> E {
    el.text_size(px(tokens::TEXT_XS.size))
        .line_height(px(tokens::TEXT_XS.line_height))
}

/// A Lucide icon by file name, in one color.
pub(crate) fn icon(name: &str, size: f32, color: Hsla) -> impl IntoElement {
    svg()
        .path(SharedString::from(format!("icons/{name}.svg")))
        .flex_none()
        .size(px(size))
        .text_color(color)
}

/// The web's `shadow-xs/5`.
fn shadow_xs() -> Vec<BoxShadow> {
    vec![BoxShadow {
        color: Hsla::black().opacity(0.05),
        offset: point(px(0.0), px(1.0)),
        blur_radius: px(2.0),
        spread_radius: px(0.0),
        inset: false,
    }]
}

/// Small secondary copy: row descriptions, empty states, hints.
pub(crate) fn note(palette: &AppPalette, text: impl Into<SharedString>) -> gpui_kit::Div {
    text_xs(div())
        .line_height(px(18.0))
        .text_color(palette.muted_foreground)
        .child(text.into())
}

/// A bordered card whose direct children are separated by hairlines (`SettingsGroup`).
pub(crate) fn group(
    palette: &AppPalette,
    rows: impl IntoIterator<Item = AnyElement>,
) -> gpui_kit::Div {
    let mut card = div()
        .w_full()
        .flex()
        .flex_col()
        .rounded(px(tokens::RADIUS_XL))
        .border_1()
        .border_color(palette.border.opacity(0.6))
        // No shadow: gpui paints it under the translucent fill too, which would gray the card.
        .bg(palette.card.opacity(0.4));
    for (ix, row) in rows.into_iter().enumerate() {
        card = card.child(
            div()
                .w_full()
                .when(ix > 0, |d| {
                    d.border_t_1().border_color(palette.border.opacity(0.5))
                })
                .child(row),
        );
    }
    card
}

/// A titled block of settings (`SettingsSection`).
#[derive(IntoElement)]
pub(crate) struct Section {
    palette: AppPalette,
    title: SharedString,
    action: Option<AnyElement>,
    rows: Vec<AnyElement>,
}

pub(crate) fn section(palette: &AppPalette, title: impl Into<SharedString>) -> Section {
    Section {
        palette: *palette,
        title: title.into(),
        action: None,
        rows: Vec::new(),
    }
}

impl Section {
    /// Sits at the right end of the title line.
    pub(crate) fn action(mut self, action: impl IntoElement) -> Self {
        self.action = Some(action.into_any_element());
        self
    }

    pub(crate) fn row(mut self, row: impl IntoElement) -> Self {
        self.rows.push(row.into_any_element());
        self
    }

    pub(crate) fn rows<R: IntoElement>(mut self, rows: impl IntoIterator<Item = R>) -> Self {
        self.rows
            .extend(rows.into_iter().map(IntoElement::into_any_element));
        self
    }
}

impl RenderOnce for Section {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let header = div()
            .min_h(px(28.0))
            .px(px(16.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(16.0))
            .child(
                div()
                    .text_size(px(tokens::TEXT_BASE.size))
                    .line_height(px(tokens::TEXT_BASE.line_height))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.title),
            )
            .children(self.action);
        div()
            .w_full()
            .flex_none()
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(header)
            .when(!self.rows.is_empty(), |d| {
                d.child(group(&self.palette, self.rows))
            })
    }
}

/// One setting: title and description on the left, the control on the right (`SettingsRow`).
#[derive(IntoElement)]
pub(crate) struct Row {
    palette: AppPalette,
    title: SharedString,
    title_extra: Option<AnyElement>,
    description: Option<SharedString>,
    /// Stands where the description would, for a line that holds more than text.
    detail: Option<AnyElement>,
    control: Option<AnyElement>,
    below: Vec<AnyElement>,
}

pub(crate) fn row(palette: &AppPalette, title: impl Into<SharedString>) -> Row {
    Row {
        palette: *palette,
        title: title.into(),
        title_extra: None,
        description: None,
        detail: None,
        control: None,
        below: Vec::new(),
    }
}

impl Row {
    /// A badge or reset button right after the title.
    pub(crate) fn title_extra(mut self, extra: impl IntoElement) -> Self {
        self.title_extra = Some(extra.into_any_element());
        self
    }

    pub(crate) fn description(mut self, description: impl Into<SharedString>) -> Self {
        let description = description.into();
        self.description = (!description.is_empty()).then_some(description);
        self
    }

    pub(crate) fn detail(mut self, detail: impl IntoElement) -> Self {
        self.detail = Some(detail.into_any_element());
        self
    }

    pub(crate) fn control(mut self, control: impl IntoElement) -> Self {
        self.control = Some(control.into_any_element());
        self
    }

    /// Content under the title line, across the row's width.
    pub(crate) fn below(mut self, below: impl IntoElement) -> Self {
        self.below.push(below.into_any_element());
        self
    }
}

impl RenderOnce for Row {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let palette = self.palette;
        let text = div()
            .flex_grow(1.0)
            .flex_basis(px(0.0))
            // Narrower than this beside its control, the control drops below the text, as the
            // web's rows stack in a narrow column.
            .min_w(px(220.0))
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(
                text_sm(div())
                    .min_h(px(20.0))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .font_weight(FontWeight::MEDIUM)
                    .child(div().min_w_0().child(self.title))
                    .children(self.title_extra),
            )
            .children(self.description.map(|d| note(&palette, d).max_w(px(672.0))))
            .children(self.detail);
        div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .w_full()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_x(px(32.0))
                    .gap_y(px(12.0))
                    .child(text)
                    .children(self.control.map(|c| {
                        div()
                            .flex_none()
                            .max_w_full()
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap(px(8.0))
                            .child(c)
                    })),
            )
            .children(self.below)
    }
}

/// The web's `Switch`: a 30×18 track with a 14px thumb that slides over and recolors.
pub(crate) fn switch(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    checked: bool,
    label: impl Into<SharedString>,
    on_change: impl Fn(&bool, &mut Window, &mut App) + 'static,
) -> AnyElement {
    Switch {
        palette: *palette,
        id: id.into(),
        checked,
        label: label.into(),
        on_change: Box::new(on_change),
    }
    .into_any_element()
}

/// The thumb's travel: the track less its padding and the thumb.
const SWITCH_TRAVEL: f32 = 12.0;

type OnChange = Box<dyn Fn(&bool, &mut Window, &mut App)>;

#[derive(IntoElement)]
struct Switch {
    palette: AppPalette,
    id: ElementId,
    checked: bool,
    label: SharedString,
    on_change: OnChange,
}

impl RenderOnce for Switch {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Switch {
            palette,
            id,
            checked,
            label,
            on_change,
        } = self;
        let key = |part: &str| SharedString::from(format!("{id}-{part}"));
        // The first value is taken at once, so a page opens with its switches already set.
        let travel = motion::ease_to(
            key("thumb"),
            if checked { SWITCH_TRAVEL } else { 0.0 },
            motion::SWITCH_THUMB,
            motion::ease_in_out(),
            window,
            cx,
        );
        let track = motion::ease_color_to(
            key("track"),
            if checked {
                palette.primary
            } else {
                palette.input
            },
            motion::SWITCH_TRACK,
            motion::ease_in_out(),
            window,
            cx,
        );
        let thumb = if checked || !palette.dark {
            palette.background
        } else {
            palette.muted_foreground
        };
        BaseSwitch::new(id.clone())
            .checked(checked)
            .accessibility_label(label)
            .on_change(move |next, _, window, cx| on_change(&next, window, cx))
            .cursor_pointer()
            .rounded_full()
            .border_1()
            .border_color(Hsla::transparent_black())
            .focus_visible(|s| s.border_color(palette.primary_accent))
            .child(
                SwitchTrack::new((id, "track"))
                    .checked(checked)
                    .w(px(30.0))
                    .h(px(18.0))
                    .p(px(2.0))
                    .m(px(-1.0))
                    .flex()
                    .rounded_full()
                    .bg(track)
                    .child(
                        SwitchThumb::new(checked)
                            .size(px(14.0))
                            .ml(px(travel))
                            .rounded_full()
                            .bg(thumb)
                            .shadow(shadow_xs()),
                    ),
            )
    }
}

/// The web's `Select`: a 28px bordered trigger with the current label and a chevron, opening a
/// menu with the current choice checked.
pub(crate) fn select<V: Clone + PartialEq + 'static>(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    width: f32,
    options: Vec<(V, SharedString)>,
    current: &V,
    on_pick: impl Fn(&V, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let label = options
        .iter()
        .find(|(value, _)| value == current)
        .map(|(_, label)| label.clone())
        .unwrap_or_default();
    let current = current.clone();
    let on_pick = Rc::new(on_pick);
    let bg = if palette.dark {
        palette.input.opacity(0.32)
    } else {
        palette.background
    };
    Button::new(id)
        .outline()
        .accessibility_label(label.clone())
        .h(px(28.0))
        .w(px(width))
        .px(px(9.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .bg(bg)
        .border_color(palette.input)
        .shadow(shadow_xs())
        .child(
            text_sm(div())
                .w(px(width - 20.0))
                .flex()
                .items_center()
                .gap(px(8.0))
                .font_weight(FontWeight::NORMAL)
                .child(div().flex_1().min_w_0().truncate().child(label))
                .child(icon("chevron-down", 14.0, palette.icon_muted)),
        )
        .dropdown_menu_with_anchor(Anchor::TopRight, move |mut menu, _, _| {
            menu = menu.min_w(px(width)).max_h(px(320.0)).scrollable(true);
            for (value, label) in &options {
                let (value, on_pick) = (value.clone(), on_pick.clone());
                menu = menu.item(
                    PopupMenuItem::new(label.clone())
                        .checked(value == current)
                        .on_click(move |_, window, cx| on_pick(&value, window, cx)),
                );
            }
            menu
        })
        .into_any_element()
}

/// The web's outline `Button` at the settings size.
pub(crate) fn button(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
) -> Button {
    let label = label.into();
    base_button(palette, id)
        .accessibility_label(label.clone())
        .child(text_sm(div()).font_weight(FontWeight::MEDIUM).child(label))
}

/// An outline button with a leading icon.
pub(crate) fn icon_label_button(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    name: &str,
    label: impl Into<SharedString>,
) -> Button {
    let label = label.into();
    base_button(palette, id)
        .accessibility_label(label.clone())
        .child(
            text_sm(div())
                .flex()
                .items_center()
                .gap(px(6.0))
                .font_weight(FontWeight::MEDIUM)
                .child(icon(name, 14.0, palette.muted_foreground))
                .child(label),
        )
}

/// An outline button holding only an icon.
pub(crate) fn icon_button(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    name: &str,
    label: impl Into<SharedString>,
) -> Button {
    base_button(palette, id)
        .accessibility_label(label)
        .w(px(28.0))
        .px_0()
        .child(icon(name, 14.0, palette.muted_foreground))
}

fn base_button(palette: &AppPalette, id: impl Into<ElementId>) -> Button {
    Button::new(id)
        .outline()
        .h(px(28.0))
        .px(px(9.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .bg(if palette.dark {
            palette.input.opacity(0.32)
        } else {
            palette.popover
        })
        .border_color(palette.input)
        .shadow(shadow_xs())
}

/// A borderless 24px button for section titles and the header (`size="xs"`, ghost).
pub(crate) fn ghost_button(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    name: &str,
    label: impl Into<SharedString>,
) -> Button {
    ghost(
        palette,
        id,
        icon(name, 14.0, palette.muted_foreground),
        label,
    )
}

/// A borderless 24px button with a text label only.
pub(crate) fn ghost_label_button(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
) -> Button {
    let label = label.into();
    Button::new(id)
        .ghost()
        .h(px(24.0))
        .px(px(7.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .accessibility_label(label.clone())
        .child(
            text_xs(div())
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.foreground)
                .child(label),
        )
}

/// A borderless 24px button holding only an icon.
pub(crate) fn ghost_icon_button(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    name: &str,
    label: impl Into<SharedString>,
) -> Button {
    Button::new(id)
        .ghost()
        .size(px(24.0))
        .px_0()
        .rounded(px(tokens::CONTROL_RADIUS))
        .accessibility_label(label)
        .child(icon(name, 14.0, palette.muted_foreground))
}

/// A ghost Refresh button whose icon turns while the refresh runs.
pub(crate) fn refresh_button(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    refreshing: bool,
) -> Button {
    let glyph = motion::spinning_icon("refresh-cw", 14.0, palette.muted_foreground, refreshing);
    ghost(palette, id, glyph, label)
}

fn ghost(
    palette: &AppPalette,
    id: impl Into<ElementId>,
    glyph: impl IntoElement,
    label: impl Into<SharedString>,
) -> Button {
    let label = label.into();
    Button::new(id)
        .ghost()
        .h(px(24.0))
        .px(px(7.0))
        .rounded(px(tokens::CONTROL_RADIUS))
        .accessibility_label(label.clone())
        .child(
            text_xs(div())
                .flex()
                .items_center()
                .gap(px(6.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.foreground)
                .child(glyph)
                .child(label),
        )
}

/// The web's `Input` at the settings size.
pub(crate) fn input(state: &Entity<InputState>, width: f32) -> impl IntoElement {
    div()
        .w(px(width))
        .max_w_full()
        .flex_none()
        .child(text_sm(Input::new(state)).h(px(28.0)))
}

/// An input taking the rest of a flex line.
pub(crate) fn input_fill(state: &Entity<InputState>) -> gpui_kit::Div {
    div()
        .flex_1()
        .min_w_0()
        .child(text_sm(Input::new(state)).h(px(28.0)))
}

/// A key cap, as in the web's `Kbd`.
pub(crate) fn kbd(palette: &AppPalette, text: impl Into<SharedString>) -> gpui_kit::Div {
    text_xs(div())
        .flex_none()
        .h(px(20.0))
        .min_w(px(20.0))
        .px(px(4.0))
        .rounded(px(tokens::RADIUS_SM))
        .bg(palette.foreground.opacity(0.07))
        .flex()
        .items_center()
        .justify_center()
        .font_weight(FontWeight::MEDIUM)
        .text_color(palette.muted_foreground)
        .child(text.into())
}

/// A warning or error box between sections.
pub(crate) fn callout(color: Hsla, surface: Hsla) -> gpui_kit::Div {
    text_xs(div())
        .w_full()
        .px(px(12.0))
        .py(px(8.0))
        .rounded(px(tokens::RADIUS_LG))
        .border_1()
        .border_color(color.opacity(0.4))
        .bg(surface)
        .text_color(color)
        .flex()
        .flex_col()
        .gap(px(4.0))
}

/// The column a page's sections stack in.
pub(crate) fn page() -> gpui_kit::Div {
    div().w_full().flex().flex_col().gap(px(32.0))
}

pub(crate) fn muted_row(palette: &AppPalette, text: impl Into<SharedString>) -> AnyElement {
    div()
        .w_full()
        .px(px(16.0))
        .py(px(12.0))
        .child(note(palette, text))
        .into_any_element()
}

/// The row and control shorthands every page uses.
impl P0App {
    /// A translated string.
    pub(crate) fn text(&self, english: &str) -> SharedString {
        SharedString::from(self.i18n.tr(english).to_owned())
    }

    /// A row titled and described with the web's English strings.
    pub(crate) fn row(&self, palette: &AppPalette, title: &str, description: &str) -> Row {
        let row = row(palette, self.text(title));
        if description.is_empty() {
            row
        } else {
            row.description(self.text(description))
        }
    }

    pub(crate) fn section(&self, palette: &AppPalette, title: &str) -> Section {
        section(palette, self.text(title))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn switch_of(
        &self,
        palette: &AppPalette,
        id: impl Into<ElementId>,
        label: &str,
        checked: bool,
        change: impl Fn(&mut P0App, bool, &mut Window, &mut Context<P0App>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        switch(
            palette,
            id,
            checked,
            self.text(label),
            cx.listener(move |this, checked: &bool, window, cx| change(this, *checked, window, cx)),
        )
        .into_any_element()
    }

    /// A select whose option labels are the web's English strings.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn select_of<V: Clone + PartialEq + 'static>(
        &self,
        palette: &AppPalette,
        id: impl Into<ElementId>,
        width: f32,
        options: &[(V, &str)],
        current: V,
        pick: impl Fn(&mut P0App, V, &mut Window, &mut Context<P0App>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let options = options
            .iter()
            .map(|(value, label)| (value.clone(), self.text(label)))
            .collect();
        select(
            palette,
            id,
            width,
            options,
            &current,
            cx.listener(move |this, value: &V, window, cx| pick(this, value.clone(), window, cx)),
        )
        .into_any_element()
    }

    /// Changes this device's preferences and saves them.
    pub(crate) fn update_prefs(
        &mut self,
        change: impl FnOnce(&mut LocalPrefs),
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut prefs = self.prefs.clone();
        change(&mut prefs);
        self.set_prefs(prefs, window, cx);
    }

    /// Sends a `server.updateSettings` patch.
    pub(crate) fn patch_settings(&mut self, patch: serde_json::Value, cx: &mut Context<Self>) {
        self.bridge.update_settings(patch);
        cx.notify();
    }

    pub(crate) fn loading_note(&self, palette: &AppPalette) -> AnyElement {
        note(
            palette,
            SharedString::from(self.i18n.get(p0_i18n::Key::Loading).to_owned()),
        )
        .into_any_element()
    }
}

/// The text field kept in `slot`, created with the setting's current value on first use.
pub(crate) fn field(
    slot: &mut Option<Entity<InputState>>,
    initial: String,
    placeholder: SharedString,
    window: &mut Window,
    cx: &mut Context<P0App>,
) -> Entity<InputState> {
    slot.get_or_insert_with(|| {
        cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(placeholder);
            state.set_value(initial, window, cx);
            state
        })
    })
    .clone()
}

impl P0App {
    /// A switch row for a boolean server setting.
    pub(crate) fn server_switch_row(
        &self,
        palette: &AppPalette,
        key: &'static str,
        title: &str,
        description: &str,
        checked: bool,
        cx: &mut Context<Self>,
    ) -> Row {
        let control = self.switch_of(
            palette,
            key,
            title,
            checked,
            move |this, on, _, cx| this.patch_settings(serde_json::json!({ key: on }), cx),
            cx,
        );
        self.row(palette, title, description).control(control)
    }

    /// An input with a Save button that hands the trimmed text to `save`.
    pub(crate) fn saved_input(
        &self,
        palette: &AppPalette,
        id: &'static str,
        input: &Entity<InputState>,
        width: f32,
        save: impl Fn(&mut P0App, String, &mut Context<P0App>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let saved = input.clone();
        div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(self::input(input, width))
            .child(button(palette, id, self.text("Save")).on_click(cx.listener(
                move |this, _, _, cx| {
                    let value = saved.read(cx).value().trim().to_owned();
                    save(this, value, cx);
                },
            )))
            .into_any_element()
    }

    /// A switch that turns a day count on or off, with the count beside it while on.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn days_control(
        &self,
        palette: &AppPalette,
        key: &'static str,
        title: &str,
        value: Option<u64>,
        input: Entity<InputState>,
        default_days: u64,
        parse: impl Fn(&str) -> Option<u64> + Copy + 'static,
        patch: fn(serde_json::Value) -> serde_json::Value,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut controls = div().flex().items_center().gap(px(8.0));
        if value.is_some() {
            let saved = input.clone();
            controls = controls
                .child(self::input(&input, 72.0))
                .child(note(palette, self.text("days")))
                .child(
                    button(
                        palette,
                        SharedString::from(format!("save-{key}")),
                        self.text("Save"),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(days) = parse(&saved.read(cx).value()) {
                            this.patch_settings(patch(days.into()), cx);
                        }
                    })),
                );
        }
        controls
            .child(self.switch_of(
                palette,
                SharedString::from(format!("toggle-{key}")),
                title,
                value.is_some(),
                move |this, on, _, cx| {
                    let next = if on {
                        parse(&input.read(cx).value())
                            .unwrap_or(default_days)
                            .into()
                    } else {
                        serde_json::Value::Null
                    };
                    this.patch_settings(patch(next), cx);
                },
                cx,
            ))
            .into_any_element()
    }
}
