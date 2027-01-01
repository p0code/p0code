import type {
  EnvironmentId,
  PluginInfo,
  PluginInstallRecord,
  PluginManifest,
  PluginShopList,
  PluginsInstalledList,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { FolderIcon, GitBranchIcon, SearchIcon, StoreIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Switch } from "../ui/switch";
import { PluginSettingsPanel } from "./PluginSettingsPanel";
import { PluginSignInPanel } from "./PluginSignInPanel";
import { pluginConfiguration, TOKSCALE_SHOP_ID } from "./pluginPanels";
import { TokscalePanel } from "./TokscalePanel";
import { pluginCapabilityLabel } from "./pluginCapabilityCopy";
import {
  PluginConfigureButton,
  PluginMessage,
  PluginPermissionList,
  PluginRow,
  type PluginStatus,
} from "./PluginRow";

type Source = PluginInstallRecord["versions"][number]["source"];
type Props = {
  environmentId: EnvironmentId;
  data: typeof PluginsInstalledList.Type;
  plugins: readonly PluginInfo[];
  catalog: PluginShopList | null;
  catalogError: boolean;
  disabled: boolean;
  /** The row to open first, when a link or the shop leads to one plugin. */
  initialOpenId?: string | null | undefined;
  /** Shown as an action while nothing is installed. */
  onBrowse?: (() => void) | undefined;
  sourceText: (record: PluginInstallRecord, version: string) => string;
  onReview: (record: PluginInstallRecord, manifest: PluginManifest) => void;
  onUpdate: (record: PluginInstallRecord, origin: Source) => void;
  onToggle: (record: PluginInstallRecord, enabled: boolean) => void;
  onRollback: (record: PluginInstallRecord) => void;
  onRemove: (record: PluginInstallRecord) => void;
};

type Filter = "all" | "review" | "updates" | "disabled" | "failed";

// A GitHub install may predate the Shop. Only offer the catalog release for the same repository.
function githubRepo(source: string) {
  return /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:[@#/]|$)/i
    .exec(source)?.[1]
    ?.replace(/\.git$/i, "")
    .toLowerCase();
}

export function InstalledPluginsList(props: Props) {
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<string | null>(props.initialOpenId ?? null);
  const { data, plugins, catalog, catalogError, disabled } = props;
  const stale = catalogError || catalog?.stale || Boolean(catalog?.error);
  const entries = new Map(catalog?.entries.map((item) => [item.entry.id, item]));
  const runtime = new Map(
    plugins
      .filter((plugin) => plugin.origin === "installed")
      .map((plugin) => [plugin.manifest.id, plugin]),
  );
  const staged = new Map(data.stagedManifests.map((manifest) => [manifest.id, manifest]));
  const rows = data.installations.flatMap((record) => {
    const active = record.versions.find((item) => item.version === record.activeVersion);
    const source = active?.source ?? record.versions.at(-1)?.source;
    if (!source) return [];
    const plugin = runtime.get(record.id);
    const pending = staged.get(record.id);
    const manifest = plugin?.manifest ?? pending;
    const name = manifest?.name ?? record.id;
    const sourceName =
      source.kind === "github" ? gt`GitHub` : source.kind === "catalog" ? gt`Catalog` : gt`Local`;
    const catalogItem = stale ? undefined : entries.get(record.id);
    const repo = source.kind === "github" ? githubRepo(source.url) : undefined;
    const entry =
      source.kind === "catalog" ||
      (repo && catalogItem?.entry.repoUrl && repo === githubRepo(catalogItem.entry.repoUrl))
        ? catalogItem
        : undefined;
    const selected = entry?.selectedVersion?.version;
    const newer =
      !record.stagedVersion &&
      entry?.updateAvailable &&
      selected &&
      !record.versions.some((item) => item.version === selected)
        ? selected
        : null;
    const matches = {
      all: true,
      review: Boolean(record.stagedVersion),
      updates: Boolean(newer),
      disabled: plugin?.state === "disabled",
      failed: plugin?.state === "failed",
    };
    const search = [
      record.id,
      name,
      sourceName,
      manifest?.description,
      ...record.versions.map((item) => item.version),
      ...[plugin?.manifest, pending].flatMap((item) =>
        item
          ? [
              ...item.externalServices,
              ...item.capabilities,
              ...item.capabilities.map((cap) => m(pluginCapabilityLabel[cap])),
            ]
          : [],
      ),
    ]
      .join(" ")
      .toLowerCase();
    return [
      {
        record,
        plugin,
        manifest,
        pending,
        name,
        source,
        sourceName,
        newer,
        matches,
        search,
        canUpdate: Boolean(
          record.activeVersion && !record.stagedVersion && (source.kind === "local" || newer),
        ),
      },
    ];
  });
  if (!rows.length)
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="space-y-0.5">
          <p>
            <T>No downloaded or local plugins yet.</T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>Drop a plugin folder or .zip here to add it.</T>
          </p>
        </div>
        {props.onBrowse ? (
          <Button size="sm" onClick={props.onBrowse}>
            <StoreIcon aria-hidden />
            <T>Browse the shop</T>
          </Button>
        ) : null}
      </div>
    );
  const filters: [Filter, string][] = [
    ["all", gt`All`],
    ["review", gt`Needs review`],
    ["updates", gt`Updates`],
    ["disabled", gt`Disabled`],
    ["failed", gt`Failed`],
  ];
  const terms = query.trim().toLowerCase().split(/\s+/);
  const found = rows.filter((row) => terms.every((term) => row.search.includes(term)));
  const visible = found.filter((row) => row.matches[filter]);
  const shownFilters = filters.filter(
    ([id]) => id === "all" || filter === id || rows.some((row) => row.matches[id]),
  );
  const hasCatalog = rows.some((row) => row.source.kind !== "local");
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4">
        <InputGroup className="min-w-0 flex-[1_1_13rem]">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label={gt`Search plugins`}
            placeholder={gt`Search plugins`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <InputGroupAddon align="inline-end">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={gt`Clear search`}
                onClick={() => setQuery("")}
              >
                <XIcon />
              </Button>
            </InputGroupAddon>
          )}
        </InputGroup>
        {shownFilters.length > 1 ? (
          <div className="flex flex-wrap gap-1">
            {shownFilters.map(([id, label]) => (
              <Button
                key={id}
                size="sm"
                variant={filter === id ? "secondary" : "ghost"}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
                <span className="text-xs tabular-nums text-muted-foreground">
                  {found.filter((row) => row.matches[id]).length}
                </span>
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {hasCatalog && stale ? (
        <p role="status" className="px-3 pb-3 text-xs text-warning sm:px-4">
          <T>Catalog updates could not be verified. Refresh to try again.</T>
        </p>
      ) : hasCatalog && !catalog ? (
        <p role="status" className="px-3 pb-3 text-xs text-muted-foreground sm:px-4">
          <T>Checking for updates…</T>
        </p>
      ) : null}
      {!visible.length && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-3 py-3 text-muted-foreground sm:px-4">
          <p role="status">
            <T>No matching plugins.</T>
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setQuery("");
              setFilter("all");
            }}
          >
            <T>Clear filters</T>
          </Button>
        </div>
      )}
      <div className="divide-y divide-border/50 border-t border-border/50 empty:hidden">
        {visible.map(
          ({ record, plugin, manifest, name, pending, source, sourceName, newer, canUpdate }) => {
            const status: PluginStatus =
              plugin?.state ??
              (record.stagedVersion && !record.activeVersion ? "review" : "inactive");
            const signIn = plugin?.state === "running" && plugin.manifest.signIn;
            return (
              <PluginRow
                key={record.id}
                id={record.id}
                icon={
                  source.kind === "github"
                    ? GitBranchIcon
                    : source.kind === "catalog"
                      ? StoreIcon
                      : FolderIcon
                }
                name={name}
                status={status}
                meta={
                  <>
                    {record.activeVersion ? (
                      <span className="font-mono wrap-anywhere">{record.activeVersion}</span>
                    ) : null}
                    <span>{sourceName}</span>
                  </>
                }
                description={manifest?.description}
                permissions={plugin?.enabled ? [] : (manifest?.capabilities ?? [])}
                open={expanded === record.id}
                onOpenChange={(open) => setExpanded(open ? record.id : null)}
                actions={
                  <>
                    {canUpdate ? (
                      <Button
                        disabled={disabled}
                        size="sm"
                        variant="outline"
                        aria-label={gt`Update`}
                        onClick={() => props.onUpdate(record, source)}
                      >
                        <T>Update</T>
                        {newer ? <span className="font-mono text-xs">{newer}</span> : null}
                      </Button>
                    ) : null}
                    {plugin?.state === "failed" && plugin.enabled ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={disabled}
                        aria-label={gt`Retry ${{ name }}`}
                        onClick={() => props.onToggle(record, true)}
                      >
                        <T>Retry</T>
                      </Button>
                    ) : null}
                    {plugin &&
                    !(expanded === record.id && pluginConfiguration(plugin) === "row") ? (
                      <PluginConfigureButton
                        environmentId={props.environmentId}
                        plugin={plugin}
                        onOpenRow={() => setExpanded(record.id)}
                      />
                    ) : null}
                    {plugin ? (
                      <Switch
                        checked={plugin.enabled}
                        disabled={disabled || plugin.state === "starting"}
                        aria-label={name}
                        onCheckedChange={(value) => props.onToggle(record, value)}
                      />
                    ) : null}
                  </>
                }
                details={
                  <>
                    {plugin?.state === "running" && plugin.manifest.settings?.length ? (
                      <PluginSettingsPanel
                        key={`settings-${props.environmentId}-${plugin.manifest.version}`}
                        environmentId={props.environmentId}
                        manifest={plugin.manifest}
                      />
                    ) : null}
                    {record.id === TOKSCALE_SHOP_ID && plugin?.state === "running" ? (
                      <TokscalePanel
                        key={`${props.environmentId}:${record.activeVersion}`}
                        environmentId={props.environmentId}
                        message={plugin.message}
                        cliEnabled={plugins.some(
                          (item) => item.manifest.id === "tokscale" && item.enabled,
                        )}
                      />
                    ) : signIn ? (
                      <PluginSignInPanel
                        key={plugin.message ?? ""}
                        environmentId={props.environmentId}
                        pluginId={record.id}
                      />
                    ) : null}
                    {manifest ? (
                      <PluginPermissionList
                        capabilities={manifest.capabilities}
                        externalServices={manifest.externalServices}
                      />
                    ) : null}
                    <section className="space-y-1.5 text-xs">
                      <h4 className="text-sm font-medium">
                        <T>Version history</T>
                      </h4>
                      {record.versions.toReversed().map((v) => (
                        <div
                          key={v.version}
                          className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
                        >
                          <span className="font-mono">{v.version}</span>
                          {v.version === record.activeVersion ? (
                            <T>Active</T>
                          ) : v.version === record.stagedVersion ? (
                            <T>Needs review</T>
                          ) : null}
                          <span className="min-w-0 flex-[1_1_7rem] select-text text-muted-foreground">
                            {props.sourceText(record, v.version)}
                          </span>
                          <time dateTime={v.installedAt} className="text-muted-foreground">
                            {new Date(v.installedAt).toLocaleDateString()}
                          </time>
                        </div>
                      ))}
                    </section>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                      <code className="text-xs text-muted-foreground select-all">{record.id}</code>
                      <div className="ml-auto flex flex-wrap gap-2">
                        {record.previousVersion ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={disabled}
                            onClick={() => props.onRollback(record)}
                          >
                            <T>Roll back</T> {record.previousVersion}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="ghost-destructive"
                          disabled={disabled}
                          onClick={() => props.onRemove(record)}
                        >
                          <T>Remove</T>
                        </Button>
                      </div>
                    </div>
                  </>
                }
              >
                {plugin ? <PluginMessage plugin={plugin} /> : null}
                {record.stagedVersion ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warning/10 px-3 py-2">
                    <span role="status" className="text-xs wrap-anywhere">
                      <T>
                        Version <Var>{record.stagedVersion}</Var> is staged and waiting for consent.
                      </T>
                    </span>
                    <Button
                      size="sm"
                      disabled={disabled || !pending}
                      onClick={() => pending && props.onReview(record, pending)}
                    >
                      <T>Review and activate</T>
                    </Button>
                  </div>
                ) : null}
              </PluginRow>
            );
          },
        )}
      </div>
    </>
  );
}
