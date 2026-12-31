import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { AuthRelayReadScope, type BridgeDevice, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentIdentities } from "./environments";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";
import { hostOf, useT3ConnectDevices } from "./t3Connect";

export interface AddableMachine {
  readonly environmentId: EnvironmentId;
  /** Null when the machine reports no name of its own. */
  readonly label: string | null;
  readonly host: string;
  readonly source: "t3-connect" | "self-relay";
}

export interface RelayPeer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly origin: string;
}

const PEER_TIMEOUT_MS = 6_000;
const NO_ORIGINS: ReadonlyArray<string> = [];

/** The relay lists its account's machines by address only; each machine names itself. */
export const relayPeersAtom = Atom.family((key: string) =>
  connectionAtomRuntime
    .atom(
      Effect.forEach(
        JSON.parse(key) as ReadonlyArray<string>,
        (origin) =>
          fetchRemoteEnvironmentDescriptor({
            httpBaseUrl: origin,
            timeoutMs: PEER_TIMEOUT_MS,
          }).pipe(
            Effect.map(({ environmentId, label }): RelayPeer => ({ environmentId, label, origin })),
            Effect.orElseSucceed(() => null),
          ),
        { concurrency: 8 },
      ),
    )
    .pipe(Atom.setIdleTTL(0), Atom.withLabel("add-environment:relay-peers")),
);

/**
 * The reachable machines this app has not saved, one row each. Prefer an approved relay route
 * because a T3 Connect device sign-in can list machines without being able to pair them.
 */
export function addableMachines(input: {
  readonly savedIds: ReadonlySet<EnvironmentId>;
  readonly pairableOrigins?: ReadonlyArray<string>;
  readonly devices: ReadonlyArray<BridgeDevice>;
  /** Null for an address that did not answer. */
  readonly peers: ReadonlyArray<RelayPeer | null>;
}): { readonly machines: ReadonlyArray<AddableMachine>; readonly someUnreachable: boolean } {
  const machines = new Map<EnvironmentId, AddableMachine>();
  const add = (machine: AddableMachine) => {
    if (input.savedIds.has(machine.environmentId)) return;
    const previous = machines.get(machine.environmentId);
    if (
      previous &&
      !(
        previous.source === "t3-connect" &&
        machine.source === "self-relay" &&
        input.pairableOrigins?.includes(machine.host)
      )
    )
      return;
    const label = machine.label?.trim();
    machines.set(machine.environmentId, {
      ...machine,
      label: !label || label === machine.environmentId ? null : label,
    });
  };
  const devices = input.devices.filter(
    (device) => !device.current && !input.savedIds.has(device.environmentId),
  );
  for (const device of devices) {
    if (!device.online) continue;
    add({
      environmentId: device.environmentId,
      label: device.label,
      host: device.httpBaseUrl,
      source: "t3-connect",
    });
  }
  for (const peer of input.peers) {
    if (peer === null) continue;
    add({
      environmentId: peer.environmentId,
      label: peer.label,
      host: peer.origin,
      source: "self-relay",
    });
  }
  return {
    machines: [...machines.values()].toSorted((left, right) =>
      (left.label ?? hostOf(left.host)).localeCompare(right.label ?? hostOf(right.host)),
    ),
    someUnreachable:
      devices.some((device) => !device.online && !machines.has(device.environmentId)) ||
      input.peers.includes(null),
  };
}

/** The relay's account page, from the relay this environment reports and never from the page URL. */
export function relayPortalUrl(relayUrl: string | null | undefined): string | null {
  if (!relayUrl) return null;
  try {
    const url = new URL("/portal", relayUrl);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Reads the accounts this app's own environment is signed in to, and only while `enabled`. */
export function useAddableMachines(relayEnvironmentId: EnvironmentId | null, enabled: boolean) {
  const resolve = useMessages();
  const saved = useEnvironmentIdentities();
  const connect = useT3ConnectDevices(enabled);
  const canReadRelay = useEnvironmentScope(relayEnvironmentId, AuthRelayReadScope);
  const relay = useEnvironmentQuery(
    enabled && canReadRelay && relayEnvironmentId !== null
      ? serverEnvironment.relayStatus({ environmentId: relayEnvironmentId, input: {} })
      : null,
    resolve,
  );
  const relayConnected = relay.data?.connected === true;
  const allOrigins = (relayConnected ? relay.data?.peerOrigins : undefined) ?? NO_ORIGINS;
  const origins = relayConnected ? (relay.data?.onlinePeerOrigins ?? allOrigins) : NO_ORIGINS;
  const peers = useEnvironmentQuery(
    enabled && origins.length > 0 ? relayPeersAtom(JSON.stringify(origins)) : null,
    resolve,
  );
  const discovered = addableMachines({
    savedIds: new Set(saved.map((environment) => environment.environmentId)),
    devices: connect.devices,
    peers: peers.data ?? [],
    ...(relayConnected && !relay.data?.tlsModeChanged && relay.data?.pairablePeerOrigins
      ? { pairableOrigins: relay.data.pairablePeerOrigins }
      : {}),
  });
  const offline: Array<{ host: string; label: string | null }> = connect.devices
    .filter(
      (device) =>
        !device.online &&
        !device.current &&
        !saved.some((env) => env.environmentId === device.environmentId) &&
        !discovered.machines.some((other) => other.environmentId === device.environmentId),
    )
    .map((device) => ({
      host: device.httpBaseUrl,
      label: device.label || hostOf(device.httpBaseUrl),
    }));
  // A relay only knows the address. Do not invent an identity when the descriptor is unavailable.
  for (const origin of allOrigins) {
    if (!origins.includes(origin)) offline.push({ host: origin, label: null });
  }
  origins.forEach((origin, index) => {
    if (peers.data?.[index] === null) offline.push({ host: origin, label: null });
  });
  return {
    ...discovered,
    relay: relay.isSuccess ? relay.data : null,
    offline: offline.filter(
      ({ host }, index) =>
        offline.findIndex((other) => hostOf(other.host) === hostOf(host)) === index &&
        !discovered.machines.some((machine) => hostOf(machine.host) === hostOf(host)),
    ),

    bridgeEnvironmentId: connect.bridgeEnvironmentId,
    /** Whether any account could list machines at all. */
    hasAccount: connect.signedIn || relayConnected,
    /** Null until this environment is linked to a relay. */
    portalUrl: relay.data?.linked ? relayPortalUrl(relay.data.relayUrl) : null,
    /** The linked relay cannot list machines while its tunnel is down. */
    relayDown: relay.data?.linked === true && !relayConnected,
    // The relay status refetches every few seconds, so only its first read counts as pending.
    isPending: connect.isPending || peers.isPending || (relay.isPending && relay.data === null),
    error: connect.error ?? relay.error ?? peers.error,
    refresh: () => {
      if (connect.signedIn) connect.refresh();
      relay.refresh();
      peers.refresh();
    },
  };
}
