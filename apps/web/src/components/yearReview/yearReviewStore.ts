import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export const yearReviewRequestAtom = Atom.make<{
  readonly fallbackEnvironmentId: EnvironmentId | null;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("year-review:story"));

/** Opens the story for this computer's environment, or `fallbackEnvironmentId` without one. */
export function openYearReview(fallbackEnvironmentId: EnvironmentId | null): void {
  // Seeing the story retires this year's sidebar nudge; the command palette still opens it.
  writeLocalStorageValue(
    yearReviewNudgeKey(yearReviewYearFor(new Date())),
    true,
    false,
    Schema.Boolean,
  );
  appAtomRegistry.set(yearReviewRequestAtom, { fallbackEnvironmentId });
}

export function closeYearReview(): void {
  appAtomRegistry.set(yearReviewRequestAtom, null);
}

/** This year, or last year's during January; clamped to the server's range in case the clock is off. */
export function yearReviewYearFor(now: Date): number {
  const year = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
  return Math.min(2100, Math.max(2020, year));
}

export const yearReviewNudgeKey = (year: number) => `p0code:wrapped-nudge-dismissed:${year}`;
