import {
  type ContextBreakdown,
  type OrchestrationV2ProviderThread,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { claudeContextBreakdown } from "./Adapters/ClaudeAdapterV2.ts";
import { parseSessionUpdateEvent } from "@t3tools/provider-acp/server/runtimeModel";
import { estimateContextBreakdown, readContextBreakdown } from "./contextBreakdown.ts";

const threadId = ThreadId.make("thread-1");
const active = ProviderThreadId.make("provider-thread-active");
const sessionId = ProviderSessionId.make("session-1");

const breakdown: ContextBreakdown = {
  totalTokens: 70_600,
  maxTokens: 400_000,
  categories: [{ id: "messages", name: "Messages", tokens: 4_500, kind: "used" }],
  mcpTools: [],
};

const services = (
  runtime: Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime> | null,
  contextUsage?: OrchestrationV2ProviderThread["contextUsage"],
  tools?: ReadonlyMap<string, number>,
) => {
  return {
    services: {
      threadManagement: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { activeProviderThreadId: active },
            providerThreads: [
              { id: ProviderThreadId.make("provider-thread-old"), providerSessionId: null },
              {
                id: active,
                providerSessionId: sessionId,
                updatedAt: DateTime.makeUnsafe(0),
                contextUsage,
                nativeThreadRef: { nativeId: "root" },
              },
            ] as ReadonlyArray<Partial<OrchestrationV2ProviderThread>>,
          }),
      },
      providerSessions: {
        contextToolTokens: (session: ProviderSessionId, thread: ThreadId) =>
          Effect.succeed(session === sessionId && thread === threadId ? tools : undefined),
        get: () => Effect.succeed(runtime === null ? Option.none() : Option.some(runtime)),
      },
    } as never,
  };
};

describe("estimateContextBreakdown", () => {
  it("allocates only known inputs within the reported total", () => {
    const tools = new Map([["task_status", 3]]);
    const result = estimateContextBreakdown({
      usedTokens: 12,
      maxTokens: 20,
      instructions: "abcdefgh",
      tools,
    });
    assert.deepStrictEqual(
      result?.categories.map((row) => [row.id, row.tokens, row.estimated]),
      [
        ["p0code_instructions", 2, true],
        ["mcp_tools", 3, true],
        ["messages", 7, true],
        ["free_space", 8, undefined],
      ],
    );
    assert.strictEqual(result?.mcpTools[0]?.estimated, true);
    const small = estimateContextBreakdown({ usedTokens: 1, tools });
    assert.deepStrictEqual(
      small?.categories.map((row) => [row.id, row.tokens]),
      [["messages", 1]],
    );
    assert.deepStrictEqual(small?.mcpTools, []);
    assert.strictEqual(estimateContextBreakdown({}), undefined);
  });
});

describe("readContextBreakdown", () => {
  it.effect.each([
    { driver: "antigravity", used: 9000, size: 1048576 },
    { driver: "acp", used: 2500, size: 10000 },
  ])("uses $driver usage_update and the delivered instructions", ({ used, size }) =>
    Effect.gen(function* () {
      const [event] = parseSessionUpdateEvent({
        sessionId: "root",
        update: { sessionUpdate: "usage_update", used, size },
      }).events;
      if (event?._tag !== "UsageUpdated") return assert.fail("missing usage update");
      const live = services(
        { getModelContextWindow: () => 42, contextInstructions: (id) => id },
        event.usage,
        new Map([["task_status", 30]]),
      );
      const result = yield* readContextBreakdown(live.services, threadId);
      assert.strictEqual(result.maxTokens, size);
      assert.strictEqual(result.mcpTools[0]?.name, "task_status");
      assert.deepStrictEqual(
        result.categories.map((row) => row.tokens),
        [1, 30, used - 31, size - used],
      );
    }),
  );

  it.effect("uses the catalog when the window is absent without fabricating usage", () =>
    Effect.gen(function* () {
      const runtime = { getModelContextWindow: () => 8000 };
      const onlyWindow = yield* readContextBreakdown(services(runtime).services, threadId);
      assert.strictEqual(onlyWindow.usageUnknown, true);
      assert.deepStrictEqual(onlyWindow.categories, []);
      const partial = yield* readContextBreakdown(
        services(runtime, { usedTokens: 3000 }).services,
        threadId,
      );
      assert.strictEqual(partial.categories.at(-1)?.tokens, 5000);
    }),
  );
  it.effect("asks the session the thread is running on now", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const { services: live } = services({
        contextBreakdown: ({ providerThread }) =>
          Effect.sync(() => {
            asked.push(providerThread.id);
            return breakdown;
          }),
      });
      assert.deepStrictEqual(yield* readContextBreakdown(live, threadId), breakdown);
      assert.deepStrictEqual(asked, [active]);
    }),
  );

  it.effect("says why when there is nothing to ask", () =>
    Effect.gen(function* () {
      const reason = (runtime: Parameters<typeof services>[0]) =>
        readContextBreakdown(services(runtime).services, threadId).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      assert.strictEqual(yield* reason(null), "session-stopped");
      assert.strictEqual(yield* reason({}), "provider-unsupported");
    }),
  );
});

describe("claudeContextBreakdown", () => {
  it("keeps Claude's rows, drops empty ones, and marks unloaded tools deferred", () => {
    const result = claudeContextBreakdown({
      categories: [
        { id: "mcp_tools", name: "MCP tools", tokens: 38_200, color: "blue", kind: "used" },
        { name: "Custom agents", tokens: 0, color: "x", kind: "used" },
        { id: "free_space", name: "Free space", tokens: 296_100, color: "x", kind: "free" },
      ],
      totalTokens: 70_600,
      maxTokens: 400_000,
      rawMaxTokens: 400_000,
      percentage: 18,
      gridRows: [],
      model: "claude-opus-5-5",
      memoryFiles: [],
      mcpTools: [
        { name: "mcp__t3__read", serverName: "t3", tokens: 900, isLoaded: true },
        { name: "mcp__t3__write", serverName: "t3", tokens: 700, isLoaded: false },
      ],
      agents: [],
    } as never);
    assert.deepStrictEqual(result, {
      totalTokens: 70_600,
      maxTokens: 400_000,
      categories: [
        { id: "mcp_tools", name: "MCP tools", tokens: 38_200, kind: "used" },
        { id: "free_space", name: "Free space", tokens: 296_100, kind: "free" },
      ],
      mcpTools: [
        { name: "mcp__t3__read", server: "t3", tokens: 900, deferred: false },
        { name: "mcp__t3__write", server: "t3", tokens: 700, deferred: true },
      ],
    });
  });
});
