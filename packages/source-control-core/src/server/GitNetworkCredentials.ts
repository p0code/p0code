import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as Redacted from "effect/Redacted";

export class GitNetworkCredentialError extends Schema.TaggedError<GitNetworkCredentialError>()(
  "GitNetworkCredentialError",
  { cause: Schema.Defect() },
) {}

export type Resolver = (
  url: URL,
) => Effect.Effect<Redacted.Redacted<string> | undefined, GitNetworkCredentialError>;

/** Registered after drivers load, so Git transport does not depend on forge discovery. */
export class GitNetworkCredentials extends Context.Service<
  GitNetworkCredentials,
  {
    readonly active: Effect.Effect<boolean>;
    readonly register: (resolve: Resolver) => Effect.Effect<void>;
    readonly authorization: (
      url: URL,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined, GitNetworkCredentialError>;
  }
>()("@t3tools/source-control-core/server/GitNetworkCredentials") {}

export const make = Effect.gen(function* () {
  const resolver = yield* Ref.make<Resolver | undefined>(undefined);
  return GitNetworkCredentials.of({
    active: Ref.get(resolver).pipe(Effect.map((resolve) => resolve !== undefined)),
    register: Effect.fn("GitNetworkCredentials.register")((resolve) => Ref.set(resolver, resolve)),
    authorization: Effect.fn("GitNetworkCredentials.authorization")((url) =>
      Ref.get(resolver).pipe(Effect.flatMap((resolve) => resolve?.(url) ?? Effect.undefined)),
    ),
  });
});
export const layer = Layer.effect(GitNetworkCredentials, make);
