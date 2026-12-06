import type { BlockedSubagentModel } from "@t3tools/contracts";
import { isBlockedForSubagents } from "@t3tools/shared/serverSettings";
import { Trash2Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsSection } from "./settingsLayout";

/** Accounts and models agents may not start delegated tasks on. Kept even after they leave the catalog. */
export function BlockedSubagentsSettingsSection() {
  const gt = useGT();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const { environment, scope } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment ? providersByEnvironment.get(environment.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const modelOptions = new Map(
    entries.map((entry) => [entry.instanceId, getAppModelOptionsForInstance(settings, entry)]),
  );
  const disabled = !environment || scope.kind === "project" || scope.kind === "checkout";
  const blocked = settings.blockedSubagentModels;
  const save = (next: ReadonlyArray<BlockedSubagentModel>) =>
    update({ blockedSubagentModels: next });
  const isSame = (left: BlockedSubagentModel, right: BlockedSubagentModel) =>
    left.providerInstanceId === right.providerInstanceId && left.model === right.model;
  const toggle = (entry: BlockedSubagentModel) =>
    save(
      blocked.some((other) => isSame(other, entry))
        ? blocked.filter((other) => !isSame(other, entry))
        : [...blocked, entry],
    );
  const nameOf = (instanceId: string) =>
    entries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId;
  const firstEntry = entries[0];
  return (
    <SettingsSection id="blocked-subagents" title={gt("Blocked for subagents")}>
      <div className="space-y-3 px-3 py-3 sm:px-4">
        <p className="text-xs text-muted-foreground">
          <T>
            Agents cannot start delegated tasks, judges or new threads on a blocked account or
            model. A provider's own built-in subagents are not affected.
          </T>
        </p>
        {disabled ? (
          <p className="text-xs text-muted-foreground">
            <T>Select an environment to edit its blocked models.</T>
          </p>
        ) : null}
        <fieldset disabled={disabled} className="space-y-2.5">
          {entries.map((entry) => (
            <label
              key={entry.instanceId}
              className="flex items-center gap-2 rounded-lg border border-border/70 bg-background/40 px-3 py-2 text-sm"
            >
              <Switch
                checked={isBlockedForSubagents(settings, entry.instanceId)}
                onCheckedChange={() => toggle({ providerInstanceId: entry.instanceId })}
                aria-label={gt("Block {name} for subagents", { name: entry.displayName })}
              />
              <span className="truncate">{entry.displayName}</span>
            </label>
          ))}
          {firstEntry ? (
            <ProviderModelPicker
              environmentId={environment?.environmentId ?? null}
              activeInstanceId={firstEntry.instanceId}
              model=""
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              triggerLabel={gt("Block a model")}
              onInstanceModelChange={(providerInstanceId, model) => {
                const entry = { providerInstanceId, model };
                if (!blocked.some((other) => isSame(other, entry))) save([...blocked, entry]);
              }}
            />
          ) : null}
          {blocked.length > 0 ? (
            <ul className="space-y-1">
              {blocked.map((entry) => {
                const label = `${nameOf(entry.providerInstanceId)} / ${entry.model ?? gt("All models")}`;
                return (
                  <li
                    key={`${entry.providerInstanceId}:${entry.model ?? ""}`}
                    className="flex items-center gap-2 text-sm"
                  >
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt("Unblock {label}", { label })}
                      title={gt("Unblock")}
                      onClick={() => toggle(entry)}
                    >
                      <Trash2Icon />
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </fieldset>
      </div>
    </SettingsSection>
  );
}
