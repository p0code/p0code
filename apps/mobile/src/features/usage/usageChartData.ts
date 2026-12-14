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

export function usesWeeklyBars(dayCount: number): boolean {
  return dayCount > MAX_DAILY_COLUMNS;
}

export function buildChartDays(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
): readonly UsageChartDay[] {
  const byDay = new Map(daily.map((totals) => [totals.day, totals]));
  const size = usesWeeklyBars(days.length) ? DAYS_PER_WEEK : 1;
  const columns: UsageChartDay[] = [];
  // Weeks start at the oldest day, so only the newest bar, the week still running, is partial.
  for (let start = 0; start < days.length; start += size) {
    const group = days.slice(start, start + size);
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
  return columns;
}
