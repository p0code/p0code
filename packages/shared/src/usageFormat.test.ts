// @effect-diagnostics globalDate:off -- A fixed instant keeps calendar-window assertions deterministic.
import { describe, expect, it } from "vite-plus/test";
import type { UsageSource } from "@t3tools/contracts";

import {
  daysSpanYears,
  formatCount,
  formatDayShort,
  formatUsd,
  formatTokens,
  makeWindow,
  usageSourceMessages,
} from "./usageFormat.ts";

function malformedSource(count: number, overrides: Partial<UsageSource> = {}): UsageSource {
  return {
    fingerprint: {
      hostId: "demo-host",
      provider: "codex",
      resolvedHomePath: "/demo/codex",
      volumeId: "demo-volume",
    },
    status: "partial",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: count,
    distinctSessions: 1,
    message: `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`,
    ...overrides,
  };
}

describe("usage source messages", () => {
  it("combines different skipped-record counts into one warning", () => {
    const codex = malformedSource(1);
    const claude = malformedSource(11, {
      fingerprint: { ...codex.fingerprint, provider: "claude", resolvedHomePath: "/demo/claude" },
    });

    expect(usageSourceMessages([codex, claude])).toEqual([
      "12 malformed or inconsistent usage record(s) were skipped; usage may be incomplete.",
    ]);
  });
});

describe("token formatting", () => {
  it("uses the app language's decimal separator and keeps English unchanged", () => {
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n))).toEqual([
      "1.50K",
      "1.25M",
      "12.3K",
      "1M",
    ]);
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n, "de"))).toEqual([
      "1,50K",
      "1,25M",
      "12,3K",
      "1M",
    ]);
  });
});

describe("hourly usage formatting", () => {
  it("builds an exact minute-aligned 24-hour request", () => {
    const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour");

    expect(window.resolution).toBe("hour");
    expect(window.sinceTime).toBe("2026-08-10T12:37:00.000Z");
    expect(window.untilTime).toBe("2026-08-11T12:37:00.000Z");
  });
  describe("usage detail number formatting", () => {
    it("uses the overview currency rounding and compact token units", () => {
      expect(formatUsd(0)).toBe("$0.00");
      expect(formatUsd(1.555)).toBe("$1.56");
      expect(formatUsd(1234.5, "de")).toBe(
        new Intl.NumberFormat("de", {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(1234.5),
      );
      expect(formatCount(1234, "en")).toBe("1,234");
      expect(formatTokens(999999)).toBe("1M");
      expect(formatTokens(0)).toBe("0");
    });
  });
});

describe("day labels", () => {
  it("adds the year when a 365-day window crosses into a new year", () => {
    // Local noon, so the window's days do not depend on the machine's time zone.
    const window = makeWindow(365, new Date(2026, 11, 14, 12));
    expect(window).toMatchObject({ sinceDay: "2025-12-15", untilDay: "2026-12-14" });
    const withYear = daysSpanYears(window.sinceDay, window.untilDay);
    expect(withYear).toBe(true);
    expect(formatDayShort(window.sinceDay, "en-US", withYear)).toBe("Dec 15, 2025");
    expect(formatDayShort(window.untilDay, "de", withYear)).toBe("14. Dez. 2026");
    expect(daysSpanYears("2026-09-16", "2026-12-14")).toBe(false);
    expect(formatDayShort("2026-12-14", "en-US")).toBe("Dec 14");
  });
});
