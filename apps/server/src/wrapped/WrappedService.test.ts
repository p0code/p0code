import { assert, it } from "@effect/vitest";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { requiredScopesForRpcCall } from "../auth/RpcAuthorization.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import type { RateTable } from "../usage/usagePricing.ts";
import * as WrappedService from "./WrappedService.ts";

const provider = (
  instanceId: string,
  driver: string,
  auth: ServerProvider["auth"],
  models: ReadonlyArray<readonly [slug: string, name: string]>,
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth,
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: models.map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
});

const rates: RateTable = new Map([
  [
    "claude-opus-5-5",
    {
      inputCostPerToken: 1e-5,
      outputCostPerToken: 1e-4,
      cacheReadCostPerToken: 1e-6,
      cacheCreationCostPerToken: 2e-5,
      cacheCreation1hCostPerToken: 2e-5,
      fast: null,
      ultrafast: null,
      contextTiers: [],
    },
  ],
]);

const testLayer = (
  readRates: Effect.Effect<RateTable | null>,
  getProviders: ReadonlyArray<ServerProvider> = [],
) =>
  WrappedService.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed(getProviders) }),
    ),
    Layer.provide(Layer.mock(UsageService.UsageService)({ readRates })),
    Layer.provideMerge(Sqlite.layerMemory),
  );

const AT = "2026-12-01T10:00:00.000Z";
const END = "2026-12-01T10:05:00.000Z";

