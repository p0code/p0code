import type { ReactNode } from "react";
import { EnvironmentId, type PluginInfo } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";

const state = vi.hoisted(() => ({
  canManage: true,
  inventoryFailed: false,
  pluginSubscribes: 0,
  plugins: [] as PluginInfo[],
  setEnabled: vi.fn(),
  shopProps: null as {
    readonly environmentId: string;
    readonly nativeTarget?: string | null;
  } | null,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: string) =>
    query === "inventory" && state.inventoryFailed
      ? { data: null, error: "offline", isPending: false }
      : { data: { plugins: state.plugins, installations: [] } },
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      pluginsInstalledList: () => "inventory",
      plugins: () => {
        state.pluginSubscribes += 1;
        return undefined;
      },
      pluginsInvoke: { permissionAtom: () => Atom.make(state.canManage) },
      pluginsSetEnabled: { permissionAtom: () => Atom.make(state.canManage) },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => state.setEnabled,
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    environment: {
      environmentId: "local",
      entry: { target: { _tag: "BearerConnectionTarget", connectionId: "local:local" } },
      connection: { phase: "connected" },
      serverConfig: {
        environment: { capabilities: { plugins: true } },
        settings: { plugins: { backup: { enabled: false }, "test-reader": { enabled: false } } },
      },
    },
  }),
}));
vi.mock("./PluginInstaller", () => ({ PluginInstaller: () => null }));
vi.mock("./PluginShopTab", () => ({
  PluginShopTab: (props: {
    readonly environmentId: string;
    readonly nativeTarget?: string | null;
  }) => {
    state.shopProps = props;
    return <div data-testid="plugin-shop-tab">Shop view</div>;
  },
}));
vi.mock("./BackupPanel", () => ({
  BackupDisclosure: () => <p>Only your passphrase opens a backup.</p>,
  BackupPanel: () => <p>Backup settings</p>,
}));
vi.mock("./ObsidianSharedMemoryPanel", () => ({
  ObsidianSharedMemoryDisclosure: () => null,
  ObsidianSharedMemoryPanel: () => null,
}));

vi.mock("./settingsLayout", async () => {
  const { useLocation } = await import("@tanstack/react-router");
  return {
    useSettingsSearchTargetId: () => useLocation({ select: ({ hash }) => hash || null }),
    SettingsRow: ({ control }: { control: ReactNode }) => control,
    SettingsSearchTarget: ({ children, id }: { children: ReactNode; id: string }) => (
      <div id={id}>{children}</div>
    ),
    SettingsPageContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    SettingsSection: ({
      title,
      headerAction,
      children,
    }: {
      title: string;
      headerAction: ReactNode;
      children: ReactNode;
    }) => (
      <section>
        <h2>{title}</h2>
        {headerAction}
        {children}
      </section>
    ),
  };
});

import { PluginsSettingsPanel } from "./PluginsSettings";

it("shows every permission before a bundled plugin is turned on", async () => {
  state.setEnabled = vi.fn(async () => ({
    _tag: "Success",
    value: { plugins: state.plugins.map((plugin) => ({ ...plugin, state: "running" })) },
  }));
  state.plugins = [
    {
      manifest: {
        id: "test-reader",
        name: "Test reader",
        description: "This plugin claims it cannot read anything.",
        version: "1.0.0",
        unofficial: false,
        externalServices: [],
        httpRoutes: [],
        capabilities: [
          "usage:read",
          "data:backup",
          "orchestration:read-activity",
          "auth:issue-device-credentials",
          "process:spawn",
          "network:outbound",
          "http:routes",
          "agent:instructions",
        ],
      },
      origin: "bundled",
      enabled: false,
      state: "disabled",
      message: null,
    },
  ];
  await using screen = await render(<PluginsSettingsPanel />);
  const toggle = screen.getByRole("switch", { name: "Test reader" });
  await expect.element(toggle).not.toBeChecked();
  await toggle.click();
  const dialog = screen.getByRole("dialog", { name: "Turn on Test reader?" });
  await expect
    .element(
      screen.getByText(
        "Can read your token and cost totals for every agent, one row per day, provider and model. Never prompts, paths or titles.",
      ),
    )
    .toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Can read a copy of all your chats, attachments and settings, and propose replacing them with a backup.",
      ),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText("Can pair devices that stay signed in until you disable the plugin."))
    .toBeVisible();
  expect(dialog.getByRole("listitem").elements()).toHaveLength(8);
  expect(state.setEnabled).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Turn on" }).click();
  expect(state.setEnabled).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("local"),
    input: { pluginId: "test-reader", enabled: true },
  });
});

const backup = (enabled: boolean): PluginInfo => ({
  manifest: {
    id: "backup",
    name: "Backups",
    description: "Backs up your chats.",
    version: "1.0.0",
    unofficial: false,
    externalServices: [],
    httpRoutes: [],
    capabilities: ["data:backup"],
  },
  origin: "bundled",
  enabled,
  state: enabled ? "running" : "disabled",
  message: null,
});

it("does not treat managed plugins as other plugins if the inventory is unavailable", async () => {
  state.plugins = [{ ...backup(true), origin: "installed" }];
  state.inventoryFailed = true;
  try {
    await using screen = await render(<PluginsSettingsPanel />);
    await expect.element(screen.getByRole("button", { name: "Installed" })).toBeVisible();
    await expect.element(screen.getByText("Other plugins")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("switch", { name: "Backups" })).not.toBeInTheDocument();
  } finally {
    state.inventoryFailed = false;
  }
});

