import type {
  EnvironmentId,
  PluginInfo,
  PluginInstallRecord,
  PluginManifest,
  PluginShopList,
  PluginsInstalledList,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  FolderIcon,
  GitBranchIcon,
  SearchIcon,
  StoreIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Switch } from "../ui/switch";
import { PluginSignInPanel } from "./PluginSignInPanel";
import { pluginCapabilityCopy, pluginCapabilityLabel } from "./pluginCapabilityCopy";
import { pluginInstallError } from "./pluginInstall.logic";

type Source = PluginInstallRecord["versions"][number]["source"];
type Props = {
  environmentId: EnvironmentId;
  data: typeof PluginsInstalledList.Type;
  plugins: readonly PluginInfo[];
  catalog: PluginShopList | null;
  catalogError: boolean;
  disabled: boolean;
  sourceText: (record: PluginInstallRecord, version: string) => string;
  onReview: (record: PluginInstallRecord, manifest: PluginManifest) => void;
  onUpdate: (record: PluginInstallRecord, origin: Source) => void;
  onToggle: (record: PluginInstallRecord, enabled: boolean) => void;
  onRollback: (record: PluginInstallRecord) => void;
  onRemove: (record: PluginInstallRecord) => void;
};

type Filter = "all" | "review" | "updates" | "disabled" | "failed";

