import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type DeploymentAdvisoriesResult,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import { mergeDeploymentAdvisories } from "@t3tools/client-runtime/deployment-advisories";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  detailReads: [] as Array<string>,
  search: null as Record<string, string> | null,
  advisoriesEnabled: false,
  advisoryTargets: [] as unknown[],
  newThread: vi.fn(),
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);

const ADVISORIES: DeploymentAdvisoriesResult = {
  advisories: [
    {
      ghsaId: "GHSA-fake-0000-0001",
      cveId: "CVE-2026-00001",
      severity: "critical",
      summary: "Fixture advisory",
      ecosystem: "npm",
      packageName: "fixture-package",
      projects: [
        {
          projectId: ProjectId.make("project-1"),
          projectTitle: "Web",
          host: "github.com",
          repository: "acme/web",
          alerts: [
            {
              number: 1,
              url: "https://github.com/acme/web/security/dependabot/1",
              manifestPath: "package-lock.json",
              vulnerableRange: "< 1.2.3",
              patchedVersion: "1.2.3",
            },
          ],
          deployments: [
            {
              targetName: "web-app",
              environment: "production",
              deployedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        },
      ],
    },
  ],
  unavailable: [],
  truncated: [],
};

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: {
          environment: { capabilities: { issues: true } },
          settings: { deploymentAdvisoriesEnabled: state.advisoriesEnabled },
        },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() =>
    state.advisoriesEnabled
      ? [{ environmentId: "env-1", id: "project-1", title: "Web" }]
      : []) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: () => state.newThread,
}));
vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: ((target: Parameters<typeof actual.issueEnvironment.detail>[0]) => {
        state.detailReads.push(JSON.stringify(target));
        return actual.issueEnvironment.detail(target);
      }) as never,
    },
    useIssueList: () => ({
      answers: useAtomValue(answers),
      readAnswers: () => state.registry.get(answers),
      isPending: false,
      error: null,
      refresh: () => {},
      reload: () => {},
      retry: () => {},
    }),
    useDeploymentAdvisories: (targets) => {
      state.advisoryTargets.push(targets);
      return { ...mergeDeploymentAdvisories([[environmentId, ADVISORIES]]), failed: false };
    },
    useIssueFilterCandidates: () => ({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "julius", name: null, avatarUrl: null },
      ],
      error: null,
      isPending: false,
      truncated: false,
      assigneeSearch: [],
    }),
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, issueEnvironment.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.detailReads = [];
  state.search = null;
  state.advisoriesEnabled = false;
  state.advisoryTargets = [];
  state.newThread.mockReset().mockResolvedValue(null);
  const registry = AtomRegistry.make();
  state.registry = registry;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

describe("IssuesPage selection", () => {
  it("hides the issue panel when Back clears the selection and reopens it on Forward", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const listOnly = { who: "all", status: "open" };
    state.search = listOnly;
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    const panelOpen = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
        .isOpen;

    await act(() => (row.element() as HTMLButtonElement).click());
    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    const tabs = panelSurfaces();

    state.search = listOnly;
    await screen.rerender(ui());
    await expect.element(row).not.toHaveAttribute("aria-current");
    expect(panelOpen()).toBe(false);
    expect(panelSurfaces()).toEqual(tabs);

    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    expect(panelOpen()).toBe(true);
  });

  it("reads deployment alerts only after opting in and drafts an update in the affected project", async () => {
    using setupState = setup();
    state.search = { who: "involves", status: "open" };
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    expect(state.advisoryTargets).toEqual([]);

    state.advisoriesEnabled = true;
    await screen.rerender(ui());
    expect(state.advisoryTargets.at(-1)).toEqual([
      { environmentId: "env-1", input: { profileId: null, projectIds: ["project-1"] } },
    ]);
    const header = screen.getByRole("button", { name: /Alerts for deployed projects/ });
    await expect.element(header).toHaveAttribute("aria-expanded", "false");
    await act(() => (header.element() as HTMLButtonElement).click());
    await expect.element(screen.getByText("CVE-2026-00001")).toBeVisible();
    await expect.element(screen.getByText(/deployed version may differ/)).toBeVisible();
    const draft = screen.getByRole("button", { name: "Draft update" });
    await act(() => (draft.element() as HTMLButtonElement).click());
    expect(state.newThread).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "env-1", projectId: "project-1" },
      { prompt: expect.stringContaining("CVE-2026-00001") },
    );
  });
});
