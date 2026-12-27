import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { autoUpdateChoice } from "./provider-auto-update";
import type { SettingsTarget } from "./settings-environment-filter";

/** Lets the environments in scope install provider CLI updates themselves while idle. */
export function AutoUpdateProvidersSection({
  environments,
}: {
  readonly environments: ReadonlyArray<SettingsTarget>;
}) {
  const gt = useGT();
  const m = useMessages();
  const manageable = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const saving = useRef(false);
  // What was picked, shown until every environment has answered.
  const [pending, setPending] = useState<boolean | null>(null);
  if (environments.length === 0) return null;
  const choice = autoUpdateChoice(environments, manageable, m);
  const save = async (on: boolean) => {
    if (saving.current) return;
    saving.current = true;
    setPending(on);
    const outcomes = await Promise.all(
      choice.writes(on).map(async ({ environmentId, label }) => {
        const result = await updateSettings({
          environmentId,
          input: { patch: { autoUpdateProviders: on } },
        });
        if (result._tag === "Success") return null;
        // An interrupted write may not have landed, so it isn't taken as saved.
        const reason = isAtomCommandInterrupted(result)
          ? gt`The connection dropped before this finished.`
          : (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`The environment request failed.`);
        return `${label}: ${reason}`;
      }),
    );
    saving.current = false;
    setPending(null);
    const failures = outcomes.filter((outcome) => outcome !== null);
    if (failures.length > 0) {
      Dialog.alert(gt`Could not save settings`, failures.join("\n"));
    }
  };
  return (
    <SettingsSection
      footer={gt`Installs newer provider CLIs when no agent is working. Needs provider update checks; pinned or manually installed CLIs are left alone.`}
    >
      <SettingsSwitchRow
        label={gt`Automatically update provider CLIs`}
        {...(choice.note === null ? {} : { subtitle: choice.note })}
        value={pending ?? choice.value}
        disabled={choice.disabled || pending !== null}
        onValueChange={(on) => void save(on)}
      />
    </SettingsSection>
  );
}
