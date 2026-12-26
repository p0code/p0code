import { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { serverEnvironment } from "./server";

const relayRelease = (environmentId: EnvironmentId) =>
  serverEnvironment.relayRelease({ environmentId, input: {} });

/** The relay each of these environments is linked to, for the ones whose access may update it. */
export const relayReleasesAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    key
      .split("\n")
      .filter(Boolean)
      .map((id) => EnvironmentId.make(id))
      .filter((environmentId) => get(serverEnvironment.relayUpdate.permissionAtom(environmentId)))
      .map((environmentId) => ({ environmentId, result: get(relayRelease(environmentId)) })),
  ),
);

export function refreshRelayReleases(registry: AtomRegistry.AtomRegistry, key: string): void {
  for (const id of key.split("\n").filter(Boolean)) {
    registry.refresh(relayRelease(EnvironmentId.make(id)));
  }
}
