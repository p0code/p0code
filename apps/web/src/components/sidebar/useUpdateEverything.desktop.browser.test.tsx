import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { useUpdateEverything } from "./useUpdateEverything";

const mocks = vi.hoisted(() => ({
  appVersion: "0.2.7-nightly.20261210.16",
  newest: "0.2.7-nightly.20261210.34",
  environments: [] as ReadonlyArray<unknown>,
  updateServer: vi.fn(),
  atoms: {} as Record<string, unknown>,
}));

vi.mock("~/branding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/branding")>()),
  APP_VERSION: mocks.appVersion,
}));
// The desktop app, which can only install the build its own updater offers.
vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("~/connection/desktopLocal", () => ({
  isDesktopLocalConnectionTarget: () => false,
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("~/state/managedPolicy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/managedPolicy")>()),
  usePrimaryManagedPolicy: () => undefined,
}));
vi.mock("~/state/npmRelease", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/npmRelease")>()),
  npmReleaseAtom: () => mocks.atoms.release,
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => mocks.atoms.command,
}));
vi.mock("../ProviderUpdatesAction", () => ({
  useProviderUpdates: () => ({ machines: [], updateAll: async () => [] }),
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
  return (
    <div>
      <output data-testid="version">{everything.version ?? "none"}</output>
      <output data-testid="rows">
        {everything.rows.map((row) => `${row.label}:${row.app ?? "-"}`).join("|")}
      </output>
      {everything.notices.map((notice) => (
        <p key={notice}>{notice}</p>
      ))}
    </div>
  );
}

function setup() {
  mocks.environments = [
    environment("remoteTasker4", mocks.appVersion),
    environment("howard-acer", mocks.appVersion),
  ];
  mocks.updateServer = vi.fn(async () => ({ status: "updated" as const }));
  mocks.atoms.release = Atom.make(
    AsyncResult.success({ version: mocks.newest, databaseMigration: 140 }),
  );
  mocks.atoms.command = vi.fn(async () => ({ _tag: "Success" as const, value: {} }));
}

describe("useUpdateEverything from the desktop app", () => {
  it("keeps servers on this app's version until the app can install the new one", async () => {
    setup();
    await using screen = await render(<Probe localUpdateVersion={null} />);

    await expect.element(screen.getByTestId("version")).toHaveTextContent("none");
    await expect
      .element(screen.getByText(`Servers stay on ${mocks.appVersion} until this app updates.`))
      .toBeInTheDocument();
  });

  it("moves the fleet with an app update found in the same run", async () => {
    setup();
    await using screen = await render(<Probe localUpdateVersion={mocks.newest} />);

    await expect.element(screen.getByTestId("version")).toHaveTextContent(mocks.newest);
    await expect
      .element(screen.getByTestId("rows"))
      .toHaveTextContent("This app:this-app|remoteTasker4:server|howard-acer:server");
  });
});
