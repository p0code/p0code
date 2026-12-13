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
/** January still looks back on last year. Clamped to the range the server accepts, for bad clocks. */
export function wrappedYearFor(now: Date): number {
  const year = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
  return Math.min(2100, Math.max(2020, year));
}

export const wrappedNudgeKey = (year: number) => `p0code:wrapped-nudge-dismissed:${year}`;
