import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  isManagedSettingPath,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import type { SettingsTarget } from "../settings/settings-environment-filter";
import { AddUsageSourceSheet } from "./AddUsageSourceSheet";

const CLI_PROXY_NAME = "CLI Proxy";

/** Where quotas are read from besides the providers themselves, with adding and removing them. */
export function UsageSourcesSection(props: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { selectedEnvironmentIds } = props;
  const { environments } = useEnvironments();
  const targets = environments.filter(
    (entry): entry is SettingsTarget =>
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null &&
      (selectedEnvironmentIds === null || selectedEnvironmentIds.has(entry.environmentId)),
  );
  // Sources carry credentials, so the server asks for provider authority, not settings authority.
  const manageable = useEnvironmentsWithScope(targets, AuthProvidersManageScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "remove usage source",
    reportFailure: false,
    reportDefect: false,
  });
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());

  // An empty id asks about every source, a real one about that source alone.
  const isManaged = (target: SettingsTarget, id = "") =>
    isManagedSettingPath(target.serverConfig.managedPolicy, `usageLimitSources.${id}`);
  const addable = targets.filter(
    (target) => manageable.has(target.environmentId) && !isManaged(target),
  );
  const organization = targets.find((target) => isManaged(target))?.serverConfig.managedPolicy
    ?.organization;
  const rows = targets.flatMap((target) =>
    Object.entries(target.serverConfig.settings.usageLimitSources).map(([id, source]) => ({
      key: `${target.environmentId}:${id}`,
      id: UsageLimitSourceId.make(id),
      target,
      source,
      label: source.label?.trim() || source.url,
      removable: manageable.has(target.environmentId) && !isManaged(target, id),
    })),
  );

  const remove = async (row: (typeof rows)[number]) => {
    setRemoving((current) => new Set(current).add(row.key));
    const result = await updateSettings({
      environmentId: row.target.environmentId,
      input: { patch: { usageLimitSources: { [row.id]: null } } },
    });
    setRemoving((current) => new Set([...current].filter((key) => key !== row.key)));
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not save settings`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };

  return (
    <>
      {targets.length === 0 ? null : (
        <SettingsSection
          title={gt`Usage providers`}
          footer={organization === undefined ? undefined : gt`Managed by ${{ organization }}.`}
        >
          {rows.length === 0 ? (
            <Text textRole="body" className="px-4 py-3 text-foreground-muted">
              {gt`No usage sources configured.`}
            </Text>
          ) : null}
          {rows.map((row, index) => {
            const { source, target, label } = row;
            const kind = source.kind === "http" ? gt`HTTP quota source` : CLI_PROXY_NAME;
            return (
              <View
                key={row.key}
                className={index > 0 ? "border-t border-border-subtle" : undefined}
              >
                <ListRowLayout
                  icon="chart.bar.xaxis"
                  label={label}
                  description={[
                    source.enabled ? kind : gt`${{ name: kind }} · Disabled`,
                    ...(label === source.url ? [] : [source.url]),
                    ...(targets.length > 1 ? [target.label] : []),
                  ].join(" · ")}
                  accessory={
                    row.removable ? (
                      <Button
                        label={gt`Remove`}
                        accessibilityLabel={gt`Remove ${{ label }}`}
                        tone="text"
                        size="compact"
                        loading={removing.has(row.key)}
                        onPress={() =>
                          Dialog.confirm({
                            title: gt`Remove ${{ label }}?`,
                            message: gt`The saved connection and its credentials are removed from ${{ environments: target.label }}.`,
                            confirmText: gt`Remove`,
                            destructive: true,
                            onConfirm: () => void remove(row),
                          })
                        }
                      />
                    ) : undefined
                  }
                />
              </View>
            );
          })}
          {addable.length > 0 ? (
            <View className="border-t border-border-subtle">
              <ListActionRow
                icon="plus"
                label={gt`Add usage source`}
                onPress={() => setAdding(true)}
              />
            </View>
          ) : null}
        </SettingsSection>
      )}
      {/* Outside the section, so a dropped connection keeps what was typed. */}
      {adding ? (
        <AddUsageSourceSheet environments={addable} onClose={() => setAdding(false)} />
      ) : null}
    </>
  );
}
