import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isMacosAppDataPath, walkerCrossesMacosAppData } from "@t3tools/shared/macosAppData";

/**
 * Paths relative to `cwd` that a Git walk must not enter on macOS: `~/Library` and `~/.Trash`.
 * Empty when `cwd` is not at or above the home folder, so a project inside `~/Library` still
 * walks normally. Symlinked roots and homes are resolved first.
 */
export const macosAppDataGitExclusions = Effect.fn("macosAppDataGitExclusions")(function* (
  cwd: string,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") return [];
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [realCwd, realHome] = yield* Effect.all([
    fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd))),
    fileSystem.realPath(homeDirectory).pipe(Effect.orElseSucceed(() => homeDirectory)),
  ]);
  if (!walkerCrossesMacosAppData(realCwd, realHome, platform)) return [];
  return [path.join(realHome, "Library"), path.join(realHome, ".Trash")]
    .map((target) => path.relative(realCwd, target))
    .filter(
      (relative) =>
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative),
    )
    .map((relative) => relative.split(path.sep).join("/"));
});

/**
 * Exclusions judged from the repository root, for whole-repository commands (status, `add -A`).
 * A project inside app data (iCloud Drive) is `scoped` to its own folder instead.
 * `exclusions` are relative to `root`; `readRoot` only runs on macOS, and none apply without it.
 */
export const macosAppDataRepoExclusions = Effect.fn("macosAppDataRepoExclusions")(function* <E, R>(
  cwd: string,
  readRoot: Effect.Effect<string | null, E, R>,
) {
  const none = { root: cwd, scoped: false, exclusions: [] as ReadonlyArray<string> };
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") return none;
  const root = yield* readRoot;
  if (root === null) return none;
  const exclusions = yield* macosAppDataGitExclusions(root);
  if (exclusions.length === 0) return none;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const [realCwd, realHome] = yield* Effect.all([
    fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd))),
    fileSystem.realPath(homeDirectory).pipe(Effect.orElseSucceed(() => homeDirectory)),
  ]);
  return isMacosAppDataPath(realCwd, realHome, platform)
    ? { root, scoped: true, exclusions: [] }
    : { root, scoped: false, exclusions };
});

/**
 * Pathspecs that work from any folder in the repository. `.` alone for a scoped project: Git
 * drops everything when `.` meets a `top` exclude, and the other app-data folder is outside it.
 */
export const repoAppDataPathspecs = (input: {
  readonly scoped: boolean;
  readonly exclusions: ReadonlyArray<string>;
}) =>
  input.scoped
    ? ["."]
    : input.exclusions.length === 0
      ? []
      : [":/", ...input.exclusions.map((relativePath) => `:(top,exclude,literal)${relativePath}`)];
