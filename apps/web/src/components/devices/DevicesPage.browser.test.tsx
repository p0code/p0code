import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  BridgeError,
  type ConnectionCatalogError,
  EnvironmentId,
  type SelfRelayStatus,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { environmentCatalog } from "~/connection/catalog";
import { connectPairing, reachesEnvironment } from "~/connection/onboarding";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import type { EnvironmentPresentation } from "~/state/environments";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { DevicesPage } from "./DevicesPage";
import { RelayWorkspaceSync } from "./RelayWorkspace";

const catalogProblem = await vi.hoisted(async () =>
  (await import("effect/reactivity")).Atom.make<
    (ConnectionCatalogError & { pending?: boolean }) | null
  >(null),
);
const primary = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("workstation"),
  label: "Workstation",
  httpBaseUrl: "http://localhost:3773",
  wsBaseUrl: "ws://localhost:3773/ws",
});
const saved = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("build"),
  label: "Build server",
  connectionId: "build",
});
const studio = {
  environmentId: EnvironmentId.make("studio"),
  label: "Studio",
  host: "https://studio.example",
  source: "t3-connect" as const,
};

const lab = {
  environmentId: EnvironmentId.make("lab"),
  label: "Home lab",
  host: "https://lab.example",
  source: "self-relay" as const,
};

