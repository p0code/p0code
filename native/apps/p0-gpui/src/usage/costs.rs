//! The Cost and Tokens views, laid out like the web's `UsageOverview`.

use chrono::{DateTime, Utc};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, FontWeight, Hsla, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, div, px,
    relative, rgb,
};
use p0_theme as tokens;

use super::LoadedUsage;
use super::totals::{
    self, ContractMismatch, Merged, Metric, PERIODS, PROVIDERS, PeriodTotals, ProviderColor, Zone,
    format_count, format_percent, format_tokens, format_usd,
};
use super::view::{segment_option, segmented, text_size};
use crate::app::P0App;
use crate::composer::provider_icon;
use crate::motion::{self, Hint as _};
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

/// The plot's height (`h-56`).
const CHART_HEIGHT: f32 = 224.0;
/// The value axis beside the plot (`ml-16`).
const AXIS_WIDTH: f32 = 64.0;
const TICKS: u32 = 4;
/// Past this the totals sit beside the chart (the web's `lg`).
const BESIDE: f32 = 720.0;
/// The summary column beside the chart (`18rem`).
const SUMMARY_WIDTH: f32 = 288.0;
/// Past this the header shows every period instead of a menu.
const WIDE_HEADER: f32 = 900.0;

fn provider_color(ix: usize, palette: &AppPalette) -> Hsla {
    match PROVIDERS[ix].color {
        ProviderColor::Rgb(color) => rgb(color).into(),
        ProviderColor::Ink(opacity) => palette.foreground.opacity(opacity),
    }
}

fn provider_mark(ix: usize, size: f32, palette: &AppPalette) -> AnyElement {
    let provider = &PROVIDERS[ix];
    provider_icon(provider.driver, provider.label, size, palette)
}

fn figure(metric: Metric, value: f64) -> String {
    match metric {
        Metric::Cost => format_usd(value),
        Metric::Tokens => format_tokens(value),
    }
}

/// Figures still settling read faintly (`figureClass`).
fn dim(el: Div, loading: bool) -> Div {
    if loading { el.opacity(0.4) } else { el }
}

fn sessions(count: u64) -> String {
    let formatted = format_count(count as f64);
    if count == 1 {
        format!("{formatted} session")
    } else {
        format!("{formatted} sessions")
    }
}

fn heading(text: SharedString) -> Div {
    ui::text_sm(div())
        .font_weight(FontWeight::MEDIUM)
        .child(text)
}

/// One period of the chart: its tooltip title, and its total per active provider.
struct Column {
    title: String,
    values: Vec<f64>,
}

/// The periods a window covers, oldest first, with what each spent.
fn chart_columns(
    loaded: &LoadedUsage,
    merged: &Merged,
    active: &[usize],
    metric: Metric,
    hour12: bool,
) -> (Vec<Column>, Vec<String>) {
    let window = &loaded.window;
    let values = |period: Option<&PeriodTotals>| -> Vec<f64> {
        active
            .iter()
            .map(|&p| period.map_or(0.0, |t| t.by_provider[p].of(metric)))
            .collect()
    };
    if let (Some(since), Some(until)) = (&window.since_time, &window.until_time) {
        let by_instant: std::collections::HashMap<i64, &PeriodTotals> = merged
            .hourly
            .iter()
            .filter_map(|(at, t)| Some((totals::parse_instant(at)?.timestamp_millis(), t)))
            .collect();
        let hours = totals::enumerate_hours(since, until);
        let axis = hours
            .iter()
            .map(|&at| loaded.zone.hour(at, hour12))
            .collect();
        let columns = hours
            .iter()
            .map(|at| Column {
                title: loaded.zone.date_hour(*at, hour12),
                values: values(by_instant.get(&at.timestamp_millis()).copied()),
            })
            .collect();
        return (columns, axis);
    }
    let years = totals::days_span_years(&window.since_day, &window.until_day);
    let days = totals::enumerate_days(&window.since_day, &window.until_day);
    let axis = days.iter().map(|d| totals::format_day(d, years)).collect();
    let columns = days
        .iter()
        .map(|day| Column {
            title: totals::format_day(day, true),
            values: values(merged.daily.get(day)),
        })
        .collect();
    (columns, axis)
}

