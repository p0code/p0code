import { assert, it } from "@effect/vitest";
import { type OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadShellReads from "./ThreadShellReads.ts";

const a = ThreadId.make("thread:a");
const b = ThreadId.make("thread:b");
const shell = (id: ThreadId, title: string) =>
  ({ id, title }) as unknown as OrchestrationV2ThreadShell;
const titles = (shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>) =>
  Array.from(shells.values(), ({ title }) => title);

const layerWith = (service: Partial<ThreadManagementService.ThreadManagementService["Service"]>) =>
  ThreadShellReads.layer.pipe(
    Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)(service)),
  );

it.effect("clients share a read that covers their events, and only that one", () => {
  let reads = 0;
  return Effect.gen(function* () {
    const { read } = yield* ThreadShellReads.ThreadShellReads;
    const at = (threadIds: ReadonlyArray<ThreadId>, throughSequence: number) =>
      Effect.map(read({ threadIds, throughSequence }), titles);

    assert.deepEqual(yield* at([a], 5), ["read 1"]);
    assert.deepEqual(yield* at([a], 5), ["read 1"]);
    assert.deepEqual(yield* at([a], 4), ["read 1"]);
    // An event after the read started may have changed the shell.
    assert.deepEqual(yield* at([a], 6), ["read 2"]);
    assert.deepEqual(yield* at([b], 6), ["read 3"]);
    // The older read of the first thread is gone, so no client is handed a shell from the past.
    assert.deepEqual(yield* at([a], 6), ["read 4"]);
  }).pipe(
    Effect.provide(
      layerWith({ getThreadShell: (id) => Effect.sync(() => shell(id, `read ${++reads}`)) }),
    ),
  );
});

it.effect("a client that disconnects does not interrupt the read others wait for", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let reads = 0;
    yield* Effect.gen(function* () {
      const { read } = yield* ThreadShellReads.ThreadShellReads;
      const input = { threadIds: [a], throughSequence: 1 };
      const first = yield* Effect.forkChild(read(input));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(read(input), { startImmediately: true });
      yield* Fiber.interrupt(first);
      yield* Deferred.succeed(release, undefined);
      assert.deepEqual(titles(yield* Fiber.join(second)), ["shared"]);
      assert.equal(reads, 1);
    }).pipe(
      Effect.provide(
        layerWith({
          getThreadShell: (id) =>
            Effect.sync(() => void reads++).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(release)),
              Effect.as(shell(id, "shared")),
            ),
        }),
      ),
    );
  }),
);

it.effect("a failed batch names the thread it could not read, and is read again", () => {
  let broken = true;
  const failure = (id: string) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make(id), cause: "unreadable" });
  return Effect.gen(function* () {
    const { read } = yield* ThreadShellReads.ThreadShellReads;
    const input = { threadIds: [a, b], throughSequence: 1 };
    assert.deepEqual(yield* Effect.flip(read(input)), failure(b));
    broken = false;
    assert.deepEqual(titles(yield* read(input)), ["scalar", "scalar"]);
  }).pipe(
    Effect.provide(
      layerWith({
        getShellSnapshot: () => Effect.fail(failure("thread:shell")),
        getThreadShell: (id) =>
          broken && id === b ? Effect.fail(failure(b)) : Effect.succeed(shell(id, "scalar")),
      }),
    ),
  );
});
