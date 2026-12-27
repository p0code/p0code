import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import {
  providerUpdateFailure,
  providerUpdateMachines,
  type ProviderUpdateRun,
  providerUpdateSummary,
} from "./provider-update-all";
import type { SettingsTarget } from "./settings-environment-filter";

/** Updates every provider that is behind on the environments the page covers, as web's button does. */
export function UpdateAllProviders({
  environments,
}: {
  readonly environments: ReadonlyArray<SettingsTarget>;
}) {
  const gt = useGT();
  const m = useMessages();
  const manageable = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const machines = providerUpdateMachines(environments, manageable, providersByEnvironment);
  // What it set out to update, since a provider leaves the list once its update starts.
  const [updating, setUpdating] = useState<string | null>(null);
  const running = useRef(false);
  const [failure, setFailure] = useState<ReturnType<typeof providerUpdateFailure>>(null);
  if (machines.length === 0 && updating === null && failure === null) return null;
  const canUpdate = machines.length > 0;
  const updateAll = async () => {
    if (running.current) return;
    running.current = true;
    setUpdating(providerUpdateSummary(machines, m));
    setFailure(null);
    const runs = await Promise.all(
      machines.flatMap(({ environmentId, label, candidates }) =>
        candidates.map(async ({ driver, instanceId }): Promise<ProviderUpdateRun> => ({
          machineLabel: label,
          driver,
          instanceId,
          result: await updateProvider({
            environmentId,
            input: { provider: driver, instanceId },
          }),
        })),
      ),
    );
    running.current = false;
    setUpdating(null);
    setFailure(providerUpdateFailure(runs, m));
  };
  const press = () => {
    if (failure === null) {
      void updateAll();
      return;
    }
    Dialog.alert(failure.title, failure.reason, [
      { text: gt`Close`, style: "cancel", onPress: () => setFailure(null) },
      ...(canUpdate ? [{ text: gt`Try again`, onPress: () => void updateAll() }] : []),
    ]);
  };
  return (
    <SettingsSection
      footer={updating ?? (canUpdate ? providerUpdateSummary(machines, m) : undefined)}
    >
      <ListActionRow
        icon="arrow.up.circle"
        label={updating === null ? gt`Update all` : gt`Updating…`}
        description={failure?.title}
        loading={updating !== null}
        onPress={press}
      />
    </SettingsSection>
  );
}
