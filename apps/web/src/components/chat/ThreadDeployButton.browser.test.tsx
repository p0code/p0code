import {
  type DeployOverview,
  type DeploymentState,
  type DeploymentStatus,
  type DockerApp,
  type DockerAppList,
  EnvironmentId,
  PluginId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadDeployButton } from "./ThreadDeployButton";

const ENV = EnvironmentId.make("local");
const PROJECT = ProjectId.make("project-1");
const THREAD = ThreadId.make("thread-1");

const OVERVIEW: DeployOverview = {
  activeProfileId: null,
  providers: [
    {
      pluginId: PluginId.make("p0server"),
      label: "Your server (p0server)",
      icon: "server",
      running: true,
      supportedOperations: ["deploy", "logs", "rollback"],
    },
  ],
  accounts: [
    {
      id: "acc-server",
      pluginId: PluginId.make("p0server"),
      label: null,
      teamId: null,
      profileIds: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      status: { state: "linked", accountLabel: "p0s.example.com", message: null },
    },
  ],
  mappings: {
    [PROJECT]: {
      projectId: PROJECT,
      accountId: "acc-server",
      targetKind: "docker-app",
      targetId: "acme",
      targetName: "Acme",
      defaultEnvironment: "production",
    },
  },
  deployments: [
    {
      pluginId: PluginId.make("p0server"),
      accountId: "acc-server",
      deploymentId: "p0s-build/acme:2",
      projectId: PROJECT,
      threadId: THREAD,
      targetKind: "docker-app",
      targetName: "Acme",
      environment: "production",
      branch: null,
      url: null,
      state: "building",
      createdAt: "2026-12-13T01:00:00.000Z",
    },
  ],
  approvals: [],
};

const makeDockerApp = (name: string, canRollback: boolean): DockerApp => ({
  name,
  containerId: "c00000000002",
  image: "acme:latest",
  sourceKind: "project",
  state: "running",
  health: "healthy",
  restartCount: 0,
  deployedAt: "2026-12-13T01:00:00.000Z",
  port: 3000,
  localUrl: "http://127.0.0.1:40000",
  canRollback,
});

const dockerAppsList = (...apps: Array<DockerApp>): DockerAppList => ({
  engine: { available: true, version: "27.0", enabled: true, message: null },
  apps,
});

const dockerOverview = (state: DeploymentState): DeployOverview => ({
  activeProfileId: null,
  providers: [
    {
      pluginId: PluginId.make("docker"),
      label: "Docker",
      icon: "container",
      running: true,
      supportedOperations: ["deploy", "logs", "rollback"],
    },
  ],
  accounts: [
    {
      id: "acc-docker",
      pluginId: PluginId.make("docker"),
      label: null,
      teamId: null,
      profileIds: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      status: { state: "linked", accountLabel: "Docker 27.0 on this machine", message: null },
    },
  ],
  mappings: {
    [PROJECT]: {
      projectId: PROJECT,
      accountId: "acc-docker",
      targetKind: "docker-app",
      targetId: "acme",
      targetName: "Acme",
      defaultEnvironment: "production",
    },
  },
  deployments: [
    {
      pluginId: PluginId.make("docker"),
      accountId: "acc-docker",
      deploymentId: "c00000000002",
      projectId: PROJECT,
      threadId: THREAD,
      targetKind: "docker-app",
      targetName: "Acme",
      environment: "production",
      branch: null,
      url: "http://127.0.0.1:40000",
      state,
      createdAt: "2026-12-13T01:00:00.000Z",
    },
  ],
  approvals: [],
});

const mocks = vi.hoisted(() => ({
  logLines: [
    "#5 編譯失敗",
    "https://example.com/" + "x".repeat(200),
    "#5 error TS2304: Cannot find name 'foo'.",
    "docker build failed:",
  ],
  domains: vi.fn(() => ({ __query: "domains" })),
  refreshDomains: vi.fn(),
  refreshLogs: vi.fn(),
  refreshStatus: vi.fn(),
  status: null as DeploymentStatus | null,
  dockerApps: null as DockerAppList | null,
  dockerAppsPending: false,
  queries: [] as Array<string>,
  finishStart: null as (() => void) | null,
  overview: null as DeployOverview | null,
  commands: [] as Array<{ readonly name: string; readonly input: unknown }>,
}));

