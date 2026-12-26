import * as BitwardenDriver from "@t3tools/secret-provider-bitwarden/server/driver";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as OnePasswordDriver from "@t3tools/secret-provider-onepassword/server/driver";
import type { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeBitwardenCredentials } from "./bitwardenCredentials.ts";
import * as Settings from "../serverSettings.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    return SecretResolverCore.layer({
      // In the shared registry's order.
      drivers: [
        OnePasswordDriver.driver,
        BitwardenDriver.makeDriver(yield* makeBitwardenCredentials),
      ],
      secretProviders: serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.secretProviders),
        Effect.orElseSucceed((): ServerSettings["secretProviders"] => ({})),
      ),
    });
  }),
).pipe(
  // The server's own store, shared by reference. A home whose storage is unusable cannot start.
  Layer.provide(ServerSecretStore.layer.pipe(Layer.orDie)),
);
