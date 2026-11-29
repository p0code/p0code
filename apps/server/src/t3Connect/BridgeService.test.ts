import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { bridgeStorage, migrateBridgeEnabled, persistBridgeEnabled } from "./BridgeService.ts";

function memorySecrets(entries: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const values = new Map<string, Uint8Array>(
    Object.entries(entries).map(([name, value]) => [name, encoder.encode(value)]),
  );
  return {
    get: (name: string) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
    set: (name: string, value: Uint8Array) => Effect.sync(() => void values.set(name, value)),
    remove: (name: string) => Effect.sync(() => void values.delete(name)),
  };
}

it.effect("migrates an enabled bridge and reads its existing link and sign-in state", () =>
  Effect.gen(function* () {
    const credentials = {
      link: "stored link",
      "signing-key": "stored signing key",
      token: "stored OAuth token",
      "want-linked": "true",
      config: "stored configuration",
    };
    const secrets = memorySecrets(
      Object.fromEntries(
        Object.entries(credentials).map(([key, value]) => [
          `plugin-t3-connect-bridge-${key}`,
          value,
        ]),
      ),
    );
    const legacy = Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      plugins: { "t3-connect-bridge": { enabled: true } },
    });
    assert.isTrue(yield* migrateBridgeEnabled(secrets, legacy));
    for (const [key, value] of Object.entries(credentials)) {
      assert.deepStrictEqual(yield* bridgeStorage(secrets).get(key), Option.some(value));
    }

    yield* persistBridgeEnabled(secrets, false);
    assert.isFalse(yield* migrateBridgeEnabled(secrets, legacy));
  }),
);

it.effect("defaults to off on a new installation", () =>
  Effect.gen(function* () {
    assert.isFalse(
      yield* migrateBridgeEnabled(memorySecrets(), Effect.succeed(DEFAULT_SERVER_SETTINGS)),
    );
  }),
);
