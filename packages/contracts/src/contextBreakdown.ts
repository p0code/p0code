import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/**
 * Native context reports take precedence. Otherwise the current meter is split
 * into estimated categories using the inputs known to the provider session.
 */
export const ContextBreakdownCategory = Schema.Struct({
  /** A stable row id when the agent gives one, such as `mcp_tools` or `free_space`. */
  id: Schema.optional(Schema.String),
  estimated: Schema.optional(Schema.Boolean),
  name: Schema.String,
  tokens: Schema.Number,
  /** `used` fills the window, `free` is left, `buffer` is the compaction reserve, `deferred` sits outside it. */
  kind: Schema.Literals(["used", "free", "buffer", "deferred"]),
});
export type ContextBreakdownCategory = typeof ContextBreakdownCategory.Type;

export const ContextBreakdownTool = Schema.Struct({
  name: Schema.String,
  server: Schema.String,
  tokens: Schema.Number,
  estimated: Schema.optional(Schema.Boolean),
  /** Loaded on demand, so it costs nothing until the agent asks for it. */
  deferred: Schema.Boolean,
});
export type ContextBreakdownTool = typeof ContextBreakdownTool.Type;

export const ContextBreakdown = Schema.Struct({
  estimated: Schema.optional(Schema.Boolean),
  /** Estimates too large for the current count can fit once the live meter advances. */
  omittedInstructionTokens: Schema.optional(Schema.Number),
  omittedTools: Schema.optional(Schema.Array(ContextBreakdownTool)),
  /** Zero placeholders keep older readers compatible when only one count is known. */
  usageUnknown: Schema.optional(Schema.Boolean),
  totalTokens: Schema.Number,
  /** Zero when the window is unknown. */
  maxTokens: Schema.Number,
  categories: Schema.Array(ContextBreakdownCategory),
  mcpTools: Schema.Array(ContextBreakdownTool),
});
export type ContextBreakdown = typeof ContextBreakdown.Type;

/** Keep estimated rows in sync with live usage without recounting the agent's inputs. */
export function estimatedContextRows(
  totalTokens: number | undefined,
  maxTokens: number,
  instructionTokens: number,
  tools: ReadonlyArray<ContextBreakdownTool>,
): ContextBreakdown {
  const categories: ContextBreakdownCategory[] = [];
  let remaining = totalTokens;
  const add = (id: string, name: string, tokens: number) => {
    if (!tokens || (remaining !== undefined && tokens > remaining)) return false;
    categories.push({ id, name, tokens, kind: "used", estimated: true });
    if (remaining !== undefined) remaining -= tokens;
    return true;
  };
  const includeInstructions = add("p0code_instructions", "p0code instructions", instructionTokens);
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
    estimated: true,
    ...(!includeInstructions && instructionTokens > 0
      ? { omittedInstructionTokens: instructionTokens }
      : {}),
    ...(!includeTools && tools.length > 0 ? { omittedTools: tools } : {}),
    totalTokens: totalTokens ?? 0,
    ...(totalTokens === undefined ? { usageUnknown: true } : {}),
    maxTokens,
    categories,
    mcpTools: includeTools ? tools : [],
  };
}

export const ContextBreakdownInput = Schema.Struct({ threadId: ThreadId });
export type ContextBreakdownInput = typeof ContextBreakdownInput.Type;

export const ContextBreakdownErrorReason = Schema.Literals([
  "provider-unsupported",
  "session-stopped",
  "request-failed",
]);

export class ContextBreakdownError extends Schema.TaggedError<ContextBreakdownError>()(
  "ContextBreakdownError",
  {
    threadId: ThreadId,
    reason: ContextBreakdownErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "provider-unsupported":
        return "Neither context usage nor a context window is available for this model.";
      case "session-stopped":
        return "The thread's agent is not running. Send a message to see its context.";
      case "request-failed":
        return "Could not read the agent's context.";
    }
  }
}
