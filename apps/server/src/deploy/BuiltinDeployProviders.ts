/**
 * Built-in deploy providers (Vercel, Cloudflare, p0server, SSH, agent publishing). Docker on this
 * machine is the bundled `docker` plugin (`./docker/provider.ts`), not a built-in. Secrets live
 * under `deploy-builtin:<id>:<key>`, isolated from `plugin-<id>-*`. Reads perform a one-time read-through copy from legacy plugin
 * secrets without deleting them, so already-linked accounts keep working across upgrades.
 */
import {
  type DeployProviderOperation,
  type DeploySourceKind,
  type DeployTargetKind,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import {
  CLOUDFLARE_PROVIDER_INFO,
  createCloudflareDeployProvider,
} from "@t3tools/deploy-cloudflare";
import { createVercelDeployProvider, VERCEL_PROVIDER_INFO } from "@t3tools/deploy-vercel";
import {
  type DeployProviderStorage,
  PluginError,
  type StartedDeployProvider,
} from "@t3tools/plugin-api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { AGENT_PUBLISH_PROVIDERS } from "./agentPublish/availability.ts";
import {
  agentPublishAvailability,
  agentPublishInfo,
  makeAgentPublishProvider,
} from "./agentPublish/provider.ts";
import { makePorts } from "./p0server/ports.ts";
import { portGrantSecret } from "./p0server/portGrant.ts";
import * as DeployCli from "./DeployCli.ts";
import { makeP0DeployProvider, P0DEPLOY_PROVIDER_INFO } from "./p0deploy/provider.ts";
import {
  makeP0ServerAddStorage,
  makeP0ServerDeployProvider,
  makeP0ServerDomains,
  makeP0ServerUpdates,
  P0SERVER_LINK_HINT,
  P0SERVER_PROVIDER_INFO,
  type P0ServerDomains,
  type P0ServerUpdates,
} from "./p0server/provider.ts";

export interface BuiltinDeployProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  readonly version: string;
  readonly description: string;
  readonly supportedOperations: ReadonlyArray<DeployProviderOperation>;
  readonly supportedTargetKinds: ReadonlyArray<DeployTargetKind>;
  readonly supportedSourceKinds: ReadonlyArray<DeploySourceKind>;
}

export interface BuiltinDeployProvider {
  readonly info: BuiltinDeployProviderInfo;
  readonly provider: StartedDeployProvider;
  readonly cli?: DeployCli.DeployCli;
  /** Why this provider cannot be used right now; null or absent when it can. */
  readonly availability?: Effect.Effect<string | null>;
  /** A line shown where the account is linked, instead of the generic sign-in copy. */
  readonly linkHint?: string;
  /** A deploy server that can move to p0code's release (p0server). */
  readonly serverUpdates?: P0ServerUpdates;
  /** Adds and removes custom domains (p0server); other hosts manage them in their dashboard. */
  readonly changeDomain?: P0ServerDomains;
  readonly addStorage?: Effect.Success<ReturnType<typeof makeP0ServerAddStorage>>;
  readonly ports?: Effect.Success<ReturnType<typeof makePorts>>;
  /** Publishes through an agent of this driver; the linked account names the instance. */
  readonly agentDriver?: ProviderDriverKind;
  /** Kept so linked accounts still work; new accounts cannot be linked. */
  readonly retired?: boolean;
  /** One environment account, reused when linked again. */
  readonly singleAccount?: boolean;
}

export class BuiltinDeployProviders extends Context.Service<
  BuiltinDeployProviders,
  ReadonlyArray<BuiltinDeployProvider>
>()("p0/deploy/BuiltinDeployProviders") {}

/** Dedicated secret prefix for built-in deploy providers, isolated from `plugin-<id>-*`. */
export const BUILTIN_DEPLOY_SECRET_PREFIX = "deploy-builtin:";

/** Ids reserved by built-in deploy providers; installed plugins cannot claim them. */
export const BUILTIN_DEPLOY_PROVIDER_IDS: ReadonlyArray<string> = [
  VERCEL_PROVIDER_INFO.id,
  CLOUDFLARE_PROVIDER_INFO.id,
  P0DEPLOY_PROVIDER_INFO.id,
  P0SERVER_PROVIDER_INFO.id,
  ...AGENT_PUBLISH_PROVIDERS.map((spec) => spec.id),
];

export const isBuiltinDeployProviderId = (id: string): boolean =>
  BUILTIN_DEPLOY_PROVIDER_IDS.includes(id);

/**
 * Secret name under the dedicated built-in prefix (`deploy-builtin:<id>:<key>`).
 * Uses `:` as delimiter so hyphenated plugin ids (e.g. `vercel-<uuidseg>`) cannot collide.
 */
export const builtinSecretName = (providerId: string, key: string) =>
  `${BUILTIN_DEPLOY_SECRET_PREFIX}${providerId}:${key}`;

