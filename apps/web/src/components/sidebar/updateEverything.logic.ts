import {
  managedNightlyDeniedMessage,
  managedUpdatesDenial,
} from "@t3tools/client-runtime/contract-labels";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import {
  type DesktopUpdateChannel,
  type DeployServerHost,
  type EnvironmentId,
  type ManagedPolicySummary,
  type SelfRelayStatus,
  type ServerConfig,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import { msg, plural, part } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";
import {
  isStockT3Server,
  resolveServerSelfUpdateCapability,
  resolveVersionMismatch,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import type { ServerUpdateOutcome, ServerUpdateTarget } from "../ServerUpdateAction";
import type { PluginUpdateTarget } from "./pluginUpdates.logic";

export interface UpdateEverythingMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: {
    readonly environment: ServerConfig["environment"];
    readonly settings: Pick<ServerConfig["settings"], "continueThreadsAfterServerUpdate">;
    readonly managedPolicy?: ServerConfig["managedPolicy"];
  } | null;
  /** Latest release reported by this upstream server on its own track. */
  readonly t3ReleaseVersion?: string | null | undefined;
  readonly connected: boolean;
  /** Why the connection is down, when it says, in the active language. */
  readonly connectionError?: string | null;
  /** The saved connection is switched off in Settings, so it never connects. */
  readonly turnedOff?: boolean;
  readonly hostedByThisApp: boolean;
  readonly canMaintain: boolean;
  readonly updateState: ServerUpdateState;
}

export interface RestartingMachine {
  readonly environmentId: EnvironmentId;
  readonly continuesThreads: boolean;
}

export function collectRestartingMachines(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  servers: ReadonlyArray<Pick<ServerUpdateTarget, "environmentId">>,
  installsLocal: boolean,
): RestartingMachine[] {
  const updated = new Set(servers.map((server) => server.environmentId));
  return machines.flatMap((machine) => {
    const config = machine.serverConfig;
    if (
      config === null ||
      !machine.connected ||
      !(updated.has(machine.environmentId) || (installsLocal && machine.hostedByThisApp))
    ) {
      return [];
    }
    return [
      {
        environmentId: machine.environmentId,
        continuesThreads: config.settings.continueThreadsAfterServerUpdate === true,
      },
    ];
  });
}

export interface SkippedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: string;
}

// Desktop servers without the desktop control fd (older apps, WSL backends: wsl.exe cannot pass
// fds) cannot be updated from here, and their desktop app is not necessarily the stale part.
const UPDATE_ON_THAT_MACHINE = msg("update p0code on that machine");
const STOCK_T3 = msg("T3 Code keeps its own release track");

/** The registry can know a release this app's own check has not found yet. Only a newer release on
 * the app's track raises the version servers move to. */
export function resolveFleetTargetVersion(
  appTarget: string,
  registryVersion: string | null,
): string {
  return registryVersion !== null &&
    cliReleaseChannelOf(registryVersion) === cliReleaseChannelOf(appTarget) &&
    compareSemverVersions(registryVersion, appTarget) > 0
    ? registryVersion
    : appTarget;
}

/** Whether the confirm dialog may ask the registry for the newest release on this app's track. A
 * Nightly ships several times a day, so this app's last check is often a day old; without the
 * lookup its fleet reads as current while newer builds are published. Preview builds have no
 * track, and a managed policy can point this app's updates at a mirror that trails the registry. */
export function shouldLookUpNewestRelease(appVersion: string, managedUpdates: boolean): boolean {
  return !managedUpdates && cliReleaseChannelOf(appVersion) !== "preview";
}

/** A desktop app only moves the fleet to a release it also installs in the same run, since a
 * server ahead of the client can speak an orchestration protocol this build cannot. A web client
 * is served by a server and reloads onto whatever that server becomes. */
export function canFollowNewestRelease(
  desktopApp: boolean,
  localUpdateVersion: string | null,
): boolean {
  return !desktopApp || localUpdateVersion !== null;
}

function t3Track(version: string): DesktopUpdateChannel | null {
  // Unlike loose semver comparison, the updater needs an exact published version.
  if (version.length > 64 || !/^\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?$/.test(version)) return null;
  return desktopUpdateChannelOf(version);
}

export function t3ReleaseTrack(config: UpdateEverythingMachine["serverConfig"]) {
  if (
    !config ||
    !isStockT3Server(config) ||
    config.environment.capabilities.npmReleaseLookup !== true ||
    !resolveServerSelfUpdateCapability(config)
  )
    return null;
  return t3Track(config.environment.serverVersion);
}

/** Desktop-managed servers use their own feed. Upstream servers never receive this
 * client's version, even if their own release lookup is unavailable. */
