import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as AccountProfileThreadFiling from "./AccountProfileThreadFiling.ts";
import * as Orchestrator from "./Orchestrator.ts";

describe("AccountProfileThreadFiling", () => {
  it.effect("forgets a deleted thread's team choice", () =>
    Effect.gen(function* () {
      const gone = ThreadId.make("gone");
      const patches: Array<unknown> = [];
      const saved = yield* Deferred.make<void>();
      const deleted = {
        id: EventId.make("deleted"),
        type: "thread.deleted",
        threadId: gone,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {},
      } as unknown as OrchestrationV2DomainEvent;
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.make(deleted) }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            threadTeams: { [gone]: null, kept: null },
          }),
          updateSettings: (patch) =>
            Effect.sync(() => {
              patches.push(patch);
              Deferred.doneUnsafe(saved, Effect.void);
              return DEFAULT_SERVER_SETTINGS;
            }),
        }),
      );
      yield* Effect.gen(function* () {
        yield* Layer.build(AccountProfileThreadFiling.layer);
        yield* Deferred.await(saved);
      }).pipe(Effect.provide(dependencies));
      expect(patches).toEqual([{ threadTeams: { [gone]: "default" } }]);
    }),
  );
});
