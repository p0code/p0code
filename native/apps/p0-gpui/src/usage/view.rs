//! The Usage modal, laid out like the web's `UsagePage` and `UsageLimitsPooled`.

use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Anchor, AnyElement, Context, Div, FontWeight, Hsla, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div,
    hsla, pattern_slash, px, relative, rgb,
};
use p0_i18n::Catalog;
use p0_protocol::{UsageLimitSource, UsageWindow};
use p0_theme as tokens;

use super::UsageTab;
use super::pools::{
    Account, ExternalLink, LimitNotice, Notice, Pace, Pool, PoolWindow, collect_accounts,
    collect_notices, collect_pools, cursor_details, display_percent, display_windows, driver_label,
    external_links, millis, pace_display_percent,
};
use super::totals::{Metric, PROVIDERS};
use crate::app::{P0App, USAGE_SIZE};
use crate::composer::provider_icon;
use crate::motion::{self, Hint as _};
use crate::settings::general::USAGE_DISPLAY_MODES;
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

/// The web's `max-w-5xl` page column.
const PAGE_MAX_WIDTH: f32 = 1024.0;
/// A pool card's label column (`11rem`).
const LABEL_COLUMN: f32 = 176.0;
/// Below this a bar's segments are numbered and described underneath (`@2xl/pool`).
const WIDE_BAR: f32 = 672.0;

pub(super) fn text_size(el: Div, size: tokens::TextSize) -> Div {
    el.text_size(px(size.size))
        .line_height(px(size.line_height))
}

/// What the pool cards of one render share.
struct Card<'a> {
    palette: AppPalette,
    i18n: &'a Catalog,
    now: i64,
    used: bool,
    clock_24h: bool,
    /// The card puts its label beside the bar (the web's `md`).
    beside: bool,
    wide_bar: bool,
}

fn duration(i18n: &Catalog, ms: i64) -> String {
    let ms = ms.max(0);
    let (days, hours, minutes) = (
        ms / 86_400_000,
        ms % 86_400_000 / 3_600_000,
        ms % 3_600_000 / 60_000,
    );
    if days > 0 {
        i18n.tr_format(
            "{days}d {hours}h",
            &[("days", &days.to_string()), ("hours", &hours.to_string())],
        )
    } else if hours > 0 {
        i18n.tr_format(
            "{hours}h {minutes}m",
            &[
                ("hours", &hours.to_string()),
                ("minutes", &minutes.to_string()),
            ],
        )
    } else {
        i18n.tr_format("{minutes}m", &[("minutes", &minutes.to_string())])
    }
}

/// `formatResetsIn`; `style` is the message with its `{duration}`.
fn resets_in(i18n: &Catalog, window: &UsageWindow, now: i64, style: &str) -> Option<String> {
    let left = millis(window.resets_at.as_deref()?)? - now;
    Some(if left <= 0 {
        i18n.tr("resets now").to_owned()
    } else if left < 60_000 {
        i18n.tr("Resets momentarily").to_owned()
    } else {
        i18n.tr_format(style, &[("duration", &duration(i18n, left))])
    })
}

fn usage_percent(i18n: &Catalog, percent: i64, used: bool) -> String {
    let message = if used {
        "{percent}% used"
    } else {
        "{percent}% left"
    };
    i18n.tr_format(message, &[("percent", &percent.to_string())])
}

/// A reset moment: the clock time today, with the date otherwise.
fn reset_moment(iso: &str, now: i64, clock_24h: bool) -> Option<String> {
    use chrono::{Local, TimeZone as _};
    let at = Local.timestamp_millis_opt(millis(iso)?).single()?;
    let today = Local.timestamp_millis_opt(now).single()?.date_naive();
    let time = if clock_24h {
        at.format("%H:%M")
    } else {
        at.format("%-I:%M %p")
    };
    Some(if at.date_naive() == today {
        time.to_string()
    } else {
        format!("{} {time}", at.format("%b %-d"))
    })
}

/// The web's `PROVIDER_PRESENTATION` colors.
fn driver_color(driver: &str, palette: &AppPalette) -> Hsla {
    match driver {
        "claudeAgent" => rgb(0xd97757).into(),
        "grok" => palette.foreground.opacity(0.72),
        "cursor" => rgb(0x8b8b8b).into(),
        "opencode" => rgb(0x5b9bbd).into(),
        "antigravity" => rgb(0x8c7bd1).into(),
        "pi" => rgb(0x4d9f8a).into(),
        "muse" => rgb(0x0866ff).into(),
        _ => palette.foreground,
    }
}