export function collectServerUpdateTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  p0codeVersion: string,
  resolve: MessageResolver = m,
): {
  readonly targets: ServerUpdateTarget[];
  readonly skipped: SkippedMachine[];
} {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    const stock = config !== null && isStockT3Server(config);
    if (
      config !== null &&
      !stock &&
      resolveVersionMismatch(config.environment.serverVersion, p0codeVersion) === null
    ) {
      continue;
    }
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const unavailable = unavailableReason(machine, resolve);
    if (config === null || unavailable !== null) {
      skip(unavailable ?? resolve(msg("not connected")));
      continue;
    }
    let targetVersion = p0codeVersion;
    const current = config.environment.serverVersion;
    const selfUpdate = resolveServerSelfUpdateCapability(config);
    if (stock) {
      const track = t3ReleaseTrack(config);
      if (track === null) {
        skip(resolve(msg("Update T3 Code on that machine")));
        continue;
      }
      const release = machine.t3ReleaseVersion;
      if (release === undefined) continue; // The dialog is still checking this host.
      if (!release || t3Track(release) !== track) {
        skip(resolve(msg("Could not determine the T3 Code release")));
        continue;
      }
      if (compareSemverVersions(release, current) <= 0) continue;
      targetVersion = release;
    }
    const managedDenial = managedMachineUpdateDenial(
      config,
      selfUpdate === "desktop-managed" ? undefined : targetVersion,
      resolve,
    );
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const desktopAppUpdate = supportsDesktopAppUpdate(config);
    if (selfUpdate === null) {
      skip(resolve(msg("needs a manual update")));
      continue;
    }
    if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
      skip(resolve(stock ? msg("Update T3 Code on that machine") : UPDATE_ON_THAT_MACHINE));
      continue;
    }
    const serverChannel = cliReleaseChannelOf(config.environment.serverVersion);
    // A desktop app installs its own track's newest release. Nightly builds run ahead of Stable, so a
    // Nightly host behind a Stable target has something newer; a Stable host may not.
    if (
      serverChannel !== cliReleaseChannelOf(targetVersion) &&
      (selfUpdate !== "desktop-managed" || serverChannel === "stable")
    ) {
      skip(resolve(msg`on the ${{ channel: serverChannel }} channel`));
      continue;
    }
    const target: ServerUpdateTarget = {
      serverProduct: stock ? "t3code" : "p0code",
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      installation: config.environment.capabilities.serverInstallation,
      desktopAppUpdate,
      targetVersion,
    };
    targets.push(target);
  }
  return { targets, skipped };
}

function unavailableReason(
  machine: UpdateEverythingMachine,
  resolve: MessageResolver,
): string | null {
  if (machine.turnedOff === true) {
    return resolve(
      msg({ context: "why a server update was skipped: its saved connection is off" })`turned off`,
    );
  }
  if (!machine.connected) return machine.connectionError ?? resolve(msg("not connected"));
  if (machine.serverConfig === null)
    return resolve(
      msg({
        context: "why a server update was skipped: its settings have not arrived yet",
      })`still loading`,
    );
  if (!machine.canMaintain) return resolve(msg("no permission"));
  if (machine.updateState.status === "running") return resolve(msg("already updating"));
  return null;
}

/** The latest release on the track a fleet switches to, as npm reports it. */
export interface ChannelSwitchRelease {
  readonly channel: DesktopUpdateChannel;
  readonly version: string;
  readonly databaseMigration: number | undefined;
}

/** Components pass `useMessages()` so labels follow a language switch. */
export const channelSwitchLabel = (channel: DesktopUpdateChannel, resolve: MessageResolver = m) =>
  channel === "nightly"
    ? resolve(msg({ context: "release track" })`Nightly`)
    : resolve(msg({ context: "release track" })`Stable`);

/** Stable and Nightly each build their own commits, so either can hold migrations the other lacks.
 * Crossing tracks needs proof that the target release knows every migration the database holds. */
const crossesTrack = (fromVersion: string, release: ChannelSwitchRelease) =>
  desktopUpdateChannelOf(fromVersion) !== release.channel;

type ChannelSwitchBlock = "server-predates-checks" | "release-predates-checks" | "unsupported";

function channelSwitchBlock(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
): ChannelSwitchBlock | null {
  if (!crossesTrack(fromVersion, release)) return null;
  // Servers and releases from before this check report no migration number.
  if (currentMigration === undefined) return "server-predates-checks";
  if (release.databaseMigration === undefined) return "release-predates-checks";
  return currentMigration > release.databaseMigration ? "unsupported" : null;
}

function channelSwitchBlockReason(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
  resolve: MessageResolver,
): string | null {
  const block = channelSwitchBlock(fromVersion, release, currentMigration);
  if (block === null) return null;
  const from = channelSwitchLabel(desktopUpdateChannelOf(fromVersion), resolve);
  const to = channelSwitchLabel(release.channel, resolve);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return resolve(msg`its server predates database checks; update it on ${{ from }} first`);
    case "release-predates-checks":
      return resolve(
        msg`${{ version }} predates database checks; wait for a newer ${{ to }} release`,
      );
    case "unsupported":
      return resolve(
        msg`its database has changes ${{ version }} does not support yet; stay on ${{ from }} until ${{ to }} has them`,
      );
  }
}

function localChannelSwitchBlockReason(
  fromVersion: string,
  release: ChannelSwitchRelease,
  block: ChannelSwitchBlock,
  resolve: MessageResolver,
): string {
  const from = channelSwitchLabel(desktopUpdateChannelOf(fromVersion), resolve);
  const to = channelSwitchLabel(release.channel, resolve);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return resolve(
        msg`This app cannot switch: its server predates database checks; update it on ${{ from }} first.`,
      );
    case "release-predates-checks":
      return resolve(
        msg`This app cannot switch: ${{ version }} predates database checks; wait for a newer ${{ to }} release.`,
      );
    case "unsupported":
      return resolve(
        msg`This app cannot switch: its database has changes ${{ version }} does not support yet; stay on ${{ from }} until ${{ to }} has them.`,
      );
  }
}

/** This app's reinstall restarts every server it hosts, so each of their databases must allow the
 * switch. `backendCount` is the desktop's own inventory: a backend still starting has no client
 * entry yet. A cached config can outlive its connection, so only a connected server's head counts.
 * With Local environment off this app runs no server, so its reinstall restarts none. */
