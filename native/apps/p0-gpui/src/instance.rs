//! One running native client per home.
//!
//! Every desktop sign-in revokes the previous desktop session, so two copies of the app on one
//! home sign each other out in a loop. The first copy holds an exclusive OS lock on a file in the
//! home for as long as it lives; the OS drops the lock when the process ends however it ends
//! (quit, crash, `kill -9`), so a leftover file never blocks a later launch.

use std::fmt;
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Path, PathBuf};

pub const LOCK_FILE: &str = "p0-gpui.lock";
/// Where a second launch leaves a thread link for the running copy.
pub const LINK_FILE: &str = "open-link";

/// Holds the lock until dropped. The file is opened close-on-exec (Rust's default), so the `p0d`
/// and terminals this app starts do not inherit it and keep the home locked after it exits.
#[derive(Debug)]
pub struct InstanceLock {
    _file: File,
}

#[derive(Debug)]
pub enum LockError {
    /// Another copy of the app is running on this home.
    Held {
        path: PathBuf,
        pid: Option<u32>,
    },
    Io {
        path: PathBuf,
        source: io::Error,
    },
}

impl fmt::Display for LockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Held { path, pid } => {
                let who = pid.map_or_else(|| "another copy".to_owned(), |p| format!("pid {p}"));
                write!(
                    f,
                    "p0Code (GPUI) is already running on this data folder ({who}; lock {}). Two copies \
                     would sign each other out. Quit the running copy, or start this one with its \
                     own --home <dir>/userdata.",
                    path.display(),
                )
            }
            Self::Io { path, source } => {
                write!(f, "cannot lock {}: {source}", path.display())
            }
        }
    }
}

impl std::error::Error for LockError {}

impl InstanceLock {
    pub fn acquire(home: &Path) -> Result<Self, LockError> {
        let path = home.join(LOCK_FILE);
        let io_error = |source| LockError::Io {
            path: path.clone(),
            source,
        };
        std::fs::create_dir_all(home).map_err(io_error)?;
        // No truncate: a copy that fails to get the lock must leave the holder's pid readable.
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(io_error)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => {
                let mut text = String::new();
                let _ = file.read_to_string(&mut text);
                return Err(LockError::Held {
                    pid: text.trim().parse().ok(),
                    path,
                });
            }
            Err(TryLockError::Error(source)) => return Err(io_error(source)),
        }
        // Informational; the lock, not this number, is what says the home is taken.
        let _ = file.set_len(0);
        let _ = file.seek(SeekFrom::Start(0));
        let _ = write!(file, "{}", std::process::id());
        let _ = file.flush();
        Ok(Self { _file: file })
    }
}

/// Leaves `link` for the copy running on `home`, replacing one it has not picked up yet.
pub fn send_link(home: &Path, link: &str) -> io::Result<()> {
    let staged = home.join(format!("{LINK_FILE}.{}.tmp", std::process::id()));
    std::fs::write(&staged, link)?;
    std::fs::rename(&staged, home.join(LINK_FILE))
}

/// The link a later launch left, taken so it opens once.
pub fn take_link(home: &Path) -> Option<String> {
    let path = home.join(LINK_FILE);
    let link = std::fs::read_to_string(&path).ok()?;
    std::fs::remove_file(&path).ok()?;
    let link = link.trim();
    (!link.is_empty()).then(|| link.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_left_by_a_second_launch_is_taken_once() {
        let home = std::env::temp_dir().join(format!("p0-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        assert_eq!(take_link(&home), None);
        send_link(&home, "t3-thread://v2/env/thread").unwrap();
        send_link(&home, "t3-thread://v2/env/other").unwrap();
        assert_eq!(
            take_link(&home).as_deref(),
            Some("t3-thread://v2/env/other")
        );
        assert_eq!(take_link(&home), None);
        let _ = std::fs::remove_dir_all(&home);
    }

    fn temp_home(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("p0-lock-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_second_copy_on_one_home_is_refused_and_named() {
        let home = temp_home("second");
        let first = InstanceLock::acquire(&home).unwrap();
        match InstanceLock::acquire(&home).unwrap_err() {
            LockError::Held { pid, .. } => assert_eq!(pid, Some(std::process::id())),
            other => panic!("expected the home to be held, got {other}"),
        }
        drop(first);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_home_is_free_again_once_the_holder_is_gone() {
        let home = temp_home("released");
        drop(InstanceLock::acquire(&home).unwrap());
        // The file stays behind; only a held lock counts.
        assert!(home.join(LOCK_FILE).exists());
        let _again = InstanceLock::acquire(&home).unwrap();
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_leftover_file_from_a_killed_copy_does_not_block() {
        let home = temp_home("stale");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(LOCK_FILE), "999999").unwrap();
        let _lock = InstanceLock::acquire(&home).unwrap();
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn homes_lock_independently() {
        let (a, b) = (temp_home("a"), temp_home("b"));
        let _a = InstanceLock::acquire(&a).unwrap();
        let _b = InstanceLock::acquire(&b).unwrap();
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }

    #[cfg(unix)]
    #[test]
    fn a_killed_process_releases_the_home() {
        use std::process::{Command, Stdio};
        let home = temp_home("kill9");
        std::fs::create_dir_all(&home).unwrap();
        // A separate process takes the same OS lock and is then killed without cleanup.
        let mut holder = Command::new("sh")
            .arg("-c")
            .arg("exec 9>>\"$1\"; flock -n 9 || exit 3; echo held; exec sleep 60")
            .arg("sh")
            .arg(home.join(LOCK_FILE))
            .stdout(Stdio::piped())
            .spawn();
        let Ok(holder) = holder.as_mut() else {
            return;
        };
        let mut line = [0u8; 5];
        let ready = holder
            .stdout
            .as_mut()
            .is_some_and(|out| out.read_exact(&mut line).is_ok() && &line == b"held\n");
        if ready {
            assert!(matches!(
                InstanceLock::acquire(&home),
                Err(LockError::Held { .. })
            ));
            holder.kill().unwrap();
            holder.wait().unwrap();
            let _lock = InstanceLock::acquire(&home).unwrap();
        } else {
            // No `flock(1)` here (macOS); the in-process tests above cover the lock itself.
            let _ = holder.kill();
            let _ = holder.wait();
        }
        let _ = std::fs::remove_dir_all(&home);
    }
}
