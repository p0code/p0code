import {
  EnvironmentId,
  type PluginInfo,
  type PluginInstallRecord,
  type PluginManifest,
  type PluginShopEntryState,
  type PluginShopList,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";

const state = vi.hoisted(() => ({
  list: null as PluginShopList | null,
  shopError: null as string | null,
  canInstallLocal: true,
  plugins: [] as Array<PluginInfo>,
  installations: [] as Array<PluginInstallRecord>,
  stagedManifests: [] as Array<PluginManifest>,
  manage: vi.fn(),
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  pickFolder: vi.fn(async () => "/fixture/dist"),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { readonly kind: string } | null) => ({
    data:
      query?.kind === "plugins"
        ? { plugins: state.plugins }
        : query?.kind === "installed"
          ? { installations: state.installations, stagedManifests: state.stagedManifests }
          : query?.kind === "shop"
            ? state.list
            : null,
    error: query?.kind === "shop" ? state.shopError : null,
    failure: query?.kind === "shop" ? state.shopError : null,
    refresh: vi.fn(),
    isPending: false,
  }),
}));
vi.mock("../../state/deploy", () => ({ deployEnvironment: { link: { name: "deployLink" } } }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "local" }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readPreparedConnection: () => null,
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ dialogs: { pickFolder: state.pickFolder } }),
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    // The shared tooltip loads the theme, which reads published themes.
    themeServerEnvironmentThemesAtom: Atom.make(null),
    serverEnvironment: Object.fromEntries([
      ["plugins", () => ({ kind: "plugins" })],
      ["pluginsInstalledList", () => ({ kind: "installed" })],
      ...[
        "pluginsShopList",
        "pluginsShopRefresh",
        "pluginsShopInstall",
        "pluginsShopUpdate",
        "pluginsShopUninstall",
        "pluginsInstall",
        "pluginsConsent",
        "pluginsSetEnabled",
      ].map((name) => [
        name,
        name === "pluginsShopList"
          ? () => ({ kind: "shop" })
          : {
              name,
              permissionAtom: () =>
                name === "pluginsInstall" ? Atom.make(state.canInstallLocal) : allowed,
            },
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

const localManifest: PluginManifest = {
  id: "fixture",
  version: "2.0.0",
  name: "Fixture",
  description: "Test local plugin",
  capabilities: ["network:outbound"],
  externalServices: ["example.com"],
  unofficial: true,
  httpRoutes: [],
};

const stagedLocalResult = (
  source:
    | { readonly kind: "github"; readonly url: string }
    | { readonly kind: "local"; readonly path: string },
) => ({
  _tag: "Success" as const,
  value: {
    record: {
      id: "fixture",
      activeVersion: null,
      previousVersion: null,
      stagedVersion: "2.0.0",
      removedDataAt: null,
      versions: [
        {
          version: "2.0.0",
          source,
          consented: false,
          consentedCapabilities: [],
          installedAt: "2026-01-01T00:00:00Z",
          bundleSha256: "0".repeat(64),
        },
      ],
    },
    manifest: localManifest,
    restartRequired: false,
  },
});

function reset() {
  state.plugins = [];
  state.installations = [];
  state.stagedManifests = [];
  state.manage = vi.fn();
  state.shopError = null;
  state.canInstallLocal = true;
  state.pickFolder = vi.fn(async () => "/fixture/dist");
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
    pluginsInstall: vi.fn(async () => stagedLocalResult({ kind: "local", path: "" })),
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
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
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
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("option", { name: "Current helper, installed" }).click();
  await expect.element(screen.getByRole("button", { name: "Manage Current helper" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Install Current helper" }).elements()).toHaveLength(0);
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
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("option", { name: "Stale helper, installed" }).click();
  const list = state.list;
  if (!list) throw new Error("reset() sets the list");
  state.list = { ...list, entries: list.entries.slice(1, 3) };
  await screen.rerender(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await expect
    .element(screen.getByRole("option", { name: "Stale helper, installed" }))
    .toHaveAttribute("aria-selected", "true");
  state.list = { ...list, entries: list.entries.slice(1, 2) };
  await screen.rerender(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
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
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("button", { name: "Install Tokscale auto-publish" }).click();
  await expect.element(screen.getByRole("status", { name: "Loading" })).toBeVisible();
  finish();
  await expect.element(screen.getByRole("status", { name: "Loading" })).not.toBeInTheDocument();
});

it("lists bundled plugins once and sets Docker up from the shop", async () => {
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
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );

  await expect
    .element(screen.getByRole("option", { name: "Docker, included with p0code" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(screen.getByRole("option", { name: "Dokploy, included with p0code" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("option", { name: "Backup, included with p0code" }))
    .toBeVisible();
  expect(screen.getByRole("option", { name: "Docker from the shop" }).elements()).toHaveLength(0);
  await screen.getByRole("textbox", { name: "Search the shop" }).fill("from the shop");
  await expect
    .element(screen.getByRole("option", { name: "Docker from the shop" }))
    .not.toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Search the shop" }).fill("");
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

it("turns an installed plugin off and on, and opens its settings row", async () => {
  reset();
  const installed = (enabled: boolean): PluginInfo => ({
    ...bundledPlugin("current", "Current helper", enabled),
    origin: "installed",
  });
  state.plugins = [installed(true)];
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("option", { name: "Current helper, installed" }).click();
  await screen.getByRole("button", { name: "Turn off Current helper" }).click();
  expect(state.commands.pluginsSetEnabled).toHaveBeenLastCalledWith({
    environmentId: "local",
    input: { pluginId: "current", enabled: false },
  });
  state.plugins = [installed(false)];
  await screen.rerender(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("button", { name: "Turn on Current helper" }).click();
  expect(state.commands.pluginsSetEnabled).toHaveBeenLastCalledWith({
    environmentId: "local",
    input: { pluginId: "current", enabled: true },
  });
  await screen.getByRole("button", { name: "Manage Current helper" }).click();
  expect(state.manage).toHaveBeenCalledWith("current");
});

it("asks before turning on a bundled plugin", async () => {
  reset();
  state.plugins = [
    {
      ...bundledPlugin("backup", "Backup"),
      manifest: { ...bundledPlugin("backup", "Backup").manifest, capabilities: ["data:backup"] },
    },
  ];
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("button", { name: "Turn on Backup" }).click();
  const dialog = screen.getByRole("dialog", { name: "Turn on Backup?" });
  await expect.element(dialog.getByText("Back up and restore your data")).toBeVisible();
  expect(state.commands.pluginsSetEnabled).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Turn on" }).click();
  expect(state.commands.pluginsSetEnabled).toHaveBeenCalledWith({
    environmentId: "local",
    input: { pluginId: "backup", enabled: true },
  });
  await expect.element(dialog).not.toBeInTheDocument();
});

it("reopens the consent review for a staged shop plugin", async () => {
  reset();
  const { record } = stagedLocalResult({ kind: "local", path: "/fixture" }).value;
  state.installations = [record];
  state.stagedManifests = [localManifest];
  const list = state.list;
  if (!list) throw new Error("reset() sets the list");
  state.list = {
    ...list,
    entries: [entry("fixture", "Fixture", { installed: true, installedVersion: "2.0.0" })],
  };
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("button", { name: "Review and activate" }).click();
  await screen.getByRole("button", { name: "Confirm and activate" }).click();
  expect(state.commands.pluginsConsent).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "fixture", version: "2.0.0", capabilities: ["network:outbound"] },
  });
});

it("sets up a running bundled plugin without turning it on again or linking it", async () => {
  reset();
  state.plugins = [bundledPlugin("dokploy", "Dokploy", true)];
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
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
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("button", { name: "Set up Docker" }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Docker is not available.");
  expect(screen.router?.state.location.pathname).not.toBe("/settings/deploy");
});

it("hides bundled plugins that do not match the search", async () => {
  reset();
  state.plugins = [bundledPlugin("docker", "Docker")];
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("textbox", { name: "Search the shop" }).fill("tokscale");
  await expect
    .element(screen.getByRole("option", { name: "Docker, included with p0code" }))
    .not.toBeInTheDocument();
});

it("offers Add local plugin even when the shop catalog is offline and opens on local folder/file", async () => {
  reset();
  state.list = null;
  state.shopError = "The plugin shop could not be reached.";
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("remote")} onManage={state.manage} />,
  );

  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      "The plugin shop is unavailable. Check the server's internet connection, then Refresh.",
    );
  await expect
    .element(
      screen.getByText("The plugin shop catalog is unavailable. You can still add a local plugin."),
    )
    .toBeVisible();
  const addButton = screen.getByRole("button", { name: "Add local plugin", exact: true });
  await expect.element(addButton).toBeEnabled();
  await addButton.click();

  await expect.element(screen.getByRole("heading", { name: "Add local plugin" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Choose folder" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Choose files" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "GitHub URL" })).toBeVisible();

  const input = screen.getByLabelText("Plugin files").element() as HTMLInputElement;
  const transfer = new DataTransfer();
  transfer.items.add(new File([JSON.stringify(localManifest)], "manifest.json"));
  transfer.items.add(new File(["export default {}"], "plugin.mjs"));
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));

  await expect
    .element(screen.getByRole("heading", { name: "Review plugin capabilities" }))
    .toBeVisible();
  await expect
    .element(screen.getByText("Can connect to external services and send data from the server."))
    .toBeVisible();
  await expect.element(screen.getByText("Source: Uploaded file")).toBeVisible();
  expect(state.commands.pluginsInstall).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: "remote",
      input: expect.objectContaining({ upload: expect.objectContaining({ name: "plugin.zip" }) }),
    }),
  );
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Confirm and activate" }).click();
  expect(state.commands.pluginsConsent).toHaveBeenCalledWith({
    environmentId: "remote",
    input: { id: "fixture", version: "2.0.0", capabilities: ["network:outbound"] },
  });
});

it("offers Add local plugin when the shop returns a catalog error with no entries", async () => {
  reset();
  state.list = {
    entries: [],
    categories: [],
    fetchedAt: null,
    stale: false,
    error: "The plugin shop could not be reached.",
    skippedEntries: 0,
  };
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );

  await expect
    .element(
      screen.getByText("The plugin shop catalog is unavailable. You can still add a local plugin."),
    )
    .toBeVisible();
  await screen.getByRole("button", { name: "Add local plugin", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Choose folder" })).toBeVisible();
});

it("routes the native folder picker to the selected desktop backend from Add local plugin", async () => {
  reset();
  state.commands.pluginsInstall = vi.fn(async () =>
    stagedLocalResult({ kind: "local", path: "/fixture/dist" }),
  );
  const previous = Object.getOwnPropertyDescriptor(window, "desktopBridge");
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  using _bridge = {
    [Symbol.dispose]() {
      if (previous) Object.defineProperty(window, "desktopBridge", previous);
      else Reflect.deleteProperty(window, "desktopBridge");
    },
  };
  await using screen = await render(
    <PluginShopTab
      environmentId={EnvironmentId.make("local")}
      nativeTarget="wsl:Ubuntu"
      onManage={state.manage}
    />,
  );
  await screen.getByRole("button", { name: "Add local plugin", exact: true }).click();
  await screen.getByRole("button", { name: "Choose folder" }).click();
  expect(state.pickFolder).toHaveBeenCalledWith({ targetEnvironmentId: "wsl:Ubuntu" });
  expect(state.commands.pluginsInstall).toHaveBeenCalledWith({
    environmentId: "local",
    input: { source: "/fixture/dist" },
  });
  await expect.element(screen.getByText("Source: /fixture/dist")).toBeVisible();
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();
});

it("retains GitHub URL install with validation, checksum failure handling, and explicit consent", async () => {
  reset();
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await screen.getByRole("button", { name: "Add local plugin", exact: true }).click();
  await screen.getByRole("button", { name: "GitHub URL" }).click();
  await screen.getByRole("textbox", { name: "GitHub URL" }).fill("bad URL");
  await screen.getByRole("dialog").getByRole("button", { name: "Install", exact: true }).click();
  expect(state.commands.pluginsInstall).not.toHaveBeenCalled();

  state.commands.pluginsInstall!.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(new Error("Checksum mismatch")),
  });
  await screen.getByRole("textbox", { name: "GitHub URL" }).fill("owner/repo");
  await screen.getByRole("dialog").getByRole("button", { name: "Install", exact: true }).click();
  await expect.element(screen.getByRole("dialog").getByText(/Checksum mismatch/)).toBeVisible();
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();

  state.commands.pluginsInstall!.mockResolvedValueOnce(
    stagedLocalResult({ kind: "github", url: "owner/repo@v2" }),
  );
  await screen.getByRole("textbox", { name: "GitHub URL" }).fill("owner/repo@v2");
  await screen.getByRole("dialog").getByRole("button", { name: "Install", exact: true }).click();
  await expect
    .element(screen.getByRole("heading", { name: "Review plugin capabilities" }))
    .toBeVisible();
  await expect.element(screen.getByText("Source: owner/repo@v2")).toBeVisible();
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Keep staged" }).click();
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();
});

it("disables Add local plugin when pluginsInstall permission is missing", async () => {
  reset();
  state.canInstallLocal = false;
  await using screen = await render(
    <PluginShopTab environmentId={EnvironmentId.make("local")} onManage={state.manage} />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Add local plugin", exact: true }))
    .toBeDisabled();
});
