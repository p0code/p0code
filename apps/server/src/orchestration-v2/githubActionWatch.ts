import type {
  GitHubActionWatch,
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts";

const runUrl =
  /^https:\/\/github\.com\/([a-z0-9_-]{1,100})\/((?!\.{1,2}\/)[a-z0-9_.-]{1,100})\/actions\/runs\/([1-9]\d*)\/?$/i;

export function parseRunUrl(url: string) {
  const match = runUrl.exec(url);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return null;
  const owner = match[1]!.toLowerCase();
  const repo = match[2]!.toLowerCase();
  const runId = Number(match[3]);
  return { owner, repo, runId, url: `https://github.com/${owner}/${repo}/actions/runs/${runId}` };
}

type WatchCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    type:
      | "thread.github-action.watch"
      | "thread.github-action.remove"
      | "thread.github-action.sync";
  }
>;

export function changeActionWatches(
  thread: OrchestrationV2AppThread,
  command: WatchCommand,
  startedAt: string,
): { runs: readonly GitHubActionWatch[]; finished?: GitHubActionWatch } | { error: string } {
  const runs = thread.githubActionRuns ?? [];
  if (command.type === "thread.github-action.remove") {
    return { runs: runs.filter((run) => run.id !== command.watchId) };
  }
  if (
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.settledAt !== null ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.delegatedFrom != null
  ) {
    return { error: "Watch GitHub Actions in an active parent thread." };
  }
  if (command.type === "thread.github-action.watch") {
    const target = parseRunUrl(command.url);
    if (!target)
      return {
        error: "Use a GitHub Actions URL like https://github.com/owner/repo/actions/runs/123.",
      };
    const previous = runs.find((run) => run.url === target.url);
    if (previous?.conclusion === null)
      return { error: "Already watching this run. End your turn to wait." };
    // Tracking failures don't consume a workflow attempt. Only advance past a reported result.
    let runAttempt = previous?.runAttempt ?? 1;
    if (previous && previous.conclusion !== "expired" && previous.conclusion !== "unavailable") {
      if (previous.runAttempt === undefined)
        return {
          error: "This older result has no attempt number. Dismiss it before watching a rerun.",
        };
      runAttempt = previous.runAttempt + 1;
    }
    if (runs.filter((run) => run.conclusion === null).length >= 5)
      return { error: "Already watching five GitHub Actions runs in this thread." };
    return {
      runs: [
        {
          id: command.commandId,
          runAttempt,
          url: target.url,
          startedAt,
          status: "checking",
          conclusion: null,
          name: previous?.name ?? `${target.owner}/${target.repo} #${target.runId}`,
          headSha: "",
        },
        ...runs.filter((run) => run.url !== target.url),
      ].slice(0, 8),
    };
  }
  const watch = command.watch;
  // A stop, dismissal or re-watch during a GitHub request wins over the old reply.
  const current = runs.find((run) => run.id === watch.id);
  if (
    !current ||
    current.conclusion !== null ||
    current.url !== watch.url ||
    current.startedAt !== watch.startedAt ||
    (watch.runAttempt ?? 1) < (current.runAttempt ?? 1)
  )
    return { error: "This GitHub Actions watch ended while it was being checked." };
  const next = runs.map((run) => (run.id === watch.id ? watch : run));
  if (watch.conclusion === null) return { runs: next };
  // Keep active watches first for the partial index and retain recent outcomes.
  return {
    runs: [
      ...next.filter((run) => run.conclusion === null),
      watch,
      ...runs.filter((run) => run.conclusion !== null),
    ],
    finished: watch,
  };
}

export function actionWake(watch: GitHubActionWatch) {
  const success = watch.conclusion === "success";
  const unavailable = watch.conclusion === "unavailable" || watch.conclusion === "expired";
  const attempt = watch.runAttempt && watch.runAttempt > 1 ? `, attempt ${watch.runAttempt}` : "";
  const summary = unavailable
    ? `GitHub Actions watch ${watch.conclusion}`
    : `GitHub Actions run finished (${watch.conclusion}${attempt})`;
  // Workflow names, logs and other repository-controlled text never become instructions.
  return {
    text:
      `${summary}. ${watch.url}${watch.headSha ? " at " + watch.headSha : ""}\n` +
      (success
        ? "Verify the expected commit and artifact before continuing the work the user authorized."
        : "Do not assume a successful publish. Check the run and report or address blockers within the user's request."),
    notification: {
      source: { kind: "monitor" as const },
      summary,
      outcome: success
        ? ("completed" as const)
        : watch.conclusion === "cancelled"
          ? ("cancelled" as const)
          : ("failed" as const),
    },
  };
}
