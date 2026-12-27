import { msg, useMessages } from "gt-react";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useContext } from "react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import { PROVIDER_DISPLAY_NAMES, type EnvironmentId } from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { APP_VERSION } from "~/branding";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useEnvironments } from "~/state/environments";
import { t3StableReleases, t3NightlyReleases } from "~/state/t3Releases";
import { isStockT3Server } from "~/versionSkew";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { deployEnvironment, deployServerHostsAtom, refreshDeployServerHosts } from "~/state/deploy";
import { formatEnvironmentQueryError } from "~/state/query";
import { usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { npmReleaseAtom, npmReleaseFailureMessage } from "~/state/npmRelease";
import { pluginUpdatesAtom, refreshPluginUpdates } from "~/state/pluginUpdates";
import { refreshRelayReleases, relayReleasesAtom } from "~/state/relayUpdates";
import { environmentUpdateStatesAtom, serverEnvironment } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { getProviderUpdateRunOutcome } from "../ProviderUpdateLaunchNotification.logic";
import { useProviderUpdates } from "../ProviderUpdatesAction";
import {
  canUpdateServer,
  type ServerUpdateOutcome,
  type ServerUpdateTarget,
  useServerUpdate,
} from "../ServerUpdateAction";
import { pluginInstallError } from "../settings/pluginInstall.logic";
import { collectPluginUpdates, pluginUpdateOutcome } from "./pluginUpdates.logic";
import {
  type ChannelSwitchRelease,
  canFollowNewestRelease,
  closeFinishedUpdateRun,
  collectChannelSwitchTargets,
  collectRestartingMachines,
  collectServerUpdateTargets,
  collectUpdateEverythingResult,
  describeUpdateEverything,
  localAppKey,
  serverUpdateKey,
  deployUpdateKey,
  providerUpdateKey,
  describeDeployServer,
  deduplicateDeployServers,
  describeRelay,
  deduplicateRelays,
  relayUpdateKey,
  resolveFleetTargetVersion,
  runUpdateEverything,
  shouldLookUpNewestRelease,
  t3ReleaseTrack,
  type UpdateRunMachine,
  type DeployServerTarget,
  type RelayUpdateTarget,
  withUndismissedFailures,
} from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  dropUpdateRunMachine,
  saveUpdateEverythingResult,
  setUpdateEverythingRun,
  settleUpdateRunMachine,
  showUpdateEverythingResult,
  trackUpdateRun,
  waitForConnections,
  waitForServerUpdateHandoff,
  waitForUpdateRestart,
} from "./updateEverythingRun";

const UPDATE_RESTART_DELAY_MS = 5_000;
const RELAY_UPDATE_POLL_MS = 2_000;
/** Just past the server's own limit, so its reason for giving up arrives first. */
const RELAY_UPDATE_TIMEOUT_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Servers this desktop app runs; they update with it. */
export function isHostedByThisApp(
  environment: Pick<ReturnType<typeof useEnvironments>["environments"][number], "entry">,
) {
  return (
    isElectron &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(environment.entry.target))
  );
}

export type ReportLocalUpdateError = (title: string, description: string) => void;

const noRegistryLookupAtom = Atom.make(AsyncResult.initial<null>());

function capableEnvironmentIds(
  environments: ReturnType<typeof useEnvironments>["environments"],
  capability: "deployServerUpdates" | "relayUpdates" | "plugins",
) {
  return environmentIdsKey(
    environments
      .filter(
        (environment) =>
          environment.connection.phase === "connected" &&
          environment.serverConfig?.environment.capabilities[capability] === true,
      )
      .map((environment) => environment.environmentId),
  );
}

