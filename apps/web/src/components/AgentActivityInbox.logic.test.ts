import {
  DeployAccountId,
  type DeployOverview,
  type DeployRecord,
  EnvironmentId,
  PluginId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";
import {
  collectDeployActivity,
  collectQuotaActivity,
  collectThreadActivity,
} from "./AgentActivityInbox.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const failedAt = "2026-03-02T10:00:00.000Z";

const run = (status: "completed" | "failed", at: string) => ({
  runId: RunId.make(`run-${at}`),
  status,
  requestedAt: at,
  startedAt: at,
  completedAt: at,
  assistantMessageId: null,
});

const thread = (id: string, overrides: ThreadFixtureOverrides = {}) =>
  makeThreadFixture({ id: ThreadId.make(id), environmentId: local, ...overrides });

const subagentOf = (parent: string) => ({
  rootThreadId: ThreadId.make(parent),
  parentThreadId: ThreadId.make(parent),
  relationshipToParent: "subagent" as const,
});

describe("collectThreadActivity", () => {
  const collect = (visible: ReturnType<typeof thread>[]) =>
    collectThreadActivity({
      visible,
      writable: new Set([local, remote]),
      now: "2026-03-03T00:00:00.000Z",
    }).map(({ kind, thread: { environmentId, id }, parent }) => [
      kind,
      `${environmentId}:${id}`,
      parent?.id ?? null,
    ]);

  it("keeps same-id threads on different machines apart and skips ones the user cannot act on", () => {
    const failed = { latestRun: run("failed", failedAt) };
    expect(
      collect([
        thread("same", failed),
        thread("same", { environmentId: remote, hasPendingUserInput: true }),
        thread("read-only", { environmentId: EnvironmentId.make("viewer"), ...failed }),
        thread("settled", { ...failed, settledOverride: "settled" }),
        thread("seen", { ...failed, lastVisitedAt: "2026-03-02T11:00:00.000Z" }),
      ]).toSorted(),
    ).toEqual([
      ["failure", "local:same", null],
      ["input", "remote:same", null],
    ]);
  });

  it("lists each running command thread once and keeps requests ahead of background work", () => {
    const running = {
      pendingBackgroundTasks: [
        { kind: "command", taskId: "compress" },
        { kind: "command", taskId: "upload" },
      ],
    } as const;
    expect(
      collect([
        thread("same", running),
        thread("same", { ...running, environmentId: remote, hasPendingApprovals: true }),
        thread("monitor", { pendingBackgroundTasks: [{ kind: "monitor", taskId: "watch" }] }),
        thread("parked", { ...running, snoozedUntil: "2999-01-01T00:00:00.000Z" }),
        thread("viewer", { ...running, environmentId: EnvironmentId.make("viewer") }),
        thread("parent", { settledOverride: "settled" }),
        thread("child", { ...running, lineage: subagentOf("parent") }),
      ]).toSorted(),
    ).toEqual([
      ["approval", "remote:same", null],
      ["command", "local:same", null],
    ]);
    expect(collect([thread("same", { pendingBackgroundTasks: [] })])).toEqual([]);
  });

  it("drops a subagent failure once its parent has started a newer turn", () => {
    const child = thread("child", {
      latestRun: run("failed", failedAt),
      lineage: subagentOf("parent"),
    });
    const parent = (at: string) => thread("parent", { latestRun: run("completed", at) });
    expect(collect([parent("2026-03-02T09:00:00.000Z"), child])).toEqual([
      ["failure", "local:child", "parent"],
    ]);
    expect(collect([parent("2026-03-02T11:00:00.000Z"), child])).toEqual([]);
    const stillRunning = {
      ...child,
      pendingBackgroundTasks: [{ kind: "command", taskId: "compress" }],
    } as const;
    expect(collect([parent("2026-03-02T09:00:00.000Z"), stillRunning])).toEqual([
      ["failure", "local:child", "parent"],
    ]);
    expect(collect([parent("2026-03-02T11:00:00.000Z"), stillRunning])).toEqual([
      ["command", "local:child", "parent"],
    ]);
  });
});

it("reports a target only while its newest deployment is the failed one", () => {
  const record = (
    targetName: string,
    state: DeployRecord["state"],
    projectId = "app",
  ): DeployRecord => ({
    pluginId: PluginId.make("vercel"),
    accountId: DeployAccountId.make("account"),
    deploymentId: `${targetName}-${state}`,
    projectId: ProjectId.make(projectId),
    threadId: null,
    targetKind: "vercel-project",
    targetName,
    environment: "production",
    branch: null,
    url: null,
    state,
    createdAt: failedAt,
  });
  const overview: DeployOverview = {
    activeProfileId: null,
    providers: [],
    accounts: [],
    mappings: {},
    approvals: [],
    deployments: [
      record("fixed", "ready"),
      record("fixed", "error"),
      record("broken", "error"),
      record("other-profile", "error", "hidden"),
    ],
  };
  const [activity] = collectDeployActivity(new Map([[local, overview]]), new Set(["local:app"]));
  expect(activity?.failures.map(({ targetName }) => targetName)).toEqual(["broken"]);
});

it("warns once per account, ignoring readings from before a reset", () => {
  const provider = (id: string, usedPercent: number, resetsAt: string): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${id}@example.com` },
    checkedAt: failedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: failedAt,
      windows: [
        { id: "primary", kind: "session", label: "Session", usedPercent, resetsAt },
        { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 81, resetsAt },
      ],
    },
  });
  const later = "2026-03-04T00:00:00.000Z";
  const providers = [provider("low", 95, later), provider("reset", 99, failedAt)];
  const quota = collectQuotaActivity(
    [
      { environmentId: local, label: "Local", providers },
      { environmentId: remote, label: "Remote", providers },
    ],
    Date.parse("2026-03-03T00:00:00.000Z"),
  );
  expect(quota.map(({ account, window }) => [account.email, window.usedPercent])).toEqual([
    ["low@example.com", 95],
  ]);
});