export function localSwitchBlockReason(
  appVersion: string,
  release: ChannelSwitchRelease,
  hosted: ReadonlyArray<{
    readonly connected: boolean;
    readonly databaseMigration: number | undefined;
  }>,
  backendCount: number,
  localEnvironmentEnabled: boolean,
  resolve: MessageResolver = m,
): string | null {
  if (!localEnvironmentEnabled || !crossesTrack(appVersion, release)) return null;
  if (
    hosted.length === 0 ||
    hosted.length < backendCount ||
    hosted.some((server) => !server.connected)
  ) {
    return resolve(
      msg(
        "This app cannot switch: its server is not connected, so its database cannot be checked.",
      ),
    );
  }
  const block = hosted
    .map((server) => channelSwitchBlock(appVersion, release, server.databaseMigration))
    .find((reason): reason is ChannelSwitchBlock => reason !== null);
  return block === undefined
    ? null
    : localChannelSwitchBlockReason(appVersion, release, block, resolve);
}

/**
 * The server refuses these with the same message; say so before the run instead of after.
 * `targetVersion` is undefined when the server picks its own version, as desktop apps do.
 */
function managedMachineUpdateDenial(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  targetVersion: string | undefined,
  resolve: MessageResolver,
): string | undefined {
  const policy = config.managedPolicy;
  return (
    managedUpdatesDenial(policy, resolve) ??
    (policy !== undefined &&
    policy.limits?.updates?.allowNightly === false &&
    targetVersion !== undefined &&
    cliReleaseChannelOf(targetVersion) !== "stable"
      ? managedNightlyDeniedMessage(policy.organization, resolve)
      : undefined)
  );
}

/** Servers move to the release; desktop-managed hosts reinstall their app on its track. A desktop
 * host already current gets a track-only request, since its saved track may still differ. */
export function collectChannelSwitchTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  release: ChannelSwitchRelease,
  resolve: MessageResolver = m,
): { readonly targets: ServerUpdateTarget[]; readonly skipped: SkippedMachine[] } {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const target = (
      selfUpdate: ServerSelfUpdateCapability,
      targetVersion: string,
    ): ServerUpdateTarget => ({
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      serverProduct: "p0code",
      installation: config?.environment.capabilities.serverInstallation,
      desktopAppUpdate: config !== null && supportsDesktopAppUpdate(config),
      targetVersion,
      ...(selfUpdate === "desktop-managed" ? { channel: release.channel } : {}),
      ...(release.databaseMigration === undefined
        ? {}
        : { targetDatabaseMigration: release.databaseMigration }),
    });
    if (config !== null && isStockT3Server(config)) {
      skip(resolve(STOCK_T3));
      continue;
    }
    const serverVersion = config?.environment.serverVersion;
    const sameTrack = serverVersion !== undefined && isOnTrack(serverVersion, release.channel);
    if (
      config !== null &&
      sameTrack &&
      resolveVersionMismatch(serverVersion, release.version) === null
    ) {
      const move = trackSwitchMove(config, true, resolve);
      if (
        !("skip" in move) &&
        move.selfUpdate === "desktop-managed" &&
        unavailableReason(machine, resolve) === null &&
        managedMachineUpdateDenial(config, release.version, resolve) === undefined
      ) {
        targets.push({ ...target(move.selfUpdate, serverVersion), trackOnly: true });
      }
      continue;
    }
    const unavailable = unavailableReason(machine, resolve);
    if (config === null || serverVersion === undefined || unavailable !== null) {
      skip(unavailable ?? resolve(msg("not connected")));
      continue;
    }
    const managedDenial = managedMachineUpdateDenial(config, release.version, resolve);
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const move = trackSwitchMove(config, sameTrack, resolve);
    if ("skip" in move) {
      skip(move.skip);
      continue;
    }
    const blocked = channelSwitchBlockReason(
      serverVersion,
      release,
      config.environment.databaseMigration,
      resolve,
    );
    if (blocked !== null) {
      skip(blocked);
      continue;
    }
    // Service launchers only accept newer versions, so leaving for an older release is manual.
    if (
      move.selfUpdate === "boot-service" &&
      compareSemverVersions(release.version, serverVersion) <= 0
    ) {
      skip(
        resolve(
          msg`run \`${{ command: `p0 update --channel ${release.channel === "nightly" ? "nightly" : "stable"} --allow-downgrade` }}\` there`,
        ),
      );
      continue;
    }
    targets.push(target(move.selfUpdate, release.version));
  }
  return { targets, skipped };
}

/** A remote host on the other track that a switch can still move, for retrying a partial switch. */
export function awaitsTrackSwitch(
  machine: Pick<UpdateEverythingMachine, "serverConfig" | "hostedByThisApp">,
  channel: DesktopUpdateChannel,
): boolean {
  const config = machine.serverConfig;
  return (
    !machine.hostedByThisApp &&
    config !== null &&
    !isStockT3Server(config) &&
    !isOnTrack(config.environment.serverVersion, channel) &&
    !("skip" in trackSwitchMove(config, false, m))
  );
}

function isOnTrack(version: string, channel: DesktopUpdateChannel): boolean {
  return cliReleaseChannelOf(version) !== "preview" && desktopUpdateChannelOf(version) === channel;
}

