import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import {
  projectThreadAwarenessV2,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ThreadManagement from "./ThreadManagementService.ts";

const ALWAYS_PUBLISHED = new Set<string>([
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.metadata-updated",
  "thread.settled",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "run.created",
  "run.updated",
  "runtime-request.updated",
  "subagent.updated",
  "provider-thread.updated",
]);

/** Events that can change what a phone shows for a thread; the rest would only add load. */
function canChangeAgentActivity(
  event: Pick<OrchestrationV2DomainEvent, "type"> & { readonly payload?: unknown },
): boolean {
  if (ALWAYS_PUBLISHED.has(event.type)) return true;
  if (event.type !== "turn-item.updated") return false;
  const payload = event.payload;
  return (
    isTurnItemPayload(payload) &&
    (turnItemUpdateCanEndBackgroundWork(payload) || turnItemCanChangeUserWait(payload))
  );
}

function isTurnItemPayload(
  payload: unknown,
): payload is Pick<OrchestrationV2TurnItem, "type" | "status"> {
  return (
    typeof payload === "object" && payload !== null && "type" in payload && "status" in payload
  );
}

export function makeAgentActivity(
  environment: ServerEnvironment.ServerEnvironment["Service"],
  threads: ThreadManagement.ThreadManagementService["Service"],
  projects: ProjectService.ProjectService["Service"],
) {
  const readActivity = Effect.fn("AgentActivity.read")(function* (threadId: ThreadId) {
    const environmentId = yield* environment.getEnvironmentId;
    const snapshot = yield* threads.getAgentAwarenessSnapshot(threadId);
    const thread = snapshot.threads[0];
    if (thread === undefined || thread.archivedAt !== null) return null;
    const project = yield* projects.getById(thread.projectId);
    if (Option.isNone(project)) return null;
    return projectThreadAwarenessV2({ environmentId, project: project.value, thread });
  });

  const activeSummary = Effect.gen(function* () {
    const environmentId = yield* environment.getEnvironmentId;
    const snapshot = yield* threads.getAgentAwarenessSnapshot();
    const threadIds: Array<ThreadId> = [];
    let workingSubagentCount = 0;
    for (const thread of snapshot.threads) {
      const project = yield* projects.getById(thread.projectId);
      if (Option.isNone(project)) continue;
      workingSubagentCount += thread.runningSubagentCount ?? 0;
      const state = projectThreadAwarenessV2({ environmentId, project: project.value, thread });
      if (state !== null && state.phase !== "completed" && state.phase !== "failed") {
        threadIds.push(thread.id);
      }
    }
    return { threadIds, workingSubagentCount };
  });

  return {
    changes: threads.streamDomainEvents.pipe(
      Stream.filter(canChangeAgentActivity),
      Stream.map((event) => event.threadId),
      Stream.catchCause(() => Stream.empty),
    ),
    read: readActivity,
    activeSummary,
    activeThreadIds: activeSummary.pipe(Effect.map(({ threadIds }) => threadIds)),
  };
}
