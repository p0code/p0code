import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import {
  ChevronRightIcon,
  MonitorIcon,
  RouterIcon,
  ServerIcon,
  TriangleAlertIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, plural, part, Var } from "gt-react";
import { Fragment, type ReactNode, type RefObject, useRef, useState } from "react";

import { environmentThreadShells } from "~/state/threads";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { pluginCapabilityLabel } from "../settings/pluginCapabilityCopy";
import { SkillManager } from "../settings/SkillManager";
import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";
import { ScrollArea } from "../ui/scroll-area";
import type { PluginUpdateTarget, SkippedPlugin } from "./pluginUpdates.logic";
import {
  deployServerKey,
  deployUpdateKey,
  localAppKey,
  pickDeployConnection,
  relayUpdateKey,
  serverUpdateKey,
  type DeployServerTarget,
  isCurrentUpdateRow,
  type RestartingMachine,
  type UpdateEverythingRow,
} from "./updateEverything.logic";

const isRunning = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

const runningThreadCountAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    environmentIds
      .split("\n")
      .filter((id) => id !== "")
      .reduce(
        (count, id) =>
          count +
          get(environmentThreadShells.environmentThreadsAtom(EnvironmentId.make(id))).filter(
            (thread) => isRunning(thread.status),
          ).length,
        0,
      ),
  ).pipe(Atom.withLabel(`update-everything-running-threads:${environmentIds}`)),
);

interface UpdateEverythingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly version: string | null;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
  readonly skippedPlugins?: ReadonlyArray<SkippedPlugin>;
  readonly restarts: ReadonlyArray<RestartingMachine>;
  /** `relayCodes` holds the operator code typed for each selected relay, by its key. */
  readonly onConfirm: (
    selection: ReadonlySet<string>,
    relayCodes: ReadonlyMap<string, string>,
    /** The `deployUpdateKey` of the link picked for a shared deploy server, by `deployServerKey`. */
    deployConnections: ReadonlyMap<string, string>,
  ) => void;
  /** Overrides the "Update N machines?" title, for an update-track switch. */
  readonly title?: string;
  readonly confirmLabel?: string;
  readonly notes?: ReadonlyArray<string>;
  /** Shown in place of running-thread counts; disables the confirm button. */
  readonly disabledReason?: string | null;
  /** The confirmed work is starting; it cannot be cancelled from here. */
  readonly busy?: boolean;
  readonly confirmDisabled?: boolean;
  /** Machines are still looking for provider updates, so more rows can appear. */
  readonly checking?: boolean;
}

type UpdateEverythingDialogContentProps = Omit<
  UpdateEverythingDialogProps,
  "open" | "onOpenChange"
> & {
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
};

export function UpdateEverythingDialog({
  open,
  onOpenChange,
  ...content
}: UpdateEverythingDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <AlertDialogPopup
        className="sm:max-w-2xl"
        initialFocus={cancelRef}
        finalFocus={(closeType) => closeType === "keyboard"}
      >
        <UpdateEverythingDialogContent {...content} cancelRef={cancelRef} />
      </AlertDialogPopup>
    </AlertDialog>
  );
}

const APP_LABELS = {
  "this-app": msg("This app"),
  server: msg("Server"),
  "desktop-app": msg("Desktop app"),
} as const;

const appKey = (row: UpdateEverythingRow) =>
  row.app === "this-app" ? localAppKey : serverUpdateKey(row.environmentId);

// A skip applies to the plugin across refreshes. Opting in covers just the reviewed release.
const pluginChoiceKey = (plugin: PluginUpdateTarget) => JSON.stringify(["plugin", plugin.id]);

interface MachineChoice {
  readonly defaultOn: boolean;
  readonly overrides: ReadonlyMap<string, string | null>;
}