/** How a switch moves a host, or why it never can from here, whatever the release. */
function trackSwitchMove(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  sameTrack: boolean,
  resolve: MessageResolver,
): { readonly selfUpdate: ServerSelfUpdateCapability } | { readonly skip: string } {
  if (cliReleaseChannelOf(config.environment.serverVersion) === "preview") {
    return { skip: resolve(msg("runs a preview build")) };
  }
  const selfUpdate = resolveServerSelfUpdateCapability(config);
  if (selfUpdate === null) return { skip: resolve(msg("needs a manual update")) };
  if (selfUpdate !== "desktop-managed") return { selfUpdate };
  if (config.environment.capabilities.desktopAppChannelSwitch !== true) {
    return {
      skip: resolve(
        sameTrack ? UPDATE_ON_THAT_MACHINE : msg("change the update track on that machine"),
      ),
    };
  }
  // Squirrel.Mac renames the bundle for the new track and then cannot relaunch it.
  if (!sameTrack && config.environment.platform.os === "darwin") {
    return { skip: resolve(msg("switch the Mac app on that Mac")) };
  }
  return { selfUpdate };
}

export interface UpdateEverythingSteps<Providers, Servers> {
  readonly downloadLocal?: () => Promise<boolean>;
  readonly updateRelays?: () => Promise<void>;
  readonly updateDeployServers?: () => Promise<void>;
  readonly updatePlugins?: () => Promise<void>;
  readonly updateProviders: () => Promise<Providers>;
  readonly stageServers?: () => ReadonlyMap<EnvironmentId, Promise<unknown>>;
  readonly updateServers: (
    staged: ReadonlyMap<EnvironmentId, Promise<unknown>>,
  ) => Promise<Servers>;
}

/** Relays go first: restarting one drops every connection through it, which would cut off the other
 * steps. Finish plugin and provider installs before server restarts; servers stage meanwhile and each server's
 * update waits only on its own stage. Install this app last when localReady; failed downloads skip
 * only that install. */
export async function runUpdateEverything<Providers, Servers>(
  steps: UpdateEverythingSteps<Providers, Servers>,
): Promise<{
  readonly localReady: boolean;
  readonly providers: Providers;
  readonly servers: Servers;
}> {
  const updateRemote = async () => {
    if (steps.updateRelays) await steps.updateRelays();
    const staged = new Map(
      Array.from(steps.stageServers?.() ?? [], ([id, stage]) => [id, stage.catch(() => undefined)]),
    );
    if (steps.updateDeployServers) await steps.updateDeployServers();
    if (steps.updatePlugins) await steps.updatePlugins();
    const providers = await steps.updateProviders();
    return { providers, servers: await steps.updateServers(staged) };
  };
  const [localReady, remote] = await Promise.all([
    steps.downloadLocal?.() ?? Promise.resolve(true),
    updateRemote(),
  ]);
  return { localReady, ...remote };
}

export type UpdateRunMachineStatus =
  | "relay"
  | "deploy"
  | "plugins"
  | "providers"
  | "waiting"
  | "downloading"
  | "restarting"
  | "done"
  | "failed";

export interface UpdateRunMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly updatesProviders: boolean;
  readonly updatesPlugins?: boolean;
  readonly server: ServerUpdateTarget | null;
  readonly handedOffVersion: string | null;
  readonly handedOffProduct?: "p0code" | "t3code";
  readonly startedAt: number;
  readonly result: "done" | "failed" | null;
  readonly failure: string | null;
  /** Why a plugin or provider failed; a later server update or retry keeps reporting it. */
  readonly providerFailure: string | null;
  readonly deployServer?: DeployServerTarget;
  readonly relay?: RelayUpdateTarget;
}

/** The self-hosted relay an environment is linked to. */
export interface RelayUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly relayUrl: string;
  readonly host: string;
  readonly version: string | null;
  readonly targetVersion: string;
  readonly skipped: string | null;
  readonly current: boolean;
}

export interface DeployServerTarget extends DeployServerHost {
  readonly environmentId: EnvironmentId;
  /** The machine this link belongs to. */
  readonly environmentLabel?: string;
  /** Every machine's link to this server, itself included, when it is linked more than once. */
  readonly connections?: ReadonlyArray<DeployServerTarget>;
  readonly targetVersion: string;
  readonly skipped: string | null;
  readonly current: boolean;
}

export const updateRunMachineKey = (machine: UpdateRunMachine) =>
  machine.deployServer
    ? `${machine.environmentId}:${machine.deployServer.accountId}`
    : machine.relay
      ? relayUpdateKey(machine.relay)
      : machine.environmentId;

/** Deploy servers and relays have their own rows; settling an environment must not touch them. */
export const isEnvironmentRunRow = (machine: UpdateRunMachine) =>
  machine.deployServer === undefined && machine.relay === undefined;

function releaseSkipReason(
  host: {
    readonly version: string | null;
    readonly permitted: boolean;
    /** Why this host takes no updates from p0code; null when it does. */
    readonly unsupported: string | null;
  },
  targetVersion: string,
  managedPolicy: ManagedPolicySummary | undefined,
  resolve: MessageResolver,
): string | null {
  if (host.version === targetVersion) return resolve(msg("Up to date"));
  const managedDenial =
    managedUpdatesDenial(managedPolicy, resolve) ??
    (managedPolicy?.limits?.updates?.allowNightly === false &&
    cliReleaseChannelOf(targetVersion) !== "stable"
      ? managedNightlyDeniedMessage(managedPolicy.organization, resolve)
      : undefined);
  if (managedDenial !== undefined) return managedDenial;
  if (!host.permitted) return resolve(msg("no permission"));
  if (host.unsupported !== null) return host.unsupported;
  if (
    !/^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$/.test(targetVersion) ||
    targetVersion.length > 128
  ) {
    return resolve(msg("needs a manual update"));
  }
  return host.version !== null &&
    parseSemver(host.version) !== null &&
    compareSemverVersions(host.version, targetVersion) > 0
    ? resolve(msg("already on a newer version"))
    : null;
}

