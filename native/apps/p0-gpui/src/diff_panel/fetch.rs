//! Reads a source's patch from the server and parses it.

use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash as _, Hasher as _};
use std::sync::Arc;

use gpui_kit::component::diff::{DiffFile, DiffParseOptions};
use gpui_kit::{BackgroundExecutor, SharedString};
use p0_client::EnvKey;
use p0_protocol::{
    CHECKPOINT_DIFF_TRUNCATED_MARKER, DiffFileStat, DiffPreviewFile, DiffPreviewInput,
    DiffPreviewResult, DiffPreviewSource, DiffSourceKind, FullThreadDiffInput,
    RPC_ORCHESTRATION_GET_FULL_THREAD_DIFF, RPC_ORCHESTRATION_GET_TURN_DIFF,
    RPC_REVIEW_GET_DIFF_PREVIEW, RPC_VCS_LIST_REFS, ThreadTurnDiff, TurnDiffInput,
    VcsListRefsInput, VcsListRefsResult,
};

use super::{Key, Request};
use crate::bridge::AppBridge;

/// The server cuts a whole preview at 120 KB but one file only at 1 MB, so what a cut preview
/// leaves out is read file by file, up to these limits.
const MAX_EXTRA_FILES: usize = 200;
const MAX_EXTRA_BYTES: usize = 2 * 1024 * 1024;
const EXTRA_FILES_AT_ONCE: usize = 4;

pub(super) struct Loaded {
    pub files: Vec<DiffFile>,
    /// Some changes are not in `files`.
    pub truncated: bool,
    /// Additions and deletions over every change, also those left out.
    pub totals: (u64, u64),
    pub base_ref: Option<String>,
    pub commit_subject: Option<String>,
    /// Tells a refresh that changed nothing from one that did.
    pub hash: u64,
}

pub(super) enum LoadError {
    Failed(String),
    /// The thread's folder has no git history, so there are no diffs to show.
    NotRepository,
}

pub(super) async fn load(
    bridge: Arc<AppBridge>,
    key: Key,
    folder: Option<String>,
    executor: BackgroundExecutor,
) -> Result<Loaded, LoadError> {
    let env = key.scope.env.clone();
    match read(&bridge, key, executor).await {
        // The server only says that loading the diff failed. When it did, ask whether the
        // folder is a repository at all, since that is what the web tells the user.
        Err(LoadError::Failed(err)) => {
            let Some(cwd) = folder else {
                return Err(LoadError::Failed(err));
            };
            let listed = bridge
                .query_in::<_, VcsListRefsResult>(
                    &env,
                    RPC_VCS_LIST_REFS,
                    VcsListRefsInput { cwd, limit: 1 },
                )
                .await;
            Err(if listed.is_ok_and(|listed| !listed.is_repo) {
                LoadError::NotRepository
            } else {
                LoadError::Failed(err)
            })
        }
        other => other,
    }
}

async fn read(
    bridge: &AppBridge,
    key: Key,
    executor: BackgroundExecutor,
) -> Result<Loaded, LoadError> {
    let scope = key.scope;
    let ignore_whitespace = key.ignore_whitespace;
    let git = |commit_sha, source_kind, base_ref| DiffPreviewInput {
        cwd: scope.cwd.clone().unwrap_or_default(),
        base_ref,
        commit_sha,
        ignore_whitespace,
        source_kind,
        ..Default::default()
    };
    let input = match scope.request {
        Request::Turn(turn) => {
            let diff = bridge.query_in::<_, ThreadTurnDiff>(
                &scope.env,
                RPC_ORCHESTRATION_GET_TURN_DIFF,
                TurnDiffInput {
                    thread_id: scope.thread_id,
                    from_turn_count: turn.saturating_sub(1),
                    to_turn_count: turn,
                    ignore_whitespace,
                },
            );
            return read_checkpoint(diff.await, executor).await;
        }
        Request::AllTurns => {
            let diff = bridge.query_in::<_, ThreadTurnDiff>(
                &scope.env,
                RPC_ORCHESTRATION_GET_FULL_THREAD_DIFF,
                FullThreadDiffInput {
                    thread_id: scope.thread_id,
                    to_turn_count: key.latest_turn.unwrap_or_default(),
                    ignore_whitespace,
                },
            );
            return read_checkpoint(diff.await, executor).await;
        }
        Request::WorkingTree => git(None, Some(DiffSourceKind::WorkingTree), None),
        Request::Branch { base } => git(None, Some(DiffSourceKind::BranchRange), base),
        Request::Commit { sha } => git(Some(sha), None, None),
    };
    let preview: DiffPreviewResult = bridge
        .query_in(&scope.env, RPC_REVIEW_GET_DIFF_PREVIEW, input.clone())
        .await
        .map_err(LoadError::Failed)?;
    let Some(source) = preview.sources.into_iter().next() else {
        return Err(LoadError::NotRepository);
    };
    read_source(bridge, &scope.env, input, source, executor).await
}

