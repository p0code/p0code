import appCss from "../../index.css?inline";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { AgentsBoardPage } from "./AgentsBoardPage";

const state = vi.hoisted(() => ({
  threads: [] as Array<EnvironmentThreadShell>,
  commands: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  archiveThread: vi.fn(),
  environmentId: "env-local",
  projectId: "project-web",
  codexInstanceId: "codex",
  claudeInstanceId: "claude",
  confirmThreadArchive: false,
  confirmResult: true,
  confirmCalls: 0,
}));

const environmentId = EnvironmentId.make(state.environmentId);
const projectId = ProjectId.make(state.projectId);
const codexInstanceId = ProviderInstanceId.make(state.codexInstanceId);
const claudeInstanceId = ProviderInstanceId.make(state.claudeInstanceId);

vi.mock(import("../../state/entities"), async (original) => {
  const actual = await original();
  const contracts = await import("@t3tools/contracts");
  const envId = contracts.EnvironmentId.make(state.environmentId);
  const projId = contracts.ProjectId.make(state.projectId);
  return {
    ...actual,
    useQuietThreadShells: () => state.threads,
    useProjects: () => [
      {
        id: projId,
        environmentId: envId,
        title: "web",
        workspaceRoot: "/projects/web",
        repositoryIdentity: null,
        defaultModelSelection: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        scripts: [],
      },
    ],
    useAllEnvironmentShellsBootstrapped: () => true,
    readEnvironmentServerConfigLoaded: () => true,
  };
});

vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  const contracts = await import("@t3tools/contracts");
  const envId = contracts.EnvironmentId.make(state.environmentId);
  return {
    ...actual,
    useEnvironmentIdentities: () => [{ environmentId: envId, label: "Local" }],
    useEnvironmentMachines: () => new Map([[envId, "desktop"]]),
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: (() =>
      async (request: { readonly environmentId: string; readonly input: unknown }) => {
        state.commands.push(request);
        return AsyncResult.success(undefined);
      }) as never,
  };
});

vi.mock(import("../../hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useClientSettings: ((selector?: (settings: { confirmThreadArchive: boolean }) => unknown) =>
      selector
        ? selector({ confirmThreadArchive: state.confirmThreadArchive })
        : { confirmThreadArchive: state.confirmThreadArchive }) as never,
  };
});

vi.mock(import("../../localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readLocalApi: (() => ({
      dialogs: {
        confirm: () => {
          state.confirmCalls += 1;
          return Promise.resolve(state.confirmResult);
        },
      },
    })) as never,
  };
});

vi.mock(import("../../hooks/useThreadActions"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useThreadActions: (() => ({ archiveThread: state.archiveThread })) as never,
  };
});

vi.mock(import("../../hooks/useSidebarProjectGroups"), async (original) => {
  const actual = await original();
  const contracts = await import("@t3tools/contracts");
  return {
    ...actual,
    useSidebarProjectGroups: (() => [
      {
        projectKey: "group-web",
        displayName: "web",
        memberProjectRefs: [
          {
            environmentId: contracts.EnvironmentId.make(state.environmentId),
            projectId: contracts.ProjectId.make(state.projectId),
          },
        ],
      },
    ]) as never,
  };
});

vi.mock(import("../../hooks/useSupportsMultiplePullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSupportsMultiplePullRequests: () => true,
  };
});

vi.mock(import("../../lib/openPullRequestLink"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useOpenPrLink: () => () => true,
  };
});

const VISIT_BEFORE = "2026-02-13T10:00:00.000Z";
const COMPLETED = "2026-02-13T11:00:00.000Z";
const VISIT_AFTER = "2026-02-13T11:30:00.000Z";

function boardThread(
  id: string,
  title: string,
  overrides: Record<string, unknown> = {},
): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId,
    title,
    updatedAt: "2026-02-13T11:45:00.000Z" as never,
    ...overrides,
  } as never);
}

function approvalThread(): EnvironmentThreadShell {
  return boardThread("thread-approval", "Fix the flaky test", {
    hasPendingApprovals: true,
    runtime: {
      status: "running",
      activeRunId: RunId.make("run-approval"),
      providerInstanceId: codexInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: COMPLETED,
    },
  });
}

function workingThread(): EnvironmentThreadShell {
  return boardThread("thread-working", "Build the board", {
    branch: "feat/agents-board",
    runtime: {
      status: "running",
      activeRunId: RunId.make("run-working"),
      providerInstanceId: claudeInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: COMPLETED,
    },
    latestRun: {
      runId: RunId.make("run-working"),
      status: "running",
      requestedAt: COMPLETED,
      startedAt: COMPLETED,
      completedAt: null,
      assistantMessageId: null,
    },
    modelSelection: { instanceId: claudeInstanceId, model: "opus-4.5" },
  });
}

