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
    return atom?.__query === "status"
      ? { data: mocks.status, error: null }
      : atom?.__query === "dockerApps"
        ? { data: mocks.dockerApps, error: null, isPending: mocks.dockerAppsPending }
        : atom?.__query === "logs"
          ? {
              data: ["#5 error TS2304: Cannot find name 'foo'.", "docker build failed:"],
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

  it("says why a deploy failed and opens its build log, without a log subscription while closed", async () => {
    mocks.queries = [];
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

    // Logs closes the failure log it opened.
    await userEvent.click(page.getByRole("button", { name: "Logs" }));
    expect(page.getByTestId("thread-deploy-log").query()).toBeNull();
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
