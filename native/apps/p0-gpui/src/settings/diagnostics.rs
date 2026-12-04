//! Diagnostics settings (`/settings/diagnostics`): reads host resources
//! (`server.getHostResources`), server process tree (`server.getProcessDiagnostics`), and trace
//! summary (`server.getTraceDiagnostics`).

use gpui_kit::{
    AnyElement, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, div, px,
};
use serde_json::Value;

use crate::app::P0App;
use crate::settings::maintenance::format_bytes;
use crate::settings::{ui, web_control, web_url};
use crate::theme::AppPalette;

#[derive(Default)]
pub struct DiagnosticsUiState {
    requested: bool,
}

/// Extracts `message` from an Effect `Schema.Option<{ message }>` JSON payload.
pub fn extract_effect_option_error(opt: Option<&Value>) -> Option<String> {
    let val = opt?;
    if val.get("_tag").and_then(Value::as_str) == Some("Some") {
        return val
            .get("value")
            .and_then(|v| v.get("message"))
            .and_then(Value::as_str)
            .map(str::to_owned);
    }
    val.get("message")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

impl P0App {
    pub(crate) fn render_diagnostics(
        &mut self,
        palette: &AppPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.settings_ui.diagnostics.requested {
            self.settings_ui.diagnostics.requested = true;
            self.bridge.refresh_diagnostics();
        }
        let web_diag_url = web_url(self.bridge.server(), "/settings/diagnostics");
        let loading = || self.i18n.get(p0_i18n::Key::Loading).to_owned();

        let refresh = ui::ghost_button(palette, "diag-refresh", "refresh-cw", self.text("Refresh"))
            .on_click(cx.listener(|this, _, _, _| this.bridge.refresh_diagnostics()));
        let open_web = web_control(web_diag_url, |url| {
            ui::button(
                palette,
                "diag-open-web",
                self.text("Charts & export in browser"),
            )
            .on_click(move |_, _, cx| crate::external::open(&url, cx))
        });

        let host = match self.bridge.host_resources() {
            None => ui::muted_row(palette, loading()),
            Some(hr) => {
                let cpu = hr
                    .cpu_utilization
                    .map(|u| format!("{:.1}%", u * 100.0))
                    .unwrap_or_else(|| "n/a".to_owned());
                let used = (hr.total_memory_bytes - hr.available_memory_bytes).max(0.0);
                ui::row(palette, format!("CPU: {cpu} ({} cores)", hr.cpu_count))
                    .description(format!(
                        "Memory: {} / {} ({} free)",
                        format_bytes(used),
                        format_bytes(hr.total_memory_bytes),
                        format_bytes(hr.available_memory_bytes)
                    ))
                    .into_any_element()
            }
        };

        let processes = match self.bridge.process_diagnostics() {
            None => ui::muted_row(palette, loading()),
            Some(pd) => {
                let mono = |text: String| {
                    ui::note(palette, SharedString::from(text))
                        .font_family(crate::theme::mono_family())
                };
                let mut row = ui::row(
                    palette,
                    format!("PID {} · {} process(es)", pd.server_pid, pd.process_count),
                )
                .description(format!(
                    "Total RSS: {} · Total CPU: {:.1}%",
                    format_bytes(pd.total_rss_bytes),
                    pd.total_cpu_percent
                ));
                if let Some(error) = extract_effect_option_error(pd.error.as_ref()) {
                    row = row.below(ui::note(palette, error).text_color(palette.error));
                }
                let mut sorted = pd.processes.clone();
                sorted.sort_by(|a, b| {
                    b.rss_bytes
                        .partial_cmp(&a.rss_bytes)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                let mut list = div().w_full().flex().flex_col().gap(px(2.0));
                for proc in sorted.iter().take(12) {
                    let command = if proc.command.len() > 80 {
                        format!("{}…", &proc.command[..proc.command.floor_char_boundary(80)])
                    } else {
                        proc.command.clone()
                    };
                    list = list.child(
                        mono(format!(
                            "pid {:<7} {:>6.1}%  {:>9}  {command}",
                            proc.pid,
                            proc.cpu_percent,
                            format_bytes(proc.rss_bytes),
                        ))
                        .truncate(),
                    );
                }
                if sorted.len() > 12 {
                    list = list.child(mono(format!("+{} more process(es)", sorted.len() - 12)));
                }
                row.below(list).into_any_element()
            }
        };

        let traces = match self.bridge.trace_diagnostics() {
            None => ui::muted_row(palette, loading()),
            Some(td) => {
                let mut row = ui::row(
                    palette,
                    format!(
                        "Records: {} · Failures: {}",
                        td.record_count, td.failure_count
                    ),
                )
                .description(format!(
                    "Slow spans (>{}ms): {} · Interruptions: {}",
                    td.slow_span_threshold_ms, td.slow_span_count, td.interruption_count
                ))
                .below(
                    ui::note(palette, td.trace_file_path.clone())
                        .font_family(crate::theme::mono_family()),
                );
                if let Some(error) = extract_effect_option_error(td.error.as_ref()) {
                    row = row.below(ui::note(palette, error).text_color(palette.warning));
                }
                row.into_any_element()
            }
        };

        let export = self.section(palette, "OpenTelemetry export").row(
            self.row(
                palette,
                "Diagnostics",
                "Inspect processes, resource use, and logs on this environment.",
            )
            .control(open_web),
        );

        ui::page()
            .child(
                self.section(palette, "Host resources")
                    .action(refresh)
                    .row(host),
            )
            .child(self.section(palette, "Server processes").row(processes))
            .child(self.section(palette, "Traces & logs").row(traces))
            .child(export)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_effect_option_error_payloads() {
        assert_eq!(
            extract_effect_option_error(Some(&json!({"_tag": "None"}))),
            None
        );
        assert_eq!(
            extract_effect_option_error(Some(
                &json!({"_tag": "Some", "value": {"message": "trace file missing"}})
            )),
            Some("trace file missing".to_owned())
        );
    }
}
