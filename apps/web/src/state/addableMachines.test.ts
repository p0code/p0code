import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { addableMachines, relayPortalUrl } from "./addableMachines";

const id = EnvironmentId.make;
const device = (name: string, online = true, current = false) => ({
  environmentId: id(name),
  label: name.toUpperCase(),
  httpBaseUrl: `https://${name}.connect.example`,
  online,
  current,
});
const peer = (name: string, label = name.toUpperCase()) => ({
  environmentId: id(name),
  label,
  origin: `https://${name}.relay.example`,
});

it("lists each reachable unsaved machine once, preferring T3 Connect", () => {
  const { machines, someUnreachable } = addableMachines({
    savedIds: new Set([id("saved")]),
    devices: [device("self", true, true), device("saved"), device("both"), device("off", false)],
    peers: [peer("saved"), peer("both"), peer("home")],
  });
  expect(machines.map(({ label, source }) => [label, source])).toEqual([
    ["BOTH", "t3-connect"],
    ["HOME", "self-relay"],
  ]);
  expect(someUnreachable).toBe(true);
});

it("prefers an approved account route over T3 Connect for the same environment only", () => {
  const { machines } = addableMachines({
    savedIds: new Set(),
    devices: [device("both"), device("other")],
    peers: [peer("both"), peer("other")],
    pairableOrigins: [peer("both").origin],
  });
  expect(machines).toMatchObject([
    { source: "self-relay", host: peer("both").origin },
    { source: "t3-connect", host: device("other").httpBaseUrl },
  ]);
});

it("uses the relay for a machine T3 Connect cannot reach", () => {
  const { machines, someUnreachable } = addableMachines({
    savedIds: new Set(),
    devices: [device("both", false)],
    peers: [peer("both")],
  });
  expect(machines).toMatchObject([{ source: "self-relay" }]);
  expect(someUnreachable).toBe(false);
});

it("never uses an environment ID as a name", () => {
  const { machines } = addableMachines({
    savedIds: new Set(),
    devices: [],
    peers: [peer("7f3a", "7f3a"), null],
  });
  expect(machines).toMatchObject([{ label: null }]);
});

it("opens the portal only on the relay's own web address", () => {
  expect(relayPortalUrl("https://relay.example/x?y")).toBe("https://relay.example/portal");
  expect(relayPortalUrl("javascript:alert(1)")).toBeNull();
  expect(relayPortalUrl(null)).toBeNull();
});
