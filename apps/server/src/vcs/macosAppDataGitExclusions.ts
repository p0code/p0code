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
 * A folder holding `cwd` is kept, so a project inside `~/Library` still sees its own files.
 * `exclusions` are relative to `root`; `readRoot` only runs on macOS, and none apply without it.
 */
export const macosAppDataRepoExclusions = Effect.fn("macosAppDataRepoExclusions")(function* <E, R>(
  cwd: string,
  readRoot: Effect.Effect<string | null, E, R>,
) {
  const none = { root: cwd, exclusions: [] as ReadonlyArray<string> };
  if ((yield* HostProcess.Platform) !== "darwin") return none;
  const root = yield* readRoot;
  if (root === null) return none;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realFolder = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));
  const [realCwd, realRoot] = yield* Effect.all([realFolder(cwd), realFolder(root)]);
  const holdsCwd = (relativePath: string) => {
    const fromExclusion = path.relative(path.join(realRoot, relativePath), realCwd);
    return (
      fromExclusion === "" ||
      (fromExclusion !== ".." &&
        !fromExclusion.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(fromExclusion))
    );
  };
  const exclusions = yield* macosAppDataGitExclusions(root);
  return { root, exclusions: exclusions.filter((relativePath) => !holdsCwd(relativePath)) };
});

/** Root-relative exclusions as pathspecs that work from any folder in the repository. */
export const repoExcludePathspecs = (exclusions: ReadonlyArray<string>) =>
  exclusions.map((relativePath) => `:(top,exclude,literal)${relativePath}`);
