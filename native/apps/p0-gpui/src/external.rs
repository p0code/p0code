//! Opening an address in the system's browser, and saying so when that does not work.
//!
//! GPUI's own `App::open_url` hands the address to the platform and drops the answer, so a
//! missing handler or a refused launch shows nothing at all. This runs the platform's opener
//! (`open`, `xdg-open`, `rundll32`) and reports its failure in a platform alert, which shows
//! over Settings and Usage too, and in the banner over the chat.

use std::process::{Command, Stdio};

use gpui_kit::{App, PromptLevel};

use crate::preview::LinkTarget;

/// The opener for this platform, with the address as its last argument.
fn opener(url: &str) -> Command {
    let mut command = Command::new(if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(windows) {
        "rundll32"
    } else {
        "xdg-open"
    });
    if cfg!(windows) {
        command.arg("url.dll,FileProtocolHandler");
    }
    command.arg(url).env_remove(crate::cli::TOKEN_ENV);
    command
}

/// Runs the opener and returns what went wrong, if anything. Only web and mail addresses go
/// out: whatever else a link holds is not the system's to launch.
fn run_opener(url: &str) -> Result<(), String> {
    let allowed = ["http://", "https://", "mailto:"];
    if !allowed.iter().any(|scheme| url.starts_with(scheme)) {
        return Err("only web and mail addresses can be opened".to_owned());
    }
    let output = opener(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| err.to_string())?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let reason = stderr.trim();
    Err(if reason.is_empty() {
        format!("the system opener failed ({})", output.status)
    } else {
        reason.to_owned()
    })
}

/// Opens `url` in the default browser. A failure is shown to the user rather than dropped.
pub fn open(url: &str, cx: &mut App) {
    let url = url.to_owned();
    let work = cx.background_executor().spawn({
        let url = url.clone();
        async move { run_opener(&url) }
    });
    cx.spawn(async move |cx| {
        if let Err(reason) = work.await {
            cx.update(|cx| report(&url, &reason, cx));
        }
    })
    .detach();
}

fn report(url: &str, reason: &str, cx: &mut App) {
    tracing::warn!(%url, %reason, "could not open an address");
    let Some(app) = cx.try_global::<LinkTarget>().map(|t| t.app.clone()) else {
        return;
    };
    let strings = app.update(cx, |app, _| {
        let title = app.i18n().tr("Could not open the link").to_owned();
        let detail = format!("{url}\n{reason}");
        app.bridge.set_notice(format!("{title}: {detail}"));
        (title, detail)
    });
    let Ok((title, detail)) = strings else {
        return;
    };
    if let Some(window) = cx.active_window() {
        let _ = window.update(cx, |_, window, cx| {
            // Nobody waits on the answer: the alert has one button.
            drop(window.prompt(PromptLevel::Warning, &title, Some(&detail), &["OK"], cx));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{opener, run_opener};

    #[test]
    fn only_web_and_mail_addresses_are_launched() {
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ssh://host",
            "/tmp/x",
        ] {
            assert!(run_opener(url).is_err(), "{url}");
        }
    }

    #[test]
    fn the_opener_gets_the_address_but_not_the_token() {
        let command = opener("https://example.com");
        assert_eq!(command.get_args().last().unwrap(), "https://example.com");
        assert!(
            command
                .get_envs()
                .any(|(name, value)| name == crate::cli::TOKEN_ENV && value.is_none())
        );
    }
}