/// `breakdownHourLabel`: a 24-hour window across spring-forward opens and closes on the same
/// wall hour, so those two rows carry their date.
fn hour_label(
    at: DateTime<Utc>,
    first: DateTime<Utc>,
    last: DateTime<Utc>,
    zone: Zone,
    hour12: bool,
) -> String {
    let collide = first != last && zone.hour(first, hour12) == zone.hour(last, hour12);
    if collide && (at == first || at == last) {
        zone.date_hour(at, hour12)
    } else {
        zone.hour(at, hour12)
    }
}

struct Segment {
    label: &'static str,
    value: f64,
    /// The foreground at this opacity (`color-mix` with the background).
    ink: f32,
}

impl P0App {
    pub(super) fn usage_period_picker(
        &self,
        palette: &AppPalette,
        width: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let current = self.usage_ui.costs.period;
        if width < WIDE_HEADER {
            return self.select_of(
                palette,
                "usage-period",
                104.0,
                &PERIODS,
                current,
                |this, days, _, cx| this.select_usage_period(days, cx),
                cx,
            );
        }
        let mut periods = segmented(palette);
        for (days, label) in PERIODS {
            periods = periods.child(
                segment_option(palette, days == current)
                    .id(SharedString::from(format!("usage-period-{days}")))
                    .on_click(cx.listener(move |this, _, _, cx| this.select_usage_period(days, cx)))
                    .child(self.text(label)),
            );
        }
        periods.into_any_element()
    }

