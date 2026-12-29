import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { Atom, AtomRegistry } from "effect/reactivity";
import {
  AccountProfileId,
  type DeployDomain,
  type DeployOverview,
  type DeployCliStatus,
  type DeployCliLoginEvent,
  EnvironmentId,
  PluginId,
  ProjectId,
  ThreadId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PluginInfo,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { ProjectDomains } from "./ProjectDomains";
import { DeploySettingsPanel, ProjectDeploySettings, parseEnvLines } from "./DeploySettings";

const ENV = EnvironmentId.make("local");
const PROJECT = ProjectId.make("project-1");
const THREAD = ThreadId.make("thread-ask");
const WORK = AccountProfileId.make("work");
const HOME = AccountProfileId.make("home");

const OVERVIEW: DeployOverview = {
  activeProfileId: WORK,
  providers: [{ pluginId: PluginId.make("vercel"), label: "Vercel", icon: null, running: true }],
  accounts: [
    {
      id: "acc-biz",
      pluginId: PluginId.make("vercel"),
      label: "Business-A",
      teamId: "team_a",
      profileIds: [WORK],
      createdAt: "2026-11-27T00:00:00.000Z",
      status: {
        state: "linked",
        accountLabel: "acme-team",
        message: null,
        warnings: [
          { code: "scope", message: "Token lacks the domains scope." },
          { code: "team-scope", message: "Requests are limited to Vercel team team_a." },
        ],
      },
    },
    {
      id: "acc-old",
      pluginId: PluginId.make("vercel"),
      label: "Legacy",
      teamId: null,
      profileIds: [],
      createdAt: "2026-11-27T00:00:00.000Z",
      status: { state: "expired", accountLabel: "old-user", message: "Sign in again." },
    },
  ],
  mappings: {
    [PROJECT]: {
      projectId: PROJECT,
      accountId: "acc-biz",
      targetKind: "vercel-project",
      targetId: "prj_1",
      targetName: "acme-web",
      defaultEnvironment: "production",
    },
  },
  deployments: [],
  approvals: [],
};

const EMPTY_OVERVIEW: DeployOverview = {
  activeProfileId: null,
  providers: [],
  accounts: [],
  mappings: {},
  deployments: [],
  approvals: [],
};

vi.mock("../../localApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../localApi")>()),
  ensureLocalApi: () => ({ dialogs: { confirm: async () => true } }),
}));

const mocks = vi.hoisted(() => ({
  overview: null as DeployOverview | null,
  overviewAll: null as DeployOverview | null,
  agentInstances: null as ReadonlyArray<ServerProvider> | null,
  cliStatus: null as DeployCliStatus | null,
  cliLogin: null as DeployCliLoginEvent | null,
  domains: [] as DeployDomain[],
  cliStatusInputs: [] as Array<unknown>,
  cliLoginInputs: [] as Array<unknown>,
  commandCalls: [] as Array<{ readonly name: string; readonly input: unknown }>,
  refreshCalls: [] as Array<string>,
  plugins: [] as ReadonlyArray<PluginInfo>,
  canManagePlugins: true,
  updateError: null as string | null,
  setEnabledResponse: null as
    | { readonly _tag: "Success"; readonly value: { readonly plugins: ReadonlyArray<PluginInfo> } }
    | { readonly _tag: "Failure"; readonly cause: unknown }
    | null,
  linkResponse: {
    _tag: "Success" as const,
    value: {
      accountId: "acc-new",
      result: {
        _tag: "linked" as const,
        accountLabel: "new-team",
      },
    },
  } as
    | {
        readonly _tag: "Success";
        readonly value: {
          readonly accountId: string;
          readonly existing?: boolean;
          readonly result:
            | { readonly _tag: "linked"; readonly accountLabel: string }
            | { readonly _tag: "pending"; readonly authorizeUrl: string };
        };
      }
    | { readonly _tag: "Failure"; readonly cause: unknown },
  startResponse: {
    _tag: "Success" as const,
    value: {
      _tag: "approval-required" as const,
      approval: {
        id: "appr-1",
        projectId: "project-1",
        pluginId: "vercel",
        accountId: "acc-biz",
        targetName: "acme-web",
        environment: "production",
        branch: "feat/v2",
        directory: "/work/acme",
        threadId: "thread-ask",
        requestedAt: "2026-11-27T02:00:00.000Z",
      },
    },
  },
}));

const allowLink = Atom.make(true);
const allowPlugins = Atom.make(true);
const denyPlugins = Atom.make(false);

vi.mock("../../state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/server")>();
  return {
    ...original,
    serverEnvironment: {
      ...original.serverEnvironment,
      plugins: () => {
        if (!mocks.canManagePlugins) throw new Error("Unexpected plugin subscription");
        return { __query: "plugins" };
      },
      pluginsSetEnabled: {
        __name: "pluginsSetEnabled",
        permissionAtom: () => (mocks.canManagePlugins ? allowPlugins : denyPlugins),
      },
    },
  };
});

vi.mock("../../state/deploy", () => {
  const makeCommand = (name: string) => ({
    __name: name,
    permissionAtom: () => allowLink,
  });
  return {
    deployEnvironment: {
      overview: (arg?: { readonly input?: { readonly includeOtherProfiles?: boolean } }) => ({
        __query: "overview",
        includeOtherProfiles: arg?.input?.includeOtherProfiles === true,
      }),
      providerProjects: () => ({ __query: "providerProjects" }),
      deploymentStatus: () => ({ __query: "deploymentStatus" }),
      domains: () => ({ __query: "domains" }),
      discover: () => ({ __query: "discover" }),
      logs: () => ({ __query: "logs" }),
      cliStatus: (arg?: { readonly input?: unknown }) => {
        mocks.cliStatusInputs.push(arg?.input);
        return { __query: "cli-status" };
      },
      cliLogin: (arg?: { readonly input?: unknown }) => {
        mocks.cliLoginInputs.push(arg?.input);
        return { __query: "cli-login" };
      },
      cliLoginPermissions: makeCommand("cli-login"),
      cliInstall: makeCommand("cli-install"),
      link: makeCommand("link"),
      unlink: makeCommand("unlink"),
      updateAccount: makeCommand("updateAccount"),
      mapProject: makeCommand("mapProject"),
      linkExisting: makeCommand("linkExisting"),
      start: makeCommand("start"),
      decideApproval: makeCommand("decideApproval"),
      rollback: makeCommand("rollback"),
      setEnv: makeCommand("setEnv"),
    },
  };
});

