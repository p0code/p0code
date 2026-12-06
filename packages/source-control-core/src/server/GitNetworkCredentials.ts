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

/**
 * Registered after drivers load, so Git transport does not depend on forge discovery. Each forge
 * registers one resolver under its own name; the first that answers for a URL wins.
 */
export class GitNetworkCredentials extends Context.Service<
  GitNetworkCredentials,
  {
    readonly active: Effect.Effect<boolean>;
    readonly register: (name: string, resolve: Resolver) => Effect.Effect<void>;
    readonly authorization: (
      url: URL,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined, GitNetworkCredentialError>;
  }
>()("@t3tools/source-control-core/server/GitNetworkCredentials") {}

export const make = Effect.gen(function* () {
  const resolvers = yield* Ref.make<ReadonlyMap<string, Resolver>>(new Map());
  return GitNetworkCredentials.of({
    active: Ref.get(resolvers).pipe(Effect.map((all) => all.size > 0)),
    register: Effect.fn("GitNetworkCredentials.register")((name, resolve) =>
      Ref.update(resolvers, (all) => new Map(all).set(name, resolve)),
    ),
    authorization: Effect.fn("GitNetworkCredentials.authorization")(function* (url) {
      for (const resolve of (yield* Ref.get(resolvers)).values()) {
        const authorization = yield* resolve(url);
        if (authorization !== undefined) return authorization;
      }
      return undefined;
    }),
  });
});
export const layer = Layer.effect(GitNetworkCredentials, make);
