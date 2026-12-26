import type { DesktopUpdateChannel, EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { environmentAtomList } from "./environmentAtomList";
import { serverEnvironment } from "./server";

// T3's server resolves the "t3" package using its own npm settings. Never reuse another
// environment's result, even for hosts on the same track.
function releases(spec: DesktopUpdateChannel) {
  const query = (environmentId: EnvironmentId) =>
    serverEnvironment.npmRelease({ environmentId, input: { spec } });
  const states = environmentAtomList("t3-release:" + spec, (environmentId) =>
    Atom.make((get) => ({ environmentId, result: get(query(environmentId)) })),
  );
  return {
    states,
    refresh(registry: AtomRegistry.AtomRegistry, key: string) {
      for (const { environmentId } of registry.get(states(key)))
        registry.refresh(query(environmentId));
    },
  };
}

export const t3StableReleases = releases("latest");
export const t3NightlyReleases = releases("nightly");
