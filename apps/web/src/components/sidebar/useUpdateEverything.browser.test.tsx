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
  mocks.updateDeploy = vi.fn();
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
