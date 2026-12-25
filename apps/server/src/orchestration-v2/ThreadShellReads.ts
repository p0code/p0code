import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

type ThreadShells = ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;

/** Shares one read of the changed thread shells between the clients the same events reach. */
export class ThreadShellReads extends Context.Service<
  ThreadShellReads,
  {
    /**
     * Current shells of distinct threads, none older than the committed event `throughSequence`.
     * A thread that no longer exists has no entry.
     */
    readonly read: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly throughSequence: number;
    }) => Effect.Effect<ThreadShells, Orchestrator.OrchestratorV2Error>;
  }
>()("p0/orchestration-v2/ThreadShellReads") {}

export const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const scope = yield* Effect.scope;
  // Only the newest read is kept: with one per thread set, a client could be handed a read that
  // started before the last one it was sent, and see its shell go back in time.
  let latest:
    | {
        readonly threadIds: ReadonlySet<ThreadId>;
        readonly throughSequence: number;
        readonly fiber: Fiber.Fiber<ThreadShells, Orchestrator.OrchestratorV2Error>;
      }
    | undefined;

  // Runs for every batch of live events, inside the subscriber's span; the store traces the reads.
  const load = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    // A failed batch can't name its thread, so the scalar reads below report which one is bad.
    const batch =
      threadIds.length > 1
        ? yield* threadManagement
            .getShellSnapshot({ threadIds })
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const shells =
      batch === null
        ? yield* Effect.forEach(threadIds, threadManagement.getThreadShell, { concurrency: 8 })
        : [...batch.threads, ...batch.archivedThreads];
    return new Map(shells.flatMap((shell) => (shell === null ? [] : [[shell.id, shell] as const])));
  });

  const read = Effect.fnUntraced(function* (
    input: Parameters<ThreadShellReads["Service"]["read"]>[0],
  ) {
    const { threadIds, throughSequence } = input;
    if (
      latest !== undefined &&
      latest.throughSequence >= throughSequence &&
      latest.threadIds.size === threadIds.length &&
      threadIds.every((id) => latest?.threadIds.has(id)) &&
      !isFailed(latest.fiber)
    ) {
      return yield* Fiber.join(latest.fiber);
    }
    // In the service's scope, so a client that disconnects cannot interrupt the others' read.
    const fiber = yield* Effect.forkIn(load(threadIds), scope);
    latest = { threadIds: new Set(threadIds), throughSequence, fiber };
    return yield* Fiber.join(fiber);
  });

  return ThreadShellReads.of({ read });
});

const isFailed = (fiber: Fiber.Fiber<unknown, unknown>) => {
  const exit = fiber.pollUnsafe();
  return exit !== undefined && Exit.isFailure(exit);
};

export const layer = Layer.effect(ThreadShellReads, make);