fn account_color(account: &Account, palette: &AppPalette) -> Hsla {
    account
        .accent_color
        .as_deref()
        .and_then(|c| u32::from_str_radix(c.trim().strip_prefix('#')?, 16).ok())
        .map_or_else(|| driver_color(&account.driver, palette), |c| rgb(c).into())
}

/// The web never prints an account's e-mail on the page, only its initials.
fn initials(email: &str) -> String {
    let (local, domain) = email.split_once('@').unwrap_or((email, ""));
    let initials: String = local
        .chars()
        .take(1)
        .chain(domain.chars().take(1))
        .collect();
    if initials.is_empty() {
        "?".to_owned()
    } else {
        initials.to_uppercase()
    }
}

fn account_chip(email: &str) -> Div {
    let hue = email.encode_utf16().fold(0i32, |hash, unit| {
        hash.wrapping_mul(31).wrapping_add(i32::from(unit))
    });
    let hue = (hue.unsigned_abs() % 360) as f32 / 360.0;
    div()
        .flex_none()
        .size(px(16.0))
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(9.0))
        .line_height(px(9.0))
        .font_weight(FontWeight::SEMIBOLD)
        .bg(hsla(hue, 0.55, 0.82, 1.0))
        .text_color(hsla(hue, 0.5, 0.25, 1.0))
        .child(SharedString::from(initials(email)))
}

fn account_name(account: &Account) -> AnyElement {
    match (&account.display_name, &account.email) {
        (Some(name), _) => div()
            .min_w_0()
            .truncate()
            .font_weight(FontWeight::MEDIUM)
            .child(SharedString::from(name.clone()))
            .into_any_element(),
        (None, Some(email)) => account_chip(email).into_any_element(),
        (None, None) => div()
            .min_w_0()
            .truncate()
            .font_weight(FontWeight::MEDIUM)
            .child(SharedString::from(driver_label(&account.driver).to_owned()))
            .into_any_element(),
    }
}

fn pace_mark(pace: Pace, id: SharedString, card: &Card) -> AnyElement {
    let (icon, label) = match pace {
        Pace::Ahead => (
            "trending-up",
            "Ahead of pace: spending faster than the window elapses",
        ),
        Pace::On => ("gauge", "On pace with the window"),
        Pace::Under => (
            "trending-down",
            "Under pace: headroom left for the rest of the window",
        ),
    };
    let tip = SharedString::from(card.i18n.tr(label).to_owned());
    div()
        .id(id)
        .aria_label(tip.clone())
        .hint(tip)
        .child(ui::icon(icon, 14.0, card.palette.muted_foreground))
        .into_any_element()
}

/// The lines of a segment's popover (`SegmentPopover`), shown here as a tooltip.
fn segment_details(
    account: &Account,
    window: &UsageWindow,
    restores: i64,
    card: &Card,
) -> Vec<(String, String)> {
    let i18n = card.i18n;
    let mut lines = Vec::new();
    let title = account
        .display_name
        .clone()
        .unwrap_or_else(|| driver_label(&account.driver).to_owned());
    lines.push((String::new(), title));
    if let Some(plan) = &account.plan {
        lines.push((i18n.tr("Plan").to_owned(), plan.clone()));
    }
    if let Some(source) = &account.source_label {
        lines.push((i18n.tr("Via").to_owned(), source.clone()));
    }
    let used = card.used;
    lines.push((
        i18n.tr(if used { "Used" } else { "Left" }).to_owned(),
        usage_percent(i18n, display_percent(window, used), used),
    ));
    if let Some(moment) = window
        .resets_at
        .as_deref()
        .and_then(|at| reset_moment(at, card.now, card.clock_24h))
    {
        let countdown = resets_in(i18n, window, card.now, "in {duration}")
            .map(|c| format!(" · {c}"))
            .unwrap_or_default();
        lines.push((i18n.tr("Resets").to_owned(), format!("{moment}{countdown}")));
    }
    if let Some(pace) = pace_display_percent(window, card.now, used) {
        let message = if used {
            "{percent}% used by now"
        } else {
            "{percent}% left by now"
        };
        lines.push((
            i18n.tr("Even pace").to_owned(),
            i18n.tr_format(message, &[("percent", &pace.to_string())]),
        ));
    }
    if restores > 0 {
        lines.push((
            i18n.tr("Restores").to_owned(),
            i18n.tr_format("+{percent}% of pool", &[("percent", &restores.to_string())]),
        ));
    }
    if let Some(credits) = account
        .limits
        .reset_credits
        .as_ref()
        .filter(|c| c.available_count > 0)
    {
        let count = credits.available_count.to_string();
        let banked = match credits
            .next_expires_at
            .as_deref()
            .and_then(millis)
            .map(|at| duration(i18n, at - card.now))
        {
            Some(expires) => i18n.tr_format(
                "{count} banked · expires in {expires}",
                &[("count", &count), ("expires", &expires)],
            ),
            None => i18n.tr_format("{count} banked", &[("count", &count)]),
        };
        lines.push((String::new(), banked));
    }
    lines
}

