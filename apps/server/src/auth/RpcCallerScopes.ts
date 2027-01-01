import type { AccountProfileId, AuthEnvironmentScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * The scopes the current RPC caller holds, so a handler can enforce a scope that depends on
 * decoded input the static per-method table cannot see.
 */
export class RpcCallerScopes extends Context.Service<
  RpcCallerScopes,
  {
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly accountProfileId?: AccountProfileId;
  }
>()("p0/auth/RpcCallerScopes") {}

export const callerAccountProfileId = Effect.serviceOption(RpcCallerScopes).pipe(
  Effect.map((caller) => Option.getOrUndefined(caller)?.accountProfileId),
);
