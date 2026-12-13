import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export const wrappedRequestAtom = Atom.make<{
  readonly fallbackEnvironmentId: EnvironmentId | null;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("wrapped:story"));

/** Opens the story for this computer's environment, or `fallbackEnvironmentId` without one. */
export function openWrapped(fallbackEnvironmentId: EnvironmentId | null): void {
  // Seeing the story retires this year's sidebar nudge; the command palette still opens it.
  writeLocalStorageValue(wrappedNudgeKey(wrappedYearFor(new Date())), true, false, Schema.Boolean);
  appAtomRegistry.set(wrappedRequestAtom, { fallbackEnvironmentId });
}

export function closeWrapped(): void {
  appAtomRegistry.set(wrappedRequestAtom, null);
}

/** The year the story looks back on: this one, or last year's during January. */
export function wrappedYearFor(now: Date): number {
  return now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
}

export const wrappedNudgeKey = (year: number) => `p0code:wrapped-nudge-dismissed:${year}`;
