import type { ReactNode } from "react";
import {
  EnvironmentId,
  PluginId,
  type PluginManifest,
  type PluginsInstalledList,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Cause from "effect/Cause";
import { render } from "../../../test/render";
import "~/index.css";

const state = vi.hoisted(() => ({
  data: {
    snapshot: { plugins: [] },
    installations: [],
    stagedManifests: [],
  } as typeof PluginsInstalledList.Type,
  shop: { entries: [], stale: false, error: null } as {
    stale: boolean;
    error: string | null;
    entries: {
      entry: { id: string; repoUrl?: string };
      updateAvailable: boolean;
      selectedVersion: { version: string } | null;
    }[];
  },
  shopQueryError: null as string | null,
  inventoryError: null as string | null,
  queryRefresh: vi.fn(),
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  pickFolder: vi.fn(async () => "/fixture/dist"),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: string | null) => ({
    data: query === "shop" ? state.shop : state.inventoryError ? null : state.data,
    error: query === "shop" ? state.shopQueryError : state.inventoryError,
    refresh: state.queryRefresh,
  }),
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    serverEnvironment: Object.fromEntries(
      [
        "pluginsInstalledList",
        "pluginsInstall",
        "pluginsInvoke",
        "pluginsConsent",
        "pluginsUpdate",
        "pluginsShopUpdate",
        "pluginsRollback",
        "pluginsRemove",
        "pluginsSetEnabled",
        "pluginsShopList",
        "pluginsShopRefresh",
      ].map((name) => [
        name,
        name === "pluginsInstalledList"
          ? () => undefined
          : name === "pluginsShopList"
            ? () => "shop"
            : { name, permissionAtom: () => allowed },
      ]),
    ),
  };
});
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "local" }));
vi.mock("../../state/session", () => ({ readPreparedConnection: () => null }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { name: string }) => state.commands[command.name],
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ dialogs: { pickFolder: state.pickFolder } }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsRow: ({ title, control }: { title: ReactNode; control: ReactNode }) => (
    <div>
      {title}
      {control}
    </div>
  ),
  SettingsSearchTarget: ({ children, id }: { children: ReactNode; id: string }) => (
    <div id={id}>{children}</div>
  ),
  SettingsSection: ({
    title,
    children,
    headerAction,
  }: {
    title: string;
    children: ReactNode;
    headerAction: ReactNode;
  }) => (
    <section>
      <h2>{title}</h2>
      {headerAction}
      {children}
    </section>
  ),
}));
import { PluginInstaller } from "./PluginInstaller";

const manifest: PluginManifest = {
  id: "fixture",
  version: "2.0.0",
  name: "Fixture",
  description: "Test plugin",
  capabilities: ["network:outbound"],
  externalServices: ["example.com"],
  unofficial: true,
  httpRoutes: [],
};
function stage() {
  const record = {
    id: "fixture",
    activeVersion: "1.0.0",
    previousVersion: "0.9.0",
    stagedVersion: "2.0.0",
    removedDataAt: null,
    versions: [
      {
        version: "2.0.0",
        source: { kind: "github" as const, url: "owner/repo" },
        consented: false,
        consentedCapabilities: [],
        installedAt: "2026-01-01T00:00:00Z",
        bundleSha256: "0".repeat(64),
      },
    ],
  };
  state.data = { ...state.data, installations: [record], stagedManifests: [manifest] };
  return { _tag: "Success", value: { record, manifest, restartRequired: false } };
}
function reset() {
  state.data = { snapshot: { plugins: [] }, installations: [], stagedManifests: [] };
  state.shop = { entries: [], stale: false, error: null };
  state.shopQueryError = null;
  state.inventoryError = null;
  state.queryRefresh = vi.fn();
  state.commands = {
    pluginsSetEnabled: vi.fn(async () => ({ _tag: "Success" })),
    pluginsInstall: vi.fn(async () => stage()),
    pluginsUpdate: vi.fn(async () => stage()),
    pluginsShopUpdate: vi.fn(async () => stage()),
    pluginsShopRefresh: vi.fn(async () => ({ _tag: "Success", value: {} })),
    pluginsConsent: vi.fn(async () => {
      const result = stage();
      const record = { ...result.value.record, activeVersion: "2.0.0", stagedVersion: null };
      state.data = { ...state.data, installations: [record], stagedManifests: [] };
      return { ...result, value: { ...result.value, record } };
    }),
    pluginsRollback: vi.fn(async () => ({
      ...stage(),
      value: { ...stage().value, record: { ...stage().value.record, stagedVersion: null } },
    })),
    pluginsRemove: vi.fn(async () => ({
      ...stage(),
      value: { ...stage().value, record: { ...stage().value.record, stagedVersion: null } },
    })),
  };
}

