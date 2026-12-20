import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { isClientHostEnvironment } from "./clientHostEnvironment";

import {
  createLocalEnvironmentIdAtom,
  resolveConnectedHostEnvironmentId,
} from "./primaryEnvironment";

const PRIMARY = EnvironmentId.make("primary");
const SERVICE = EnvironmentId.make("service");
const REMOTE = EnvironmentId.make("remote");

function localEnvironmentId(input: {
  primary: EnvironmentId | null;
  host: string | null;
  catalog: ReadonlyArray<EnvironmentId>;
}) {
  const atom = createLocalEnvironmentIdAtom({
    primaryEnvironmentIdAtom: Atom.make(input.primary),
    hostEnvironmentIdAtom: Atom.make(input.host),
    catalogValueAtom: Atom.make({ entries: new Map(input.catalog.map((id) => [id, null])) }),
  });
  return AtomRegistry.make().get(atom);
}

describe("localEnvironmentIdAtom", () => {
  it("uses the connected background service sharing the app's T3 home when there is no primary", () => {
    expect(localEnvironmentId({ primary: null, host: "service", catalog: [REMOTE, SERVICE] })).toBe(
      SERVICE,
    );
  });
});

describe("resolveConnectedHostEnvironmentId", () => {
  it("follows primary changes for new host codes", () => {
    expect(
      resolveConnectedHostEnvironmentId({
        primaryEnvironmentId: PRIMARY,
        localEnvironmentId: SERVICE,
        connectedEnvironmentIds: [PRIMARY, SERVICE],
      }),
    ).toBe(PRIMARY);
    expect(
      resolveConnectedHostEnvironmentId({
        primaryEnvironmentId: REMOTE,
        localEnvironmentId: SERVICE,
        connectedEnvironmentIds: [REMOTE, SERVICE],
      }),
    ).toBe(REMOTE);
  });

  it("uses connected local service only without a primary, never falls back to another connected environment", () => {
    expect(
      resolveConnectedHostEnvironmentId({
        primaryEnvironmentId: null,
        localEnvironmentId: SERVICE,
        connectedEnvironmentIds: [SERVICE, REMOTE],
      }),
    ).toBe(SERVICE);
    expect(
      resolveConnectedHostEnvironmentId({
        primaryEnvironmentId: PRIMARY,
        localEnvironmentId: SERVICE,
        connectedEnvironmentIds: [SERVICE, REMOTE],
      }),
    ).toBeNull();
  });
});

it("recognizes the desktop host service and direct browser loopback, excluding remote primaries", () => {
  const target = (httpBaseUrl: string) =>
    new PrimaryConnectionTarget({
      environmentId: PRIMARY,
      label: "Local",
      httpBaseUrl,
      wsBaseUrl: "ws://localhost/ws",
    });
  expect(isClientHostEnvironment(SERVICE, "service", null, true)).toBe(true);
  expect(isClientHostEnvironment(REMOTE, "service", target("https://remote.example"), false)).toBe(
    false,
  );
  expect(isClientHostEnvironment(PRIMARY, null, target("http://localhost:3000"), false)).toBe(true);
  expect(isClientHostEnvironment(PRIMARY, null, target("http://127.0.0.1:3000"), false)).toBe(true);
  expect(isClientHostEnvironment(PRIMARY, null, target("https://remote.example"), true)).toBe(true);
  expect(isClientHostEnvironment(REMOTE, null, null, true)).toBe(false);
  for (const target of [
    new SshConnectionTarget({ environmentId: REMOTE, label: "SSH", connectionId: "ssh-1" }),
    new BearerConnectionTarget({
      connectionId: "test-remote",
      environmentId: REMOTE,
      label: "Relay",
    }),
  ]) {
    expect(isClientHostEnvironment(REMOTE, "service", target, true)).toBe(false);
  }
});
