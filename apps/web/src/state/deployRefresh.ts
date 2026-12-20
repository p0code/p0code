import type { EnvironmentId, PluginInfo, PluginsSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

/**
 * A stable key for the plugin-provided deploy providers. Unrelated plugins, snapshot rebuilds and
 * reordered lists leave it unchanged so the overview only reloads when a provider can differ.
 */
export function deployProviderPluginsKey(plugins: ReadonlyArray<PluginInfo>): string {
  return JSON.stringify(
    plugins
      .filter((plugin) => plugin.manifest.capabilities.includes("deploy:provider"))
      .map((plugin) => ({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        description: plugin.manifest.description,
        version: plugin.manifest.version,
        origin: plugin.origin,
        enabled: plugin.enabled,
        state: plugin.state,
        message: plugin.message,
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  );
}

interface DeployOverviewRefreshTriggerOptions {
  readonly activeProfileAtom: (environmentId: EnvironmentId) => Atom.Atom<string | null>;
  readonly pluginsSupportedAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly canManagePluginsAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly pluginsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<PluginsSnapshot, unknown>>;
}

/**
 * Refreshes the deploy overview on active profile changes and when a `deploy:provider` plugin's
 * live state changes. The plugin stream is only read while the environment supports plugins and
 * this person can manage them, since subscribing without `plugins:manage` is unauthorized.
 */
export function createDeployOverviewRefreshTrigger(
  options: DeployOverviewRefreshTriggerOptions,
): (environmentId: EnvironmentId) => Atom.Atom<string> {
  const deployPluginsKeyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): string => {
      if (!get(options.pluginsSupportedAtom(environmentId))) return "";
      if (!get(options.canManagePluginsAtom(environmentId))) return "";
      const snapshot = AsyncResult.getOrElse(get(options.pluginsAtom(environmentId)), () => null);
      return snapshot === null ? "" : deployProviderPluginsKey(snapshot.plugins);
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-deploy:deploy-plugins-key:${environmentId}`)),
  );
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): string =>
      JSON.stringify([
        get(options.activeProfileAtom(environmentId)),
        get(deployPluginsKeyAtom(environmentId)),
      ]),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-deploy:overview-refresh:${environmentId}`)),
  );
}
