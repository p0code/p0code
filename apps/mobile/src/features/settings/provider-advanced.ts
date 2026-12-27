import { idleCompactionModeLabel } from "@t3tools/client-runtime/contract-labels";
import {
  type EnvironmentId,
  globalIdleCompaction,
  IDLE_COMPACTION_MODES,
  type IdleCompactionMode,
  isManagedSettingPath,
  readsIdleCompactionModes,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  getBackgroundActivityBaseProfile,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import { msg, part, plural } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { SettingsTarget } from "./settings-environment-filter";

/** A setting's value on one environment, and why this session can't change it there. */
export interface ChoiceTarget<Value> {
  readonly environment: SettingsTarget;
  readonly value: Value;
  readonly blocked: string | null;
}

function choiceTargets<Value>(
  environments: ReadonlyArray<SettingsTarget>,
  writable: ReadonlySet<EnvironmentId>,
  keys: ReadonlyArray<keyof ServerSettings>,
  read: (settings: ServerSettings) => Value,
  resolve: MessageResolver,
): ReadonlyArray<ChoiceTarget<Value>> {
  return environments.map((environment) => {
    const { managedPolicy, settings } = environment.serverConfig;
    return {
      environment,
      value: read(settings),
      blocked: !writable.has(environment.environmentId)
        ? resolve(msg("View only"))
        : managedPolicy !== undefined &&
            keys.some((key) => isManagedSettingPath(managedPolicy, key))
          ? resolve(msg`Managed by ${{ organization: managedPolicy.organization }}.`)
          : null,
    };
  });
}

/** One value to pick for several environments. */
export function scopedChoice<Value>(
  targets: ReadonlyArray<ChoiceTarget<Value>>,
  resolve: MessageResolver = m,
) {
  const movable = targets.filter(({ blocked }) => blocked === null);
  const stuck = targets.filter(({ blocked }) => blocked !== null);
  const [first, ...others] = movable.length > 0 ? movable : targets;
  const [stuckFirst] = stuck;
  return {
    /** Null while environments differ. */
    value:
      first !== undefined && others.every(({ value }) => value === first.value)
        ? first.value
        : null,
    /** Where it can't be changed, in one line. */
    note:
      stuckFirst === undefined
        ? null
        : movable.length === 0 && stuck.every(({ blocked }) => blocked === stuckFirst.blocked)
          ? stuckFirst.blocked
          : stuck.length === 1
            ? resolve(msg`Can't change ${{ environment: stuckFirst.environment.label }}`)
            : resolve(msg`Can't change ${{ count: stuck.length }} environments`),
    disabled: movable.length === 0,
    writes: (value: Value) =>
      movable.flatMap((target) => (target.value === value ? [] : [target.environment])),
  };
}

const INTERVAL_SECONDS = [0, 60, 300, 900, 1_800, 3_600];

/** How often an environment looks at its providers' status, versions and models. */
export const statusCheckTargets = (
  environments: ReadonlyArray<SettingsTarget>,
  writable: ReadonlySet<EnvironmentId>,
  resolve: MessageResolver = m,
) =>
  choiceTargets(
    environments,
    writable,
    ["backgroundActivity"],
    (settings) =>
      Math.round(
        Duration.toMillis(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ) / 1_000,
      ),
    resolve,
  );

/** The intervals to pick from, with what an environment has now, such as one typed on web. */
export const statusCheckOptions = (
  targets: ReadonlyArray<ChoiceTarget<number>>,
): ReadonlyArray<number> =>
  [...new Set([...INTERVAL_SECONDS, ...targets.map(({ value }) => value)])].sort(
    (left, right) => left - right,
  );

export const statusCheckLabel = (seconds: number, resolve: MessageResolver = m): string =>
  resolve(
    seconds === 0
      ? msg({ context: "checks that never run" })`Off`
      : seconds % 60 === 0
        ? msg`${plural(
            { count: seconds / 60 },
            {
              one: part`Every ${{ count: seconds / 60 }} minute`,
              other: part`Every ${{ count: seconds / 60 }} minutes`,
            },
          )}`
        : msg`${plural(
            { count: seconds },
            {
              one: part`Every ${{ count: seconds }} second`,
              other: part`Every ${{ count: seconds }} seconds`,
            },
          )}`,
  );

/** Overrides are saved whole, so the patch carries the rest of the environment's policy along. */
export function statusCheckPatch(settings: ServerSettings, seconds: number): ServerSettingsPatch {
  const { profile: _profile, ...resolved } = resolveServerBackgroundActivitySettings(settings);
  return {
    backgroundActivity: {
      schemaVersion: 1,
      profile: "custom",
      baseProfile: getBackgroundActivityBaseProfile(settings.backgroundActivity),
      overrides: { ...resolved, providerHealthRefreshInterval: Duration.seconds(seconds) },
    },
  };
}

export const idleCompactionTargets = (
  environments: ReadonlyArray<SettingsTarget>,
  writable: ReadonlySet<EnvironmentId>,
  resolve: MessageResolver = m,
) =>
  choiceTargets(
    environments,
    writable,
    ["idleCompaction", "compactIdleThreads"],
    globalIdleCompaction,
    resolve,
  );

/** "Never" only where every environment can store it. */
export function idleCompactionOptions(
  environments: ReadonlyArray<SettingsTarget>,
): ReadonlyArray<IdleCompactionMode> {
  const canStoreNever = environments.every(({ serverConfig }) =>
    readsIdleCompactionModes(serverConfig.settings),
  );
  return IDLE_COMPACTION_MODES.map(({ value }) => value).filter(
    (value) => value !== "off" || canStoreNever,
  );
}

/** The mode in few enough words for a phone's row; that one is in beta is said under the list. */
export const idleCompactionShortLabel = (
  mode: IdleCompactionMode,
  resolve: MessageResolver = m,
): string =>
  mode === "beforeCacheExpires"
    ? resolve(msg("Before cache expires"))
    : idleCompactionModeLabel(mode, resolve);
