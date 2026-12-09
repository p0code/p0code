import {
  type ContextBreakdown,
  type OrchestrationV2ProviderThread,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { claudeContextBreakdown } from "./Adapters/ClaudeAdapterV2.ts";
import { readContextBreakdown } from "./contextBreakdown.ts";

const threadId = ThreadId.make("thread-1");
const active = ProviderThreadId.make("provider-thread-active");
const sessionId = ProviderSessionId.make("session-1");

const breakdown: ContextBreakdown = {
  totalTokens: 70_600,
  maxTokens: 400_000,
  categories: [{ id: "messages", name: "Messages", tokens: 4_500, kind: "used" }],
  mcpTools: [],
};

const services = (runtime: Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime> | null) => {
  return {
    services: {
      threadManagement: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { activeProviderThreadId: active },
            providerThreads: [
              { id: ProviderThreadId.make("provider-thread-old"), providerSessionId: null },
              { id: active, providerSessionId: sessionId },
            ] as ReadonlyArray<Partial<OrchestrationV2ProviderThread>>,
          }),
      },
      providerSessions: {
        get: () => Effect.succeed(runtime === null ? Option.none() : Option.some(runtime)),
      },
    } as never,
  };
};

describe("readContextBreakdown", () => {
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
