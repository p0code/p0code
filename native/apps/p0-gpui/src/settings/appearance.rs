//! Appearance (`/settings/appearance`): the web's three color scheme tiles, each a wireframe of
//! the window painted with that scheme (`ThemeWireframe.tsx`).

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Context, Div, FontWeight, Hsla, InteractiveElement as _, IntoElement, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, div, px, relative, rgba,
};
use p0_theme as tokens;

use crate::app::P0App;
use crate::settings::ui;
use crate::theme::{AppPalette, ThemePreference};

/// The wireframe's `h-[8.75rem]`.
const PREVIEW_HEIGHT: f32 = 140.0;

fn color(v: u32) -> Hsla {
    rgba(v).into()
}

/// A box placed by fractions of the wireframe, like the web's percentage positions.
fn block(left: f32, top: f32, width: f32, height: f32, bg: Hsla) -> Div {
    div()
        .absolute()
        .left(relative(left))
        .top(px(PREVIEW_HEIGHT * top))
        .w(relative(width))
        .h(px(PREVIEW_HEIGHT * height))
        .bg(bg)
}

fn wireframe(dark: bool) -> Div {
    let theme = tokens::default_theme().variant(dark);
    let app = &theme.app;
    let (canvas, surface) = (color(app.background), color(app.card));
    let message = color(app.message);
    // The web draws these placeholders and dots in fixed grays and Tailwind colors.
    let line = color(app.muted_foreground).opacity(0.25);
    let nav = |top: f32, height: f32, bg: Hsla| block(0.03, top, 0.16, height, bg).rounded(px(6.0));
    let mut side = block(0.74, 0.08, 0.20, 0.46, surface)
        .rounded(px(8.0))
        .border_1()
        .border_color(line)
        .shadow_sm();
    for (ix, dot) in [app.success, app.message_action, app.warning]
        .into_iter()
        .enumerate()
    {
        let top = 0.46 * (0.10 + ix as f32 * 0.30);
        side = side.child(
            div()
                .absolute()
                .left(relative(0.11))
                .right(relative(0.11))
                .top(px(PREVIEW_HEIGHT * top))
                .h(px(PREVIEW_HEIGHT * 0.46 * 0.20))
                .flex()
                .items_center()
                .gap(px(4.0))
                .child(
                    div()
                        .size(px(4.0))
                        .rounded_full()
                        .bg(color(dot).opacity(0.55)),
                )
                .child(div().w(relative(0.52)).h(px(4.0)).rounded(px(2.0)).bg(line)),
        );
    }
    // gpui clips to rectangles, so the painted corners round themselves.
    let corner = px(tokens::RADIUS_LG - 1.0);
    div()
        .size_full()
        .relative()
        .rounded(corner)
        .bg(canvas)
        .child(
            block(0.0, 0.0, 0.22, 1.0, color(theme.sidebar.sidebar))
                .rounded_tl(corner)
                .rounded_bl(corner)
                .border_r_1()
                .border_color(line),
        )
        .child(nav(0.08, 0.08, surface).border_1().border_color(line))
        .child(nav(0.22, 0.07, color(app.accent)))
        .child(nav(0.32, 0.07, message.opacity(0.7)))
        .child(nav(0.42, 0.07, message.opacity(0.5)))
        .child(block(0.48, 0.11, 0.24, 0.09, message).rounded(px(8.0)))
        .child(block(0.27, 0.28, 0.34, 0.05, line).rounded(px(2.0)))
        .child(block(0.27, 0.38, 0.26, 0.05, line).rounded(px(2.0)))
        .child(
            block(0.26, 0.77, 0.68, 0.15, surface)
                .rounded(px(6.0))
                .border_1()
                .border_color(line)
                .px(px(4.0))
                .flex()
                .items_center()
                .justify_between()
                .child(div().w(relative(0.34)).h(px(5.0)).rounded_full().bg(line))
                .child(
                    div()
                        .size(px(12.0))
                        .rounded_full()
                        .bg(color(app.message_action)),
                ),
        )
        .child(side)
}

/// The system tile shows the light scheme on its left half and the dark one on its right.
fn preview(pref: ThemePreference, palette: &AppPalette) -> Div {
    let frame = div()
        .w_full()
        .h(px(PREVIEW_HEIGHT))
        .relative()
        .rounded(px(tokens::RADIUS_LG))
        .border_1()
        .border_color(palette.border.opacity(0.6))
        .overflow_hidden();
    match pref {
        ThemePreference::Light => frame.child(wireframe(false)),
        ThemePreference::Dark => frame.child(wireframe(true)),
        ThemePreference::System => {
            let half = |dark: bool| {
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .w(relative(0.5))
                    .overflow_hidden()
                    .child(
                        div()
                            .absolute()
                            .top_0()
                            .bottom_0()
                            .w(relative(2.0))
                            .left(relative(if dark { -1.0 } else { 0.0 }))
                            .child(wireframe(dark)),
                    )
            };
            frame
                .child(half(false).left_0())
                .child(half(true).right_0())
        }
    }
}

impl P0App {
    pub(crate) fn render_appearance(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut tiles = div().w_full().flex().gap(px(12.0));
        for (pref, label) in [
            (ThemePreference::System, "System"),
            (ThemePreference::Light, "Light"),
            (ThemePreference::Dark, "Dark"),
        ] {
            let active = self.prefs.theme == pref;
            let hover = palette.row_hover.opacity(0.1);
            tiles = tiles.child(
                div()
                    .id(SharedString::from(format!("theme-{label}")))
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .rounded(px(tokens::RADIUS_XL))
                    .cursor_pointer()
                    // The picked tile's 2px ring takes the place of its 1px border.
                    .map(|d| {
                        if active {
                            d.p(px(7.0))
                                .border_2()
                                .border_color(palette.primary_accent)
                                .bg(palette.row_hover.opacity(0.3))
                        } else {
                            d.p(px(8.0))
                                .border_1()
                                .border_color(palette.border.opacity(0.7))
                                .bg(palette.card.opacity(0.6))
                                .hover(move |s| s.bg(hover))
                        }
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        let mut prefs = this.prefs.clone();
                        prefs.theme = pref;
                        this.set_prefs(prefs, window, cx);
                    }))
                    .child(preview(pref, palette))
                    .child(
                        ui::text_xs(div())
                            .flex()
                            .justify_center()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(if active {
                                palette.foreground
                            } else {
                                palette.muted_foreground
                            })
                            .child(SharedString::from(self.i18n.tr(label).to_owned())),
                    ),
            );
        }
        ui::page().child(
            div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(12.0))
                .child(ui::section(
                    palette,
                    self.i18n.tr("Color scheme").to_owned(),
                ))
                .child(tiles),
        )
    }
}