it.each([true, false])(
  "reviews remote usage before publishing with Tokscale CLI enabled=%s",
  async (cliEnabled) => {
    reset();
    const id = "tokscale-auto-publish";
    const name = "Tokscale auto-publish";
    const record = catalogRecord(["1.0.0"]);
    state.data = {
      ...state.data,
      installations: [
        {
          ...record,
          id,
          versions: record.versions.map((version) => ({
            ...version,
            source: { kind: "catalog", id: PluginId.make(id) },
          })),
        },
      ],
      snapshot: {
        plugins: [
          {
            manifest: {
              ...manifest,
              id,
              name,
              version: "1.0.0",
              capabilities: ["network:outbound", "usage:read"],
            },
            origin: "installed",
            enabled: true,
            state: "running",
            message: "Not signed in to Tokscale.",
          },
        ],
      },
    };
    const config = { autoPublish: false, schedule: "daily", apiUrl: "https://tokscale.ai" };
    if (cliEnabled) {
      state.data = {
        ...state.data,
        snapshot: {
          plugins: [
            ...state.data.snapshot.plugins,
            {
              manifest: { ...manifest, id: "tokscale", name: "Tokscale CLI" },
              enabled: true,
              origin: "bundled",
              state: "running",
              message: null,
            },
          ],
        },
      };
    }
    const status = {
      signedIn: false,
      account: null,
      pendingSignIn: null,
      config,
      lastRun: null,
      error: null,
    };
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ _tag: "Success", value: status })
      .mockResolvedValueOnce({
        _tag: "Success",
        value: {
          ...status,
          pendingSignIn: { userCode: "123-456", verificationUrl: "https://example.com/untrusted" },
        },
      })
      .mockResolvedValueOnce({ _tag: "Success", value: { ...status, signedIn: true } })
      .mockResolvedValueOnce({
        _tag: "Success",
        value: {
          endpoint: "https://tokscale.ai/api/submit",
          days: [{ published: false }],
          skipped: [],
          body: JSON.stringify({ summary: { totalTokens: 456, totalCost: 2.5 } }),
        },
      })
      .mockResolvedValueOnce({
        _tag: "Success",
        value: { ...status, signedIn: true, config: { ...config, autoPublish: true } },
      })
      .mockResolvedValueOnce({
        _tag: "Success",
        value: {
          ...status,
          signedIn: true,
          lastRun: { message: "Published one day.", at: "2026-01-01T00:00:00Z" },
        },
      });
    state.commands.pluginsInvoke = invoke;
    await using screen = await render(
      <PluginInstaller environmentId={EnvironmentId.make("remote")} />,
    );
    expect(invoke).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Configure Tokscale auto-publish" }).click();
    await screen.getByRole("button", { name: "Sign in to Tokscale" }).click();
    await expect.element(screen.getByText("123-456")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Approve in browser" }))
      .toHaveAttribute("href", "https://tokscale.ai/device");
    await screen.getByRole("button", { name: "Check sign-in" }).click();
    const publish = screen.getByRole("button", { name: "Publish now" });
    const automatic = screen.getByRole("switch", { name: "Publish automatically" });
    await expect.element(automatic).toBeDisabled();
    await expect.element(publish).toBeDisabled();
    await screen.getByRole("button", { name: "Preview usage" }).click();
    await expect.element(screen.getByText(/456 tokens/)).toBeVisible();
    expect(invoke.mock.calls.map(([command]) => command.input.action)).toEqual([
      "status",
      "signIn",
      "status",
      "preview",
    ]);
    if (cliEnabled) {
      await expect.element(screen.getByText(/Turn off the Tokscale CLI/)).toBeVisible();
      await expect.element(automatic).toBeDisabled();
      await expect.element(publish).toBeDisabled();
      return;
    }
    await automatic.click();
    expect(invoke).toHaveBeenLastCalledWith({
      environmentId: "remote",
      input: { pluginId: id, action: "setConfig", input: { autoPublish: true } },
    });
    await expect.element(automatic).toBeChecked();
    await publish.click();
    expect(invoke).toHaveBeenLastCalledWith({
      environmentId: "remote",
      input: { pluginId: id, action: "publishNow", input: {} },
    });
    await expect.element(screen.getByText(/Published one day/)).toBeVisible();
  },
);

