import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
// oxlint-disable-next-line t3code/no-global-process-runtime -- Worker setup runs before Effect and must not preload it for every test.
const selectors = unsetInheritedGitRepositoryEnv(process.env, process.platform);
for (const name of Object.keys(selectors)) {
  delete process.env[name];
}
