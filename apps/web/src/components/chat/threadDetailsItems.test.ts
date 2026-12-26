import { describe, expect, it } from "vite-plus/test";

import {
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

describe("thread details items", () => {
  it("keeps the workspace, Git and context visible and lets people restore secondary rows", () => {
    const settings = { threadDetailsItems: {}, threadDetailsUsageEnabled: false };
    const defaults = resolveThreadDetailsVisibility(settings);
    expect(defaults).toMatchObject({
      environment: true,
      openIn: true,
      deploy: true,
      branch: true,
      gitActions: true,
      changes: true,
      context: true,
      scripts: false,
      servers: false,
      lineage: false,
      subagents: true,
      machineLoad: false,
    });
    const choices = { scripts: true, servers: true, lineage: true, machineLoad: true };
    expect(
      resolveThreadDetailsVisibility({ ...settings, threadDetailsItems: choices }),
    ).toMatchObject(choices);
  });

  it.each([
    {
      legacy: true,
      items: { usage: false, repositories: false },
      usage: false,
      context: true,
      gitActions: true,
    },
    {
      legacy: false,
      items: { usage: true, retired: false, gitActions: false },
      usage: true,
      context: true,
      gitActions: false,
    },
  ])(
    "resolves Usage from overrides and the retired Labs flag, and Context from overrides: %o",
    (row) => {
      const visibility = resolveThreadDetailsVisibility({
        threadDetailsItems: row.items,
        threadDetailsUsageEnabled: row.legacy,
      });
      expect(visibility.usage).toBe(row.usage);
      expect(visibility.context).toBe(row.context);
      expect(visibility.gitActions).toBe(row.gitActions);
      expect(visibility.repositories).toBe(false);
    },
  );

  it("honors an explicit opt-out of Context window and Machine load", () => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: { context: false, machineLoad: false },
      threadDetailsUsageEnabled: true,
    });
    expect(visibility.context).toBe(false);
    expect(visibility.machineLoad).toBe(false);
    expect(visibility.usage).toBe(true);
  });

  it.each([{}, { gitActions: false }])(
    "keeps Repositories where it was when Git actions changes: %o",
    (items) => {
      const settings = { threadDetailsItems: items, threadDetailsUsageEnabled: false };
      const before = resolveThreadDetailsVisibility(settings);
      const gitActions = THREAD_DETAILS_ITEMS.find((item) => item.id === "gitActions")!;
      const after = resolveThreadDetailsVisibility({
        ...settings,
        threadDetailsItems: setThreadDetailsItem(settings, gitActions, !before.gitActions),
      });
      expect(after.gitActions).toBe(!before.gitActions);
      expect(after.repositories).toBe(before.repositories);
    },
  );

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["relationships", "retired", "environment", "branch", "relationships"],
      }),
    ).toEqual([
      "relationships",
      "tasks",
      "usage",
      "context",
      "machineLoad",
      "environment",
      "openIn",
      "deploy",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "subagents",
      "automations",
    ]);
  });

  it("saves an order equal to the default as empty", () => {
    const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] });
    const moved = moveThreadDetailsBlock(order, "usage", "environment");
    expect(moved[0]).toBe("usage");
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "usage",
        "tasks",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "openIn").slice(0, 2)).toEqual([
      "openIn",
      "environment",
    ]);
  });
});
