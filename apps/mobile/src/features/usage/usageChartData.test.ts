import { enumerateDays, makeWindow } from "@t3tools/shared/usageFormat";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { expect, it, vi } from "vite-plus/test";

import { buildChartDays } from "./usageChartData";

// The provider list sits beside a hook whose module loads React Native.
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({}));

const totals = (day: string, costUsd: number): DailyTotals => ({
  day,
  costUsd,
  totalTokens: costUsd * 10,
  byProvider: new Map([["claude", { costUsd, totalTokens: costUsd * 10 }]]),
});

it("keeps one bar per day up to 90 days and one per week beyond, ending today", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const quarter = makeWindow(90, now);
  expect(
    buildChartDays(enumerateDays(quarter.sinceDay, quarter.untilDay), [], "cost"),
  ).toHaveLength(90);

  const year = makeWindow(365, now);
  const days = enumerateDays(year.sinceDay, year.untilDay);
  const daily = [totals(days[0]!, 1), totals("2026-12-08", 2), totals(year.untilDay, 4)];
  const columns = buildChartDays(days, daily, "cost");

  expect(columns).toHaveLength(53);
  expect(columns.at(-1)).toMatchObject({ day: "2026-12-08", total: 6 });
  expect(columns[0]).toMatchObject({ day: days[0], total: 1 });
  expect(columns.reduce((sum, column) => sum + column.total, 0)).toBe(7);
});