/// One account's share of a pool window.
fn segment(
    pool_ix: usize,
    window_ix: usize,
    column: usize,
    pool: &Pool,
    window: &PoolWindow,
    card: &Card,
) -> AnyElement {
    let palette = card.palette;
    let height = if card.wide_bar { 32.0 } else { 20.0 };
    let slot = div().flex_1().min_w_0().h(px(height));
    let account = &pool.accounts[column];
    let Some(member) = window.member(column) else {
        if window.kind == "monthly" && account.limits.zero_spend_cap == Some(true) {
            return slot
                .flex()
                .items_center()
                .justify_center()
                .gap(px(6.0))
                .rounded(px(tokens::RADIUS_MD))
                .border_1()
                .border_dashed()
                .border_color(palette.border)
                .text_size(px(tokens::TEXT_XS.size))
                .text_color(palette.muted_foreground)
                .child(SharedString::from(card.i18n.tr("$0 cap").to_owned()))
                .into_any_element();
        }
        return slot.into_any_element();
    };
    let color = account_color(account, &palette);
    let shown = display_percent(&member.window, card.used);
    let restores = window
        .resets
        .iter()
        .find(|r| r.account == column)
        .map_or(0, |r| r.restores_percent);
    let remaining = display_percent(&member.window, false);
    // The account's own spent share that comes back, not its part of the pool.
    let refill = (member.refill_percent.round() as i64).min(100 - remaining);
    let details = segment_details(account, &member.window, restores, card);
    let credits = account
        .limits
        .reset_credits
        .as_ref()
        .map_or(0, |c| c.available_count);
    let countdown = resets_in(card.i18n, &member.window, card.now, "↻ {duration}");

    let mut bar = slot
        .id(SharedString::from(format!(
            "usage-segment-{pool_ix}-{window_ix}-{column}"
        )))
        .relative()
        .overflow_hidden()
        .rounded(px(tokens::RADIUS_MD))
        .bg(rgb_u32(palette.variant.app.muted))
        .child(
            div()
                .absolute()
                .top_0()
                .bottom_0()
                .left_0()
                .w(relative(shown as f32 / 100.0))
                .rounded(px(tokens::RADIUS_MD))
                .bg(color.opacity(0.35)),
        );
    // What the next refill gives back, striped.
    let resets = window.resets.iter().any(|r| r.account == column);
    if resets && remaining < 100 && refill > 0 {
        let block = div()
            .absolute()
            .top_0()
            .bottom_0()
            .w(relative(refill as f32 / 100.0))
            .bg(pattern_slash(color.opacity(0.3), 1.0, 3.0));
        bar = bar.child(if card.used {
            block.left(relative((shown - refill).max(0) as f32 / 100.0))
        } else {
            block.right_0()
        });
    }
    if let Some(pace) = pace_display_percent(&member.window, card.now, card.used) {
        bar = bar.child(
            div()
                .absolute()
                .top(px(2.0))
                .bottom(px(2.0))
                .left(relative((pace as f32 / 100.0).clamp(0.01, 0.99)))
                .ml(px(-1.0))
                .w(px(2.0))
                .rounded_full()
                .bg(palette.foreground),
        );
    }
    let content = div()
        .absolute()
        .top_0()
        .left_0()
        .size_full()
        .flex()
        .items_center();
    let content =
        if card.wide_bar {
            let several = pool.accounts.len() > 1;
            let mut row = text_size(content, tokens::TEXT_XS)
                .px(px(8.0))
                .gap(px(6.0))
                .overflow_hidden();
            if several {
                row =
                    row.child(account_name(account)).child(
                        div().flex_none().font_weight(FontWeight::SEMIBOLD).child(
                            SharedString::from(usage_percent(card.i18n, shown, card.used)),
                        ),
                    );
            }
            if countdown.is_some() || credits > 0 {
                row = row.child(
                    text_size(div(), tokens::TEXT_X2XS)
                        .ml_auto()
                        .min_w_0()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .px(px(6.0))
                        .py(px(2.0))
                        .rounded(px(tokens::RADIUS_SM))
                        .bg(palette.background.opacity(0.85))
                        .children(countdown.map(SharedString::from))
                        .when(credits > 0, |d| {
                            d.child(ui::icon("ticket", 12.0, palette.foreground))
                                .child(SharedString::from(credits.to_string()))
                        }),
                );
            }
            row
        } else {
            text_size(content, tokens::TEXT_X2XS)
                .justify_center()
                .font_weight(FontWeight::SEMIBOLD)
                .child(SharedString::from((column + 1).to_string()))
        };
    bar.child(content)
        .tooltip_show_delay(motion::TOOLTIP_DELAY)
        .tooltip(move |tooltip_window, cx| {
            let details = details.clone();
            let tooltip = Tooltip::element(move |_, _| {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .children(details.iter().map(|(label, value)| {
                        div()
                            .flex()
                            .gap(px(8.0))
                            .when(!label.is_empty(), |d| {
                                d.child(
                                    div()
                                        .w(px(72.0))
                                        .flex_none()
                                        .text_color(palette.muted_foreground)
                                        .child(SharedString::from(label.clone())),
                                )
                            })
                            .child(SharedString::from(value.clone()))
                    }))
            })
            .build(tooltip_window, cx);
            motion::fading_tooltip(tooltip, cx)
        })
        .into_any_element()
}

