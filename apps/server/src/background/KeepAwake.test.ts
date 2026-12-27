import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ActiveRuns from "./ActiveRuns.ts";
import * as KeepAwake from "./KeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

it.effect("background agents that outlive their run count as provider work", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertProviderThread = (id: string, payload: string) =>
      sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (${id}, ${`thread-${id}`}, 'claudeAgent', 'idle', ${at}, ${payload})
      `;
    const pending = (task: object) => JSON.stringify({ pendingBackgroundTasks: [task] });

    yield* insertProviderThread("not-json", "not json");
    // A background command the agent does not wait on is usually a dev server.
    yield* insertProviderThread("dev-server", pending({ kind: "command", taskId: "task-0" }));
    // A deleted thread's tasks are never cleared, since restart recovery skips deleted threads.
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES ('thread-deleted', 'project-1', 'deleted', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, ${at}, '{}')`;
    yield* insertProviderThread("deleted", pending({ kind: "subagent", taskId: "task-1" }));
    expect(yield* ActiveRuns.hasProviderWork).toBe(false);

    yield* insertProviderThread("live", pending({ kind: "subagent", taskId: "task-2" }));
    expect(yield* ActiveRuns.hasProviderWork).toBe(true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
