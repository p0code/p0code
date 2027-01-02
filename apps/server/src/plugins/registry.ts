import { instaboxPlugin } from "./instabox/plugin.ts";
import { kicadPlugin } from "./kicad.ts";
import { t3AnalyticsPlugin } from "./t3Analytics.ts";
import { makeRegionalPlugin } from "./multiRegion.ts";
import { SelfRelay } from "../selfRelay/SelfRelay.ts";
import * as Option from "effect/Option";
import { testVmPlugin } from "./testVm.ts";
import { proxmoxPlugin } from "./proxmox.ts";
import { DOCKER_DEPLOY_PROVIDER_ID } from "@t3tools/contracts";
import { dokployPlugin } from "@t3tools/deploy-dokploy";
import { backupPlugin } from "@t3tools/plugin-backup";
import { obsidianSharedMemory } from "@t3tools/plugin-obsidian-shared-memory";
import { tokscalePlugin } from "@t3tools/plugin-tokscale";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as CloudflareTunnel from "./cloudflareTunnel.ts";
import { BUILTIN_DEPLOY_PROVIDER_IDS } from "../deploy/BuiltinDeployProviders.ts";
import { makeDockerPlugin } from "../deploy/docker/provider.ts";
import { InstalledPlugins, layerWith } from "./loader.ts";
import { BundledPlugins } from "./PluginHost.ts";

/** First-party plugins shipped in this build; installed ones join them from the plugin folder. */
const bundledPlugins = [
  kicadPlugin,
  proxmoxPlugin,
  testVmPlugin,
  instaboxPlugin,
  t3AnalyticsPlugin,
  backupPlugin,
  obsidianSharedMemory,
  tokscalePlugin,
  dokployPlugin,
];

const reservedPluginIds = [
  ...bundledPlugins.map((plugin) => plugin.manifest.id),
  // Built here because it drives this server's DockerDeploy service.
  DOCKER_DEPLOY_PROVIDER_ID,
  CloudflareTunnel.pluginId,
  "multi-region",
  ...BUILTIN_DEPLOY_PROVIDER_IDS,
  // Existing settings and credential subjects still use this id.
  "t3-connect-bridge",
];

export const layer = Layer.effect(
  BundledPlugins,
  Effect.gen(function* () {
    const installed = yield* InstalledPlugins;
    const docker = yield* makeDockerPlugin;
    const config = yield* ServerConfig.ServerConfig;
    const relay = yield* Effect.serviceOption(SelfRelay);
    const regional = makeRegionalPlugin(
      Option.isSome(relay)
        ? relay.value.status
        : Effect.succeed({ connected: false, relayUrl: null }),
    );
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const cloudflare = CloudflareTunnel.makeCloudflareTunnelPlugin({
      allowsRemote:
        ManagedLimits.allowsRemoteClients(policy) &&
        ManagedPolicy.deniedBy(policy, "publicTunnels") === undefined,
      development: config.devUrl !== undefined || config.devAuthToken !== undefined,
    });
    return BundledPlugins.of({
      plugins: [...bundledPlugins, regional, docker, cloudflare, ...installed.plugins],
      failures: installed.failures,
    });
  }),
).pipe(Layer.provide(layerWith(reservedPluginIds)), Layer.provide(ManagedPolicy.layer));
