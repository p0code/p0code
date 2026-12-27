import {
  isSecretReference,
  isThreadKeyName,
  LOCAL_SECRET_PROVIDER,
  localSecretReference,
  SecretRequestError,
  type EnvironmentId,
  type LocalSecretInput,
  type SecretReference,
  type ServerSettings,
} from "@t3tools/contracts";
import type { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { isSecretAlreadyExistsError, type ServerSecretStore } from "../auth/ServerSecretStore.ts";

type Store = ServerSecretStore["Service"];

const unavailable = () => new SecretRequestError({ reason: "local_keychain_unavailable" });
const refused = () => new SecretRequestError({ reason: "key_not_granted" });

function inUse(value: unknown, source: SecretReference): boolean {
  if (value === null || typeof value !== "object") return false;
  if (isSecretReference(value)) {
    return value.provider === source.provider && value.reference === source.reference;
  }
  return Object.values(value).some((entry) => inUse(entry, source));
}

export const manageLocalSecrets = Effect.fn("LocalSecrets.manage")(
  function* (
    store: Store,
    environmentId: EnvironmentId,
    input: LocalSecretInput,
    settings: Effect.Effect<ServerSettings, SecretRequestError>,
    refresh: (source: SecretReference, value: string) => Effect.Effect<unknown>,
  ) {
    if (input.environmentId !== environmentId) return yield* refused();
    if (!store.localKeychain) return yield* unavailable();
    const keys = yield* store.localKeychain;
    if (input.action !== "list") {
      if (!isThreadKeyName(input.name)) return yield* refused();
      const source = localSecretReference(environmentId, input.name);
      if (input.action === "remove") {
        if (inUse(yield* settings, source))
          return yield* new SecretRequestError({ reason: "local_secret_in_use" });
        yield* keys.remove(input.name);
      } else {
        const value = Redacted.value(input.secret);
        if (!value.trim() || value.includes("\0") || value.length > 4096)
          return yield* new SecretRequestError({ reason: "store_failed" });
        const bytes = new TextEncoder().encode(value);
        if (input.action === "add") yield* keys.create(input.name, bytes);
        else {
          if (Option.isNone(yield* keys.get(input.name))) return yield* refused();
          yield* keys.set(input.name, bytes);
        }
        yield* refresh(source, value);
      }
    }
    return (yield* keys.list("")).filter(isThreadKeyName).sort();
  },
  Effect.mapError((error) => {
    if (error._tag === "SecretRequestError") return error;
    if (error._tag === "SecretStorePersistError" && isSecretAlreadyExistsError(error)) {
      return new SecretRequestError({ reason: "key_exists" });
    }
    return unavailable();
  }),
);

export function withLocalSecrets(
  resolver: SecretResolver["Service"],
  store: Store,
  environmentId: EnvironmentId,
): SecretResolver["Service"] {
  const prefix = localSecretReference(environmentId, "").reference;
  const read = Effect.fn("LocalSecrets.read")(
    function* (reference: string) {
      if (!store.localKeychain || !reference.startsWith(prefix)) return;
      const name = reference.slice(prefix.length);
      if (!isThreadKeyName(name)) return;
      const keys = yield* store.localKeychain;
      const value = yield* keys.get(name);
      if (Option.isSome(value)) return new TextDecoder().decode(value.value);
    },
    Effect.orElseSucceed(() => undefined),
  );

  return {
    ...resolver,
    label: (provider) =>
      provider === LOCAL_SECRET_PROVIDER
        ? Effect.succeed("Local secrets")
        : resolver.label(provider),
    read: Effect.fn("LocalSecrets.resolve")(function* (references, options) {
      const external = references.filter(
        (reference) => reference.provider !== LOCAL_SECRET_PROVIDER,
      );
      if (external.length === references.length) return yield* resolver.read(references, options);
      const values = external.length ? yield* resolver.read(external, options) : [];
      let index = 0;
      const result: Array<string | undefined> = [];
      for (const source of references) {
        result.push(
          source.provider === LOCAL_SECRET_PROVIDER
            ? yield* read(source.reference)
            : values[index++],
        );
      }
      return result;
    }),
  };
}
