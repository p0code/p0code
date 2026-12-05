//! TeX to a self-contained SVG through `ratex`, a Rust port of KaTeX with its fonts built in.
//!
//! Typesetting runs on the UI thread the first time a formula is drawn, so a formula has its
//! final size from its first frame: nothing reflows while a reply streams. The input limits in
//! `math_delims` and here keep that cheap; GPUI rasterizes the SVG off the thread.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::{App, Hsla, Image, ImageFormat, Rgba};
use ratex_layout::{LayoutOptions, layout, to_display_list, validate_layout};
use ratex_parser::parse;
use ratex_svg::{SvgColorSyntax, SvgOptions, render_to_svg_with_color_syntax};
use ratex_types::color::Color;
use ratex_types::display_item::DisplayItem;
use ratex_types::math_style::MathStyle;

use crate::math_delims::MAX_TEX_BYTES;

/// KaTeX sets math a step larger than the text around it.
const MATH_SCALE: f32 = 1.21;
/// Room around the box for glyphs that overhang it. The view overlaps it with its neighbors.
pub const PADDING: f32 = 2.0;
/// GPUI rasterizes at twice the size, so a formula costs up to 16 bytes of image per pixel
/// of its area: these bound one formula to 6 MB and a thread's formulas to 200 MB.
const MAX_SIDE: f32 = 4096.0;
const MAX_AREA: f32 = 400_000.0;
const MAX_CACHED_AREA: f32 = 12_000_000.0;
const MAX_CACHED: usize = 2048;
const MAX_SVG_BYTES: usize = 1024 * 1024;

/// One typeset formula and its size in pixels. The baseline is `ascent` below the top.
pub struct Typeset<T = Arc<Image>> {
    pub image: T,
    pub width: f32,
    pub ascent: f32,
    pub descent: f32,
}

impl<T> Typeset<T> {
    pub fn height(&self) -> f32 {
        self.ascent + self.descent
    }
}

#[derive(PartialEq, Eq, Hash)]
struct Key {
    tex: String,
    display: bool,
    text_size: u32,
    color: [u32; 4],
}

#[derive(Default)]
struct Cache {
    /// Failures are cached too, so unsupported TeX is parsed once.
    entries: HashMap<Key, Option<Arc<Typeset>>>,
    area: f32,
}

thread_local! {
    static CACHE: RefCell<Cache> = RefCell::default();
}

/// The formula in `color` beside text of `text_size` pixels. `None` for TeX that cannot be
/// typeset, or past the cache's bounds; the caller shows those as written.
pub fn typeset(tex: &str, display: bool, text_size: f32, color: Hsla) -> Option<Arc<Typeset>> {
    let color: Rgba = color.into();
    let key = Key {
        tex: tex.to_owned(),
        display,
        text_size: text_size.to_bits(),
        color: [color.r, color.g, color.b, color.a].map(f32::to_bits),
    };
    CACHE.with_borrow_mut(|cache| {
        if let Some(cached) = cache.entries.get(&key) {
            return cached.clone();
        }
        // Full: nothing is evicted here, which would flicker the formulas already shown.
        if cache.entries.len() >= MAX_CACHED || cache.area >= MAX_CACHED_AREA {
            return None;
        }
        let typeset = render_svg(tex, display, text_size, color).map(|svg| {
            cache.area += svg.width * svg.height();
            Arc::new(Typeset {
                image: Arc::new(Image::from_bytes(ImageFormat::Svg, svg.image.into_bytes())),
                width: svg.width,
                ascent: svg.ascent,
                descent: svg.descent,
            })
        });
        cache.entries.insert(key, typeset.clone());
        typeset
    })
}

/// Drops every formula and its decoded image: another thread or theme needs other ones.
pub fn clear(cx: &mut App) {
    let cache = CACHE.take();
    for typeset in cache.entries.into_values().flatten() {
        typeset.image.clone().remove_asset(cx);
    }
}

