import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  type OrchestrationV2AppThread,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const queryRecords = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  thread: OrchestrationV2AppThread,
  runId: RunId,
) => {
  const activeProviderThreadIds =
    thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
  return projections.getThreadRecords(
    thread.id,
    [
      "runs",
      "messages",
      "providerThreads",
      "providerTurns",
      "runtimeRequests",
      "turnItems",
      "contextTransfers",
    ],
    {
      messageRunIds: [runId],
      turnItemStatuses: ["pending", "running", "waiting"],
      // The latest run, active runs that hold background work, and rolled-back runs whose
      // items it ignores.
      runStatuses: ["preparing", "starting", "running", "rolled_back"],
      includeLatestRun: true,
      // Without an active provider thread there is no session to compact.
      providerThreadIds: activeProviderThreadIds,
      providerTurnThreadIds: activeProviderThreadIds,
      latestProviderTurnUsageOnly: true,
      runtimeRequestStatuses: ["pending"],
      contextTransferStatuses: ["pending"],
    },
  );
};

const latestStartedRun = <
  Run extends { readonly status: string; readonly startedAt: unknown; readonly ordinal: number },
>(
  runs: ReadonlyArray<Run>,
) =>
  runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );

/** The records that decide whether a thread's latest run can be compacted, or null without one. */
export const readIdleCompactionRecords = Effect.fn("IdleCompactionService.readRecords")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  thread: OrchestrationV2AppThread,
) {
  const { runs } = yield* projections.getThreadRecords(thread.id, ["runs"], {
    runStatuses: [],
    includeLatestRun: true,
  });
  const run = latestStartedRun(runs);
  return run === undefined ? null : yield* queryRecords(projections, thread, run.id);
});

export const dispatchIdleCompaction = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  runId: RunId,
) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    // One compaction per completed run, even across duplicate events.
    commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
    messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
    threadId,
    text: IDLE_COMPACTION_TEXT,
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    idleCompaction: "beforeCacheExpires",
    dispatchMode: { type: "start_immediately" },
  });

/**
 * Beta: when a run completes on a Claude instance set to compact before the
 * cache expires, waits until shortly before its prompt cache expires and sends
 * `/compact` as a visible T3 Code turn. Timers live in
 * memory, so a server restart skips compactions that were still waiting.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      let runId = completedRunId;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const claudeInstance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver === "claudeAgent"
          : thread.providerInstanceId === "claudeAgent";
        if (
          !claudeInstance ||
          resolveIdleCompaction(current, thread.providerInstanceId) !== "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const records = yield* queryRecords(projections, thread, runId);
        if (
          resolveIdleCompaction(current, records.thread.providerInstanceId) !==
            "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = latestStartedRun(records.runs);
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== runId) return;
        if (nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        yield* dispatchIdleCompaction(orchestrator, threadId, runId);
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
  });
  return { start };
});
