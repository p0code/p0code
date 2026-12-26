//! Where the native client keeps its data.
//!
//! `p0-gpui` has a home of its own (`~/.p0code-gpui`), apart from the main p0Code app's
//! (`~/.p0code`): its own database, `p0d`, ready file, desktop secret, sidecar state, logs and
//! worktrees. Two apps sharing one `p0d` sign each other out, and a client under development
//! should not be able to touch the data of the one in daily use.

use std::ffi::OsString;
use std::fmt;
use std::path::{Component, Path, PathBuf};

/// The folder in the user's home that holds everything the native client owns.
pub const DEFAULT_BASE_DIR: &str = ".p0code-gpui";
/// Names a base folder for the native client (its data lives in `<base>/userdata`).
pub const BASE_ENV: &str = "P0CODE_GPUI_HOME";

/// The pieces of the environment that decide the home, so tests can supply their own.
#[derive(Debug, Clone, Default)]
pub struct HomeEnv {
    /// The user's home folder.
    pub user_home: Option<PathBuf>,
    /// `$P0CODE_GPUI_HOME`.
    pub gpui_base: Option<OsString>,
    /// `$P0CODE_HOME` and `$T3CODE_HOME`. They belong to the main system and are set in the
    /// terminals it spawns, so they are never a place to put native data, only one to stay out of.
    pub inherited_bases: Vec<OsString>,
    pub cwd: Option<PathBuf>,
}

impl HomeEnv {
    pub fn from_process() -> Self {
        let var = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty());
        Self {
            user_home: dirs::home_dir(),
            gpui_base: var(BASE_ENV),
            inherited_bases: ["P0CODE_HOME", "T3CODE_HOME"]
                .into_iter()
                .filter_map(var)
                .collect(),
            cwd: std::env::current_dir().ok(),
        }
    }

    /// Base folders of the main p0Code app and of stock T3 Code.
    fn main_bases(&self, native_base: Option<&Path>) -> Vec<PathBuf> {
        let mut bases: Vec<PathBuf> = ["p0code", "t3"]
            .into_iter()
            .filter_map(|name| Some(self.user_home.as_ref()?.join(format!(".{name}"))))
            .collect();
        for inherited in &self.inherited_bases {
            let base = PathBuf::from(inherited);
            // A terminal the native client started inherits its own base as `P0CODE_HOME`. A
            // main home named by both variables also matches, but holds a database the native
            // client never opened.
            if native_base.is_some_and(|native| {
                same_place(native, &base, self.cwd.as_deref()) && !holds_foreign_data(native)
            }) {
                continue;
            }
            bases.push(base);
        }
        bases
    }
}

/// A database in a base folder where the native client never took its lock.
fn holds_foreign_data(base: &Path) -> bool {
    let userdata = base.join("userdata");
    userdata.join("statev2.sqlite").exists() && !userdata.join(crate::instance::LOCK_FILE).exists()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharesMainHome {
    pub home: PathBuf,
    pub main: PathBuf,
}

impl fmt::Display for SharesMainHome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} is the data of the main p0Code app ({}). The native client keeps its own data and \
             will not share it: leave --home out (it uses {DEFAULT_BASE_DIR}/userdata in your home \
             folder) or give it a folder of its own.",
            self.home.display(),
            self.main.display(),
        )
    }
}

impl std::error::Error for SharesMainHome {}

/// `--home`, then `$P0CODE_GPUI_HOME/userdata`, then `~/.p0code-gpui/userdata`. A `$P0CODE_HOME`
/// inherited from the main system is never consulted.
pub fn resolve(cli_home: Option<&Path>, env: &HomeEnv) -> Result<PathBuf, SharesMainHome> {
    let home = match (cli_home, &env.gpui_base) {
        (Some(home), _) => home.to_path_buf(),
        (None, Some(base)) => PathBuf::from(base).join("userdata"),
        (None, None) => env
            .user_home
            .clone()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(DEFAULT_BASE_DIR)
            .join("userdata"),
    };
    let home = absolute(&home, env.cwd.as_deref());
    let candidate = lenient_canonical(&home);
    let native_base = env
        .gpui_base
        .as_deref()
        .map(|base| absolute(Path::new(base), env.cwd.as_deref()));
    for main in env.main_bases(native_base.as_deref()) {
        let main = absolute(&main, env.cwd.as_deref());
        let resolved = lenient_canonical(&main);
        // Either direction: a home inside the main one, or one that contains it (`--home ~`).
        if candidate.starts_with(&resolved) || resolved.starts_with(&candidate) {
            return Err(SharesMainHome { home, main });
        }
    }
    Ok(home)
}

