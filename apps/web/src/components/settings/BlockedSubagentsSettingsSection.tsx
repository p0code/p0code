import type { BlockedSubagentModel, ServerSettings } from "@t3tools/contracts";
import { isBlockedForSubagents, openCodeModelSource } from "@t3tools/shared/serverSettings";
import { BanIcon, ChevronRightIcon, PlusIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getDisplayModelName } from "../chat/providerIconUtils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Checkbox } from "../ui/checkbox";
import { Switch } from "../ui/switch";
import { SettingsSection } from "./settingsLayout";

type SourceRule = ServerSettings["blockedOpenCodeSources"][number];
type Exception = SourceRule["exceptions"][number];

function SourceRow({
  source,
  rule,
  options,
  settings,
  save,
}: {
  source: string;
  rule: SourceRule | undefined;
  options: ReadonlyMap<string, Exception & { account: string }>;
  settings: Pick<ServerSettings, "blockedSubagentModels">;
  save: (rule: SourceRule | null) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const name = source === "openrouter" ? "OpenRouter" : source;
  const allowed = new Set(rule?.exceptions.map(exceptionKey));
  const rows = new Map(options);
  for (const item of rule?.exceptions ?? []) {
    const key = exceptionKey(item);
    if (!rows.has(key)) rows.set(key, { ...item, account: item.providerInstanceId });
  }
  const filtered = Array.from(rows).filter(([, item]) =>
    (item.account + " " + item.model).toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <div className="space-y-2 rounded-lg border border-border/70 bg-background/40 p-2.5">
      <label className="flex cursor-pointer items-center justify-between gap-2 text-sm">
        <span className="min-w-0 break-all">{name}</span>
        <Switch
          checked={!!rule}
          aria-label={gt`Block ${{ name }} across OpenCode accounts`}
          onCheckedChange={(checked) => {
            setSearch("");
            save(checked ? { source, exceptions: [] } : null);
          }}
        />
      </label>
      {rule ? (
        <Collapsible>
          <CollapsibleTrigger className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
            <ChevronRightIcon className="size-3.5 in-aria-expanded:rotate-90" />
            <T>Allowed exceptions</T>
            <Badge variant="secondary" size="sm">
              {allowed.size}
            </Badge>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="space-y-2 pt-2">
              <p className="text-xs text-muted-foreground">
                <T>
                  Check a model to allow it on that account. Separate account and model blocks still
                  apply.
                </T>
              </p>
              <Input
                aria-label={gt`Search ${{ name }} models`}
                placeholder={gt`Search by account or model`}
                value={search}
                onChange={(event) => setSearch(event.currentTarget.value)}
              />
              <div className="max-h-64 divide-y divide-border/50 overflow-y-auto">
                {filtered.length === 0 ? (
                  <p className="py-2 text-xs text-muted-foreground">
                    <T>No matching models.</T>
                  </p>
                ) : null}
                {filtered.map(([key, { providerInstanceId, model, account }]) => {
                  const explicit = isBlockedForSubagents(settings, providerInstanceId, model);
                  return (
                    <label
                      key={key}
                      className="flex cursor-pointer items-center gap-2 py-2 text-xs"
                    >
                      <Checkbox
                        checked={allowed.has(key)}
                        disabled={explicit && !allowed.has(key)}
                        onCheckedChange={(checked) =>
                          save({
                            ...rule,
                            exceptions: checked
                              ? [...rule.exceptions, { providerInstanceId, model }]
                              : rule.exceptions.filter((item) => exceptionKey(item) !== key),
                          })
                        }
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block break-all">{model}</span>
                        <span className="text-muted-foreground">{account}</span>
                      </span>
                      {explicit ? (
                        <Badge variant="error" size="sm">
                          <T>Already blocked</T>
                        </Badge>
                      ) : !options.has(key) ? (
                        <Badge variant="warning" size="sm">
                          <T>Not in catalog</T>
                        </Badge>
                      ) : null}
                    </label>
                  );
                })}
              </div>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </div>
  );
}
const exceptionKey = ({ providerInstanceId, model }: Exception) =>
  JSON.stringify([providerInstanceId, model]);

const isSame = (left: BlockedSubagentModel, right: BlockedSubagentModel) =>
  left.providerInstanceId === right.providerInstanceId && left.model === right.model;

function AccountIcon({ entry }: { entry: ProviderInstanceEntry | undefined }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background/60">
      {entry ? (
        <ProviderInstanceIcon
          driverKind={entry.driverKind}
          displayName={entry.displayName}
          accentColor={entry.accentColor}
          acpRegistryAgentId={entry.acpRegistryAgentId}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          className="size-4"
          iconClassName="size-4"
        />
      ) : (
        <BanIcon aria-hidden className="size-4 text-muted-foreground" />
      )}
    </span>
  );
}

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
  const rules = settings.blockedOpenCodeSources ?? [];
  const sources = new Map<string, Map<string, Exception & { account: string }>>();
  sources.set("openrouter", new Map());
  for (const rule of rules) sources.set(rule.source, new Map());
  for (const entry of entries) {
    if (entry.driverKind !== "opencode") continue;
    for (const { slug } of [...entry.models, ...(modelOptions.get(entry.instanceId) ?? [])]) {
      const source = openCodeModelSource(slug);
      if (!source) continue;
      const models = sources.get(source) ?? new Map<string, Exception & { account: string }>();
      const item = {
        providerInstanceId: entry.instanceId,
        model: slug,
        account:
          entry.displayName === entry.instanceId
            ? entry.displayName
            : entry.displayName + " · " + entry.instanceId,
      };
      models.set(exceptionKey(item), item);
      sources.set(source, models);
    }
  }
  const save = (next: ReadonlyArray<BlockedSubagentModel>) =>
    update({ blockedSubagentModels: next });
  const toggle = (entry: BlockedSubagentModel) =>
    save(
      blocked.some((other) => isSame(other, entry))
        ? blocked.filter((other) => !isSame(other, entry))
        : [...blocked, entry],
    );
  const enabledEntries = entries.filter((entry) => entry.enabled);
  const disabledEntries = entries.filter((entry) => !entry.enabled);
  const [showDisabled, setShowDisabled] = useState(false);
  const firstEntry = entries[0];

  const accountSwitch = (entry: ProviderInstanceEntry) => {
    const checked = isBlockedForSubagents(settings, entry.instanceId);
    return (
      <label
        key={entry.instanceId}
        className={cn(
          "flex min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-sm transition-colors",
          checked
            ? "border-destructive/40 bg-destructive/5"
            : "border-border/70 bg-background/40 hover:bg-accent/40",
        )}
      >
        <AccountIcon entry={entry} />
        <span className="min-w-0 flex-1 truncate">{entry.displayName}</span>
        <Switch
          checked={checked}
          onCheckedChange={() => toggle({ providerInstanceId: entry.instanceId })}
          aria-label={gt`Block ${{ name: entry.displayName }} for subagents`}
        />
      </label>
    );
  };

  return (
    <SettingsSection id="blocked-subagents" title={gt`Blocked for subagents`}>
      <fieldset disabled={disabled} className="min-w-0 space-y-3 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-64 space-y-1">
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
          </div>
          {firstEntry ? (
            <ProviderModelPicker
              environmentId={environment?.environmentId ?? null}
              activeInstanceId={firstEntry.instanceId}
              model=""
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              popupAlign="end"
              triggerLabel={gt`Block a model`}
              triggerIcon={<PlusIcon aria-hidden className="size-4" />}
              triggerClassName="border-input bg-popover text-foreground shadow-xs/5 dark:bg-input/32"
              getModelDisabledReason={(providerInstanceId, model) =>
                isBlockedForSubagents(
                  settings,
                  providerInstanceId,
                  model,
                  entries.find((entry) => entry.instanceId === providerInstanceId)?.driverKind,
                )
                  ? gt`Already blocked`
                  : null
              }
              onInstanceModelChange={(providerInstanceId, model) => {
                const entry = { providerInstanceId, model };
                if (!blocked.some((other) => isSame(other, entry))) save([...blocked, entry]);
              }}
            />
          ) : null}
        </div>
        {blocked.length === 0 && rules.length > 0 ? null : blocked.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
            <T>Nothing blocked. Agents can use any account or model.</T>
          </p>
        ) : (
          <ul className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/70 bg-background/40">
            {blocked.map((item) => {
              const entry = entries.find((other) => other.instanceId === item.providerInstanceId);
              const accountName = entry?.displayName ?? item.providerInstanceId;
              const option =
                item.model === undefined
                  ? undefined
                  : modelOptions.get(item.providerInstanceId)?.find((o) => o.slug === item.model);
              const title =
                item.model === undefined
                  ? accountName
                  : option
                    ? getDisplayModelName(option)
                    : item.model;
              const detail =
                item.model === undefined
                  ? gt`All models`
                  : [accountName, option?.subProvider].filter(Boolean).join(" · ");
              const label = item.model === undefined ? title : `${title} · ${accountName}`;
              return (
                <li
                  key={`${item.providerInstanceId}:${item.model ?? ""}`}
                  className="flex items-center gap-2.5 px-2.5 py-2"
                >
                  <AccountIcon entry={entry} />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn("truncate text-sm", !option && item.model && "font-mono")}
                      >
                        {title}
                      </span>
                      {item.model === undefined ? (
                        <Badge variant="error" size="sm">
                          <T context="badge on a block that covers every model of an account">
                            Whole account
                          </T>
                        </Badge>
                      ) : option ? (
                        <Badge variant="outline" size="sm">
                          <T context="badge on a block that covers one model">Model</T>
                        </Badge>
                      ) : (
                        <Badge variant="warning" size="sm">
                          <T context="badge on a blocked model the catalog no longer lists">
                            Not in catalog
                          </T>
                        </Badge>
                      )}
                    </div>
                    <p className="truncate text-xs text-muted-foreground">{detail}</p>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost-destructive"
                    aria-label={gt`Unblock ${{ label }}`}
                    onClick={() => toggle(item)}
                  >
                    <XIcon />
                    <T>Unblock</T>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
      <fieldset disabled={disabled} className="min-w-0 space-y-2 px-3 py-3 sm:px-4">
        <h3 className="text-sm font-medium">
          <T>Block OpenCode sources</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>
            Block every model from a source across all OpenCode accounts in this environment,
            including future models and accounts. Turning a block off clears its exceptions.
          </T>
        </p>
        {Array.from(sources, ([source, options]) => (
          <SourceRow
            key={JSON.stringify([environment?.environmentId, source])}
            source={source}
            options={options}
            settings={settings}
            rule={rules.find((rule) => rule.source === source)}
            save={(next) => {
              const others = rules.filter((rule) => rule.source !== source);
              update({ blockedOpenCodeSources: next ? [...others, next] : others });
            }}
          />
        ))}
      </fieldset>
      <fieldset disabled={disabled} className="min-w-0 space-y-2.5 px-3 py-3 sm:px-4">
        <div className="space-y-0.5">
          <h3 className="text-sm font-medium">
            <T>Block whole accounts</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>Switch an account on to block all of its models for subagents.</T>
          </p>
        </div>
        {enabledEntries.length > 0 ? (
          <div className="grid gap-2 sm:grid-cols-2">{enabledEntries.map(accountSwitch)}</div>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>No enabled accounts.</T>
          </p>
        )}
        {disabledEntries.length > 0 ? (
          <Collapsible open={showDisabled} onOpenChange={setShowDisabled}>
            <CollapsibleTrigger className="flex min-h-7 items-center gap-1.5 rounded-md text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                  showDisabled && "rotate-90",
                )}
              />
              {showDisabled ? <T>Hide disabled accounts</T> : <T>Show disabled accounts</T>}
              <Badge variant="secondary" size="sm">
                {disabledEntries.length}
              </Badge>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="grid gap-2 pt-1.5 sm:grid-cols-2">
                {disabledEntries.map(accountSwitch)}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        ) : null}
      </fieldset>
    </SettingsSection>
  );
}