/** Null when the environment has no relay. The relay itself decides who may update it. */
export function describeRelay(
  status: Pick<
    SelfRelayStatus,
    "linked" | "connected" | "relayUrl" | "relayVersion" | "relayCanUpdate" | "relayUpdate"
  >,
  environmentId: EnvironmentId,
  targetVersion: string,
  resolve: MessageResolver = m,
  managedPolicy?: ManagedPolicySummary,
): RelayUpdateTarget | null {
  if (!status.linked || status.relayUrl === null) return null;
  const version = status.relayVersion ?? null;
  const updating =
    status.relayUpdate?.state === "pending" || status.relayUpdate?.state === "running";
  const skipped = updating
    ? resolve(msg("already updating"))
    : !status.connected
      ? resolve(msg("not connected"))
      : releaseSkipReason(
          {
            version,
            permitted: true,
            unsupported:
              status.relayCanUpdate === true
                ? null
                : resolve(msg("Update this relay on its host.")),
          },
          targetVersion,
          managedPolicy,
          resolve,
        );
  return {
    environmentId,
    relayUrl: status.relayUrl,
    host: new URL(status.relayUrl).host,
    version,
    targetVersion,
    skipped,
    current: status.connected && !updating && version === targetVersion,
  };
}

/** Several environments can share a relay; keep the one that can update it. */
export function deduplicateRelays(relays: ReadonlyArray<RelayUpdateTarget>) {
  const unique = new Map<string, RelayUpdateTarget>();
  for (const relay of relays) {
    const existing = unique.get(relay.relayUrl);
    if (
      existing === undefined ||
      (existing.skipped !== null &&
        (relay.skipped === null || (existing.version === null && relay.version !== null)))
    ) {
      unique.set(relay.relayUrl, relay);
    }
  }
  return Array.from(unique.values());
}

export function describeDeployServer(
  host: DeployServerHost,
  environmentId: EnvironmentId,
  targetVersion: string,
  canUpdate: boolean,
  resolve: MessageResolver = m,
  managedPolicy?: ManagedPolicySummary,
): DeployServerTarget {
  const skipped =
    host.problem ??
    releaseSkipReason(
      {
        version: host.version,
        permitted: canUpdate,
        unsupported: host.canUpdate
          ? null
          : resolve(msg("Re-run the installer once to enable updates from p0code.")),
      },
      targetVersion,
      managedPolicy,
      resolve,
    );
  return {
    ...host,
    environmentId,
    targetVersion,
    skipped,
    current: host.problem === undefined && host.version === targetVersion,
  };
}

export const deployServerKey = (host: DeployServerTarget) =>
  isPrivateNetworkHost(new URL(`http://${host.host}`).hostname)
    ? `${host.environmentId}:${host.host}`
    : host.host;

export function deduplicateDeployServers(
  hosts: ReadonlyArray<DeployServerTarget>,
): DeployServerTarget[] {
  const unique = new Map<string, DeployServerTarget>();
  const links = new Map<string, DeployServerTarget[]>();
  for (const host of hosts) {
    const key = deployServerKey(host);
    links.set(key, [...(links.get(key) ?? []), host]);
    const existing = unique.get(key);
    if (
      existing === undefined ||
      (existing.skipped !== null &&
        (host.skipped === null || (existing.problem !== undefined && host.problem === undefined)))
    ) {
      unique.set(key, host);
    }
  }
  return Array.from(unique, ([key, host]) => {
    const connections = links.get(key)!;
    return connections.length > 1 ? { ...host, connections } : host;
  });
}

/** The link the user picked, while it can still update the server; otherwise the default one. */
export function pickDeployConnection(
  host: DeployServerTarget,
  pickedKey: string | undefined,
): DeployServerTarget {
  const picked = host.connections?.find(
    (connection) => connection.skipped === null && deployUpdateKey(connection) === pickedKey,
  );
  return picked ? { ...picked, connections: host.connections! } : host;
}

/** Call right before sending the update, and never after: only a machine that is already
 * disconnected is known not to have passed it on. A refusal or a lost reply is not a reason to
 * try another machine. */
export function resolveDeployDispatch(
  host: DeployServerTarget,
  isConnected: (environmentId: EnvironmentId) => boolean,
): DeployServerTarget {
  if (isConnected(host.environmentId)) return host;
  const fallback = host.connections?.find(
    (connection) => connection.skipped === null && isConnected(connection.environmentId),
  );
  return fallback ? { ...fallback, connections: host.connections! } : host;
}

export const isCurrentUpdateRow = (row: UpdateEverythingRow) =>
  row.deployServer?.current === true || row.relay?.current === true;

export const isSkippedUpdateRow = (row: UpdateEverythingRow) =>
  row.skipped !== null && !isCurrentUpdateRow(row);

export interface UpdateEverythingRun {
  /** Track switches retry through their planner, which re-checks each database. */
  readonly trackSwitch?: boolean;
  readonly localVersion: string | null;
  readonly phase:
    | "relays"
    | "deploy"
    | "plugins"
    | "providers"
    | "servers"
    | "countdown"
    | "installing";
  readonly restartAt: number | null;
  readonly machines: ReadonlyArray<UpdateRunMachine>;
}

export function resolveUpdateRunMachineStatus(
  machine: UpdateRunMachine,
  phase: UpdateEverythingRun["phase"],
  serverState: ServerUpdateState,
): UpdateRunMachineStatus {
  if (machine.result !== null) return machine.result;
  if (machine.relay) return phase === "relays" ? "relay" : "waiting";
  if (machine.deployServer) return phase === "deploy" ? "deploy" : "waiting";
  if (machine.handedOffVersion !== null) return "restarting";
  if (phase === "plugins" && machine.updatesPlugins) return "plugins";
  if (phase === "providers" && machine.updatesProviders) return "providers";
  if (machine.server !== null && serverState.status === "running") {
    return serverState.stage === "resuming" ? "restarting" : "downloading";
  }
  return "waiting";
}

