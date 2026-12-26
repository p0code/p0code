import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  layoutThreadListV2RowMenuActions,
  resolveThreadListV2ProviderDrivers,
  resolveThreadListV2RowStatus,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2Status,
  resolveThreadListV2SwipeActions,
  threadHasUnseenCompletion,
  threadListInboxReturns,
  threadListV2LayoutTime,
  threadListV2ListItemsAreEqual,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(threadListV2ListItemsAreEqual(rows[0]!, { ...rows[0]! })).toBe(true);
    expect(threadListV2ListItemsAreEqual(rows[0]!, rows[1]!)).toBe(false);
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });
});

describe("thread list row actions", () => {
  it("gives approvals priority over work and queued snooze deadlines", () => {
    const thread = { ...working!, remoteWorking: true, hasPendingApprovals: true, latestRun: null };
    expect(resolveThreadListV2Status(thread)).toBe("approval");
    expect(resolveThreadListV2RowStatus(thread)).toBe("approval");
    expect(threadListInboxReturns.isWorking(thread)).toBe(false);
    expect(threadHasUnseenCompletion(thread)).toBe(false);
    expect(resolveThreadListV2SnoozeGateExpiryMs(thread, { now: NOW })).toBeNull();
    expect(resolveThreadListV2ProviderDrivers(thread, undefined)).toEqual([]);
  });

  it("offers unsnooze alone and rejects stale snooze selections", () => {
    const actions = resolveThreadListV2SwipeActions({
      variant: "card",
      settlementSupported: true,
      snoozeSupported: true,
      snoozable: true,
      snoozed: true,
    });
    expect(actions).toEqual({ primary: "unsnooze", secondary: null });
    const displayedPresets = resolveThreadListV2SnoozePresets({
      secondary: actions.secondary,
      now: NOW,
      presets: undefined,
    });
    expect(displayedPresets).toEqual([]);
    expect(
      resolveThreadListV2SnoozeMenuSelection({
        event: "snooze:missing",
        displayedPresets,
        now: DateTime.toDateUtc(DateTime.makeUnsafe(NOW)),
        presets: undefined,
      }),
    ).toEqual({ _tag: "expired" });
  });

  it("keeps pinning visible and nests multiple reorder actions", () => {
    const pin = { title: "Pin" };
    const reorder = [{ title: "Up" }, { title: "Down" }];
    expect(
      layoutThreadListV2RowMenuActions({
        nested: true,
        direct: [],
        reorder,
        pin: [pin],
        secondary: [],
      }),
    ).toMatchObject([
      pin,
      { id: "more", subactions: [{ id: "arrange-menu", subactions: reorder }] },
    ]);
  });

  it("holds layout time steady until the next wake except during search", () => {
    const threads = [{ snoozedUntil: "2026-06-02T01:00:00.000Z" }];
    expect(threadListV2LayoutTime({ threads, now: NOW, searchQuery: "" })).toBe(
      "2026-06-02T00:59:59.999Z",
    );
    expect(threadListV2LayoutTime({ threads, now: NOW, searchQuery: "work" })).toBe(NOW);
  });
});
