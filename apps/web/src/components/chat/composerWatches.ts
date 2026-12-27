import type {
  GitHubActionWatch,
  OrchestrationV2PendingBackgroundTask,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  githubActionWatchTaskId,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export function isComposerWatch(link: ThreadPullRequestLink) {
  return link.source !== "stack-dismissed" && link.watch !== undefined;
}

// Shell and detail updates can arrive separately. Keep the timeline controls
// until every pending task has an actual control in the composer.
export function composerShowsAllBackgroundTasks(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  runs: ReadonlyArray<GitHubActionWatch> | undefined,
) {
  if (!tasks.length || tasks.some((task) => task.kind !== "monitor")) return false;
  const shown = new Set(pullRequests.filter(isComposerWatch).map(pullRequestWatchTaskId));
  for (const run of runs ?? []) {
    if (run.conclusion === null) shown.add(githubActionWatchTaskId(run.id));
  }
  return tasks.every((task) => shown.has(task.taskId));
}