async fn read_checkpoint(
    diff: Result<ThreadTurnDiff, String>,
    executor: BackgroundExecutor,
) -> Result<Loaded, LoadError> {
    let diff = diff.map_err(LoadError::Failed)?;
    executor
        .spawn(async move {
            let patch = diff.combined();
            let (files, truncated) = parse_patch(&patch).map_err(LoadError::Failed)?;
            Ok(Loaded {
                truncated,
                totals: totals_of(&files),
                files,
                base_ref: None,
                commit_subject: None,
                hash: hash_of([patch.as_str()]),
            })
        })
        .await
}

async fn read_source(
    bridge: &AppBridge,
    env: &EnvKey,
    input: DiffPreviewInput,
    source: DiffPreviewSource,
    executor: BackgroundExecutor,
) -> Result<Loaded, LoadError> {
    let (source, first) = executor
        .spawn(async move {
            let parsed = parse_patch(&source.diff);
            (source, parsed)
        })
        .await;
    let (parsed, cut) = first.map_err(LoadError::Failed)?;
    let cut = cut || source.truncated;
    let mut patches = vec![source.diff.clone()];
    let totals = if source.files.is_empty() {
        totals_of(&parsed)
    } else {
        source
            .files
            .iter()
            .fold((0, 0), |(a, d), f| (a + f.additions, d + f.deletions))
    };

    let (files, truncated) = if source.files.is_empty() {
        (parsed, cut)
    } else {
        let (mut complete, missing) = split_complete(parsed, &source.files, cut);
        let mut truncated = missing.len() > MAX_EXTRA_FILES;
        let wanted = &missing[..missing.len().min(MAX_EXTRA_FILES)];
        let mut bytes = 0;
        for batch in wanted.chunks(EXTRA_FILES_AT_ONCE) {
            if bytes >= MAX_EXTRA_BYTES {
                truncated = true;
                break;
            }
            // Each request is on its way once made, so awaiting them in turn is no slower.
            let requests: Vec<_> = batch
                .iter()
                .map(|&ix| {
                    bridge.query_in::<_, DiffPreviewResult>(
                        env,
                        RPC_REVIEW_GET_DIFF_PREVIEW,
                        file_input(&input, &source, &source.files[ix]),
                    )
                })
                .collect();
            for (&ix, request) in batch.iter().zip(requests) {
                let Ok(result) = request.await else {
                    truncated = true;
                    continue;
                };
                let Some(file) = result.sources.into_iter().next() else {
                    truncated = true;
                    continue;
                };
                bytes += file.diff.len();
                let (file, parsed) = executor
                    .spawn(async move {
                        let parsed = parse_patch(&file.diff);
                        (file, parsed)
                    })
                    .await;
                match parsed {
                    Ok((files, cut)) => {
                        truncated |= cut || file.truncated;
                        complete.insert(source.files[ix].path.clone(), files);
                    }
                    Err(_) => truncated = true,
                }
                patches.push(file.diff);
            }
        }
        let files = source
            .files
            .iter()
            .filter_map(|stat| complete.remove(&stat.path))
            .flatten()
            .collect();
        (files, truncated)
    };
    Ok(Loaded {
        files,
        truncated,
        totals,
        base_ref: source.base_ref,
        commit_subject: source.commit_subject,
        hash: hash_of(patches.iter().map(String::as_str)),
    })
}

fn file_input(
    input: &DiffPreviewInput,
    source: &DiffPreviewSource,
    stat: &DiffFileStat,
) -> DiffPreviewInput {
    DiffPreviewInput {
        cwd: input.cwd.clone(),
        base_ref: match source.kind {
            DiffSourceKind::BranchRange => source.base_ref.clone(),
            _ => None,
        },
        merge_base: source.merge_base.clone(),
        commit_sha: input.commit_sha.clone(),
        ignore_whitespace: input.ignore_whitespace,
        source_kind: None,
        file: Some(DiffPreviewFile {
            path: stat.path.clone(),
            previous_path: stat.previous_path.clone(),
            source_kind: source.kind,
            change_type: stat.change_type.clone(),
        }),
    }
}

/// The files a preview holds in full, by path, and which of `stats` it leaves out. The last file
/// of a `cut` patch may end anywhere, so it counts as left out.
fn split_complete(
    mut parsed: Vec<DiffFile>,
    stats: &[DiffFileStat],
    cut: bool,
) -> (HashMap<String, Vec<DiffFile>>, Vec<usize>) {
    let last = if cut { parsed.pop() } else { None };
    let mut complete: HashMap<String, Vec<DiffFile>> = HashMap::new();
    for file in parsed {
        // A path appears twice when it changed type, such as from a file to a link.
        complete
            .entry(file.path().to_string())
            .or_default()
            .push(file);
    }
    if let Some(last) = last {
        complete.remove(last.path().as_ref());
    }
    let missing = stats
        .iter()
        .enumerate()
        .filter(|(_, stat)| !complete.contains_key(&stat.path))
        .map(|(ix, _)| ix)
        .collect();
    (complete, missing)
}

