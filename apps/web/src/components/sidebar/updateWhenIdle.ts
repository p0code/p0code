import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { desktopUpdateStateAtom } from "~/state/desktopUpdate";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { environmentShell, expectsPrimaryEnvironment } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";
import { canUpdateServer, type ServerUpdateTarget } from "../ServerUpdateAction";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { collectServerUpdateTargets, localAppKey, serverUpdateKey } from "./updateEverything.logic";
import { updateRunActiveAtom } from "./updateEverythingRun";
import { isHostedByThisApp } from "./useUpdateEverything";

/** A queued message or a finished turn's wake can start a run moments after the last one ends. */
const IDLE_HOLD_MS = 5_000;

type Get = <A>(atom: Atom.Atom<A>) => A;

/** An update that waits until nothing it would restart is at work. Kept in memory only, so it never
 * outlives the window the user confirmed it in. */
export interface IdleUpdate {
  readonly key: string;
  readonly label: string;
  /** Null for this app, whose restart stops every server it hosts. */
  readonly environmentId: EnvironmentId | null;
  readonly start: () => Promise<void>;
}

/** Running threads, or why the update is held; "ready" when nothing holds it. */
export type IdleUpdateWait = number | "disconnected" | "machines" | "update" | "ready";

const idleUpdatesAtom = Atom.make<ReadonlyArray<IdleUpdate>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("idle-updates"),
);

const LIVE_THREAD_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

/** Wider than "running": a restart also drops a question, a queued message or awaited work. A dev
 * server left in the background holds nothing. */
export const threadHoldsRestart = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "status"
    | "activityRunStatus"
    | "pendingRuntimeRequest"
    | "pendingBackgroundTasks"
    | "runningSubagentCount"
  >,
) =>
  LIVE_THREAD_STATUSES.has(thread.status) ||
  (thread.activityRunStatus ?? null) !== null ||
  thread.pendingRuntimeRequest !== null ||
  (thread.runningSubagentCount ?? 0) > 0 ||
  backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);

export const busyThreadCountAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentThreadShells.environmentThreadsAtom(environmentId)).filter(threadHoldsRestart)
        .length,
  ).pipe(Atom.withLabel(`idle-updates-busy-threads:${environmentId}`)),
);

/** Threads at work on every machine the update restarts. Null while any of them is out of sync,
 * since a cached thread list cannot prove that a machine is idle. */
function countBusyThreads(update: IdleUpdate, get: Get): number | null {
  const presentations = get(environmentPresentations.presentationsAtom);
  const environmentIds =
    update.environmentId !== null
      ? [update.environmentId]
      : Array.from(presentations).flatMap(([id, presentation]) =>
          isHostedByThisApp(presentation) ? [id] : [],
        );
  if (update.environmentId === null) {
    // A local server that is still starting has no entry yet, but the restart stops it too.
    const hosted = window.desktopBridge?.getLocalEnvironmentBootstraps().length ?? 0;
    if (environmentIds.length < Math.max(hosted, expectsPrimaryEnvironment() ? 1 : 0)) return null;
  }
  let busy = 0;
  for (const id of environmentIds) {
    if (
      presentations.get(id)?.connection.phase !== "connected" ||
      get(environmentShell.statusAtom(id)) !== "live" ||
      !get(environmentShell.hasSnapshotAtom(id))
    )
      return null;
    busy += get(busyThreadCountAtom(id));
  }
  return busy;
}

function resolveIdleUpdateWait(update: IdleUpdate, get: Get): IdleUpdateWait {
  const busy = countBusyThreads(update, get);
  if (busy === null) return "disconnected";
  if (busy > 0) return busy;
  if (update.environmentId === null) {
    // Restarting this app would forget the machines that still wait.
    if (get(idleUpdatesAtom).some((other) => other.environmentId !== null)) return "machines";
    const status = AsyncResult.getOrElse(get(desktopUpdateStateAtom), () => null)?.status;
    if (status === "checking" || status === "downloading") return "update";
  }
  return get(updateRunActiveAtom) ? "update" : "ready";
}

const idleUpdateViewsAtom = Atom.make((get) =>
  get(idleUpdatesAtom).map((update) => ({ update, wait: resolveIdleUpdateWait(update, get) })),
).pipe(Atom.withLabel("idle-update-views"));

const readyKeyAtom = Atom.make(
  (get) => get(idleUpdateViewsAtom).find(({ wait }) => wait === "ready")?.update.key ?? null,
).pipe(Atom.withLabel("idle-updates-ready"));

export const useIdleUpdateViews = () => useAtomValue(idleUpdateViewsAtom);
export const useIdleUpdates = () => useAtomValue(idleUpdatesAtom);

