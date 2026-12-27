import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, type RemoteOpenTarget } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it } from "vite-plus/test";

import { type Machine, resolveOwnMachineEnvironmentIds } from "./screenRoute";

const id = EnvironmentId.make;
const machine = (
  target: ConnectionTarget,
  remoteOpenTargets: ReadonlyArray<RemoteOpenTarget> = [],
): Machine => ({ entry: { target, profile: Option.none() }, remoteOpenTargets });
const primary = (name: string, httpBaseUrl: string) =>
  new PrimaryConnectionTarget({
    environmentId: id(name),
    label: name,
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace("http", "ws"),
  });
const relay = (name: string) => new RelayConnectionTarget({ environmentId: id(name), label: name });
const bearer = (name: string, httpBaseUrl: string) => ({
  target: new BearerConnectionTarget({
    environmentId: id(name),
    label: name,
    connectionId: name,
  }),
  profile: Option.some(
    new BearerConnectionProfile({
      environmentId: id(name),
      label: name,
      connectionId: name,
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace("http", "ws"),
    }),
  ),
});

it("finds this computer behind every identifiable alias without claiming remote machines", () => {
  const tailscale = (host: string): RemoteOpenTarget => ({ kind: "tailscale", host });
  const mdns: RemoteOpenTarget = { kind: "mdns", host: "mac.local" };
  const own = resolveOwnMachineEnvironmentIds(
    new Map<EnvironmentId, Machine>([
      [
        id("primary"),
        machine(primary("primary", "http://127.0.0.1:3773"), [tailscale("my-mac.ts.net"), mdns]),
      ],
      [id("service"), machine(relay("service"))],
      [
        id("loopback"),
        { entry: bearer("loopback", "http://localhost:4000"), remoteOpenTargets: [] },
      ],
      [
        id("alternate"),
        {
          entry: {
            target: relay("alternate"),
            profile: Option.none(),
            alternateRoutes: [bearer("alternate", "http://[::1]:4000")],
          },
          remoteOpenTargets: [],
        },
      ],
      [id("second-server"), machine(relay("second-server"), [tailscale("My-Mac.ts.net.")])],
      [id("remote"), machine(relay("remote"), [tailscale("other-mac.ts.net"), mdns])],
      [id("lan"), { entry: bearer("lan", "http://192.168.1.9:3773"), remoteOpenTargets: [] }],
      [
        id("ssh"),
        machine(
          new SshConnectionTarget({ environmentId: id("ssh"), label: "ssh", connectionId: "ssh" }),
        ),
      ],
    ]),
    "service",
  );
  expect([...own].sort()).toEqual(["alternate", "loopback", "primary", "second-server", "service"]);
});

it("treats a desktop primary at a remote URL as another computer", () => {
  expect(
    resolveOwnMachineEnvironmentIds(
      new Map<EnvironmentId, Machine>([
        [id("remote"), machine(primary("remote", "https://studio.example"))],
      ]),
      "service",
    ).size,
  ).toBe(0);
});
