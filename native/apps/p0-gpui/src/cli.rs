use std::path::PathBuf;

use clap::Parser;

use crate::home::{self, HomeEnv};

#[derive(Debug, Clone, Parser)]
#[command(name = "p0-gpui", about = "p0Code (GPUI): the native desktop client")]
pub struct Cli {
    /// Data directory of this app (`<base>/userdata`). Defaults to `$P0CODE_GPUI_HOME/userdata`,
    /// then `~/.p0code-gpui/userdata`: never the main p0Code app's `~/.p0code`, and an inherited
    /// `$P0CODE_HOME` is ignored. The main app's folders are refused.
    #[arg(long, value_name = "DIR")]
    pub home: Option<PathBuf>,

    /// Connect directly to an existing p0d/server HTTP URL instead of spawning p0d.
    #[arg(long, value_name = "HTTP_URL")]
    pub url: Option<String>,

    /// Pre-issued bearer token (optional, used with --url).
    #[arg(long, env = "P0CODE_BEARER_TOKEN")]
    pub token: Option<String>,

    /// Explicit path to the p0d binary.
    #[arg(long, env = "P0D_BIN", value_name = "PATH")]
    pub p0d_bin: Option<PathBuf>,

    /// Command p0d runs for its Node sidecar (`--legacy-server`). Defaults to `node` with this
    /// checkout's built `apps/server/dist/bin.mjs`, as the Electron dev app does.
    #[arg(long, env = "P0D_LEGACY_SERVER", value_name = "CMD")]
    pub legacy_server: Option<String>,

    /// Run headless connectivity smoke check: connect, fetch shell snapshot, print counts, exit.
    #[arg(long)]
    pub smoke: bool,

    /// A thread link (`t3-thread://v2/...` or a hosted `/threads/...` link) to open. A copy
    /// already running on this home opens it instead.
    #[arg(value_name = "THREAD_LINK")]
    pub link: Option<String>,
}

impl Cli {
    /// The userdata directory this run uses, once [`Cli::resolve_home`] has checked it.
    pub fn resolved_home(&self) -> PathBuf {
        self.home.clone().unwrap_or_else(|| {
            home::resolve(None, &HomeEnv::from_process()).unwrap_or_else(|_| PathBuf::from("."))
        })
    }

    /// Settles the home (see [`home::resolve`]) and refuses the main app's, so nothing after this
    /// has to ask again.
    pub fn resolve_home(&mut self) -> Result<(), home::SharesMainHome> {
        self.home = Some(home::resolve(
            self.home.as_deref(),
            &HomeEnv::from_process(),
        )?);
        Ok(())
    }
}
