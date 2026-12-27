import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  isManagedDriverAllowed,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { SettingsTarget } from "./settings-environment-filter";

function isBehind(provider: ServerProvider): boolean {
  const latest = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.enabled &&
    latest !== "broken" &&
    latest !== "unsupported" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.latestVersion !== null
  );
}

/** The accounts of a driver share its CLI, so one of them stands for all: the default, else the latest checked. */
function representative(providers: ReadonlyArray<ServerProvider>): ServerProvider | undefined {
  return (
    providers.find(({ driver, instanceId }) => instanceId === defaultInstanceIdForDriver(driver)) ??
    [...providers].sort((left, right) => right.checkedAt.localeCompare(left.checkedAt))[0]
  );
}

/** What "Update all" updates on one environment: each driver once, where the server can do it itself. */
function updateTargets(providers: ReadonlyArray<ServerProvider>): ReadonlyArray<ServerProvider> {
  const behind = providers.filter(isBehind);
  return [...new Set(behind.map(({ driver }) => driver))].flatMap((driver) => {
    const accounts = behind.filter((provider) => provider.driver === driver);
    const target = representative(accounts);
    const updating = accounts.some(
      ({ updateState }) => updateState?.status === "queued" || updateState?.status === "running",
    );
    // Accounts that update by different commands are separate installs, which one update can't cover.
    const oneInstall =
      accounts.every(({ versionAdvisory }) => versionAdvisory?.canUpdate === true) &&
      new Set(accounts.map(({ versionAdvisory }) => versionAdvisory?.updateCommand)).size === 1;
    return target === undefined || updating || !oneInstall ? [] : [target];
  });
}

export interface ProviderUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly candidates: ReadonlyArray<Pick<ServerProvider, "driver" | "instanceId">>;
}

/** The environments that "Update all" reaches: those this session may manage with something behind. */
export function providerUpdateMachines(
  environments: ReadonlyArray<SettingsTarget>,
  manageable: ReadonlySet<EnvironmentId>,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
): ReadonlyArray<ProviderUpdateMachine> {
  return environments.flatMap(({ environmentId, label, serverConfig }) => {
    if (!manageable.has(environmentId)) return [];
    const candidates = updateTargets(
      (providersByEnvironment.get(environmentId) ?? []).filter(({ driver }) =>
        isManagedDriverAllowed(serverConfig.managedPolicy, driver),
      ),
    );
    return candidates.length === 0 ? [] : [{ environmentId, label, candidates }];
  });
}

/** One line on what "Update all" is about to update: "3 updates on Mac mini." */
export function providerUpdateSummary(
  machines: ReadonlyArray<ProviderUpdateMachine>,
  resolve: MessageResolver = m,
): string {
  const count = machines.reduce((total, { candidates }) => total + candidates.length, 0);
  const [only] = machines;
  return resolve(
    machines.length === 1 && only !== undefined
      ? msg`${plural(
          { count },
          {
            one: part`${{ count }} update on ${{ environment: only.label }}.`,
            other: part`${{ count }} updates on ${{ environment: only.label }}.`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`${{ count }} update on ${{ environments: machines.length }} environments.`,
            other: part`${{ count }} updates on ${{ environments: machines.length }} environments.`,
          },
        )}`,
  );
}

export interface ProviderUpdateRun {
  readonly machineLabel: string;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ServerProvider["instanceId"];
  readonly result: AtomCommandResult<
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >;
}

/** What failed, one line per provider, or null when nothing did. */
export function providerUpdateFailure(
  runs: ReadonlyArray<ProviderUpdateRun>,
  resolve: MessageResolver = m,
): { readonly title: string; readonly reason: string } | null {
  const settled = runs.filter(({ result }) => !isAtomCommandInterrupted(result));
  const lines = settled.flatMap(({ machineLabel, driver, instanceId, result }) => {
    const label = `${machineLabel} · ${PROVIDER_DISPLAY_NAMES[driver] ?? driver}`;
    if (result._tag === "Failure") {
      const reason = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
      return [`${label}: ${reason ?? resolve(msg("Provider update failed."))}`];
    }
    const state = result.value.providers.find(
      (provider) => provider.instanceId === instanceId,
    )?.updateState;
    return state?.status === "succeeded"
      ? []
      : [`${label}: ${state?.message ?? resolve(msg("Provider update did not finish."))}`];
  });
  if (lines.length === 0) return null;
  const title =
    lines.length < settled.length
      ? msg`${plural(
          { total: settled.length },
          {
            one: part`${{ failed: lines.length }} of ${{ total: settled.length }} provider updates failed`,
            other: part`${{ failed: lines.length }} of ${{ total: settled.length }} provider updates failed`,
          },
        )}`
      : settled.length === 1
        ? msg("Provider update failed")
        : msg("Provider updates failed");
  return { title: resolve(title), reason: lines.join("\n") };
}