/// The web's segmented `ToggleGroup`.
pub(super) fn segmented(palette: &AppPalette) -> Div {
    div()
        .flex_none()
        .flex()
        .gap(px(2.0))
        .p(px(2.0))
        .rounded(px(tokens::RADIUS_LG))
        .bg(palette.input.opacity(0.4))
}

/// One option of [`segmented`]; the caller gives it an id and a click.
pub(super) fn segment_option(palette: &AppPalette, selected: bool) -> Div {
    let palette = *palette;
    text_size(div(), tokens::TEXT_XS)
        .h(px(24.0))
        .px(px(10.0))
        .flex()
        .items_center()
        .rounded(px(tokens::RADIUS_MD))
        .cursor_pointer()
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .text_color(if selected {
            palette.foreground
        } else {
            palette.muted_foreground
        })
        .when(selected, |d| {
            d.bg(if palette.dark {
                palette.input.opacity(0.72)
            } else {
                palette.background
            })
        })
        .when(!selected, |d| {
            d.hover(|s| s.bg(palette.background.opacity(0.55)))
        })
}

fn rgb_u32(rgba: u32) -> Hsla {
    gpui_kit::rgba(rgba).into()
}

/// Under a narrow bar, each numbered segment spelled out.
fn legend_row(pool: &Pool, window: &PoolWindow, column: usize, card: &Card) -> Option<Div> {
    let account = &pool.accounts[column];
    let member = window.member(column)?;
    let countdown = resets_in(card.i18n, &member.window, card.now, "↻ {duration}");
    Some(
        text_size(div(), tokens::TEXT_XS)
            .w_full()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .flex_none()
                    .size(px(16.0))
                    .rounded(px(tokens::RADIUS_SM))
                    .flex()
                    .items_center()
                    .justify_center()
                    .bg(account_color(account, &card.palette).opacity(0.35))
                    .text_size(px(9.0))
                    .child(SharedString::from((column + 1).to_string())),
            )
            .child(account_name(account))
            .child(
                div()
                    .flex_none()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(SharedString::from(usage_percent(
                        card.i18n,
                        display_percent(&member.window, card.used),
                        card.used,
                    ))),
            )
            .child(
                div()
                    .ml_auto()
                    .flex_none()
                    .text_color(card.palette.muted_foreground)
                    .children(countdown.map(SharedString::from)),
            ),
    )
}

