import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type {
  EnvironmentId,
  PluginInfo,
  PluginInstallRecord,
  PluginManifest,
  PluginShopEntryState,
  PluginShopListInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import {
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshCwIcon,
  RocketIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import { deployEnvironment } from "../../state/deploy";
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
import { pluginInstallError } from "./pluginInstall.logic";
import { PluginConsentDialog } from "./PluginConsentDialog";
import { MultiRegionSetup } from "./MultiRegionSetup";
import { PluginEnableDialog } from "./PluginEnableDialog";
import {
  bundledStatus,
  TestVmGuide,
  PluginConfigureButton,
  PluginMessage,
  PluginPermissionList,
  PluginStatusLabel,
} from "./PluginRow";
import {
  PluginSourceDialog,
  usePluginSourceText,
  type PluginSourceMode,
} from "./PluginSourceDialog";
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

/** Row ids for bundled plugins, kept apart from shop entry ids. */
const BUNDLED_ROW_PREFIX = "bundled:";
/** Bundled deploy plugins whose account needs no sign-in, so Set up links it too. */
const LINKS_ON_SETUP: ReadonlySet<string> = new Set(["docker"]);

const isDeployPlugin = (plugin: PluginInfo) =>
  plugin.manifest.capabilities.includes("deploy:provider");

/** Included plugins are available in the shop even when the catalog is offline. */
function matchingBundledPlugins(
  plugins: ReadonlyArray<PluginInfo>,
  filters: { readonly search: string; readonly category: string | null },
): ReadonlyArray<PluginInfo> {
  // Catalog categories describe shop entries only.
  if (filters.category !== null) return [];
  const search = filters.search.trim().toLowerCase();
  return plugins.filter(
    (plugin) =>
      plugin.origin === "bundled" &&
      (search === "" ||
        [plugin.manifest.id, plugin.manifest.name, plugin.manifest.description].some((text) =>
          text.toLowerCase().includes(search),
        )),
  );
}

const errorText = (cause: Cause.Cause<unknown>, fallback: string) => {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message ? error.message : fallback;
};

function useShopCommands() {
  return {
    setEnabled: useAtomCommand(serverEnvironment.pluginsSetEnabled, { reportFailure: false }),
    link: useAtomCommand(deployEnvironment.link, { reportFailure: false }),
    install: useAtomCommand(serverEnvironment.pluginsShopInstall, { reportFailure: false }),
    installLocal: useAtomCommand(serverEnvironment.pluginsInstall, { reportFailure: false }),
    update: useAtomCommand(serverEnvironment.pluginsShopUpdate, { reportFailure: false }),
    uninstall: useAtomCommand(serverEnvironment.pluginsShopUninstall, { reportFailure: false }),
    consent: useAtomCommand(serverEnvironment.pluginsConsent, { reportFailure: false }),
    refresh: useAtomCommand(serverEnvironment.pluginsShopRefresh, { reportFailure: false }),
  };
}

export function PluginShopTab({
  environmentId,
  nativeTarget = null,
  onChange,
  onManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly nativeTarget?: string | null;
  readonly onChange?: () => void;
  /** Shows the plugin's row under Installed. */
  readonly onManage: (pluginId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const allowed = useAtomValue(serverEnvironment.pluginsShopInstall.permissionAtom(environmentId));
  const canInstallLocal = useAtomValue(
    serverEnvironment.pluginsInstall.permissionAtom(environmentId),
  );
  const canConsent = useAtomValue(serverEnvironment.pluginsConsent.permissionAtom(environmentId));
  const canSetUp = useAtomValue(serverEnvironment.pluginsSetEnabled.permissionAtom(environmentId));
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [addMode, setAddMode] = useState<PluginSourceMode>("closed");
  const [localSource, setLocalSource] = useState("");
  const [busy, setBusy] = useState(false);
  /** The entry being installed or updated, so its button can show that work is under way. */
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<{
    readonly manifest: PluginManifest;
    readonly source?: string | undefined;
  } | null>(null);
  const sourceText = usePluginSourceText();
  const dialogOpen = addMode !== "closed" || review !== null;
  const input: PluginShopListInput = {
    ...(search.trim() ? { search: search.trim() } : {}),
    ...(category ? { category } : {}),
  };
  const shop = useEnvironmentQuery(
    allowed ? serverEnvironment.pluginsShopList({ environmentId, input }) : null,
  );
  const installedPlugins = useEnvironmentQuery(
    serverEnvironment.plugins({ environmentId, input: {} }),
  );
  const installations = useEnvironmentQuery(
    canInstallLocal ? serverEnvironment.pluginsInstalledList({ environmentId, input: {} }) : null,
  );
  const [enabling, setEnabling] = useState<PluginInfo | null>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const commands = useShopCommands();
  const refreshInstalled = () => {
    installedPlugins.refresh();
    installations.refresh();
    onChange?.();
  };
  const fail = (cause: Cause.Cause<unknown>) =>
    setError(m(pluginInstallError(Cause.squash(cause))));
  const run = async (action: () => Promise<RunResult>) => {
    setBusy(true);
    setError(null);
    const result = await action();
    if (result._tag === "Failure") fail(result.cause);
    else {
      if (result.value.record.stagedVersion && result.value.manifest) {
        const source = Array.isArray(result.value.record.versions)
          ? sourceText(result.value.record, result.value.manifest.version)
          : undefined;
        setReview({ manifest: result.value.manifest, source });
      }
      shop.refresh();
      refreshInstalled();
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
  const setPluginEnabled = async (pluginId: string, enabled: boolean) => {
    setWorkingId(pluginId);
    setBusy(true);
    setError(null);
    const result = await commands.setEnabled({ environmentId, input: { pluginId, enabled } });
    if (result._tag === "Failure") fail(result.cause);
    refreshInstalled();
    setBusy(false);
    setWorkingId(null);
  };
  const select = (id: string) => {
    setSelectedId(id);
    // Stacked on a narrow page, the details sit below the whole list, often off screen.
    const detail = layoutRef.current?.querySelector("[data-provider-detail]");
    const list = layoutRef.current?.querySelector("[role=listbox]");
    if (detail && list && detail.getBoundingClientRect().top >= list.getBoundingClientRect().bottom)
      detail.scrollIntoView({ block: "start" });
  };
  const setUpBundled = async (plugin: PluginInfo) => {
    const pluginId = plugin.manifest.id;
    setWorkingId(BUNDLED_ROW_PREFIX + pluginId);
    setBusy(true);
    setError(null);
    const done = (message: string | null) => {
      setError(message);
      setBusy(false);
      setWorkingId(null);
      refreshInstalled();
    };
    if (plugin.state !== "running") {
      const enabled = await commands.setEnabled({
        environmentId,
        input: { pluginId, enabled: true },
      });
      if (enabled._tag === "Failure")
        return done(m(pluginInstallError(Cause.squash(enabled.cause))));
      const started = enabled.value.plugins.find((info) => info.manifest.id === pluginId);
      if (started?.state === "failed") return done(m(pluginInstallError(started.message)));
    }
    if (LINKS_ON_SETUP.has(pluginId)) {
      // The server keeps one account for these, so setting up again reuses it.
      const linked = await commands.link({ environmentId, input: { pluginId } });
      if (linked._tag === "Failure")
        return done(errorText(linked.cause, gt`Could not link ${{ name: plugin.manifest.name }}.`));
    }
    done(null);
    void navigate({ to: "/settings/deploy", search: { environmentId } });
  };
  const plugins = installedPlugins.data?.plugins ?? installations.data?.snapshot.plugins ?? [];
  const bundled = matchingBundledPlugins(plugins, {
    search,
    category,
  });
  // A catalog search can match a tag or category that the bundled description lacks.
  const bundledIds = new Set(
    plugins.filter((plugin) => plugin.origin === "bundled").map((plugin) => plugin.manifest.id),
  );
  const entries = (shop.data?.entries ?? []).filter((state) => !bundledIds.has(state.entry.id));
  // Keep the chosen plugin while it still matches the filters; otherwise show the first result.
  const selectedBundled = bundled.find(
    (plugin) => BUNDLED_ROW_PREFIX + plugin.manifest.id === selectedId,
  );
  const selectedEntry = entries.find((state) => state.entry.id === selectedId);
  // Rows show bundled plugins first, so the fallback is the first bundled one.
  const shownBundled =
    selectedBundled ?? (selectedEntry === undefined ? bundled[0] : undefined) ?? null;
  const selected = shownBundled === null ? (selectedEntry ?? entries[0] ?? null) : null;

  const runtime = new Map(
    plugins
      .filter((plugin) => plugin.origin === "installed")
      .map((plugin) => [plugin.manifest.id, plugin]),
  );
  const selectedRecord = installations.data?.installations.find(
    (record) => record.id === selected?.entry.id,
  );
  const staged = selectedRecord?.stagedVersion
    ? installations.data?.stagedManifests.find((manifest) => manifest.id === selectedRecord.id)
    : undefined;
  const filtered = search.trim() !== "" || category !== null;
  const categories = shop.data?.categories ?? [];

  const alerts = [
    shop.error ? (
      <p key="query" role="alert" className="text-sm text-destructive">
        {m(pluginInstallError(shop.failure ?? shop.error))}
      </p>
    ) : null,
    error && !dialogOpen ? (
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
    <div ref={layoutRef}>
      <ProviderInstancesLayout
        title={gt`Plugin shop`}
        titleAction={
          <SharedTooltipTrigger
            label={gt`Refresh the shop`}
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Refresh the shop`}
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
                  aria-label={gt`Search the shop`}
                  placeholder={gt`Search plugins`}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              {categories.length > 1 || category !== null ? (
                <Select
                  items={[
                    { value: "all", label: gt`All categories` },
                    ...categories.map((item) => ({ value: item, label: item })),
                  ]}
                  value={category ?? "all"}
                  onValueChange={(value) =>
                    setCategory(value === null || value === "all" ? null : value)
                  }
                >
                  <SelectTrigger size="sm" className="w-44" aria-label={gt`Category`}>
                    <SelectValue placeholder={gt`All categories`} />
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    <SelectItem value="all">{gt`All categories`}</SelectItem>
                    {categories.map((item) => (
                      <SelectItem key={item} value={item}>
                        {item}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={!canInstallLocal || busy}
                onClick={() => {
                  setError(null);
                  setLocalSource("");
                  setAddMode("local");
                }}
              >
                <PlusIcon aria-hidden />
                <T>Add local plugin</T>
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
          ...(bundled.length > 0
            ? [
                {
                  id: "bundled",
                  label: gt`Included with p0code`,
                  rows: bundled.map((plugin) => ({
                    id: BUNDLED_ROW_PREFIX + plugin.manifest.id,
                    icon: isDeployPlugin(plugin) ? (
                      <RocketIcon className="size-4 text-foreground/80" aria-hidden />
                    ) : (
                      <PuzzleIcon className="size-4 text-foreground/80" aria-hidden />
                    ),
                    name: plugin.manifest.name,
                    version: `v${plugin.manifest.version}`,
                    status:
                      plugin.state === "disabled" ? (
                        plugin.manifest.description
                      ) : (
                        <PluginStatusLabel status={bundledStatus(plugin)} />
                      ),
                    ariaLabel: gt`${{ name: plugin.manifest.name }}, included with p0code`,
                  })),
                },
              ]
            : []),
          {
            id: "plugins",
            ...(bundled.length > 0 ? { label: gt`Shop` } : {}),
            rows: entries.map((state) => {
              const plugin = runtime.get(state.entry.id);
              return {
                id: state.entry.id,
                icon: <PluginIcon state={state} />,
                name: state.entry.name,
                version: state.selectedVersion ? `v${state.selectedVersion.version}` : null,
                status: state.updateAvailable ? (
                  gt`Update available`
                ) : !state.compatible ? (
                  gt`Not compatible with this p0code version`
                ) : plugin ? (
                  <PluginStatusLabel status={plugin.state} />
                ) : (
                  state.entry.description
                ),
                ...(state.updateAvailable ? { statusTone: "warning" as const } : {}),
                dimmed: !state.compatible,
                ariaLabel: state.installed
                  ? gt`${{ name: state.entry.name }}, installed`
                  : state.entry.name,
                ...(state.installed
                  ? {
                      trailing: (
                        <span className="pointer-events-none text-success">
                          <CheckIcon className="size-4" aria-hidden />
                          <span className="sr-only">{gt`Installed`}</span>
                        </span>
                      ),
                    }
                  : {}),
              };
            }),
          },
        ]}
        selectedId={
          shownBundled
            ? BUNDLED_ROW_PREFIX + shownBundled.manifest.id
            : (selected?.entry.id ?? null)
        }
        onSelect={select}
        listLabel={gt`Shop plugins`}
        detailLabel={gt`Plugin details`}
        detail={
          shownBundled ? (
            <BundledPluginDetail
              key={shownBundled.manifest.id}
              plugin={shownBundled}
              disabled={busy || !canSetUp}
              working={workingId === BUNDLED_ROW_PREFIX + shownBundled.manifest.id}
              onSetUp={() => void setUpBundled(shownBundled)}
              onTurnOn={() => setEnabling(shownBundled)}
              onTurnOff={() => void setPluginEnabled(shownBundled.manifest.id, false)}
              configure={
                <PluginConfigureButton
                  environmentId={environmentId}
                  plugin={shownBundled}
                  onOpenRow={() => onManage(shownBundled.manifest.id)}
                />
              }
            />
          ) : selected ? (
            <ShopEntryDetail
              key={selected.entry.id}
              state={selected}
              plugin={runtime.get(selected.entry.id)}
              record={selectedRecord}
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
              onReview={
                staged && selectedRecord
                  ? () => {
                      setError(null);
                      setReview({
                        manifest: staged,
                        source: sourceText(selectedRecord, staged.version),
                      });
                    }
                  : undefined
              }
              onSetEnabled={(enabled) => void setPluginEnabled(selected.entry.id, enabled)}
              onManage={() => onManage(selected.entry.id)}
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
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5">
              <p role="status" className="text-sm text-muted-foreground">
                {shop.isPending && !shop.data ? (
                  <T>Loading the shop…</T>
                ) : (shop.error || shop.data?.error) && !filtered ? (
                  <T>The plugin shop catalog is unavailable. You can still add a local plugin.</T>
                ) : (
                  <T>No plugins match these filters.</T>
                )}
              </p>
              {filtered ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSearch("");
                    setCategory(null);
                  }}
                >
                  <T>Clear filters</T>
                </Button>
              ) : null}
            </div>
          )
        }
      />
      <PluginSourceDialog
        environmentId={environmentId}
        nativeTarget={nativeTarget}
        mode={addMode}
        onModeChange={(next) => {
          setAddMode(next);
          if (next === "closed") setError(null);
        }}
        source={localSource}
        onSourceChange={setLocalSource}
        allowed={canInstallLocal}
        busy={busy}
        error={error}
        onError={setError}
        onSubmit={(installInput) =>
          run(() => commands.installLocal({ environmentId, input: installInput }))
        }
      />
      <PluginConsentDialog
        manifest={review?.manifest ?? null}
        source={review?.source}
        open={review !== null}
        busy={busy}
        allowed={canConsent}
        error={error}
        onKeepStaged={() => {
          if (!busy) {
            setReview(null);
            setError(null);
          }
        }}
        onConfirm={() => {
          if (!review) return;
          void run(() =>
            commands.consent({
              environmentId,
              input: {
                id: review.manifest.id,
                version: review.manifest.version,
                capabilities: review.manifest.capabilities,
              },
            }),
          ).then((ok) => {
            if (ok) setReview(null);
          });
        }}
      />
      <PluginEnableDialog
        environmentId={environmentId}
        plugin={enabling}
        onClose={() => setEnabling(null)}
        onEnabled={refreshInstalled}
      />
    </div>
  );
}

function BundledPluginDetail({
  plugin,
  disabled,
  working,
  onSetUp,
  onTurnOn,
  onTurnOff,
  configure,
}: {
  readonly plugin: PluginInfo;
  readonly disabled: boolean;
  readonly working: boolean;
  readonly onSetUp: () => void;
  readonly onTurnOn: () => void;
  readonly onTurnOff: () => void;
  readonly configure: ReactNode;
}) {
  const gt = useGT();
  const { manifest } = plugin;
  const deploy = isDeployPlugin(plugin);
  const needsSetup = bundledStatus(plugin) === "setup";
  const Icon = deploy ? RocketIcon : PuzzleIcon;
  return (
    <div className="space-y-6 px-4 sm:px-5">
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
            <Icon className="size-5 text-muted-foreground" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold [overflow-wrap:anywhere]">{manifest.name}</h3>
            <p className="text-xs text-muted-foreground">
              {gt`Included with p0code · v${{ version: manifest.version }}`}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {deploy || needsSetup ? (
            <Button
              size="sm"
              disabled={disabled}
              aria-label={gt`Set up ${{ name: manifest.name }}`}
              onClick={deploy ? onSetUp : onTurnOn}
            >
              {working ? <Spinner /> : null}
              <T>Set up</T>
            </Button>
          ) : plugin.enabled ? (
            configure
          ) : (
            <Button
              size="sm"
              disabled={disabled}
              aria-label={gt`Turn on ${{ name: manifest.name }}`}
              onClick={onTurnOn}
            >
              <T>Turn on</T>
            </Button>
          )}
          {plugin.enabled ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || plugin.state === "starting"}
              aria-label={gt`Turn off ${{ name: manifest.name }}`}
              onClick={onTurnOff}
            >
              <T>Turn off</T>
            </Button>
          ) : null}
          <span className="text-xs text-muted-foreground">
            <PluginStatusLabel status={bundledStatus(plugin)} />
          </span>
        </div>
        {deploy && plugin.state !== "running" ? (
          <p className="text-xs text-muted-foreground">
            <T>Set up turns it on and opens Settings → Deploy, where you can link an account.</T>
          </p>
        ) : null}
        <PluginMessage plugin={plugin} />
      </div>
      <p className="text-sm whitespace-pre-line">{manifest.description}</p>
      {manifest.id === "multi-region" ? <MultiRegionSetup /> : null}
      {manifest.id === "test-vms" ? <TestVmGuide /> : null}
      <PluginPermissionList
        capabilities={manifest.capabilities}
        externalServices={manifest.externalServices}
      />
    </div>
  );
}

function ShopEntryDetail({
  state,
  plugin,
  record,
  disabled,
  working,
  onInstall,
  onUpdate,
  onReview,
  onSetEnabled,
  onManage,
  onUninstall,
}: {
  readonly state: PluginShopEntryState;
  /** The installed plugin, absent until a version is activated. */
  readonly plugin: PluginInfo | undefined;
  readonly record: PluginInstallRecord | undefined;
  readonly disabled: boolean;
  readonly working: boolean;
  readonly onInstall: () => void;
  readonly onUpdate: () => void;
  /** Set while a downloaded version waits for consent. */
  readonly onReview: (() => void) | undefined;
  readonly onSetEnabled: (enabled: boolean) => void;
  readonly onManage: () => void;
  readonly onUninstall: (purgeData: boolean) => Promise<boolean>;
}) {
  const gt = useGT();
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
                  label={gt`Verified: the repository is owned by p0code`}
                  render={
                    <span
                      role="img"
                      aria-label={gt`Verified: the repository is owned by p0code`}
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
              {" · "}
              <a
                href={entry.repoUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <T>Source repository</T>
                <ExternalLinkIcon className="size-3" aria-hidden />
              </a>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!state.installed ? (
            <Button
              size="sm"
              disabled={disabled || selectedVersion === null}
              aria-label={gt`Install ${{ name: entry.name }}`}
              onClick={onInstall}
            >
              {working ? <Spinner /> : null}
              <T>Install</T>
            </Button>
          ) : (
            <>
              {onReview ? (
                <Button size="sm" disabled={disabled} onClick={onReview}>
                  <T>Review and activate</T>
                </Button>
              ) : state.updateAvailable ? (
                <Button
                  size="sm"
                  disabled={disabled || selectedVersion === null}
                  aria-label={gt`Update ${{ name: entry.name }}`}
                  onClick={onUpdate}
                >
                  {working ? <Spinner /> : null}
                  <T>Update</T>
                </Button>
              ) : null}
              {plugin?.enabled ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || plugin.state === "starting"}
                  aria-label={gt`Turn off ${{ name: entry.name }}`}
                  onClick={() => onSetEnabled(false)}
                >
                  <T>Turn off</T>
                </Button>
              ) : plugin ? (
                <Button
                  size="sm"
                  variant={onReview || state.updateAvailable ? "outline" : "default"}
                  disabled={disabled}
                  aria-label={gt`Turn on ${{ name: entry.name }}`}
                  onClick={() => onSetEnabled(true)}
                >
                  <T>Turn on</T>
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`Manage ${{ name: entry.name }}`}
                onClick={onManage}
              >
                <T>Manage</T>
              </Button>
              <Button
                size="sm"
                variant="ghost-destructive"
                disabled={disabled}
                onClick={() => setConfirmRemove(true)}
              >
                <T>Uninstall</T>
              </Button>
              <span className="text-xs text-muted-foreground">
                {plugin ? (
                  <PluginStatusLabel status={plugin.state} />
                ) : record?.stagedVersion ? (
                  <PluginStatusLabel status="review" />
                ) : (
                  gt`Installed`
                )}
              </span>
            </>
          )}
        </div>
        {plugin ? <PluginMessage plugin={plugin} /> : null}

        {state.installedVersion && state.installedVersion !== selectedVersion?.version ? (
          <p className="text-xs text-muted-foreground">
            {state.updateAvailable && selectedVersion
              ? gt`Version ${{ installed: state.installedVersion }} is installed. Version ${{ latest: selectedVersion.version }} is available.`
              : gt`Version ${{ installed: state.installedVersion }} is installed.`}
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
              alt={gt`Screenshot of ${{ name: entry.name }}`}
              className="aspect-video w-full rounded-lg border object-cover"
            />
          ))}
        </div>
      ) : null}

      <PluginPermissionList capabilities={capabilities} />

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
                  {version.version === entry.latestVersion ? ` · ${gt`latest`}` : ""}
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </div>
  );
}
