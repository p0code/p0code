//! Motion: the web's durations and easings (Tailwind's defaults, `index.css` and the classes of
//! `components/ui`) and the few shapes built on them.
//!
//! GPUI has no element transform and no backdrop blur, so the web's `scale-98` on popups is left
//! out. It also has no group opacity: a fading surface's shadow shows through it, so shadows are
//! faded faster than their surface.
//!
//! Reduced motion: `gpui_kit::init` reads the system setting into `App::reduce_motion`, and every
//! helper here goes through an API that honors it.
//!
//! Cost: a transition or `with_animation` redraws the window each frame while it runs, so they
//! are for one-shots. Anything that loops uses a timed SVG transformation, which GPUI moves at
//! present time without redrawing, and only while it is on screen.

use std::time::Duration;

use gpui_kit::base::animation::{Lerp, cubic_bezier};
use gpui_kit::base::motion::{
    Easing, Presence, PresenceSample, Transition, TransitionId, transition,
};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::{
    Animation, AnimationExt as _, AnyElement, AnyView, App, AppContext as _, Context, ElementId,
    HighlightStyle, Hsla, IntoElement, ParentElement as _, Render, Rgba, SharedString,
    StatefulInteractiveElement, Styled as _, StyledText, Svg, TimedTransformation, Transformation,
    Window, div, px, size, svg,
};

/// Tailwind's `--default-transition-duration`: `transition-*` with no `duration-*`, and the
/// popover, tooltip and `AppRouteModal` classes (`duration-150`).
pub const FAST: Duration = Duration::from_millis(150);
/// `ui/dialog`'s `duration-200`, its backdrop, and `ui/switch`'s track colors.
pub const DIALOG: Duration = Duration::from_millis(200);
/// `ui/switch`'s thumb (`translate .15s`).
pub const SWITCH_THUMB: Duration = FAST;
pub const SWITCH_TRACK: Duration = DIALOG;
/// New blocks of a streaming reply (`.chat-markdown[data-streaming] > *`).
pub const STREAM_FADE: Duration = Duration::from_millis(600);
/// `animate-spin`.
pub const SPIN_PERIOD: Duration = Duration::from_secs(1);
/// `--animate-status-ping`.
pub const PING_PERIOD: Duration = Duration::from_secs(2);
/// `live-activity-focus 2.2s steps(30) 3`.
pub const SHIMMER_PERIOD: Duration = Duration::from_millis(2200);
pub const SHIMMER_STEPS: u32 = 30;
pub const SHIMMER_PASSES: u32 = 3;
/// Base UI's tooltip open delay, which the web leaves at its default.
pub const TOOLTIP_DELAY: Duration = Duration::from_millis(600);
/// Each frame of a loop presents the whole window, so loops run no faster than they need to: a
/// spinner reads as smooth at 30, and the web steps its ping at 10 (`steps(8)` over 0.8s).
const SPIN_FPS: f32 = 30.0;
const PING_FPS: f32 = 10.0;

/// Tailwind's `ease-out`.
pub fn ease_out() -> Easing {
    Easing::CubicBezier {
        x1: 0.0,
        y1: 0.0,
        x2: 0.2,
        y2: 1.0,
    }
}

/// Tailwind's `ease-in-out`, also its default timing function.
pub fn ease_in_out() -> Easing {
    Easing::CubicBezier {
        x1: 0.4,
        y1: 0.0,
        x2: 0.2,
        y2: 1.0,
    }
}

/// CSS's own `ease-out` keyword, which `Element.animate` and plain `transition` rules use.
fn css_ease_out() -> impl Fn(f32) -> f32 {
    cubic_bezier(0.0, 0.0, 0.58, 1.0)
}

/// [`ease_out`] as the curve an `Animation` takes.
pub fn ease_out_curve() -> impl Fn(f32) -> f32 {
    cubic_bezier(0.0, 0.0, 0.2, 1.0)
}

