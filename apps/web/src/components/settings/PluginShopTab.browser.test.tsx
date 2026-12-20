import {
  EnvironmentId,
  type PluginInfo,
  type PluginShopEntryState,
  type PluginShopList,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";

const state = vi.hoisted(() => ({
  list: null as PluginShopList | null,
  plugins: [] as Array<PluginInfo>,
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { readonly kind: string } | null) => ({
    data: query?.kind === "plugins" ? { plugins: state.plugins } : state.list,
    refresh: vi.fn(),
    isPending: false,
  }),
}));
vi.mock("../../state/deploy", () => ({ deployEnvironment: { link: { name: "deployLink" } } }));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    // The shared tooltip loads the theme, which reads published themes.
    themeServerEnvironmentThemesAtom: Atom.make(null),
    serverEnvironment: Object.fromEntries([
      ["plugins", () => ({ kind: "plugins" })],
      ...[
        "pluginsShopList",
        "pluginsShopRefresh",
        "pluginsShopInstall",
        "pluginsShopUpdate",
        "pluginsShopUninstall",
        "pluginsConsent",
        "pluginsSetEnabled",
      ].map((name) => [
        name,
        name === "pluginsShopList"
          ? () => ({ kind: "shop" })
          : { name, permissionAtom: () => allowed },
      ]),
    ]),
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { name: string }) => state.commands[command.name],
}));

import { PluginShopTab } from "./PluginShopTab";

const entry = (
  id: string,
  name: string,
  overrides: Partial<PluginShopEntryState> = {},
  verified = false,
): PluginShopEntryState => {
  const version = {
    version: "0.1.1",
    bundleUrl: `https://example.com/${id}.zip`,
    sha256: "0".repeat(64),
    capabilities: ["network:outbound" as const, "usage:read" as const],
    sizeBytes: 8 * 1024,
    publishedAt: "2026-11-01T00:00:00Z",
  };
  return {
    entry: {
      id,
      name,
      description: `${name} does one useful thing for your agents.`,
      author: { name: "p0code" },
      repoUrl: `https://github.com/p0code/${id}`,
      license: "MIT",
      categories: ["usage"],
      tags: [],
      screenshotUrls: [],
      latestVersion: "0.1.1",
      versions: [version],
      source: "official",
      verified,
    },
    selectedVersion: version,
    installedVersion: null,
    installed: false,
    active: false,
    updateAvailable: false,
    compatible: true,
    ...overrides,
  };
};

const bundledPlugin = (id: string, name: string, enabled = false): PluginInfo => ({
  manifest: {
    id,
    name,
    description: `${name} deploys projects.`,
    version: "1.0.0",
    unofficial: true,
    externalServices: [],
    capabilities: ["deploy:provider", "process:spawn"],
    httpRoutes: [],
  },
  origin: "bundled",
  enabled,
  state: enabled ? "running" : "disabled",
  message: null,
});

function reset() {
  state.plugins = [];
  state.list = {
    entries: [
      entry("tokscale-auto-publish", "Tokscale auto-publish", {}, true),
      entry("current", "Current helper", {
        installed: true,
        active: true,
        installedVersion: "0.1.1",
      }),
      entry("stale", "Stale helper", {
        installed: true,
        active: true,
        installedVersion: "0.1.0",
        updateAvailable: true,
      }),
    ],
    categories: ["usage"],
    fetchedAt: "2026-12-01T00:00:00Z",
    stale: false,
    error: null,
    skippedEntries: 0,
  };
  const ok = vi.fn(async () => ({
    _tag: "Success",
    value: { record: { stagedVersion: null }, manifest: null },
  }));
  state.commands = {
    pluginsShopInstall: ok,
    pluginsShopUpdate: vi.fn(ok),
    pluginsShopUninstall: vi.fn(ok),
    pluginsShopRefresh: vi.fn(ok),
    pluginsConsent: vi.fn(ok),
    pluginsSetEnabled: vi.fn(async ({ input }: { input: { pluginId: string } }) => ({
      _tag: "Success",
      value: {
        plugins: state.plugins.map((plugin) =>
          plugin.manifest.id === input.pluginId
            ? { ...plugin, enabled: true, state: "running" }
            : plugin,
        ),
      },
    })),
    deployLink: vi.fn(async () => ({
      _tag: "Success",
      value: { accountId: "docker-account", result: { _tag: "linked", accountLabel: "Docker" } },
    })),
  };
}

