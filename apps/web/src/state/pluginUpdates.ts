import { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { serverEnvironment } from "./server";

// Share installation changes with Settings. Update checks revalidate even a young catalog.
const installedList = (environmentId: EnvironmentId) =>
  serverEnvironment.pluginsInstalledList({ environmentId, input: {} });
const shopList = (environmentId: EnvironmentId) =>
  serverEnvironment.pluginsShopList({
    environmentId,
    input: { installedOnly: true, refresh: true },
  });

/** What each environment has installed and, when any of it came from the shop, its catalog. */
export const pluginUpdatesAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    key
      .split("\n")
      .filter(Boolean)
      .map((id) => EnvironmentId.make(id))
      .filter((environmentId) =>
        get(serverEnvironment.pluginsShopUpdate.permissionAtom(environmentId)),
      )
      .map((environmentId) => {
        const installed = get(installedList(environmentId));
        // A machine without shop plugins never makes its server fetch the catalog.
        const usesShop = AsyncResult.getOrElse(installed, () => null)?.installations.some(
          (record) =>
            record.versions.find(({ version }) => version === record.activeVersion)?.source.kind ===
            "catalog",
        );
        return { environmentId, installed, shop: usesShop ? get(shopList(environmentId)) : null };
      }),
  ),
);

export function refreshPluginUpdates(registry: AtomRegistry.AtomRegistry, key: string): void {
  for (const { environmentId, shop } of registry.get(pluginUpdatesAtom(key))) {
    registry.refresh(installedList(environmentId));
    if (shop !== null) registry.refresh(shopList(environmentId));
  }
}