/// How far a surface that mounts and unmounts is, 0 to 1. Render it while
/// `should_render()`, so it can fade out after `present` turns false.
pub fn presence(
    id: impl Into<TransitionId>,
    present: bool,
    duration: Duration,
    easing: Easing,
    window: &mut Window,
    cx: &mut App,
) -> PresenceSample {
    Presence::new(id, present)
        .transition(Transition::new(duration).easing(easing))
        .sample(window, cx)
}

/// A value that eases toward `target` whenever it changes, like a CSS transition. The first
/// value is taken at once.
pub fn ease_to<T>(
    id: impl Into<SharedString>,
    target: T,
    duration: Duration,
    easing: Easing,
    window: &mut Window,
    cx: &mut App,
) -> T
where
    T: gpui_kit::base::motion::Interpolate + PartialEq + 'static,
{
    transition(
        String::from(id.into()),
        target,
        Transition::new(duration).easing(easing),
        window,
        cx,
    )
}

/// A color mixed channel by channel in sRGB, as CSS transitions mix it. GPUI's own `Hsla` mix
/// sweeps through the hues between two unlike colors.
#[derive(Clone, Copy, PartialEq)]
struct Srgb(Rgba);

impl Lerp for Srgb {
    fn lerp(&self, target: &Self, t: f32) -> Self {
        let mix = |from: f32, to: f32| from + (to - from) * t;
        let (from, to) = (self.0, target.0);
        Srgb(Rgba {
            r: mix(from.r, to.r),
            g: mix(from.g, to.g),
            b: mix(from.b, to.b),
            a: mix(from.a, to.a),
        })
    }
}

fn mix_color(from: Hsla, to: Hsla, t: f32) -> Hsla {
    Srgb(from.into()).lerp(&Srgb(to.into()), t).0.into()
}

/// [`ease_to`] for a color.
pub fn ease_color_to(
    id: impl Into<SharedString>,
    target: Hsla,
    duration: Duration,
    easing: Easing,
    window: &mut Window,
    cx: &mut App,
) -> Hsla {
    ease_to(id, Srgb(target.into()), duration, easing, window, cx)
        .0
        .into()
}

/// A streaming reply's new block fading in (CSS `ease-out` over 600ms). It redraws the whole
/// window, often one block after another, so it is held to 30 frames a second.
pub fn fade_in_streamed<E>(element: E, id: impl Into<ElementId>) -> AnyElement
where
    E: IntoElement + gpui_kit::Styled + 'static,
{
    element
        .with_animation(
            id,
            Animation::new(STREAM_FADE)
                .with_easing(css_ease_out())
                .with_max_fps(30.0),
            |element, delta| element.opacity(delta),
        )
        .into_any_element()
}

/// `--animate-skeleton: skeleton 2.4s infinite`.
const SKELETON_PERIOD: Duration = Duration::from_millis(2400);

/// The skeleton's opacity `delta` of the way through a period: full, a four-step dip to 55% at
/// 50%, held, and a four-step return from 92%.
pub fn skeleton_opacity(delta: f32) -> f32 {
    let step = |t: f32| (t * 4.0).ceil().clamp(0.0, 4.0) / 4.0;
    match delta {
        d if d < 0.42 => 1.0,
        d if d < 0.5 => 1.0 - 0.45 * step((d - 0.42) / 0.08),
        d if d < 0.92 => 0.55,
        d => 0.55 + 0.45 * step((d - 0.92) / 0.08),
    }
}

/// The web's `Skeleton`: a muted bar that breathes while something loads. It redraws the window
/// at 8 frames a second for as long as it is on screen, so it belongs only where a load is
/// under way.
pub fn skeleton(
    id: impl Into<ElementId>,
    color: Hsla,
    width: gpui_kit::Length,
    height: f32,
    pill: bool,
) -> AnyElement {
    let bar = div()
        .h(px(height))
        .w(width)
        .flex_none()
        .bg(color.opacity(0.15));
    let bar = if pill {
        bar.rounded_full()
    } else {
        bar.rounded(px(4.0))
    };
    bar.with_animation(
        id,
        Animation::new(SKELETON_PERIOD).repeat().with_max_fps(8.0),
        |bar, delta| bar.opacity(skeleton_opacity(delta)),
    )
    .into_any_element()
}

