import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  idleCompactionPatch,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import {
  type ChoiceTarget,
  idleCompactionOptions,
  idleCompactionShortLabel,
  idleCompactionTargets,
  scopedChoice,
  statusCheckLabel,
  statusCheckOptions,
  statusCheckPatch,
  statusCheckTargets,
} from "./provider-advanced";
import type { SettingsTarget } from "./settings-environment-filter";

/** What every provider shares, for all environments in scope at once. */
export function ProvidersAdvancedSection({
  environments,
}: {
  readonly environments: ReadonlyArray<SettingsTarget>;
}) {
  const gt = useGT();
  const m = useMessages();
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  if (environments.length === 0) return null;
  const checks = statusCheckTargets(environments, writable, m);
  return (
    <SettingsSection
      title={gt({ context: "settings section" })`Advanced`}
      footer={gt`For Claude threads over 200,000 tokens. “Before cache expires” is in beta.`}
    >
      <SettingChoiceRow
        label={gt`Status checks`}
        targets={checks}
        options={statusCheckOptions(checks)}
        text={(seconds) => statusCheckLabel(seconds, m)}
        patch={statusCheckPatch}
      />
      <SettingChoiceRow
        label={gt`Compact idle threads`}
        targets={idleCompactionTargets(environments, writable, m)}
        options={idleCompactionOptions(environments)}
        text={(mode) => idleCompactionShortLabel(mode, m)}
        patch={idleCompactionPatch}
      />
    </SettingsSection>
  );
}

/** One value picked for every environment in scope, "Mixed" while they differ. */
function SettingChoiceRow<Value extends string | number>(props: {
  readonly label: string;
  readonly targets: ReadonlyArray<ChoiceTarget<Value>>;
  readonly options: ReadonlyArray<Value>;
  readonly text: (value: Value) => string;
  readonly patch: (settings: ServerSettings, value: Value) => ServerSettingsPatch;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [pending, setPending] = useState<{ readonly value: Value; readonly busy: boolean } | null>(
    null,
  );
  const state = scopedChoice(props.targets, m);
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && state.writes(pending.value).length === 0) {
    setPending(null);
  }
  const save = async (environments: ReadonlyArray<SettingsTarget>, value: Value) => {
    setPending({ value, busy: true });
    const outcomes = await Promise.all(
      environments.map(async (environment) => {
        const { environmentId, label, serverConfig } = environment;
        // The write starts from the environment's settings now, not when the row last rendered.
        const settings =
          appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)) ??
          serverConfig.settings;
        const result = await updateSettings({
          environmentId,
          input: { patch: props.patch(settings, value) },
        });
        if (result._tag === "Success") return null;
        // An interrupted write may not have landed, so it isn't taken as saved.
        const reason = isAtomCommandInterrupted(result)
          ? gt`The connection dropped before this finished.`
          : (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`The environment request failed.`);
        return { environment, line: `${label}: ${reason}` };
      }),
    );
    const failed = outcomes.filter((outcome) => outcome !== null);
    setPending(failed.length === 0 ? { value, busy: false } : null);
    if (failed.length === 0) return;
    Dialog.alert(gt`The settings could not be saved.`, failed.map(({ line }) => line).join("\n"), [
      { text: gt`Close`, style: "cancel" },
      {
        text: gt`Try again`,
        onPress: () =>
          void save(
            failed.map(({ environment }) => environment),
            value,
          ),
      },
    ]);
  };
  const shown = pending?.value ?? state.value;
  const busy = pending?.busy === true;
  const text =
    shown === null ? gt({ context: "values differ across targets" })`Mixed` : props.text(shown);
  // Under the title: beside it, a label and its value don't both fit on a small phone.
  const line = busy ? gt`Saving…` : [text, state.note].filter(Boolean).join(" · ");
  const disabled = state.disabled || busy;
  const row = (
    <ListRowLayout
      label={props.label}
      description={line}
      disabled={disabled}
      accessory={
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      }
    />
  );
  if (disabled) return row;
  return (
    <Menu
      actions={props.options.map((option) => ({
        id: String(option),
        title: props.text(option),
        state: option === shown ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) => {
        const value = props.options.find((option) => String(option) === nativeEvent.event);
        if (value === undefined) return;
        const environments = state.writes(value);
        if (environments.length > 0) void save(environments, value);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${{ label: props.label }}, ${{ value: line }}`}
        className="active:opacity-60"
      >
        {row}
      </Pressable>
    </Menu>
  );
}
