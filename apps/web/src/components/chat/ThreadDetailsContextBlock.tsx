import type { ContextBreakdownTool } from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { contextWindowDisplay } from "@t3tools/shared/usageLimits";
import { formatUsagePercent } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import {
  BreakdownPending,
  ContextBreakdownBar,
  ContextBreakdownLegend,
  ToolRows,
  useContextBreakdown,
} from "./ContextBreakdown";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import type { ThreadDetailsCostTarget } from "./ThreadDetailsUsage";

/**
 * The thread's context window as a collapsible block: how full it is, and once opened, what fills
 * it. The legend can include estimates when the agent only reports totals.
 */
export function ThreadDetailsContextBlock({
  usage,
  breakdownTarget,
}: {
  readonly usage: ContextWindowSnapshot;
  /** Null when the thread's agent cannot say what fills its context. */
  readonly breakdownTarget: ThreadDetailsCostTarget | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();
  const usageDisplayMode = useClientSettings((settings) => settings.usageDisplayMode);
  const [open, setOpen] = useState(false);
  // Counting costs the agent a round of token counts, so it waits until the block is opened.
  const query = useContextBreakdown(open ? breakdownTarget : null, usage);
  const breakdown = open ? query.data : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const expandable = breakdownTarget !== null || (threshold !== null && threshold > 0);

  // The agent's own count, once there, so the summary agrees with the legend under it.
  const metrics = contextWindowDisplay(
    breakdown && !breakdown.usageUnknown
      ? { usedTokens: breakdown.totalTokens, maxTokens: breakdown.maxTokens }
      : { usedTokens: usage.usedTokens, maxTokens: usage.maxTokens },
    usageDisplayMode,
  );
  const used = metrics.usedPercent;
  const tone = used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null;
  const usedTokens = formatContextWindowTokens(metrics.usedTokens, formattingLocale);
  const tools = breakdown?.mcpTools.toSorted((a, b) => b.tokens - a.tokens) ?? [];

  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="flex flex-col gap-1.5 px-2.5 text-xs">
        {expandable ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="-mx-1 flex h-6 items-center gap-1 self-start rounded-md px-1 font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {gt({ context: "context window block heading" })`Context`}
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", !open && "-rotate-90")}
            />
          </button>
        ) : (
          <span className="flex h-6 items-center font-medium text-muted-foreground">
            {gt({ context: "context window block heading" })`Context`}
          </span>
        )}

        <div className="flex items-baseline justify-between gap-2">
          <span
            className={cn(
              "font-medium whitespace-nowrap tabular-nums",
              tone === "error"
                ? "text-error-foreground"
                : tone === "warning"
                  ? "text-warning-foreground"
                  : "text-foreground",
            )}
          >
            {metrics.fillPercent !== null
              ? formatUsagePercent(metrics.fillPercent, usageDisplayMode, m)
              : gt`${{ usedTokens }} tokens used`}
          </span>
          {metrics.maxTokens !== null ? (
            <span className="truncate tabular-nums text-muted-foreground">
              {usedTokens} / {formatContextWindowTokens(metrics.maxTokens, formattingLocale)}
            </span>
          ) : null}
        </div>

        {breakdown ? (
          <ContextBreakdownBar data={breakdown} />
        ) : used !== null ? (
          <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div
              className={cn(
                "h-full rounded-full",
                tone === "error"
                  ? "bg-error"
                  : tone === "warning"
                    ? "bg-warning"
                    : "bg-muted-foreground",
              )}
              style={{ width: `${used}%` }}
            />
          </div>
        ) : null}

        {open ? (
          // The card scrolls this part rather than hiding other blocks to make room for it.
          <div data-thread-details-context-breakdown className="flex flex-col gap-1.5 pt-1">
            {breakdownTarget === null ? null : breakdown ? (
              <>
                <ContextBreakdownLegend data={breakdown} />
                {tools.length > 0 ? (
                  <div className="mt-1 flex flex-col">
                    <ToolGroup label={gt`MCP tools`} tools={tools.filter((t) => !t.deferred)} />
                    <ToolGroup
                      label={gt`MCP tools (deferred)`}
                      tools={tools.filter((t) => t.deferred)}
                    />
                  </div>
                ) : null}
              </>
            ) : (
              <BreakdownPending error={query.error} />
            )}
            {threshold !== null && threshold > 0 ? (
              <span className="pt-1 text-muted-foreground">
                {formatContextWindowCompactionMessage(threshold, m)}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/** A count of tools that opens to each one's tokens. */
function ToolGroup({
  label,
  tools,
}: {
  readonly label: string;
  readonly tools: ReadonlyArray<ContextBreakdownTool>;
}) {
  const [open, setOpen] = useState(false);
  if (tools.length === 0) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-6 w-full items-center gap-1.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate text-start">{label}</span>
        <span className="tabular-nums">{tools.length}</span>
      </button>
      {open ? (
        <div className="max-h-48 overflow-y-auto ps-5 pb-1">
          <ToolRows tools={tools} />
        </div>
      ) : null}
    </div>
  );
}