function t3ReleaseKeys(environments: ReturnType<typeof useEnvironments>["environments"]) {
  const stable = [];
  const nightly = [];
  for (const environment of environments) {
    if (
      !environment.entry.enabled ||
      environment.connection.phase !== "connected" ||
      isHostedByThisApp(environment)
    )
      continue;
    const track = t3ReleaseTrack(environment.serverConfig);
    if (track === "latest") stable.push(environment.environmentId);
    if (track === "nightly") nightly.push(environment.environmentId);
  }
  return { stable: environmentIdsKey(stable), nightly: environmentIdsKey(nightly) };
}

export function useCheckDeployServerUpdates() {
  const { environments } = useEnvironments();
  const registry = useContext(RegistryContext);
  const t3 = t3ReleaseKeys(environments);
  const deployKey = capableEnvironmentIds(environments, "deployServerUpdates");
  const relayKey = capableEnvironmentIds(environments, "relayUpdates");
  const pluginKey = capableEnvironmentIds(environments, "plugins");
  return () => {
    refreshDeployServerHosts(registry, deployKey);
    refreshRelayReleases(registry, relayKey);
    refreshPluginUpdates(registry, pluginKey);
    t3StableReleases.refresh(registry, t3.stable);
    t3NightlyReleases.refresh(registry, t3.nightly);
  };
}

/**
 * `channelSwitch` makes the run move the fleet to that release's track instead of updating it.
 * `lookUpNewest` asks the registry for the newest release while the confirm dialog is open, so
 * servers get the build this app's download will resolve, not the one its last check found.
 */
