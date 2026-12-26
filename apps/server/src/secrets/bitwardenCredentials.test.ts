import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  BitwardenHost,
  makeBitwardenCredentials,
  takeBitwardenHost,
} from "./bitwardenCredentials.ts";

const read = (host: ReturnType<typeof takeBitwardenHost>, backend: "keychain" | "file") => {
  const unused = () => Effect.die("unused");
  return makeBitwardenCredentials.pipe(
    Effect.flatten,
    Effect.map(
      Option.map(({ accessToken, serverUrl }) => [Redacted.value(accessToken), serverUrl]),
    ),
    Effect.map(Option.getOrUndefined),
    Effect.provideService(BitwardenHost, host),
    Effect.provideService(
      ServerSecretStore.ServerSecretStore,
      ServerSecretStore.ServerSecretStore.of({
        get: () => Effect.succeedSome(new TextEncoder().encode("stored")),
        set: unused,
        create: unused,
        getOrCreateRandom: unused,
        remove: unused,
        storage: { backend, label: backend },
      }),
    ),
  );
};

describe("Bitwarden credentials", () => {
  it.effect("takes the host's variables out of the environment agents inherit", () =>
    Effect.gen(function* () {
      const environment: NodeJS.ProcessEnv = {
        PATH: "/bin",
        BWS_ACCESS_TOKEN: "for-agents",
        P0CODE_BWS_ACCESS_TOKEN: " host ",
        P0CODE_BWS_SERVER_URL: "https://vault.bitwarden.eu",
      };
      const host = takeBitwardenHost(environment);

      assert.deepStrictEqual(environment, { PATH: "/bin", BWS_ACCESS_TOKEN: "for-agents" });
      assert.deepStrictEqual(yield* read(host, "keychain"), ["host", "https://vault.bitwarden.eu"]);
    }),
  );

  it.effect("falls back to the keychain, never to a file or a plain http server", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* read({}, "keychain"), ["stored", undefined]);
      assert.isUndefined(yield* read({}, "file"));
      assert.isUndefined(yield* read({ serverUrl: "http://vault.example" }, "keychain"));
    }),
  );
});