it("retries a failed inventory read without requesting a shop refresh", async () => {
  reset();
  state.inventoryError = "Connection lost";
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  await expect
    .element(screen.getByRole("alert").getByText("Could not load installed plugins."))
    .toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(state.queryRefresh).toHaveBeenCalledTimes(1);
  expect(state.commands.pluginsShopRefresh).not.toHaveBeenCalled();
});

it("preserves pending consent on a dropped archive and activates only after explicit confirmation", async () => {
  reset();
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  dropOn(screen.getByTestId("plugin-drop-zone").element(), new File(["zip"], "plugin.zip"));
  await expect
    .element(screen.getByRole("heading", { name: "Review plugin capabilities" }))
    .toBeVisible();
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();
  await expect
    .element(screen.getByText("Can connect to external services and send data from the server."))
    .toBeVisible();
  await screen.getByRole("button", { name: "Keep staged" }).click();
  await expect.element(screen.getByText(/is staged and waiting for consent/)).toBeVisible();
  await screen.getByRole("button", { name: "Review and activate" }).click();
  await screen.getByRole("button", { name: "Confirm and activate" }).click();
  expect(state.commands.pluginsConsent).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "fixture", version: "2.0.0", capabilities: ["network:outbound"] },
  });
});
function localUpload() {
  const record = catalogRecord(["1.0.0"]);
  state.data = {
    ...state.data,
    installations: [
      {
        ...record,
        versions: record.versions.map((v) => ({ ...v, source: { kind: "local", path: "" } })),
      },
    ],
  };
}
it("keeps invalid URLs and checksum failures out of the consent flow during GitHub updates", async () => {
  reset();
  localUpload();
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  await screen.getByRole("button", { name: "Update", exact: true }).click();
  await screen.getByRole("button", { name: "GitHub URL" }).click();
  await screen.getByRole("textbox", { name: "GitHub URL" }).fill("bad URL");
  await screen.getByRole("dialog").getByRole("button", { name: "Update", exact: true }).click();
  expect(state.commands.pluginsUpdate).not.toHaveBeenCalled();
  state.commands.pluginsUpdate!.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("Checksum mismatch")),
  });
  await screen.getByRole("textbox", { name: "GitHub URL" }).fill("owner/repo");
  await screen.getByRole("dialog").getByRole("button", { name: "Update", exact: true }).click();
  await expect.element(screen.getByRole("dialog").getByText(/Checksum mismatch/)).toBeVisible();
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();
});
it("updates an uploaded local plugin from a local pair without activating it", async () => {
  reset();
  const staged = stage().value.record;
  state.data = {
    ...state.data,
    installations: [
      {
        ...staged,
        stagedVersion: null,
        versions: [
          {
            ...staged.versions[0]!,
            version: "1.0.0",
            source: { kind: "local", path: "" },
            consented: true,
          },
        ],
      },
    ],
    stagedManifests: [],
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("remote")} />,
  );
  await screen.getByRole("button", { name: "Update", exact: true }).click();
  const input = screen.getByLabelText("Plugin files").element() as HTMLInputElement;
  const transfer = new DataTransfer();
  transfer.items.add(new File([JSON.stringify(manifest)], "manifest.json"));
  transfer.items.add(new File(["export default {}"], "plugin.mjs"));
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await expect
    .element(screen.getByRole("heading", { name: "Review plugin capabilities" }))
    .toBeVisible();
  expect(state.commands.pluginsUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: "remote",
      input: expect.objectContaining({
        id: "fixture",
        upload: expect.objectContaining({ name: "plugin.zip" }),
      }),
    }),
  );
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();
});
it("rolls back installed versions and requires a separate purge choice for removal", async () => {
  reset();
  stage();
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  expect(updateButtons(screen)).toHaveLength(0);
  await screen.getByRole("button", { name: /Fixture/ }).click();
  await expect.element(screen.getByText("Version history")).toBeVisible();
  await screen.getByRole("button", { name: "Roll back 0.9.0" }).click();
  expect(state.commands.pluginsRollback).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "fixture" },
  });
  await screen.getByRole("button", { name: "Remove", exact: true }).click();
  expect(state.commands.pluginsRemove).not.toHaveBeenCalled();
  await screen.getByRole("checkbox").click();
  await screen.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  expect(state.commands.pluginsRemove).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "fixture", purgeData: true },
  });
});

