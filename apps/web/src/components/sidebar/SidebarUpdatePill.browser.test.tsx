import { DeployAccountId, EnvironmentId, type DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";
import {
  describeDeployServer,
  deduplicateDeployServers,
  deployUpdateKey,
  deployServerKey,
} from "./updateEverything.logic";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    refreshDeployServers: vi.fn(),
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: (localUpdateVersion: string | null) => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        refreshDeployServers: mocks.refreshDeployServers,
        summary: "Update everything",
        version: localUpdateVersion,
        rows:
          localUpdateVersion === null
            ? mocks.rows
            : [
                {
                  environmentId: null,
                  label: "This app",
                  app: "this-app" as const,
                  skipped: null,
                  providers: [],
                },
                ...mocks.rows,
              ],
        notices: [],
        machines: [],
        restarts: [],
      };
    },
  };
});

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
  mocks.refreshDeployServers = vi.fn();
}

describe("SidebarUpdatePill update everything", () => {
  it("never restarts another hosted environment through an unchecked shared app", async () => {
    const rows: UpdateEverythingRow[] = ["Local", "Hosted"].map((label) => ({
      environmentId: EnvironmentId.make(label),
      label,
      app: "this-app",
      skipped: null,
      providers: [{ key: label + "-provider", label: "Codex" }],
    }));
    const confirm = vi.fn();
    await using _screen = await render(
      <UpdateEverythingDialog
        open
        onOpenChange={() => {}}
        version="1.2.3"
        rows={rows}
        restarts={[]}
        onConfirm={confirm}
      />,
    );
    await userEvent.click(page.getByRole("checkbox", { name: "Hosted" }));
    await expect
      .element(page.getByRole("checkbox", { name: "Local" }))
      .toHaveAttribute("aria-checked", "mixed");
    for (const box of page.getByRole("checkbox", { name: "This app" }).elements()) {
      expect(box.getAttribute("aria-checked")).toBe("false");
    }
    await userEvent.click(page.getByRole("button", { name: "Update", exact: true }));
    expect(confirm).toHaveBeenCalledWith(new Set(["Local-provider"]), new Map(), new Map());
  });

  it("keeps a shared deploy server separate from either machine's plugin selection", async () => {
    const connections = ["Acer", "Mac"].map((label) =>
      describeDeployServer(
        {
          accountId: DeployAccountId.make(label),
          label,
          host: "deploy.example.com",
          version: "0.2.7",
          canUpdate: true,
        },
        EnvironmentId.make(label),
        "0.2.8",
        true,
      ),
    );
    const server = deduplicateDeployServers(connections)[0]!;
    const rows: UpdateEverythingRow[] = connections.map(({ environmentId, label }) => ({
      environmentId,
      label,
      app: null,
      skipped: null,
      providers: [],
      plugins: [
        {
          key: label + "-plugin",
          environmentId,
          id: "demo",
          name: label + " plugin",
          installedVersion: "1.0.0",
          version: "1.0.1",
          sha256: "a".repeat(64),
          capabilities: [],
          newCapabilities: [],
          externalServices: [],
        },
      ],
    }));
    const confirm = vi.fn();
    await using _screen = await render(
      <UpdateEverythingDialog
        open
        onOpenChange={() => {}}
        version="0.2.8"
        restarts={[]}
        onConfirm={confirm}
        rows={[
          ...rows,
          {
            environmentId: server.environmentId,
            label: server.host,
            app: null,
            skipped: null,
            providers: [],
            deployServer: server,
          },
        ]}
      />,
    );
    const box = (name: string) => page.getByRole("checkbox", { name, exact: true });
    await userEvent.click(page.getByRole("radio", { name: "Mac", exact: true }));
    await userEvent.click(box("Acer"));
    await expect.element(box(server.host)).toBeChecked();
    await expect.element(box("Acer plugin")).not.toBeChecked();
    await userEvent.click(box(server.host));
    await expect.element(box("Mac")).toBeChecked();
    await userEvent.click(box("Mac"));
    await userEvent.click(box("Mac"));
    await expect.element(box(server.host)).not.toBeChecked();
    await userEvent.click(box(server.host));
    await userEvent.click(page.getByRole("button", { name: "Update", exact: true }));
    expect(confirm).toHaveBeenCalledWith(
      new Set(["Mac-plugin", deployUpdateKey(server)]),
      new Map(),
      new Map([[deployServerKey(server), deployUpdateKey(connections[1]!)]]),
    );
  });

  it("shows deploy-server versions and skipped reasons alongside this app", async () => {
    setup(null);
    const targetVersion = "0.2.7-nightly.20261214.44";
    const longLabel = "Development MacBook Pro M4 (777)";
    const rows: UpdateEverythingRow[] = [
      {
        environmentId: null,
        label: longLabel,
        app: "this-app",
        skipped: null,
        providers: ["Claude", "OpenCode", "Antigravity"].map((label) => ({ key: label, label })),
      },
    ];
    for (const [id, version, canUpdate, problem] of [
      ["deploy", "0.2.7-nightly.20261213.43", true, undefined],
      ["current", targetVersion, true, undefined],
      ["failed", targetVersion, false, "Could not verify this release."],
      ["older", "0.2.6", false, undefined],
      ["offline", null, false, "Could not reach offline.example.com."],
    ] as const) {
      const deployServer = describeDeployServer(
        {
          accountId: DeployAccountId.make(id),
          label: id,
          host: `${id}.example.com`,
          version,
          canUpdate,
          ...(problem ? { problem } : {}),
        },
        EnvironmentId.make("local"),
        targetVersion,
        true,
      );
      rows.push({
        environmentId: deployServer.environmentId,
        label: deployServer.host,
        app: null,
        skipped: deployServer.skipped,
        providers: [],
        deployServer,
      });
    }
    const dialog = (currentRows = rows, loading = false) => (
      <UpdateEverythingDialog
        open
        onOpenChange={() => {}}
        version={targetVersion}
        rows={currentRows}
        restarts={[]}
        onConfirm={() => {}}
        checking={loading}
        confirmDisabled={loading}
      />
    );
    await using screen = await render(dialog());
    await expect.element(page.getByRole("heading", { name: "Review updates" })).toBeVisible();
    await expect
      .element(page.getByRole("region", { name: "Deploy servers" }))
      .toMatchTextContent(/0\.2\.7-nightly\.20261213\.43/);
    await expect.element(page.getByText("current.example.com")).not.toBeInTheDocument();
    await expect.element(page.getByText(/Could not verify this release/)).toBeVisible();
    await expect
      .element(page.getByRole("region", { name: "Deploy servers" }))
      .not.toMatchTextContent(/20261214\.44\s*→/);
    await expect.element(page.getByText(/Re-run the installer once/)).toBeVisible();
    await expect.element(page.getByText(/Could not reach offline.example.com/)).toBeVisible();
    await expect.element(page.getByText(longLabel)).toBeVisible();
    await expect.element(page.getByText("Machines · 1")).toBeVisible();
    await expect
      .element(page.getByRole("list", { name: "Providers" }))
      .toMatchTextContent(/Claude.*OpenCode.*Antigravity/);
    await expect.element(page.getByText("restarts last")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeEnabled();
    await screen.rerender(dialog(rows, true));
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
    await screen.rerender(dialog(rows.filter((row) => row.deployServer?.current === true)));
    await expect.element(page.getByRole("heading", { name: "Up to date" })).toBeVisible();
    await expect
      .element(page.getByRole("region", { name: "Deploy servers" }))
      .not.toBeInTheDocument();
  });

  it("keeps the header free of a scrollbar while the checking spinner turns", async () => {
    await using _screen = await render(
      <UpdateEverythingDialog
        open
        onOpenChange={() => {}}
        version="1.2.3"
        rows={[
          {
            environmentId: EnvironmentId.make("remote"),
            label: "Remote",
            app: "server",
            targetVersion: "1.2.3",
            skipped: null,
            providers: [],
          },
        ]}
        restarts={[]}
        onConfirm={() => {}}
        checking
      />,
    );
    const status = page.getByText("Checking for more…");
    await expect.element(status).toBeVisible();
    const spinner = status.element().querySelector("svg")!;
    const description = spinner.closest('[data-slot="alert-dialog-description"]')!;
    // At 45 degrees the icon's corners reach furthest past its row.
    spinner.style.animation = "none";
    spinner.style.rotate = "45deg";
    expect(description.scrollHeight).toBe(description.clientHeight);
    // Long descriptions still scroll.
    expect(getComputedStyle(description).overflowY).toBe("auto");
  });

  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
    expect(mocks.refreshDeployServers).toHaveBeenCalledOnce();
  });

  it("checks this app from its own button before the update state loads", async () => {
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: nightlyUpdate([]) }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(null);
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(checkForUpdate).toHaveBeenCalledOnce();
    expect(mocks.refreshDeployServers).toHaveBeenCalledOnce();
  });

  it("does not check this app from the dialog when updates are unavailable", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates are not available in this build.",
    };
    const checkForUpdate = vi.fn();
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });

  it("adds this app's row when the dialog's check finds a newer build", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const available: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "available",
      availableVersion: "0.0.50-nightly.2",
    };
    const checkForUpdate = vi.fn(async () => {
      // The main process pushes the state it found to every window.
      mocks.update = available;
      mocks.notify();
      return { checked: true, state: available };
    });
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("This app").first()).toBeInTheDocument();
    await expect.element(page.getByText("0.0.50-nightly.2")).toBeInTheDocument();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});