/// One window of a pool: its average on the left, a segment per account on the right.
fn window_card(
    pool_ix: usize,
    window_ix: usize,
    pool: &Pool,
    window: &PoolWindow,
    card: &Card,
) -> Div {
    let palette = card.palette;
    let (label, description) = match (pool.driver == "cursor")
        .then(|| cursor_details(pool, &window.id))
        .flatten()
    {
        Some((label, description)) => (
            label.map(|l| card.i18n.tr(l).to_owned()),
            description.map(|d| card.i18n.tr(d).to_owned()),
        ),
        None => (Some(window.label.clone()), None),
    };
    let refill = window
        .resets
        .iter()
        .find(|r| r.at > card.now && r.restores_percent > 0)
        .filter(|_| pool.accounts.len() > 1);

    let mut head = div().flex().flex_col().gap(px(4.0));
    if let Some(label) = label {
        head = head.child(
            ui::text_sm(div())
                .font_weight(FontWeight::MEDIUM)
                .child(SharedString::from(label)),
        );
    }
    let mut figure = div()
        .flex()
        .items_end()
        .gap(px(8.0))
        .child(
            text_size(div(), tokens::TEXT_X3XL)
                .font_weight(FontWeight::SEMIBOLD)
                .child(SharedString::from(format!(
                    "{}%",
                    window.display_percent(card.used)
                ))),
        )
        .child(
            ui::text_sm(div())
                .pb(px(5.0))
                .text_color(palette.muted_foreground)
                .child(SharedString::from(
                    card.i18n
                        .tr(if card.used { "used" } else { "left" })
                        .to_owned(),
                )),
        );
    if let Some(pace) = window.pace {
        figure = figure.child(div().pb(px(8.0)).child(pace_mark(
            pace,
            SharedString::from(format!("usage-pace-{pool_ix}-{window_ix}")),
            card,
        )));
    }
    head = head.child(figure);
    if let Some(refill) = refill {
        head = head.child(
            text_size(div(), tokens::TEXT_XS)
                .text_color(palette.muted_foreground)
                .child(SharedString::from(format!(
                    "↻ +{}% {}",
                    refill.restores_percent,
                    card.i18n.tr_format(
                        "in {duration}",
                        &[("duration", &duration(card.i18n, refill.at - card.now))]
                    )
                ))),
        );
    }

    let columns = 0..pool.accounts.len();
    let mut bar = div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(
            div().w_full().flex().gap(px(4.0)).children(
                columns
                    .clone()
                    .map(|column| segment(pool_ix, window_ix, column, pool, window, card)),
            ),
        );
    if !card.wide_bar {
        bar = bar.children(columns.filter_map(|column| legend_row(pool, window, column, card)));
    }

    let body = div().w_full().flex().gap_y(px(12.0)).gap_x(px(24.0));
    let body = if card.beside {
        body.items_center()
            .child(head.w(px(LABEL_COLUMN)).flex_none())
            .child(bar)
    } else {
        body.flex_col().child(head).child(bar)
    };

    div()
        .w_full()
        .p(px(16.0))
        .flex()
        .flex_col()
        .gap(px(12.0))
        .rounded(px(tokens::RADIUS_LG))
        .border_1()
        .border_color(palette.border.opacity(0.6))
        .child(body)
        .children(description.map(|d| {
            text_size(div(), tokens::TEXT_XS)
                .text_color(palette.muted_foreground)
                .child(SharedString::from(d))
        }))
}

fn pool_section(pool_ix: usize, pool: &Pool, card: &Card) -> Div {
    let label = driver_label(&pool.driver).to_owned();
    div()
        .w_full()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .child(
            ui::text_sm(div())
                .flex()
                .items_center()
                .gap(px(8.0))
                .font_weight(FontWeight::MEDIUM)
                .child(provider_icon(&pool.driver, &label, 16.0, &card.palette))
                .child(SharedString::from(label)),
        )
        .children(
            display_windows(pool)
                .into_iter()
                .enumerate()
                .map(|(window_ix, window)| window_card(pool_ix, window_ix, pool, window, card)),
        )
}

