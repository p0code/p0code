import * as Effect from "effect/Effect";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

// Git and Git LFS start these while they only read or snapshot a working tree.
const COMMAND_KEYS =
  "^(filter\\..+\\.(clean|smudge|process)|lfs\\.(extension|customtransfer)\\..+|hook\\..+\\.command)$";
// What `git lfs install --local` writes.
const LFS_COMMAND = /^git-lfs (?:(?:clean|smudge|smudge --skip) -- %f|filter-process(?: --skip)?)$/;

/**
 * Whether the repository's own configuration names commands Git would run on a snapshot. A
 * sandbox protects the workspace's `.git`, not that of a repository an agent makes inside it.
 * Unreadable configuration counts as naming one.
 */
export const makeRepositoryNamesCommands = (
  git: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute">,
) =>
  Effect.fn("repositoryNamesCommands")(function* (cwd: string) {
    const listed = yield* git
      .execute({
        operation: "repositoryNamesCommands",
        args: ["config", "--includes", "--null", "--show-scope", "--get-regexp", COMMAND_KEYS],
        cwd,
        allowNonZeroExit: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (listed === null || listed.stdoutTruncated) return true;
    // Git exits 1 when no key matches.
    if (listed.exitCode !== 0) return listed.exitCode !== 1;
    // Records alternate between a scope and its `key\nvalue`.
    const fields = listed.stdout.split("\0");
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const scope = fields[index]!;
      if (scope !== "local" && scope !== "worktree") continue;
      const entry = fields[index + 1]!;
      const end = entry.indexOf("\n");
      const value = end === -1 ? "" : entry.slice(end + 1);
      if (value === "" || (entry.startsWith("filter.") && LFS_COMMAND.test(value))) continue;
      return true;
    }
    return false;
  });