/**
 * Legacy secret name written by the former `vercel` / `cloudflare` plugins (`plugin-<id>-<key>`).
 * Used only as a read-through fallback on `get` (and cleaned up on explicit `unlink`).
 */
export const legacyPluginSecretName = (providerId: string, key: string) =>
  `plugin-${providerId}-${key}`;

const secretStorage = (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  providerId: string,
): DeployProviderStorage => {
  const failed = (message: string) => (cause: unknown) => new PluginError({ message, cause });
  return {
    get: Effect.fn("BuiltinDeployProviders.storage.get")(function* (key: string) {
      const dedicated = builtinSecretName(providerId, key);
      const current = yield* secrets
        .get(dedicated)
        .pipe(Effect.mapError(failed("Could not read deploy credentials.")));
      if (Option.isSome(current)) {
        return Option.some(new TextDecoder().decode(current.value));
      }
      // One-time read-through migration from legacy `plugin-<id>-<key>`:
      // copy into `deploy-builtin:` and intentionally leave the legacy secret untouched.
      const legacy = yield* secrets
        .get(legacyPluginSecretName(providerId, key))
        .pipe(Effect.mapError(failed("Could not read deploy credentials.")));
      if (Option.isNone(legacy)) {
        return Option.none();
      }
      yield* secrets.set(dedicated, legacy.value).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not copy legacy deploy secret to built-in namespace", {
            providerId,
            cause,
          }),
        ),
      );
      return Option.some(new TextDecoder().decode(legacy.value));
    }),
    set: (key, value) =>
      secrets
        .set(builtinSecretName(providerId, key), new TextEncoder().encode(value))
        .pipe(Effect.mapError(failed("Could not write deploy credentials."))),
    remove: (key) =>
      secrets
        .remove(builtinSecretName(providerId, key))
        .pipe(
          Effect.andThen(secrets.remove(legacyPluginSecretName(providerId, key))),
          Effect.mapError(failed("Could not write deploy credentials.")),
        ),
  };
};

export const layer = Layer.effect(
  BuiltinDeployProviders,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const toolsDir = path.join(config.baseDir, "tools");
    const vercelCli = yield* DeployCli.make("vercel", toolsDir);
    const cloudflareCli = yield* DeployCli.make("cloudflare", toolsDir);
    const vercel = yield* createVercelDeployProvider({
      storage: secretStorage(secrets, VERCEL_PROVIDER_INFO.id),
      cliSession: vercelCli.session,
    });
    const cloudflare = yield* createCloudflareDeployProvider({
      storage: secretStorage(secrets, CLOUDFLARE_PROVIDER_INFO.id),
      cliSession: cloudflareCli.session,
    });
    const p0deploy = yield* makeP0DeployProvider();
    const p0serverStorage = secretStorage(secrets, P0SERVER_PROVIDER_INFO.id);
    const p0server = yield* makeP0ServerDeployProvider(p0serverStorage);
    const ports = yield* makePorts();
    const p0serverUpdates = yield* makeP0ServerUpdates(p0serverStorage);
    const p0serverDomains = yield* makeP0ServerDomains(p0serverStorage);
    const registry = yield* ProviderRegistry.ProviderRegistry;
    // Availability is read at overview time: signing in or lifting a limit shows up without a restart.
    const agentPublish = yield* Effect.forEach(AGENT_PUBLISH_PROVIDERS, (spec) =>
      Effect.gen(function* () {
        return {
          info: agentPublishInfo(spec),
          provider: yield* makeAgentPublishProvider(spec),
          availability: agentPublishAvailability(spec).pipe(
            Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
            Effect.orElseSucceed(() => null),
          ),
          linkHint: spec.linkHint,
          agentDriver: spec.driver,
        };
      }),
    );
    return BuiltinDeployProviders.of([
      { info: VERCEL_PROVIDER_INFO, provider: vercel, cli: vercelCli },
      { info: CLOUDFLARE_PROVIDER_INFO, provider: cloudflare, cli: cloudflareCli },
      {
        info: P0DEPLOY_PROVIDER_INFO,
        provider: p0deploy,
        linkHint: "Uses this machine's ssh setup and the project's p0deploy.json.",
        singleAccount: true,
      },
      {
        info: P0SERVER_PROVIDER_INFO,
        provider: {
          ...p0server,
          unlink: (account) =>
            secrets.storage?.backend !== "keychain"
              ? p0server.unlink(account)
              : secrets.remove(portGrantSecret(account.accountId)).pipe(
                  Effect.mapError(
                    () => new PluginError({ message: "Could not remove the port grant." }),
                  ),
                  Effect.andThen(p0server.unlink(account)),
                ),
        },
        ports,
        linkHint: P0SERVER_LINK_HINT,
        serverUpdates: p0serverUpdates,
        changeDomain: p0serverDomains,
        addStorage: yield* makeP0ServerAddStorage(p0serverStorage),
      },
      ...agentPublish,
    ]);
  }),
);