fn panel(palette: &AppPalette) -> Div {
    div()
        .w_full()
        .p(px(16.0))
        .flex()
        .flex_col()
        .gap(px(12.0))
        .rounded(px(tokens::RADIUS_XL))
        .border_1()
        .border_color(palette.border)
}

/// An HTTP quota endpoint's accounts, listed as text.
fn quota_source(source: &UsageLimitSource, card: &Card) -> Div {
    let palette = card.palette;
    panel(&palette)
        .child(
            ui::text_sm(div())
                .font_weight(FontWeight::MEDIUM)
                .child(SharedString::from(source.label.clone())),
        )
        .children(source.quota_accounts.iter().map(|account| {
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(
                    ui::text_sm(div())
                        .font_weight(FontWeight::MEDIUM)
                        .child(SharedString::from(account.label.clone())),
                )
                .children(account.windows.iter().map(|window| {
                    let mut value =
                        usage_percent(card.i18n, display_percent(window, card.used), card.used);
                    if let Some(reset) =
                        resets_in(card.i18n, window, card.now, "resets in {duration}")
                    {
                        value = format!("{value} · {reset}");
                    }
                    ui::text_sm(div())
                        .flex()
                        .justify_between()
                        .gap(px(12.0))
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(window.label.clone()))
                        .child(SharedString::from(value))
                }))
        }))
}

fn external_link(index: usize, link: &ExternalLink, card: &Card) -> Div {
    let palette = card.palette;
    let url = link.url.clone();
    let mut text = div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(
            ui::text_sm(div())
                .font_weight(FontWeight::MEDIUM)
                .child(SharedString::from(link.label.clone())),
        )
        .child(ui::note(&palette, link.providers.join(", ")));
    if let Some(message) = &link.message {
        text = text.child(ui::note(&palette, message.clone()));
    }
    panel(&palette).flex_row().items_center().child(text).child(
        ui::ghost_button(
            &palette,
            SharedString::from(format!("usage-external-{index}")),
            "external-link",
            card.i18n.tr("Manage usage").to_owned(),
        )
        .on_click(move |_, _, cx| crate::external::open(&url, cx)),
    )
}

fn notice_text(notice: &LimitNotice, i18n: &Catalog) -> String {
    match notice {
        LimitNotice::Account { name, notice } => match notice {
            Notice::Text(text) => format!("{name}: {text}"),
            Notice::Message(message) => format!("{name}: {}", i18n.tr(message)),
        },
        LimitNotice::Skipped { source, providers } => i18n.tr_format(
            "{source}: No Codex, Claude, or Grok accounts. Skipped {providers}.",
            &[("source", source), ("providers", providers)],
        ),
        LimitNotice::Empty { source } => {
            i18n.tr_format("{source}: No accounts reported.", &[("source", source)])
        }
    }
}