    pub(super) fn usage_costs(
        &self,
        palette: &AppPalette,
        width: f32,
        metric: Metric,
        cx: &mut Context<Self>,
    ) -> Div {
        let page = div().w_full().flex().flex_col().gap(px(24.0));
        let muted = |text: SharedString| {
            ui::text_sm(div())
                .text_color(palette.muted_foreground)
                .child(text)
        };
        let costs = &self.usage_ui.costs;
        let Some(loaded) = costs.shown.and_then(|p| costs.loaded.get(&p)) else {
            let text = match &costs.error {
                Some(err) => SharedString::from(err.clone()),
                None if costs.loading => self.text("Scanning…"),
                None if self.bridge.server_config().is_none() => {
                    self.text("Connect an environment to see usage.")
                }
                None => self.text("No activity in this window."),
            };
            return page.child(muted(text).w_full().py(px(48.0)).flex().justify_center());
        };
        if loaded
            .summary
            .access_requests
            .as_ref()
            .is_some_and(|r| !r.is_empty())
        {
            let url = web_url(self.bridge.server(), "/usage");
            return page.child(
                div()
                    .w_full()
                    .py(px(48.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(12.0))
                    .child(heading(self.text("Show agent usage?")))
                    .child(web_control(url, |url| {
                        ui::button(palette, "usage-access-web", self.text("Open in browser"))
                            .on_click(move |_, _, cx| crate::external::open(&url, cx))
                    })),
            );
        }
        let merged = match &loaded.merged {
            Ok(merged) => merged,
            Err(mismatch) => {
                let environment = self.text("This environment");
                let text = match mismatch {
                    ContractMismatch::ServerBehind => self.i18n.tr_format(
                        "{environment} runs an older server version and is excluded from totals.",
                        &[("environment", &environment)],
                    ),
                    ContractMismatch::ClientBehind => self.i18n.tr_format(
                        "This client is older than the server on {environment}; its usage is excluded from totals.",
                        &[("environment", &environment)],
                    ),
                };
                return page.child(muted(text.into()).py(px(48.0)));
            }
        };
        let kept = costs.shown != Some(costs.period);
        let loading = kept || costs.loading || loaded.partial;
        let hour12 = self.prefs.timestamp_format != "24-hour";
        let active = merged.active_providers();
        let ranked = totals::rank_providers(merged, &active, metric);

        let sources: Vec<_> = loaded.summary.sources.iter().collect();
        let mut page = page.children(
            totals::source_messages(&sources)
                .into_iter()
                .map(|m| muted(m.into())),
        );
        if let Some(err) = &costs.error {
            page = page.child(muted(SharedString::from(err.clone())));
        }

        let summary = self.usage_summary_column(palette, merged, &ranked, metric, loading);
        let chart = self.usage_chart(palette, loaded, merged, &active, metric, hour12, loading);
        let top = div().w_full().flex().gap(px(24.0));
        let top = if width >= BESIDE {
            top.child(summary.w(px(SUMMARY_WIDTH)).flex_none())
                .child(chart.flex_1().min_w_0())
        } else {
            top.flex_col().child(summary).child(chart)
        };
        page = page.child(top);

        let t = &merged.tokens;
        let metrics = [
            ("Processed tokens", format_tokens(merged.amount.tokens)),
            ("Cached input", format_tokens(t.cached_input_tokens as f64)),
            (
                "Uncached input",
                format_tokens(t.uncached_input_tokens as f64),
            ),
            ("Output", format_tokens(t.output_tokens as f64)),
            ("Cache savings", format_usd(merged.cache_savings_usd)),
        ];
        let columns = if width >= 768.0 { 5.0 } else { 2.0 };
        let cell = (width - (columns - 1.0) * 24.0) / columns;
        page = page.child(
            div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(heading(self.text("Totals")))
                .child(
                    div()
                        .w_full()
                        .flex()
                        .flex_wrap()
                        .gap_x(px(24.0))
                        .gap_y(px(16.0))
                        .py(px(4.0))
                        .children(metrics.into_iter().map(|(label, value)| {
                            div()
                                .w(px(cell.max(0.0)))
                                .flex()
                                .flex_col()
                                .gap(px(2.0))
                                .child(ui::note(palette, self.text(label)))
                                .child(dim(
                                    text_size(div(), tokens::TEXT_BASE)
                                        .font_weight(FontWeight::MEDIUM)
                                        .child(SharedString::from(value)),
                                    loading,
                                ))
                        })),
                ),
        );

        if merged.amount.tokens > 0.0 {
            let mut bars = Vec::new();
            match metric {
                Metric::Tokens => bars.push(self.share_bar(
                    palette,
                    "Tokens by type",
                    vec![
                        Segment {
                            label: "Input",
                            value: t.uncached_input_tokens as f64,
                            ink: 0.6,
                        },
                        Segment {
                            label: "Cache read",
                            value: t.cached_input_tokens as f64,
                            ink: 0.3,
                        },
                        Segment {
                            label: "Cache write",
                            value: t.cache_creation_tokens as f64,
                            ink: 0.72,
                        },
                        Segment {
                            label: "Output",
                            value: t.output_tokens as f64,
                            ink: 1.0,
                        },
                    ],
                    metric,
                )),
                Metric::Cost => {
                    let c = merged.category_cost;
                    bars.push(self.share_bar(
                        palette,
                        "Cost by type",
                        vec![
                            Segment {
                                label: "Input",
                                value: c.input,
                                ink: 0.6,
                            },
                            Segment {
                                label: "Cache read",
                                value: c.cache_read,
                                ink: 0.3,
                            },
                            Segment {
                                label: "Cache write",
                                value: c.cache_write,
                                ink: 0.72,
                            },
                            Segment {
                                label: "Output",
                                value: c.output,
                                ink: 1.0,
                            },
                            Segment {
                                label: "Other",
                                value: if c.unsplit >= 0.005 { c.unsplit } else { 0.0 },
                                ink: 0.44,
                            },
                        ],
                        metric,
                    ));
                    let s = merged.speed_cost;
                    if s.fast + s.ultrafast > 0.0 {
                        bars.push(self.share_bar(
                            palette,
                            "Cost by speed",
                            vec![
                                Segment {
                                    label: "Standard",
                                    value: s.standard,
                                    ink: 0.34,
                                },
                                Segment {
                                    label: "Fast",
                                    value: s.fast,
                                    ink: 0.66,
                                },
                                Segment {
                                    label: "Ultrafast",
                                    value: s.ultrafast,
                                    ink: 1.0,
                                },
                            ],
                            metric,
                        ));
                    }
                }
            }
            let row = div().w_full().flex().gap_x(px(48.0)).gap_y(px(32.0));
            let row = if width >= BESIDE {
                row.children(bars.into_iter().map(|b| b.flex_1().min_w_0()))
            } else {
                row.flex_col().children(bars)
            };
            page = page.child(dim(row, loading));
        }

        page.child(self.usage_breakdown(
            palette, loaded, merged, &active, metric, hour12, width, loading, cx,
        ))
    }

    fn usage_summary_column(
        &self,
        palette: &AppPalette,
        merged: &Merged,
        ranked: &[usize],
        metric: Metric,
        loading: bool,
    ) -> Div {
        let mut subline = div()
            .flex()
            .items_center()
            .gap(px(4.0))
            .child(dim(ui::note(palette, sessions(merged.sessions)), loading));
        if metric == Metric::Cost {
            subline = subline.child(ui::note(
                palette,
                format!("· {}", self.text("API estimate")),
            ));
            if merged.unpriced_share > 0.0 {
                let tip = SharedString::from(self.i18n.tr_format(
                    "API estimate excludes {share} unpriced records.",
                    &[("share", &format_percent(merged.unpriced_share))],
                ));
                subline = subline.child(div().id("usage-unpriced").hint(tip).child(ui::icon(
                    "info",
                    12.0,
                    palette.muted_foreground,
                )));
            }
        }
        let mut column = div().flex().flex_col().gap(px(20.0)).child(
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(dim(
                    div()
                        .text_size(px(36.0))
                        .line_height(px(40.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(SharedString::from(figure(metric, merged.amount.of(metric)))),
                    loading,
                ))
                .child(subline),
        );
        for &p in ranked {
            let totals = &merged.providers[p];
            let detail = match metric {
                Metric::Cost => format!(
                    "{} of cost · {} tokens",
                    format_percent(totals.cost_share),
                    format_tokens(totals.amount.tokens)
                ),
                Metric::Tokens => format!(
                    "{} of tokens · {}",
                    format_percent(totals.token_share),
                    format_usd(totals.amount.cost_usd)
                ),
            };
            column = column.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(16.0))
                            .child(
                                ui::text_sm(div())
                                    .min_w_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .child(
                                        div()
                                            .flex_none()
                                            .size(px(8.0))
                                            .rounded_full()
                                            .bg(provider_color(p, palette)),
                                    )
                                    .child(provider_mark(p, 16.0, palette))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .truncate()
                                            .child(SharedString::from(PROVIDERS[p].label)),
                                    )
                                    .child(dim(
                                        text_size(div(), tokens::TEXT_X2XS)
                                            .flex_none()
                                            .whitespace_nowrap()
                                            .text_color(palette.muted_foreground)
                                            .child(SharedString::from(sessions(totals.sessions))),
                                        loading,
                                    )),
                            )
                            .child(dim(
                                ui::text_sm(div())
                                    .flex_none()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(SharedString::from(figure(
                                        metric,
                                        totals.amount.of(metric),
                                    ))),
                                loading,
                            )),
                    )
                    .child(dim(ui::note(palette, detail), loading)),
            );
        }
        column
    }

    #[allow(clippy::too_many_arguments)]
    fn usage_chart(
        &self,
        palette: &AppPalette,
        loaded: &LoadedUsage,
        merged: &Merged,
        active: &[usize],
        metric: Metric,
        hour12: bool,
        loading: bool,
    ) -> Div {
        let hourly = loaded.window.since_time.is_some();
        let title = match (hourly, metric) {
            (true, Metric::Tokens) => "Hourly processed tokens",
            (true, Metric::Cost) => "Hourly cost",
            (false, Metric::Tokens) => "Daily processed tokens",
            (false, Metric::Cost) => "Daily cost",
        };
        let (columns, axis) = chart_columns(loaded, merged, active, metric, hour12);
        let window_label = match (axis.first(), axis.last()) {
            (Some(first), Some(last)) if hourly => format!(
                "{} to {}",
                columns.first().map_or(first.clone(), |c| c.title.clone()),
                columns.last().map_or(last.clone(), |c| c.title.clone())
            ),
            (Some(first), Some(last)) => format!("{first} to {last}"),
            _ => String::new(),
        };
        // Each provider's area starts at zero, so the scale fits the tallest one, not their sum.
        let peak = columns
            .iter()
            .flat_map(|c| c.values.iter().copied())
            .fold(0.0, f64::max);
        let min_step = if metric == Metric::Tokens { 1.0 } else { 0.01 };
        let (max, ticks) = totals::nice_scale(peak, TICKS, min_step);
        // The largest series paints first, so smaller ones stay visible over it.
        let mut order: Vec<usize> = (0..active.len()).collect();
        let sum = |slot: usize| columns.iter().map(|c| c.values[slot]).sum::<f64>();
        order.sort_by(|&a, &b| sum(b).total_cmp(&sum(a)));

        let level = |value: f64| if max > 0.0 { (value / max) as f32 } else { 0.0 };
        let mut axis_labels = div()
            .relative()
            .w(px(AXIS_WIDTH))
            .h(px(CHART_HEIGHT))
            .flex_none();
        let mut grid = div().absolute().top_0().left_0().size_full();
        for &tick in &ticks {
            let bottom = relative(level(tick));
            axis_labels = axis_labels.child(
                text_size(div(), tokens::TEXT_X2XS)
                    .absolute()
                    .right(px(8.0))
                    .bottom(bottom)
                    .mb(px(-8.0))
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(figure(metric, tick))),
            );
            grid = grid.child(
                div()
                    .absolute()
                    .left_0()
                    .right_0()
                    .bottom(bottom)
                    .h(px(1.0))
                    .bg(palette.border.opacity(0.6)),
            );
        }
        let dense = columns.len() > 90;
        let bars = div()
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .flex()
            .when(!dense, |d| d.gap(px(1.0)))
            .children(columns.into_iter().enumerate().map(|(ix, column)| {
                let mut lines: Vec<(SharedString, String)> = order
                    .iter()
                    .map(|&slot| {
                        (
                            SharedString::from(PROVIDERS[active[slot]].label),
                            figure(metric, column.values[slot]),
                        )
                    })
                    .collect();
                lines.push((
                    self.text("Total"),
                    figure(metric, column.values.iter().sum()),
                ));
                let title = column.title.clone();
                let palette = *palette;
                div()
                    .id(("usage-chart-period", ix))
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .relative()
                    .hover(|s| s.bg(palette.row_hover))
                    .children(order.iter().filter_map(|&slot| {
                        let value = column.values[slot];
                        (value > 0.0).then(|| {
                            let color = provider_color(active[slot], &palette);
                            div()
                                .absolute()
                                .left_0()
                                .right_0()
                                .bottom_0()
                                .h(relative(level(value)))
                                .min_h(px(1.0))
                                .bg(color.opacity(0.32))
                                .border_t_2()
                                .border_color(color)
                        })
                    }))
                    .tooltip_show_delay(motion::TOOLTIP_DELAY)
                    .tooltip(move |window, cx| {
                        let (title, lines) = (title.clone(), lines.clone());
                        let tooltip = Tooltip::element(move |_, _| {
                            text_size(div(), tokens::TEXT_XS)
                                .min_w(px(144.0))
                                .flex()
                                .flex_col()
                                .gap(px(2.0))
                                .child(
                                    div()
                                        .text_color(palette.muted_foreground)
                                        .child(SharedString::from(title.clone())),
                                )
                                .children(lines.iter().map(|(label, value)| {
                                    div()
                                        .flex()
                                        .justify_between()
                                        .gap(px(12.0))
                                        .child(
                                            div()
                                                .text_color(palette.muted_foreground)
                                                .child(label.clone()),
                                        )
                                        .child(SharedString::from(value.clone()))
                                }))
                        })
                        .build(window, cx);
                        motion::fading_tooltip(tooltip, cx)
                    })
            }));
        let plot = div()
            .relative()
            .flex_1()
            .min_w_0()
            .h(px(CHART_HEIGHT))
            .child(grid)
            .child(bars);
        let middle = axis.get(axis.len() / 2).cloned();
        let x_axis = text_size(div(), tokens::TEXT_X2XS)
            .ml(px(AXIS_WIDTH))
            .flex()
            .justify_between()
            .gap(px(8.0))
            .text_color(palette.muted_foreground)
            .children(axis.first().cloned().map(SharedString::from))
            .children(middle.filter(|_| axis.len() > 2).map(SharedString::from))
            .children(
                axis.last()
                    .cloned()
                    .filter(|_| axis.len() > 1)
                    .map(SharedString::from),
            );

        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .items_baseline()
                    .justify_between()
                    .gap(px(12.0))
                    .child(heading(self.text(title)))
                    .child(ui::note(palette, window_label).truncate()),
            )
            .child(dim(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(div().flex().child(axis_labels).child(plot))
                    .child(x_axis),
                loading,
            ))
    }

    /// `UsageShareBar`: one bar split by share, with a legend that carries every figure.
    fn share_bar(
        &self,
        palette: &AppPalette,
        label: &str,
        segments: Vec<Segment>,
        metric: Metric,
    ) -> Div {
        let visible: Vec<Segment> = segments.into_iter().filter(|s| s.value > 0.0).collect();
        let total: f64 = visible.iter().map(|s| s.value).sum();
        let bar = div()
            .w_full()
            .h(px(8.0))
            .flex()
            .gap(px(2.0))
            .overflow_hidden()
            .rounded_full()
            .children(visible.iter().map(|s| {
                div()
                    .h_full()
                    .min_w(px(4.0))
                    .w(relative((s.value / total) as f32))
                    .rounded(px(2.0))
                    .bg(palette.foreground.opacity(s.ink))
            }));
        let legend = text_size(div(), tokens::TEXT_XS)
            .flex()
            .flex_wrap()
            .gap_x(px(16.0))
            .gap_y(px(4.0))
            .children(visible.iter().map(|s| {
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        div()
                            .size(px(8.0))
                            .rounded(px(2.0))
                            .bg(palette.foreground.opacity(s.ink)),
                    )
                    .child(
                        div()
                            .text_color(palette.muted_foreground)
                            .child(self.text(s.label)),
                    )
                    .child(SharedString::from(figure(metric, s.value)))
            }));
        div()
            .flex()
            .flex_col()
            .gap(px(10.0))
            .when(total > 0.0, |d| {
                d.child(heading(self.text(label))).child(bar).child(legend)
            })
    }

    #[allow(clippy::too_many_arguments)]
    fn usage_breakdown(
        &self,
        palette: &AppPalette,
        loaded: &LoadedUsage,
        merged: &Merged,
        active: &[usize],
        metric: Metric,
        hour12: bool,
        width: f32,
        loading: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let by_time = self.usage_ui.costs.by_time;
        let hourly = loaded.window.since_time.is_some();
        let options = [
            (false, self.text("Model")),
            (true, self.text(if hourly { "Hour" } else { "Day" })),
        ];
        let mut toggle = segmented(palette);
        for (value, label) in options {
            toggle = toggle.child(
                segment_option(palette, value == by_time)
                    .id(SharedString::from(format!("usage-breakdown-{value}")))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.usage_ui.costs.by_time = value;
                        cx.notify();
                    }))
                    .child(label),
            );
        }
        let head = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .child(heading(self.text("Breakdown")))
            .child(toggle);
        let table = if by_time {
            self.usage_time_table(palette, loaded, merged, active, hour12, loading)
        } else {
            self.usage_model_table(palette, merged, metric, width, loading)
        };
        div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(head)
            .child(table)
    }

    fn usage_model_table(
        &self,
        palette: &AppPalette,
        merged: &Merged,
        metric: Metric,
        width: f32,
        loading: bool,
    ) -> AnyElement {
        let mut models = merged.models.clone();
        if metric == Metric::Tokens {
            totals::sort_models_by_tokens(&mut models);
        }
        let peak = models
            .iter()
            .map(|m| m.amount.of(metric))
            .fold(0.0, f64::max);
        let show_share = width >= 640.0;
        let cell = |w: f32| div().flex_none().w(px(w)).text_right();
        let mut table = ui::text_sm(div()).w_full().flex().flex_col().child(
            text_size(div(), tokens::TEXT_XS)
                .flex()
                .py(px(8.0))
                .border_b_1()
                .border_color(palette.border)
                .text_color(palette.muted_foreground)
                .child(div().w(px(32.0)).pl(px(8.0)).child("#"))
                .child(div().flex_1().min_w_0().child(self.text("Model")))
                .child(cell(96.0).child(self.text("Cost")))
                .when(show_share, |d| {
                    d.child(cell(80.0).child(self.text("Share")))
                })
                .child(cell(88.0).pr(px(8.0)).child(self.text("Tokens"))),
        );
        if models.is_empty() {
            return table
                .child(
                    div()
                        .py(px(24.0))
                        .flex()
                        .justify_center()
                        .text_color(palette.muted_foreground)
                        .child(self.text("No activity in this window.")),
                )
                .into_any_element();
        }
        for (rank, model) in models.iter().enumerate() {
            let value = model.amount.of(metric);
            let mut name = div().flex_1().min_w_0().flex().flex_col().child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(provider_mark(model.provider, 14.0, palette))
                    .child(
                        div()
                            .min_w_0()
                            .child(SharedString::from(model.model.clone())),
                    ),
            );
            if !model.upstream.is_empty() {
                name = name.child(ui::note(palette, model.upstream.join(", ")));
            }
            if value > 0.0 && peak > 0.0 {
                name = name.child(dim(
                    div().mt(px(6.0)).h(px(2.0)).max_w(px(192.0)).child(
                        div()
                            .h_full()
                            .min_w(px(8.0))
                            .w(relative((value / peak) as f32))
                            .rounded_full()
                            .bg(provider_color(model.provider, palette)),
                    ),
                    loading,
                ));
            }
            let cost = if model.cost_unknown() {
                div()
                    .text_color(palette.muted_foreground)
                    .child(self.text("Unpriced"))
            } else {
                div().child(SharedString::from(format_usd(model.amount.cost_usd)))
            };
            table = table.child(
                div()
                    .flex()
                    .items_start()
                    .py(px(10.0))
                    .border_b_1()
                    .border_color(palette.border.opacity(0.5))
                    .text_color(palette.muted_foreground)
                    .hover(|s| s.bg(palette.row_hover))
                    .child(
                        text_size(div(), tokens::TEXT_XS)
                            .w(px(32.0))
                            .pl(px(8.0))
                            .child(SharedString::from((rank + 1).to_string())),
                    )
                    .child(name.text_color(palette.foreground))
                    .child(dim(
                        cell(96.0).text_color(palette.foreground).child(cost),
                        loading,
                    ))
                    .when(show_share, |d| {
                        d.child(dim(
                            cell(80.0).child(SharedString::from(
                                model.share(metric).map(format_percent).unwrap_or_default(),
                            )),
                            loading,
                        ))
                    })
                    .child(dim(
                        cell(88.0)
                            .pr(px(8.0))
                            .child(SharedString::from(format_tokens(model.amount.tokens))),
                        loading,
                    )),
            );
        }
        table.into_any_element()
    }

    fn usage_time_table(
        &self,
        palette: &AppPalette,
        loaded: &LoadedUsage,
        merged: &Merged,
        active: &[usize],
        hour12: bool,
        loading: bool,
    ) -> AnyElement {
        let window = &loaded.window;
        let cell = || div().flex_none().w(px(88.0)).pl(px(16.0)).text_right();
        // Newest first, as the web lists them; only periods with activity have rows.
        let rows: Vec<(String, &PeriodTotals)> = match (&window.since_time, &window.until_time) {
            (Some(since), Some(until)) => {
                let hours = totals::enumerate_hours(since, until);
                let (first, last) = (hours.first().copied(), hours.last().copied());
                let mut rows: Vec<(DateTime<Utc>, &PeriodTotals)> = merged
                    .hourly
                    .iter()
                    .filter_map(|(at, t)| Some((totals::parse_instant(at)?, t)))
                    .collect();
                rows.sort_by(|a, b| b.0.cmp(&a.0));
                rows.into_iter()
                    .map(|(at, t)| {
                        let label = match (first, last) {
                            (Some(first), Some(last)) => {
                                hour_label(at, first, last, loaded.zone, hour12)
                            }
                            _ => loaded.zone.hour(at, hour12),
                        };
                        (label, t)
                    })
                    .collect()
            }
            _ => {
                let years = totals::days_span_years(&window.since_day, &window.until_day);
                let mut rows: Vec<(&String, &PeriodTotals)> = merged.daily.iter().collect();
                rows.sort_by(|a, b| b.0.cmp(a.0));
                rows.into_iter()
                    .map(|(day, t)| (totals::format_day(day, years), t))
                    .collect()
            }
        };
        let hourly = window.since_time.is_some();
        let mut table = ui::text_sm(div())
            .min_w(px(240.0 + 88.0 * (active.len() + 2) as f32))
            .flex()
            .flex_col()
            .child(
                text_size(div(), tokens::TEXT_XS)
                    .flex()
                    .py(px(8.0))
                    .border_b_1()
                    .border_color(palette.border)
                    .text_color(palette.muted_foreground)
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(160.0))
                            .pl(px(8.0))
                            .child(self.text(if hourly { "Hour" } else { "Day" })),
                    )
                    .children(active.iter().map(|&p| {
                        cell()
                            .truncate()
                            .child(SharedString::from(PROVIDERS[p].label))
                    }))
                    .child(cell().child(self.text("Total")))
                    .child(cell().pr(px(8.0)).child(self.text("Tokens"))),
            );
        if rows.is_empty() {
            table = table.child(
                div()
                    .py(px(24.0))
                    .flex()
                    .justify_center()
                    .text_color(palette.muted_foreground)
                    .child(self.text("No activity in this window.")),
            );
        }
        for (label, period) in rows {
            table =
                table.child(
                    div()
                        .flex()
                        .py(px(8.0))
                        .border_b_1()
                        .border_color(palette.border.opacity(0.5))
                        .hover(|s| s.bg(palette.row_hover))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(160.0))
                                .pl(px(8.0))
                                .child(SharedString::from(label)),
                        )
                        .children(active.iter().map(|&p| {
                            dim(
                                cell().text_color(palette.muted_foreground).child(
                                    SharedString::from(format_usd(period.by_provider[p].cost_usd)),
                                ),
                                loading,
                            )
                        }))
                        .child(dim(
                            cell().child(SharedString::from(format_usd(period.amount.cost_usd))),
                            loading,
                        ))
                        .child(dim(
                            cell()
                                .pr(px(8.0))
                                .text_color(palette.muted_foreground)
                                .child(SharedString::from(format_tokens(period.amount.tokens))),
                            loading,
                        )),
                );
        }
        div()
            .id("usage-breakdown-time")
            .w_full()
            .overflow_x_scroll()
            .child(table)
            .into_any_element()
    }
}
