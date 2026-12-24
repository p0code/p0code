import type { AuthClientSession, TerminalSummary } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerHttp from "../http.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SelfRelay from "../selfRelay/SelfRelay.ts";
import * as TerminalManager from "../terminal/Manager.ts";

type RelayStatus = Effect.Success<SelfRelay.SelfRelay["Service"]["status"]>;

const askBusy = (input: {
  readonly linked?: boolean;
  readonly terminal?: "running" | "exited";
  readonly connected?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const layerApp = ServerHttp.layerP0dBusyRoute.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            isP0dSupervisorRequest: () => Effect.succeed(true),
          }),
          Layer.mock(SelfRelay.SelfRelay)({
            status: Effect.succeed({ linked: input.linked ?? false } as RelayStatus),
          }),
          Layer.mock(TerminalManager.TerminalManager)({
            listMetadata: Effect.succeed(
              input.terminal === undefined ? [] : [{ status: input.terminal } as TerminalSummary],
            ),
          }),
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "t3_session",
            legacyCookieName: undefined,
            listActive: () =>
              Effect.succeed([{ connected: input.connected ?? false } as AuthClientSession]),
          }),
        ),
      ),
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerApp, { disableLogger: true })),
      ({ dispose }) => Effect.promise(() => dispose()),
    );
    return yield* Effect.promise(async () => {
      const response = await handler(new Request("http://127.0.0.1/api/p0d/busy"));
      expect(response.status).toBe(200);
      return ((await response.json()) as { busy: boolean }).busy;
    });
  }).pipe(Effect.scoped);

it.effect("counts terminals, direct clients and a linked relay as work", () =>
  Effect.gen(function* () {
    expect(yield* askBusy({})).toBe(false);
    expect(yield* askBusy({ terminal: "exited" })).toBe(false);
    expect(yield* askBusy({ terminal: "running" })).toBe(true);
    expect(yield* askBusy({ connected: true })).toBe(true);
    expect(yield* askBusy({ linked: true })).toBe(true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts an enabled task with a next run as work", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
      task_id: "task",
      title: "task",
      prompt: "Run task",
      enabled: 0,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "project:test",
      thread_id: null,
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      next_run_at: "2026-01-02T00:00:00.000Z",
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}`;
    expect(yield* askBusy({})).toBe(false);
    yield* sql`UPDATE scheduled_tasks SET enabled = 1`;
    expect(yield* askBusy({})).toBe(true);
    yield* sql`UPDATE scheduled_tasks SET next_run_at = NULL`;
    expect(yield* askBusy({})).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts an agent run as work", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: "run",
      thread_id: "thread",
      ordinal: 1,
      provider: "codex",
      provider_thread_id: null,
      status: "running",
      requested_at: "2026-01-01T00:00:00.000Z",
      completed_at: null,
      payload_json: "{}",
    })}`;
    expect(yield* askBusy({})).toBe(true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