vi.mock("../../state/query", () => ({
  useEnvironmentQueryRefresh: (atom: { readonly __query?: string } | null) => ({
    refresh: () => mocks.refreshCalls.push(`${atom?.__query}-refresh`),
    isPending: () => false,
  }),
  useEnvironmentQueryRefreshIfShown: () => (atom: { readonly __query?: string }) =>
    mocks.refreshCalls.push(`${atom.__query}-if-shown`),
  useEnvironmentQuery: (
    atom: { readonly __query?: string; readonly includeOtherProfiles?: boolean } | null,
  ) => {
    if (atom?.__query === "overview") {
      return {
        data:
          atom.includeOtherProfiles === true
            ? (mocks.overviewAll ?? mocks.overview)
            : mocks.overview,
        error: null,
        isPending: false,
        isSuccess: true,
        refresh: () => mocks.refreshCalls.push("overview"),
      };
    }
    if (atom?.__query === "plugins") {
      return {
        data: { plugins: mocks.plugins },
        error: null,
        isPending: false,
        refresh: () => {},
      };
    }
    if (atom?.__query === "cli-status" || atom?.__query === "cli-login") {
      return {
        data: atom.__query === "cli-status" ? mocks.cliStatus : mocks.cliLogin,
        error: null,
        isPending: false,
        refresh: () => {},
      };
    }
    if (atom?.__query === "providerProjects") {
      return {
        data: [{ id: "prj_1", name: "acme-web", kind: "vercel-project" }],
        error: null,
        isPending: false,
        refresh: () => {},
      };
    }
    if (atom?.__query === "discover") {
      return {
        data: {
          targets: [
            {
              accountId: "acc-biz",
              pluginId: "vercel",
              project: { id: "prj_found", name: "acme-site", kind: "vercel-project" },
              match: "repository",
            },
          ],
          failures: [],
        },
        error: null,
        isPending: false,
        isSuccess: true,
        refresh: () => {},
      };
    }
    if (atom?.__query === "domains") {
      return {
        data: mocks.domains,
        error: null,
        isPending: false,
        isSuccess: true,
        refresh: () => {},
      };
    }
    if (atom?.__query === "logs") {
      return {
        data: ["Building...", "Deployment ready"],
        error: null,
        isPending: false,
        isSuccess: true,
        refresh: () => {},
      };
    }
    return { data: [], error: null, isPending: false, isSuccess: true, refresh: () => {} };
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (cmd: { readonly __name?: string }) => async (arg: { readonly input: unknown }) => {
      const name = cmd.__name ?? "unknown";
      mocks.commandCalls.push({ name, input: arg.input });
      if (name === "updateAccount" && mocks.updateError) {
        return { _tag: "Failure", cause: Cause.fail(new Error(mocks.updateError)) };
      }
      if (name === "start") return mocks.startResponse;
      if (name === "link") return mocks.linkResponse;
      if (name === "pluginsSetEnabled") {
        return mocks.setEnabledResponse ?? { _tag: "Success" as const, value: { plugins: [] } };
      }
      if (name === "rollback") {
        return { _tag: "Success" as const, value: { deploymentId: "dpl-prev" } };
      }
      return { _tag: "Success" as const, value: undefined };
    },
}));

vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    search: { project: "acme" },
    environment: {
      environmentId: ENV,
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: { plugins: true } } },
    },
  }),
  useOptionalSettingsScope: () => null,
}));

const agentInstance: ServerProvider = {
  instanceId: ProviderInstanceId.make("inst-new"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude (new account)",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-27T00:00:00.000Z",
  models: [{ slug: "claude-sonnet", name: "Claude Sonnet", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironmentProviders: () => new Map([[ENV, mocks.agentInstances ?? [agentInstance]]]),
}));

vi.mock("../../state/entities", () => ({
  useProfileProjects: <T,>(projects: ReadonlyArray<T>) => projects,
  useProjects: () => [
    { id: "scratch", environmentId: ENV, title: "No project", isScratch: true, archivedAt: null },
    {
      id: PROJECT,
      environmentId: ENV,
      title: "Acme Web",
      workspaceRoot: "/work/acme",
      archivedAt: null,
    },
  ],
  useServerConfigs: () => new Map(),
}));

vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: (
    _environmentId: EnvironmentId,
    select: (settings: {
      accountProfiles: ReadonlyArray<{ id: AccountProfileId; name: string }>;
    }) => unknown,
  ) =>
    select({
      accountProfiles: [
        { id: WORK, name: "Work" },
        { id: HOME, name: "Home" },
      ],
    }),
  usePrimarySettingsAvailable: () => true,
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE: "",
}));

function setup(overview: DeployOverview = OVERVIEW, overviewAll: DeployOverview | null = null) {
  mocks.domains = [];
  mocks.overview = overview;
  mocks.overviewAll = overviewAll;
  mocks.agentInstances = null;
  mocks.cliStatus = null;
  mocks.cliLogin = null;
  mocks.cliStatusInputs = [];
  mocks.cliLoginInputs = [];
  mocks.commandCalls = [];
  mocks.refreshCalls = [];
  mocks.plugins = [];
  mocks.canManagePlugins = true;
  mocks.updateError = null;
  mocks.setEnabledResponse = null;
  mocks.linkResponse = {
    _tag: "Success",
    value: {
      accountId: "acc-new",
      result: {
        _tag: "linked",
        accountLabel: "new-team",
      },
    },
  };
}

const bundledPlugin = (
  id: string,
  name: string,
  state: PluginInfo["state"],
  message: string | null = null,
): PluginInfo => ({
  manifest: {
    id: PluginId.make(id),
    name,
    description: `${name} deploys.`,
    version: "1.0.0",
    unofficial: false,
    externalServices: [],
    capabilities: ["deploy:provider"],
    httpRoutes: [],
  },
  origin: "bundled",
  enabled: state !== "disabled",
  state,
  message,
});

const offDokploy: DeployOverview = {
  ...EMPTY_OVERVIEW,
  providers: [
    {
      pluginId: PluginId.make("dokploy"),
      label: "Dokploy",
      icon: null,
      running: false,
      origin: "plugin",
    },
  ],
};

const dockerProvider = (running: boolean): DeployOverview["providers"][number] => ({
  pluginId: PluginId.make("docker"),
  label: "Docker",
  icon: "container",
  running,
  origin: "plugin",
  singleAccount: true,
});

