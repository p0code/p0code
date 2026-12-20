import {
  type DeployOverview,
  type DeploymentStatus,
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

const mocks = vi.hoisted(() => ({
  status: null as DeploymentStatus | null,
  queries: [] as Array<string>,
  finishStart: null as (() => void) | null,
  overview: null as DeployOverview | null,
  commands: [] as Array<{ readonly name: string; readonly input: unknown }>,
}));

vi.mock("../../state/deploy", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const command = (name: string) => ({ __name: name, permissionAtom: () => allow });
  return {
    useDeployOverview: () => mocks.overview ?? OVERVIEW,
    deployEnvironment: {
      deploymentStatus: () => ({ __query: "status" }),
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
});
