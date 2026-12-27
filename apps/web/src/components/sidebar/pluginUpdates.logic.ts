import type {
  EnvironmentId,
  PluginCapability,
  PluginInstallationResult,
  PluginShopList,
  PluginsInstalledList,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

/** A shop release that can replace the active version of an installed plugin. */
export interface PluginUpdateTarget {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly name: string;
  readonly installedVersion: string;
  readonly version: string;
  readonly sha256: string;
  readonly capabilities: ReadonlyArray<PluginCapability>;
  readonly externalServices: ReadonlyArray<string>;
  /** Capabilities nobody consented to yet. With any, the update is only downloaded for review. */
  readonly newCapabilities: ReadonlyArray<PluginCapability>;
}

export interface SkippedPlugin {
  readonly key: string;
  readonly label: string;
  readonly reason: string;
}

// The release is part of the key: a selection made for one release never covers a later one.
const pluginUpdateKey = (
  environmentId: EnvironmentId,
  id: string,
  installedVersion: string,
  release: { readonly version: string; readonly sha256: string },
) =>
  JSON.stringify(["plugin", environmentId, id, installedVersion, release.version, release.sha256]);

export function collectPluginUpdates(
  {
    environmentId,
    machineLabel,
    installed,
    shop,
    updatesDenial,
  }: {
    readonly environmentId: EnvironmentId;
    readonly machineLabel: string;
    readonly installed: typeof PluginsInstalledList.Type;
    readonly shop: PluginShopList | null;
    /** Why this machine's policy refuses updates. */
    readonly updatesDenial: string | undefined;
  },
  resolve: MessageResolver = m,
): { readonly targets: PluginUpdateTarget[]; readonly skipped: SkippedPlugin[] } {
  const targets: PluginUpdateTarget[] = [];
  const skipped: SkippedPlugin[] = [];
  const manifests = new Map(
    installed.snapshot.plugins
      .filter((plugin) => plugin.origin === "installed")
      .map((plugin) => [plugin.manifest.id, plugin.manifest]),
  );
  // Without a fresh catalog nothing says which release is the newest.
  const catalogFresh = shop !== null && !shop.stale && shop.error === null;
  const entries = new Map(shop?.entries.map((state) => [state.entry.id, state]));
  for (const record of installed.installations) {
    const manifest = manifests.get(record.id);
    const name = manifest?.name ?? record.id;
    const skip = (reason: string) =>
      skipped.push({
        key: JSON.stringify([environmentId, record.id]),
        label: `${machineLabel} · ${name}`,
        reason,
      });
    if (record.stagedVersion !== null) {
      skip(resolve(msg`${{ version: record.stagedVersion }} needs review in Settings → Plugins`));
      continue;
    }
    const active = record.versions.find(({ version }) => version === record.activeVersion);
    if (active === undefined) continue;
    if (active.source.kind !== "catalog") {
      skip(resolve(msg("not from the shop; update it in Settings → Plugins")));
      continue;
    }
    const state = catalogFresh ? entries.get(record.id) : undefined;
    // The two queries can arrive on either side of an install or rollback.
    if (
      !active.consented ||
      active.source.id !== record.id ||
      state?.installedVersion !== active.version
    )
      continue;
    const release = state.selectedVersion;
    if (release === null) {
      skip(resolve(msg("no release works with this p0code version")));
      continue;
    }
    // A release already on disk was rolled back from; installing it again fails.
    if (
      !state.updateAvailable ||
      record.versions.some(({ version }) => version === release.version)
    ) {
      continue;
    }
    if (updatesDenial !== undefined) {
      skip(updatesDenial);
      continue;
    }
    targets.push({
      key: pluginUpdateKey(environmentId, record.id, active.version, release),
      environmentId,
      id: record.id,
      name,
      installedVersion: active.version,
      version: release.version,
      sha256: release.sha256,
      capabilities: release.capabilities,
      externalServices: manifest?.externalServices ?? [],
      newCapabilities: release.capabilities.filter(
        (capability) => !active.consentedCapabilities.includes(capability),
      ),
    });
  }
  return { targets, skipped };
}

/** The server activates only what matches the review. An older one always leaves it staged. */
export function pluginUpdateOutcome(
  target: Pick<PluginUpdateTarget, "version">,
  { record }: Pick<PluginInstallationResult, "record">,
): "updated" | "review" | "unexpected" {
  if (record.activeVersion === target.version) return "updated";
  return record.stagedVersion === target.version ? "review" : "unexpected";
}