/// `WorkHistorySkeleton`: three rows, each a small block and a bar, while a list loads.
pub fn skeleton_rows(id: &str, color: Hsla) -> gpui_kit::Div {
    let widths = [0.4, 0.6, 1.0 / 3.0];
    let mut rows = div()
        .flex()
        .flex_col()
        .gap(px(8.0))
        .px(px(4.0))
        .py(px(12.0));
    for (ix, width) in widths.into_iter().enumerate() {
        rows = rows.child(
            div()
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(skeleton(
                    SharedString::from(format!("{id}-block-{ix}")),
                    color,
                    px(12.0).into(),
                    12.0,
                    false,
                ))
                .child(skeleton(
                    SharedString::from(format!("{id}-bar-{ix}")),
                    color,
                    gpui_kit::relative(width).into(),
                    10.0,
                    true,
                )),
        );
    }
    rows
}

/// A Lucide icon that turns once a second while `spinning`.
pub fn spinning_icon(name: &str, size: f32, color: Hsla, spinning: bool) -> Svg {
    let icon = svg()
        .path(SharedString::from(format!("icons/{name}.svg")))
        .flex_none()
        .size(px(size))
        .text_color(color);
    if !spinning {
        return icon;
    }
    icon.with_timed_transformation(
        TimedTransformation::rotation(SPIN_PERIOD, Transformation::default())
            .with_max_fps(SPIN_FPS),
    )
}

/// A Lucide icon turned `angle` radians clockwise, as the web's `rotate-*` classes turn a chevron.
pub fn turned_icon(name: &str, size: f32, color: Hsla, angle: f32) -> Svg {
    svg()
        .path(SharedString::from(format!("icons/{name}.svg")))
        .flex_none()
        .size(px(size))
        .text_color(color)
        .with_transformation(Transformation::rotate(gpui_kit::radians(angle)))
}

/// A status dot; while `pinging` a ring bursts out of it every two seconds, as the web's
/// `animate-status-ping` does.
pub fn status_dot(diameter: f32, color: Hsla, pinging: bool) -> gpui_kit::Div {
    let dot = |alpha: f32| {
        svg()
            .path("glyphs/dot.svg")
            .absolute()
            .top_0()
            .left_0()
            .size(px(diameter))
            .text_color(color.opacity(alpha))
    };
    let mut slot = div()
        .flex_none()
        .relative()
        .size(px(diameter))
        .child(dot(1.0));
    if pinging {
        let from = Transformation::scale(size(0.75, 0.75)).with_alpha(0.9);
        let to = Transformation::scale(size(2.0, 2.0)).with_alpha(0.0);
        // The web bursts for 40% of the period and then holds; a quint ease-out is spent by then.
        slot = slot.child(
            dot(1.0).with_timed_transformation(
                TimedTransformation::new(PING_PERIOD)
                    .from(from)
                    .to(to)
                    .with_easing(gpui_kit::Easing::EaseOutQuint)
                    .with_max_fps(PING_FPS),
            ),
        );
    }
    slot
}

/// A label with a band of `lit` color sweeping across `base`.
pub fn shimmer_text(text: &SharedString, progress: f32, base: Hsla, lit: Hsla) -> StyledText {
    let chars = text.chars().count();
    let highlights: Vec<_> = text
        .char_indices()
        .zip(shimmer_light(chars, progress))
        .filter(|(_, light)| *light > 0.0)
        .map(|((start, c), light)| {
            let style = HighlightStyle {
                color: Some(mix_color(base, lit, light)),
                ..HighlightStyle::default()
            };
            (start..start + c.len_utf8(), style)
        })
        .collect();
    StyledText::new(text.clone()).with_highlights(highlights)
}

