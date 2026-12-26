import {
  isThreadKeyName,
  SecretRequestError,
  type ProjectId,
  type ServerSettings,
  type ThreadId,
  type ThreadKeyInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Keep keychain account names short on every OS.
import * as NodeCrypto from "node:crypto";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isSecretAlreadyExistsError, type ServerSecretStore } from "../auth/ServerSecretStore.ts";

type Store = ServerSecretStore["Service"];
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const prefix = (id: ThreadId) => "thread-vault-" + digest(id) + "-";
const scopedPrefix = (id: ThreadId, scope: string) => prefix(id) + digest(scope) + "-";
const record = Schema.fromJsonString(
  Schema.Struct({
    scope: Schema.String,
    value: Schema.String,
    allowFile: Schema.Boolean,
  }),
);
const encode = Schema.encodeEffect(record);
const decode = Schema.decodeUnknownOption(record);
const unavailable = () => new SecretRequestError({ reason: "key_not_granted" });
const requireKeychain = (store: Store) =>
  store.storage?.backend === "keychain"
    ? Effect.void
    : Effect.fail(new SecretRequestError({ reason: "keychain_required" }));

// Keep the grant inside the keychain record. Settings alone cannot bestow access on another thread.
export function threadKeyScope(settings: ServerSettings, threadId: ThreadId, projectId: ProjectId) {
  const bot = settings.botThreads[threadId];
  const profile = bot
    ? bot.profileId
    : (settings.projectAccountProfileIds[projectId] ?? settings.threadAccountProfileIds[threadId]);
  return JSON.stringify([
    threadId,
    projectId,
    bot !== undefined,
    profile ?? settings.accountProfiles[0]?.id ?? null,
  ]);
}

const read = Effect.fn("ThreadKeys.read")(function* (
  store: Store,
  id: ThreadId,
  name: string,
  scope: string,
) {
  yield* requireKeychain(store);
  if (!isThreadKeyName(name)) return yield* unavailable();
  const stored = yield* store
    .get(scopedPrefix(id, scope) + name)
    .pipe(Effect.mapError(unavailable));
  const parsed = Option.flatMap(stored, (bytes) => decode(new TextDecoder().decode(bytes)));
  if (Option.isNone(parsed)) return yield* unavailable();
  return parsed.value;
});

export const readThreadKey = Effect.fn("ThreadKeys.use")(function* (
  store: Store,
  id: ThreadId,
  name: string,
  scope: string,
  asFile: boolean,
) {
  const entry = yield* read(store, id, name, scope);
  if (entry.scope !== scope || (asFile && !entry.allowFile)) return yield* unavailable();
  return entry.value;
});

export const manageThreadKeys = Effect.fn("ThreadKeys.manage")(
  function* (store: Store, input: ThreadKeyInput, scope: string) {
    yield* requireKeychain(store);
    if (!store.list) return yield* new SecretRequestError({ reason: "read_failed" });
    const base = scopedPrefix(input.threadId, scope);
    if (input.action !== "list") {
      if (!isThreadKeyName(input.name)) return yield* unavailable();
      const key = base + input.name;
      if (input.action === "remove") yield* store.remove(key);
      else {
        if (!input.secret || input.secret.includes("\0"))
          return yield* new SecretRequestError({ reason: "store_failed" });
        const bytes = new TextEncoder().encode(
          yield* encode({
            scope,
            value: input.secret,
            allowFile: input.allowFile,
          }).pipe(Effect.orDie),
        );
        if (input.action === "add") yield* store.create(key, bytes);
        else yield* store.set(key, bytes);
      }
    }
    const names = (yield* store.list(base))
      .filter((k) => k.startsWith(base))
      .map((k) => k.slice(base.length))
      .filter(isThreadKeyName)
      .sort();
    return yield* Effect.forEach(names, (name) =>
      read(store, input.threadId, name, scope).pipe(
        Effect.map((entry) => ({ name, allowFile: entry.allowFile })),
      ),
    );
  },
  Effect.mapError((error) =>
    error._tag === "SecretRequestError"
      ? error
      : new SecretRequestError({
          reason: isSecretAlreadyExistsError(error) ? "key_exists" : "store_failed",
        }),
  ),
);

export const forgetThreadKeys = Effect.fn("ThreadKeys.forget")(function* (
  store: Store,
  id: ThreadId,
) {
  if (!store.list || store.storage?.backend !== "keychain") return;
  const base = prefix(id);
  for (const key of yield* store.list(base)) {
    if (key.startsWith(base) && /^[0-9a-f]{64}-[A-Z][A-Z0-9_]{0,63}$/.test(key.slice(base.length)))
      yield* store.remove(key);
  }
});
