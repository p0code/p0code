import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyBoardFilters,
  boardActivity,
  boardCanStop,
  boardChildCounts,
  boardPullRequest,
  buildBoardColumns,
  deriveBoardThread,
  groupBoardByProject,
  isBoardThread,
  resolveBoardDropAction,
  type BoardThreadDerived,
  type BoardThreadInput,
} from "./agentsBoard.logic";

const NOW = "2026-02-13T12:00:00.000Z";
const BEFORE = "2026-02-13T11:00:00.000Z";
const AFTER = "2026-02-13T13:00:00.000Z";

function thread(overrides: Partial<BoardThreadInput> = {}): BoardThreadInput {
  return {
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    createdAt: BEFORE,
    updatedAt: BEFORE,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedAt: null,
    snoozedUntil: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtime: null,
    latestRun: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    remoteWorking: false,
    pendingBackgroundTasks: [],
    runningSubagentCount: 0,
    goal: null,
    branch: null,
    worktreePath: null,
    pullRequests: [],
    linkedPullRequest: null,
    branchPullRequest: null,
    lastVisitedAt: AFTER,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    ...overrides,
  };
}

function runningRuntime() {
  return {
    status: "running" as const,
    activeRunId: RunId.make("run-1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: BEFORE,
  };
}

function completedRun() {
  return {
    runId: RunId.make("run-1"),
    status: "completed" as const,
    requestedAt: BEFORE,
    startedAt: BEFORE,
    completedAt: BEFORE,
    assistantMessageId: null,
  };
}

function derive(overrides: Partial<BoardThreadInput> = {}): BoardThreadDerived {
  return deriveBoardThread(thread(overrides), {
    now: NOW,
    lastVisitedAtOf: (candidate) => candidate.lastVisitedAt ?? undefined,
  });
}

describe("deriveBoardThread columns", () => {
  it("puts a pending approval in Needs you", () => {
    const derived = derive({ hasPendingApprovals: true, runtime: runningRuntime() });
    expect(derived.status).toBe("approval");
    expect(derived.column).toBe("needsYou");
    expect(boardActivity(derived)).toEqual({ kind: "approval" });
  });

  it("puts pending user input and guest requests in Needs you", () => {
    expect(derive({ hasPendingUserInput: true }).column).toBe("needsYou");
    expect(derive({ pendingGuestMessageCount: 2 }).column).toBe("needsYou");
    expect(boardActivity(derive({ hasPendingUserInput: true }))).toEqual({ kind: "input" });
  });

  it("puts a running thread in Working and can stop it", () => {
    const candidate = thread({ runtime: runningRuntime(), latestRun: completedRun() });
    const derived = derive({ runtime: runningRuntime() });
    expect(derived.column).toBe("working");
    expect(boardCanStop(candidate)).toBe(true);
    expect(boardActivity(derived)).toEqual({ kind: "working" });
  });

  it("rests a thread whose runtime is idle instead of calling it working", () => {
    const idleRuntime = { ...runningRuntime(), status: "idle" as const, activeRunId: null };
    const unread = derive({
      runtime: idleRuntime,
      latestRun: completedRun(),
      lastVisitedAt: "2026-02-13T10:00:00.000Z",
    });
    expect(unread.status).toBe("waiting");
    expect(unread.column).toBe("done");
    expect(boardActivity(unread)).toEqual({ kind: "done" });
    expect(derive({ runtime: idleRuntime, latestRun: completedRun() }).column).toBe("idle");
  });

  it("keeps a running thread blocked on another thread in Working", () => {
    const derived = derive({ runtime: runningRuntime(), blockedOnThreadWait: true });
    expect(derived.status).toBe("waiting");
    expect(derived.column).toBe("working");
    expect(boardActivity(derived)).toEqual({ kind: "waitingOnThread" });
  });

  it("puts an unseen completed run in Done / unread", () => {
    const derived = derive({
      latestRun: completedRun(),
      lastVisitedAt: "2026-02-13T10:00:00.000Z",
    });
    expect(derived.status).toBe("ready");
    expect(derived.isUnread).toBe(true);
    expect(derived.column).toBe("done");
    expect(boardActivity(derived)).toEqual({ kind: "done" });
  });

  it("puts a seen completed run in Idle", () => {
    const derived = derive({ latestRun: completedRun(), lastVisitedAt: AFTER });
    expect(derived.isUnread).toBe(false);
    expect(derived.column).toBe("idle");
  });

  it("puts an unseen failed run in Needs you, and a seen one settles to Idle", () => {
    const failed = {
      runtime: { ...runningRuntime(), status: "failed" as const, activeRunId: null },
      latestRun: { ...completedRun(), status: "failed" as const },
    };
    const unseen = derive({ ...failed, lastVisitedAt: "2026-02-13T10:00:00.000Z" });
    expect(unseen.column).toBe("needsYou");
    expect(boardActivity(unseen)).toEqual({ kind: "failed" });
    const seen = derive({ ...failed, lastVisitedAt: AFTER });
    expect(seen.column).toBe("idle");
  });

  it("puts a plan waiting for approval in Needs you", () => {
    const derived = derive({
      latestRun: completedRun(),
      hasActionableProposedPlan: true,
      interactionMode: "plan",
      lastVisitedAt: AFTER,
    });
    expect(derived.isPlanReady).toBe(true);
    expect(derived.column).toBe("needsYou");
    expect(boardActivity(derived)).toEqual({ kind: "planReady" });
  });

  it("keeps a plan-ready thread with background work in Working, like the sidebar", () => {
    const derived = derive({
      runtime: {
        status: "idle",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: BEFORE,
      },
      latestRun: completedRun(),
      hasActionableProposedPlan: true,
      interactionMode: "plan",
      lastVisitedAt: AFTER,
      pendingBackgroundTasks: [
        { kind: "command", taskId: "task-1", command: "vp test run agentsBoard" },
      ],
    });
    expect(derived.isPlanReady).toBe(false);
    expect(derived.column).toBe("working");
    expect(boardActivity(derived)).toEqual({
      kind: "task",
      text: "vp test run agentsBoard",
    });
  });

  it("keeps a running thread on an unreachable machine in Working", () => {
    const derived = derive({ runtime: runningRuntime(), connectionPhase: "offline" });
    expect(derived.status).toBe("offline");
    expect(derived.column).toBe("working");
    expect(boardActivity(derived)).toEqual({ kind: "working" });
  });

  it("puts a woke snoozed thread in Needs you", () => {
    const derived = derive({
      snoozedAt: "2026-02-13T09:00:00.000Z",
      snoozedUntil: "2026-02-13T11:30:00.000Z",
      lastVisitedAt: "2026-02-13T08:00:00.000Z",
    });
    expect(derived.isWoke).toBe(true);
    expect(derived.column).toBe("needsYou");
    expect(derived.wokeAt).toBe("2026-02-13T11:30:00.000Z");
  });

  it("keeps the live line on a woke thread whose run is still going", () => {
    const derived = derive({
      snoozedAt: "2026-02-13T09:00:00.000Z",
      snoozedUntil: "2026-02-13T11:30:00.000Z",
      lastVisitedAt: "2026-02-13T08:00:00.000Z",
      runtime: runningRuntime(),
      latestRun: { ...completedRun(), status: "running" as const, completedAt: null },
    });
    expect(derived.isWoke).toBe(true);
    expect(derived.column).toBe("needsYou");
    expect(boardActivity(derived)).toEqual({ kind: "working" });
  });

  it("exposes no wake stamp for a thread that is not woke", () => {
    const unread = derive({ latestRun: completedRun(), lastVisitedAt: AFTER });
    expect(unread.wokeAt).toBeNull();
    expect(unread.thread.updatedAt).toBe(BEFORE);
  });

  it("cuts a long activity line without splitting a surrogate pair", () => {
    const derived = derive({
      runtime: runningRuntime(),
      pendingBackgroundTasks: [
        { kind: "command", taskId: "task-1", command: `${"a".repeat(88)}😀b` },
      ],
    });
    const activity = boardActivity(derived);
    expect(activity).toEqual({ kind: "task", text: `${"a".repeat(88)}…` });
  });

  it("keeps background work in Working after the run settles", () => {
    const derived = derive({
      latestRun: completedRun(),
      lastVisitedAt: AFTER,
      pendingBackgroundTasks: [{ kind: "command", taskId: "task-1", command: "vp run build" }],
    });
    expect(derived.column).toBe("working");
    expect(boardActivity(derived)).toEqual({ kind: "task", text: "vp run build" });
  });

  it("reads the current background task as the activity line", () => {
    const derived = derive({
      runtime: runningRuntime(),
      pendingBackgroundTasks: [
        { kind: "command", taskId: "task-1", command: "vp test run agentsBoard" },
      ],
    });
    expect(boardActivity(derived)).toEqual({
      kind: "task",
      text: "vp test run agentsBoard",
    });
  });
});

describe("isBoardThread", () => {
  it("excludes archived, deleted, settled, snoozed and subagent threads", () => {
    expect(isBoardThread(thread(), NOW)).toBe(true);
    expect(isBoardThread(thread({ archivedAt: BEFORE }), NOW)).toBe(false);
    expect(isBoardThread(thread({ deletedAt: BEFORE }), NOW)).toBe(false);
    expect(isBoardThread(thread({ settledOverride: "settled" }), NOW)).toBe(false);
    expect(isBoardThread(thread({ snoozedUntil: AFTER, snoozedAt: BEFORE }), NOW)).toBe(false);
    expect(
      isBoardThread(
        thread({
          lineage: {
            parentThreadId: ThreadId.make("thread-0"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("thread-0"),
          },
        }),
        NOW,
      ),
    ).toBe(false);
  });

  it("keeps a snooze whose wake time has passed", () => {
    expect(
      isBoardThread(thread({ snoozedUntil: "2026-02-13T11:00:00.000Z", snoozedAt: BEFORE }), NOW),
    ).toBe(true);
  });
});

describe("buildBoardColumns", () => {
  it("sorts each column by latest activity first", () => {
    const older = thread({ id: ThreadId.make("thread-old"), updatedAt: BEFORE });
    const newer = thread({ id: ThreadId.make("thread-new"), updatedAt: NOW });
    const { columns } = buildBoardColumns([older, newer], {
      now: NOW,
      lastVisitedAtOf: () => AFTER,
    });
    expect(columns.idle.map((entry) => entry.thread.id)).toEqual([
      ThreadId.make("thread-new"),
      ThreadId.make("thread-old"),
    ]);
  });
});

describe("resolveBoardDropAction", () => {
  it("archives on the archive zone only when the runtime allows it", () => {
    expect(
      resolveBoardDropAction({
        target: "archive",
        column: "done",
        canMarkRead: true,
        canArchive: true,
      }),
    ).toEqual({ kind: "archive" });
    expect(
      resolveBoardDropAction({
        target: "archive",
        column: "working",
        canMarkRead: false,
        canArchive: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("marks read on Idle only for an unread thread", () => {
    expect(
      resolveBoardDropAction({
        target: "idle",
        column: "done",
        canMarkRead: true,
        canArchive: true,
      }),
    ).toEqual({ kind: "markRead" });
    expect(
      resolveBoardDropAction({
        target: "idle",
        column: "idle",
        canMarkRead: false,
        canArchive: true,
      }),
    ).toEqual({ kind: "none" });
  });

  it("never forces a derived column on the other targets", () => {
    for (const target of ["needsYou", "working", "done"] as const) {
      expect(
        resolveBoardDropAction({ target, column: "idle", canMarkRead: false, canArchive: true }),
      ).toEqual({ kind: "none" });
    }
  });
});

describe("filters and lanes", () => {
  const logical = new Map([
    [`env-1:${ProjectId.make("project-1")}`, "group-alpha"],
    [`env-2:${ProjectId.make("project-1")}`, "group-alpha"],
  ]);

  function derivedList() {
    return [
      derive({ id: ThreadId.make("t1") }),
      derive({
        id: ThreadId.make("t2"),
        environmentId: EnvironmentId.make("env-2"),
        projectId: ProjectId.make("project-1"),
        providerInstanceId: ProviderInstanceId.make("claude"),
        modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
        updatedAt: NOW,
      }),
      derive({
        id: ThreadId.make("t3"),
        projectId: ProjectId.make("project-2"),
        runtime: runningRuntime(),
      }),
    ];
  }

  it("filters by logical project across environments", () => {
    const filtered = applyBoardFilters(
      derivedList(),
      { projectKey: "group-alpha", providerInstanceId: null, environmentId: null },
      logical,
    );
    expect(filtered.map((entry) => entry.thread.id)).toEqual([
      ThreadId.make("t1"),
      ThreadId.make("t2"),
    ]);
  });

  it("filters by provider instance and environment", () => {
    const byProvider = applyBoardFilters(
      derivedList(),
      {
        projectKey: null,
        providerInstanceId: ProviderInstanceId.make("claude"),
        environmentId: null,
      },
      logical,
    );
    expect(byProvider.map((entry) => entry.thread.id)).toEqual([ThreadId.make("t2")]);
    const byEnvironment = applyBoardFilters(
      derivedList(),
      { projectKey: null, providerInstanceId: null, environmentId: "env-1" },
      logical,
    );
    expect(byEnvironment.map((entry) => entry.thread.id)).toEqual([
      ThreadId.make("t1"),
      ThreadId.make("t3"),
    ]);
  });

  it("groups lanes by logical project with freshest lane first", () => {
    const lanes = groupBoardByProject(derivedList(), logical);
    expect(lanes.map((lane) => lane.projectKey)).toEqual([
      "group-alpha",
      `env-1:${ProjectId.make("project-2")}`,
    ]);
    expect(lanes[0]?.count).toBe(2);
    expect(lanes[1]?.columns.working.map((entry) => entry.thread.id)).toEqual([
      ThreadId.make("t3"),
    ]);
  });

  it("counts direct children per parent", () => {
    const child = thread({
      id: ThreadId.make("child"),
      lineage: {
        parentThreadId: ThreadId.make("thread-1"),
        relationshipToParent: "fork",
        rootThreadId: ThreadId.make("thread-1"),
      },
    });
    const counts = boardChildCounts([thread(), child], NOW);
    expect(counts.get(`env-1:${ThreadId.make("thread-1")}`)).toBe(1);
  });

  it("does not count a child that is archived, settled or a departed copy", () => {
    const child = (id: string, overrides: Record<string, unknown>) =>
      thread({
        id: ThreadId.make(id),
        lineage: {
          parentThreadId: ThreadId.make("thread-1"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("thread-1"),
        },
        ...overrides,
      });
    const counts = boardChildCounts(
      [
        thread(),
        child("archived", { archivedAt: BEFORE }),
        child("settled", { settledOverride: "settled" }),
        child("departed", {
          handoff: {
            state: "departed" as const,
            handoffId: "handoff-1",
            environmentId: EnvironmentId.make("env-1"),
            label: "copy",
            threadId: ThreadId.make("continuation"),
          },
        }),
        child("continuation", {}),
        child("listed", {}),
      ],
      NOW,
    );
    expect(counts.get(`env-1:${ThreadId.make("thread-1")}`)).toBe(2);
  });
});

describe("boardPullRequest", () => {
  it("reads the current link snapshot", () => {
    const candidate = thread({
      pullRequests: [
        {
          host: "github.com",
          repository: "p0code/p0code",
          number: 42,
          url: "https://github.com/p0code/p0code/pull/42",
          source: "agent",
          linkedAt: BEFORE,
          snapshot: {
            state: "open",
            title: "Board",
            headBranch: "feat/board",
            baseBranch: "main",
            isDraft: true,
            updatedAt: BEFORE,
            syncedAt: BEFORE,
          },
          stack: null,
        },
      ],
    });
    expect(boardPullRequest(candidate, true)).toEqual({
      number: 42,
      url: "https://github.com/p0code/p0code/pull/42",
      title: "Board",
      state: "open",
      isDraft: true,
      stateKnown: true,
    });
  });

  it("falls back to a bare linked pull request with unknown state", () => {
    const candidate = thread({
      linkedPullRequest: {
        projectId: ProjectId.make("project-1"),
        repository: "p0code/p0code",
        number: 7,
        url: "https://github.com/p0code/p0code/pull/7",
      },
    });
    expect(boardPullRequest(candidate, false)).toEqual({
      number: 7,
      url: "https://github.com/p0code/p0code/pull/7",
      title: null,
      state: "open",
      isDraft: false,
      stateKnown: false,
    });
    expect(boardPullRequest(candidate, true)).toBeNull();
    expect(boardPullRequest(thread(), true)).toBeNull();
  });
});