function presentation(target: typeof primary | typeof saved): EnvironmentPresentation {
  const enabled = target === primary;
  return {
    environmentId: target.environmentId,
    label: target.label,
    displayUrl: null,
    relayManaged: false,
    pinned: false,
    entry: { target, enabled, profile: Option.none() },
    connection: { phase: enabled ? "connected" : "available", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: null,
  };
}

const relay: SelfRelayStatus = {
  slug: "workstation",
  linked: true,
  connected: true,
  relayUrl: "https://relay.example",
  publicOrigin: "https://workstation.relay.example",
  certificate: "ready",
  problem: null,
  acmeAccountUri: null,
  caaRecords: [],
  publicHosts: false,
  publicDomain: null,
  ports: [],
  accountName: "owner",
  peerOrigins: [lab.host, "https://build.example"],
  pairablePeerOrigins: [lab.host, "https://build.example"],
};
const liveStatus = Atom.make(AsyncResult.success(relay));
const directory = Atom.make(
  AsyncResult.success([
    { environmentId: saved.environmentId, label: saved.label, origin: "https://build.example" },
    { environmentId: lab.environmentId, label: lab.label, origin: lab.host },
  ]),
);
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentSessionId: () => "test-session",
}));
vi.mock(import("~/connection/catalog"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: Atom.make((get) => ({
        storageCatalogError: get(catalogProblem),
        isReady: true,
        entries: new Map([
          ["build", { enabled: false, target: { _tag: "BearerConnectionTarget" } }],
        ]),
      })) as never,
    },
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const allowed = Atom.make(true);
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make((): ServerConfig["keybindings"] => []),
    serverEnvironment: {
      ...actual.serverEnvironment,
      relayStatus: (() => liveStatus) as never,
      relayPairPeer: { ...actual.serverEnvironment.relayPairPeer, permissionAtom: () => allowed },
    },
  };
});
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock("~/hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("~/hooks/useScratchProject", () => ({ useScratchProject: () => ({}) }));
vi.mock("~/state/entities", () => ({
  useProfileProjects: () => [],
  useProfileThreads: () => [],
  useProjects: () => [],
  useVisibleThreadShells: () => [],
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => primary.environmentId,
  useDevicesSupported: () => true,
  useEnvironments: () => ({
    environments: [presentation(saved), presentation(primary)],
    isReady: true,
    catalogError: null,
    networkStatus: "online" as const,
    presentationById: new Map(),
  }),
}));
vi.mock(import("~/state/addableMachines"), async (original) => ({
  ...(await original()),
  relayPeersAtom: (() => directory) as never,
  useAddableMachines: () => ({
    relay,
    machines: [studio, lab],
    offline: [
      { host: "https://travel.example", label: "Travel laptop" },
      { host: "https://cda9b218fa.relay.example", label: null },
      { host: "http://localhost:3773", label: null },
    ],
    someUnreachable: true,
    bridgeEnvironmentId: primary.environmentId,
    hasAccount: true,
    portalUrl: "https://relay.example/portal",
    relayDown: false,
    isPending: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
const useAtomCommand = vi.hoisted(() => vi.fn());
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand }));

it("explains missing saved connections alongside discovered devices until the keychain unlocks", async () => {
  useAtomCommand.mockImplementation(() => vi.fn());
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <DevicesPage />
    </AppAtomRegistryProvider>,
    { router: "/devices" },
  );
  const error = { reason: "encryption-unavailable", message: "Locked" } as const;
  const devices = page.getByRole("dialog", { name: "Devices" });
  await expect.element(devices.getByRole("button", { name: "Connect Studio" })).toBeVisible();
  appAtomRegistry.set(catalogProblem, { ...error, pending: true });
  await expect.element(devices.getByText(/Allow keychain access/)).toBeVisible();
  appAtomRegistry.set(catalogProblem, error);
  await expect.element(devices.getByText(/quit and reopen p0code/)).toBeVisible();
  appAtomRegistry.set(catalogProblem, null);
  await expect.element(devices.getByText("Saved connections are locked")).not.toBeInTheDocument();
});

it("recovers a T3 sign-in refusal only through an approved address answering as the selected machine", async () => {
  const host = "https://studio.relay.example";
  const issue = vi.fn().mockResolvedValue(AsyncResult.success({ host, pairingCode: "RELAY" }));
  const redeem = vi.fn().mockResolvedValue(AsyncResult.success(studio.environmentId));
  const request = vi
    .fn()
    .mockResolvedValue(
      AsyncResult.fail(
        new BridgeError({ reason: "pairing_sign_in_rejected", message: "Cannot pair" }),
      ),
    );
  const probe = vi
    .fn()
    .mockImplementation(async (input: { host: string }) =>
      AsyncResult.success(input.host === host),
    );
  useAtomCommand.mockImplementation((atom: unknown) => {
    if (atom === serverEnvironment.t3ConnectPair) return request;
    if (atom === peerLinkEnvironment.pairClient)
      return async () => AsyncResult.fail(new Error("No link"));
    if (atom === serverEnvironment.readRelayStatus)
      return async () => AsyncResult.success({ ...relay, pairablePeerOrigins: [lab.host, host] });
    if (atom === reachesEnvironment) return probe;
    if (atom === serverEnvironment.relayPairPeer) return issue;
    if (atom === connectPairing) return redeem;
    return vi.fn();
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <DevicesPage />
    </AppAtomRegistryProvider>,
    { router: "/devices" },
  );
  await page.getByRole("button", { name: "Connect Studio" }).click();
  await vi.waitFor(() =>
    expect(redeem).toHaveBeenCalledExactlyOnceWith({
      host,
      pairingCode: "RELAY",
      expectedEnvironmentId: studio.environmentId,
    }),
  );
  expect(issue).toHaveBeenCalledExactlyOnceWith({
    environmentId: primary.environmentId,
    input: {
      host,
      environmentId: studio.environmentId,
      workspace: { slug: relay.slug, accountName: relay.accountName },
    },
  });
  expect(probe).toHaveBeenCalledWith({ host: lab.host, environmentId: studio.environmentId });
});

it("checks the selected device identity for automatic pairing and manual fallback", async () => {
  const enable = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
  const linked = vi
    .fn()
    .mockResolvedValue(AsyncResult.success({ type: "credential", credential: "LINKED" }));
  const request = vi.fn().mockResolvedValue(AsyncResult.fail(new Error("Enter a pairing code.")));
  const pair = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
  useAtomCommand.mockImplementation((atom: unknown) => {
    if (atom === environmentCatalog.setEnabled) return enable;
    if (atom === peerLinkEnvironment.pairClient) return linked;
    if (atom === serverEnvironment.t3ConnectPair) return request;
    if (atom === connectPairing) return pair;
    return vi.fn();
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <DevicesPage />
    </AppAtomRegistryProvider>,
    { router: "/devices" },
  );

  const devices = page.getByRole("dialog", { name: "Devices" });
  await expect.element(devices.getByText("Connected · Current")).toBeVisible();
  await expect.element(devices.getByRole("button", { name: "Open Workstation" })).toBeEnabled();
  await expect.element(devices.getByText("Available to connect")).toBeVisible();
  await expect.element(devices.getByText("Travel laptop")).not.toBeInTheDocument();
  await devices.getByRole("button", { name: "Unavailable · 2" }).click();
  await expect.element(devices.getByText("Travel laptop")).toBeVisible();
  await expect.element(devices.getByText("cda9b218fa.relay.example")).toBeVisible();
  await expect.element(devices.getByText("localhost:3773")).not.toBeInTheDocument();
  await expect
    .element(devices.getByRole("button", { name: "Connect Travel laptop" }))
    .not.toBeInTheDocument();

  await devices.getByRole("button", { name: "Connect Build server" }).click();
  expect(enable).toHaveBeenCalledExactlyOnceWith({
    environmentId: saved.environmentId,
    enabled: true,
  });

  await devices.getByRole("button", { name: "Connect Home lab" }).click();
  expect(pair).toHaveBeenCalledExactlyOnceWith({
    host: lab.host,
    pairingCode: "LINKED",
    expectedEnvironmentId: lab.environmentId,
  });

  await devices.getByRole("button", { name: "Connect Studio" }).click();
  const manual = page.getByRole("dialog", { name: "Connect to Studio" });
  await expect.element(manual.getByText("Enter a pairing code.")).toBeVisible();
  expect(request).toHaveBeenCalledExactlyOnceWith({
    environmentId: primary.environmentId,
    input: { environmentId: studio.environmentId },
  });
  await manual.getByPlaceholder("PAIRCODE").fill("MANUAL");
  await manual.getByRole("button", { name: "Add environment" }).click();
  await expect.element(manual).not.toBeInTheDocument();
  await expect.element(devices).toBeVisible();
  expect(pair).toHaveBeenNthCalledWith(2, {
    host: studio.host,
    pairingCode: "MANUAL",
    expectedEnvironmentId: studio.environmentId,
  });
});

it("joins only approved unsaved machines and discards a code if sync stops", async () => {
  const first = Promise.withResolvers<ReturnType<typeof issued>>();
  function issued() {
    return AsyncResult.success({ host: lab.host, pairingCode: "ONEUSE" });
  }
  const issue = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(issued());
  const register = vi.fn().mockResolvedValue(AsyncResult.success(lab.environmentId));
  useAtomCommand.mockImplementation((atom: unknown) => {
    if (atom === serverEnvironment.relayPairPeer) return issue;
    if (atom === connectPairing) return register;
    return vi.fn();
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <RelayWorkspaceSync />
      <DevicesPage />
    </AppAtomRegistryProvider>,
    { router: "/devices" },
  );
  const toggle = screen.getByRole("switch", { name: /Connect all relay machines/ });
  await expect.element(toggle).not.toBeChecked();
  expect(issue).not.toHaveBeenCalled();
  await toggle.click();
  await vi.waitFor(() => expect(issue).toHaveBeenCalledTimes(1));
  expect(issue.mock.calls[0]?.[0]).toEqual({
    environmentId: primary.environmentId,
    input: {
      host: lab.host,
      environmentId: lab.environmentId,
      workspace: { slug: relay.slug, accountName: relay.accountName },
    },
  });
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  first.resolve(issued());
  await toggle.click();
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
  expect(register.mock.calls[0]?.[0]).toEqual({
    host: lab.host,
    expectedEnvironmentId: lab.environmentId,
    pairingCode: "ONEUSE",
  });
  expect(issue).toHaveBeenCalledTimes(2);
  // A newly approved machine joins without re-pairing the previous one.
  issue.mockResolvedValue(AsyncResult.success({ host: studio.host, pairingCode: "STUDIO" }));
  appAtomRegistry.set(
    liveStatus,
    AsyncResult.success({
      ...relay,
      pairablePeerOrigins: [lab.host, studio.host],
    }),
  );
  appAtomRegistry.set(
    directory,
    AsyncResult.success([
      { environmentId: lab.environmentId, label: lab.label, origin: lab.host },
      { environmentId: studio.environmentId, label: studio.label, origin: studio.host },
    ]),
  );
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
  expect(register.mock.calls[1]?.[0]).toEqual({
    host: studio.host,
    expectedEnvironmentId: studio.environmentId,
    pairingCode: "STUDIO",
  });
  expect(issue).toHaveBeenCalledTimes(3);
  await toggle.click();
});
