mod a11y;
mod app;
mod assets;
mod attachments;
mod bridge;
mod cards;
mod cli;
mod code_highlight;
mod completions;
mod composer;
mod diff_panel;
mod explorer;
mod external;
mod feed;
mod markdown;
mod math_delims;
mod math_render;
mod md_view;
mod model_name;
mod model_picker;
mod motion;
mod palette;
mod preview;
mod right_panel;
mod settings;
mod signals;
mod terminal;
mod theme;
mod timeline;
mod usage;
mod work_entry;
mod work_rows;

use clap::Parser as _;
use tracing_subscriber::EnvFilter;

use crate::bridge::AppBridge;
use crate::cli::Cli;

fn main() {
    // Before anything reads it: a bare binary takes its macOS menu bar name from here.
    app::set_process_name();
    tracing_subscriber::fmt()
        // A closed terminal fails every write; reporting that to stderr would panic.
        .log_internal_errors(false)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();

    if cli.smoke {
        if let Err(err) = AppBridge::run_smoke(&cli) {
            eprintln!("p0-gpui smoke failed: {err}");
            std::process::exit(1);
        }
        return;
    }

    let bridge = match AppBridge::start(&cli) {
        Ok(b) => b,
        Err(err) => {
            eprintln!("p0-gpui failed to initialize backend connection: {err}");
            std::process::exit(1);
        }
    };

    app::run_gui(bridge);
}