it("routes the native folder picker to the selected desktop backend when updating a local upload", async () => {
  reset();
  const staged = stage().value.record;
  state.data = {
    ...state.data,
    installations: [
      {
        ...staged,
        stagedVersion: null,
        versions: [
          {
            ...staged.versions[0]!,
            version: "1.0.0",
            source: { kind: "local", path: "" },
            consented: true,
          },
        ],
      },
    ],
    stagedManifests: [],
  };
  const previous = Object.getOwnPropertyDescriptor(window, "desktopBridge");
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  using _bridge = {
    [Symbol.dispose]() {
      if (previous) Object.defineProperty(window, "desktopBridge", previous);
      else Reflect.deleteProperty(window, "desktopBridge");
    },
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} nativeTarget="wsl:Ubuntu" />,
  );
  await screen.getByRole("button", { name: "Update", exact: true }).click();
  await screen.getByRole("button", { name: "Choose folder" }).click();
  expect(state.pickFolder).toHaveBeenCalledWith({ targetEnvironmentId: "wsl:Ubuntu" });
  expect(state.commands.pluginsUpdate).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "fixture", source: "/fixture/dist" },
  });
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();
});

const dropOn = (target: Element, file: File) => {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
};

it("uploads a dropped archive and waits for consent", async () => {
  reset();
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("remote")} />,
  );
  dropOn(screen.getByTestId("plugin-drop-zone").element(), new File(["zip"], "plugin.zip"));
  await expect
    .element(screen.getByRole("heading", { name: "Review plugin capabilities" }))
    .toBeVisible();
  expect(state.commands.pluginsInstall).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ upload: expect.objectContaining({ name: "plugin.zip" }) }),
    }),
  );
  expect(state.commands.pluginsConsent).not.toHaveBeenCalled();
});

it("hands the local desktop server the path of a dropped archive", async () => {
  reset();
  const previous = Object.getOwnPropertyDescriptor(window, "desktopBridge");
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: {
      getLocalEnvironmentBootstraps: () => [],
      getLocalEnvironmentEnabled: () => true,
      getPathForFile: () => "/downloads/plugin.zip",
    },
  });
  using _bridge = {
    [Symbol.dispose]() {
      if (previous) Object.defineProperty(window, "desktopBridge", previous);
      else Reflect.deleteProperty(window, "desktopBridge");
    },
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  dropOn(screen.getByTestId("plugin-drop-zone").element(), new File(["zip"], "plugin.zip"));
  await vi.waitFor(() =>
    expect(state.commands.pluginsInstall).toHaveBeenCalledWith({
      environmentId: "local",
      input: { source: "/downloads/plugin.zip" },
    }),
  );
});

it("ignores a drop while a dialog is open", async () => {
  reset();
  localUpload();
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("remote")} />,
  );
  await screen.getByRole("button", { name: "Update", exact: true }).click();
  await screen.getByRole("button", { name: "GitHub URL" }).click();
  dropOn(screen.getByTestId("plugin-drop-zone").element(), new File(["zip"], "plugin.zip"));
  await screen.getByRole("textbox", { name: "GitHub URL" }).fill("owner/repo");
  await screen.getByRole("dialog").getByRole("button", { name: "Update", exact: true }).click();
  await expect
    .element(screen.getByRole("heading", { name: "Review plugin capabilities" }))
    .toBeVisible();
  expect(state.commands.pluginsInstall).not.toHaveBeenCalled();
  expect(state.commands.pluginsUpdate).toHaveBeenCalledOnce();
  expect(state.commands.pluginsUpdate).toHaveBeenCalledWith({
    environmentId: "remote",
    input: { id: "fixture", source: "owner/repo" },
  });
});

it("adds a dropped plugin even after an Update dialog was closed", async () => {
  reset();
  localUpload();
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("remote")} />,
  );
  await screen.getByRole("button", { name: "Update", exact: true }).click();
  await screen.getByRole("button", { name: "GitHub URL" }).click();
  await expect.element(screen.getByRole("textbox", { name: "GitHub URL" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("textbox", { name: "GitHub URL" })).not.toBeInTheDocument();
  dropOn(screen.getByTestId("plugin-drop-zone").element(), new File(["zip"], "plugin.zip"));
  await vi.waitFor(() => expect(state.commands.pluginsInstall).toHaveBeenCalledOnce());
  expect(state.commands.pluginsUpdate).not.toHaveBeenCalled();
});

