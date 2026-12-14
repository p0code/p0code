import { dokployPlugin } from "@t3tools/deploy-dokploy";
import { backupPlugin } from "@t3tools/plugin-backup";
import { obsidianSharedMemory } from "@t3tools/plugin-obsidian-shared-memory";
import { tokscalePlugin } from "@t3tools/plugin-tokscale";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BUILTIN_DEPLOY_PROVIDER_IDS } from "../deploy/BuiltinDeployProviders.ts";
import { InstalledPlugins, layerWith } from "./loader.ts";
import { BundledPlugins } from "./PluginHost.ts";

/** First-party plugins shipped in this build; installed ones join them from the plugin folder. */
const bundledPlugins = [backupPlugin, obsidianSharedMemory, tokscalePlugin, dokployPlugin];

const reservedPluginIds = [
  ...bundledPlugins.map((plugin) => plugin.manifest.id),
  ...BUILTIN_DEPLOY_PROVIDER_IDS,
  // Existing settings and credential subjects still use this id.
  "t3-connect-bridge",
];

export const layer = Layer.effect(
  BundledPlugins,
  Effect.gen(function* () {
    const installed = yield* InstalledPlugins;
    return BundledPlugins.of({
      plugins: [...bundledPlugins, ...installed.plugins],
      failures: installed.failures,
    });
  }),
).pipe(Layer.provide(layerWith(reservedPluginIds)));
