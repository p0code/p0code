import * as BitwardenDriver from "@t3tools/secret-provider-bitwarden/server/driver";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as OnePasswordDriver from "@t3tools/secret-provider-onepassword/server/driver";
import type { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { layerIdentity, ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { withLocalSecrets } from "./LocalSecrets.ts";
import { makeBitwardenCredentials } from "./bitwardenCredentials.ts";
import * as Settings from "../serverSettings.ts";

export const layer = Layer.effect(
  SecretResolverCore.SecretResolver,
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    const resolver = yield* SecretResolverCore.make({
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
    const identity = yield* ServerEnvironmentIdentity;
    return withLocalSecrets(
      resolver,
      yield* ServerSecretStore.ServerSecretStore,
      yield* identity.getEnvironmentId,
    );
  }),
).pipe(
  // The server's own store, shared by reference. A home whose storage is unusable cannot start.
  Layer.provide(layerIdentity.pipe(Layer.orDie)),
  Layer.provide(ServerSecretStore.layer.pipe(Layer.orDie)),
);
