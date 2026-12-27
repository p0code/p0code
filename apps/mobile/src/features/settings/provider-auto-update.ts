import { type EnvironmentId, isManagedSettingPath } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { SettingsTarget } from "./settings-environment-filter";

/** One switch for the environments in scope; it writes only where this session may change it. */
export function autoUpdateChoice(
  environments: ReadonlyArray<SettingsTarget>,
  manageable: ReadonlySet<EnvironmentId>,
  resolve: MessageResolver = m,
) {
  const targets = environments.map((environment) => {
    const { managedPolicy, settings } = environment.serverConfig;
    return {
      environment,
      on: settings.autoUpdateProviders,
      blocked: !manageable.has(environment.environmentId)
        ? resolve(msg("View only"))
        : managedPolicy !== undefined && isManagedSettingPath(managedPolicy, "autoUpdateProviders")
          ? resolve(msg`Managed by ${{ organization: managedPolicy.organization }}.`)
          : null,
    };
  });
  const movable = targets.filter(({ blocked }) => blocked === null);
  const stuck = targets.filter(({ blocked }) => blocked !== null);
  const [first, ...others] = movable.length > 0 ? movable : targets;
  return {
    /** Null while environments differ. */
    value: first !== undefined && others.every(({ on }) => on === first.on) ? first.on : null,
    disabled: movable.length === 0,
    /** Why it can't be changed somewhere, one line per environment once there are several. */
    note:
      targets.length === 1
        ? (stuck[0]?.blocked ?? null)
        : stuck.map(({ environment, blocked }) => `${environment.label}: ${blocked}`).join("\n") ||
          null,
    writes: (on: boolean) =>
      movable.flatMap((target) => (target.on === on ? [] : [target.environment])),
  };
}
