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
mod home;
mod instance;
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
mod thread_links;
mod timeline;
mod usage;
mod work_entry;
mod work_rows;

use tracing_subscriber::EnvFilter;

use crate::bridge::AppBridge;
use crate::cli::Cli;
use crate::instance::InstanceLock;

fn main() {
    // SAFETY: nothing has run yet, so there is no other thread.
    let mut cli = unsafe { Cli::from_process() };
    // Before anything reads it: a bare binary takes its macOS menu bar name from here.
    app::set_process_name();
    tracing_subscriber::fmt()
        // A closed terminal fails every write; reporting that to stderr would panic.
        .log_internal_errors(false)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    if let Err(err) = cli.resolve_home() {
        eprintln!("p0-gpui: {err}");
        std::process::exit(2);
    }
    // Held until the process ends, smoke runs included: a second sign-in would revoke the first.
    let _instance = match InstanceLock::acquire(&cli.resolved_home()) {
        Ok(lock) => lock,
        Err(err) => {
            if let (Some(link), instance::LockError::Held { .. }) = (cli.link.as_deref(), &err) {
                if crate::thread_links::parse_thread_link(link).is_none() {
                    eprintln!("p0-gpui: not a thread link: {link}");
                    std::process::exit(2);
                }
                match instance::send_link(&cli.resolved_home(), link) {
                    Ok(()) => {
                        println!("p0-gpui: sent the link to the running copy");
                        return;
                    }
                    Err(io) => eprintln!("p0-gpui: could not hand the link over: {io}"),
                }
            }
            eprintln!("p0-gpui: {err}");
            std::process::exit(3);
        }
    };
    if let Some(link) = cli.link.as_deref()
        && crate::thread_links::parse_thread_link(link).is_none()
    {
        eprintln!("p0-gpui: not a thread link: {link}");
        std::process::exit(2);
    }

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

    app::run_gui(bridge, cli.link.clone());
}