it("warns before Backups is turned on, then opens its settings", async () => {
  state.plugins = [backup(false)];
  state.setEnabled = vi.fn(async ({ input }: { input: { enabled: boolean } }) => {
    state.plugins = [backup(input.enabled)];
    return { _tag: "Success", value: { plugins: state.plugins } };
  });
  await using screen = await render(<PluginsSettingsPanel />);
  await screen.getByRole("switch", { name: "Backups" }).click();
  await expect.element(screen.getByText("Only your passphrase opens a backup.")).toBeVisible();
  await screen.getByRole("button", { name: "Turn on" }).click();
  await expect.element(screen.getByText("Backup settings")).toBeVisible();

  await screen.getByRole("switch", { name: "Backups" }).click();
  expect(state.setEnabled).toHaveBeenLastCalledWith({
    environmentId: "local",
    input: { pluginId: "backup", enabled: false },
  });
});

it("keeps failed plugins visible and reveals unused add-ons only when linked directly", async () => {
  state.plugins = [
    backup(true),
    {
      ...backup(false),
      manifest: { ...backup(false).manifest, id: "unused", name: "Unused helper" },
    },
    {
      ...backup(false),
      state: "failed",
      manifest: { ...backup(false).manifest, id: "failed", name: "Failed helper" },
    },
  ];
  await using screen = await render(<PluginsSettingsPanel />);
  await expect.element(screen.getByRole("switch", { name: "Failed helper" })).toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Unused helper" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Shop" }).click();
  await expect.element(screen.getByTestId("plugin-shop-tab")).toBeVisible();
  await screen.router?.navigate({ to: ".", hash: "plugin-backup" });
  await expect.element(screen.getByText("Backup settings")).toBeVisible();
  await screen.router?.navigate({ to: ".", hash: "" });
  await expect.element(screen.getByText("Backup settings")).toBeVisible();
  await screen.router?.navigate({ to: ".", hash: "plugin-unused" });
  await expect.element(screen.getByRole("switch", { name: "Unused helper" })).toBeVisible();
});

it("explains that owner access is required without subscribing when plugins:manage is missing", async () => {
  state.canManage = false;
  state.pluginSubscribes = 0;
  state.plugins = [];
  await using screen = await render(<PluginsSettingsPanel />);
  await expect
    .element(screen.getByText("Managing plugins requires owner access on this environment."))
    .toBeVisible();
  expect(state.pluginSubscribes).toBe(0);
  state.canManage = true;
});

it("passes nativeTarget to PluginShopTab when switching to the Shop view", async () => {
  state.canManage = true;
  state.plugins = [];
  state.shopProps = null;
  await using screen = await render(<PluginsSettingsPanel />);
  await screen.getByRole("button", { name: "Shop" }).click();
  await expect.element(screen.getByTestId("plugin-shop-tab")).toBeVisible();
  expect(state.shopProps).toMatchObject({ environmentId: "local", nativeTarget: "local" });
});

it.each([true, false])(
  "allows selecting the default backend only when both are configured (canSwitch=%s)",
  async (canSwitch) => {
    const label = "Use hosted InstaBox by default";
    state.plugins = [
      {
        ...backup(true),
        manifest: {
          ...backup(true).manifest,
          id: "instabox",
          name: "InstaBox",
          settings: [{ key: "hostedDefault", type: "boolean", label }],
        },
      },
    ];
    state.setEnabled = vi
      .fn()
      .mockResolvedValueOnce({ _tag: "Success", value: { hostedDefault: false, canSwitch } })
      .mockResolvedValueOnce({ _tag: "Success", value: { hostedDefault: true, canSwitch } });
    await using screen = await render(<PluginsSettingsPanel />);
    await screen.getByText("InstaBox", { exact: true }).click();
    const toggle = screen.getByRole("switch", { name: label });
    await expect.element(toggle).not.toBeChecked();
    if (!canSwitch) {
      await expect.element(toggle).toBeDisabled();
      return;
    }
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    expect(state.setEnabled).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        pluginId: "instabox",
        action: "settings.set",
        input: { key: "hostedDefault", value: true },
      },
    });
  },
);
it.each([
  ["test-vms", "Disposable test VMs"],
  ["instabox", "InstaBox"],
])("offers setup or turn off for an incomplete %s activation", async (id, name) => {
  state.plugins = [
    {
      ...backup(true),
      manifest: {
        ...backup(true).manifest,
        id,
        name,
        description:
          "Allow local Full access agents to create and permanently delete paid Hetzner Cloud test servers with operator-defined limits.",
        capabilities: ["network:outbound", "agent:instructions"],
        externalServices: ["Hetzner Cloud"],
      },
      state: "failed",
      message: "Check plugins/" + id + "/config.json.",
    },
  ];
  state.setEnabled = vi.fn();
  await using screen = await render(<PluginsSettingsPanel />);
  await expect.element(screen.getByText(name)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Setup required")).toBeVisible();
  await screen.getByRole("button", { name: "Set up " + name }).click();
  const dialog = screen.getByRole("dialog");
  await expect
    .element(dialog.getByRole("link", { name: "Setup guide and example configuration" }))
    .toHaveAttribute("href", "https://github.com/p0code/p0code/blob/main/docs/user/" + id + ".md");
  expect(state.setEnabled).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await screen.getByRole("button", { name: "Turn off " + name }).click();
  expect(state.setEnabled).toHaveBeenCalledWith({
    environmentId: "local",
    input: { pluginId: id, enabled: false },
  });
});