export function cancelIdleUpdates(keys: ReadonlySet<string>): void {
  appAtomRegistry.update(idleUpdatesAtom, (updates) =>
    updates.some(({ key }) => keys.has(key))
      ? updates.filter(({ key }) => !keys.has(key))
      : updates,
  );
}

function startReadyUpdate(key: string): void {
  const update = appAtomRegistry.get(idleUpdatesAtom).find((candidate) => candidate.key === key);
  if (!update || resolveIdleUpdateWait(update, (atom) => appAtomRegistry.get(atom)) !== "ready") {
    return;
  }
  // Leaving the queue first is what makes it start only once.
  cancelIdleUpdates(new Set([key]));
  void update.start();
}

let watching = false;
function watchIdleUpdates(): void {
  if (watching) return;
  watching = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  appAtomRegistry.subscribe(
    readyKeyAtom,
    (key) => {
      clearTimeout(timer);
      if (key !== null) timer = setTimeout(() => startReadyUpdate(key), IDLE_HOLD_MS);
    },
    { immediate: true },
  );
}

function enqueue(update: IdleUpdate): void {
  appAtomRegistry.update(idleUpdatesAtom, (updates) => [
    ...updates.filter(({ key }) => key !== update.key),
    update,
  ]);
  watchIdleUpdates();
}

/** Asked again right before the restart, since downloading takes a while. Work that started since
 * puts the update back in the queue. */
function holdWhileBusy(update: IdleUpdate): boolean {
  if (countBusyThreads(update, (atom) => appAtomRegistry.get(atom)) === 0) return false;
  enqueue(update);
  return true;
}

function reportNotUpdated(label: string, description: string): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg`${{ serverLabel: label }} not updated`),
      description,
    }),
  );
}

const SERVER_CHANGED = msg("Server changed or disconnected. Check for updates again.");

/** Whether the reviewed update still applies: a refusal to show, or null when it is already done. */
function recheckServer(
  target: ServerUpdateTarget,
  reviewedVersion: string | undefined,
): "start" | { readonly refusal: string | null } {
  const { environmentId, targetVersion } = target;
  const presentation = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(environmentId);
  const config = presentation?.serverConfig;
  if (!presentation || !config) return { refusal: m(SERVER_CHANGED) };
  const version = config.environment.serverVersion;
  if (version !== reviewedVersion) {
    return {
      refusal: compareSemverVersions(version, targetVersion) >= 0 ? null : m(SERVER_CHANGED),
    };
  }
  const { targets, skipped } = collectServerUpdateTargets(
    [
      {
        environmentId,
        label: target.serverLabel,
        serverConfig: config,
        t3ReleaseVersion: targetVersion,
        connected: presentation.connection.phase === "connected",
        turnedOff: !presentation.entry.enabled,
        hostedByThisApp: isHostedByThisApp(presentation),
        canMaintain: canUpdateServer(
          appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
        ),
        updateState: appAtomRegistry.get(serverEnvironment.updateStateAtom(environmentId)),
      },
    ],
    targetVersion,
  );
  return targets.length > 0 ? "start" : { refusal: skipped[0]?.reason ?? null };
}

export function updateServerWhenIdle(
  target: ServerUpdateTarget,
  run: (hold: () => boolean) => Promise<void>,
): void {
  const reviewedVersion = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(target.environmentId)?.serverConfig?.environment.serverVersion;
  const update: IdleUpdate = {
    key: serverUpdateKey(target.environmentId),
    label: target.serverLabel,
    environmentId: target.environmentId,
    start: async () => {
      const verdict = recheckServer(target, reviewedVersion);
      if (verdict === "start") await run(() => holdWhileBusy(update));
      else if (verdict.refusal !== null) reportNotUpdated(target.serverLabel, verdict.refusal);
    },
  };
  enqueue(update);
}

export function updateThisAppWhenIdle(
  label: string,
  version: string,
  run: (action: "download" | "install", hold: () => boolean) => Promise<void>,
): void {
  const update: IdleUpdate = {
    key: localAppKey,
    label,
    environmentId: null,
    start: async () => {
      const state = AsyncResult.getOrElse(appAtomRegistry.get(desktopUpdateStateAtom), () => null);
      const action = state === null ? "none" : resolveDesktopUpdateButtonAction(state);
      if (
        state === null ||
        action === "none" ||
        getDesktopUpdateDownloadedVersion(state) !== version
      ) {
        reportNotUpdated(label, m(msg("The available update changed. Review updates again.")));
        return;
      }
      await run(action, () => holdWhileBusy(update));
    },
  };
  enqueue(update);
}