const resetDeployMocks = () => {
  mocks.queries = [];
  mocks.domains.mockClear();
  mocks.refreshDomains.mockClear();
  mocks.refreshLogs.mockClear();
  mocks.refreshStatus.mockClear();
  mocks.commands = [];
  mocks.status = null;
  mocks.dockerApps = null;
  mocks.dockerAppsPending = false;
  mocks.overview = null;
};

vi.mock("../../state/deploy", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const command = (name: string) => ({ __name: name, permissionAtom: () => allow });
  return {
    useDeployOverview: () => mocks.overview ?? OVERVIEW,
    deployEnvironment: {
      deploymentStatus: () => ({ __query: "status" }),
      dockerApps: () => ({ __query: "dockerApps" }),
      logs: () => ({ __query: "logs" }),
      domains: mocks.domains,
      discover: () => ({ __query: "discover" }),
      link: command("link"),
      linkExisting: command("linkExisting"),
      mapProject: command("mapProject"),
      start: command("start"),
      rollback: command("rollback"),
    },
  };
});

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { readonly __query?: string } | null) => {
    if (atom?.__query !== undefined) mocks.queries.push(atom.__query);
    if (atom?.__query === "domains")
      return {
        data: [
          {
            name: "shop.example.com",
            kind: "generated",
            url: "https://shop.example.com",
            settingsUrl: "https://admin.example.com/#/apps/shop/settings",
            cnameTarget: "cname.example.com",
          },
          {
            name: "shop.example.org",
            kind: "custom",
            url: "https://shop.example.org",
            verified: false,
            message: "Add a CNAME from shop.example.org to cname.example.com.",
          },
        ],
        refresh: mocks.refreshDomains,
      };
    return atom?.__query === "status"
      ? { data: mocks.status, error: null, refresh: mocks.refreshStatus }
      : atom?.__query === "dockerApps"
        ? { data: mocks.dockerApps, error: null, isPending: mocks.dockerAppsPending }
        : atom?.__query === "logs"
          ? {
              data: mocks.logLines,
              refresh: mocks.refreshLogs,
              error: null,
            }
          : atom?.__query === "discover"
            ? {
                data: {
                  targets: [
                    {
                      accountId: "acc-dokploy",
                      pluginId: "dokploy",
                      project: {
                        id: "app-acme",
                        name: "shop / production / acme",
                        appName: "acme",
                        kind: "docker-app",
                      },
                      match: "name",
                    },
                  ],
                  failures: [],
                },
                error: null,
                isPending: false,
              }
            : { data: null, error: null };
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { readonly __name?: string }) => async (arg?: { readonly input: unknown }) => {
      mocks.commands.push({ name: command.__name ?? "unknown", input: arg?.input });
      if (command.__name !== "start") return { _tag: "Success" as const, value: undefined };
      await new Promise<void>((resolve) => {
        mocks.finishStart = resolve;
      });
      return { _tag: "Success" as const, value: { _tag: "started" as const } };
    },
}));

const renderButton = () =>
  render(
    <ThreadDeployButton
      environmentId={ENV}
      projectId={PROJECT}
      projectTitle="Acme"
      threadId={THREAD}
    />,
  );