export function InstalledPluginsList(props: Props) {
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<string | null>(null);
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
    const entry = source.kind === "catalog" && !stale ? entries.get(record.id) : undefined;
    const selected = entry?.selectedVersion?.version;
    const newer =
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
        canUpdate: Boolean(record.activeVersion && (!entry || newer)),
      },
    ];
  });
  if (!rows.length)
    return (
      <p className="text-muted-foreground">
        <T>No plugins installed yet.</T>
      </p>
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
  const hasCatalog = rows.some((row) => row.source.kind === "catalog");
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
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
        <div className="flex flex-wrap gap-1">
          {filters.map(([id, label]) => {
            const count = found.filter((row) => row.matches[id]).length;
            if (id !== "all" && filter !== id && !rows.some((row) => row.matches[id])) return null;
            return (
              <Button
                key={id}
                size="sm"
                variant={filter === id ? "secondary" : "ghost"}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
                <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
              </Button>
            );
          })}
        </div>
      </div>
      {hasCatalog && stale ? (
        <p role="status" className="text-xs text-warning">
          <T>Catalog updates could not be verified. Refresh to try again.</T>
        </p>
      ) : hasCatalog && !catalog ? (
        <p role="status">
          <T>Checking for updates…</T>
        </p>
      ) : null}
      {!visible.length && (
        <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-muted-foreground">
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
      <div className="divide-y border-t">
        {visible.map(
          ({ record, plugin, manifest, name, pending, source, sourceName, newer, canUpdate }) => {
            const open = expanded === record.id;
            const Icon =
              source.kind === "github"
                ? GitBranchIcon
                : source.kind === "catalog"
                  ? StoreIcon
                  : FolderIcon;
            const status =
              plugin?.state === "running"
                ? gt`Running`
                : plugin?.state === "failed"
                  ? gt`Failed`
                  : plugin?.state === "starting"
                    ? gt`Starting…`
                    : plugin
                      ? gt`Disabled`
                      : record.stagedVersion && !record.activeVersion
                        ? gt`Needs review`
                        : gt`Inactive`;
            return (
              <article
                key={record.id}
                id={`plugin-${record.id}`}
                className="space-y-2.5 py-4 last:pb-1"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setExpanded(open ? null : record.id)}
                    className="group flex min-w-0 flex-[1_1_15rem] cursor-pointer items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground group-hover:text-foreground">
                      <Icon aria-hidden className="size-4.5" />
                    </span>
                    <span className="min-w-0 space-y-1">
                      <span className="flex items-center gap-1.5 font-medium">
                        <span className="wrap-anywhere">{name}</span>
                        <ChevronDownIcon
                          aria-hidden
                          className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded:rotate-180"
                        />
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden
                            className={`size-1.5 rounded-full ${plugin?.state === "running" ? "bg-success" : plugin?.state === "failed" ? "bg-destructive" : record.stagedVersion || plugin?.state === "starting" ? "bg-warning" : "bg-muted-foreground"}`}
                          />
                          {status}
                        </span>
                        {record.activeVersion && (
                          <span className="font-mono wrap-anywhere">{record.activeVersion}</span>
                        )}
                        <span>{sourceName}</span>
                      </span>
                    </span>
                  </button>
                  <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
                    {canUpdate && (
                      <Button
                        disabled={disabled}
                        size="sm"
                        variant="outline"
                        aria-label={gt`Update`}
                        onClick={() => props.onUpdate(record, source)}
                      >
                        <T>Update</T>
                        {newer && <span className="font-mono text-xs">{newer}</span>}
                      </Button>
                    )}
                    {plugin && (
                      <Switch
                        checked={plugin.enabled}
                        disabled={disabled || plugin.state === "starting"}
                        aria-label={name}
                        onCheckedChange={(value) => props.onToggle(record, value)}
                      />
                    )}
                  </div>
                </div>
                {manifest && (
                  <p className="text-xs leading-relaxed wrap-anywhere text-muted-foreground">
                    {manifest.description}
                  </p>
                )}
                {!open && plugin && !plugin.enabled && plugin.manifest.capabilities.length > 0 && (
                  <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                    {plugin.manifest.capabilities.map((cap) => (
                      <li key={cap}>{m(pluginCapabilityCopy[cap])}</li>
                    ))}
                  </ul>
                )}
                {plugin?.message && (
                  <p
                    className="text-xs wrap-anywhere"
                    role={plugin.state === "failed" ? "alert" : "status"}
                  >
                    {plugin.state === "failed"
                      ? m(pluginInstallError(plugin.message))
                      : plugin.message}
                  </p>
                )}
                {record.stagedVersion && (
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
                )}
                {plugin?.state === "running" && plugin.manifest.signIn && (
                  <PluginSignInPanel
                    key={plugin.message ?? ""}
                    environmentId={props.environmentId}
                    pluginId={record.id}
                  />
                )}
                {open && (
                  <div className="space-y-3 rounded-lg bg-muted/40 p-3 text-xs wrap-anywhere">
                    <code className="block select-all text-muted-foreground">{record.id}</code>
                    {manifest && manifest.capabilities.length > 0 && (
                      <div className="space-y-1.5">
                        <h4 className="font-medium">
                          <T>Permissions</T>
                        </h4>
                        {manifest.capabilities.map((cap) => (
                          <p key={cap}>
                            <span className="block font-medium">
                              {m(pluginCapabilityLabel[cap])}
                            </span>
                            <span className="text-muted-foreground">
                              {m(pluginCapabilityCopy[cap])}
                            </span>
                          </p>
                        ))}
                      </div>
                    )}
                    {manifest && manifest.externalServices.length > 0 && (
                      <div>
                        <h4 className="font-medium">
                          <T>External services</T>
                        </h4>
                        <p className="select-text text-muted-foreground">
                          {manifest.externalServices.join(", ")}
                        </p>
                      </div>
                    )}
                    <div className="space-y-1.5">
                      <h4 className="font-medium">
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
                    </div>
                    <div className="flex flex-wrap justify-between gap-2 border-t pt-2">
                      {record.previousVersion && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled}
                          onClick={() => props.onRollback(record)}
                        >
                          <T>Roll back</T> {record.previousVersion}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost-destructive"
                        className="ml-auto"
                        disabled={disabled}
                        onClick={() => props.onRemove(record)}
                      >
                        <T>Remove</T>
                      </Button>
                    </div>
                  </div>
                )}
              </article>
            );
          },
        )}
      </div>
    </>
  );
}