it("shows where a staged version came from when it differs from the active one", async () => {
  reset();
  const staged = stage().value.record;
  const active = {
    ...staged.versions[0]!,
    version: "1.0.0",
    source: { kind: "github" as const, url: "owner/repo" },
    consented: true,
  };
  state.data = {
    ...state.data,
    installations: [
      {
        ...staged,
        versions: [
          active,
          { ...staged.versions[0]!, source: { kind: "local" as const, path: "/tmp/other" } },
        ],
      },
    ],
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  await screen.getByRole("button", { name: /Needs review/ }).click();
  const search = screen.getByRole("searchbox", { name: "Search plugins" });
  await search.fill("missing");
  await expect.element(screen.getByText("No matching plugins.")).toBeVisible();
  await search.fill("example.com");
  await screen.getByRole("button", { name: "Review and activate" }).click();
  await expect.element(screen.getByRole("dialog").getByText("Source: /tmp/other")).toBeVisible();
});

function catalogRecord(versions: string[], stagedVersion: string | null = null) {
  return {
    id: "fixture",
    activeVersion: "1.0.0",
    previousVersion: null,
    stagedVersion,
    removedDataAt: null,
    versions: versions.map((version) => ({
      version,
      source: { kind: "catalog" as const, id: PluginId.make("fixture") },
      consented: version === "1.0.0",
      consentedCapabilities: [],
      installedAt: "2026-01-01T00:00:00Z",
      bundleSha256: "0".repeat(64),
    })),
  };
}
const updateButtons = (screen: { container: HTMLElement }) =>
  [...screen.container.querySelectorAll("button")].filter(
    (button) => button.getAttribute("aria-label") === "Update" || button.textContent === "Update",
  );

it("hides Update on a catalog plugin the catalog says is up to date", async () => {
  reset();
  state.data = {
    ...state.data,
    installations: [catalogRecord(["1.0.0"])],
    snapshot: {
      plugins: [
        {
          manifest: { ...manifest, version: "1.0.0" },
          origin: "installed",
          enabled: false,
          state: "disabled",
          message: null,
        },
      ],
    },
  };
  state.shop = {
    stale: false,
    error: null,
    entries: [
      { entry: { id: "fixture" }, updateAvailable: false, selectedVersion: { version: "1.0.0" } },
    ],
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  await screen.getByRole("button", { name: "Disabled 1", exact: true }).click();
  await expect.element(screen.getByText("Connect to external services")).toBeVisible();
  await screen.getByRole("switch", { name: "Fixture" }).click();
  expect(state.commands.pluginsSetEnabled).toHaveBeenCalledWith({
    environmentId: "local",
    input: { pluginId: "fixture", enabled: true },
  });
  expect(updateButtons(screen)).toHaveLength(0);
});

it("hides Update when the newer catalog release is already staged", async () => {
  reset();
  state.data = { ...state.data, installations: [catalogRecord(["1.0.0", "1.1.0"], "1.1.0")] };
  state.shop = {
    stale: false,
    error: null,
    entries: [
      { entry: { id: "fixture" }, updateAvailable: true, selectedVersion: { version: "1.1.0" } },
    ],
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  await expect.element(screen.getByRole("button", { name: /fixture/ })).toBeVisible();
  expect(updateButtons(screen)).toHaveLength(0);
});

it("hides Update while the catalog has no answer for the plugin", async () => {
  reset();
  state.data = { ...state.data, installations: [catalogRecord(["1.0.0"])] };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  expect(updateButtons(screen)).toHaveLength(0);
});

it("offers and runs Update when the catalog has a newer release", async () => {
  reset();
  state.data = { ...state.data, installations: [catalogRecord(["1.0.0"])] };
  state.shop = {
    stale: false,
    error: null,
    entries: [
      { entry: { id: "fixture" }, updateAvailable: true, selectedVersion: { version: "1.1.0" } },
    ],
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  await screen.getByRole("button", { name: "Update", exact: true }).click();
  expect(state.commands.pluginsShopUpdate).toHaveBeenCalledWith({
    environmentId: "local",
    input: { id: "fixture" },
  });
});

it.each([
  ["owner/repo", "1.0.0", false],
  ["another/repo", "1.1.0", false],
  ["owner/repo", "1.1.0", true],
] as const)(
  "checks GitHub installs against %s %s before offering an update",
  async (repo, version, available) => {
    reset();
    const record = catalogRecord(["1.0.0"]);
    state.data = {
      ...state.data,
      installations: [
        {
          ...record,
          versions: record.versions.map((v) => ({
            ...v,
            source: { kind: "github", url: "owner/repo@v1.0.0" },
          })),
        },
      ],
    };
    state.shop.entries = [
      {
        entry: { id: "fixture", repoUrl: "https://github.com/" + repo },
        updateAvailable: version !== "1.0.0",
        selectedVersion: { version },
      },
    ];
    await using screen = await render(
      <PluginInstaller environmentId={EnvironmentId.make("local")} />,
    );
    expect(updateButtons(screen)).toHaveLength(available ? 1 : 0);
    if (available) {
      await screen.getByRole("button", { name: "Update", exact: true }).click();
      expect(state.commands.pluginsShopUpdate).toHaveBeenCalledWith({
        environmentId: "local",
        input: { id: "fixture" },
      });
      expect(state.commands.pluginsUpdate).not.toHaveBeenCalled();
      await expect
        .element(screen.getByRole("textbox", { name: "GitHub URL" }))
        .not.toBeInTheDocument();
    }
  },
);
it("re-fetches the catalog when you refresh plugins", async () => {
  reset();
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  await screen.getByRole("button", { name: "Refresh plugins" }).click();
  expect(state.commands.pluginsShopRefresh).toHaveBeenCalledWith({
    environmentId: "local",
    input: {},
  });
  // Both lists re-read after the forced catalog fetch, so the new answer shows.
  await expect.poll(() => state.queryRefresh.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(state.commands.pluginsShopRefresh?.mock.invocationCallOrder[0]).toBeLessThan(
    state.queryRefresh.mock.invocationCallOrder.at(-1) ?? 0,
  );
});

it("hides Update when the catalog answer is stale from a failed fetch", async () => {
  reset();
  state.data = { ...state.data, installations: [catalogRecord(["1.0.0"])] };
  state.shop = {
    stale: true,
    error: null,
    entries: [
      { entry: { id: "fixture" }, updateAvailable: false, selectedVersion: { version: "1.0.0" } },
    ],
  };
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  expect(updateButtons(screen)).toHaveLength(0);
});

it("hides Update when the catalog query failed but still holds an older answer", async () => {
  reset();
  state.data = { ...state.data, installations: [catalogRecord(["1.0.0"])] };
  state.shop = {
    stale: false,
    error: null,
    entries: [
      { entry: { id: "fixture" }, updateAvailable: false, selectedVersion: { version: "1.0.0" } },
    ],
  };
  state.shopQueryError = "The server connection dropped.";
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("local")} />,
  );
  expect(updateButtons(screen)).toHaveLength(0);
});

it("configures the running plugin in its own environment and retries unconfirmed settings", async () => {
  reset();
  stage();
  state.data = {
    ...state.data,
    snapshot: {
      plugins: [
        {
          manifest: {
            ...manifest,
            version: "1.0.0",
            settings: [{ key: "share", type: "boolean", label: "Share name" }],
          },
          origin: "installed",
          state: "running",
          enabled: true,
          message: null,
        },
      ],
    },
  };
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ _tag: "Success", value: { share: false } })
    .mockResolvedValueOnce({ _tag: "Success", value: { share: true } })
    .mockResolvedValueOnce({ _tag: "Success", value: { share: "false" } })
    .mockResolvedValueOnce({ _tag: "Success", value: { share: true } });
  state.commands.pluginsInvoke = invoke;
  await using screen = await render(
    <PluginInstaller environmentId={EnvironmentId.make("remote")} />,
  );
  expect(invoke).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Configure Fixture" }).click();
  const toggle = screen.getByRole("switch", { name: "Share name" });
  await expect.element(toggle).not.toBeChecked();
  expect(invoke).toHaveBeenCalledWith({
    environmentId: "remote",
    input: { pluginId: "fixture", action: "settings.get", input: {} },
  });
  await toggle.click();
  await expect.element(toggle).toBeChecked();
  expect(invoke).toHaveBeenCalledWith({
    environmentId: "remote",
    input: { pluginId: "fixture", action: "settings.set", input: { key: "share", value: true } },
  });
  await toggle.click();
  await screen.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(toggle).toBeChecked();
});
