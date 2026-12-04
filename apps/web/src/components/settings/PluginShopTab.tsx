import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  PluginManifest,
  PluginShopEntryState,
  PluginShopListInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import {
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { pluginCapabilityCopy, pluginCapabilityLabel } from "./pluginCapabilityCopy";
import { pluginInstallError } from "./pluginInstall.logic";
import { PluginConsentDialog } from "./PluginConsentDialog";
import { ProviderInstancesLayout } from "./ProviderInstancesLayout";

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${bytes} B`;

function PluginIcon({ state, large }: { readonly state: PluginShopEntryState; large?: boolean }) {
  const size = large ? "size-10" : "size-5";
  return state.entry.iconUrl ? (
    <img src={state.entry.iconUrl} alt="" className={`${size} shrink-0 rounded-md object-cover`} />
  ) : large ? (
    <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
      <PuzzleIcon className="size-5 text-muted-foreground" aria-hidden />
    </span>
  ) : (
    <PuzzleIcon className="size-4 text-foreground/80" aria-hidden />
  );
}

type RunResult = Awaited<ReturnType<ReturnType<typeof useShopCommands>["install"]>>;

function useShopCommands() {
  return {
    install: useAtomCommand(serverEnvironment.pluginsShopInstall, { reportFailure: false }),
    update: useAtomCommand(serverEnvironment.pluginsShopUpdate, { reportFailure: false }),
    uninstall: useAtomCommand(serverEnvironment.pluginsShopUninstall, { reportFailure: false }),
    consent: useAtomCommand(serverEnvironment.pluginsConsent, { reportFailure: false }),
    refresh: useAtomCommand(serverEnvironment.pluginsShopRefresh, { reportFailure: false }),
  };
}

export function PluginShopTab({
  environmentId,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly onChange?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(serverEnvironment.pluginsShopInstall.permissionAtom(environmentId));
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [installedOnly, setInstalledOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The entry being installed or updated, so its button can show that work is under way. */
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<PluginManifest | null>(null);
  const input: PluginShopListInput = {
    ...(search.trim() ? { search: search.trim() } : {}),
    ...(category ? { category } : {}),
    ...(installedOnly ? { installedOnly: true } : {}),
  };
  const shop = useEnvironmentQuery(
    allowed ? serverEnvironment.pluginsShopList({ environmentId, input }) : null,
  );
  const commands = useShopCommands();
  const fail = (cause: Cause.Cause<unknown>) =>
    setError(m(pluginInstallError(Cause.squash(cause))));
  const run = async (action: () => Promise<RunResult>) => {
    setBusy(true);
    setError(null);
    const result = await action();
    if (result._tag === "Failure") fail(result.cause);
    else {
      if (result.value.record.stagedVersion && result.value.manifest)
        setReview(result.value.manifest);
      shop.refresh();
      onChange?.();
    }
    setBusy(false);
    return result._tag === "Success";
  };
  const runOn = async (id: string, action: () => Promise<RunResult>) => {
    setWorkingId(id);
    await run(action);
    setWorkingId(null);
  };
  const refreshShop = async () => {
    setBusy(true);
    setError(null);
    const result = await commands.refresh({ environmentId, input: {} });
    if (result._tag === "Failure") fail(result.cause);
    shop.refresh();
    setBusy(false);
  };
  const entries = shop.data?.entries ?? [];
  // Keep the chosen plugin while it still matches the filters; otherwise show the first result.
  const selected = entries.find((state) => state.entry.id === selectedId) ?? entries[0] ?? null;

  const alerts = [
    shop.error ? (
      <p key="query" role="alert" className="text-sm text-destructive">
        {m(pluginInstallError(shop.failure ?? shop.error))}
      </p>
    ) : null,
    error ? (
      <p key="action" role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : null,
    shop.data?.error ? (
      <Alert key="catalog" variant="warning">
        <AlertDescription>
          <p>{m(pluginInstallError(shop.data.error))}</p>
          {shop.data.stale && shop.data.fetchedAt ? (
            <p>
              <T>
                Showing the catalog from <Var>{new Date(shop.data.fetchedAt).toLocaleString()}</Var>
                .
              </T>
            </p>
          ) : null}
        </AlertDescription>
      </Alert>
    ) : null,
    shop.data?.skippedEntries ? (
      <p key="skipped" role="status" className="text-xs text-muted-foreground">
        <T>
          <Var>{shop.data.skippedEntries}</Var> shop entries were skipped because they failed
          p0code's catalog checks.
        </T>
      </p>
    ) : null,
  ].filter((alert) => alert !== null);

  return (
    <>
      <ProviderInstancesLayout
        title={gt("Plugin shop")}
        titleAction={
          <SharedTooltipTrigger
            label={gt("Refresh the shop")}
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Refresh the shop")}
                disabled={busy || !allowed}
                onClick={() => void refreshShop()}
              >
                <RefreshCwIcon />
              </Button>
            }
          />
        }
        toolbar={
          <div className="space-y-2 px-3 sm:px-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-48 flex-1">
                <Input
                  size="sm"
                  aria-label={gt("Search the shop")}
                  placeholder={gt("Search plugins")}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              <Select
                items={[
                  { value: "all", label: gt("All categories") },
                  ...(shop.data?.categories ?? []).map((item) => ({ value: item, label: item })),
                ]}
                value={category ?? "all"}
                onValueChange={(value) =>
                  setCategory(value === null || value === "all" ? null : value)
                }
              >
                <SelectTrigger size="sm" className="w-44" aria-label={gt("Category")}>
                  <SelectValue placeholder={gt("All categories")} />
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  <SelectItem value="all">{gt("All categories")}</SelectItem>
                  {(shop.data?.categories ?? []).map((item) => (
                    <SelectItem key={item} value={item}>
                      {item}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button
                size="sm"
                variant={installedOnly ? "default" : "outline"}
                aria-pressed={installedOnly}
                onClick={() => setInstalledOnly((value) => !value)}
              >
                <T>Installed only</T>
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Shop plugins are not audited. p0code checks every download and asks before any
                plugin code runs.
              </T>
            </p>
          </div>
        }
        banner={alerts.length > 0 ? <div className="space-y-2 px-3 sm:px-4">{alerts}</div> : null}
        groups={[
          {
            id: "plugins",
            rows: entries.map((state) => ({
              id: state.entry.id,
              icon: <PluginIcon state={state} />,
              name: state.entry.name,
              version: state.selectedVersion ? `v${state.selectedVersion.version}` : null,
              status: state.updateAvailable
                ? gt("Update available")
                : !state.compatible
                  ? gt("Not compatible with this p0code version")
                  : state.entry.description,
              ...(state.updateAvailable ? { statusTone: "warning" as const } : {}),
              dimmed: !state.compatible,
              ariaLabel: state.installed
                ? gt("{name}, installed", { name: state.entry.name })
                : state.entry.name,
              ...(state.installed
                ? {
                    trailing: (
                      <span className="pointer-events-none text-success">
                        <CheckIcon className="size-4" aria-hidden />
                        <span className="sr-only">{gt("Installed")}</span>
                      </span>
                    ),
                  }
                : {}),
            })),
          },
        ]}
        selectedId={selected?.entry.id ?? null}
        onSelect={setSelectedId}
        listLabel={gt("Shop plugins")}
        detailLabel={gt("Plugin details")}
        detail={
          selected ? (
            <ShopEntryDetail
              key={selected.entry.id}
              state={selected}
              disabled={busy || !allowed}
              working={workingId === selected.entry.id}
              onInstall={() =>
                void runOn(selected.entry.id, () =>
                  commands.install({ environmentId, input: { id: selected.entry.id } }),
                )
              }
              onUpdate={() =>
                void runOn(selected.entry.id, () =>
                  commands.update({ environmentId, input: { id: selected.entry.id } }),
                )
              }
              onUninstall={(purgeData) =>
                run(() =>
                  commands.uninstall({
                    environmentId,
                    input: { id: selected.entry.id, purgeData },
                  }),
                )
              }
            />
          ) : (
            <p role="status" className="px-4 text-sm text-muted-foreground sm:px-5">
              {shop.isPending && !shop.data ? (
                <T>Loading the shop…</T>
              ) : (
                <T>No plugins match these filters.</T>
              )}
            </p>
          )
        }
      />
      <PluginConsentDialog
        manifest={review}
        open={review !== null}
        busy={busy}
        allowed={allowed}
        error={error}
        onKeepStaged={() => {
          if (!busy) setReview(null);
        }}
        onConfirm={() => {
          if (!review) return;
          void run(() =>
            commands.consent({
              environmentId,
              input: {
                id: review.id,
                version: review.version,
                capabilities: review.capabilities,
              },
            }),
          ).then((ok) => {
            if (ok) setReview(null);
          });
        }}
      />
    </>
  );
}

function ShopEntryDetail({
  state,
  disabled,
  working,
  onInstall,
  onUpdate,
  onUninstall,
}: {
  readonly state: PluginShopEntryState;
  readonly disabled: boolean;
  readonly working: boolean;
  readonly onInstall: () => void;
  readonly onUpdate: () => void;
  readonly onUninstall: (purgeData: boolean) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [purging, setPurging] = useState(false);
  const { entry, selectedVersion } = state;
  const meta = [
    entry.author.name,
    selectedVersion ? `v${selectedVersion.version}` : null,
    selectedVersion ? formatBytes(selectedVersion.sizeBytes) : null,
    entry.license,
  ].filter((part) => part !== null);
  const capabilities = selectedVersion?.capabilities ?? [];

  return (
    <div className="space-y-6 px-4 sm:px-5">
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <PluginIcon state={state} large />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h3 className="text-base font-semibold [overflow-wrap:anywhere]">{entry.name}</h3>
              {entry.verified ? (
                <SharedTooltipTrigger
                  label={gt("Verified: the repository is owned by p0code")}
                  render={
                    <span
                      role="img"
                      aria-label={gt("Verified: the repository is owned by p0code")}
                      className="inline-flex shrink-0 text-muted-foreground"
                    >
                      <ShieldCheckIcon className="size-4" aria-hidden />
                    </span>
                  }
                />
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {meta.join(" · ")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {state.installed && !state.updateAvailable ? (
            <Button size="sm" disabled aria-label={gt("{name} is installed", { name: entry.name })}>
              <CheckIcon />
              <T>Installed</T>
            </Button>
          ) : state.installed ? (
            <Button
              size="sm"
              disabled={disabled || selectedVersion === null}
              aria-label={gt("Update {name}", { name: entry.name })}
              onClick={onUpdate}
            >
              {working ? <Spinner /> : null}
              <T>Update</T>
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={disabled || selectedVersion === null}
              aria-label={gt("Install {name}", { name: entry.name })}
              onClick={onInstall}
            >
              {working ? <Spinner /> : null}
              <T>Install</T>
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            render={<a href={entry.repoUrl} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon />
            <T>Source repository</T>
          </Button>
          {state.installed ? (
            <Button
              size="sm"
              variant="ghost-destructive"
              disabled={disabled}
              onClick={() => setConfirmRemove(true)}
            >
              <T>Uninstall</T>
            </Button>
          ) : null}
        </div>

        {state.installedVersion ? (
          <p className="text-xs text-muted-foreground">
            {state.updateAvailable && selectedVersion
              ? gt("Version {installed} is installed. Version {latest} is available.", {
                  installed: state.installedVersion,
                  latest: selectedVersion.version,
                })
              : gt("Version {installed} is installed.", { installed: state.installedVersion })}
          </p>
        ) : null}
        {!state.compatible ? (
          <p className="text-xs text-muted-foreground">
            <T>
              No release of this plugin works with this p0code version. Update p0code or ask the
              author for a compatible release.
            </T>
          </p>
        ) : null}

        {confirmRemove ? (
          <div className="space-y-2 rounded-lg border border-destructive/40 p-3">
            <p className="text-sm">
              <T>
                Remove this plugin? Its code is deleted; data and secrets stay unless you purge
                them.
              </T>
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={purging}
                onChange={(event) => setPurging(event.target.checked)}
              />
              <T>Also permanently delete plugin data and secrets</T>
            </label>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setConfirmRemove(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={disabled}
                onClick={() =>
                  void onUninstall(purging).then((ok) => {
                    if (ok) setConfirmRemove(false);
                  })
                }
              >
                <T>Remove</T>
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      <p className="text-sm whitespace-pre-line">{entry.longDescription ?? entry.description}</p>

      {entry.screenshotUrls.length > 0 ? (
        <div className="grid gap-2 sm:grid-cols-2">
          {entry.screenshotUrls.map((url) => (
            <img
              key={url}
              src={url}
              alt={gt("Screenshot of {name}", { name: entry.name })}
              className="aspect-video w-full rounded-lg border object-cover"
            />
          ))}
        </div>
      ) : null}

      <section className="space-y-2">
        <h4 className="text-sm font-medium">
          <T>Permissions</T>
        </h4>
        {capabilities.length > 0 ? (
          <ul className="space-y-3 text-sm">
            {capabilities.map((capability) => (
              <li key={capability}>
                <p className="font-medium">{m(pluginCapabilityLabel[capability])}</p>
                <p className="text-muted-foreground">{m(pluginCapabilityCopy[capability])}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>This plugin asks for no special permissions.</T>
          </p>
        )}
      </section>

      {entry.versions.length > 1 ? (
        <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1 text-sm font-medium">
            <ChevronRightIcon className="size-4 transition-transform group-data-[panel-open]:rotate-90" />
            <T>Version history</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul className="space-y-1 pt-2 text-xs text-muted-foreground">
              {entry.versions.map((version) => (
                <li key={version.version}>
                  v{version.version} · {formatBytes(version.sizeBytes)} ·{" "}
                  {new Date(version.publishedAt).toLocaleDateString()}
                  {version.version === entry.latestVersion ? ` · ${gt("latest")}` : ""}
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </div>
  );
}
