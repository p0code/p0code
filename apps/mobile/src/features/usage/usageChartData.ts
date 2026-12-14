import type { UsageProviderKind } from "@t3tools/contracts";
import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { PROVIDER_ORDER } from "./usageProviders";

export type UsageChartMetric = "cost" | "tokens";

export interface UsageChartDay {
  readonly day: string;
  readonly values: readonly { readonly provider: UsageProviderKind; readonly value: number }[];
  readonly total: number;
}

// One bar per day stops fitting a phone past 90 days; longer windows get one bar per week.
const MAX_DAILY_COLUMNS = 90;
const DAYS_PER_WEEK = 7;

export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  const size = days.length > MAX_DAILY_COLUMNS ? DAYS_PER_WEEK : 1;
  const columns: UsageChartDay[] = [];
  // Group from the newest day so the last bar always ends today.
  for (let end = days.length; end > 0; end -= size) {
    const group = days.slice(Math.max(0, end - size), end);
    const values = PROVIDER_ORDER.map((provider) => {
      let value = 0;
      for (const day of group) {
        const entry = byDay.get(day)?.byProvider.get(provider);
        if (entry !== undefined) value += metric === "cost" ? entry.costUsd : entry.totalTokens;
      }
      return { provider, value };
    });
    columns.push({
      day: group[0] ?? "",
      values,
      total: values.reduce((sum, entry) => sum + entry.value, 0),
    });
  }
  return columns.reverse();
}
