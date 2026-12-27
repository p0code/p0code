import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { appAtomRegistry } from "../../../state/atom-registry";
import { type EnvironmentPresentation, useEnvironments } from "../../../state/environments";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { withCustomModels } from "./customModelEditor";
import {
  type ModelPreferenceWrite,
  outstandingModelWrites,
  providerInstanceOf,
  providerModelLists,
  providerModelLocks,
  settleModelWrite,
} from "./providerModels";

const isTarget = (environment: EnvironmentPresentation): environment is SettingsTarget =>
  environment.serverConfig !== null;

/** The environment as last connected, so an open page or form stays while it reconnects. */
export function useProviderModelsTarget(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const connected =
    environment !== undefined &&
    environment.connection.phase === "connected" &&
    environment.serverConfig !== null;
  const [last, setLast] = useState<SettingsTarget | null>(null);
  if (connected && isTarget(environment) && environment.serverConfig !== last?.serverConfig) {
    setLast(environment);
  }
  return { target: last, connected };
}

/** Why a save failed, or null when it didn't. */
function saveFailure(
  result: AtomCommandResult<unknown, unknown>,
  dropped: string,
  resolve: M,
): string | null {
  if (result._tag === "Success") return null;
  if (isAtomCommandInterrupted(result)) return dropped;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error
    ? (errorDisplayMessage(error, resolve) ?? error.message)
    : String(error);
}

/** A provider's models and the changes to them, or null once the provider is gone. */
export function useProviderModels(environment: SettingsTarget, instanceId: ProviderInstanceId) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const { settings } = serverConfig;
  // Kept while the environment reconnects, like the target.
  const liveProviders = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const [lastProviders, setLastProviders] = useState(liveProviders);
  if (liveProviders !== null && liveProviders !== lastProviders) setLastProviders(liveProviders);
  const providers = liveProviders ?? lastProviders ?? [];
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const options = { reportFailure: false, reportDefect: false };
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, options);
  const mutateInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, options);
  const [storedWrites, setWrites] = useState<ReadonlyArray<ModelPreferenceWrite>>([]);
  const writes = outstandingModelWrites(storedWrites, settings);
  if (writes !== storedWrites) setWrites(writes);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;

  const latestSettings = () =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)) ?? settings;
  const dropped = gt`The connection dropped before this finished.`;
  const locks = providerModelLocks({
    instanceId,
    policy: serverConfig.managedPolicy,
    environment: environment.label,
    canManageProviders,
    canWriteSettings,
  });
  return {
    provider,
    providers,
    settings,
    locks,
    // The first star claims the list, so it waits for the favorites this device kept.
    canStar:
      locks.favorites === null &&
      (settings.favorites !== null || AsyncResult.isSuccess(preferences)),
    lists: providerModelLists({
      provider,
      providers,
      settings,
      writes,
      legacyFavorites: AsyncResult.isSuccess(preferences)
        ? preferences.value.modelFavorites
        : undefined,
    }),
    /** Null once saved, or why it wasn't. */
    saveCustomModels: async (
      customModels: ReadonlyArray<CustomModelDefinition>,
    ): Promise<string | null> =>
      saveFailure(
        await mutateInstance({
          environmentId,
          input: {
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: withCustomModels(
                providerInstanceOf(latestSettings(), provider),
                customModels,
              ),
            },
          },
        }),
        dropped,
        m,
      ),
    /** Hides, stars or orders models. The page shows it at once and takes it back if it fails. */
    write: async (patch: ServerSettingsPatch) => {
      setWrites((current) => [...current, { patch, saved: null }]);
      const result = await updateSettings({ environmentId, input: { patch } });
      const failure = saveFailure(result, dropped, m);
      setWrites((current) =>
        settleModelWrite(current, patch, failure === null ? latestSettings() : null),
      );
      if (failure !== null) Dialog.alert(gt`Model preferences not saved`, failure);
    },
  };
}