impl P0App {
    fn usage_limits(&self, palette: &AppPalette, width: f32, cx: &mut Context<Self>) -> Div {
        let config = self.bridge.server_config();
        let filter = self.prefs.usage_filter;
        let providers = config
            .iter()
            .flat_map(|c| &c.providers)
            .filter(|p| filter.includes_driver(&p.driver));
        let mut sources = self.bridge.usage_sources();
        sources.retain_mut(|source| {
            let had_accounts = !source.accounts.is_empty();
            source
                .accounts
                .retain(|a| filter.includes_driver(&a.driver));
            !had_accounts || !source.accounts.is_empty()
        });
        let beside = width >= 600.0;
        // The card's border and padding, and its label column when beside the bar.
        let bar_width = width - 34.0 - if beside { LABEL_COLUMN + 24.0 } else { 0.0 };
        let card = Card {
            palette: *palette,
            i18n: &self.i18n,
            now: self.usage_ui.now,
            used: self.prefs.usage_display_mode == "used",
            clock_24h: self.prefs.timestamp_format == "24-hour",
            beside,
            wide_bar: bar_width >= WIDE_BAR,
        };
        let pools = collect_pools(collect_accounts(providers.clone(), &sources), card.now);
        let quota: Vec<&UsageLimitSource> = sources
            .iter()
            .filter(|s| s.kind == "http" && !s.quota_accounts.is_empty())
            .collect();
        let notices = collect_notices(providers.clone(), &sources);
        let links = external_links(providers);

        let mode = self.select_of(
            palette,
            "usage-modal-display-mode",
            120.0,
            &USAGE_DISPLAY_MODES.map(|(value, label)| (value.to_owned(), label)),
            self.prefs.usage_display_mode.clone(),
            |this, value, window, cx| {
                this.update_prefs(|p| p.usage_display_mode = value, window, cx)
            },
            cx,
        );
        let mut page = div().w_full().flex().flex_col().gap(px(32.0)).child(
            div()
                .w_full()
                .flex()
                .items_center()
                .justify_end()
                .gap(px(8.0))
                .mb(px(-16.0))
                .child(ui::note(palette, self.text("Show usage as")))
                .child(mode),
        );
        if pools.is_empty() && notices.is_empty() && links.is_empty() && quota.is_empty() {
            let text = if config.is_none() {
                "Connect an environment to see limits."
            } else {
                "No provider on the selected environments reports subscription limits."
            };
            page = page.child(
                ui::text_sm(div())
                    .text_color(palette.muted_foreground)
                    .child(self.text(text)),
            );
        }
        page = page
            .children(
                pools
                    .iter()
                    .enumerate()
                    .map(|(ix, pool)| pool_section(ix, pool, &card)),
            )
            .children(quota.iter().map(|source| quota_source(source, &card)))
            .children(
                links
                    .iter()
                    .enumerate()
                    .map(|(ix, link)| external_link(ix, link, &card)),
            );
        if !notices.is_empty() {
            page = page.child(
                ui::callout(palette.warning, palette.warning_surface).children(notices.iter().map(
                    |notice| {
                        div()
                            .flex()
                            .gap(px(8.0))
                            .child(ui::icon("triangle-alert", 14.0, palette.warning))
                            .child(
                                div()
                                    .min_w_0()
                                    .child(SharedString::from(notice_text(notice, &self.i18n))),
                            )
                    },
                )),
            );
        }
        page
    }

    fn usage_provider_picker(
        &self,
        palette: &AppPalette,
        width: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let filter = self.prefs.usage_filter;
        let all = self.text("All providers");
        let visible: Vec<_> = PROVIDERS
            .iter()
            .filter(|p| filter.includes(p.kind))
            .collect();
        let label = match visible.as_slice() {
            [] => self.text("No providers"),
            [provider] => SharedString::from(provider.label),
            _ if filter.all() => all.clone(),
            _ => SharedString::from(format!(
                "{} ({}/{})",
                self.text("Providers"),
                visible.len(),
                PROVIDERS.len()
            )),
        };
        let button = if width < 720.0 {
            ui::icon_button(palette, "usage-provider", "list-filter", label)
        } else {
            ui::button(palette, "usage-provider", label).child(ui::icon(
                "chevron-down",
                14.0,
                palette.icon_muted,
            ))
        };
        let view = cx.entity();
        button
            .dropdown_menu_with_anchor(Anchor::TopLeft, move |mut menu, _, _| {
                let item = |label: SharedString, index: Option<usize>| {
                    let view = view.clone();
                    PopupMenuItem::new(label)
                        .checked(index.map_or_else(|| filter.all(), |ix| !filter.hidden[ix]))
                        .on_click(move |_, _, cx| {
                            view.update(cx, |app, cx| {
                                app.prefs.usage_filter.toggle(index);
                                app.prefs.save();
                                for loaded in app.usage_ui.costs.loaded.values_mut() {
                                    loaded.merged.take();
                                }
                                cx.notify();
                            });
                        })
                };
                menu = menu
                    .min_w(px(220.0))
                    .max_h(px(320.0))
                    .scrollable(true)
                    .item(item(all.clone(), None))
                    .separator();
                for (ix, provider) in PROVIDERS.iter().enumerate() {
                    menu = menu.item(item(SharedString::from(provider.label), Some(ix)));
                }
                menu
            })
            .into_any_element()
    }

