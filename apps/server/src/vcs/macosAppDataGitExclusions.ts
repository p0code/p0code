import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { walkerCrossesMacosAppData } from "@t3tools/shared/macosAppData";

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
 * For commands that walk the whole repository (status, `add -A`) rather than `cwd`: the same
 * paths judged from the repository root, so a project in `~/proj` of a home repo is covered too.
 * `exclusions` are relative to `root`; `readRoot` only runs on macOS.
 */
export const macosAppDataRepoExclusions = Effect.fn("macosAppDataRepoExclusions")(function* <E, R>(
  cwd: string,
  readRoot: Effect.Effect<string | null, E, R>,
) {
  if ((yield* HostProcess.Platform) !== "darwin") {
    return { root: cwd, exclusions: [] as ReadonlyArray<string> };
  }
  const root = (yield* readRoot) ?? cwd;
  return { root, exclusions: yield* macosAppDataGitExclusions(root) };
});

/** Root-relative exclusions as pathspecs that work from any folder in the repository. */
export const repoExcludePathspecs = (exclusions: ReadonlyArray<string>) =>
  exclusions.map((relativePath) => `:(top,exclude,literal)${relativePath}`);