const thread = Effect.fn(function* (id: string, instanceId: string, payload: object = {}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${id}, 'p', 'private title', ${instanceId}, 'full-access', 'default', ${AT}, ${AT},
      ${JSON.stringify(payload)})
  `;
});

const run = Effect.fn(function* (
  id: string,
  threadId: string,
  instanceId: string,
  driver: string | null,
  model: string,
) {
  const sql = yield* SqlClient.SqlClient;
  if (driver !== null) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json
      ) VALUES (${`pt-${id}`}, ${threadId}, ${instanceId}, ${driver}, 'idle', ${AT}, '{}')
    `;
  }
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
    ) VALUES (${id}, ${threadId}, 1, ${instanceId}, ${driver === null ? null : `pt-${id}`},
      'completed', ${AT}, ${JSON.stringify({ modelSelection: { model } })})
  `;
});

const prompt = Effect.fn(function* (
  id: string,
  threadId: string,
  runId: string | null,
  at: string,
  payload: object = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (${id}, ${threadId}, ${runId}, 'user', 0, ${at}, ${at},
      ${JSON.stringify({ createdBy: "user", text: "private prompt", ...payload })})
  `;
});

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* thread("t1", "acme-secret", { settledAt: END });
  yield* thread("t2", "gone-secret");
  yield* thread("import:x", "codex");
  yield* run("r1", "t1", "acme-secret", "claudeAgent", "claude-opus-5-5-20261001");
  yield* run("r2", "t2", "gone-secret", null, "internal-secret-model");
  yield* prompt("m2", "t2", "r2", "2026-12-01T11:00:00.000Z", { creationSource: "mobile" });
  yield* prompt("m1", "t1", "r1", AT);
  yield* prompt("async-answer:1", "t1", "r1", "2026-12-01T12:00:00.000Z");
  // Not this user's typing, not this machine's, or not this year's.
  yield* prompt("agent", "t1", "r1", AT, { createdBy: "agent" });
  yield* prompt("scheduled", "t1", "r1", AT, { scheduledTaskId: "s" });
  yield* prompt("imported", "import:x", null, AT);
  yield* prompt("old", "t1", "r1", "2025-12-31T23:59:59.000Z");
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, started_at,
      completed_at, payload_json
    ) VALUES ('turn', 't1', 'pt-r1', 'n', 1, 'completed', ${AT}, ${END}, ${JSON.stringify({
      model: "claude-opus-5-5-20261001",
      turnTokenUsage: {
        usageStatus: "complete",
        inputTokens: 100_000,
        cachedInputTokens: 50_000,
        cacheCreationTokens: 10_000,
        outputTokens: 10_000,
      },
    })})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, run_id, parent_node_id, provider, driver, origin, status,
      completed_at, updated_at, payload_json
    ) VALUES
      ('s1', 't1', 'r1', 'n', 'codex', 'codex', 'app_owned', 'completed', ${END}, ${END},
        '{"model":"gpt-6-sol"}'),
      ('s2', 't1', 'r1', 'n', 'codex', 'codex', 'provider_native', 'completed', ${END}, ${END}, '{}')
  `;
});

it.effect("reads the year without prompt text, titles, instance names or unlisted models", () =>
  Effect.gen(function* () {
    yield* seed;
    const history = yield* (yield* WrappedService.WrappedService).read();
    const at = Date.parse(AT);
    const end = Date.parse(END);
    const hour = 3_600_000;

    assert.deepStrictEqual(
      history.prompts.map(({ t, ...rest }) => ({ ...rest, thread: history.threads[t] })),
      [
        { thread: "t1", at, f: "claude", m: 0 },
        { thread: "t2", at: at + hour, f: "other", phone: 1 },
        { thread: "t1", at: at + 2 * hour, f: "claude", m: 0, untyped: 1 },
      ],
    );
    assert.deepStrictEqual(history.models, [
      { name: "Opus 5.5", family: "claude" },
      { name: "GPT-6 Sol", family: "codex" },
    ]);
    assert.deepStrictEqual(history.settled, [[0, end]]);
    assert.deepStrictEqual(history.turns, [[0, at, end]]);
    assert.deepStrictEqual(history.tasks, [{ t: 0, at: end, from: 0, to: 1 }]);
    // 40k uncached, 50k cache reads, 10k cache writes and 10k output.
    assert.deepStrictEqual(history.spend, {
      since: end,
      items: [{ t: 0, m: 0, d: "claudeAgent", usd: 1.65 }],
      byDay: [[0, Date.parse("2026-12-01T00:00:00.000Z"), 1.65]],
    });
    assert.notMatch(JSON.stringify(history), /secret|private/);
  }).pipe(Effect.provide(testLayer(Effect.succeed(rates)))),
);

it.effect("reads again after an answer without rates, and shares one with them", () => {
  let reads = 0;
  const readRates = Effect.sync(() => (++reads === 1 ? null : rates));
  return Effect.gen(function* () {
    yield* seed;
    const service = yield* WrappedService.WrappedService;
    assert.strictEqual((yield* service.read()).spend, undefined);
    const [first, second] = yield* Effect.all([service.read(), service.read()], {
      concurrency: 2,
    });
    assert.isDefined(first.spend);
    assert.strictEqual(second, first);
    assert.strictEqual(yield* service.read(), first);
    assert.strictEqual(reads, 2);
  }).pipe(Effect.provide(testLayer(readRates)));
});

it.effect("names a signed-in vendor's unlisted model by the vendor, and a proxy's not at all", () =>
  Effect.gen(function* () {
    yield* thread("t1", "kiro");
    yield* thread("t2", "proxy");
    yield* run("r1", "t1", "kiro", "kiro", "early-access");
    yield* run("r2", "t2", "proxy", "cursor", "house-model");
    yield* prompt("m1", "t1", "r1", AT);
    yield* prompt("m2", "t2", "r2", END);
    const history = yield* (yield* WrappedService.WrappedService).read();
    assert.deepStrictEqual(history.models, [{ name: "Kiro", family: "kiro" }]);
    assert.deepStrictEqual(
      history.prompts.map(({ f, m }) => [f, m]),
      [
        ["kiro", 0],
        ["cursor", undefined],
      ],
    );
  }).pipe(
    Effect.provide(
      testLayer(Effect.succeed(rates), [
        provider("kiro", "kiro", { status: "authenticated" }, [["early-access", "Early Access"]]),
        provider(
          "proxy",
          "cursor",
          { status: "authenticated", endpoint: "https://proxy.example.com" },
          [["house-model", "House Model"]],
        ),
      ]),
    ),
  ),
);

it("needs both the diagnostics and the thread read scopes", () => {
  assert.deepStrictEqual(requiredScopesForRpcCall(WS_METHODS.serverGetWrappedHistory, {}), [
    AuthDiagnosticsReadScope,
    AuthOrchestrationReadScope,
  ]);
});