/** "current": the server already runs the target, so retrying it only settles the row. */
export type RestoredRetry = ServerUpdateTarget | "current";

/** A row restored after this app relaunched keeps only its target version, so its retry is
 * rebuilt from the server as it is now, as the dialog would. Null when there is nothing to retry. */
export function resolveRestoredRetry(
  machine: UpdateRunMachine,
  machines: ReadonlyArray<UpdateEverythingMachine>,
): RestoredRetry | null {
  const targetVersion = machine.handedOffVersion;
  if (machine.result !== "failed" || machine.server !== null || targetVersion === null) return null;
  const current = machines.find(({ environmentId }) => environmentId === machine.environmentId);
  if (current === undefined) return null;
  const config = current.serverConfig;
  if (config && isStockT3Server(config) !== (machine.handedOffProduct === "t3code")) return null;
  if (
    current.connected &&
    config !== null &&
    resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
  ) {
    return "current";
  }
  if (machine.handedOffProduct === "t3code" && current.t3ReleaseVersion !== targetVersion)
    return null;
  return collectServerUpdateTargets([current], targetVersion).targets[0] ?? null;
}

export function isServerUpdateHandedOff(state: ServerUpdateState): boolean {
  return state.status === "running" && state.stage === "resuming";
}

export function closeFinishedUpdateRun(run: UpdateEverythingRun): UpdateEverythingRun | null {
  return run.phase === "servers" &&
    run.localVersion === null &&
    run.machines.every((machine) => machine.result === "done")
    ? null
    : run;
}

const UPDATE_SLOW_AFTER_MS = 3 * 60 * 1000;

export function formatUpdateElapsed(ms: number, resolve: MessageResolver = m): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return resolve(msg("<1m"));
  if (minutes < 60) return resolve(msg`${{ minutes }}m`);
  return resolve(msg`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`);
}

export interface UpdateRunMachineView {
  readonly machine: UpdateRunMachine;
  readonly status: UpdateRunMachineStatus;
  readonly restoredRetry: RestoredRetry | null;
}

export type UpdateRunLocalState =
  | { readonly status: "downloading"; readonly percent: number | null }
  | { readonly status: "waiting" }
  | null;

export interface UpdateCapsuleView {
  readonly tone: "default" | "slow" | "failed";
  readonly label: string;
  readonly slow?: { readonly status: string; readonly elapsed: string };
  readonly action: "later" | "retry" | "dismiss" | null;
}

const isActive = (status: UpdateRunMachineStatus) => status !== "done" && status !== "failed";

export function describeUpdateCapsule(
  run: UpdateEverythingRun,
  machines: ReadonlyArray<UpdateRunMachineView>,
  local: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver = m,
): UpdateCapsuleView {
  if (run.phase === "countdown" && run.restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((run.restartAt - now) / 1000));
    return {
      tone: "default",
      label: resolve(msg`Restart in ${{ seconds }}s`),
      action: "later",
    };
  }
  if (run.phase === "installing") {
    return { tone: "default", label: resolve(msg("Restarting…")), action: null };
  }
  const active = machines.filter(({ status }) => isActive(status) && status !== "waiting");
  const slowest = active.toSorted((a, b) => a.machine.startedAt - b.machine.startedAt)[0];
  if (slowest && now - slowest.machine.startedAt >= UPDATE_SLOW_AFTER_MS) {
    return {
      tone: "slow",
      label: slowest.machine.label,
      slow: {
        status: resolve(RUN_STATUS_LABELS[slowest.status]),
        elapsed: formatUpdateElapsed(now - slowest.machine.startedAt, resolve),
      },
      action: null,
    };
  }
  const done = machines.filter(({ status }) => status === "done").length;
  if (machines.some(({ status }) => isActive(status))) {
    return {
      tone: "default",
      label: resolve(msg`${{ done }} of ${{ total: machines.length }} updated`),
      action: null,
    };
  }
  if (local?.status === "downloading") {
    return {
      tone: "default",
      label:
        local.percent === null
          ? resolve(msg("Downloading"))
          : resolve(msg`Downloading ${{ percent: Math.floor(local.percent) }}%`),
      action: null,
    };
  }
  const failed = machines.filter(({ status }) => status === "failed");
  if (failed.length > 0) {
    return {
      tone: "failed",
      label:
        failed.length === 1
          ? resolve(msg`${{ machine: failed[0]!.machine.label }} failed`)
          : resolve(
              msg`${plural(
                { count: failed.length },
                {
                  one: part`${{ count: failed.length }} failed`,
                  other: part`${{ count: failed.length }} failed`,
                },
              )}`,
            ),
      action:
        !run.trackSwitch &&
        failed.some(
          ({ machine, restoredRetry }) => machine.server !== null || restoredRetry !== null,
        )
          ? "retry"
          : "dismiss",
    };
  }
  return {
    tone: "default",
    label: resolve(msg`${{ done }} of ${{ total: machines.length }} updated`),
    action: null,
  };
}

/** `msg()` strings: resolve them with `m` or `useMessages()` where they show. */
export const RUN_STATUS_LABELS: Record<UpdateRunMachineStatus, string> = {
  relay: msg("updating relay"),
  deploy: msg("updating deploy server"),
  plugins: msg("updating plugins"),
  providers: msg("updating providers"),
  waiting: msg("waiting"),
  downloading: msg("downloading"),
  restarting: msg("restarting"),
  done: msg("done"),
  failed: msg("failed"),
};

