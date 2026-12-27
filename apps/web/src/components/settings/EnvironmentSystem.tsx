import { useAtomValue } from "@effect/atom-react";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type HostResourcesSnapshot,
  worstHostPressureLevel,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { type LiveHostResources, useLiveHostResources } from "~/hooks/useLiveHostResources";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { environmentHostPressureAtom } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import { screenRouteAtom } from "~/state/screenRoute";
import { MacScreen } from "../screenShare/MacScreen";
import { hostPressureTone, percentOf } from "../chat/ThreadDetailsMachineLoad.logic";
import type { UsageTone } from "../chat/ThreadDetailsUsage";
import { ServerUpdateAction } from "../ServerUpdateAction";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { agentStorageTargetId, useCanOpenAgentStorage } from "./AgentStorageUsage";
import { platformLabel, systemDrives } from "./environmentSystem.logic";

/** One machine's live status, drives and maintenance. It polls the machine while mounted. */
export function EnvironmentSystem({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const m = useMessages();
  const resources = useLiveHostResources(environment.environmentId);
  const screenRoute = useAtomValue(screenRouteAtom(environment.environmentId));
  const online = environment.connection.phase === "connected";
  const platform = environment.serverConfig?.environment.platform;
  const facts = [
    platform ? platformLabel(platform) : null,
    resources.status === "ready" && resources.snapshot.uptimeSeconds !== undefined
      ? gt`Up ${{ duration: formatDuration(resources.snapshot.uptimeSeconds * 1000, m) }}`
      : null,
  ].filter((fact) => fact !== null);
  return (
    <div className="@container space-y-3 text-xs">
      <SystemSection title={gt({ context: "heading: a machine's live status" })`System`}>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full",
                online ? "bg-success" : "bg-muted-foreground/50",
              )}
            />
            {online
              ? gt({ context: "machine status" })`Online`
              : environment.entry.enabled
                ? connectionStatusTitle(environment.connection, m)
                : gt({ context: "environment switched off" })`Off`}
          </span>
          {facts.map((fact) => (
            <span key={fact}>{fact}</span>
          ))}
        </p>
        {resources.status === "ready" ? (
          <LoadMeters environmentId={environment.environmentId} snapshot={resources.snapshot} />
        ) : (
          <SystemNotice status={resources.status} />
        )}
      </SystemSection>
      {resources.status === "ready" ? (
        <Drives environmentId={environment.environmentId} snapshot={resources.snapshot} />
      ) : null}
      {online && screenRoute === "mac-screen" ? (
        <SystemSection title={gt`Mac screen`}>
          <MacScreen environmentId={environment.environmentId} />
        </SystemSection>
      ) : null}
      <Maintenance environment={environment} />
    </div>
  );
}

function SystemSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-1.5">
      <h4 className="font-medium text-foreground">{title}</h4>
      {children}
    </section>
  );
}

function SystemNotice({
  status,
}: {
  readonly status: Exclude<LiveHostResources["status"], "ready">;
}) {
  const gt = useGT();
  const text = {
    disconnected: gt`Connect to this machine to see its CPU, memory and drives.`,
    unsupported: gt`This server does not report CPU, memory or drives. Update it to see them.`,
    denied: gt`This device's permissions do not include system details.`,
    loading: gt`Loading…`,
    failed: gt`Could not read system details from this machine.`,
  }[status];
  return <p className="text-muted-foreground">{text}</p>;
}

/** Rows share their columns through the parent grid, so bars and numbers line up. */
const METER_GRID =
  "grid grid-cols-[minmax(0,auto)_minmax(2rem,1fr)_auto] items-center gap-x-3 gap-y-1.5 @md:max-w-xl";

function Meter({
  label,
  name,
  percent,
  tone,
  value,
  detail,
}: {
  readonly label: ReactNode;
  readonly name: string;
  readonly percent: number | null;
  readonly tone: UsageTone;
  readonly value: string;
  readonly detail?: string;
}) {
  return (
    <div className="col-span-3 grid grid-cols-subgrid items-center">
      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">{label}</span>
      {percent === null ? (
        <span />
      ) : (
        <div
          role="meter"
          aria-label={name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={detail === undefined ? value : `${value}, ${detail}`}
          className="h-1 overflow-hidden rounded-full bg-muted-foreground/20 forced-colors:outline"
        >
          <div
            className={cn(
              "h-full rounded-full forced-colors:bg-[Highlight]",
              tone === "error"
                ? "bg-error"
                : tone === "warning"
                  ? "bg-warning"
                  : "bg-muted-foreground",
            )}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      <span className="text-end whitespace-nowrap tabular-nums">
        <span
          className={cn(
            "text-foreground",
            tone === "error" && "text-error-foreground",
            tone === "warning" && "text-warning-foreground",
          )}
        >
          {value}
        </span>
        {detail === undefined ? null : (
          <span className="block text-muted-foreground @md:ms-2 @md:inline">{detail}</span>
        )}
      </span>
    </div>
  );
}

const useHostPressure = (environmentId: EnvironmentId) =>
  useAtomValue(environmentHostPressureAtom, (pressures) => pressures.get(environmentId));

function LoadMeters({
  environmentId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: HostResourcesSnapshot;
}) {
  const gt = useGT();
  const pressure = useHostPressure(environmentId);
  const cpu = snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization);
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const cpuLabel = gt({ context: "machine load row label" })`CPU`;
  const memoryLabel = gt({ context: "machine load row label" })`Memory`;
  return (
    <div className={METER_GRID}>
      <Meter
        label={cpuLabel}
        name={cpuLabel}
        percent={cpu}
        // Storage stalls slow work down like a busy CPU does, so this row carries the worse one.
        tone={
          pressure === undefined
            ? null
            : hostPressureTone(
                worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }),
              )
        }
        value={cpu === null ? gt`Unavailable` : `${cpu}%`}
        detail={gt`${plural(
          { count: snapshot.cpuCount },
          {
            one: part`${{ count: snapshot.cpuCount }} CPU`,
            other: part`${{ count: snapshot.cpuCount }} CPUs`,
          },
        )}`}
      />
      <Meter
        label={memoryLabel}
        name={memoryLabel}
        percent={
          snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
        }
        tone={hostPressureTone(pressure?.memory)}
        value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
        detail={gt`${{ free: formatBytes(snapshot.availableMemoryBytes) }} free`}
      />
    </div>
  );
}