function doneThread(): EnvironmentThreadShell {
  return boardThread("thread-done", "Ship the release", {
    latestRun: {
      runId: RunId.make("run-done"),
      status: "completed",
      requestedAt: VISIT_BEFORE,
      startedAt: VISIT_BEFORE,
      completedAt: COMPLETED,
      assistantMessageId: null,
    },
    lastVisitedAt: VISIT_BEFORE,
  });
}

function idleThread(): EnvironmentThreadShell {
  return boardThread("thread-idle", "Old idea", {
    latestRun: {
      runId: RunId.make("run-idle"),
      status: "completed",
      requestedAt: VISIT_BEFORE,
      startedAt: VISIT_BEFORE,
      completedAt: COMPLETED,
      assistantMessageId: null,
    },
    lastVisitedAt: VISIT_AFTER,
  });
}

function wokeThread(): EnvironmentThreadShell {
  return boardThread("thread-woke", "Check the wake", {
    snoozedAt: "2026-02-13T09:00:00.000Z",
    snoozedUntil: "2026-02-13T11:30:00.000Z",
    lastVisitedAt: "2026-02-13T08:00:00.000Z",
    latestRun: {
      runId: RunId.make("run-woke"),
      status: "completed",
      requestedAt: "2026-02-13T07:00:00.000Z",
      startedAt: "2026-02-13T07:00:00.000Z",
      completedAt: "2026-02-13T07:00:00.000Z",
      assistantMessageId: null,
    },
  });
}

/** Resets the board and gives the test a viewport wide enough for all four columns. */
async function seedThreads() {
  state.threads = [approvalThread(), workingThread(), doneThread(), idleThread()];
  state.commands = [];
  state.archiveThread.mockClear();
  state.archiveThread.mockResolvedValue(AsyncResult.success(undefined));
  state.confirmThreadArchive = false;
  state.confirmResult = true;
  state.confirmCalls = 0;
  localStorage.clear();
  await page.viewport(1280, 800);
}

/** Drags from the card body and releases over the given viewport point. */
async function dragCardToPoint(card: Locator, point: { readonly x: number; readonly y: number }) {
  await userEvent.pointer([
    { target: card, coords: { x: 16, y: 18 } },
    { keys: "[MouseLeft>]" },
    { target: card, coords: { x: 60, y: 60 } },
    { coords: point },
    { keys: "[/MouseLeft]" },
  ]);
}

/**
 * Drags the card to the middle of `target`. The last move uses viewport coordinates because
 * the archive zone is `pointer-events-none` and cannot be hovered.
 */
