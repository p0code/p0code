import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { useProfileThreads, useSteadyThreadShells } from "~/state/entities";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";

export const BOT_AVATARS = ["🤖", "🦊", "🦉", "🐙"];
export const botTitlePrefix = (avatar: string) => `${avatar} Bot · `;

// Keep bots created before profile registration discoverable until saved or renamed.
export const legacyBotPrefix = (title: string) =>
  BOT_AVATARS.map(botTitlePrefix).find((marker) => title.startsWith(marker));

/** Bots of the active account profile within the machine or project Settings shows. */
export function useProfileBots(): ReadonlyArray<EnvironmentThreadShell> {
  const { scope, environments } = useSettingsScope();
  const hosts = new Map(environments.map((env) => [env.environmentId, env]));
  return useProfileThreads(useSteadyThreadShells()).filter(
    (thread) =>
      thread.archivedAt === null &&
      matchesScheduledTaskScope(scope, thread.environmentId, thread.projectId) &&
      (hosts.get(thread.environmentId)?.serverConfig?.settings.botThreads?.[thread.id] ||
        legacyBotPrefix(thread.title)),
  );
}
