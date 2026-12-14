import type { ContextBreakdown, ContextBreakdownCategory } from "@t3tools/contracts";
import { estimateTextTokens } from "@t3tools/provider-core/server/handoffBudget";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import { contextWindowOverride } from "@t3tools/shared/modelFamily";
import { ServerSettingsService } from "../serverSettings.ts";
import { activeContextUsageForProjection } from "./ProjectionStore.ts";
import { ContextBreakdownError, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProviderSessionManager from "./ProviderSessionManager.ts";
import type * as ThreadManagementService from "./ThreadManagementService.ts";

export function estimateContextBreakdown(input: {
  readonly usedTokens?: number | undefined;
  readonly maxTokens?: number | null | undefined;
  readonly instructions?: string | undefined;
  readonly tools?: ReadonlyMap<string, number> | undefined;
}): ContextBreakdown | undefined {
  const maxTokens = Math.max(0, input.maxTokens ?? 0);
  const totalTokens = input.usedTokens;
  if (totalTokens === undefined && !maxTokens) return undefined;
  const categories: ContextBreakdownCategory[] = [];
  let remaining = totalTokens;
  const add = (id: string, name: string, tokens: number) => {
    if (!tokens || (remaining !== undefined && tokens > remaining)) return false;
    categories.push({ id, name, tokens, kind: "used", estimated: true });
    if (remaining !== undefined) remaining -= tokens;
    return true;
  };
  if (input.instructions)
    add("system_prompt", "System prompt", estimateTextTokens(input.instructions));
  const tools = Array.from(input.tools ?? [], ([name, tokens]) => ({
    name,
    server: "t3-code",
    tokens,
    deferred: false,
    estimated: true,
  }));
  const includeTools = add(
    "mcp_tools",
    "MCP tools",
    tools.reduce((sum, tool) => sum + tool.tokens, 0),
  );
  if (remaining !== undefined) add("messages", "Messages", remaining);
  if (maxTokens && totalTokens !== undefined) {
    categories.push({
      id: "free_space",
      name: "Free space",
      kind: "free",
      tokens: Math.max(0, maxTokens - totalTokens),
    });
  }
  return {
    totalTokens: totalTokens ?? 0,
    ...(totalTokens === undefined ? { usageUnknown: true } : {}),
    maxTokens,
    categories,
    mcpTools: includeTools ? tools : [],
  };
}

/** What fills the context of the agent session a thread is running on right now. */
export const readContextBreakdown = Effect.fn("readContextBreakdown")(function* (
  services: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly providerSessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  },
  threadId: ThreadId,
) {
  const fail = (reason: ContextBreakdownError["reason"], cause?: unknown) =>
    new ContextBreakdownError({ threadId, reason, ...(cause === undefined ? {} : { cause }) });
  const records = yield* services.threadManagement
    .getThreadRecords(threadId, ["providerThreads"])
    .pipe(Effect.mapError((cause) => fail("request-failed", cause)));
  const providerThread = records.providerThreads.find(
    (candidate) => candidate.id === records.thread.activeProviderThreadId,
  );
  const runtime =
    providerThread?.providerSessionId == null
      ? undefined
      : Option.getOrUndefined(
          yield* services.providerSessions
            .get(providerThread.providerSessionId)
            .pipe(Effect.mapError((cause) => fail("request-failed", cause))),
        );
  if (!runtime?.contextBreakdown || !providerThread) {
    const latest = yield* services.threadManagement
      .getThreadRecords(threadId, ["providerTurns", "turnItems"], {
        providerTurnThreadIds: providerThread ? [providerThread.id] : [],
        latestProviderTurnUsageOnly: true,
        turnItemTypes: ["compaction"],
      })
      .pipe(Effect.mapError((cause) => fail("request-failed", cause)));
    const usage = activeContextUsageForProjection({ ...records, ...latest });
    const selection = records.thread.modelSelection;
    let maxTokens =
      usage?.maxTokens ??
      runtime?.getModelContextWindow?.(selection, records.thread.worktreePath ?? undefined);
    if (!maxTokens) {
      const settings = yield* Effect.serviceOption(ServerSettingsService);
      if (Option.isSome(settings))
        maxTokens = yield* settings.value.getSettings.pipe(
          Effect.map((value) => contextWindowOverride(value.modelContextWindows, selection.model)),
          Effect.orElseSucceed(() => undefined),
        );
    }
    const sessions = yield* Effect.serviceOption(McpProviderSessions);
    const session =
      runtime && Option.isSome(sessions) ? yield* sessions.value.read(threadId) : undefined;
    const nativeId = providerThread?.nativeThreadRef?.nativeId;
    const result = estimateContextBreakdown({
      usedTokens: usage?.usedTokens,
      maxTokens,
      instructions: nativeId ? runtime?.contextInstructions?.(nativeId) : undefined,
      tools:
        session?.providerInstanceId === providerThread?.providerInstanceId
          ? session?.listedToolTokens
          : undefined,
    });
    if (result) return result;
    return yield* fail(runtime ? "provider-unsupported" : "session-stopped");
  }
  return yield* runtime
    .contextBreakdown({ providerThread })
    .pipe(
      Effect.mapError((cause) =>
        fail(
          cause._tag === "ProviderAdapterSessionStoppedError"
            ? "session-stopped"
            : "request-failed",
          cause,
        ),
      ),
    );
});