function UpdateEverythingDialogContent({
  version: offeredVersion,
  rows: allRows,
  skippedPlugins = [],
  restarts: possibleRestarts,
  onConfirm,
  cancelRef,
  title,
  confirmLabel,
  notes = [],
  disabledReason = null,
  busy = false,
  confirmDisabled = false,
  checking = false,
}: UpdateEverythingDialogContentProps) {
  const gt = useGT();
  const m = useMessages();
  // Track switches are a single operation, including hosts that only save a setting.
  const selectable = title === undefined;
  const rows = selectable ? allRows.filter((row) => !isCurrentUpdateRow(row)) : allRows;
  const [choices, setChoices] = useState<ReadonlyMap<EnvironmentId | null, MachineChoice>>(
    new Map(),
  );
  const [localChoice, setLocalChoice] = useState<boolean>();
  // A relay serves other people's machines too, so it starts unselected. A key here is a selected
  // relay; its value is the operator code typed so far.
  const [relayChoices, setRelayChoices] = useState<ReadonlyMap<string, string>>(new Map());
  const [deployConnections, setDeployConnections] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  // A shared server isn't owned by the first machine that reported it. Its checkbox belongs
  // to the hostname, even if a refresh changes which connection is listed first.
  const [sharedChoices, setSharedChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  const hasSharedChoice = (host: DeployServerTarget) =>
    host.connections !== undefined || sharedChoices.has(deployServerKey(host));
  const updating = rows.filter(
    (row) => row.app !== null || row.providers.length > 0 || (row.plugins?.length ?? 0) > 0,
  );
  const deployServers = rows.flatMap((row) => (row.deployServer ? [row.deployServer] : []));
  const relays = rows.flatMap((row) => (row.relay ? [row.relay] : []));
  const ownerLabels = new Map(updating.map((row) => [row.environmentId, row.label]));
  const availableHosts = deployServers.filter((host) => host.skipped === null);
  const defaultOn = (id: EnvironmentId | null) => choices.get(id)?.defaultOn ?? true;
  // A single desktop install restarts every locally hosted environment together.
  const localSelected =
    localChoice ?? updating.every((row) => row.app !== "this-app" || defaultOn(row.environmentId));
  const selected = new Set<string>();
  const machineItems = new Map<EnvironmentId | null, string[]>();
  const include = (id: EnvironmentId | null, key: string, choiceKey = key) => {
    const keys = machineItems.get(id) ?? [];
    keys.push(key);
    machineItems.set(id, keys);
    const override = choices.get(id)?.overrides.get(choiceKey);
    const checked =
      key === localAppKey
        ? localSelected
        : override === undefined
          ? defaultOn(id)
          : override === key;
    if (checked) selected.add(key);
  };
  let providerCount = 0;
  let pluginCount = 0;
  let activatesPlugins = false;
  for (const row of updating) {
    if (row.app) include(row.environmentId, appKey(row));
    for (const provider of row.providers) {
      include(row.environmentId, provider.key);
      if (selected.has(provider.key)) providerCount++;
    }
    for (const plugin of row.plugins ?? []) {
      include(row.environmentId, plugin.key, pluginChoiceKey(plugin));
      if (!selected.has(plugin.key)) continue;
      pluginCount++;
      if (plugin.newCapabilities.length === 0) activatesPlugins = true;
    }
  }
  for (const host of availableHosts) {
    if (!hasSharedChoice(host)) include(host.environmentId, deployUpdateKey(host));
    else if (sharedChoices.get(deployServerKey(host)) !== false)
      selected.add(deployUpdateKey(host));
  }
  const availableRelays = relays.filter((relay) => relay.skipped === null);
  const selectedRelays = availableRelays.filter((relay) => relayChoices.has(relayUpdateKey(relay)));
  const relayCodes = new Map(
    selectedRelays.map((relay) => {
      const key = relayUpdateKey(relay);
      return [key, relayChoices.get(key)?.trim() ?? ""] as const;
    }),
  );
  for (const key of relayCodes.keys()) selected.add(key);
  const needsRelayCode = Array.from(relayCodes.values()).includes("");
  const checkbox = (id: EnvironmentId | null, key: string, label: string, choiceKey = key) =>
    selectable ? (
      <Checkbox
        aria-label={label}
        checked={selected.has(key)}
        disabled={busy}
        onCheckedChange={(checked) => {
          if (key === localAppKey) {
            setLocalChoice(checked);
            return;
          }
          const overrides = new Map(choices.get(id)?.overrides).set(
            choiceKey,
            checked ? key : null,
          );
          setChoices(new Map(choices).set(id, { defaultOn: defaultOn(id), overrides }));
        }}
      />
    ) : null;
  const appSelected = (row: UpdateEverythingRow) => row.app !== null && selected.has(appKey(row));
  const restarts = possibleRestarts.filter((machine) =>
    updating.some((row) => row.environmentId === machine.environmentId && appSelected(row)),
  );
  const serversOnly = selectable && !selected.has(localAppKey);
  const selectedHosts = availableHosts.filter((host) => selected.has(deployUpdateKey(host)));
  const selectedServer = updating.find(
    (row) => row.app === "server" && !row.serverProduct && appSelected(row),
  );
  const version =
    !selectable || !serversOnly
      ? offeredVersion
      : (selectedServer?.targetVersion ??
        selectedHosts[0]?.targetVersion ??
        selectedRelays[0]?.targetVersion ??
        null);
  const selectedMachineCount = updating.filter((row) =>
    machineItems.get(row.environmentId)?.some((key) => selected.has(key)),
  ).length;
  const stopped = useAtomValue(
    runningThreadCountAtom(
      restarts
        .filter((machine) => !machine.continuesThreads)
        .map((machine) => machine.environmentId)
        .join("\n"),
    ),
  );
  const continuing = useAtomValue(
    runningThreadCountAtom(
      restarts
        .filter((machine) => machine.continuesThreads)
        .map((machine) => machine.environmentId)
        .join("\n"),
    ),
  );
  const running = stopped + continuing;
  const restarting = new Set(restarts.map((machine) => machine.environmentId));
  const deployServersLabel = gt`Deploy servers`;
  const relaysLabel = gt`Relays`;
  const updateCount = selectedMachineCount + selectedHosts.length;
  const skipped = rows.filter((row) => row.skipped !== null && !row.deployServer && !row.relay);
  const hasNothingToUpdate =
    selectable &&
    updating.length === 0 &&
    availableHosts.length === 0 &&
    availableRelays.length === 0;
  const skippedCount = skipped.length + skippedPlugins.length;
  const hasBody = notes.length > 0 || rows.length > 0 || skippedPlugins.length > 0;

  return (
    <>
      <AlertDialogHeader className="shrink-0">
        <AlertDialogTitle>
          {title ??
            (hasNothingToUpdate
              ? checking
                ? gt`Checking for updates…`
                : skippedPlugins.length > 0 || rows.some((row) => row.skipped !== null)
                  ? gt`Nothing to update`
                  : gt`Up to date`
              : availableHosts.length > 0 || availableRelays.length > 0 || updateCount === 0
                ? gt`Review updates`
                : gt`${plural(
                    { count: updateCount },
                    {
                      one: part`Update ${{ count: updateCount }} machine?`,
                      other: part`Update ${{ count: updateCount }} machines?`,
                    },
                  )}`)}
        </AlertDialogTitle>
        {!hasNothingToUpdate ? (
          <AlertDialogDescription>
            {selectable && !selected.size ? gt`Select updates to install.` : null}
            {version === null ? null : serversOnly &&
              !updating.some((row) => row.serverProduct === "t3code" && appSelected(row)) ? (
              // The release servers move to; this app is not updating in this run, and a desktop
              // host installs its own track's newest, so it is left out of this version.
              <T>
                Servers to{" "}
                <span className="font-mono text-xs">
                  <Var>{version}</Var>
                </span>
              </T>
            ) : (
              <>
                p0code <span className="font-mono text-xs">{version}</span>
              </>
            )}
            {version !== null && providerCount > 0 ? " · " : null}
            {providerCount > 0
              ? gt`${plural(
                  { count: providerCount },
                  {
                    one: part`${{ count: providerCount }} provider update`,
                    other: part`${{ count: providerCount }} provider updates`,
                  },
                )}`
              : null}
            {pluginCount > 0 && (version !== null || providerCount > 0) ? " · " : null}
            {pluginCount > 0
              ? gt`${plural(
                  { count: pluginCount },
                  {
                    one: part`${{ count: pluginCount }} plugin update`,
                    other: part`${{ count: pluginCount }} plugin updates`,
                  },
                )}`
              : null}
            {activatesPlugins ? (
              // The consent for the versions listed below, given by pressing Update.
              <span className="mt-1 block text-xs">
                {gt`Updating activates plugins with unchanged permissions. Disabled plugins stay off.`}
              </span>
            ) : null}
            {selectable &&
            serversOnly &&
            updating.some((row) => row.app === "this-app") &&
            (selectedHosts.length > 0 || updating.some(appSelected)) ? (
              <span role="status" className="mt-1 block text-xs text-warning">
                {gt`This app will stay on its current version. Updated servers may require a newer app.`}
              </span>
            ) : null}
            {checking ? (
              // The turning icon's corners reach past this row; unclipped, they flash the header's scrollbar.
              <span role="status" className="mt-1 flex items-center gap-1.5 overflow-clip text-xs">
                <LoaderCircleIcon aria-hidden className="size-3 motion-safe:animate-spin" />
                {gt`Checking for more…`}
              </span>
            ) : null}
          </AlertDialogDescription>
        ) : null}
      </AlertDialogHeader>
      {hasBody ? (
        <ScrollArea scrollFade>
          <div className="flex flex-col gap-3 px-6 pb-4">
            {notes.map((note) => (
              <p key={note} className="text-muted-foreground text-sm">
                {note}
              </p>
            ))}
            {updating.length > 0 ? (
              <section>
                <h3 className="mb-1 text-xs font-medium text-muted-foreground">
                  <T>Machines</T> · {selectedMachineCount}
                </h3>
                <ul className="divide-y divide-border/60">
                  {updating.map((row) => {
                    const keys = machineItems.get(row.environmentId) ?? [];
                    const count = keys.filter((key) => selected.has(key)).length;
                    const appName = row.app ? m(APP_LABELS[row.app]) : null;
                    const appLabel =
                      row.serverProduct === "t3code"
                        ? row.app === "desktop-app"
                          ? `T3 Code · ${appName}`
                          : `T3 Code · ${row.targetVersion}`
                        : row.label === appName
                          ? "p0code"
                          : appName;
                    const Icon = row.app === "server" ? ServerIcon : MonitorIcon;
                    return (
                      <li
                        key={row.environmentId ?? "this-app"}
                        className="flex items-start gap-3 py-3"
                      >
                        {selectable ? (
                          <Checkbox
                            aria-label={row.label}
                            className="mt-0.5"
                            disabled={busy}
                            checked={count === keys.length}
                            indeterminate={count > 0 && count < keys.length}
                            onCheckedChange={(checked) => {
                              // Reset even temporarily missing targets. Later discoveries inherit this machine's choice.
                              setChoices(
                                new Map(choices).set(row.environmentId, {
                                  defaultOn: checked,
                                  overrides: new Map(),
                                }),
                              );
                              if (row.app === "this-app") setLocalChoice(checked);
                            }}
                          />
                        ) : null}
                        <Icon
                          aria-hidden
                          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                            <span className="min-w-0 font-medium wrap-anywhere">{row.label}</span>
                            {row.environmentId !== null && restarting.has(row.environmentId) ? (
                              <RunningThreads environmentId={row.environmentId} />
                            ) : null}
                          </div>
                          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-2">
                            {appLabel !== null ? (
                              <label className="inline-flex items-center gap-1.5 text-xs text-primary">
                                {checkbox(row.environmentId, appKey(row), appLabel)}
                                {appLabel}
                                {row.app === "this-app" && selected.has(localAppKey) ? (
                                  <>
                                    {" "}
                                    ·{" "}
                                    <span>
                                      <T>restarts last</T>
                                    </span>
                                  </>
                                ) : null}
                              </label>
                            ) : row.skipped !== null ? (
                              <span className="text-xs text-muted-foreground">
                                {"p0code"} · <T>Skipped</T>
                              </span>
                            ) : null}
                            {row.providers.length ? (
                              <ul
                                aria-label={gt`Providers`}
                                className="flex flex-wrap gap-x-3 gap-y-2 text-xs text-muted-foreground"
                              >
                                {row.providers.map((provider) => (
                                  <li key={provider.key} className="wrap-anywhere">
                                    <label className="flex items-center gap-1.5">
                                      {checkbox(row.environmentId, provider.key, provider.label)}
                                      {provider.label}
                                    </label>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </div>
                          {row.plugins?.length ? (
                            <ul aria-label={gt`Plugins`} className="mt-2 flex flex-col gap-2">
                              {row.plugins.map((plugin) => (
                                <PluginUpdateItem
                                  key={plugin.key}
                                  plugin={plugin}
                                  checkbox={checkbox(
                                    row.environmentId,
                                    plugin.key,
                                    plugin.name,
                                    pluginChoiceKey(plugin),
                                  )}
                                />
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
            {deployServers.length > 0 ? (
              <section aria-label={deployServersLabel}>
                <p className="mb-1 text-xs font-medium text-muted-foreground">
                  {deployServersLabel}
                </p>
                <ul>
                  {deployServers.map((host) => (
                    <li
                      key={deployServerKey(host)}
                      className="relative border-b border-border/60 py-3 pl-7 last:border-b-0"
                    >
                      <ServerIcon
                        aria-hidden
                        className="absolute left-0 top-3.5 size-4 text-muted-foreground"
                      />
                      <label className="flex items-center gap-2 wrap-anywhere text-sm font-medium">
                        {host.skipped !== null || !selectable ? null : hasSharedChoice(host) ? (
                          <Checkbox
                            aria-label={host.host}
                            checked={selected.has(deployUpdateKey(host))}
                            disabled={busy}
                            onCheckedChange={(checked) =>
                              setSharedChoices(
                                new Map(sharedChoices).set(deployServerKey(host), checked),
                              )
                            }
                          />
                        ) : (
                          checkbox(host.environmentId, deployUpdateKey(host), host.host)
                        )}
                        {host.host}
                      </label>
                      {!host.connections &&
                      host.skipped === null &&
                      ownerLabels.has(host.environmentId) ? (
                        <span className="text-xs text-muted-foreground">
                          {ownerLabels.get(host.environmentId)}
                        </span>
                      ) : null}
                      <HostVersion version={host.version} targetVersion={host.targetVersion} />
                      {host.connections ? (
                        <DeployServerConnections
                          host={host}
                          connections={host.connections}
                          pickedKey={deployConnections.get(deployServerKey(host))}
                          disabled={busy || !selectable}
                          onPick={(key) =>
                            setDeployConnections(
                              new Map(deployConnections).set(deployServerKey(host), key),
                            )
                          }
                        />
                      ) : null}
                      {host.skipped !== null ? (
                        <p className="mt-0.5 wrap-anywhere text-muted-foreground text-xs">
                          {gt`Skipped`}: {host.skipped}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {relays.length > 0 ? (
              <section aria-label={relaysLabel}>
                <p className="mb-1 text-xs font-medium text-muted-foreground">{relaysLabel}</p>
                <ul>
                  {relays.map((relay) => {
                    const key = relayUpdateKey(relay);
                    const code = relayChoices.get(key);
                    return (
                      <li
                        key={key}
                        className="relative border-b border-border/60 py-3 pl-7 last:border-b-0"
                      >
                        <RouterIcon
                          aria-hidden
                          className="absolute left-0 top-3.5 size-4 text-muted-foreground"
                        />
                        <label className="flex items-center gap-2 wrap-anywhere text-sm font-medium">
                          {relay.skipped === null ? (
                            <Checkbox
                              aria-label={relay.host}
                              checked={code !== undefined}
                              disabled={busy}
                              onCheckedChange={(checked) => {
                                const next = new Map(relayChoices);
                                if (checked) next.set(key, "");
                                else next.delete(key);
                                setRelayChoices(next);
                              }}
                            />
                          ) : null}
                          {relay.host}
                        </label>
                        <HostVersion version={relay.version} targetVersion={relay.targetVersion} />
                        {relay.skipped !== null ? (
                          <p className="mt-0.5 wrap-anywhere text-muted-foreground text-xs">
                            {gt`Skipped`}: {relay.skipped}
                          </p>
                        ) : code !== undefined ? (
                          <div className="mt-2 flex flex-col gap-1.5">
                            <Input
                              type="password"
                              size="sm"
                              autoComplete="off"
                              aria-label={gt`Operator code for ${{ relay: relay.host }}`}
                              placeholder={gt`One-time code`}
                              value={code}
                              disabled={busy}
                              onChange={(event) =>
                                setRelayChoices(
                                  new Map(relayChoices).set(key, event.currentTarget.value),
                                )
                              }
                            />
                            <a
                              className="w-fit text-xs text-primary underline underline-offset-2"
                              href={`https://${relay.host}/portal`}
                              target="_blank"
                              rel="noopener noreferrer"
                            >{gt`Get an update code from the relay portal`}</a>
                            <p className="text-xs text-warning">
                              {gt`Every machine on this relay disconnects while it restarts.`}
                            </p>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
            {rows.map((row) =>
              row.environmentId && !row.deployServer && !row.relay ? (
                <SkillManager
                  key={row.environmentId}
                  environmentId={row.environmentId}
                  updateLabel={row.label}
                />
              ) : null,
            )}
            {skippedCount > 0 ? (
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground data-panel-open:[&_svg]:rotate-90">
                  <ChevronRightIcon className="size-3.5 transition-transform" aria-hidden />
                  {gt`${plural(
                    { count: skippedCount },
                    {
                      one: part`${{ count: skippedCount }} skipped`,
                      other: part`${{ count: skippedCount }} skipped`,
                    },
                  )}`}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="grid grid-cols-[minmax(0,max-content)_1fr] gap-x-3 gap-y-0.5 pt-1.5 ps-4.5 text-muted-foreground text-xs">
                    {skipped.map((row) => (
                      <Fragment key={row.environmentId ?? "this-app"}>
                        <span className="max-w-32 min-w-0 wrap-anywhere">{row.label}</span>
                        <span className="wrap-anywhere">{row.skipped}</span>
                      </Fragment>
                    ))}
                    {skippedPlugins.map((plugin) => (
                      <Fragment key={plugin.key}>
                        <span className="max-w-32 min-w-0 wrap-anywhere">{plugin.label}</span>
                        <span className="wrap-anywhere">{plugin.reason}</span>
                      </Fragment>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            ) : null}
          </div>
        </ScrollArea>
      ) : null}
      {disabledReason !== null ? (
        <p role="alert" className="px-6 pb-4 text-sm text-destructive">
          {disabledReason}
        </p>
      ) : running > 0 ? (
        <p
          role="status"
          className="mx-6 mb-4 flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2.5 text-sm"
        >
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          {stopped === 0
            ? gt`${plural(
                { count: running },
                {
                  one: part`${{ count: running }} running thread will be interrupted and can resume after the restart.`,
                  other: part`${{ count: running }} running threads will be interrupted and can resume after the restart.`,
                },
              )}`
            : continuing === 0
              ? gt`${plural(
                  { count: running },
                  {
                    one: part`${{ count: running }} running thread will be interrupted.`,
                    other: part`${{ count: running }} running threads will be interrupted.`,
                  },
                )}`
              : `${gt`${plural(
                  { count: running },
                  {
                    one: part`${{ count: running }} running thread will be interrupted.`,
                    other: part`${{ count: running }} running threads will be interrupted.`,
                  },
                )}`} ${gt`${plural(
                  { count: continuing },
                  {
                    one: part`${{ count: continuing }} can resume after the restart.`,
                    other: part`${{ count: continuing }} can resume after the restart.`,
                  },
                )}`}`}
        </p>
      ) : null}
      <AlertDialogFooter>
        <AlertDialogClose ref={cancelRef} render={<Button variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button
          disabled={
            disabledReason !== null ||
            busy ||
            confirmDisabled ||
            needsRelayCode ||
            (selectable && !selected.size)
          }
          onClick={() => onConfirm(selected, relayCodes, deployConnections)}
        >
          {confirmLabel ?? gt({ context: "verb, confirms the update" })`Update`}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

/** The machines linked to one deploy server, and which of them sends it the update. */
function DeployServerConnections({
  host,
  connections,
  pickedKey,
  disabled,
  onPick,
}: {
  readonly host: DeployServerTarget;
  readonly connections: ReadonlyArray<DeployServerTarget>;
  readonly pickedKey: string | undefined;
  readonly disabled: boolean;
  readonly onPick: (key: string) => void;
}) {
  const gt = useGT();
  const label = (connection: DeployServerTarget) => {
    const machine = connection.environmentLabel ?? connection.environmentId;
    return connections.filter(({ environmentId }) => environmentId === connection.environmentId)
      .length > 1
      ? `${machine} (${connection.label})`
      : machine;
  };
  if (host.skipped !== null) {
    return (
      <p className="wrap-anywhere text-xs text-muted-foreground">
        {connections.map(label).join(", ")}
      </p>
    );
  }
  return (
    <RadioGroup
      aria-label={gt`Update ${{ server: host.host }} through`}
      className="mt-2"
      disabled={disabled}
      value={deployUpdateKey(pickDeployConnection(host, pickedKey))}
      onValueChange={(value) => onPick(String(value))}
    >
      {connections.map((connection) => (
        <label
          key={deployUpdateKey(connection)}
          className="flex items-center gap-1.5 wrap-anywhere text-xs text-muted-foreground"
        >
          <RadioGroupItem
            value={deployUpdateKey(connection)}
            disabled={disabled || connection.skipped !== null}
          />
          <span>
            {label(connection)}
            {connection.skipped === null ? null : ` · ${connection.skipped}`}
          </span>
        </label>
      ))}
    </RadioGroup>
  );
}

function HostVersion({
  version,
  targetVersion,
}: {
  readonly version: string | null;
  readonly targetVersion: string;
}) {
  const gt = useGT();
  return (
    <p className="mt-1 flex flex-wrap items-baseline gap-x-2 wrap-anywhere font-mono text-xs text-muted-foreground">
      <span>{version ?? gt`Unknown`}</span>
      {version !== targetVersion ? (
        <>
          <span>→</span>
          <span className="text-foreground">{targetVersion}</span>
        </>
      ) : null}
    </p>
  );
}

function PluginUpdateItem({
  plugin,
  checkbox,
}: {
  readonly plugin: PluginUpdateTarget;
  readonly checkbox: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const labels = (capabilities: PluginUpdateTarget["capabilities"]) =>
    capabilities.map((capability) => m(pluginCapabilityLabel[capability])).join(", ");
  const permissions = [labels(plugin.capabilities), ...plugin.externalServices]
    .filter(Boolean)
    .join(", ");
  return (
    <li className="text-xs text-muted-foreground">
      <label className="flex items-center gap-1.5">
        {checkbox}
        <span className="min-w-0 wrap-anywhere">
          <span className="text-foreground">{plugin.name}</span>{" "}
          <span className="font-mono">
            {plugin.installedVersion} → {plugin.version}
          </span>
        </span>
      </label>
      {plugin.newCapabilities.length > 0 ? (
        <p className="mt-0.5 wrap-anywhere text-warning">
          {gt`New permissions: ${{ permissions: labels(plugin.newCapabilities) }}. Downloads now; activate it in Settings → Plugins.`}
        </p>
      ) : (
        <p className="mt-0.5 wrap-anywhere">
          {permissions ? gt`Permissions: ${{ permissions }}` : gt`No special permissions`}
        </p>
      )}
    </li>
  );
}

function RunningThreads({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const count = useAtomValue(runningThreadCountAtom(environmentId));
  const gt = useGT();
  return count > 0 ? (
    <span className="ml-auto whitespace-nowrap rounded-md bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
      {gt`${plural(
        { count: count },
        {
          one: part`${{ count }} running`,
          other: part`${{ count }} running`,
        },
      )}`}
    </span>
  ) : null;
}