describe("DeploySettingsPanel", () => {
  it("shows the p0server hostname but masks the one-time code and submits the pairing link", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("p0server"),
          label: "Your server (p0server)",
          icon: null,
          running: true,
        },
      ],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: "Your server (p0server)" }));
    await userEvent.click(dialog.getByRole("button", { name: /^Next with/ }));
    const field = dialog.getByLabelText("Pairing link or p0s connect line");
    const token = "https://panel.example.com/#pair=ABCD-EFGH-JKLM";
    await userEvent.fill(field, token);
    await expect.element(field).toHaveAttribute("type", "password");
    await expect.element(dialog.getByText("Server: panel.example.com")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Link", exact: true }));
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: { pluginId: "p0server", token },
    });
  });

  it("shows an empty state and keeps unavailable providers in the picker", async () => {
    setup(EMPTY_OVERVIEW);
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await expect.element(page.getByText("Not set up")).toBeVisible();
    expect(page.getByText("Docker on this machine").elements()).toHaveLength(0);
    expect(page.getByText("Acme Web").elements()).toHaveLength(0);

    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await expect.element(dialog.getByRole("radio", { name: "Vercel" })).toBeDisabled();
    await expect.element(dialog.getByRole("radio", { name: "Cloudflare" })).toBeDisabled();
    expect(dialog.getByRole("radio", { name: "Docker on this machine" }).elements()).toHaveLength(
      0,
    );
    await expect
      .element(dialog.getByRole("radio", { name: "Your server (p0server)" }))
      .toBeDisabled();
    await expect.element(dialog.getByRole("radio", { name: "Remote server (SSH)" })).toBeDisabled();
    await expect.element(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
    await expect.element(dialog.getByRole("link", { name: "Plugins" })).toBeVisible();
  });

  it("keeps connected services in their original categories and allows additional accounts where supported", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      activeProfileId: WORK,
      providers: [
        { pluginId: PluginId.make("vercel"), label: "Vercel", icon: null, running: true },
        { pluginId: PluginId.make("cloudflare"), label: "Cloudflare", icon: null, running: true },
        {
          pluginId: PluginId.make("p0deploy"),
          label: "Remote server (SSH)",
          icon: null,
          running: true,
          singleAccount: true,
        },
      ],
      accounts: [
        OVERVIEW.accounts[0]!,
        {
          ...OVERVIEW.accounts[0]!,
          id: "acc-ssh",
          pluginId: PluginId.make("p0deploy"),
          label: "SSH servers",
          teamId: null,
        },
      ],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await expect.element(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
    const radios = dialog.getByRole("radio").elements();
    const indexOf = (text: string) =>
      radios.findIndex((el) => (el.textContent ?? "").includes(text));
    expect(indexOf("Cloudflare")).toBeGreaterThan(-1);
    expect(indexOf("Vercel")).toBe(0);
    expect(indexOf("Cloudflare")).toBe(1);
    await expect.element(dialog.getByRole("radio", { name: /Vercel/ })).toBeEnabled();
    await expect.element(dialog.getByRole("heading", { name: "Hosting services" })).toBeVisible();
    expect(dialog.getByRole("heading", { name: "Already linked" }).elements()).toHaveLength(0);
    await expect.element(dialog.getByText("Deploy to Cloudflare with Wrangler")).toBeVisible();
    expect(dialog.getByText("Linked", { exact: true }).elements()).toHaveLength(0);
    await userEvent.click(dialog.getByRole("radio", { name: /Cloudflare/ }));
    await expect
      .element(dialog.getByRole("button", { name: "Next with Cloudflare" }))
      .toBeEnabled();
    await expect
      .element(dialog.getByText("Deploy a site or app to a Vercel project"))
      .toBeVisible();
    await expect
      .element(dialog.getByRole("radio", { name: /Remote server \(SSH\)/ }))
      .toBeDisabled();
    await expect.element(dialog.getByText("Only one connection is supported")).toBeVisible();
  });

  it("respects single-account limits across profiles without moving providers when Show all is on", async () => {
    const plain: DeployOverview = {
      ...EMPTY_OVERVIEW,
      activeProfileId: WORK,
      otherProfileAccountCount: 2,
      providers: [
        { pluginId: PluginId.make("vercel"), label: "Vercel", icon: null, running: true },
        { pluginId: PluginId.make("cloudflare"), label: "Cloudflare", icon: null, running: true },
        {
          pluginId: PluginId.make("p0deploy"),
          label: "Remote server (SSH)",
          icon: null,
          running: true,
          singleAccount: true,
        },
      ],
      accounts: [],
    };
    setup(plain, {
      ...plain,
      otherProfileAccounts: [
        OVERVIEW.accounts[0]!,
        {
          ...OVERVIEW.accounts[0]!,
          id: "acc-ssh",
          pluginId: PluginId.make("p0deploy"),
          label: "SSH servers",
          teamId: null,
        },
      ],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Show all", exact: true }));
    await expect.element(page.getByTestId("deploy-account-acc-biz")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    const radios = dialog.getByRole("radio").elements();
    const indexOf = (text: string) =>
      radios.findIndex((el) => (el.textContent ?? "").includes(text));
    expect(indexOf("Vercel")).toBe(0);
    expect(indexOf("Cloudflare")).toBe(1);
    await expect.element(dialog.getByRole("radio", { name: /Vercel/ })).toBeEnabled();
    await expect
      .element(dialog.getByText("Deploy a site or app to a Vercel project"))
      .toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
    await expect
      .element(dialog.getByRole("radio", { name: /Remote server \(SSH\)/ }))
      .toBeDisabled();
    await expect.element(dialog.getByText("Only one connection is supported")).toBeVisible();
  });

  it("explains a turned-off bundled plugin and turns it on from the wizard", async () => {
    setup(offDokploy);
    mocks.plugins = [bundledPlugin("dokploy", "Dokploy", "disabled")];
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await expect.element(dialog.getByText("Connect to your Dokploy dashboard")).toBeVisible();
    await userEvent.click(dialog.getByRole("radio", { name: /Dokploy/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Turn on Dokploy" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "pluginsSetEnabled",
      input: { pluginId: PluginId.make("dokploy"), enabled: true },
    });
    expect(mocks.refreshCalls).toContain("overview-refresh");
  });

  it("shows why a bundled plugin failed to turn on", async () => {
    setup(offDokploy);
    mocks.plugins = [bundledPlugin("dokploy", "Dokploy", "disabled")];
    mocks.setEnabledResponse = {
      _tag: "Success",
      value: { plugins: [bundledPlugin("dokploy", "Dokploy", "failed", "Port in use.")] },
    };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await userEvent.click(dialog.getByRole("radio", { name: /Dokploy/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Turn on Dokploy" }));
    await expect.element(dialog.getByRole("alert")).toHaveTextContent("Port in use.");
    expect(mocks.refreshCalls).not.toContain("overview-refresh");
  });

  it("keeps a turned-off plugin disabled, with the reason, without plugin permission", async () => {
    setup(offDokploy);
    mocks.plugins = [bundledPlugin("dokploy", "Dokploy", "disabled")];
    mocks.canManagePlugins = false;
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await expect.element(dialog.getByRole("radio", { name: /Dokploy/ })).toBeDisabled();
    await expect
      .element(dialog.getByText("Turned off. Ask someone who can manage plugins to turn it on."))
      .toBeVisible();
    expect(dialog.getByRole("button", { name: "Turn on Dokploy" }).elements()).toHaveLength(0);
  });

  it("enables SSH directly without asking for account credentials or deploying", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("p0deploy"),
          label: "Remote server (SSH)",
          running: true,
          singleAccount: true,
          icon: null,
        },
      ],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await userEvent.click(dialog.getByRole("radio", { name: /Remote server/ }));
    await expect.element(dialog.getByText(/No server is contacted/)).toBeVisible();
    expect(mocks.commandCalls).toHaveLength(0);
    await userEvent.click(dialog.getByRole("button", { name: "Enable SSH deployments" }));
    expect(mocks.commandCalls).toEqual([{ name: "link", input: { pluginId: "p0deploy" } }]);
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("enables only the Docker plugin before checking the configured engine", async () => {
    setup({ ...EMPTY_OVERVIEW, providers: [dockerProvider(false)] });
    mocks.plugins = [bundledPlugin("docker", "Docker", "disabled")];
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await userEvent.click(dialog.getByRole("radio", { name: /Docker/ }));
    await expect
      .element(dialog.getByText(/active Docker context, including OrbStack/))
      .toBeVisible();
    expect(mocks.commandCalls).toHaveLength(0);
    mocks.setEnabledResponse = {
      _tag: "Success",
      value: { plugins: [bundledPlugin("docker", "Docker", "running")] },
    };
    await userEvent.click(dialog.getByRole("button", { name: "Enable Docker plugin" }));
    expect(mocks.commandCalls).toEqual([
      { name: "pluginsSetEnabled", input: { pluginId: "docker", enabled: true } },
      { name: "link", input: { pluginId: "docker" } },
    ]);
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("links this machine's Docker Engine without asking for a token", async () => {
    setup({ ...EMPTY_OVERVIEW, providers: [dockerProvider(true)] });
    mocks.linkResponse = {
      _tag: "Success",
      value: { accountId: "acc-docker", result: { _tag: "linked", accountLabel: "Docker 27" } },
    };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await userEvent.click(dialog.getByRole("radio", { name: /Docker/ }));
    expect(dialog.getByRole("button", { name: "Advanced" }).elements()).toHaveLength(0);
    await userEvent.click(dialog.getByRole("button", { name: "Connect Docker" }));
    await expect.element(dialog).not.toBeInTheDocument();
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: { pluginId: PluginId.make("docker") },
    });
  });

  it("shows why Docker could not be linked", async () => {
    setup({ ...EMPTY_OVERVIEW, providers: [dockerProvider(true)] });
    mocks.linkResponse = {
      _tag: "Failure",
      cause: Cause.fail(new Error("Docker is not running.")),
    };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog", { name: "Add deploy provider" });
    await userEvent.click(dialog.getByRole("radio", { name: /Docker/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Connect Docker" }));
    await expect.element(dialog.getByRole("alert")).toHaveTextContent("Docker is not running.");
  });

  it("uses plugin link fields without hiding the required URL behind Advanced", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("dokploy"),
          label: "Dokploy",
          icon: null,
          running: true,
          origin: "plugin",
          link: {
            accountIdLabel: "Dokploy URL",
            accountIdPlaceholder: "https://dokploy.example.com",
            tokenLabel: "API key",
            hint: "Enter your Dokploy URL and API key.",
          },
        },
      ],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: "Dokploy" }));
    await userEvent.click(dialog.getByRole("button", { name: /^Next with Dokploy/ }));
    await expect.element(dialog.getByText("Enter your Dokploy URL and API key.")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Link", exact: true })).toBeDisabled();
    await userEvent.fill(dialog.getByLabelText("Dokploy URL"), "https://dokploy.example.com");
    await userEvent.fill(dialog.getByLabelText("API key"), "fixture-key");
    await userEvent.click(dialog.getByRole("button", { name: "Link", exact: true }));
    await expect.element(dialog.getByRole("button", { name: "Done" })).toBeVisible();
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: {
        pluginId: PluginId.make("dokploy"),
        teamId: "https://dokploy.example.com",
        token: "fixture-key",
      },
    });
  });

  it("says the sign-in was updated when relinking refreshes an existing account", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("dokploy"),
          label: "Dokploy",
          icon: null,
          running: true,
          origin: "plugin",
          link: {
            accountIdLabel: "Dokploy URL",
            accountIdPlaceholder: "https://dokploy.example.com",
            tokenLabel: "API key",
            hint: "Enter your Dokploy URL and API key.",
          },
        },
      ],
    });
    mocks.linkResponse = {
      _tag: "Success",
      value: {
        accountId: "acc-existing",
        existing: true,
        result: { _tag: "linked", accountLabel: "dokploy.example.com" },
      },
    };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: "Dokploy" }));
    await userEvent.click(dialog.getByRole("button", { name: /^Next with Dokploy/ }));
    await userEvent.fill(dialog.getByLabelText("Dokploy URL"), "https://dokploy.example.com");
    await userEvent.fill(dialog.getByLabelText("API key"), "fixture-key");
    await userEvent.click(dialog.getByRole("button", { name: "Link", exact: true }));
    await expect.element(dialog.getByText("Already linked; updated its sign-in.")).toBeVisible();
  });

  it("prefills the Dokploy URL when relinking an expired account", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("dokploy"),
          label: "Dokploy",
          icon: null,
          running: true,
          link: {
            accountIdLabel: "Dokploy URL",
            accountIdPlaceholder: "https://dokploy.example.com",
            tokenLabel: "API key",
            hint: "Enter your Dokploy URL and API key.",
          },
        },
      ],
      accounts: [
        {
          ...OVERVIEW.accounts[1]!,
          pluginId: PluginId.make("dokploy"),
          teamId: "https://dokploy.example.com",
        },
      ],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await expect
      .element(page.getByRole("textbox", { name: "Dokploy URL" }))
      .toHaveValue("https://dokploy.example.com");
  });

  it("shows CLI sign-in and offers tokens only under Advanced", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("cloudflare"),
          label: "Cloudflare",
          icon: null,
          running: true,
          cliAuth: true,
        },
      ],
    });
    mocks.cliStatus = { state: "missing" };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: "Cloudflare" }));
    await userEvent.click(dialog.getByRole("button", { name: /^Next with Cloudflare/ }));
    await expect
      .element(dialog.getByText("wrangler isn't installed on the deploy host."))
      .toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Check again" })).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Install wrangler" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "cli-install",
      input: { pluginId: PluginId.make("cloudflare") },
    });
    expect(dialog.getByLabelText("Cloudflare access token").elements()).toHaveLength(0);
    await userEvent.click(dialog.getByRole("button", { name: "Advanced", exact: true }));
    await userEvent.fill(dialog.getByLabelText("Cloudflare access token"), "test-token");
    await userEvent.click(dialog.getByRole("button", { name: "Link with access token" }));
    await expect.element(dialog.getByRole("button", { name: "Done" })).toBeVisible();
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: { pluginId: PluginId.make("cloudflare"), token: "test-token" },
    });
  });

  it("can replace a stale Vercel CLI session after a failed check", async () => {
    const overview: DeployOverview = {
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("vercel"),
          label: "Vercel",
          icon: "triangle",
          running: true,
          cliAuth: true,
        },
      ],
    };
    setup(overview);
    mocks.cliStatus = { state: "error" };
    const authorizationUrl = "https://vercel.com/oauth/device?user_code=ABCD-EFGH";
    mocks.cliLogin = { state: "waiting", authorizationUrl };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });

    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: "Vercel" }));
    await userEvent.click(dialog.getByRole("button", { name: /^Next with Vercel/ }));
    const signIn = dialog.getByRole("button", { name: "Sign in", exact: true });
    await expect.element(dialog.getByRole("button", { name: "Check again" })).toBeVisible();
    await userEvent.click(signIn);
    await expect
      .element(dialog.getByRole("link", { name: "Open browser" }))
      .toHaveAttribute("href", authorizationUrl);
  });

  it("starts, cancels and completes sign-in, then shows the linked instance", async () => {
    const overview: DeployOverview = {
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("vercel"),
          label: "Vercel",
          icon: "triangle",
          running: true,
          cliAuth: true,
        },
      ],
    };
    setup(overview);
    mocks.cliStatus = { state: "signed-out" };
    const authorizationUrl = "https://vercel.com/oauth/device?user_code=ABCD-EFGH";
    mocks.cliLogin = { state: "waiting", authorizationUrl };
    await using screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });

    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: "Vercel" }));
    await userEvent.click(dialog.getByRole("button", { name: /^Next with Vercel/ }));
    const signIn = dialog.getByRole("button", { name: "Sign in", exact: true });
    await userEvent.click(signIn);
    await expect
      .element(dialog.getByRole("link", { name: "Open browser" }))
      .toHaveAttribute("href", authorizationUrl);
    await expect.element(dialog.getByLabelText("Provider sign-in terminal")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel sign-in" }));
    await expect.element(signIn).toBeVisible();

    mocks.cliLogin = { state: "linked", accountId: "acc-biz", accountLabel: "acme-team" };
    await userEvent.click(signIn);
    await expect.element(dialog.getByText("Signed in as acme-team")).toBeVisible();
    expect(mocks.refreshCalls).toContain("overview");
    expect(mocks.refreshCalls).toContain("overview-if-shown");

    mocks.overview = { ...overview, accounts: [{ ...OVERVIEW.accounts[0]!, auth: "cli" }] };
    await screen.rerender(<DeploySettingsPanel preselect={{}} />);
    await userEvent.click(dialog.getByRole("button", { name: "Done" }));
    await expect.element(page.getByText("Signed in as acme-team")).toBeVisible();
    await expect.element(page.getByText(/team_a/)).not.toBeInTheDocument();
    await expect.element(page.getByRole("switch", { name: "Enable Business-A" })).toBeChecked();
  });

  it("can reuse the account already signed in on the deploy host", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("vercel"),
          label: "Vercel",
          icon: null,
          running: true,
          cliAuth: true,
        },
      ],
    });
    mocks.cliStatus = { state: "signed-in", label: "Example Team", teamId: "team_example" };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });

    await userEvent.click(page.getByRole("button", { name: "Add deploy provider" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: "Vercel" }));
    await userEvent.click(dialog.getByRole("button", { name: /^Next with Vercel/ }));
    await expect
      .element(dialog.getByText("The vercel CLI is signed in as Example Team on the deploy host."))
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Use this account" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: { pluginId: PluginId.make("vercel"), auth: "cli" },
    });
    await expect.element(dialog.getByRole("button", { name: "Done" })).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Done" }));
    expect(mocks.refreshCalls).toContain("overview-refresh");
  });

  it("reconnects an existing CLI account when the host session matches", async () => {
    setup({
      ...OVERVIEW,
      providers: [{ ...OVERVIEW.providers[0]!, cliAuth: true }],
      accounts: [
        {
          ...OVERVIEW.accounts[1]!,
          auth: "cli",
          teamId: "team_example",
          status: { state: "expired", accountLabel: "hwtw", message: "Sign in again." },
        },
      ],
    });
    mocks.cliStatus = {
      state: "signed-in",
      label: "hwtw",
      teamId: "team_example",
      matchesAccount: true,
    };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await expect
      .element(page.getByText("The vercel CLI is signed in as hwtw on the deploy host."))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Reconnect with this account" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: { accountId: "acc-old", pluginId: PluginId.make("vercel"), auth: "cli" },
    });
  });

  it("offers sign-in or a separate account when the host CLI identity differs", async () => {
    setup({
      ...OVERVIEW,
      providers: [{ ...OVERVIEW.providers[0]!, cliAuth: true }],
      accounts: [{ ...OVERVIEW.accounts[1]!, auth: "cli" }],
    });
    mocks.cliStatus = {
      state: "signed-in",
      label: "hwtw",
      teamId: "team_example",
      matchesAccount: false,
    };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await expect
      .element(page.getByText("The vercel CLI is signed in as hwtw, not the account linked here."))
      .toBeVisible();
    expect(
      page.getByRole("button", { name: "Reconnect with this account" }).elements(),
    ).toHaveLength(0);
    expect(mocks.cliStatusInputs).toContainEqual({
      pluginId: PluginId.make("vercel"),
      accountId: "acc-old",
    });

    await userEvent.click(page.getByRole("button", { name: "Sign in to the linked account" }));
    expect(
      mocks.cliLoginInputs.some((input) => {
        const value = input as { readonly accountId?: string; readonly pluginId?: string };
        return value.accountId === "acc-old" && value.pluginId === PluginId.make("vercel");
      }),
    ).toBe(true);
  });

  it("adds the mismatched host CLI identity as a separate account without redirecting mappings", async () => {
    setup({
      ...OVERVIEW,
      providers: [{ ...OVERVIEW.providers[0]!, cliAuth: true }],
      accounts: [{ ...OVERVIEW.accounts[1]!, auth: "cli" }],
    });
    mocks.cliStatus = {
      state: "signed-in",
      label: "hwtw",
      teamId: "team_example",
      matchesAccount: false,
    };
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Add as separate account" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: { pluginId: PluginId.make("vercel"), auth: "cli" },
    });
    expect(
      mocks.commandCalls.some(
        (call) =>
          call.name === "link" &&
          typeof call.input === "object" &&
          call.input !== null &&
          "accountId" in call.input,
      ),
    ).toBe(false);
    expect(mocks.commandCalls.some((call) => call.name === "mapProject")).toBe(false);
  });

  it("keeps account settings collapsed and supports enablement, profiles, rename and sign-out", async () => {
    setup();
    await using screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await expect.element(page.getByRole("heading", { name: "Deploy accounts" })).toBeVisible();
    expect(page.getByRole("button", { name: "Deploy", exact: true }).elements()).toHaveLength(0);
    await expect.element(page.getByText("Signed in as acme-team")).toBeVisible();
    await expect.element(page.getByText("Sign-in expired")).toBeVisible();
    await expect.element(page.getByText("Token lacks the domains scope.")).toBeVisible();
    await expect
      .element(page.getByText("The access token must allow deployments to this Vercel team."))
      .toBeVisible();
    await expect.element(page.getByText(/team_a/)).not.toBeInTheDocument();
    await expect.element(page.getByText("Current profile: Work")).toBeVisible();

    const enable = page.getByRole("switch", { name: "Enable Business-A" });
    await userEvent.click(enable);
    expect(mocks.commandCalls).toContainEqual({
      name: "updateAccount",
      input: { accountId: "acc-biz", enabled: false },
    });

    await expect
      .element(page.getByRole("textbox", { name: "Display name for Business-A" }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Manage Business-A" }));
    const work = page.getByRole("checkbox", { name: "Work", exact: true });
    const home = page.getByRole("checkbox", { name: "Home", exact: true });
    const save = page.getByRole("button", { name: "Save changes", exact: true });
    await userEvent.click(work);
    await expect.element(save).toBeDisabled();
    await userEvent.click(home);
    await expect.element(page.getByText(/After saving, choose Show all/)).toBeVisible();
    expect(mocks.commandCalls.filter(({ name }) => name === "updateAccount")).toHaveLength(1);
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await expect.element(work).toBeChecked();
    await expect.element(home).not.toBeChecked();
    await userEvent.click(home);
    await expect
      .element(page.getByRole("checkbox", { name: "Also allow future profiles" }))
      .not.toBeChecked();
    mocks.updateError = "Could not save profile access";
    await userEvent.click(save);
    await expect.element(page.getByText("Could not save profile access")).toBeVisible();
    await expect.element(home).toBeChecked();
    mocks.updateError = null;
    await userEvent.click(save);
    await expect.element(save).not.toBeInTheDocument();
    expect(mocks.commandCalls).toContainEqual({
      name: "updateAccount",
      input: { accountId: "acc-biz", profileIds: [WORK, HOME] },
    });

    const name = page.getByRole("textbox", { name: "Display name for Business-A" });
    await userEvent.fill(name, "Business Primary");
    await userEvent.keyboard("{Enter}");
    expect(mocks.commandCalls).toContainEqual({
      name: "updateAccount",
      input: { accountId: "acc-biz", label: "Business Primary" },
    });

    await userEvent.click(page.getByRole("button", { name: "Sign out" }));
    expect(mocks.commandCalls).toContainEqual({ name: "unlink", input: { accountId: "acc-biz" } });
    mocks.overview = { ...OVERVIEW, activeProfileId: HOME, accounts: [OVERVIEW.accounts[1]!] };
    await screen.rerender(<DeploySettingsPanel preselect={{}} />);
    expect(enable.elements()).toHaveLength(0);
    await expect.element(page.getByText("Current profile: Home")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Manage Legacy" }));
    const future = page.getByRole("checkbox", { name: "Also allow future profiles" });
    await expect.element(future).toBeChecked();
    await userEvent.click(work);
    await userEvent.click(save);
    expect(mocks.commandCalls).toContainEqual({
      name: "updateAccount",
      input: { accountId: "acc-old", profileIds: [HOME] },
    });
    await userEvent.click(work);
    await expect.element(future).not.toBeChecked();
    await userEvent.click(future);
    await userEvent.click(save);
    expect(mocks.commandCalls.at(-1)).toEqual({
      name: "updateAccount",
      input: { accountId: "acc-old", profileIds: [] },
    });
    mocks.overview = { ...mocks.overview!, otherProfileAccountCount: 1 };
    mocks.overviewAll = { ...mocks.overview, otherProfileAccounts: [OVERVIEW.accounts[0]!] };
    await screen.rerender(<DeploySettingsPanel preselect={{}} />);
    await userEvent.click(page.getByRole("button", { name: "Show all", exact: true }));
    await expect.element(page.getByTestId("deploy-account-acc-biz")).toBeVisible();
    mocks.overview = { ...mocks.overview, otherProfileAccountCount: 0 };
    mocks.overviewAll = mocks.overview;
    await screen.rerender(<DeploySettingsPanel preselect={{}} />);
    await userEvent.click(page.getByRole("button", { name: "Show current profile", exact: true }));
    await expect.element(page.getByText("Current profile: Home")).toBeVisible();
  });

  it("re-pins a publishing account whose instance is gone without signing out", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      activeProfileId: WORK,
      providers: [
        {
          pluginId: PluginId.make("claude-artifacts"),
          label: "Claude Artifacts",
          icon: null,
          running: true,
          agentDriver: ProviderDriverKind.make("claudeAgent"),
        },
      ],
      accounts: [
        {
          id: "acc-artifacts",
          pluginId: PluginId.make("claude-artifacts"),
          label: "Site publisher",
          teamId: "inst-old",
          profileIds: [WORK],
          createdAt: "2026-11-27T00:00:00.000Z",
          status: {
            state: "error",
            accountLabel: null,
            message:
              "The Claude account this was linked with is no longer set up. Reconnect this deploy account in Deploy settings with another publishing account.",
          },
        },
      ],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await expect.element(page.getByRole("radio", { name: "Claude (new account)" })).toBeVisible();
    // The old pin is gone, so nothing is preselected: picking is a deliberate click.
    await expect.element(page.getByRole("button", { name: "Link", exact: true })).toBeDisabled();
    await userEvent.click(page.getByRole("radio", { name: "Claude (new account)" }));
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: {
        pluginId: PluginId.make("claude-artifacts"),
        accountId: "acc-artifacts",
        teamId: "inst-new",
      },
    });
  });

  it("preselects the pinned instance when reconnecting a publishing account", async () => {
    setup({
      ...EMPTY_OVERVIEW,
      activeProfileId: WORK,
      providers: [
        {
          pluginId: PluginId.make("claude-artifacts"),
          label: "Claude Artifacts",
          icon: null,
          running: true,
          agentDriver: ProviderDriverKind.make("claudeAgent"),
        },
      ],
      accounts: [
        {
          id: "acc-artifacts",
          pluginId: PluginId.make("claude-artifacts"),
          label: "Site publisher",
          teamId: "inst-new",
          profileIds: [WORK],
          createdAt: "2026-11-27T00:00:00.000Z",
          status: { state: "expired", accountLabel: null, message: "Sign in again." },
        },
      ],
    });
    // A usable instance sorts first, so only pin preselection can pick inst-new here.
    mocks.agentInstances = [
      {
        ...agentInstance,
        instanceId: ProviderInstanceId.make("inst-first"),
        displayName: "Claude (first account)",
      },
      agentInstance,
    ];
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await expect.element(page.getByRole("radio", { name: "Claude (new account)" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Link", exact: true })).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    expect(mocks.commandCalls).toContainEqual({
      name: "link",
      input: {
        pluginId: PluginId.make("claude-artifacts"),
        accountId: "acc-artifacts",
        teamId: "inst-new",
      },
    });
  });

  it("hides other profiles as soon as the manage permission goes away", async () => {
    const plain = { ...OVERVIEW, otherProfileAccountCount: 1 };
    setup(plain, {
      ...plain,
      otherProfileAccounts: [
        {
          ...OVERVIEW.accounts[1]!,
          id: "acc-hidden",
          profileIds: [AccountProfileId.make("deleted")],
        },
      ],
    });
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <DeploySettingsPanel preselect={{}} />
      </RegistryContext.Provider>,
      { router: "/settings/deploy" },
    );
    await userEvent.click(page.getByRole("button", { name: "Show all", exact: true }));
    await userEvent.click(
      page.getByTestId("deploy-account-acc-hidden").getByRole("button", { name: "Manage Legacy" }),
    );
    await expect.element(page.getByText("Select at least one profile.")).toBeVisible();
    await expect
      .element(page.getByRole("checkbox", { name: "Work", exact: true }))
      .not.toBeChecked();

    await act(() => registry.set(allowLink, false));
    expect(page.getByTestId("deploy-account-acc-hidden").elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Show all", exact: true }).elements()).toHaveLength(0);
    await expect.element(page.getByText("Current profile: Work")).toBeVisible();
  });

  it("offers the target picker in the selected project's Deploy dialog", async () => {
    setup({ ...OVERVIEW, mappings: {} });
    await using screen = await render(
      <DeploySettingsPanel preselect={{ projectId: PROJECT, branch: "feature" }} />,
      {
        router: "/settings/deploy",
      },
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Deploy Acme Web")).toBeVisible();
    await userEvent.click(dialog.getByRole("combobox", { name: "Deploy target" }));
    await userEvent.click(page.getByRole("option", { name: /acme-web/ }));
    expect(mocks.commandCalls).toContainEqual({
      name: "mapProject",
      input: {
        projectId: PROJECT,
        mapping: {
          accountId: "acc-biz",
          targetKind: "vercel-project",
          targetId: "prj_1",
          targetName: "acme-web",
          defaultEnvironment: "preview",
        },
      },
    });
    mocks.overview = OVERVIEW;
    await screen.rerender(
      <DeploySettingsPanel preselect={{ projectId: PROJECT, branch: "feature" }} />,
    );
    await expect
      .element(dialog.getByRole("button", { name: "Deploy to production", exact: true }))
      .toBeEnabled();
  });

  it("keeps the account screen scoped to providers and links to project settings", async () => {
    setup();
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });
    await expect
      .element(page.getByRole("combobox", { name: "Choose project" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("combobox", { name: "Deploy target" }))
      .not.toBeInTheDocument();
    const link = page.getByRole("link", { name: "Project settings" });
    await expect.element(link).toBeVisible();
    const href = new URL(link.element().getAttribute("href")!, location.origin);
    expect(href.pathname).toBe("/settings/projects");
    expect(href.searchParams.get("project")).toBe("acme");
    expect(href.searchParams.get("machine")).toBe(ENV);
  });

  it("keeps the selected project and machine when linking an account", async () => {
    setup({ ...OVERVIEW, accounts: [], mappings: {} });
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Acme Web" />,
      { router: "/settings/projects" },
    );
    const link = page.getByRole("link", { name: "Deploy settings" });
    await expect.element(link).toBeVisible();
    const href = new URL(link.element().getAttribute("href")!, location.origin);
    expect(href.pathname).toBe("/settings/deploy");
    expect(href.searchParams.get("project")).toBe("acme");
    expect(href.searchParams.get("machine")).toBe(ENV);
  });

  it("saves the default without starting a deployment or dropping the folder", async () => {
    const mapping = { ...OVERVIEW.mappings[PROJECT]!, directory: "apps/web" };
    setup({ ...OVERVIEW, mappings: { [PROJECT]: mapping } });
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Acme Web" />,
      { router: "/settings/projects" },
    );
    await expect.element(page.getByRole("radio", { name: /Production/ })).toBeChecked();
    await userEvent.click(page.getByRole("radio", { name: /Preview/ }));
    expect(mocks.commandCalls).toEqual([
      {
        name: "mapProject",
        input: {
          projectId: PROJECT,
          mapping: {
            accountId: "acc-biz",
            targetKind: "vercel-project",
            targetId: "prj_1",
            targetName: "acme-web",
            defaultEnvironment: "preview",
            directory: "apps/web",
          },
        },
      },
    ]);
  });

  it("overrides production for one preview without changing the project", async () => {
    setup();
    await using _screen = await render(<DeploySettingsPanel preselect={{ projectId: PROJECT }} />, {
      router: "/settings/deploy",
    });
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("radio", { name: /Preview/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Create preview" }));
    expect(mocks.commandCalls).toEqual([
      {
        name: "start",
        input: {
          projectId: PROJECT,
          accountId: "acc-biz",
          environment: "preview",
          sourceKind: "git",
        },
      },
    ]);
  });

  it("points to the signed-in app page and distinguishes DNS instructions from attached domains", async () => {
    const pluginId = PluginId.make("p0server");
    setup({
      ...OVERVIEW,
      providers: [{ ...OVERVIEW.providers[0]!, pluginId, label: "p0server" }],
      accounts: [{ ...OVERVIEW.accounts[0]!, pluginId }],
      mappings: { [PROJECT]: { ...OVERVIEW.mappings[PROJECT]!, targetKind: "docker-app" } },
    });
    const settingsUrl = "https://admin.example.org/#/apps/shop/settings";
    mocks.domains = [
      {
        kind: "generated",
        name: "shop.apps.example.org",
        url: "https://shop.apps.example.org",
        settingsUrl,
        cnameTarget: "cname.apps.example.org",
      },
      { kind: "custom", name: "shop.example.org" },
    ];
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Shop" />,
      { router: "/settings/projects" },
    );
    await expect
      .element(page.getByRole("link", { name: "Manage in p0server" }))
      .toHaveAttribute("href", settingsUrl);
    await expect.element(page.getByText("cname.apps.example.org")).toBeVisible();
    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    for (const value of ["shop.apps.example.org", "shop.example.org", "cname.apps.example.org"]) {
      await page.getByRole("button", { name: "Copy " + value, exact: true }).click();
      expect(copy).toHaveBeenLastCalledWith(value);
    }
    await expect
      .element(page.getByRole("link", { name: "shop.example.org" }))
      .toHaveAttribute("href", "https://shop.example.org");
  });

  it("copies bare hostnames from the compact domain list and identifies rejected writes", async () => {
    setup();
    mocks.domains = [
      {
        kind: "custom",
        name: "shop.example.org",
        url: "https://shop.example.org/app",
        verified: false,
      },
      { name: "api.example.org" },
    ];
    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    using notify = vi.spyOn(toastManager, "add").mockReturnValue("test");
    await using screen = await render(<ProjectDomains environmentId={ENV} projectId={PROJECT} />);
    await screen.getByText("Domains (2)").click();
    await expect
      .element(screen.getByRole("link", { name: /shop.example.org/ }))
      .toHaveAttribute("href", "https://shop.example.org/app");
    await screen.getByRole("button", { name: "Copy shop.example.org" }).click();
    expect(copy).toHaveBeenCalledExactlyOnceWith("shop.example.org");

    copy.mockRejectedValueOnce(new Error("Permission denied"));
    await screen.getByRole("button", { name: "Copy api.example.org" }).click();
    expect(copy).toHaveBeenLastCalledWith("api.example.org");
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Could not copy",
        description: "Failed to copy api.example.org to the clipboard.",
      }),
    );
  });

  it("never promises an isolated preview for an existing container", async () => {
    const pluginId = PluginId.make("p0server");
    setup({
      ...OVERVIEW,
      providers: [{ ...OVERVIEW.providers[0]!, pluginId, label: "p0server" }],
      accounts: [{ ...OVERVIEW.accounts[0]!, pluginId }],
      mappings: { [PROJECT]: { ...OVERVIEW.mappings[PROJECT]!, targetKind: "docker-app" } },
    });
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Acme Web" />,
      { router: "/settings/projects" },
    );
    await expect.element(page.getByText(/There is no separate preview/)).toBeVisible();
    await expect.element(page.getByRole("radio")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Deploy", exact: true }));
    await expect
      .element(page.getByRole("dialog").getByText(/There is no separate preview/))
      .toBeVisible();
  });

  it("links an existing app it found without deploying", async () => {
    setup({ ...OVERVIEW, mappings: {} });
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Acme Web" />,
      { router: "/settings/deploy" },
    );

    await expect
      .element(page.getByText("Existing apps that look like this project:"))
      .toBeVisible();
    await expect.element(page.getByText("same Git repository", { exact: false })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    expect(mocks.commandCalls).toContainEqual({
      name: "linkExisting",
      input: { projectId: PROJECT, accountId: "acc-biz", targetId: "prj_found" },
    });
    expect(mocks.commandCalls.map((call) => call.name)).not.toContain("start");
  });

  it("sends setEnv with environment, secret flag, vars and removals", async () => {
    setup();
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Acme Web" />,
      {
        router: "/settings/deploy",
      },
    );

    await userEvent.click(page.getByRole("button", { name: "Env vars" }));
    await userEvent.fill(
      page.getByPlaceholder("API_URL=https://api.example.com"),
      "API_URL=https://prod.example.com\n# comment\nFLAG=1",
    );
    await userEvent.fill(page.getByPlaceholder("OLD_KEY, LEGACY_TOKEN"), "OLD_KEY");
    await userEvent.click(page.getByRole("button", { name: "Save variables" }));

    expect(mocks.commandCalls).toContainEqual({
      name: "setEnv",
      input: {
        projectId: PROJECT,
        environment: "production",
        vars: { API_URL: "https://prod.example.com", FLAG: "1" },
        secret: true,
        remove: ["OLD_KEY"],
      },
    });
  });

  it("hides Env vars for a target whose provider cannot set them", async () => {
    setup({
      ...OVERVIEW,
      providers: [
        {
          ...OVERVIEW.providers[0]!,
          supportedOperations: ["link", "status", "deploy", "deployment-status"],
        },
      ],
    });
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Acme Web" />,
      { router: "/settings/deploy" },
    );

    await expect.element(page.getByText("acme-web").first()).toBeVisible();
    expect(page.getByRole("button", { name: "Env vars" }).elements()).toHaveLength(0);
  });

  it("drops the hidden folder and outside-project permission when switching back to Git", async () => {
    setup();
    await using _screen = await render(
      <DeploySettingsPanel preselect={{ projectId: PROJECT, branch: "feature" }} />,
      { router: "/settings/deploy" },
    );
    const dialog = page.getByRole("dialog");
    const source = dialog.getByRole("combobox", { name: /Source/ });
    await userEvent.click(source);
    await userEvent.click(page.getByRole("option", { name: "Local build" }));
    await userEvent.fill(dialog.getByPlaceholder("Project root"), "../other");
    await userEvent.click(dialog.getByRole("checkbox"));
    await userEvent.click(source);
    await userEvent.click(page.getByRole("option", { name: "Git branch" }));
    await userEvent.click(dialog.getByRole("button", { name: "Deploy to production" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "start",
      input: {
        projectId: PROJECT,
        accountId: "acc-biz",
        environment: "production",
        sourceKind: "git",
        branch: "feature",
      },
    });
  });

  it("uses the project root and omits the Git branch when clearing a mapped local folder", async () => {
    setup({
      ...OVERVIEW,
      mappings: { [PROJECT]: { ...OVERVIEW.mappings[PROJECT]!, directory: "apps/web" } },
    });
    await using _screen = await render(
      <DeploySettingsPanel preselect={{ projectId: PROJECT, branch: "feature" }} />,
      { router: "/settings/deploy" },
    );
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("combobox", { name: /Source/ }));
    await userEvent.click(page.getByRole("option", { name: "Local build" }));
    await userEvent.fill(dialog.getByPlaceholder("Project root"), "");
    await userEvent.click(dialog.getByRole("button", { name: "Deploy to production" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "start",
      input: {
        projectId: PROJECT,
        accountId: "acc-biz",
        environment: "production",
        sourceKind: "local-build",
        directory: ".",
      },
    });
  });

  it("passes accountId on deploy and shows approval gating for non-full-access threads", async () => {
    setup();
    await using _screen = await render(
      <DeploySettingsPanel
        preselect={{ projectId: PROJECT, branch: "feat/v2", threadId: THREAD }}
      />,
      { router: "/settings/deploy" },
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Deploy to production" }));

    expect(mocks.commandCalls).toContainEqual({
      name: "start",
      input: {
        projectId: PROJECT,
        accountId: "acc-biz",
        environment: "production",
        sourceKind: "git",
        branch: "feat/v2",
        sourceThreadId: THREAD,
      },
    });
    await expect.element(dialog.getByRole("button", { name: "Approve and deploy" })).toBeVisible();
  });

  it("shows scratch approvals and rolls back only the deployment’s own thread", async () => {
    const scratch = ProjectId.make("scratch");
    const deployment: DeployOverview["deployments"][number] = {
      pluginId: PluginId.make("p0server"),
      accountId: "acc-biz",
      deploymentId: "dpl-1",
      projectId: scratch,
      threadId: THREAD,
      targetKind: "docker-app",
      targetName: "acme-web",
      environment: "production",
      branch: "main",
      url: "https://acme.vercel.app",
      state: "ready",
      createdAt: "2026-11-27T01:00:00.000Z",
    };
    setup({
      ...OVERVIEW,
      mappings: {
        [scratch]: {
          projectId: scratch,
          accountId: "acc-biz",
          targetKind: "docker-app",
          targetId: "scratch",
          targetName: "scratch",
          defaultEnvironment: "production",
        },
      },
      approvals: [
        {
          id: "storage-1",
          operation: "add-storage",
          projectId: PROJECT,
          pluginId: PluginId.make("p0server"),
          accountId: "acc-biz",
          targetName: "orders",
          environment: "production",
          branch: null,
          directory: "/data",
          threadId: THREAD,
          requestedAt: "2026-11-27T02:00:00.000Z",
        },
        {
          id: "appr-queue-1",
          projectId: scratch,
          pluginId: PluginId.make("p0server"),
          accountId: "acc-biz",
          targetName: "acme-web",
          environment: "production",
          branch: "main",
          directory: "/work/acme",
          threadId: THREAD,
          requestedAt: "2026-11-27T02:00:00.000Z",
        },
      ],
      deployments: [deployment, { ...deployment, accountId: "acc-old", deploymentId: "dpl-old" }],
    });
    await using _screen = await render(<DeploySettingsPanel preselect={{}} />, {
      router: "/settings/deploy",
    });

    await expect.element(page.getByText("/data", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/Preserve the folder below on orders/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Approve and restart" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "decideApproval",
      input: { approvalId: "storage-1", approve: true },
    });
    await userEvent.click(page.getByRole("button", { name: "Approve and deploy" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "decideApproval",
      input: { approvalId: "appr-queue-1", approve: true },
    });

    await userEvent.click(page.getByRole("button", { name: "Roll back" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "rollback",
      input: { projectId: scratch, threadId: THREAD },
    });

    // A deployment from a previous account must not show the current account’s domains.
    mocks.domains = [
      {
        name: "acme.example.org",
        kind: "custom",
        settingsUrl: "https://portal.example.org/#/apps/acme-web/settings",
      },
    ];
    await userEvent.click(page.getByRole("button", { name: "Domains", exact: true }));
    await expect.element(page.getByRole("link", { name: "acme.example.org" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Logs" }).first());
    await expect.element(page.getByText(/Deployment ready/)).toBeVisible();
  });

  it("preserves approval queue, deployment logs, and rollback workflows", async () => {
    setup({
      ...OVERVIEW,
      approvals: [
        {
          id: "appr-queue-1",
          projectId: PROJECT,
          pluginId: PluginId.make("vercel"),
          accountId: "acc-biz",
          targetName: "acme-web",
          environment: "production",
          branch: "main",
          directory: "/work/acme",
          threadId: THREAD,
          requestedAt: "2026-11-27T02:00:00.000Z",
        },
      ],
      deployments: [
        {
          pluginId: PluginId.make("vercel"),
          accountId: "acc-biz",
          deploymentId: "dpl-1",
          projectId: PROJECT,
          threadId: null,
          targetKind: "vercel-project",
          targetName: "acme-web",
          environment: "production",
          branch: "main",
          url: "https://acme.vercel.app",
          state: "ready",
          createdAt: "2026-11-27T01:00:00.000Z",
        },
      ],
    });
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Acme Web" />,
      {
        router: "/settings/deploy",
      },
    );

    await userEvent.click(page.getByRole("button", { name: "Approve and deploy" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "decideApproval",
      input: { approvalId: "appr-queue-1", approve: true },
    });

    await userEvent.click(page.getByRole("button", { name: "Roll back to this" }));
    expect(mocks.commandCalls).toContainEqual({
      name: "rollback",
      input: { projectId: PROJECT, deploymentId: "dpl-1" },
    });

    await userEvent.click(page.getByRole("button", { name: "Logs" }));
    await expect.element(page.getByText(/Deployment ready/)).toBeVisible();
  });

  it("hides rollback for a provider that does not advertise it", async () => {
    setup({
      ...OVERVIEW,
      providers: [
        {
          pluginId: PluginId.make("dokploy"),
          label: "Dokploy",
          icon: null,
          running: true,
          supportedOperations: ["deploy", "logs", "deployment-status"],
        },
      ],
      accounts: [{ ...OVERVIEW.accounts[0]!, pluginId: PluginId.make("dokploy") }],
      deployments: [
        {
          pluginId: PluginId.make("dokploy"),
          accountId: "acc-biz",
          deploymentId: "dokploy-1",
          projectId: PROJECT,
          threadId: null,
          targetKind: "docker-app",
          targetName: "site",
          environment: "production",
          branch: null,
          url: null,
          state: "ready",
          createdAt: "2026-12-13T00:00:00Z",
        },
      ],
    });
    await using _screen = await render(
      <ProjectDeploySettings environmentId={ENV} projectId={PROJECT} projectTitle="Site" />,
      { router: "/settings/deploy" },
    );
    await expect.element(page.getByRole("button", { name: "Logs", exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: /Roll back/ }).elements()).toHaveLength(0);
  });

  it("parses KEY=value env lines cleanly", () => {
    expect(parseEnvLines("A=1\n# ignored\n\nB=two=2\nINVALID")).toEqual({ A: "1", B: "two=2" });
  });
});