async function dragCardTo(card: Locator, target: Element) {
  const rect = target.getBoundingClientRect();
  await dragCardToPoint(card, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
}

describe("AgentsBoardPage", () => {
  it("places threads in the derived columns with their cards", async () => {
    await seedThreads();
    await using screen = await render(<AgentsBoardPage />);

    await expect.element(screen.getByText("Fix the flaky test")).toBeVisible();
    await expect.element(screen.getByText("Waiting for approval")).toBeVisible();
    await expect.element(screen.getByText("Build the board")).toBeVisible();
    await expect.element(screen.getByText("feat/agents-board")).toBeVisible();
    await expect.element(screen.getByText("Ship the release")).toBeVisible();
    await expect.element(screen.getByText("Old idea")).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /Needs you/u })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /Working/u }).first()).toBeVisible();
  });

  it("marks a done thread read from its card", async () => {
    await seedThreads();
    await using screen = await render(<AgentsBoardPage />);

    await userEvent.click(screen.getByRole("button", { name: "Mark read Ship the release" }));
    expect(state.commands).toEqual([
      {
        environmentId,
        input: { threadId: ThreadId.make("thread-done"), visitedAt: expect.any(String) },
      },
    ]);
  });

  it("archives a thread from its card", async () => {
    await seedThreads();
    await using screen = await render(<AgentsBoardPage />);

    await userEvent.click(screen.getByRole("button", { name: "Archive Old idea" }));
    expect(state.archiveThread).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      threadId: ThreadId.make("thread-idle"),
    });
  });

  it("asks before archiving when the setting is on", async () => {
    await seedThreads();
    state.confirmThreadArchive = true;
    state.confirmResult = false;
    await using screen = await render(<AgentsBoardPage />);

    await userEvent.click(screen.getByRole("button", { name: "Archive Old idea" }));
    await expect.poll(() => state.confirmCalls).toBe(1);
    expect(state.archiveThread).not.toHaveBeenCalled();
  });

  it("archives after the archive confirmation", async () => {
    await seedThreads();
    state.confirmThreadArchive = true;
    await using screen = await render(<AgentsBoardPage />);

    await userEvent.click(screen.getByRole("button", { name: "Archive Old idea" }));
    await expect.poll(() => state.archiveThread.mock.calls.length).toBe(1);
  });

  it("clears a wake with the thread's own wake stamp", async () => {
    await seedThreads();
    state.threads = [wokeThread()];
    await using screen = await render(<AgentsBoardPage />);

    await expect.element(screen.getByRole("heading", { name: /Needs you/u })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Mark read Check the wake" }));
    expect(state.commands).toEqual([
      {
        environmentId,
        input: {
          threadId: ThreadId.make("thread-woke"),
          visitedAt: state.threads[0]!.snoozedUntil,
        },
      },
    ]);
  });

  it("stops a working thread from its card", async () => {
    await seedThreads();
    await using screen = await render(<AgentsBoardPage />);

    await userEvent.click(screen.getByRole("button", { name: "Stop Build the board" }));
    expect(state.commands).toEqual([
      { environmentId, input: { threadId: ThreadId.make("thread-working") } },
    ]);
  });

  it("filters the board by provider and clears the filter again", async () => {
    await seedThreads();
    await using screen = await render(<AgentsBoardPage />);

    await userEvent.click(screen.getByRole("combobox", { name: "Provider" }));
    await userEvent.click(page.getByRole("option", { name: "opus-4.5 (1)" }));

    await expect.element(screen.getByText("Build the board")).toBeVisible();
    await expect.element(screen.getByText("Fix the flaky test")).not.toBeInTheDocument();
    await expect.element(screen.getByText("1 thread")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await expect.element(screen.getByText("Fix the flaky test")).toBeVisible();
  });

  it("groups cards into project lanes on toggle", async () => {
    await seedThreads();
    await using screen = await render(<AgentsBoardPage />);

    await userEvent.click(screen.getByRole("button", { name: "Group by project" }));
    await expect.element(screen.getByText("web").first()).toBeVisible();
    await expect.element(screen.getByText("Fix the flaky test")).toBeVisible();
  });

  it("drags a card onto the archive zone to archive it", async () => {
    await seedThreads();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    try {
      await using screen = await render(<AgentsBoardPage />);
      const card = page.elementLocator(
        screen.container.querySelector('[data-board-card$="thread-idle"]')!,
      );
      const zoneElement = screen.container.querySelector("[data-board-archive-zone]")!;
      await expect.element(card).toBeVisible();
      await dragCardTo(card, zoneElement);
      await expect.poll(() => state.archiveThread.mock.calls.length).toBe(1);
      expect(state.archiveThread).toHaveBeenCalledWith({
        environmentId,
        threadId: ThreadId.make("thread-idle"),
      });
    } finally {
      style.remove();
    }
  });

  it("marks an unread card read when it is dropped on the Idle column", async () => {
    await seedThreads();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    try {
      await using screen = await render(<AgentsBoardPage />);
      const card = page.elementLocator(
        screen.container.querySelector('[data-board-card$="thread-done"]')!,
      );
      const idleColumn = screen.container.querySelector('section[aria-label="Idle"]')!;
      await expect.element(card).toBeVisible();
      await dragCardTo(card, idleColumn);
      await expect.poll(() => state.commands.length).toBe(1);
      expect(state.commands).toEqual([
        {
          environmentId,
          input: { threadId: ThreadId.make("thread-done"), visitedAt: expect.any(String) },
        },
      ]);
    } finally {
      style.remove();
    }
  });

  it("keeps a drop at the top of a long column on that column", async () => {
    await seedThreads();
    state.threads = [
      ...state.threads,
      ...Array.from({ length: 20 }, (_, index) =>
        boardThread(`thread-idle-${index}`, `Idle idea ${index}`, {
          latestRun: {
            runId: RunId.make(`run-idle-${index}`),
            status: "completed",
            requestedAt: VISIT_BEFORE,
            startedAt: VISIT_BEFORE,
            completedAt: COMPLETED,
            assistantMessageId: null,
          },
          lastVisitedAt: VISIT_AFTER,
        }),
      ),
    ];
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    try {
      await using screen = await render(<AgentsBoardPage />);
      const card = page.elementLocator(
        screen.container.querySelector('[data-board-card$="thread-done"]')!,
      );
      const idleColumn = screen.container.querySelector('section[aria-label="Idle"]')!;
      await expect.element(card).toBeVisible();
      const rect = idleColumn.getBoundingClientRect();
      // A long column puts its centre far below the viewport, near the fixed archive pill.
      await dragCardToPoint(card, { x: rect.left + rect.width / 2, y: rect.top + 24 });
      await expect.poll(() => state.commands.length).toBe(1);
      expect(state.archiveThread).not.toHaveBeenCalled();
    } finally {
      style.remove();
    }
  });

  it("keeps every column reachable at a narrow width", async () => {
    await seedThreads();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    try {
      await page.viewport(390, 844);
      await using screen = await render(<AgentsBoardPage />);
      await expect.element(screen.getByText("Fix the flaky test")).toBeVisible();
      const scroller = screen.container.querySelector(".overflow-x-auto");
      expect(scroller).not.toBeNull();
      expect(scroller!.scrollWidth).toBeGreaterThan(scroller!.clientWidth);
      await expect.element(screen.getByRole("button", { name: "Group by project" })).toBeVisible();
    } finally {
      style.remove();
      await page.viewport(1280, 720);
    }
  });
});
