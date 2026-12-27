import {
  connectionRoutes,
  routeHttpBaseUrl,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId, RemoteOpenTarget, ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { isLoopbackHostname } from "../environments/primary/target";
import { hostEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentServerConfigsAtom } from "./server";

export type Machine = {
  readonly entry: Pick<ConnectionCatalogEntry, "target" | "profile" | "alternateRoutes">;
  readonly remoteOpenTargets: ReadonlyArray<RemoteOpenTarget>;
};

function isLoopbackUrl(url: string | null): boolean {
  if (url === null) return false;
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

const tailscaleHosts = (machine: Machine) =>
  machine.remoteOpenTargets.flatMap(({ kind, host }) =>
    kind === "tailscale" ? [host.toLowerCase().replace(/\.$/, "")] : [],
  );

/**
 * Environments on the computer this client runs on, including other servers and saved routes that
 * reach it. A primary at a remote URL is another computer; SSH forwards are not loopback routes.
 */
export function resolveOwnMachineEnvironmentIds(
  machines: ReadonlyMap<EnvironmentId, Machine>,
  hostEnvironmentId: string | null,
): ReadonlySet<EnvironmentId> {
  const own = new Set<EnvironmentId>();
  for (const [environmentId, { entry }] of machines) {
    if (
      environmentId === hostEnvironmentId ||
      connectionRoutes(entry as ConnectionCatalogEntry).some(
        (route) =>
          isDesktopLocalConnectionTarget(route.target) || isLoopbackUrl(routeHttpBaseUrl(route)),
      )
    ) {
      own.add(environmentId);
    }
  }
  // A Tailscale name belongs to one machine; mDNS names repeat across networks, so they prove nothing.
  const ownHosts = new Set(
    [...own].flatMap((environmentId) => tailscaleHosts(machines.get(environmentId)!)),
  );
  for (const [environmentId, machine] of machines) {
    if (tailscaleHosts(machine).some((host) => ownHosts.has(host))) own.add(environmentId);
  }
  return own;
}

export const isOwnMachineAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const configs = get(environmentServerConfigsAtom);
    const machines = new Map<EnvironmentId, Machine>();
    for (const [id, entry] of get(environmentCatalog.catalogValueAtom).entries) {
      machines.set(id, { entry, remoteOpenTargets: configs.get(id)?.remoteOpenTargets ?? [] });
    }
    return resolveOwnMachineEnvironmentIds(machines, get(hostEnvironmentIdAtom)).has(environmentId);
  }).pipe(Atom.withLabel(`web-own-machine:${environmentId}`)),
);

/** `agent-desktops` are isolated virtual desktops; the Mac routes concern a physical screen. */
export type ScreenRoute = "agent-desktops" | "mac-screen" | "own-mac";

const environmentOs = (config: ServerConfig | undefined) => config?.environment.platform.os;

export const screenRouteAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get): ScreenRoute => {
    if (
      environmentId === null ||
      environmentOs(get(environmentServerConfigsAtom).get(environmentId)) !== "darwin"
    )
      return "agent-desktops";
    return get(isOwnMachineAtom(environmentId)) ? "own-mac" : "mac-screen";
  }).pipe(Atom.withLabel(`web-screen-route:${environmentId}`)),
);