export function useUpdateEverything(
  localUpdateVersion: string | null,
  channelSwitch?: ChannelSwitchRelease,
  lookUpNewest = false,
) {
  const { environments } = useEnvironments();
  const resolve = useMessages();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIds));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const t3 = t3ReleaseKeys(channelSwitch ? [] : environments);
  const t3Releases = [
    ...useAtomValue(t3StableReleases.states(t3.stable)),
    ...useAtomValue(t3NightlyReleases.states(t3.nightly)),
  ];
  const t3Versions = new Map(
    t3Releases.map(
      ({ environmentId, result }) =>
        [
          environmentId,
          result.waiting || AsyncResult.isInitial(result)
            ? undefined
            : AsyncResult.isSuccess(result)
              ? (result.value?.version ?? null)
              : null,
        ] as const,
    ),
  );
  const machines = environments.map((environment, index) => ({
    t3ReleaseVersion: t3Versions.get(environment.environmentId),
    environmentId: environment.environmentId,
    label: environment.label,
    serverConfig: environment.serverConfig,
    connected: environment.connection.phase === "connected",
    connectionError: connectionErrorText(environment.connection, resolve),
    turnedOff: !environment.entry.enabled,
    hostedByThisApp: isHostedByThisApp(environment),
    canMaintain: canUpdateServer(sessionStates[index]!),
    updateState: updateStates[index]!,
  }));
  // A managed policy can point this app's own updates at a mirror that trails the registry, so its
  // own server's policy keeps the version its check found. A remote machine's policy says nothing
  // about this app's feed.
  const managedPolicy = usePrimaryManagedPolicy();
  const looksUpNewestRelease =
    lookUpNewest &&
    shouldLookUpNewestRelease(APP_VERSION, managedPolicy !== undefined) &&
    (!machines.length ||
      machines.some(
        ({ connected, serverConfig }) =>
          connected && serverConfig && !isStockT3Server(serverConfig),
      ));
  const registry = useAtomValue(
    looksUpNewestRelease
      ? npmReleaseAtom(desktopUpdateChannelOf(APP_VERSION))
      : noRegistryLookupAtom,
  );
  const registryVersion = AsyncResult.isSuccess(registry)
    ? (registry.value?.version ?? null)
    : null;
  // A desktop app that cannot install a newer release itself must not leave its servers ahead of
  // it; a web client follows the server that serves it.
  const followsNewestRelease = canFollowNewestRelease(isElectron, localUpdateVersion);
  const targetVersion = resolveFleetTargetVersion(
    localUpdateVersion ?? APP_VERSION,
    followsNewestRelease ? registryVersion : null,
  );
  const newestOnTrack = resolveFleetTargetVersion(APP_VERSION, registryVersion);
  const deployEnvironmentIds = capableEnvironmentIds(environments, "deployServerUpdates");
  // A track switch moves the app and its servers. A relay is only ever updated on its own.
  const relayEnvironmentIds = channelSwitch
    ? ""
    : capableEnvironmentIds(environments, "relayUpdates");
  const pluginEnvironmentIds = channelSwitch ? "" : capableEnvironmentIds(environments, "plugins");
  const atomRegistry = useContext(RegistryContext);
  const deployHosts = useAtomValue(deployServerHostsAtom(deployEnvironmentIds));
  const deployServers = deduplicateDeployServers(
    deployHosts.flatMap(({ environmentId, canUpdate, result }) =>
      AsyncResult.getOrElse(result, () => []).map((host) =>
        describeDeployServer(
          host,
          environmentId,
          channelSwitch?.version ?? targetVersion,
          canUpdate,
          resolve,
          machines.find((machine) => machine.environmentId === environmentId)?.serverConfig
            ?.managedPolicy,
        ),
      ),
    ),
  );
  const relayReleases = useAtomValue(relayReleasesAtom(relayEnvironmentIds));
  const relays = deduplicateRelays(
    relayReleases.flatMap(({ environmentId, result }) => {
      const status = AsyncResult.getOrElse(result, () => null);
      const relay =
        status &&
        describeRelay(
          status,
          environmentId,
          targetVersion,
          resolve,
          machines.find((machine) => machine.environmentId === environmentId)?.serverConfig
            ?.managedPolicy,
        );
      return relay ? [relay] : [];
    }),
  );
  const pluginStates = useAtomValue(pluginUpdatesAtom(pluginEnvironmentIds));
  const pluginMachines = pluginStates.flatMap(({ environmentId, installed, shop }) => {
    const machine = machines.find((candidate) => candidate.environmentId === environmentId);
    const list = AsyncResult.getOrElse(installed, () => null);
    if (machine === undefined || list === null) return [];
    const { targets: plugins, skipped: skippedPlugins } = collectPluginUpdates(
      {
        environmentId,
        machineLabel: machine.label,
        installed: list,
        shop: shop && AsyncResult.getOrElse(shop, () => null),
        updatesDenial: managedUpdatesDenial(machine.serverConfig?.managedPolicy, resolve),
      },
      resolve,
    );
    return [{ environmentId, label: machine.label, plugins, skippedPlugins }];
  });
  const pluginNotices = pluginStates.flatMap(({ environmentId, installed, shop }) => {
    // The server reports a catalog it could not fetch inside a successful answer.
    const catalogError = shop && AsyncResult.getOrElse(shop, () => null)?.error;
    const failed = AsyncResult.isFailure(installed)
      ? installed
      : shop && AsyncResult.isFailure(shop)
        ? shop
        : null;
    const reason = failed
      ? formatEnvironmentQueryError(failed.cause, resolve)
      : catalogError
        ? resolve(pluginInstallError(catalogError))
        : null;
    const machine = machines.find((candidate) => candidate.environmentId === environmentId);
    return reason === null
      ? []
      : [
          resolve(
            msg`Couldn't check plugin updates on ${{ machine: machine?.label ?? environmentId }}. ${{ reason }}`,
          ),
        ];
  });
  const checkingDeployServers =
    t3Releases.some(({ result }) => result.waiting || AsyncResult.isInitial(result)) ||
    deployHosts.some(({ result }) => result.waiting) ||
    relayReleases.some(({ result }) => result.waiting);
  const checkFailure = ({
    environmentId,
    result,
  }: {
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<unknown, unknown>;
  }) =>
    AsyncResult.isFailure(result)
      ? `${environments.find((environment) => environment.environmentId === environmentId)?.label ?? environmentId}: ${formatEnvironmentQueryError(result.cause, resolve)}`
      : null;
  const notices = [
    ...deployHosts.map(checkFailure),
    ...relayReleases.map(checkFailure),
    ...pluginNotices,
    looksUpNewestRelease && AsyncResult.isFailure(registry)
      ? resolve(
          msg`Couldn't check for the newest p0code release. ${{ reason: npmReleaseFailureMessage(registry.cause, resolve) }}`,
        )
      : null,
    // Say why the fleet stops at this app's version instead of the published one.
    !followsNewestRelease && newestOnTrack !== APP_VERSION
      ? resolve(msg`Servers stay on ${{ version: APP_VERSION }} until this app updates.`)
      : null,
  ].filter((notice): notice is string => notice !== null);
  const { targets: allServers, skipped } = channelSwitch
    ? collectChannelSwitchTargets(machines, channelSwitch, resolve)
    : collectServerUpdateTargets(machines, targetVersion, resolve);
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = allServers.filter((server) => server.trackOnly !== true);
  const restarts = collectRestartingMachines(machines, moving, localUpdateVersion !== null);
  const providerUpdates = useProviderUpdates();
  // A track switch moves app and servers only; provider updates stay a separate choice.
  const providers = channelSwitch ? { machines: [], updateAll: async () => [] } : providerUpdates;
  const updateServer = useServerUpdate();
  const updateDeployServer = useAtomCommand(deployEnvironment.updateServerHost, {
    reportFailure: false,
  });
  const updateRelay = useAtomCommand(serverEnvironment.relayUpdate, { reportFailure: false });
  const readRelayStatus = useAtomCommand(serverEnvironment.readRelayStatus, {
    reportFailure: false,
  });
  const updatePlugin = useAtomCommand(serverEnvironment.pluginsShopUpdate, {
    reportFailure: false,
  });
  const refresh = () => {
    refreshDeployServerHosts(atomRegistry, deployEnvironmentIds);
    refreshRelayReleases(atomRegistry, relayEnvironmentIds);
    refreshPluginUpdates(atomRegistry, pluginEnvironmentIds);
    t3StableReleases.refresh(atomRegistry, t3.stable);
    t3NightlyReleases.refresh(atomRegistry, t3.nightly);
  };
  /** Resolves to why it failed, or null once the relay runs the release. */
  const runRelayUpdate = async (
    relay: RelayUpdateTarget,
    operatorCode: string,
  ): Promise<string | null> => {
    const { environmentId, relayUrl, targetVersion: version } = relay;
    const started = await updateRelay({
      environmentId,
      input: { relayUrl, version, operatorCode },
    });
    if (started._tag === "Failure") {
      return (
        thrownErrorMessage(squashAtomCommandFailure(started), resolve) ??
        resolve(msg("Update failed"))
      );
    }
    const deadline = Date.now() + RELAY_UPDATE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(RELAY_UPDATE_POLL_MS);
      // This connection may run through the relay, so failed and stuck reads are expected.
      const read = await Promise.race([
        readRelayStatus({ environmentId, input: {} }),
        sleep(20_000).then(() => null),
      ]);
      if (read === null || read._tag === "Failure") continue;
      const { relayUpdate, relayVersion } = read.value;
      // A server that restarted meanwhile forgot the update, but still sees the relay's release.
      if (relayUpdate?.id !== started.value.id) {
        if (relayVersion === version) return null;
        continue;
      }
      if (relayUpdate.state === "done") return null;
      if (relayUpdate.state === "failed") {
        return relayUpdate.error ?? resolve(msg("Update failed"));
      }
    }
    return resolve(msg`Not back after ${{ minutes: RELAY_UPDATE_TIMEOUT_MS / 60_000 }} minutes`);
  };
  const stageServerUpdate = useAtomCommand(serverEnvironment.stageServerUpdate, {
    reportFailure: false,
  });

  const view = describeUpdateEverything(
    {
      localVersion: localUpdateVersion,
      localMachines: machines.filter((machine) => machine.hostedByThisApp),
      servers: moving,
      skipped,
      deployServers,
      relays,
      pluginMachines: pluginMachines.filter(({ plugins }) => plugins.length > 0),
      providerMachines: providers.machines.map((machine) => ({
        environmentId: machine.environmentId,
        label: machine.label,
        providers: machine.candidates.map((candidate) => ({
          key: providerUpdateKey(machine.environmentId, candidate),
          label: PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver,
        })),
      })),
    },
    resolve,
  );

  return {
    hasUpdates:
      allServers.length > 0 ||
      providers.machines.length > 0 ||
      pluginMachines.some(({ plugins }) => plugins.length > 0) ||
      deployServers.some((host) => host.skipped === null) ||
      relays.some((relay) => relay.skipped === null),
    checkingDeployServers,
    checkingPlugins: pluginStates.some(({ installed, shop }) => installed.waiting || shop?.waiting),
    skippedPlugins: pluginMachines.flatMap((machine) => machine.skippedPlugins),
    refreshDeployServers: refresh,
    machines,
    servers: allServers,
    ...view,
    notices,
    restarts,
    run: ({
      downloadLocal: download,
      installLocal: install,
      selection,
      relayCodes = new Map(),
      idleServer,
    }: {
      selection?: ReadonlySet<string>;
      /** One-time operator codes by `relayUpdateKey`. A relay without one is never updated. */
      relayCodes?: ReadonlyMap<string, string>;
      /** A server reviewed earlier that waited for idle. `hold` is asked again once its release is
       * staged; true leaves the server alone. */
      idleServer?: { readonly target: ServerUpdateTarget; readonly hold: () => boolean };
      downloadLocal?: (reportError: ReportLocalUpdateError) => Promise<boolean>;
      installLocal?: (reportError: ReportLocalUpdateError) => Promise<boolean>;
    }) =>
      trackUpdateRun(async () => {
        // Snapshot before any asynchronous staging or downloads. A later discovery cannot
        // join this run. Track switches pass no selection and still include track-only hosts.
        const selected = (key: string) => selection === undefined || selection.has(key);
        const downloadLocal = selected(localAppKey) ? download : undefined;
        const installLocal = selected(localAppKey) ? install : undefined;
        const servers = idleServer
          ? [idleServer.target]
          : allServers.filter((server) => selected(serverUpdateKey(server.environmentId)));
        const deployTargets = deployServers.filter(
          (host) => host.skipped === null && selected(deployUpdateKey(host)),
        );
        const relayTargets = relays.flatMap((relay) => {
          const key = relayUpdateKey(relay);
          const code = relayCodes.get(key);
          return relay.skipped === null && selection?.has(key) && code ? [{ relay, code }] : [];
        });
        const providerTargets = providers.machines.flatMap((machine) => {
          const candidates = machine.candidates.filter((candidate) =>
            selected(providerUpdateKey(machine.environmentId, candidate)),
          );
          return candidates.length ? [{ ...machine, candidates }] : [];
        });
        // Activating a plugin needs a review, so a run without a selection never includes one.
        const pluginTargets = pluginMachines.flatMap((machine) => {
          const plugins = machine.plugins.filter((plugin) => selection?.has(plugin.key));
          return plugins.length ? [{ ...machine, plugins }] : [];
        });
        if (
          selection &&
          !installLocal &&
          !downloadLocal &&
          !servers.length &&
          !deployTargets.length &&
          !relayTargets.length &&
          !pluginTargets.length &&
          !providerTargets.length
        )
          return;
        const localFailures: Array<string> = [];
        const reportLocalError: ReportLocalUpdateError = (title, description) => {
          localFailures.push(`${title}: ${description}`);
        };
        const startedAt = Date.now();
        const machinesById = new Map<UpdateRunMachine["environmentId"], UpdateRunMachine>();
        for (const machine of [...pluginTargets, ...providerTargets]) {
          const { environmentId } = machine;
          machinesById.set(environmentId, {
            environmentId,
            label: machine.label,
            updatesProviders: providerTargets.some((row) => row.environmentId === environmentId),
            updatesPlugins: pluginTargets.some((row) => row.environmentId === environmentId),
            server: null,
            handedOffVersion: null,
            startedAt,
            result: null,
            failure: null,
            providerFailure: null,
          });
        }
        for (const server of servers) {
          const existing = machinesById.get(server.environmentId);
          machinesById.set(server.environmentId, {
            environmentId: server.environmentId,
            label: server.serverLabel,
            updatesProviders: existing?.updatesProviders ?? false,
            updatesPlugins: existing?.updatesPlugins ?? false,
            server,
            handedOffVersion: null,
            startedAt,
            result: null,
            failure: null,
            providerFailure: null,
          });
        }
        const localVersion = installLocal ? localUpdateVersion : null;
        setUpdateEverythingRun((previous) =>
          withUndismissedFailures(previous, {
            ...(channelSwitch ? { trackSwitch: true } : {}),
            localVersion,
            phase:
              relayTargets.length > 0
                ? "relays"
                : deployTargets.length > 0
                  ? "deploy"
                  : pluginTargets.length > 0
                    ? "plugins"
                    : "providers",
            restartAt: null,
            machines: [
              ...Array.from(machinesById.values()),
              ...relayTargets.map(({ relay }): UpdateRunMachine => ({
                environmentId: relay.environmentId,
                label: relay.host,
                updatesProviders: false,
                server: null,
                relay,
                handedOffVersion: null,
                startedAt,
                result: null,
                failure: null,
                providerFailure: null,
              })),
              ...deployTargets.map((host): UpdateRunMachine => ({
                environmentId: host.environmentId,
                label: host.host,
                updatesProviders: false,
                server: null,
                deployServer: host,
                handedOffVersion: null,
                startedAt,
                result: null,
                failure: null,
                providerFailure: null,
              })),
            ],
          }),
        );
        const providerFailures = new Map<UpdateRunMachine["environmentId"], string>();
        const addFailure = (environmentId: EnvironmentId, failure: string) => {
          const earlier = providerFailures.get(environmentId);
          providerFailures.set(environmentId, earlier ? `${earlier}\n${failure}` : failure);
        };
        const pluginResults = {
          updated: 0,
          reviews: [] as string[],
          failures: [] as string[],
        };
        const finishedServers: Array<{ label: string; outcome: ServerUpdateOutcome }> = [];
        try {
          const outcome = await runUpdateEverything({
            ...(downloadLocal ? { downloadLocal: () => downloadLocal(reportLocalError) } : {}),
            ...(relayTargets.length > 0
              ? {
                  updateRelays: async () => {
                    const connected = machines
                      .filter((machine) => machine.connected)
                      .map((machine) => machine.environmentId);
                    await Promise.all(
                      relayTargets.map(async ({ relay, code }) => {
                        const failure = await runRelayUpdate(relay, code);
                        finishedServers.push({
                          label: relay.host,
                          outcome:
                            failure === null
                              ? { status: "updated" }
                              : { status: "failed", message: failure },
                        });
                        setUpdateEverythingRun(
                          (run) =>
                            run && {
                              ...run,
                              machines: run.machines.map((machine) =>
                                machine.relay?.relayUrl === relay.relayUrl
                                  ? {
                                      ...machine,
                                      result: failure === null ? "done" : "failed",
                                      failure,
                                    }
                                  : machine,
                              ),
                            },
                        );
                      }),
                    );
                    await waitForConnections(connected);
                    refresh();
                    const deployStartedAt = Date.now();
                    setUpdateEverythingRun(
                      (run) =>
                        run && {
                          ...run,
                          phase: "deploy",
                          machines: run.machines.map((machine) =>
                            machine.deployServer
                              ? { ...machine, startedAt: deployStartedAt }
                              : machine,
                          ),
                        },
                    );
                  },
                }
              : {}),
            updateDeployServers: async () => {
              await Promise.all(
                deployTargets.map(async (host: DeployServerTarget) => {
                  const result = await updateDeployServer({
                    environmentId: host.environmentId,
                    input: { accountId: host.accountId, version: host.targetVersion },
                  });
                  const failure =
                    result._tag === "Failure"
                      ? (thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
                        resolve(msg("Update failed")))
                      : null;
                  finishedServers.push({
                    label: host.host,
                    outcome:
                      failure === null
                        ? { status: "updated" }
                        : { status: "failed", message: failure },
                  });
                  setUpdateEverythingRun(
                    (run) =>
                      run && {
                        ...run,
                        machines: run.machines.map((machine) =>
                          machine.environmentId === host.environmentId &&
                          machine.deployServer?.accountId === host.accountId
                            ? { ...machine, result: failure === null ? "done" : "failed", failure }
                            : machine,
                        ),
                      },
                  );
                }),
              );
              const pluginsStartedAt = Date.now();
              setUpdateEverythingRun(
                (run) =>
                  run && {
                    ...run,
                    phase: "plugins",
                    machines: run.machines.map((machine) =>
                      machine.updatesPlugins
                        ? { ...machine, startedAt: pluginsStartedAt }
                        : machine,
                    ),
                  },
              );
            },
            updatePlugins: async () => {
              await Promise.all(
                pluginTargets.map(async ({ environmentId, label, plugins }) => {
                  // One at a time: a machine's server installs plugins under a single lock.
                  for (const plugin of plugins) {
                    const result = await updatePlugin({
                      environmentId,
                      input: {
                        id: plugin.id,
                        reviewed: {
                          installedVersion: plugin.installedVersion,
                          version: plugin.version,
                          sha256: plugin.sha256,
                          // New permissions were not consented to, so that version only downloads.
                          ...(plugin.newCapabilities.length === 0
                            ? { activateIfUnchanged: true as const }
                            : {}),
                        },
                      },
                    });
                    const outcome =
                      result._tag === "Success" ? pluginUpdateOutcome(plugin, result.value) : null;
                    if (outcome === "updated") pluginResults.updated++;
                    else if (outcome === "review") {
                      pluginResults.reviews.push(
                        resolve(
                          msg`${{ machine: label }}: review ${{ plugin: plugin.name }} in Settings → Plugins to finish updating it.`,
                        ),
                      );
                    } else {
                      const reason =
                        result._tag === "Failure"
                          ? resolve(pluginInstallError(squashAtomCommandFailure(result)))
                          : resolve(msg("Update failed"));
                      addFailure(environmentId, `${plugin.name}: ${reason}`);
                      pluginResults.failures.push(`${label} · ${plugin.name}: ${reason}`);
                    }
                  }
                  const machine = machinesById.get(environmentId);
                  if (machine?.server === null && !machine.updatesProviders) {
                    settleUpdateRunMachine(
                      environmentId,
                      providerFailures.get(environmentId) ?? null,
                    );
                  }
                }),
              );
              refreshPluginUpdates(
                atomRegistry,
                environmentIdsKey(pluginTargets.map(({ environmentId }) => environmentId)),
              );
              const providersStartedAt = Date.now();
              setUpdateEverythingRun(
                (run) =>
                  run && {
                    ...run,
                    phase: "providers",
                    machines: run.machines.map((machine) =>
                      machine.updatesProviders
                        ? { ...machine, startedAt: providersStartedAt }
                        : machine,
                    ),
                  },
              );
            },
            updateProviders: async () => {
              const runs = providerTargets.length
                ? await providers.updateAll({ quiet: true, targets: providerTargets })
                : [];
              const outcomes = runs.map((run) => {
                const runOutcome = getProviderUpdateRunOutcome(run);
                if (runOutcome.status !== "updated") {
                  addFailure(
                    run.environmentId,
                    runOutcome.status === "failed"
                      ? runOutcome.line
                      : resolve(msg("Provider update interrupted")),
                  );
                }
                return runOutcome;
              });
              for (const machine of machinesById.values()) {
                if (machine.server === null) {
                  settleUpdateRunMachine(
                    machine.environmentId,
                    providerFailures.get(machine.environmentId) ?? null,
                  );
                }
              }
              const serversStartedAt = Date.now();
              setUpdateEverythingRun(
                (run) =>
                  run && {
                    ...run,
                    phase: "servers",
                    machines: run.machines.map((machine) =>
                      machine.server === null
                        ? machine
                        : { ...machine, startedAt: serversStartedAt },
                    ),
                  },
              );
              return outcomes;
            },
            ...(providerTargets.length > 0 || idleServer
              ? {
                  stageServers: () =>
                    new Map(
                      servers
                        .filter((server) => {
                          const live = atomRegistry.get(
                            serverEnvironment.configValueAtom(server.environmentId),
                          );
                          return (
                            live?.environment.capabilities.serverUpdateStaging === true &&
                            isStockT3Server(live) === (server.serverProduct === "t3code")
                          );
                        })
                        .map((server) => [
                          server.environmentId,
                          stageServerUpdate({
                            environmentId: server.environmentId,
                            input: { targetVersion: server.targetVersion, stageOnly: true },
                          }),
                        ]),
                    ),
                }
              : {}),
            updateServers: async (staged) => {
              const runs = servers.map(async (server) => {
                await staged.get(server.environmentId);
                if (idleServer?.hold()) {
                  dropUpdateRunMachine(server.environmentId);
                  return { label: server.serverLabel, outcome: { status: "skipped" as const } };
                }
                const serverOutcome = await updateServer(server, { quiet: true });
                settleUpdateRunMachine(
                  server.environmentId,
                  serverOutcome.status === "failed"
                    ? serverOutcome.message
                    : (providerFailures.get(server.environmentId) ?? null),
                  {
                    serverUpdated: serverOutcome.status !== "failed",
                    providerFailure: providerFailures.get(server.environmentId) ?? null,
                  },
                );
                const finished = { label: server.serverLabel, outcome: serverOutcome };
                finishedServers.push(finished);
                return finished;
              });
              await Promise.all(
                servers.map((server, index) =>
                  waitForServerUpdateHandoff(server.environmentId, runs[index]!),
                ),
              );
              return runs;
            },
          });
          const result = (
            finished: ReadonlyArray<{ label: string; outcome: ServerUpdateOutcome }>,
          ) =>
            collectUpdateEverythingResult({
              localVersion: null,
              localFailures,
              servers: finished,
              providers: outcome.providers,
              plugins: pluginResults,
            });
          if (outcome.localReady && installLocal) {
            if (await waitForUpdateRestart(UPDATE_RESTART_DELAY_MS)) {
              setUpdateEverythingRun(
                (run) => run && { ...run, phase: "installing", restartAt: null },
              );
              saveUpdateEverythingResult({ ...result(finishedServers), localVersion });
              if (await installLocal(reportLocalError)) return;
              clearSavedUpdateEverythingResult();
            }
          }
          setUpdateEverythingRun(
            (run) =>
              run &&
              closeFinishedUpdateRun({
                ...run,
                phase: "servers",
                restartAt: null,
                localVersion: null,
              }),
          );
          await Promise.all(outcome.servers);
          showUpdateEverythingResult(result(finishedServers));
        } catch (error) {
          setUpdateEverythingRun(() => null);
          throw error;
        }
      }),
  };
}
