import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { useProfileThreads, useSteadyThreadShells } from "~/state/entities";
import { legacyBotPrefix } from "../botTitles";
import { useSettingsScope } from "./SettingsScopeContext";

/** Bots of the active account profile across its visible machines. */
export function useProfileBots(): ReadonlyArray<EnvironmentThreadShell> {
  const { visibleEnvironments: environments } = useSettingsScope();
  const hosts = new Map(environments.map((env) => [env.environmentId, env]));
  return useProfileThreads(useSteadyThreadShells()).filter(
    (thread) =>
      thread.archivedAt === null &&
      hosts.has(thread.environmentId) &&
      (hosts.get(thread.environmentId)?.serverConfig?.settings.botThreads?.[thread.id] ||
        legacyBotPrefix(thread.title)),
  );
}
