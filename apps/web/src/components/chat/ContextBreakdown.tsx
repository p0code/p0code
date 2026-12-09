import type {
  ContextBreakdown as ContextBreakdownData,
  ContextBreakdownCategory,
  ContextBreakdownTool,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Spinner } from "../ui/spinner";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const USED_COLORS = [
  "bg-blue-500",
  "bg-orange-500",
  "bg-emerald-500",
  "bg-amber-500",
  "bg-violet-500",
  "bg-pink-500",
  "bg-cyan-500",
  "bg-lime-500",
];

function colorOf(category: ContextBreakdownCategory, usedIndex: number): string {
  switch (category.kind) {
    case "used":
      return USED_COLORS[usedIndex % USED_COLORS.length] ?? "bg-blue-500";
    case "buffer":
      return "bg-muted-foreground/45";
    case "free":
      return "bg-muted";
    case "deferred":
      return "bg-muted-foreground/20";
  }
}

/** Rows in the order a reader scans them: what is used, then the reserve and free space, then what sits outside. */
function rowsOf(data: ContextBreakdownData) {
  const order = { used: 0, buffer: 1, free: 2, deferred: 3 } as const;
  let used = 0;
  return data.categories
    .map((category) => ({
      category,
      color: colorOf(category, category.kind === "used" ? used++ : 0),
    }))
    .toSorted((a, b) => order[a.category.kind] - order[b.category.kind]);
}

/**
 * What fills the thread's context window, as the agent counts it. Counting costs the agent a
 * round of token counts, so it is only asked once the reader opens the breakdown.
 */
export function ThreadDetailsContextBreakdown({
  environmentId,
  threadId,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-breakdown-heading"
      title={gt("What fills the context")}
      showHeading={false}
      compact={compact}
    >
      <div className="text-xs">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {gt("What fills the context")}
          <ChevronDownIcon className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
        {open ? <BreakdownBody environmentId={environmentId} threadId={threadId} /> : null}
      </div>
    </ThreadDetailsSection>
  );
}

function BreakdownBody({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [toolsOpen, setToolsOpen] = useState(false);
  const query = useEnvironmentQuery(
    serverEnvironment.threadContextBreakdown({ environmentId, input: { threadId } }),
  );
  const data = query.data;
  if (data === null) {
    return (
      <div className="flex items-center gap-2 px-2.5 py-1.5 text-muted-foreground">
        {query.error === null ? (
          <>
            <Spinner size="sm" />
            {gt("Counting…")}
          </>
        ) : (
          query.error
        )}
      </div>
    );
  }
  const rows = rowsOf(data);
  const percentOf = (tokens: number) =>
    data.maxTokens > 0
      ? `${((tokens / data.maxTokens) * 100).toLocaleString(locale, { maximumFractionDigits: 1 })}%`
      : "";
  const tools = data.mcpTools.toSorted((a, b) => b.tokens - a.tokens);
  return (
    <div className="flex flex-col gap-2 px-2.5 pt-1 pb-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">
          {gt("{percent} used", { percent: percentOf(data.totalTokens) })}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {formatContextWindowTokens(data.totalTokens)} /{" "}
          {formatContextWindowTokens(data.maxTokens)}
        </span>
      </div>
      <div className="flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        {rows
          .filter(({ category }) => category.kind === "used" || category.kind === "buffer")
          .map(({ category, color }) => (
            <div
              key={category.id ?? category.name}
              className={color}
              style={{ width: `${(category.tokens / Math.max(data.maxTokens, 1)) * 100}%` }}
            />
          ))}
      </div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1">
        {rows.map(({ category, color }) => (
          <div key={category.id ?? category.name} className="contents">
            <span className={cn("size-2 rounded-xs", color)} />
            <span
              className={cn(
                "min-w-0 truncate",
                category.kind === "used" ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {category.name}
            </span>
            <span className="text-right tabular-nums text-muted-foreground">
              {formatContextWindowTokens(category.tokens)}
            </span>
            <span className="w-11 text-right tabular-nums text-muted-foreground">
              {category.kind === "deferred" ? "" : percentOf(category.tokens)}
            </span>
          </div>
        ))}
      </div>
      {tools.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((value) => !value)}
            className="flex w-full items-center justify-between gap-2 py-0.5 text-muted-foreground hover:text-foreground"
          >
            {gt("MCP tools ({count})", { count: tools.length })}
            <ChevronDownIcon
              className={cn("size-3.5 transition-transform", toolsOpen && "rotate-180")}
            />
          </button>
          {toolsOpen ? (
            <div className="mt-1 flex max-h-48 flex-col gap-1 overflow-y-auto">
              <ToolRows tools={tools.filter((tool) => !tool.deferred)} />
              {tools.some((tool) => tool.deferred) ? (
                <>
                  <span className="text-2xs text-muted-foreground/70">
                    {gt("Loaded on demand")}
                  </span>
                  <ToolRows tools={tools.filter((tool) => tool.deferred)} />
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ToolRows({ tools }: { readonly tools: ReadonlyArray<ContextBreakdownTool> }) {
  if (tools.length === 0) return null;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-0.5">
      {tools.map((tool) => (
        <div key={tool.name} className="contents">
          <span className="min-w-0 truncate text-muted-foreground">{tool.name}</span>
          <span className="text-right tabular-nums text-muted-foreground">
            {formatContextWindowTokens(tool.tokens)}
          </span>
        </div>
      ))}
    </div>
  );
}
