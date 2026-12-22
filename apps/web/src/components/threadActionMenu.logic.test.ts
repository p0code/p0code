import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it("offers a direct long-running toggle without disabling manual settlement", () => {
    const items = buildThreadActionMenuItems(baseState);
    expect(items.find((item) => item.id === "auto-settle:disabled")?.label).toBe(
      "Mark as long-running",
    );
    const marked = buildThreadActionMenuItems({ ...baseState, autoSettleEnabled: false });
    expect(marked.find((item) => item.id === "auto-settle:enabled")?.label).toBe(
      "Resume auto-settle",
    );
    expect(marked.some((item) => item.id === "settle" && !item.disabled)).toBe(true);
    const legacy = buildThreadActionMenuItems({
      ...baseState,
      supports: { ...baseState.supports, autoSettleOptOut: false },
    });
    expect(legacy.some((item) => item.id.startsWith("auto-settle:"))).toBe(false);
  });

  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "judges",
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle:disabled",
            "archive",
            "delete",
          ]
        : [
            "judges",
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle:disabled",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("offers moving a No project thread only when the server can, disabled while running", () => {
    expect(
      buildThreadActionMenuItems(baseState).find((item) => item.id === "move-to-project"),
    ).toBeUndefined();
    const idle = buildThreadActionMenuItems({ ...baseState, canMoveToProject: true });
    expect(idle.find((item) => item.id === "move-to-project")).toMatchObject({
      label: "Move to project…",
      disabled: false,
    });
    const running = buildThreadActionMenuItems({
      ...baseState,
      canMoveToProject: true,
      isRunning: true,
    });
    expect(running.find((item) => item.id === "move-to-project")?.disabled).toBe(true);
  });
});
