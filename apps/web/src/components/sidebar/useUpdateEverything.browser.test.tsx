import {
  DeployAccountId,
  DeployError,
  EnvironmentId,
  ServerNpmReleaseError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { serverEnvironment } from "~/state/server";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import { useUpdateEverything } from "./useUpdateEverything";
import { setUpdateEverythingRun, useUpdateEverythingRun } from "./updateEverythingRun";

const mocks = vi.hoisted(() => ({
  appVersion: "0.2.7-nightly.20261210.16",
  newest: "0.2.7-nightly.20261210.34",
  managedPolicy: false,
  environments: [] as ReadonlyArray<unknown>,
  updateServer: vi.fn(),
  updateDeploy: vi.fn(),
  providerMachines: [] as ReadonlyArray<unknown>,
  updateProviders: vi.fn(),
  waitForConnections: vi.fn(async () => {}),
  isEnvironmentConnected: vi.fn((_environmentId: string) => true),
  atoms: {} as Record<string, unknown>,
}));

vi.mock("~/branding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/branding")>()),
  APP_VERSION: mocks.appVersion,
}));
// A browser client: it follows the server that serves it, so it can always move to a newer one.
vi.mock("~/env", () => ({ isElectron: false }));
vi.mock("~/connection/desktopLocal", () => ({
  isDesktopLocalConnectionTarget: () => false,
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("~/state/managedPolicy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/managedPolicy")>()),
  usePrimaryManagedPolicy: () =>
    mocks.managedPolicy ? { organization: "Example Corp", lockedSettings: [] } : undefined,
}));
vi.mock("~/state/npmRelease", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/npmRelease")>()),
  npmReleaseAtom: () => mocks.atoms.release,
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === "deploy-update" ? mocks.updateDeploy : mocks.atoms.command,
}));
vi.mock("~/state/deploy", () => ({
  refreshDeployServerHosts: vi.fn(),
  deployServerHostsAtom: () => mocks.atoms.deployHosts,
  deployEnvironment: { updateServerHost: "deploy-update" },
}));
vi.mock("./updateEverythingRun", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./updateEverythingRun")>()),
  waitForConnections: mocks.waitForConnections,
  isEnvironmentConnected: mocks.isEnvironmentConnected,
}));
vi.mock("~/state/relayUpdates", () => ({
  refreshRelayReleases: vi.fn(),
  relayReleasesAtom: () => mocks.atoms.relays,
}));
vi.mock("~/state/pluginUpdates", () => ({
  refreshPluginUpdates: vi.fn(),
  pluginUpdatesAtom: () => mocks.atoms.plugins,
}));
vi.mock("../ProviderUpdatesAction", () => ({
  useProviderUpdates: () => ({
    machines: mocks.providerMachines,
    updateAll: mocks.updateProviders,
  }),
}));
vi.mock("../ServerUpdateAction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ServerUpdateAction")>()),
  canUpdateServer: () => true,
  useServerUpdate: () => mocks.updateServer,
}));

function environment(id: string, serverVersion: string) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          selfRelay: true,
          plugins: true,
          serverSelfUpdate: "boot-service",
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connection: { phase: "connected", error: null },
    entry: { enabled: true, target: { _tag: "SshConnectionTarget" } },
  };
}

function Probe({ localUpdateVersion }: { readonly localUpdateVersion: string | null }) {
  const everything = useUpdateEverything(localUpdateVersion, undefined, true);
  const run = useUpdateEverythingRun();
  return (
    <div>
      <output data-testid="version">{everything.version ?? "none"}</output>
      <output data-testid="rows">
        {everything.rows.map((row) => `${row.label}:${row.app ?? "-"}`).join("|")}
      </output>
      <output data-testid="run">{JSON.stringify(run)}</output>
      {everything.notices.map((notice) => (
        <p key={notice}>{notice}</p>
      ))}
      <button type="button" onClick={() => void everything.run({})}>
        run
      </button>
    </div>
  );
}