function Drives({
  environmentId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: HostResourcesSnapshot;
}) {
  const gt = useGT();
  const pressure = useHostPressure(environmentId);
  const drives = systemDrives(snapshot);
  return (
    <SystemSection title={gt`Drives`}>
      {drives.length === 0 ? (
        <p className="text-muted-foreground">{gt`This machine did not report any drives.`}</p>
      ) : (
        <div className={METER_GRID}>
          {drives.map((drive) => {
            const name = drive.name ?? gt`${{ product: "p0code" }} data`;
            return (
              <Meter
                key={drive.key}
                label={
                  <>
                    <span className="truncate">{name}</span>
                    {drive.holdsData && drive.name !== null ? (
                      <Badge size="sm" variant="secondary">
                        {gt`${{ product: "p0code" }} data`}
                      </Badge>
                    ) : null}
                  </>
                }
                name={name}
                percent={drive.usedPercent}
                // The server grades only the volumes it keeps its own data on.
                tone={drive.holdsData ? hostPressureTone(pressure?.disk) : null}
                value={`${formatBytes(drive.usedBytes)} / ${formatBytes(drive.totalBytes)}`}
                detail={gt`${{ free: formatBytes(drive.freeBytes) }} free`}
              />
            );
          })}
        </div>
      )}
    </SystemSection>
  );
}

function Maintenance({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label, serverConfig } = environment;
  const { phase } = environment.connection;
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const canMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canOpenStorage = useCanOpenAgentStorage(environmentId);
  const connected = phase === "connected";
  const updating = updateState.status === "running";
  const mismatch = resolveServerConfigVersionMismatch(serverConfig, m);
  const showUpdate = connected && mismatch !== null && !updating;
  const showReconnect = environment.entry.enabled && !connected && phase !== "unsupported";
  // Only the desktop app can start its own backend again; no server offers a remote restart.
  const showRestart =
    canMaintain &&
    environment.entry.target._tag === "PrimaryConnectionTarget" &&
    window.desktopBridge?.backend !== undefined;
  const showStorage = connected && canOpenStorage;
  if (!showUpdate && !showReconnect && !showRestart && !showStorage) return null;
  const serverLabel = gt({
    context: "names a T3 server inside sentences such as {serverLabel} updated",
  })`${{ label }} server`;
  return (
    <SystemSection title={gt`Maintenance`}>
      <div className="flex flex-wrap items-center gap-2">
        {showReconnect ? (
          <Button
            size="xs"
            variant="outline"
            disabled={phase === "connecting"}
            onClick={() => void retryNow(environmentId)}
          >
            {gt`Reconnect`}
          </Button>
        ) : null}
        {showUpdate ? (
          <ServerUpdateAction
            environmentId={environmentId}
            serverLabel={serverLabel}
            selfUpdate={resolveServerSelfUpdateCapability(serverConfig)}
            installation={serverConfig?.environment.capabilities.serverInstallation}
            desktopAppUpdate={supportsDesktopAppUpdate(serverConfig)}
            targetVersion={mismatch.clientVersion}
            label={
              updateState.status === "failed"
                ? gt`Retry update`
                : gt`Update to ${{ version: mismatch.clientVersion }}`
            }
            confirmMessage={gt`Update the ${{ serverLabel }} to ${{ version: mismatch.clientVersion }}? It restarts and reconnects. Running threads may be interrupted.`}
          />
        ) : null}
        {showRestart ? <RestartBackend label={label} disabled={updating} /> : null}
        {showStorage ? (
          <Button
            size="xs"
            variant="outline"
            render={<Link to="/settings/about" hash={agentStorageTargetId(environmentId)} />}
          >
            <T>Manage storage</T>
          </Button>
        ) : null}
      </div>
    </SystemSection>
  );
}

function RestartBackend({
  label,
  disabled,
}: {
  readonly label: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const [restarting, setRestarting] = useState(false);
  const restart = async () => {
    const backend = window.desktopBridge?.backend;
    if (backend === undefined) return;
    const confirmed = await requestConfirmDialog(
      gt`Restart the p0code backend on ${{ label }}? Running threads may be interrupted. The computer itself does not restart.`,
    );
    if (confirmed !== true) return;
    setRestarting(true);
    const result = await settlePromise(() => backend.control("restart"));
    setRestarting(false);
    const cause = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
    const error =
      result._tag === "Success"
        ? result.value.error
        : cause instanceof Error
          ? cause.message
          : gt`Backend action failed.`;
    if (error === null) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not restart the backend`,
        description: error,
      }),
    );
  };
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={disabled || restarting}
      onClick={() => void restart()}
    >
      {restarting ? gt`Restarting…` : gt`Restart backend…`}
    </Button>
  );
}