fn render_svg(tex: &str, display: bool, text_size: f32, color: Rgba) -> Option<Typeset<String>> {
    if tex.len() > MAX_TEX_BYTES {
        return None;
    }
    // The input is untrusted, so a panic in the typesetter must not take the window with it.
    std::panic::catch_unwind(|| {
        let ast = parse(tex).ok()?;
        let options = LayoutOptions {
            style: if display {
                MathStyle::Display
            } else {
                MathStyle::Text
            },
            color: Color::new(color.r, color.g, color.b, color.a),
            ..LayoutOptions::default()
        };
        let boxes = layout(&ast, &options);
        validate_layout(&boxes).ok()?;
        let mut list = to_display_list(&boxes);

        let em = text_size * MATH_SCALE;
        thicken_rules(&mut list.items, f64::from(em).recip());
        let width = list.width as f32 * em + 2.0 * PADDING;
        let ascent = list.height as f32 * em + PADDING;
        let descent = list.depth as f32 * em + PADDING;
        let height = ascent + descent;
        let fits = (0.0..=MAX_SIDE).contains(&width)
            && (0.0..=MAX_SIDE).contains(&height)
            && width * height <= MAX_AREA;
        if list.items.is_empty() || !fits {
            return None;
        }
        let svg = render_to_svg_with_color_syntax(
            &list,
            &SvgOptions {
                font_size: f64::from(em),
                padding: f64::from(PADDING),
                stroke_width: f64::from(em * 0.05),
                embed_glyphs: true,
                font_dir: String::new(),
            },
            SvgColorSyntax::Rgb,
        )
        // The exporter labels its pixel sizes `pt`, which would rasterize 4/3 too large.
        .replacen("pt\"", "px\"", 2);
        // `<text>` means a glyph none of the fonts has; it would draw as nothing.
        if svg.len() > MAX_SVG_BYTES || svg.contains("<text") {
            return None;
        }
        Some(Typeset {
            image: svg,
            width,
            ascent,
            descent,
        })
    })
    .ok()
    .flatten()
}

