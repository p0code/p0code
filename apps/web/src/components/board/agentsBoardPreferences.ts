import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:agents-board-preferences:v1";

const AgentsBoardPreferencesSchema = Schema.Struct({
  groupByProject: Schema.optional(Schema.Boolean),
  projectKey: Schema.optional(Schema.NullOr(Schema.String)),
  providerInstanceId: Schema.optional(Schema.NullOr(Schema.String)),
  environmentId: Schema.optional(Schema.NullOr(Schema.String)),
  collapsedLaneKeys: Schema.optional(Schema.Array(Schema.String)),
});

export interface AgentsBoardPreferences {
  readonly groupByProject: boolean;
  readonly projectKey: string | null;
  readonly providerInstanceId: string | null;
  readonly environmentId: string | null;
  readonly collapsedLaneKeys: ReadonlyArray<string>;
}

const DEFAULT_BOARD_PREFERENCES: AgentsBoardPreferences = {
  groupByProject: false,
  projectKey: null,
  providerInstanceId: null,
  environmentId: null,
  collapsedLaneKeys: [],
};

export function readAgentsBoardPreferences(): AgentsBoardPreferences {
  try {
    const stored = getLocalStorageItem(STORAGE_KEY, AgentsBoardPreferencesSchema);
    if (stored === undefined || stored === null) return DEFAULT_BOARD_PREFERENCES;
    return {
      groupByProject: stored.groupByProject ?? DEFAULT_BOARD_PREFERENCES.groupByProject,
      projectKey: stored.projectKey ?? null,
      providerInstanceId: stored.providerInstanceId ?? null,
      environmentId: stored.environmentId ?? null,
      collapsedLaneKeys: stored.collapsedLaneKeys ?? [],
    };
  } catch (error) {
    console.error("Could not read Agents board preferences.", error);
    return DEFAULT_BOARD_PREFERENCES;
  }
}

export function saveAgentsBoardPreferences(preferences: AgentsBoardPreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, AgentsBoardPreferencesSchema);
  } catch (error) {
    console.error("Could not save Agents board preferences.", error);
  }
}
