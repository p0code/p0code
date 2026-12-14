import { estimatedContextRows } from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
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
      return "bg-muted-foreground/15";
    case "deferred":
      return "bg-muted-foreground/20";
  }
}

interface BreakdownRow {
  readonly category: ContextBreakdownCategory;
  readonly color: string;
}

/** Rows in the order a reader scans them: what is used, then the reserve and free space, then what sits outside. */
function rowsOf(data: ContextBreakdownData): ReadonlyArray<BreakdownRow> {
  const order = { used: 0, buffer: 1, free: 2, deferred: 3 } as const;
  let used = 0;
  return data.categories
    .map((category) => ({
      category,
      color: colorOf(category, category.kind === "used" ? used++ : 0),
    }))
    .toSorted((a, b) => order[a.category.kind] - order[b.category.kind]);
}

/** Asks the agent what fills the thread's context. Counting costs it a round of token counts. */
export function useContextBreakdown(
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
  usage?: ContextWindowSnapshot | null | undefined,
) {
  const query = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.threadContextBreakdown({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        }),
  );
  const data = query.data;
  if (!usage || !data?.estimated) return query;
  const instructions = data.categories.find((row) => row.id === "p0code_instructions");
  return {
    ...query,
    data: estimatedContextRows(
      usage.usedTokens,
      usage.maxTokens ?? data.maxTokens,
      instructions?.tokens ?? data.omittedInstructionTokens ?? 0,
      data.omittedTools ?? data.mcpTools,
    ),
  };
}

/**
 * What fills the thread's context window, as the agent counts it. Counting costs the agent a
 * round of token counts, so it is only asked once the reader opens the breakdown.
 */