/// Fraction bars and radical rules are under a pixel at body size and would fade out, so each
/// gets at least `pixel` (one pixel in ems), as browsers do for KaTeX's borders.
fn thicken_rules(items: &mut [DisplayItem], pixel: f64) {
    for item in items {
        match item {
            DisplayItem::Line { thickness, .. } => *thickness = thickness.max(pixel),
            DisplayItem::Rect { y, height, .. } if *height > 0.0 && *height < pixel => {
                *y -= (pixel - *height) / 2.0;
                *height = pixel;
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::{AppPalette, ThemeChoice, ThemePreference};
    use gpui_kit::WindowAppearance;

    fn palette(pref: ThemePreference) -> AppPalette {
        AppPalette::for_choice(pref, &ThemeChoice::default(), WindowAppearance::Dark)
    }

    fn render(tex: &str, display: bool) -> Option<Typeset<String>> {
        render_svg(
            tex,
            display,
            14.0,
            palette(ThemePreference::Dark).foreground.into(),
        )
    }

    #[test]
    fn typesets_what_replies_commonly_use_as_glyph_paths() {
        for tex in [
            r"\frac{-b \pm \sqrt{b^2 - 4ac}}{2a}",
            r"x_i^2 + \sqrt[3]{z}",
            r"\sum_{i=1}^n i = \frac{n(n+1)}{2}",
            r"\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}",
            r"\lim_{n \to \infty} \prod_{k \le n} \alpha_k \beta \Gamma \Omega \nabla \partial",
            r"\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}",
            r"\begin{bmatrix} a \end{bmatrix} \begin{cases} x & y \end{cases}",
            r"\begin{aligned} a &= b + c \\ d &= e \end{aligned}",
            r"f: \mathbb{R}^n \to \mathbb{C},\ \mathbf{v} = \hat{x} + \vec{y}",
            r"\text{where } x \in [0, 1] \cup \mathcal{S}",
            r"\left( \frac{a}{b} \right) \binom{n}{k} \operatorname{argmax}_\theta",
        ] {
            for display in [false, true] {
                let svg = render(tex, display).unwrap_or_else(|| panic!("failed on {tex}"));
                assert!(svg.image.contains("<path"), "{tex}");
                assert!(!svg.image.contains("pt\""), "{tex}");
                assert!(svg.width > 4.0 && svg.height() > 4.0, "{tex}");
            }
        }
    }

    #[test]
    fn display_style_stacks_limits_and_scales_with_the_text() {
        let inline = render(r"\sum_{i=1}^n i", false).unwrap();
        let display = render(r"\sum_{i=1}^n i", true).unwrap();
        assert!(display.height() > inline.height() * 1.3);
        let large = render_svg(
            "x",
            false,
            28.0,
            palette(ThemePreference::Dark).foreground.into(),
        )
        .unwrap();
        assert!(large.width > render("x", false).unwrap().width * 1.5);
    }

    #[test]
    fn paints_in_the_theme_color_and_keeps_explicit_ones() {
        let tex = r"\textcolor{red}{E} = \frac{m}{c}";
        for pref in [ThemePreference::Light, ThemePreference::Dark] {
            let fg: Rgba = palette(pref).foreground.into();
            let rgb = format!(
                "rgb({},{},{})",
                (fg.r * 255.0).round(),
                (fg.g * 255.0).round(),
                (fg.b * 255.0).round()
            );
            let svg = render_svg(tex, false, 14.0, fg).unwrap().image;
            assert!(svg.contains(&rgb), "{rgb}: {svg}");
            assert!(svg.contains("rgb(255,0,0)"));
            assert!(!svg.contains("rgb(0,0,0)"));
        }
    }

    #[test]
    fn unsupported_or_malformed_tex_is_not_typeset() {
        for tex in [
            "",
            r"\notacommand{x}",
            r"\frac{1}{2",
            "x}}}",
            r"x^1^2",
            r"\begin{nosuchenv} x \end{nosuchenv}",
            r"\includegraphics{/etc/passwd}",
            r"\rule{5000em}{5000em}",
            r"\rule{60em}{60em}",
        ] {
            assert!(render(tex, false).is_none(), "{tex}");
        }
    }

    #[test]
    fn hostile_tex_neither_overflows_nor_stalls() {
        let fill = |unit: &str| unit.repeat(MAX_TEX_BYTES / unit.len());
        let nest =
            |open: &str, close: &str, n: usize| format!("{}x{}", open.repeat(n), close.repeat(n));
        let hostile = [
            fill("{"),
            fill("}"),
            nest("{", "}", 2000),
            nest(r"\frac{1}{", "}", 300),
            nest(r"\sqrt{", "}", 500),
            nest(r"\left(", r"\right)", 250),
            nest(r"\begin{matrix}", r"\end{matrix}", 130),
            nest(r"\text{$", "$}", 400),
            fill(r"\sqrt"),
            fill(r"\frac"),
            fill(r"\hat"),
            fill(r"\mathbf"),
            fill(r"\over "),
            fill("x^{"),
            fill("x_"),
            fill("&"),
            fill(r"\\"),
            fill(r"\begin{pmatrix}"),
            fill("x+"),
            fill("{x}^{y}_{z}"),
            r"\def\a{\a\a}\a".to_owned(),
            r"\def\a#1{#1#1#1#1}\a{\a{\a{\a{\a{\a{\a{\a{\a{xxxx}}}}}}}}}".to_owned(),
            r"\newcommand{\b}{\b}\b".to_owned(),
            r"\kern99999999em x".to_owned(),
            r"\rule{-1em}{1e30em}".to_owned(),
            format!(r"\begin{{array}}{{{}}} x \end{{array}}", fill("c|")),
            "x".repeat(MAX_TEX_BYTES + 1),
        ];
        // A smaller stack than the UI thread's, so deep recursion fails here first.
        std::thread::Builder::new()
            .stack_size(2 * 1024 * 1024)
            .spawn(move || {
                for tex in hostile {
                    let started = std::time::Instant::now();
                    let _ = render(&tex, true);
                    let elapsed = started.elapsed();
                    assert!(
                        elapsed.as_secs() < 3,
                        "{elapsed:?} for {}",
                        tex.chars().take(40).collect::<String>()
                    );
                }
            })
            .unwrap()
            .join()
            .unwrap();
    }
}
