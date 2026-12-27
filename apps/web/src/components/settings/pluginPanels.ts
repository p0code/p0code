import type { EnvironmentId, PluginInfo } from "@t3tools/contracts";
import { BACKUP_PLUGIN_ID } from "@t3tools/plugin-backup/actions";
import { OBSIDIAN_SHARED_MEMORY_ID } from "@t3tools/plugin-obsidian-shared-memory/actions";
import type { ComponentType } from "react";

import { BackupDisclosure, BackupPanel } from "./BackupPanel";
import {
  ObsidianSharedMemoryDisclosure,
  ObsidianSharedMemoryPanel,
} from "./ObsidianSharedMemoryPanel";

interface PluginPanel {
  /** Replaces the description when someone turns the plugin on, so nobody does it unwarned. */
  readonly Disclosure: ComponentType;
  readonly Panel: ComponentType<{ readonly environmentId: EnvironmentId }>;
}

export const TOKSCALE_SHOP_ID = "tokscale-auto-publish";

/** Settings panels for bundled plugins, by plugin id. */
export const PLUGIN_PANELS: Readonly<Record<string, PluginPanel | undefined>> = {
  [BACKUP_PLUGIN_ID]: { Disclosure: BackupDisclosure, Panel: BackupPanel },
  [OBSIDIAN_SHARED_MEMORY_ID]: {
    Disclosure: ObsidianSharedMemoryDisclosure,
    Panel: ObsidianSharedMemoryPanel,
  },
};

/** Where a running plugin is configured: Settings → Deploy, its own row, or nowhere. */
export function pluginConfiguration(plugin: PluginInfo): "deploy" | "row" | null {
  if (plugin.state !== "running") return null;
  if (plugin.manifest.capabilities.includes("deploy:provider")) return "deploy";
  if (plugin.origin === "installed" && plugin.manifest.id === TOKSCALE_SHOP_ID) return "row";
  return PLUGIN_PANELS[plugin.manifest.id] ||
    plugin.manifest.signIn ||
    plugin.manifest.settings?.length
    ? "row"
    : null;
}