it("shows the first plugin's details with readable permissions and installs it", async () => {
  reset();
  await page.viewport(1280, 900);
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await expect
    .element(screen.getByRole("option", { name: "Tokscale auto-publish" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(screen.getByRole("heading", { name: "Tokscale auto-publish" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("img", { name: "Verified: the repository is owned by p0code" }))
    .toBeVisible();
  await expect.element(screen.getByText("Connect to external services")).toBeVisible();
  await expect.element(screen.getByText("Read usage totals")).toBeVisible();
  expect(screen.getByText("network:outbound").elements()).toHaveLength(0);
  await expect
    .element(screen.getByRole("option", { name: "Current helper, installed" }))
    .toBeVisible();

  await screen.getByRole("button", { name: "Install Tokscale auto-publish" }).click();
  expect(state.commands.pluginsShopInstall).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "tokscale-auto-publish" },
  });
});

it("offers Update only when an update is available", async () => {
  reset();
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await screen.getByRole("option", { name: "Current helper, installed" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Current helper is installed" }))
    .toBeDisabled();
  expect(screen.getByRole("button", { name: "Update Current helper" }).elements()).toHaveLength(0);
  expect(screen.getByRole("img", { name: /Verified/ }).elements()).toHaveLength(0);

  await screen.getByRole("option", { name: "Stale helper, installed" }).click();
  await screen.getByRole("button", { name: "Update Stale helper" }).click();
  expect(state.commands.pluginsShopUpdate).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "stale" },
  });
});

it("keeps the selection while it still matches and falls back to the first result", async () => {
  reset();
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await screen.getByRole("option", { name: "Stale helper, installed" }).click();
  const list = state.list;
  if (!list) throw new Error("reset() sets the list");
  state.list = { ...list, entries: list.entries.slice(1, 3) };
  await screen.rerender(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await expect
    .element(screen.getByRole("option", { name: "Stale helper, installed" }))
    .toHaveAttribute("aria-selected", "true");
  state.list = { ...list, entries: list.entries.slice(1, 2) };
  await screen.rerender(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await expect.element(screen.getByRole("heading", { name: "Current helper" })).toBeVisible();
});

it("spins on the Install button until the install finishes", async () => {
  reset();
  let finish = () => {};
  state.commands.pluginsShopInstall = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({ _tag: "Success", value: { record: { stagedVersion: null }, manifest: null } });
      }),
  );
  await page.viewport(1280, 900);
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await screen.getByRole("button", { name: "Install Tokscale auto-publish" }).click();
  await expect.element(screen.getByRole("status", { name: "Loading" })).toBeVisible();
  finish();
  await expect.element(screen.getByRole("status", { name: "Loading" })).not.toBeInTheDocument();
});

it("lists bundled deploy plugins once and sets Docker up from the shop", async () => {
  reset();
  state.plugins = [
    bundledPlugin("docker", "Docker"),
    bundledPlugin("dokploy", "Dokploy", true),
    {
      ...bundledPlugin("backup", "Backup"),
      manifest: { ...bundledPlugin("backup", "Backup").manifest, capabilities: ["data:backup"] },
    },
  ];
  const list = state.list;
  if (!list) throw new Error("reset() sets the list");
  // A catalog entry with a bundled plugin's id would only offer an Install the server refuses.
  state.list = { ...list, entries: [...list.entries, entry("docker", "Docker from the shop")] };
  await page.viewport(1280, 900);
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);

  await expect
    .element(screen.getByRole("option", { name: "Docker, included with p0code" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(screen.getByRole("option", { name: "Dokploy, included with p0code" }))
    .toBeVisible();
  expect(screen.getByRole("option", { name: /Backup/ }).elements()).toHaveLength(0);
  expect(screen.getByRole("option", { name: "Docker from the shop" }).elements()).toHaveLength(0);
  await expect.element(screen.getByText("Run programs on the server")).toBeVisible();

  await screen.getByRole("button", { name: "Set up Docker" }).click();
  await expect.poll(() => screen.router?.state.location.pathname).toBe("/settings/deploy");
  expect(state.commands.pluginsSetEnabled).toHaveBeenCalledWith({
    environmentId: "local",
    input: { pluginId: "docker", enabled: true },
  });
  expect(state.commands.deployLink).toHaveBeenCalledWith({
    environmentId: "local",
    input: { pluginId: "docker" },
  });
});

it("sets up a running bundled plugin without turning it on again or linking it", async () => {
  reset();
  state.plugins = [bundledPlugin("dokploy", "Dokploy", true)];
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await screen.getByRole("button", { name: "Set up Dokploy" }).click();
  await expect.poll(() => screen.router?.state.location.pathname).toBe("/settings/deploy");
  expect(state.commands.pluginsSetEnabled).not.toHaveBeenCalled();
  expect(state.commands.deployLink).not.toHaveBeenCalled();
});

it("stays on the shop and says why when Docker cannot be linked", async () => {
  reset();
  state.plugins = [bundledPlugin("docker", "Docker", true)];
  state.commands.deployLink = vi.fn(async () => {
    const { Cause } = await import("effect");
    return { _tag: "Failure", cause: Cause.fail(new Error("Docker is not available.")) };
  });
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await screen.getByRole("button", { name: "Set up Docker" }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Docker is not available.");
  expect(screen.router?.state.location.pathname).not.toBe("/settings/deploy");
});

it("hides bundled plugins that do not match the search", async () => {
  reset();
  state.plugins = [bundledPlugin("docker", "Docker")];
  await using screen = await render(<PluginShopTab environmentId={EnvironmentId.make("local")} />);
  await screen.getByRole("textbox", { name: "Search the shop" }).fill("tokscale");
  await expect
    .element(screen.getByRole("option", { name: "Docker, included with p0code" }))
    .not.toBeInTheDocument();
});
