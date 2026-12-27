import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import { repositoryFilePath, turnChanges } from "@t3tools/client-runtime/state/thread-repositories";
import type { OrchestrationV2RunStatus, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const RECENT_TURN_LIMIT = 5;
const PROMPT_LIMIT = 160;

export interface BotTurn {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
  readonly at: string;
  /** Null when the loaded history no longer holds the message. */
  readonly prompt: string | null;
}

/** The bot's newest turns, by the message that started each. */
export function recentBotTurns(projection: Pick<ThreadStructure, "runs" | "messages">): BotTurn[] {
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  return projection.runs
    .filter((run) => run.status !== "rolled_back")
    .toSorted((left, right) => right.ordinal - left.ordinal)
    .slice(0, RECENT_TURN_LIMIT)
    .map((run) => {
      const message = messages.get(run.userMessageId);
      const text = message?.workflowScript ? "" : (message?.text ?? "").replace(/\s+/g, " ").trim();
      return {
        runId: run.id,
        status: run.status,
        at: DateTime.formatIso(run.completedAt ?? run.startedAt ?? run.requestedAt),
        prompt: text === "" ? null : text.slice(0, PROMPT_LIMIT),
      };
    });
}

export interface BotFiles {
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
  }>;
  /** Some turn listed only part of what it changed, so `files` is incomplete. */
  readonly partial: boolean;
}

/** Files the loaded turns changed, most recently touched first, with line counts added up. */
export function touchedBotFiles(summaries: ReadonlyArray<ThreadCheckpointSummary>): BotFiles {
  const files = new Map<string, { path: string; additions: number; deletions: number }>();
  let partial = false;
  for (const summary of summaries.toReversed()) {
    if (summary.status === "stale") continue;
    const { rootFiles, repositories, totals } = turnChanges(summary);
    const changed = [
      ...rootFiles,
      ...repositories.flatMap((repository) =>
        repository.files.map((file) => ({
          ...file,
          path: repositoryFilePath(repository.relativePath ?? repository.name, file.path),
        })),
      ),
    ];
    if (totals.count > changed.length) partial = true;
    for (const { path, additions, deletions } of changed) {
      const seen = files.get(path);
      files.set(path, {
        path,
        additions: (seen?.additions ?? 0) + additions,
        deletions: (seen?.deletions ?? 0) + deletions,
      });
    }
  }
  return { files: [...files.values()], partial };
}
