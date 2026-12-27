import { useAtomValue } from "@effect/atom-react";
import { createDeployEnvironmentAtoms } from "@t3tools/client-runtime/state/deploy";
import { EnvironmentId, type DeployOverview } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentQueryData } from "./query";
import { serverEnvironment } from "./server";

const activeProfileAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.settingsValueAtom(environmentId))?.activeAccountProfileId ?? null,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-deploy:active-profile:${environmentId}`)),
);

const NO_PLUGINS_SUPPORTED_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-deploy:plugins-supported:none"),
);

const pluginsSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment?.capabilities?.plugins ===
      true,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-deploy:plugins-supported:${environmentId}`)),
);

const providerChangesSupported = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment?.capabilities
        ?.deployProviderChanges === true,
  ).pipe(Atom.setIdleTTL(0)),
);

export const deployEnvironment = createDeployEnvironmentAtoms(connectionAtomRuntime, {
  overviewRefreshTrigger: activeProfileAtom,
  providerChangesSupported,
});

export function refreshDeployServerHosts(registry: AtomRegistry.AtomRegistry, key: string): void {
  for (const id of key.split("\n").filter(Boolean)) {
    registry.refresh(
      deployEnvironment.serverHosts({ environmentId: EnvironmentId.make(id), input: {} }),
    );
  }
}

export const deployServerHostsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    key === ""
      ? []
      : key.split("\n").map((id) => {
          const environmentId = EnvironmentId.make(id);
          return {
            environmentId,
            canUpdate: get(deployEnvironment.updateServerHost.permissionAtom(environmentId)),
            result: get(deployEnvironment.serverHosts({ environmentId, input: {} })),
          };
        }),
  ),
);

/** Profile-scoped deploy overview for one environment; skips the RPC when plugins are unsupported. */
export function useDeployOverview(environmentId: EnvironmentId | null): DeployOverview | null {
  const pluginsSupported = useAtomValue(
    environmentId === null ? NO_PLUGINS_SUPPORTED_ATOM : pluginsSupportedAtom(environmentId),
  );
  return useEnvironmentQueryData(
    environmentId !== null && pluginsSupported
      ? deployEnvironment.overview({ environmentId, input: {} })
      : null,
  );
}

/** The overview other surfaces already loaded, or null. Never asks the server for one. */
export function readLoadedDeployOverview(environmentId: EnvironmentId): DeployOverview | null {
  const node = appAtomRegistry
    .getNodes()
    .get(deployEnvironment.overview({ environmentId, input: {} }));
  const result = Option.getOrNull(
    (node?.valueOption() ?? Option.none()) as Option.Option<
      AsyncResult.AsyncResult<DeployOverview, unknown>
    >,
  );
  return result === null ? null : AsyncResult.getOrElse(result, () => null);
}