fn absolute(path: &Path, cwd: Option<&Path>) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.map_or_else(|| path.to_path_buf(), |cwd| cwd.join(path))
    };
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// The path with symlinks resolved as far as it exists, so a link into the main home or a
/// differently spelled path to it is still recognized before anything is created.
fn lenient_canonical(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut existing = path;
    loop {
        if let Ok(real) = existing.canonicalize() {
            return rest.iter().rev().fold(real, |acc, part| acc.join(part));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                existing = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

fn same_place(a: &Path, b: &Path, cwd: Option<&Path>) -> bool {
    lenient_canonical(&absolute(a, cwd)) == lenient_canonical(&absolute(b, cwd))
}

/// Writes `contents` beside `path` and renames it over, so an interrupted write leaves the file
/// that was there. Only this user can read it.
pub fn replace_file(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;

    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let staged = path.with_added_extension("new");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).truncate(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options.open(&staged)?.write_all(contents)?;
    std::fs::rename(&staged, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(user_home: &str) -> HomeEnv {
        HomeEnv {
            user_home: Some(PathBuf::from(user_home)),
            cwd: Some(PathBuf::from("/work")),
            ..HomeEnv::default()
        }
    }

    #[test]
    fn defaults_to_a_home_of_its_own() {
        assert_eq!(
            resolve(None, &env("/u")).unwrap(),
            PathBuf::from("/u/.p0code-gpui/userdata")
        );
    }

    #[test]
    fn an_inherited_main_home_does_not_move_the_app() {
        let mut env = env("/u");
        env.inherited_bases = vec!["/u/.p0code".into(), "/srv/main".into()];
        assert_eq!(
            resolve(None, &env).unwrap(),
            PathBuf::from("/u/.p0code-gpui/userdata")
        );
    }

    #[test]
    fn the_flag_beats_the_native_variable_beats_the_default() {
        let mut env = env("/u");
        env.gpui_base = Some("/data/gpui".into());
        assert_eq!(
            resolve(None, &env).unwrap(),
            PathBuf::from("/data/gpui/userdata")
        );
        assert_eq!(
            resolve(Some(Path::new("/tmp/x/userdata")), &env).unwrap(),
            PathBuf::from("/tmp/x/userdata")
        );
    }

    #[test]
    fn a_relative_flag_is_made_absolute() {
        assert_eq!(
            resolve(Some(Path::new("./a/../b/userdata")), &env("/u")).unwrap(),
            PathBuf::from("/work/b/userdata")
        );
    }

    #[test]
    fn the_main_home_is_refused_however_it_is_reached() {
        let mut env = env("/u");
        env.inherited_bases = vec!["/srv/main".into()];
        for home in [
            "/u/.p0code/userdata",
            "/u/.p0code",
            "/u/.p0code/anything/else",
            "/u/.t3/userdata",
            "/srv/main/userdata",
            "/u/./.p0code/../.p0code/userdata",
            // Contains the main home.
            "/u",
        ] {
            let err = resolve(Some(Path::new(home)), &env).unwrap_err();
            assert!(err.to_string().contains("will not share it"), "{home}");
        }
        env.gpui_base = Some("/u/.p0code".into());
        assert!(resolve(None, &env).is_err());
    }

    #[test]
    fn a_folder_that_only_starts_like_the_main_one_is_fine() {
        let env = env("/u");
        assert!(resolve(Some(Path::new("/u/.p0code-gpui/userdata")), &env).is_ok());
        assert!(resolve(Some(Path::new("/u/.p0code2/userdata")), &env).is_ok());
    }

    #[test]
    fn a_terminal_started_by_the_app_may_launch_another() {
        // The app puts its own base in `P0CODE_HOME` for what it starts.
        let mut env = env("/u");
        env.gpui_base = Some("/u/.p0code-gpui".into());
        env.inherited_bases = vec!["/u/.p0code-gpui".into()];
        assert_eq!(
            resolve(None, &env).unwrap(),
            PathBuf::from("/u/.p0code-gpui/userdata")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_into_the_main_home_is_refused() {
        let dir = std::env::temp_dir().join(format!("p0-home-link-{}", std::process::id()));
        let main = dir.join(".p0code");
        std::fs::create_dir_all(main.join("userdata")).unwrap();
        std::os::unix::fs::symlink(&main, dir.join("alias")).unwrap();
        let env = HomeEnv {
            user_home: Some(dir.clone()),
            ..HomeEnv::default()
        };
        let err = resolve(Some(&dir.join("alias").join("userdata")), &env).unwrap_err();
        assert_eq!(err.main, main);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_main_home_named_by_both_variables_is_still_refused() {
        let dir = std::env::temp_dir().join(format!("p0-home-both-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let userdata = dir.join("main").join("userdata");
        std::fs::create_dir_all(&userdata).unwrap();
        std::fs::write(userdata.join("statev2.sqlite"), "").unwrap();
        let env = HomeEnv {
            gpui_base: Some(dir.join("main").into()),
            inherited_bases: vec![dir.join("main").into()],
            ..HomeEnv::default()
        };
        assert!(resolve(None, &env).is_err());
        // Once the native client has run there, its own terminals inherit it.
        std::fs::write(userdata.join(crate::instance::LOCK_FILE), "").unwrap();
        assert!(resolve(None, &env).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