/// How lit each character of a shimmering label is at `progress` through one pass, 0 to 1. The
/// web sweeps a 72px band; at 14px text that is about ten characters either side.
pub fn shimmer_light(chars: usize, progress: f32) -> impl Iterator<Item = f32> {
    const HALF_BAND: f32 = 5.0;
    let center = progress * (chars as f32 + 2.0 * HALF_BAND) - HALF_BAND;
    (0..chars).map(move |ix| {
        let distance = (ix as f32 + 0.5 - center).abs() / HALF_BAND;
        (1.0 - distance).clamp(0.0, 1.0)
    })
}

/// Where one-shot `delta` over all passes falls within its pass, in the web's discrete steps.
pub fn shimmer_progress(delta: f32) -> f32 {
    if delta >= 1.0 {
        return 1.0;
    }
    let pass = (delta * SHIMMER_PASSES as f32).fract();
    (pass * SHIMMER_STEPS as f32).floor() / SHIMMER_STEPS as f32
}

/// The shimmer's timeline: three passes, then still. It redraws only at the web's step rate.
pub fn shimmer_animation() -> Animation {
    Animation::new(SHIMMER_PERIOD * SHIMMER_PASSES)
        .with_max_fps(SHIMMER_STEPS as f32 / SHIMMER_PERIOD.as_secs_f32())
}

struct FadingTooltip(AnyView);

impl Render for FadingTooltip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().child(self.0.clone()).with_animation(
            "tooltip-fade",
            Animation::new(FAST).with_easing(ease_out_curve()),
            |tooltip, delta| tooltip.opacity(delta),
        )
    }
}

/// A tooltip view that fades in like the web's.
pub fn fading_tooltip(tooltip: AnyView, cx: &mut App) -> AnyView {
    cx.new(|_| FadingTooltip(tooltip)).into()
}

/// The web's tooltip on any hoverable element: its delay and its fade.
pub trait Hint: StatefulInteractiveElement + Sized {
    fn hint(self, text: impl Into<SharedString>) -> Self {
        let text = text.into();
        self.tooltip_show_delay(TOOLTIP_DELAY)
            .tooltip(move |window, cx| {
                let tooltip = Tooltip::new(text.clone()).build(window, cx);
                fading_tooltip(tooltip, cx)
            })
    }
}

impl<E: StatefulInteractiveElement> Hint for E {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colors_mix_in_srgb_without_sweeping_through_other_hues() {
        let red: Hsla = gpui_kit::rgb(0xff0000).into();
        let blue: Hsla = gpui_kit::rgb(0x0000ff).into();
        let half = Rgba::from(mix_color(red, blue, 0.5));
        // An HSL mix would land on green.
        assert!(half.g < 0.01 && (half.r - 0.5).abs() < 0.01 && (half.b - 0.5).abs() < 0.01);
    }

    #[test]
    fn the_skeleton_breathes_in_four_steps_each_way() {
        assert_eq!(skeleton_opacity(0.0), 1.0);
        assert_eq!(skeleton_opacity(0.41), 1.0);
        assert!((skeleton_opacity(0.45) - 0.775).abs() < 0.001);
        assert_eq!(skeleton_opacity(0.7), 0.55);
        assert!(skeleton_opacity(0.95) > 0.55 && skeleton_opacity(0.95) < 1.0);
        assert_eq!(skeleton_opacity(0.999), 1.0);
    }

    #[test]
    fn the_shimmer_makes_three_stepped_passes_and_stops() {
        assert_eq!(shimmer_progress(0.0), 0.0);
        // Halfway through the second pass.
        assert_eq!(shimmer_progress(0.5), 0.5);
        // Between two steps the band holds still.
        assert_eq!(shimmer_progress(0.001), 0.0);
        assert_eq!(shimmer_progress(1.0), 1.0);
    }

    #[test]
    fn the_shimmer_band_enters_from_the_left_and_leaves_on_the_right() {
        assert!(shimmer_light(20, 0.0).all(|light| light == 0.0));
        assert!(shimmer_light(20, 1.0).all(|light| light == 0.0));
        let middle: Vec<f32> = shimmer_light(20, 0.5).collect();
        assert!(middle[10] > 0.8 && middle[0] == 0.0 && middle[19] == 0.0);
    }
}
