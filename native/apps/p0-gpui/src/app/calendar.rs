//! The month grid of the custom snooze dialog's date field (the web's `Calendar`).

use chrono::{Datelike as _, Local, NaiveDate};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, div, px, svg,
};
use p0_theme as tokens;

use super::P0App;
use super::threads::Dialog;
use crate::theme::AppPalette;

/// The days of a month in rows of seven, Sunday first, with `None` where the week starts before
/// the 1st or ends after the last day.
pub(super) fn month_grid(year: i32, month: u32) -> Vec<[Option<NaiveDate>; 7]> {
    let Some(first) = NaiveDate::from_ymd_opt(year, month, 1) else {
        return Vec::new();
    };
    let lead = first.weekday().num_days_from_sunday() as usize;
    let mut rows = Vec::new();
    let mut row = [None; 7];
    let mut column = lead;
    let mut day = first;
    while day.month() == month {
        row[column] = Some(day);
        column += 1;
        if column == 7 {
            rows.push(row);
            row = [None; 7];
            column = 0;
        }
        let Some(next) = day.succ_opt() else { break };
        day = next;
    }
    if column > 0 {
        rows.push(row);
    }
    rows
}

pub(super) fn step_month((year, month): (i32, u32), by: i32) -> (i32, u32) {
    let index = year * 12 + month as i32 - 1 + by;
    (index.div_euclid(12), index.rem_euclid(12) as u32 + 1)
}

const WEEKDAYS: [&str; 7] = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

impl P0App {
    /// The grid under the date field; a day on or after today fills the field and closes it.
    pub(super) fn render_snooze_calendar(
        &self,
        dialog: &Dialog,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> Option<gpui_kit::AnyElement> {
        let Dialog::CustomSnooze {
            calendar: Some((year, month)),
            date,
            ..
        } = dialog
        else {
            return None;
        };
        let (year, month) = (*year, *month);
        let today = Local::now().date_naive();
        let picked = date.read(cx).value().to_string();
        let selected = NaiveDate::parse_from_str(picked.trim(), "%Y-%m-%d").ok();
        let title = NaiveDate::from_ymd_opt(year, month, 1)
            .map(|d| d.format("%B %Y").to_string())
            .unwrap_or_default();
        let icon = |name: &'static str| {
            svg()
                .path(SharedString::from(format!("icons/{name}.svg")))
                .size(px(16.0))
                .text_color(palette.muted_foreground)
        };
        let nav = |id: &'static str, name: &'static str, by: i32| {
            div()
                .id(id)
                .size(px(28.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(tokens::RADIUS_MD))
                .cursor_pointer()
                .hover(|s| s.bg(palette.row_hover))
                .child(icon(name))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(Dialog::CustomSnooze { calendar, .. }) = &mut this.dialog
                        && let Some(shown) = calendar
                    {
                        *shown = step_month(*shown, by);
                    }
                    cx.notify();
                }))
        };
        let cell = || {
            div()
                .size(px(32.0))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(tokens::TEXT_SM.size))
        };
        let mut grid = div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(div().flex().children(WEEKDAYS.iter().map(|day| {
                cell()
                    .text_size(px(tokens::TEXT_XS.size))
                    .text_color(palette.muted_foreground)
                    .child(SharedString::from(*day))
            })));
        for row in month_grid(year, month) {
            grid = grid.child(div().flex().children(row.into_iter().map(|day| {
                let Some(day) = day else {
                    return cell().into_any_element();
                };
                let disabled = day < today;
                let on = selected == Some(day);
                cell()
                    .id(SharedString::from(format!("snooze-day-{day}")))
                    .rounded(px(tokens::RADIUS_MD))
                    .when(on, |d| {
                        d.bg(palette.primary)
                            .text_color(palette.primary_foreground)
                            .font_weight(FontWeight::MEDIUM)
                    })
                    .when(!on && disabled, |d| {
                        d.text_color(palette.muted_foreground.opacity(0.5))
                    })
                    .when(!disabled, |d| {
                        d.cursor_pointer().when(!on, |d| {
                            d.text_color(palette.foreground)
                                .hover(|s| s.bg(palette.row_hover))
                        })
                    })
                    .child(SharedString::from(day.day().to_string()))
                    .when(!disabled, |d| {
                        d.on_click(cx.listener(move |this, _, window, cx| {
                            if let Some(Dialog::CustomSnooze {
                                date,
                                calendar,
                                error,
                                ..
                            }) = &mut this.dialog
                            {
                                date.update(cx, |state, cx| {
                                    state.set_value(day.format("%Y-%m-%d").to_string(), window, cx)
                                });
                                *calendar = None;
                                *error = None;
                            }
                            cx.notify();
                        }))
                    })
                    .into_any_element()
            })));
        }
        Some(
            div()
                .flex()
                .flex_col()
                .items_center()
                .gap(px(4.0))
                .p(px(8.0))
                .rounded(px(tokens::RADIUS_LG))
                .border_1()
                .border_color(palette.border)
                .child(
                    div()
                        .w_full()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(nav("snooze-prev-month", "chevron-left", -1))
                        .child(
                            div()
                                .text_size(px(tokens::TEXT_SM.size))
                                .font_weight(FontWeight::MEDIUM)
                                .child(SharedString::from(title)),
                        )
                        .child(nav("snooze-next-month", "chevron-right", 1)),
                )
                .child(grid)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_grid_starts_on_the_weekday_of_the_first() {
        // December 2026 starts on a Tuesday and has 31 days over five rows.
        let rows = month_grid(2026, 12);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0][2], NaiveDate::from_ymd_opt(2026, 12, 1));
        assert_eq!(rows[0][1], None);
        assert_eq!(rows[4][4], NaiveDate::from_ymd_opt(2026, 12, 31));
        assert_eq!(rows.iter().flatten().flatten().count(), 31);
    }

    #[test]
    fn months_step_across_the_year() {
        assert_eq!(step_month((2026, 12), 1), (2027, 1));
        assert_eq!(step_month((2026, 1), -1), (2025, 12));
        assert_eq!(step_month((2026, 5), 0), (2026, 5));
    }
}
