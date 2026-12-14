import { enumerateDays, makeWindow } from "@t3tools/shared/usageFormat";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { expect, it, vi } from "vite-plus/test";

import { buildChartDays, usesWeeklyBars } from "./usageChartData";

// The provider list sits beside a hook whose module loads React Native.
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({}));

const totals = (day: string, costUsd: number): DailyTotals => ({
  day,
  costUsd,
  totalTokens: costUsd * 10,
  byProvider: new Map([["claude", { costUsd, totalTokens: costUsd * 10 }]]),
});

it("keeps one bar per day up to 90 days and one per week beyond", () => {
  // Local noon, so the window's days do not depend on the machine's time zone.
  const now = new Date(2026, 11, 14, 12);
  const quarter = makeWindow(90, now);
  expect(
    buildChartDays(enumerateDays(quarter.sinceDay, quarter.untilDay), [], "cost"),
  ).toHaveLength(90);

  const year = makeWindow(365, now);
  const days = enumerateDays(year.sinceDay, year.untilDay);
  const daily = [totals(days[0]!, 1), totals(days[6]!, 2), totals(year.untilDay, 4)];
  const columns = buildChartDays(days, daily, "cost");

  expect(usesWeeklyBars(days.length)).toBe(true);
  expect(columns).toHaveLength(53);
  expect(columns[0]).toMatchObject({ day: "2025-12-15", total: 3 });
  expect(columns.at(-1)).toMatchObject({ day: "2026-12-14", total: 4 });
  expect(columns.reduce((sum, column) => sum + column.total, 0)).toBe(7);
});