    fn usage_header(&mut self, palette: &AppPalette, width: f32, cx: &mut Context<Self>) -> Div {
        let current = self.prefs.usage_tab;
        let mut tabs = segmented(palette);
        for (tab, label) in UsageTab::ALL {
            let selected = tab == current;
            tabs = tabs.child(
                segment_option(palette, selected)
                    .id(SharedString::from(format!("usage-tab-{label}")))
                    .on_click(cx.listener(move |this, _, _, cx| this.select_usage_tab(tab, cx)))
                    .child(self.text(label)),
            );
        }
        let charted = current.charted();
        let (refreshing, refresh_label) = if charted {
            (self.usage_ui.costs.loading, self.text("Refresh usage"))
        } else {
            (
                self.bridge.providers_refreshing(),
                self.text("Refresh limits"),
            )
        };
        let mut actions = div().flex_none().flex().items_center().gap(px(8.0));
        if current != UsageTab::Details {
            actions = actions.child(self.usage_provider_picker(palette, width, cx));
        }
        // The period sits before the views so showing it never moves them, and Limits are
        // always current, so they have none.
        if charted {
            actions = actions.child(self.usage_period_picker(palette, width - 160.0, cx));
        }
        actions = actions.child(tabs);
        if current != UsageTab::Details {
            let tip = refresh_label.clone();
            actions = actions.child(
                div()
                    .id("usage-refresh")
                    .aria_label(refresh_label)
                    .size(px(tokens::WORKSPACE_TITLEBAR_CONTROL_SIZE))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(tokens::CONTROL_RADIUS))
                    .map(|d| {
                        if refreshing {
                            d.opacity(0.64)
                        } else {
                            d.cursor_pointer().hover(|s| s.bg(palette.row_hover))
                        }
                    })
                    .hint(tip)
                    .on_click(cx.listener(|this, _, _, cx| this.refresh_usage(cx)))
                    .child(motion::spinning_icon(
                        "refresh-cw",
                        14.0,
                        palette.foreground,
                        refreshing,
                    )),
            );
        }
        div()
            .w_full()
            .flex_none()
            .h(px(48.0))
            .pl(px(20.0))
            .pr(px(12.0))
            .border_b_1()
            .border_color(palette.border)
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                ui::text_sm(div())
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_weight(FontWeight::MEDIUM)
                    .child(self.text("Usage")),
            )
            .child(actions)
            .child(self.render_modal_close(palette, cx))
    }

    pub(crate) fn render_usage(
        &mut self,
        palette: &AppPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.focus_modal(window, cx);
        // Countdowns restart from the moment a refresh lands.
        let refreshing = self.bridge.providers_refreshing();
        if std::mem::replace(&mut self.usage_ui.refreshing, refreshing) && !refreshing {
            self.usage_ui.now = chrono::Utc::now().timestamp_millis();
        }
        let bounds = self.modal_bounds(window, USAGE_SIZE);
        let gutter = if bounds.sheet { 20.0 } else { 24.0 };
        let width = bounds.width.min(PAGE_MAX_WIDTH) - 2.0 * gutter;
        let header = self.usage_header(palette, bounds.width, cx);
        let body = match self.prefs.usage_tab {
            UsageTab::Limits => self.usage_limits(palette, width, cx),
            UsageTab::Cost => self.usage_costs(palette, width, Metric::Cost, cx),
            UsageTab::Tokens => self.usage_costs(palette, width, Metric::Tokens, cx),
            UsageTab::Details => {
                let url = web_url(self.bridge.server(), "/usage");
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(12.0))
                    .py(px(48.0))
                    .child(
                        ui::text_sm(div())
                            .text_color(palette.muted_foreground)
                            .child(self.text("Not in the native client yet.")),
                    )
                    .child(web_control(url, |url| {
                        ui::button(palette, "usage-open-web", self.text("Open in browser"))
                            .on_click(move |_, _, cx| crate::external::open(&url, cx))
                    }))
            }
        };
        let content = div()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .flex_col()
            .child(header)
            .child(
                div()
                    .id("usage-body")
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .items_center()
                    .child(
                        div()
                            .w_full()
                            .max_w(px(PAGE_MAX_WIDTH))
                            .flex_none()
                            .px(px(gutter))
                            .pt(px(24.0))
                            .pb(px(48.0))
                            .child(body),
                    ),
            )
            .into_any_element();
        let label = self.text("Usage");
        self.render_app_modal(label, bounds, content, palette, cx)
    }
}