describe("ThreadDeployButton", () => {
  it("offers existing Dokploy apps for an unmapped project and links one without deploying", async () => {
    mocks.queries = [];
    mocks.commands = [];
    mocks.overview = {
      ...OVERVIEW,
      providers: [
        { pluginId: PluginId.make("dokploy"), label: "Dokploy", icon: null, running: true },
      ],
      accounts: [
        {
          id: "acc-dokploy",
          pluginId: PluginId.make("dokploy"),
          label: "Home lab",
          teamId: "https://dokploy.example.com",
          profileIds: [],
          createdAt: "2026-12-13T00:00:00.000Z",
          status: { state: "linked", accountLabel: "https://dokploy.example.com", message: null },
        },
      ],
      mappings: {},
      deployments: [],
    };
    try {
      await using _screen = await renderButton();
      expect(mocks.queries).not.toContain("discover");
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByText("shop / production / acme")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      expect(mocks.commands).toContainEqual({
        name: "linkExisting",
        input: { projectId: PROJECT, accountId: "acc-dokploy", targetId: "app-acme" },
      });
      expect(mocks.commands.map((entry) => entry.name)).not.toContain("start");
    } finally {
      mocks.overview = null;
    }
  });

  it("loads the mapped app’s domain instructions on request without starting a deployment", async () => {
    resetDeployMocks();
    await using _screen = await renderButton();
    await userEvent.click(page.getByTestId("thread-deploy-button"));
    expect(mocks.queries).not.toContain("domains");
    await userEvent.click(page.getByRole("button", { name: "Domains" }));
    await expect
      .element(page.getByRole("link", { name: "Manage in p0server" }))
      .toHaveAttribute("href", "https://admin.example.com/#/apps/shop/settings");
    await expect.element(page.getByText("cname.example.com", { exact: true })).toBeVisible();
    expect(mocks.domains).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { projectId: PROJECT, threadId: THREAD },
    });
    await expect.element(page.getByText("Not ready")).toBeVisible();
    await expect
      .element(page.getByText("Add a CNAME from shop.example.org to cname.example.com."))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Check domains" }));
    expect(mocks.refreshDomains).toHaveBeenCalledOnce();
    expect(mocks.commands).toEqual([]);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("thread-deploy-button")).toHaveFocus();
  });

  it("previews a failure and keeps the full log usable after dismissing the deploy popover", async () => {
    resetDeployMocks();
    mocks.status = {
      deploymentId: "p0s-build/acme:2",
      state: "error",
      message:
        "Docker build failed: `npm run build` exited with code 2. Open Logs for the build output.",
    };
    await using _screen = await renderButton();
    expect(mocks.queries).not.toContain("logs");

    await userEvent.click(page.getByTestId("thread-deploy-button"));
    await expect.element(page.getByText(/`npm run build` exited with code 2/)).toBeVisible();
    await expect.element(page.getByText(/Cannot find name 'foo'/)).toBeVisible();

    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await userEvent.click(page.getByRole("button", { name: "Logs" }));
    const dialog = page.getByRole("dialog", { name: "Logs for Acme" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Deploy again" }))
      .not.toBeInTheDocument();
    await expect.element(dialog.getByText("p0s.example.com")).toBeVisible();
    await expect.element(dialog.getByText("Failed", { exact: true })).toBeVisible();
    const output = dialog.getByRole("region", { name: "Logs for Acme" });
    await expect.element(output).toHaveFocus();
    expect(output.element().textContent).toBe(mocks.logLines.join("\n"));
    await userEvent.click(dialog.getByRole("button", { name: "Refresh" }));
    expect(mocks.refreshLogs).toHaveBeenCalledOnce();
    expect(mocks.refreshStatus).toHaveBeenCalledOnce();
    await userEvent.click(dialog.getByRole("button", { name: "Copy" }));
    expect(write).toHaveBeenCalledWith(mocks.logLines.join("\n"));
    const filter = dialog.getByRole("searchbox", { name: "Filter log lines" });
    await filter.fill("ts2304");
    expect(output.element().textContent).toBe(mocks.logLines[2]);
    await userEvent.click(dialog.getByRole("button", { name: "Copy" }));
    expect(write).toHaveBeenLastCalledWith(mocks.logLines[2]);
    await filter.fill("absent");
    await expect.element(output).toHaveTextContent("No matches found.");
    await expect.element(dialog.getByRole("button", { name: "Copy" })).toBeDisabled();
    await filter.fill("");
    expect(output.element().textContent).toBe(mocks.logLines.join("\n"));
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByTestId("thread-deploy-button")).toHaveFocus();
  });

  it("steps through literal log matches without changing the copied lines", async () => {
    resetDeployMocks();
    const original = mocks.logLines;
    const matching = [
      "[ERR] followed by [err]",
      ...Array.from(
        { length: 80 },
        (_, index) => `issue ${index} [eRR]${index % 10 === 0 ? " sparse" : ""}`,
      ),
      "last [Err]",
    ];
    const aroundMatches = ["start build", "run compiler", ...matching, "build stopped", "exit 1"];
    mocks.logLines = ["unrelated text", ...aroundMatches, "cleanup"];
    try {
      await using _screen = await renderButton();
      using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await userEvent.click(page.getByRole("button", { name: "Logs" }));
      const dialog = page.getByRole("dialog", { name: "Logs for Acme" });
      const filter = dialog.getByRole("searchbox", { name: "Filter log lines" });
      const output = dialog.getByRole("region", { name: "Logs for Acme" });
      const active = () => output.element().querySelector("mark")?.textContent;
      await filter.fill("[err]");
      await expect.element(dialog.getByText("83/83")).toBeVisible();
      expect(active()).toBe("[Err]");
      await userEvent.keyboard("{Enter}");
      expect(active()).toBe("[ERR]");
      expect(
        output.element().querySelector("mark")!.getBoundingClientRect().top,
      ).toBeGreaterThanOrEqual(output.element().getBoundingClientRect().top);
      // A live buffer rollover must not replace the snapshot while stepping through it.
      const latest = dialog.getByRole("button", { name: "Jump to latest" });
      await expect.element(latest).toBeVisible();
      mocks.logLines = ["after rollover [Err]"];
      await userEvent.keyboard("{Enter}");
      expect(active()).toBe("[err]");
      const context = dialog.getByRole("button", { name: "Show surrounding lines" });
      await userEvent.click(context);
      await expect.element(dialog.getByText("2/83")).toBeVisible();
      expect(active()).toBe("[err]");
      expect(output.element().textContent).toBe(aroundMatches.join("\n"));
      await userEvent.click(dialog.getByRole("button", { name: "Copy" }));
      expect(write).toHaveBeenLastCalledWith(aroundMatches.join("\n"));
      await userEvent.click(context);
      expect(output.element().textContent).toBe(matching.join("\n"));
      await userEvent.click(latest);
      await expect.element(dialog.getByText("1/1")).toBeVisible();
      expect(output.element().textContent).toBe("after rollover [Err]");
      mocks.logLines = ["unrelated text", ...matching];
      await filter.fill("");
      await filter.fill("[err]");
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
      expect(active()).toBe("[Err]");
      await userEvent.click(dialog.getByRole("button", { name: "Previous match" }));
      expect(active()).toBe("[eRR]");
      await userEvent.click(dialog.getByRole("button", { name: "Next match" }));
      expect(active()).toBe("[Err]");
      await userEvent.click(dialog.getByRole("button", { name: "Copy" }));
      expect(write).toHaveBeenCalledWith(matching.join("\n"));
      // Collapsing sparse matches scrolls to the bottom without the reader asking to resume.
      await filter.fill("sparse");
      await userEvent.click(context);
      await userEvent.click(dialog.getByRole("button", { name: "Next match" }));
      await expect.element(latest).toBeVisible();
      mocks.logLines = ["new sparse error"];
      await userEvent.click(context);
      await userEvent.click(dialog.getByRole("button", { name: /^Cop(y|ied)$/ }));
      expect(write).toHaveBeenLastCalledWith(
        matching.filter((line) => line.includes("sparse")).join("\n"),
      );
      await expect.element(dialog.getByText("1/8")).toBeVisible();
      await userEvent.click(context);
      await expect.element(latest).toBeVisible();
      output.element().scrollTop = 0;
      await expect.element(output).toHaveTextContent("new sparse error");
      await filter.fill("absent");
      await expect.element(dialog.getByRole("button", { name: "Next match" })).toBeDisabled();
      await filter.fill("");
      expect(active()).toBeUndefined();
    } finally {
      mocks.logLines = original;
    }
  });

  it("shows progress while the project uploads and builds", async () => {
    mocks.status = {
      deploymentId: "p0s-build/acme:2",
      state: "building",
      message: "Building: RUN npm ci",
    };
    await using _screen = await renderButton();
    await userEvent.click(page.getByTestId("thread-deploy-button"));
    await expect.element(page.getByText("Building: RUN npm ci")).toBeVisible();
    expect(page.getByTestId("thread-deploy-log").query()).toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Deploy again" }));
    await expect
      .element(page.getByText("Packing the project and uploading it to p0s.example.com…"))
      .toBeVisible();
    expect(mocks.commands).toContainEqual({
      name: "start",
      input: {
        projectId: PROJECT,
        accountId: "acc-server",
        environment: "production",
        sourceKind: "local-build",
        sourceThreadId: THREAD,
      },
    });
    mocks.finishStart?.();
    await expect.element(page.getByText("Deploy started.")).toBeVisible();
  });

  it("shows Docker rollback on a ready deploy when the mapped app can roll back, fetching apps only while open", async () => {
    resetDeployMocks();
    mocks.dockerApps = dockerAppsList(makeDockerApp("acme", true));
    mocks.overview = dockerOverview("ready");
    try {
      await using _screen = await renderButton();
      expect(mocks.queries).not.toContain("dockerApps");

      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Roll back" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Roll back" })).toBeEnabled();
      expect(mocks.queries).toContain("dockerApps");

      await userEvent.click(page.getByRole("button", { name: "Roll back" }));
      await expect.element(page.getByText("Rolled back to the previous deploy.")).toBeVisible();
      expect(mocks.commands).toContainEqual({
        name: "rollback",
        input: { projectId: PROJECT },
      });
    } finally {
      resetDeployMocks();
    }
  });

  it("hides Docker rollback on a first ready deploy, when the mapped app has no previous image", async () => {
    resetDeployMocks();
    mocks.dockerApps = dockerAppsList(makeDockerApp("acme", false));
    mocks.overview = dockerOverview("ready");
    try {
      await using _screen = await renderButton();
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Deploy again" })).toBeVisible();
      expect(mocks.queries).toContain("dockerApps");
      expect(page.getByRole("button", { name: "Roll back" }).query()).toBeNull();
    } finally {
      resetDeployMocks();
    }
  });

  it("shows Docker rollback on a failed deploy when the mapped app can roll back", async () => {
    resetDeployMocks();
    mocks.status = {
      deploymentId: "c00000000002",
      state: "error",
      message: "Container exited with an error.",
    };
    mocks.dockerApps = dockerAppsList(makeDockerApp("acme", true));
    mocks.overview = dockerOverview("error");
    try {
      await using _screen = await renderButton();
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Roll back" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Roll back" })).toBeEnabled();
    } finally {
      resetDeployMocks();
    }
  });

  it("hides Docker rollback while a deploy is still building, without fetching apps", async () => {
    resetDeployMocks();
    mocks.status = {
      deploymentId: "c00000000002",
      state: "building",
      message: "Building: RUN npm ci",
    };
    mocks.dockerApps = dockerAppsList(makeDockerApp("acme", true));
    mocks.overview = dockerOverview("building");
    try {
      await using _screen = await renderButton();
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Deploy again" })).toBeVisible();
      expect(mocks.queries).not.toContain("dockerApps");
      expect(page.getByRole("button", { name: "Roll back" }).query()).toBeNull();
    } finally {
      resetDeployMocks();
    }
  });

  it("scopes Docker rollback to the mapped app, not any app that can roll back", async () => {
    resetDeployMocks();
    mocks.dockerApps = dockerAppsList(
      makeDockerApp("acme", false),
      makeDockerApp("other-app", true),
    );
    mocks.overview = dockerOverview("ready");
    try {
      await using _screen = await renderButton();
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Deploy again" })).toBeVisible();
      expect(mocks.queries).toContain("dockerApps");
      expect(page.getByRole("button", { name: "Roll back" }).query()).toBeNull();
    } finally {
      resetDeployMocks();
    }
  });

  it("hides Docker rollback while the app list is still pending", async () => {
    resetDeployMocks();
    mocks.dockerAppsPending = true;
    mocks.overview = dockerOverview("ready");
    try {
      await using _screen = await renderButton();
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Deploy again" })).toBeVisible();
      expect(mocks.queries).toContain("dockerApps");
      expect(page.getByRole("button", { name: "Roll back" }).query()).toBeNull();
    } finally {
      resetDeployMocks();
    }
  });

  it("preserves non-Docker rollback on a ready deploy without fetching Docker apps", async () => {
    resetDeployMocks();
    mocks.overview = {
      ...OVERVIEW,
      deployments: OVERVIEW.deployments.map((deployment) => ({
        ...deployment,
        state: "ready" as const,
      })),
    };
    try {
      await using _screen = await renderButton();
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Roll back" })).toBeVisible();
      expect(mocks.queries).not.toContain("dockerApps");
    } finally {
      resetDeployMocks();
    }
  });

  it("preserves non-Docker rollback hiding on a failed deploy", async () => {
    resetDeployMocks();
    mocks.status = {
      deploymentId: "p0s-build/acme:2",
      state: "error",
      message: "Docker build failed.",
    };
    mocks.overview = {
      ...OVERVIEW,
      deployments: OVERVIEW.deployments.map((deployment) => ({
        ...deployment,
        state: "error" as const,
      })),
    };
    try {
      await using _screen = await renderButton();
      await userEvent.click(page.getByTestId("thread-deploy-button"));
      await expect.element(page.getByRole("button", { name: "Deploy again" })).toBeVisible();
      expect(mocks.queries).not.toContain("dockerApps");
      expect(page.getByRole("button", { name: "Roll back" }).query()).toBeNull();
    } finally {
      resetDeployMocks();
    }
  });
});