export interface UpdateEverythingResult {
  readonly localVersion: string | null;
  readonly updatedServers: number;
  readonly updatedProviders: number;
  readonly updatedPlugins?: number;
  /** Plugin updates that were downloaded but wait for consent, one line each. */
  readonly pluginReviews?: ReadonlyArray<string>;
  readonly failures: ReadonlyArray<string>;
  readonly restarting: ReadonlyArray<string>;
}

export interface PluginUpdateResults {
  readonly updated: number;
  readonly reviews: ReadonlyArray<string>;
  readonly failures: ReadonlyArray<string>;
}

export function collectUpdateEverythingResult(input: {
  readonly localVersion: string | null;
  readonly localFailures: ReadonlyArray<string>;
  readonly servers: ReadonlyArray<{
    readonly label: string;
    readonly outcome: ServerUpdateOutcome;
  }>;
  readonly providers: ReadonlyArray<
    | { readonly status: "interrupted" | "updated" }
    | { readonly status: "failed"; readonly line: string }
  >;
  readonly plugins?: PluginUpdateResults;
}): UpdateEverythingResult {
  return {
    localVersion: input.localVersion,
    updatedServers: input.servers.filter(({ outcome }) => outcome.status === "updated").length,
    updatedProviders: input.providers.filter((outcome) => outcome.status === "updated").length,
    updatedPlugins: input.plugins?.updated ?? 0,
    pluginReviews: input.plugins?.reviews ?? [],
    restarting: [],
    failures: [
      ...input.localFailures.map((failure) => m(msg`This app: ${{ failure }}`)),
      ...input.servers.flatMap(({ label, outcome }) =>
        outcome.status === "failed" ? [`${label}: ${outcome.message}`] : [],
      ),
      ...input.providers.flatMap((outcome) => (outcome.status === "failed" ? [outcome.line] : [])),
      ...(input.plugins?.failures ?? []),
    ],
  };
}

export function getUpdateEverythingToastView(
  result: UpdateEverythingResult,
  appVersion: string,
): {
  readonly type: "success" | "warning" | "error";
  readonly title: string;
  readonly description?: string;
} | null {
  const updatedTargets = updateTargetsSentence(
    "updated",
    {
      app: result.localVersion !== null && result.localVersion === appVersion,
      servers: result.updatedServers,
      providers: result.updatedProviders,
    },
    m,
  );
  const updated = withPlugins("updated", updatedTargets, result.updatedPlugins ?? 0, m);
  const reviews = result.pluginReviews ?? [];
  const machines = result.restarting.length === 0 ? "" : joinList(result.restarting, m);
  const restarting =
    result.restarting.length === 0
      ? []
      : [
          m(
            msg`${plural(
              { count: result.restarting.length },
              {
                one: part`${{ machines }} is still restarting.`,
                other: part`${{ machines }} are still restarting.`,
              },
            )}`,
          ),
        ];
  if (result.failures.length === 0) {
    const details = [...reviews, ...restarting];
    if (updated === null && reviews.length === 0) return null;
    return {
      type: reviews.length === 0 ? "success" : "warning",
      title: updated ?? m(msg("Plugin updates need review")),
      ...(details.length === 0 ? {} : { description: details.join("\n") }),
    };
  }
  return {
    type: "error",
    title: updated === null ? m(msg("Update failed")) : updated,
    description: [...result.failures, ...reviews, ...restarting].join("\n"),
  };
}

// Identify the exact executable target, independent of display names and discovery order.
export const localAppKey = "local-app";
export const serverUpdateKey = (id: EnvironmentId | null) => JSON.stringify(["server", id]);
export const providerUpdateKey = (
  id: EnvironmentId,
  candidate: { readonly driver: string; readonly instanceId: string },
) => JSON.stringify(["provider", id, candidate.driver, candidate.instanceId]);
export const deployUpdateKey = (host: DeployServerTarget) =>
  JSON.stringify(["deploy", host.environmentId, host.accountId, host.host]);
export const relayUpdateKey = (relay: RelayUpdateTarget) =>
  JSON.stringify(["relay", relay.relayUrl]);

interface ProviderChoice {
  readonly key: string;
  readonly label: string;
}

export interface UpdateEverythingPlan {
  readonly localVersion: string | null;
  /** Machines whose servers this app hosts; this app's update restarts them. */
  readonly localMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly servers: ReadonlyArray<
    Pick<
      ServerUpdateTarget,
      "environmentId" | "serverLabel" | "selfUpdate" | "targetVersion" | "serverProduct"
    >
  >;
  readonly providerMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly providers: ReadonlyArray<ProviderChoice>;
  }>;
  readonly pluginMachines?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly plugins: ReadonlyArray<PluginUpdateTarget>;
  }>;
  readonly skipped: ReadonlyArray<SkippedMachine>;
  readonly deployServers?: ReadonlyArray<DeployServerTarget>;
  readonly relays?: ReadonlyArray<RelayUpdateTarget>;
}

export interface UpdateEverythingRow {
  readonly serverProduct?: "t3code";
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly app: "this-app" | "server" | "desktop-app" | null;
  readonly targetVersion?: string;
  readonly skipped: string | null;
  readonly providers: ReadonlyArray<ProviderChoice>;
  readonly plugins?: ReadonlyArray<PluginUpdateTarget>;
  readonly deployServer?: DeployServerTarget;
  readonly relay?: RelayUpdateTarget;
}