function setup() {
  setUpdateEverythingRun(() => null);
  mocks.managedPolicy = false;
  mocks.environments = [
    environment("remoteTasker4", mocks.appVersion),
    environment("howard-acer", mocks.appVersion),
  ];
  mocks.updateServer = vi.fn(async () => ({ status: "updated" as const }));
  mocks.atoms.release = Atom.make(
    AsyncResult.success({ version: mocks.newest, databaseMigration: 140 }),
  );
  mocks.atoms.command = vi.fn(async () => ({ _tag: "Success" as const, value: {} }));
  mocks.atoms.deployHosts = Atom.make([]);
  mocks.atoms.relays = Atom.make([]);
  mocks.atoms.plugins = Atom.make([]);
  mocks.updateDeploy = vi.fn();
  mocks.isEnvironmentConnected.mockReset().mockReturnValue(true);
  mocks.providerMachines = [];
  mocks.updateProviders = vi.fn(async () => []);
}

describe("useUpdateEverything from a browser client", () => {
  it("only runs reviewed targets, even as providers arrive on an excluded machine", async () => {
    setup();
    const first = EnvironmentId.make("remoteTasker4");
    const second = EnvironmentId.make("howard-acer");
    const codex = { driver: "codex", instanceId: "team" };
    const other = { driver: "claudeAgent", instanceId: "other" };
    const machine = { environmentId: first, label: first, candidates: [codex, other] };
    mocks.providerMachines = [machine];
    mocks.atoms.deployHosts = Atom.make([
      {
        environmentId: second,
        canUpdate: true,
        result: AsyncResult.success([
          {
            accountId: DeployAccountId.make("server"),
            label: "server",
            host: "deploy.example.com",
            version: mocks.appVersion,
            canUpdate: true,
          },
        ]),
      },
    ]);
    const downloadLocal = vi.fn(async () => true);
    const installLocal = vi.fn(async () => true);
    const finished = Promise.withResolvers<void>();
    function Review() {
      const updates = useUpdateEverything(mocks.newest);
      return (
        <UpdateEverythingDialog
          open
          onOpenChange={() => {}}
          rows={updates.rows}
          version={updates.version}
          restarts={updates.restarts}
          onConfirm={(selection) =>
            void updates
              .run({ selection, downloadLocal, installLocal })
              .then(finished.resolve, finished.reject)
          }
        />
      );
    }
    await using screen = await render(<Review />);
    const check = (name: string) => page.getByRole("checkbox", { name, exact: true });
    await userEvent.click(check(second));
    await expect.element(check("deploy.example.com")).not.toBeChecked();
    await userEvent.click(check("p0code"));
    await expect.element(page.getByText(/This app will stay/)).toBeVisible();
    await userEvent.click(check("Codex"));
    await expect.element(check(first)).toHaveAttribute("aria-checked", "mixed");
    await userEvent.click(check(first));
    await expect.element(check("Codex")).toBeChecked();
    await userEvent.click(check(first));
    const update = page.getByRole("button", { name: "Update", exact: true });
    await expect.element(update).toBeDisabled();
    mocks.providerMachines = [
      machine,
      { environmentId: second, label: second, candidates: [codex] },
    ];
    await screen.rerender(<Review />);
    await expect.element(update).toBeDisabled();
    await userEvent.click(check("Codex").first());
    await expect.element(page.getByText("1 provider update")).toBeVisible();
    await userEvent.click(update);
    await finished.promise;
    expect(mocks.updateProviders).toHaveBeenCalledWith({
      quiet: true,
      targets: [{ ...machine, candidates: [codex] }],
    });
    expect(mocks.updateServer).not.toHaveBeenCalled();
    expect(mocks.updateDeploy).not.toHaveBeenCalled();
    expect(downloadLocal).not.toHaveBeenCalled();
    expect(installLocal).not.toHaveBeenCalled();
    expect(mocks.atoms.command).not.toHaveBeenCalled();
  });

  it("finishes every deploy server before restarting a p0code server, even when one fails", async () => {
    setup();
    const environmentId = EnvironmentId.make("remoteTasker4");
    mocks.atoms.deployHosts = Atom.make([
      {
        environmentId,
        canUpdate: true,
        result: AsyncResult.success([
          {
            accountId: DeployAccountId.make("good"),
            label: "Good",
            host: "good.example.com",
            version: mocks.appVersion,
            canUpdate: true,
          },
          {
            accountId: DeployAccountId.make("bad"),
            label: "Bad",
            host: "bad.example.com",
            version: mocks.appVersion,
            canUpdate: true,
          },
        ]),
      },
    ]);
    const gate = Promise.withResolvers<void>();
    mocks.updateDeploy = vi.fn(async ({ input }: { input: { accountId: string } }) => {
      await gate.promise;
      return input.accountId === "bad"
        ? {
            _tag: "Failure",
            cause: Cause.fail(
              new DeployError({ reason: "provider-failed", message: "Release has no p0s assets." }),
            ),
          }
        : { _tag: "Success", value: { status: "updated", version: mocks.newest } };
    });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Probe localUpdateVersion={null} />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "run" }));
    await vi.waitFor(() => expect(mocks.updateDeploy).toHaveBeenCalledTimes(2));
    expect(mocks.updateServer).not.toHaveBeenCalled();
    await expect.element(screen.getByTestId("run")).toMatchTextContent(/"phase":"deploy"/);
    gate.resolve();
    await vi.waitFor(() => expect(mocks.updateServer).toHaveBeenCalledTimes(2));
    await expect
      .element(screen.getByTestId("run"))
      .toMatchTextContent(/Release has no p0s assets\./);
    await expect.element(screen.getByTestId("run")).toMatchTextContent(/"result":"done"/);
  });

  it("updates a shared deploy server once, through the picked machine unless it is already offline", async () => {
    setup();
    const link = (id: string, canUpdate = true) => ({
      environmentId: EnvironmentId.make(id),
      canUpdate,
      result: AsyncResult.success([
        {
          accountId: DeployAccountId.make(`${id}-account`),
          label: "Shared",
          host: "deploy.example.com",
          version: mocks.appVersion,
          canUpdate: true,
        },
      ]),
    });
    mocks.environments = ["one", "two", "three"].map((id) => environment(id, mocks.newest));
    mocks.atoms.deployHosts = Atom.make([link("one"), link("two"), link("three", false)]);
    // The reply is lost: the server may or may not have started the update.
    mocks.updateDeploy = vi.fn(async () => ({
      _tag: "Failure",
      cause: Cause.fail(new DeployError({ reason: "provider-failed", message: "Lost reply." })),
    }));
    const runs: Array<Promise<void>> = [];
    function Review() {
      const updates = useUpdateEverything(null, undefined, true);
      const run = useUpdateEverythingRun();
      return (
        <>
          <output data-testid="run">{JSON.stringify(run)}</output>
          <UpdateEverythingDialog
            open
            onOpenChange={() => {}}
            rows={updates.rows}
            version={updates.version}
            restarts={updates.restarts}
            onConfirm={(selection, relayCodes, deployConnections) =>
              runs.push(updates.run({ selection, relayCodes, deployConnections }))
            }
          />
        </>
      );
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Review />
      </AppAtomRegistryProvider>,
    );
    const update = page.getByRole("button", { name: "Update", exact: true });
    await expect.element(page.getByRole("radio", { name: "one" })).toBeChecked();
    await expect
      .element(page.getByRole("radio", { name: "three · no permission" }))
      .toHaveAttribute("aria-disabled", "true");

    await userEvent.click(page.getByRole("radio", { name: "two" }));
    await userEvent.click(update);
    await Promise.all(runs);
    expect(mocks.updateDeploy).toHaveBeenCalledOnce();
    expect(mocks.updateDeploy).toHaveBeenLastCalledWith({
      environmentId: "two",
      input: { accountId: "two-account", version: mocks.newest },
    });
    await expect.element(screen.getByTestId("run")).toMatchTextContent(/Lost reply\./);

    // "three" is connected but not allowed, so only "one" may stand in.
    mocks.isEnvironmentConnected.mockImplementation((id) => id !== "two");
    await userEvent.click(update);
    await Promise.all(runs);
    expect(mocks.updateDeploy).toHaveBeenCalledTimes(2);
    expect(mocks.updateDeploy).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: "one" }),
    );
  });

  it("updates a relay only when picked with an operator code, before everything else", async () => {
    setup();
    const environmentId = EnvironmentId.make("remoteTasker4");
    mocks.environments = [environment(environmentId, mocks.newest)];
    const link = { linked: true, connected: true, relayUrl: "https://relay.example.com" };
    mocks.atoms.relays = Atom.make([
      {
        environmentId,
        result: AsyncResult.success({
          ...link,
          relayVersion: mocks.appVersion,
          relayCanUpdate: true,
        }),
      },
      {
        environmentId: EnvironmentId.make("current"),
        result: AsyncResult.success({
          ...link,
          relayUrl: "https://current.example.com",
          relayVersion: mocks.newest,
          relayCanUpdate: true,
        }),
      },
      {
        environmentId: EnvironmentId.make("offline"),
        result: AsyncResult.success({
          ...link,
          connected: false,
          relayUrl: "https://offline.example.com",
          relayVersion: mocks.newest,
        }),
      },
    ]);
    mocks.atoms.deployHosts = Atom.make([
      {
        environmentId,
        canUpdate: true,
        result: AsyncResult.success([
          {
            accountId: DeployAccountId.make("server"),
            label: "server",
            host: "deploy.example.com",
            version: mocks.appVersion,
            canUpdate: true,
          },
        ]),
      },
    ]);
    const target = { id: "one", target: mocks.newest };
    // One stand-in for both relay commands: the first call starts the update, the next reads it.
    const relayCommand = vi.fn(async (request: { input: { operatorCode?: string } }) => {
      expect(mocks.updateDeploy).not.toHaveBeenCalled();
      return {
        _tag: "Success" as const,
        value:
          request.input.operatorCode === undefined
            ? { ...link, relayUpdate: { ...target, state: "failed", error: "No space left." } }
            : { ...target, state: "pending" },
      };
    });
    mocks.atoms.command = relayCommand;
    mocks.updateDeploy = vi.fn(async () => ({ _tag: "Success", value: {} }));
    const finished = Promise.withResolvers<void>();
    function Review() {
      const updates = useUpdateEverything(null, undefined, true);
      const run = useUpdateEverythingRun();
      return (
        <>
          <output data-testid="run">{JSON.stringify(run)}</output>
          <UpdateEverythingDialog
            open
            onOpenChange={() => {}}
            rows={updates.rows}
            version={updates.version}
            restarts={updates.restarts}
            onConfirm={(selection, relayCodes) =>
              void updates.run({ selection, relayCodes }).then(finished.resolve, finished.reject)
            }
          />
        </>
      );
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Review />
      </AppAtomRegistryProvider>,
    );
    const relay = page.getByRole("checkbox", { name: "relay.example.com", exact: true });
    const update = page.getByRole("button", { name: "Update", exact: true });
    await expect.element(relay).not.toBeChecked();
    await expect.element(page.getByText("current.example.com")).not.toBeInTheDocument();
    await expect.element(page.getByText("offline.example.com")).toBeVisible();
    await expect.element(page.getByText("Skipped: not connected")).toBeVisible();
    await expect.element(update).toBeEnabled();
    await userEvent.click(relay);
    await expect.element(update).toBeDisabled();
    await userEvent.fill(page.getByLabelText("Operator code for relay.example.com"), " code ");
    await userEvent.click(update);
    await finished.promise;
    expect(relayCommand).toHaveBeenNthCalledWith(1, {
      environmentId,
      input: {
        relayUrl: "https://relay.example.com",
        version: mocks.newest,
        operatorCode: "code",
      },
    });
    expect(mocks.waitForConnections).toHaveBeenCalledWith([environmentId]);
    expect(mocks.updateDeploy).toHaveBeenCalledOnce();
    const run = screen.getByTestId("run").element().textContent;
    expect(run).toContain("No space left.");
    expect(run).not.toContain("operatorCode");
  });

  it("updates only reviewed plugins, pinned to their release, and activates no new permission", async () => {
    setup();
    const environmentIds = ["remoteTasker4", "howard-acer"].map((id) => EnvironmentId.make(id));
    const [first, second] = environmentIds;
    mocks.environments = environmentIds.map((id) => environment(id, mocks.newest));
    const sha256 = "a".repeat(64);
    const plugin = (id: string, capabilities: ReadonlyArray<string>) => ({
      record: {
        id,
        activeVersion: "1.0.0",
        previousVersion: null,
        stagedVersion: null,
        removedDataAt: null,
        versions: [
          {
            version: "1.0.0",
            source: { kind: "catalog", id },
            consentedCapabilities: ["usage:read"],
            consented: true,
          },
        ],
      },
      state: {
        entry: { id, name: id },
        installedVersion: "1.0.0",
        selectedVersion: { version: "1.1.0", sha256, capabilities },
        updateAvailable: true,
      },
    });
    const excluded = plugin("excluded", []);
    const plugins = [
      excluded,
      plugin("same", ["usage:read"]),
      plugin("wider", ["usage:read", "data:backup"]),
    ];
    const refreshedPlugins = () =>
      Atom.make(
        environmentIds.map((environmentId) => ({
          environmentId,
          installed: AsyncResult.success({
            snapshot: { plugins: [] },
            installations: plugins.map(({ record }) => record),
            stagedManifests: [],
          }),
          shop: AsyncResult.success({
            entries: plugins.map(({ state }) => state),
            stale: false,
            error: null,
          }),
        })),
      );
    mocks.atoms.plugins = refreshedPlugins();
    // Like the server: it activates only on request, and otherwise leaves the version staged.
    const command = vi.fn(
      async ({ input }: { input: { reviewed: { activateIfUnchanged?: boolean } } }) => ({
        _tag: "Success" as const,
        value: {
          record: input.reviewed.activateIfUnchanged
            ? { activeVersion: "1.1.0", stagedVersion: null }
            : { activeVersion: "1.0.0", stagedVersion: "1.1.0" },
        },
      }),
    );
    mocks.atoms.command = command;
    const finished = Promise.withResolvers<void>();
    function Review() {
      const updates = useUpdateEverything(null, undefined, true);
      return (
        <UpdateEverythingDialog
          open
          onOpenChange={() => {}}
          rows={updates.rows}
          version={updates.version}
          restarts={updates.restarts}
          onConfirm={(selection) =>
            void updates.run({ selection }).then(finished.resolve, finished.reject)
          }
        />
      );
    }
    await using screen = await render(<Review />);
    await expect.element(page.getByText(/6 plugin updates/)).toBeVisible();
    await expect
      .element(page.getByText(/New permissions: Back up and restore your data/).first())
      .toBeVisible();
    await userEvent.click(page.getByRole("checkbox", { name: second!, exact: true }));
    const excludedBox = page.getByRole("checkbox", { name: "excluded", exact: true }).first();
    await userEvent.click(excludedBox);
    await expect.element(page.getByText(/2 plugin updates/)).toBeVisible();
    // Refreshing the catalog must never turn a skipped plugin back on.
    excluded.state.selectedVersion = {
      ...excluded.state.selectedVersion,
      version: "1.2.0",
      sha256: "b".repeat(64),
    };
    mocks.atoms.plugins = refreshedPlugins();
    await screen.rerender(<Review />);
    await expect.element(excludedBox).not.toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Update", exact: true }));
    await finished.promise;
    const reviewed = { installedVersion: "1.0.0", version: "1.1.0", sha256 };
    expect(command.mock.calls.map(([request]) => request)).toEqual([
      {
        environmentId: first,
        input: { id: "same", reviewed: { ...reviewed, activateIfUnchanged: true } },
      },
      { environmentId: first, input: { id: "wider", reviewed } },
    ]);
    expect(mocks.updateServer).not.toHaveBeenCalled();
  });

  it("leaves relays alone when a run has no reviewed selection", async () => {
    setup();
    mocks.atoms.relays = Atom.make([
      {
        environmentId: EnvironmentId.make("remoteTasker4"),
        result: AsyncResult.success({
          linked: true,
          connected: true,
          relayUrl: "https://relay.example.com",
          relayVersion: mocks.appVersion,
          relayCanUpdate: true,
        }),
      },
    ]);
    await using screen = await render(<Probe localUpdateVersion={null} />);
    await userEvent.click(screen.getByRole("button", { name: "run" }));
    await vi.waitFor(() => expect(mocks.updateServer).toHaveBeenCalledTimes(2));
    expect(mocks.atoms.command).not.toHaveBeenCalled();
  });

  it("queries each upstream host on its own track and keeps the p0code release separate", async () => {
    setup();
    const stock = (id: string, version: string) => {
      const base = environment(id, version);
      return {
        ...base,
        serverConfig: {
          ...base.serverConfig,
          environment: {
            ...base.serverConfig.environment,
            capabilities: {
              repositoryIdentity: true,
              serverSelfUpdate: "boot-service",
              npmReleaseLookup: true,
            },
          },
        },
      };
    };
    mocks.environments = [
      environment("fork", mocks.appVersion),
      stock("stock", "0.9.1"),
      stock("nightly", "0.9.2-nightly.20261210.1"),
      { ...stock("offline", "0.1.1"), connection: { phase: "disconnected", error: null } },
    ];
    using query = vi.spyOn(serverEnvironment, "npmRelease").mockImplementation(({ input }) =>
      Atom.make(
        AsyncResult.success({
          version: input.spec === "nightly" ? "0.9.2-nightly.20261210.2" : "0.9.2",
        }),
      ),
    );
    function Review() {
      const updates = useUpdateEverything(null, undefined, true);
      return (
        <UpdateEverythingDialog
          open
          rows={updates.rows}
          restarts={updates.restarts}
          version={updates.version}
          onOpenChange={() => {}}
          onConfirm={(selection) => void updates.run({ selection })}
        />
      );
    }
    await using _screen = await render(<Review />);
    expect(query.mock.calls.map(([request]) => request)).toEqual([
      { environmentId: "stock", input: { spec: "latest" } },
      { environmentId: "nightly", input: { spec: "nightly" } },
    ]);
    await expect
      .element(page.getByRole("checkbox", { name: "T3 Code · 0.9.2", exact: true }))
      .toBeChecked();
    await expect
      .element(
        page.getByRole("checkbox", { name: "T3 Code · 0.9.2-nightly.20261210.2", exact: true }),
      )
      .toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Update", exact: true }));
    await vi.waitFor(() => expect(mocks.updateServer).toHaveBeenCalledTimes(3));
    expect(
      mocks.updateServer.mock.calls.map(([target]) => [
        target.environmentId,
        target.serverProduct,
        target.targetVersion,
      ]),
    ).toEqual([
      ["fork", "p0code", mocks.newest],
      ["stock", "t3code", "0.9.2"],
      ["nightly", "t3code", "0.9.2-nightly.20261210.2"],
    ]);
  });

  it("moves the fleet to the newest nightly while no app update is on offer", async () => {
    setup();
    await using screen = await render(<Probe localUpdateVersion={null} />);

    await expect.element(screen.getByTestId("version")).toHaveTextContent(mocks.newest);
    await expect
      .element(screen.getByTestId("rows"))
      .toHaveTextContent("remoteTasker4:server|howard-acer:server");

    await userEvent.click(screen.getByRole("button", { name: "run" }));
    await vi.waitFor(() => expect(mocks.updateServer).toHaveBeenCalledTimes(2));
    expect(mocks.updateServer).toHaveBeenCalledWith(
      expect.objectContaining({ serverLabel: "remoteTasker4", targetVersion: mocks.newest }),
      { quiet: true },
    );
  });

  it("says when the newest release could not be checked", async () => {
    setup();
    mocks.atoms.release = Atom.make(
      AsyncResult.failure(
        Cause.fail(new ServerNpmReleaseError({ reason: "GitHub Releases could not be reached." })),
      ),
    );
    await using screen = await render(<Probe localUpdateVersion={null} />);

    await expect
      .element(
        screen.getByText(
          /Couldn't check for the newest p0code release\. .*GitHub Releases could not be reached\./,
        ),
      )
      .toBeInTheDocument();
  });

  it("keeps this app's own feed when its policy manages updates", async () => {
    setup();
    mocks.managedPolicy = true;
    await using screen = await render(<Probe localUpdateVersion={null} />);

    await expect.element(screen.getByTestId("version")).toHaveTextContent("none");
  });
});