export function ThreadDetailsContextBreakdown({
  environmentId,
  threadId,
  compact = false,
  usage,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly compact?: boolean;
  readonly usage?: ContextWindowSnapshot | null;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-breakdown-heading"
      title={gt`What fills the context`}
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
          {gt`What fills the context`}
          <ChevronDownIcon className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
        {open ? (
          <BreakdownBody environmentId={environmentId} threadId={threadId} usage={usage} />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function BreakdownBody({
  usage,
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly usage: ContextWindowSnapshot | null | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [toolsOpen, setToolsOpen] = useState(false);
  const query = useContextBreakdown({ environmentId, threadId }, usage);
  const data = query.data;
  if (data === null) {
    return (
      <div className="px-2.5 py-1.5">
        <BreakdownPending error={query.error} />
      </div>
    );
  }
  const tools = data.mcpTools.toSorted((a, b) => b.tokens - a.tokens);
  return (
    <div className="flex flex-col gap-2 px-2.5 pt-1 pb-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">
          {data.usageUnknown || !data.maxTokens
            ? gt`Context window`
            : gt`${{ percent: formatBreakdownPercent(data.totalTokens, data, locale) }} used`}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {data.usageUnknown ? "?" : formatContextWindowTokens(data.totalTokens)} /{" "}
          {data.maxTokens ? formatContextWindowTokens(data.maxTokens) : "?"}
        </span>
      </div>
      <ContextBreakdownBar data={data} />
      <ContextBreakdownLegend data={data} />
      {tools.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((value) => !value)}
            className="flex w-full items-center justify-between gap-2 py-0.5 text-muted-foreground hover:text-foreground"
          >
            {gt`MCP tools (${{ count: tools.length }})`}
            <ChevronDownIcon
              className={cn("size-3.5 transition-transform", toolsOpen && "rotate-180")}
            />
          </button>
          {toolsOpen ? (
            <div className="mt-1 flex max-h-48 flex-col gap-1 overflow-y-auto">
              <ToolRows tools={tools.filter((tool) => !tool.deferred)} />
              {tools.some((tool) => tool.deferred) ? (
                <>
                  <span className="text-2xs text-muted-foreground/70">{gt`Loaded on demand`}</span>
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

/** A spinner while the agent counts, or why it could not. */
export function BreakdownPending({ error }: { readonly error: string | null }) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-2 text-muted-foreground">
      {error === null ? (
        <>
          <Spinner size="sm" />
          {gt`Counting…`}
        </>
      ) : (
        error
      )}
    </div>
  );
}

/** A share of the window, such as `22.1%`. */
export function formatBreakdownPercent(
  tokens: number,
  data: ContextBreakdownData,
  locale: string,
): string {
  return data.maxTokens > 0
    ? `${((tokens / data.maxTokens) * 100).toLocaleString(locale, { maximumFractionDigits: 1 })}%`
    : "";
}

/** One thin bar with a segment per used category and the compaction reserve; the rest is track. */
export function ContextBreakdownBar({ data }: { readonly data: ContextBreakdownData }) {
  if (!data.maxTokens || data.usageUnknown) return null;
  return (
    <div className="flex h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
      {rowsOf(data)
        .filter(({ category }) => category.kind === "used" || category.kind === "buffer")
        .map(({ category, color }) => (
          <div
            key={category.id ?? category.name}
            className={color}
            style={{ width: `${(category.tokens / Math.max(data.maxTokens, 1)) * 100}%` }}
          />
        ))}
    </div>
  );
}

/**
 * Each category with its color, tokens and share of the window, grouped as what is used, the
 * reserve and free space, then what sits outside the window and so has no share.
 */
export function ContextBreakdownLegend({ data }: { readonly data: ContextBreakdownData }) {
  const gt = useGT();
  const locale = useLocale();
  const rows = rowsOf(data);
  const labels: Record<string, string> = {
    messages: gt`Messages`,
    system_prompt: gt`System prompt`,
    p0code_instructions: gt`p0code instructions`,
    mcp_tools: gt`MCP tools`,
    free_space: gt`Free space`,
  };
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1">
      {rows.map(({ category, color }, index) => {
        const previous = rows[index - 1]?.category.kind;
        const startsGroup =
          previous !== undefined &&
          previous !== category.kind &&
          !(previous === "buffer" && category.kind === "free");
        return (
          <div
            key={category.id ?? category.name}
            className={cn("contents", startsGroup && "*:mt-2")}
          >
            <span className={cn("size-2 rounded-xs", color)} />
            <span
              className={cn(
                "min-w-0 truncate",
                category.kind === "used" ? "text-foreground/85" : "text-muted-foreground",
              )}
            >
              {(category.id && labels[category.id]) || category.name}
            </span>
            <span className="text-right tabular-nums text-muted-foreground">
              {category.estimated ? <EstimateMark /> : null}
              {formatContextWindowTokens(category.tokens)}
            </span>
            <span className="w-11 text-right tabular-nums text-foreground/85">
              {category.kind === "deferred" ? (
                // Loaded on demand, so it takes no share of the window yet.
                <span data-context-breakdown-no-share>
                  <span
                    aria-hidden
                    className="inline-block h-px w-2.5 bg-muted-foreground align-middle"
                  />
                  <span className="sr-only">{gt`Not in the window`}</span>
                </span>
              ) : (
                formatBreakdownPercent(category.tokens, data, locale)
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function EstimateMark() {
  const gt = useGT();
  return (
    <span role="img" aria-label={gt`Estimated`}>
      ≈
    </span>
  );
}

export function ToolRows({ tools }: { readonly tools: ReadonlyArray<ContextBreakdownTool> }) {
  if (tools.length === 0) return null;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-0.5">
      {tools.map((tool) => (
        <div key={tool.name} className="contents">
          <span className="min-w-0 truncate text-muted-foreground">{tool.name}</span>
          <span className="text-right tabular-nums text-muted-foreground">
            {tool.estimated ? <EstimateMark /> : null}
            {formatContextWindowTokens(tool.tokens)}
          </span>
        </div>
      ))}
    </div>
  );
}
