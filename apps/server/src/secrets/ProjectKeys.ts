import {
  isProjectTestKey,
  SecretRequestError,
  type ProjectId,
  type ProjectKeyInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Hex from "effect/encoding/Hex";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";

type Store = ServerSecretStore["Service"];
const prefix = (id: ProjectId) => "project-test-" + Hex.encode(new TextEncoder().encode(id)) + "-";
export const keyName = (id: ProjectId, name: string) => prefix(id) + name;
const names = Effect.fn("ProjectKeys.names")(function* (store: Store, id: ProjectId) {
  if (!store.list) return yield* new SecretRequestError({ reason: "read_failed" });
  const p = prefix(id);
  return (yield* store.list(p))
    .filter((n) => n.startsWith(p))
    .map((n) => n.slice(p.length))
    .filter(isProjectTestKey)
    .sort();
});
export const manageKeys = Effect.fn("ProjectKeys.manageKeys")(
  function* (store: Store, input: ProjectKeyInput) {
    if (input.action !== "list") {
      if (!isProjectTestKey(input.name))
        return yield* new SecretRequestError({ reason: "invalid_project_key" });
      const name = keyName(input.projectId, input.name);
      if (input.action === "remove") yield* store.remove(name);
      else {
        if (input.secret.includes("\0"))
          return yield* new SecretRequestError({ reason: "invalid_project_key" });
        const bytes = new TextEncoder().encode(input.secret);
        if (input.action === "add") yield* store.create(name, bytes);
        else yield* store.set(name, bytes);
      }
    }
    return yield* names(store, input.projectId);
  },
  Effect.mapError((e) =>
    e._tag === "SecretRequestError" ? e : new SecretRequestError({ reason: "store_failed" }),
  ),
);

// Materialize only at PTY spawn. Never place values in a launch RPC, session metadata or settings.
export const loadProjectKeys = Effect.fn("ProjectKeys.loadProjectKeys")(function* (
  store: Store,
  id: ProjectId,
) {
  const env: Record<string, string> = {};
  for (const name of yield* names(store, id)) {
    const bytes = yield* store.get(keyName(id, name));
    if (Option.isSome(bytes)) env[name] = new TextDecoder().decode(bytes.value);
  }
  return env;
});