fn totals_of(files: &[DiffFile]) -> (u64, u64) {
    files.iter().fold((0, 0), |(a, d), f| {
        (a + f.additions() as u64, d + f.deletions() as u64)
    })
}

fn hash_of<'a>(patches: impl IntoIterator<Item = &'a str>) -> u64 {
    let mut hasher = DefaultHasher::new();
    for patch in patches {
        patch.hash(&mut hasher);
    }
    hasher.finish()
}

/// Parses a patch, accepting a tail cut at the server's size limit. Several repositories' patches
/// can each carry the marker; a source line cannot, since it starts with a sign or a space.
fn parse_patch(patch: &str) -> Result<(Vec<DiffFile>, bool), String> {
    let truncated = patch.contains(CHECKPOINT_DIFF_TRUNCATED_MARKER);
    let body = patch.replace(CHECKPOINT_DIFF_TRUNCATED_MARKER, "");
    if body.trim().is_empty() {
        return Ok((Vec::new(), truncated));
    }
    let parse = |body: &str| {
        DiffFile::parse_with(body, DiffParseOptions::new().truncated_hunks(truncated))
            .map_err(|err| err.to_string())
    };
    match parse(&body) {
        Ok(files) => Ok((files, truncated)),
        Err(err) if truncated => {
            // Cut inside a file's header, which does not parse: show the files before it.
            let whole = body.rfind("\ndiff --git ").ok_or(err)?;
            parse(&body[..=whole]).map(|files| (files, true))
        }
        Err(err) => Err(err),
    }
}

/// The folded files of a source: what the user left folded, and for a file that was not there
/// then, what the setting says.
pub(super) fn folded_paths(
    files: &[DiffFile],
    kept: Option<&super::Folds>,
    collapsed_by_default: bool,
) -> HashSet<SharedString> {
    files
        .iter()
        .map(DiffFile::path)
        .filter(|path| match kept {
            Some(folds) if folds.known.contains(*path) => folds.collapsed.contains(*path),
            _ => collapsed_by_default,
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(path: &str) -> String {
        format!(
            "diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1,3 +1,3 @@\n-a\n+b\n c\n d\n"
        )
    }

    fn stat(path: &str) -> DiffFileStat {
        DiffFileStat {
            path: path.into(),
            previous_path: None,
            change_type: None,
            additions: 1,
            deletions: 1,
        }
    }

    #[test]
    fn parses_truncated_patch() {
        let cut_hunk = format!(
            "diff --git a/x.rs b/x.rs\n--- a/x.rs\n+++ b/x.rs\n@@ -1,3 +1,3 @@\n-a\n+b\n{CHECKPOINT_DIFF_TRUNCATED_MARKER}"
        );
        let (files, truncated) = parse_patch(&cut_hunk).unwrap();
        assert!(truncated);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].additions(), 1);
        assert!(parse_patch("").unwrap().0.is_empty());

        let cut_header = format!(
            "{}diff --git a/y.rs b/y.rs\n--- a/y.rs{CHECKPOINT_DIFF_TRUNCATED_MARKER}",
            patch("x.rs")
        );
        let (files, truncated) = parse_patch(&cut_header).unwrap();
        assert!(truncated);
        assert_eq!(files.len(), 1);

        let two_repositories = format!("{cut_hunk}\n{}", patch("lib/z.rs"));
        assert_eq!(parse_patch(&two_repositories).unwrap().0.len(), 2);
    }

    #[test]
    fn a_cut_preview_asks_again_for_its_last_file_and_the_rest() {
        let stats = [stat("a.rs"), stat("b.rs"), stat("c.rs")];
        let parsed = || {
            parse_patch(&format!("{}{}", patch("a.rs"), patch("b.rs")))
                .unwrap()
                .0
        };
        let (complete, missing) = split_complete(parsed(), &stats, true);
        assert!(complete.contains_key("a.rs"));
        assert_eq!(missing, [1, 2]);
        let (_, missing) = split_complete(parsed(), &stats[..2], false);
        assert!(missing.is_empty());
    }

    #[test]
    fn folds_are_kept_and_new_files_follow_the_setting() {
        let files = parse_patch(&["a", "b", "new"].map(patch).concat())
            .unwrap()
            .0;
        assert_eq!(folded_paths(&files, None, true).len(), 3);
        let kept = super::super::Folds {
            collapsed: HashSet::from(["b".into()]),
            known: HashSet::from(["a".into(), "b".into()]),
        };
        let folded = folded_paths(&files, Some(&kept), true);
        assert_eq!(folded, HashSet::from(["b".into(), "new".into()]));
        let folded = folded_paths(&files, Some(&kept), false);
        assert_eq!(folded, HashSet::from(["b".into()]));
    }
}
