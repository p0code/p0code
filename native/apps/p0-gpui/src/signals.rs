//! SIGTERM, SIGHUP (the terminal closed) and SIGINT ask the app to quit. Left to their default
//! action they end the process at once, and a `p0d` it started keeps running.

use tokio::sync::watch;

#[derive(Debug, Clone)]
pub struct QuitSignals {
    signal: watch::Receiver<Option<i32>>,
}

impl QuitSignals {
    /// Takes over the quit signals. Must run inside a tokio runtime.
    #[cfg(unix)]
    pub fn listen() -> std::io::Result<Self> {
        use tokio::signal::unix::{SignalKind, signal};

        let (tx, rx) = watch::channel(None);
        for signum in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT] {
            // `nohup` and background shells ignore a signal on purpose; keep it ignored.
            if is_ignored(signum) {
                continue;
            }
            let mut stream = signal(SignalKind::from_raw(signum))?;
            let tx = tx.clone();
            tokio::spawn(async move {
                if stream.recv().await.is_some() {
                    tracing::info!(signal = signum, "quitting on signal");
                    tx.send_replace(Some(signum));
                }
            });
        }
        // A sender that outlives the tasks keeps `received` pending when every signal is ignored.
        tokio::spawn(async move { tx.closed().await });
        Ok(Self { signal: rx })
    }

    #[cfg(not(unix))]
    pub fn listen() -> std::io::Result<Self> {
        let (tx, rx) = watch::channel(None);
        tokio::spawn(async move { tx.closed().await });
        Ok(Self { signal: rx })
    }

    /// Waits for the first quit signal and returns its number.
    pub async fn received(&self) -> i32 {
        let mut signal = self.signal.clone();
        let seen = signal.wait_for(Option::is_some).await.ok().and_then(|s| *s);
        match seen {
            Some(signum) => signum,
            None => std::future::pending().await,
        }
    }
}

#[cfg(unix)]
fn is_ignored(signum: i32) -> bool {
    // SAFETY: a null new action only reads the current one into `current`.
    unsafe {
        let mut current: libc::sigaction = std::mem::zeroed();
        libc::sigaction(signum, std::ptr::null(), &mut current) == 0
            && current.sa_sigaction == libc::SIG_IGN
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_hangup_or_terminate_asks_to_quit() {
        for signum in [libc::SIGHUP, libc::SIGTERM] {
            if is_ignored(signum) {
                continue;
            }
            let rt = tokio::runtime::Runtime::new().unwrap();
            let signals = rt.block_on(async { QuitSignals::listen() }).unwrap();
            // SAFETY: the handler `listen` installed turns this into a message.
            unsafe { libc::raise(signum) };
            assert_eq!(rt.block_on(signals.received()), signum);
        }
    }
}
