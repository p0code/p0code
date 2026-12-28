import * as Effect from "effect/Effect";

import { assertFullAccess, assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { P0ApiError } from "./api.ts";

/** Paid or shared compute is restricted to the current local thread, even on a Full access link. */
export const localComputeCaller = Effect.fnUntraced(function* (resource: string) {
  const { caller, scope } = yield* loadCaller().pipe(
    Effect.tap(assertLiveCaller),
    Effect.tap((c) => assertFullAccess(c, `${resource} require Full access and Default mode.`)),
    Effect.mapError((error) => new P0ApiError({ detail: error.message })),
  );
  if (
    !caller ||
    scope.client ||
    caller.linkOrigin ||
    (scope.runtimeModeCeiling ?? "full-access") !== "full-access"
  ) {
    return yield* new P0ApiError({
      detail: `${resource} require a local thread permitted Full access.`,
    });
  }
  return caller;
});
