import { ProjectId, ThreadId, UsageDay, type UsageDetailsRow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  budgetUsage,
  combineBudgetPages,
  sameBudget,
  startOfBudgetWeek,
  type UsageBudget,
} from "./usageBudgets.logic";

const today = UsageDay.make("2027-01-03");
const budget: UsageBudget = { target: "profile", period: "week", unit: "tokens", amount: 100 };
const row: UsageDetailsRow = {
  day: today,
  threadId: ThreadId.make("helper"),
  title: "Bot",
  projectId: ProjectId.make("sample"),
  project: "Sample",
  provider: "codex",
  account: "personal",
  model: "test",
  uncachedInputTokens: 10,
  cachedInputTokens: 20,
  cacheCreationTokens: 30,
  outputTokens: 40,
  reasoningTokens: 5,
  records: 1,
  costUsd: 0.25,
  unpricedRecords: 0,
};

describe("recorded chat budgets", () => {
  it("uses UTC Monday boundaries across a year change and never adds reasoning twice", () => {
    const monday = UsageDay.make("2026-12-28");
    expect(startOfBudgetWeek(today)).toBe(monday);
    expect(startOfBudgetWeek(monday)).toBe(monday);
    const rows = [
      row,
      { ...row, day: monday },
      { ...row, day: UsageDay.make("2026-12-27") },
      { ...row, day: UsageDay.make("2027-01-04") },
    ];
    expect(budgetUsage(budget, rows, today)).toMatchObject({ used: 200, reached: true });
    expect(budgetUsage({ ...budget, period: "day" }, rows, today)).toMatchObject({
      used: 100,
      reached: true,
    });
  });
  it("matches instance and bot ids exactly, without conflating them or including other chats", () => {
    const rows = [
      row,
      { ...row, threadId: ThreadId.make("personal"), account: "personal-2", outputTokens: 999 },
    ];
    expect(budgetUsage({ ...budget, target: "account:personal" }, rows, today).used).toBe(100);
    expect(budgetUsage({ ...budget, target: "bot:helper" }, rows, today).used).toBe(100);
    expect(budgetUsage({ ...budget, target: "account:codex" }, rows, today).used).toBeNull();
    expect(budgetUsage({ ...budget, target: "bot:personal" }, rows, today).used).toBe(1059);
  });
  it("flags unpriced estimates while preserving known spend and token counts", () => {
    const rows = [row, { ...row, costUsd: 0, unpricedRecords: 1 }];
    expect(budgetUsage({ ...budget, unit: "usd", amount: 0.2 }, rows, today)).toEqual({
      used: 0.25,
      reached: true,
      unpriced: true,
    });
    expect(budgetUsage(budget, rows, today)).toEqual({ used: 200, reached: true, unpriced: false });
    expect(budgetUsage(budget, [], today).used).toBeNull();
    expect(
      budgetUsage({ ...budget, unit: "usd" }, [{ ...row, costUsd: 0, unpricedRecords: 1 }], today),
    ).toEqual({ used: null, unpriced: true, reached: false });
  });
  it("rejects incomplete reports, duplicate rows and inconsistent snapshots", () => {
    const first = { rows: [row], totals: { ...row, records: 2 }, totalRows: 2 };
    const next = { ...first, rows: [{ ...row, model: "other" }] };
    expect(combineBudgetPages([first, next])).toEqual([...first.rows, ...next.rows]);
    expect(combineBudgetPages([first, first])).toBeNull();
    expect(combineBudgetPages([first])).toBeNull();
    expect(combineBudgetPages([first, { ...next, totalRows: 3 }])).toBeNull();
    expect(combineBudgetPages([first, { ...next, totals: row }])).toBeNull();
  });
  it("updates one limit without replacing other units, periods or scopes", () => {
    expect(sameBudget(budget, { ...budget, amount: 20 })).toBe(true);
    expect(sameBudget(budget, { ...budget, period: "day" })).toBe(false);
    expect(sameBudget(budget, { ...budget, unit: "usd" })).toBe(false);
    expect(sameBudget(budget, { ...budget, target: "bot:helper" })).toBe(false);
  });
});