/** "Update this app, 2 servers, and 3 providers" as one sentence per combination; null when nothing. */
function updateTargetsSentence(
  verb: "update" | "updated",
  targets: { readonly app: boolean; readonly servers: number; readonly providers: number },
  resolve: MessageResolver,
): string | null {
  const { app, servers, providers } = targets;
  const update = verb === "update";
  if (app && servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg`Update this app, ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}, and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app, ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}, and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  if (app && servers > 0) {
    return update
      ? resolve(
          msg`Update this app and ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app and ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        );
  }
  if (app && providers > 0) {
    return update
      ? resolve(
          msg`Update this app and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  if (servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg`Update ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )} and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )} and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  if (app) return update ? resolve(msg("Update this app")) : resolve(msg("Updated this app"));
  if (servers > 0) {
    return update
      ? resolve(
          msg`Update ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        );
  }
  if (providers > 0) {
    return update
      ? resolve(
          msg`Update ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  return null;
}

/** Plugins get their own clause, so the sentence above needs no variant for every combination. */
function withPlugins(
  verb: "update" | "updated",
  sentence: string | null,
  count: number,
  resolve: MessageResolver,
): string | null {
  if (count === 0) return sentence;
  const plugins =
    verb === "update"
      ? resolve(
          msg`${plural(
            { count },
            {
              one: part`Update ${{ count }} plugin`,
              other: part`Update ${{ count }} plugins`,
            },
          )}`,
        )
      : resolve(
          msg`${plural(
            { count },
            {
              one: part`Updated ${{ count }} plugin`,
              other: part`Updated ${{ count }} plugins`,
            },
          )}`,
        );
  return sentence === null ? plugins : `${sentence} · ${plugins}`;
}

function joinList(parts: ReadonlyArray<string>, resolve: MessageResolver): string {
  if (parts.length <= 1) return parts.join("");
  if (parts.length === 2) {
    return resolve(msg`${{ first: parts[0] }} and ${{ second: parts[1] }}`);
  }
  return resolve(msg`${{ items: parts.slice(0, -1).join(", ") }}, and ${{ last: parts.at(-1) }}`);
}

/** One row per machine: this app's machines first, then servers, provider-only, and skipped. */
export function describeUpdateEverything(
  plan: UpdateEverythingPlan,
  resolve: MessageResolver = m,
): {
  readonly summary: string;
  readonly version: string | null;
  readonly providerCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
} {
  const providerCount = plan.providerMachines.reduce(
    (count, machine) => count + machine.providers.length,
    0,
  );
  const targets = updateTargetsSentence(
    "update",
    {
      app: Boolean(plan.localVersion),
      servers:
        plan.servers.length +
        (plan.deployServers?.filter((host) => host.skipped === null).length ?? 0),
      providers: providerCount,
    },
    resolve,
  );
  const pluginCount = (plan.pluginMachines ?? []).reduce(
    (count, machine) => count + machine.plugins.length,
    0,
  );
  const summary =
    withPlugins("update", targets, pluginCount, resolve) ??
    // Relays stay out of the sentence: they are never updated unless someone picks them.
    (plan.relays?.some((relay) => relay.skipped === null)
      ? resolve(msg("Relay update available"))
      : resolve(msg`Update ${{ items: "" }}`));

  const rows = new Map<EnvironmentId | null, UpdateEverythingRow>();
  const update = (
    environmentId: EnvironmentId | null,
    label: string,
    change: Partial<UpdateEverythingRow>,
  ) => {
    const row = rows.get(environmentId) ?? {
      environmentId,
      label,
      app: null,
      skipped: null,
      providers: [],
    };
    rows.set(environmentId, { ...row, ...change });
  };
  if (plan.localVersion) {
    if (plan.localMachines.length === 0) {
      update(null, resolve(msg("This app")), { app: "this-app" });
    }
    for (const machine of plan.localMachines) {
      update(machine.environmentId, machine.label, { app: "this-app" });
    }
  }
  for (const server of plan.servers) {
    update(server.environmentId, server.serverLabel, {
      app: server.selfUpdate === "desktop-managed" ? "desktop-app" : "server",
      ...(server.serverProduct === "t3code" ? { serverProduct: server.serverProduct } : {}),
      targetVersion: server.targetVersion,
    });
  }
  for (const machine of plan.providerMachines) {
    update(machine.environmentId, machine.label, { providers: machine.providers });
  }
  for (const machine of plan.pluginMachines ?? []) {
    update(machine.environmentId, machine.label, { plugins: machine.plugins });
  }
  for (const machine of plan.skipped) {
    update(machine.environmentId, machine.label, { skipped: machine.reason });
  }

  return {
    summary,
    // Only a server moves to this release; a desktop host reinstalls its own track's newest build,
    // so naming the target here would claim a version it will not install.
    version:
      plan.localVersion ??
      plan.servers.find(
        (server) => server.serverProduct !== "t3code" && server.selfUpdate !== "desktop-managed",
      )?.targetVersion ??
      plan.deployServers?.find((host) => host.skipped === null)?.targetVersion ??
      null,
    providerCount,
    rows: [
      ...Array.from(rows.values()),
      ...(plan.deployServers ?? []).map((host) => ({
        environmentId: host.environmentId,
        label: host.host,
        app: null,
        providers: [],
        skipped: host.skipped,
        deployServer: host,
      })),
      ...(plan.relays ?? []).map((relay) => ({
        environmentId: relay.environmentId,
        label: relay.host,
        app: null,
        providers: [],
        skipped: relay.skipped,
        relay,
      })),
    ],
  };
}
