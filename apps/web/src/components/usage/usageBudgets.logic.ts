import { UsageDay, type UsageDetails, type UsageDetailsRow } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const BudgetSchema = Schema.Struct({
  target: Schema.String,
  period: Schema.Literals(["day", "week"]),
  unit: Schema.Literals(["usd", "tokens"]),
  amount: Schema.Number.check(
    Schema.isBetween({ minimum: 0.01, maximum: Number.MAX_SAFE_INTEGER }),
  ),
});
export type UsageBudget = typeof BudgetSchema.Type;
export const BudgetsSchema = Schema.Array(BudgetSchema);

export function sameBudget(a: UsageBudget, b: UsageBudget) {
  return a.target === b.target && a.period === b.period && a.unit === b.unit;
}

export function startOfBudgetWeek(today: UsageDay): UsageDay {
  const date = new Date(today + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return UsageDay.make(date.toISOString().slice(0, 10));
}

export const PAGE_SIZE = 100;

// Usage details are paged *before* profile filtering. Never use the server's unfiltered totals
// for a budget. Reject changing snapshots instead of counting a row twice across pages.
export function combineBudgetPages(pages: readonly UsageDetails[]): UsageDetailsRow[] | null {
  const first = pages[0];
  if (!first) return null;
  const rows: UsageDetailsRow[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    if (page.totalRows !== first.totalRows || page.totals.records !== first.totals.records)
      return null;
    for (const row of page.rows) {
      const key = JSON.stringify([row.day, row.threadId, row.provider, row.account, row.model]);
      if (seen.has(key)) return null;
      seen.add(key);
      rows.push(row);
    }
  }
  return rows.length === first.totalRows ? rows : null;
}

export function budgetUsage(
  budget: UsageBudget,
  visibleRows: readonly UsageDetailsRow[],
  today: UsageDay,
) {
  const since = budget.period === "day" ? today : startOfBudgetWeek(today);
  let used = 0;
  let recorded = false;
  let unpriced = false;
  for (const row of visibleRows) {
    if (row.day < since || row.day > today) continue;
    if (
      budget.target !== "profile" &&
      budget.target !== "bot:" + row.threadId &&
      budget.target !== "account:" + row.account
    )
      continue;
    if (budget.unit === "tokens" || row.records > row.unpricedRecords) recorded = true;
    if (budget.unit === "usd") {
      used += row.costUsd;
      if (row.unpricedRecords > 0) unpriced = true;
    } else {
      // Output includes reasoning tokens.
      used +=
        row.uncachedInputTokens +
        row.cachedInputTokens +
        row.cacheCreationTokens +
        row.outputTokens;
    }
  }
  return { used: recorded ? used : null, unpriced, reached: used >= budget.amount };
}
