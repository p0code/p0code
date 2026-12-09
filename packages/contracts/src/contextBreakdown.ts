import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/**
 * What fills a thread's context window, row by row, as the agent itself counts it (Claude's
 * `/context`). Agents without such a report leave it unsupported.
 */
export const ContextBreakdownCategory = Schema.Struct({
  /** A stable row id when the agent gives one, such as `mcp_tools` or `free_space`. */
  id: Schema.optional(Schema.String),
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
  /** Loaded on demand, so it costs nothing until the agent asks for it. */
  deferred: Schema.Boolean,
});
export type ContextBreakdownTool = typeof ContextBreakdownTool.Type;

export const ContextBreakdown = Schema.Struct({
  totalTokens: Schema.Number,
  maxTokens: Schema.Number,
  categories: Schema.Array(ContextBreakdownCategory),
  mcpTools: Schema.Array(ContextBreakdownTool),
});
export type ContextBreakdown = typeof ContextBreakdown.Type;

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
        return "This thread's agent does not report what fills its context.";
      case "session-stopped":
        return "The thread's agent is not running. Send a message to see its context.";
      case "request-failed":
        return "Could not read the agent's context.";
    }
  }
}
