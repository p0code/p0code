import { newMessageId } from "../../lib/utils";
import { DEFAULT_JUDGES, ProviderInstanceId, type JudgeMember } from "@t3tools/contracts";
import { ArrowDownIcon, ArrowUpIcon, Trash2Icon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsSection, SettingsRow } from "./settingsLayout";

export function JudgesSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const PermissionIcon = runtimeModeConfig[settings.judgeRuntimeMode].icon;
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
  const save = (judges: ReadonlyArray<JudgeMember>) => update({ judges });
  const replace = (index: number, member: JudgeMember) =>
    save(settings.judges.map((value, i) => (i === index ? member : value)));
  const move = (index: number, delta: number) => {
    const judges = [...settings.judges];
    const next = index + delta;
    const member = judges[index];
    const other = judges[next];
    if (!member || !other) return;
    judges[index] = other;
    judges[next] = member;
    save(judges);
  };
  return (
    <SettingsSection id="judges" title={gt("Judges")}>
      <div className="space-y-3 px-3 py-3 sm:px-4">
        <p className="text-xs text-muted-foreground">
          <T>
            Independent reviewers inspect your work and return one combined report. Start a panel
            from a thread or with /judges.
          </T>
        </p>
        {disabled ? (
          <p className="text-xs text-muted-foreground">
            <T>Select an environment to edit its judges.</T>
          </p>
        ) : null}
        <fieldset disabled={disabled} className="space-y-2.5">
          {settings.judges.map((member, index) => {
            const entry = entries.find((entry) =>
              member.providerInstanceId
                ? entry.instanceId === member.providerInstanceId
                : entry.driverKind === member.driverKind && entry.enabled,
            );
            return (
              <div
                key={
                  member.id ?? `${member.providerInstanceId ?? member.driverKind}:${member.model}`
                }
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-background/40 px-3 py-2.5"
              >
                <Switch
                  checked={member.enabled}
                  onCheckedChange={(enabled) => replace(index, { ...member, enabled })}
                  aria-label={gt("Enable judge")}
                />
                <ProviderModelPicker
                  environmentId={environment?.environmentId ?? null}
                  activeInstanceId={
                    entry?.instanceId ??
                    member.providerInstanceId ??
                    ProviderInstanceId.make("unavailable")
                  }
                  model={member.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={modelOptions}
                  triggerAriaLabel={gt("Judge model")}
                  onInstanceModelChange={(providerInstanceId, model) =>
                    replace(index, {
                      id: member.id ?? newMessageId(),
                      enabled: member.enabled,
                      providerInstanceId,
                      model,
                    })
                  }
                />
                {entry ? (
                  <TraitsPicker
                    provider={entry.driverKind}
                    models={entry.models}
                    model={member.model}
                    modelOptions={member.options ?? []}
                    allowPromptInjectedEffort={false}
                    onModelOptionsChange={(options) =>
                      replace(index, { ...member, options: options ?? [] })
                    }
                  />
                ) : null}
                <div className="ml-auto flex shrink-0 items-center gap-0.5">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Move up")}
                    title={gt("Move up")}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Move down")}
                    title={gt("Move down")}
                    disabled={index === settings.judges.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt("Remove")}
                    title={gt("Remove")}
                    onClick={() => save(settings.judges.filter((_, i) => i !== index))}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              </div>
            );
          })}
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              save([...settings.judges, { ...DEFAULT_JUDGES[0]!, id: newMessageId() }])
            }
          >
            <T>Add judge</T>
          </Button>
        </fieldset>
      </div>
      <SettingsRow
        title={gt("Reviewer instructions")}
        description={gt(
          "All judges use this rubric. They only inspect files; the main agent fixes validated findings.",
        )}
        control={
          <Textarea
            disabled={disabled}
            value={settings.judgeInstructions}
            onChange={(event) => update({ judgeInstructions: event.target.value })}
            aria-label={gt("Reviewer instructions")}
            className="min-h-36 w-full sm:w-96"
          />
        }
      />
      <SettingsRow
        title={gt("Judge permissions")}
        description={gt(
          "Applies to the panel coordinator and every judge, never above the permissions of the thread that starts the panel. Auto and Full access skip approval prompts and rely on the instruction that judges only inspect and never edit. A provider without Auto uses Full access when that thread allows it.",
        )}
        control={
          <Select
            disabled={disabled}
            value={settings.judgeRuntimeMode}
            onValueChange={(value) => {
              if (value) update({ judgeRuntimeMode: value });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Judge permissions")}>
              <PermissionIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <SelectValue>{m(runtimeModeConfig[settings.judgeRuntimeMode].label)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {runtimeModeOptions.map((mode) => {
                const option = runtimeModeConfig[mode];
                const Icon = option.icon;
                return (
                  <SelectItem key={mode} value={mode} className="min-w-64">
                    <div className="grid gap-0.5">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                        {m(option.label)}
                      </span>
                      <span className="text-xs leading-4 text-muted-foreground">
                        {m(option.description)}
                      </span>
                    </div>
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt("Default review scope")}
        control={
          <Textarea
            disabled={disabled}
            value={settings.judgeDefaultScope}
            onChange={(event) => update({ judgeDefaultScope: event.target.value })}
            aria-label={gt("Default review scope")}
            className="w-full sm:w-96"
          />
        }
      />
    </SettingsSection>
  );
}
