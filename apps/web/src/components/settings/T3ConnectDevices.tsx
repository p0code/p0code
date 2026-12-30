import {
  resolveEnvironmentMachineKind,
  type BridgeDevice,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EllipsisIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { useConnectMachine } from "./useConnectMachine";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { hostOf, useT3ConnectDevices } from "~/state/t3Connect";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { EnvironmentRow } from "./EnvironmentRow";

/**
 * Rows for the machines on the bridge's T3 Connect account that this app has not saved, shown
 * in the Environments list. Connect has the bridge fetch a pairing code from the machine and
 * redeems it. Manual pairing opens the add dialog only when explicitly selected.
 */
export function T3ConnectDeviceRows({
  savedEnvironmentIds,
  onPair,
}: {
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onPair: (prefill: AddEnvironmentPrefill) => void;
}) {
  const gt = useGT();
  const { bridgeEnvironmentId, signedIn, devices, error } = useT3ConnectDevices();
  const connectMachine = useConnectMachine({
    bridgeEnvironmentId,
    relayEnvironmentId: bridgeEnvironmentId,
  });
  const [connecting, setConnecting] = useState<EnvironmentId | null>(null);

  const [failures, setFailures] = useState<ReadonlyMap<EnvironmentId, string>>(new Map());

  const connect = async (device: BridgeDevice) => {
    if (bridgeEnvironmentId === null) return;
    setConnecting(device.environmentId);
    setFailures((previous) => {
      if (!previous.has(device.environmentId)) return previous;
      const next = new Map(previous);
      next.delete(device.environmentId);
      return next;
    });
    const result = await connectMachine({
      environmentId: device.environmentId,
      host: device.httpBaseUrl,
      label: device.label,
      source: "t3-connect",
    });
    setConnecting(null);
    if (result.type === "connected") {
      toastManager.add({ type: "success", title: gt`Environment connected` });
    } else if (result.type === "needs-code" && result.message !== null) {
      const message = result.message;
      setFailures((previous) => new Map(previous).set(device.environmentId, message));
    }
  };

  if (!signedIn) return null;
  if (error !== null) {
    return (
      <EnvironmentRow
        kind={resolveEnvironmentMachineKind(null)}
        label={gt`Could not list T3 Connect devices`}
        dimmed
        subtitle={<span className="min-w-0 truncate">{error}</span>}
      />
    );
  }
  return devices
    .filter((device) => !device.current && !savedEnvironmentIds.has(device.environmentId))
    .map((device) => {
      const failure = failures.get(device.environmentId);
      const busy = connecting !== null;
      const isConnecting = connecting === device.environmentId;
      const showManual = failure !== undefined || bridgeEnvironmentId === null || !device.online;
      const pairWithCode = () =>
        onPair({
          environmentId: device.environmentId,
          label: device.label,
          host: device.httpBaseUrl,
        });

      return (
        <EnvironmentRow
          key={device.environmentId}
          kind={resolveEnvironmentMachineKind(null)}
          label={device.label}
          dimmed={!device.online}
          detail={
            failure !== undefined && (
              <p role="alert" className="mt-1 text-xs text-muted-foreground">
                {failure}
              </p>
            )
          }
          subtitle={
            <span className="min-w-0 truncate">
              {[
                hostOf(device.httpBaseUrl),
                device.online ? gt`Online` : gt`Offline`,
                gt`T3 Connect`,
              ].join(" · ")}
            </span>
          }
        >
          {bridgeEnvironmentId !== null && (
            <Button
              size="xs"
              variant={showManual ? "ghost-muted" : "default"}
              disabled={busy}
              onClick={() => void connect(device)}
            >
              {isConnecting ? (
                <Spinner size="sm" />
              ) : failure !== undefined ? (
                gt`Retry`
              ) : (
                gt`Connect`
              )}
            </Button>
          )}
          {showManual ? (
            <Button size="xs" disabled={busy} onClick={pairWithCode}>
              {gt`Pair with code`}
            </Button>
          ) : (
            <Menu>
              <MenuTrigger
                disabled={busy}
                render={
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={gt`More actions for ${{ label: device.label }}`}
                  />
                }
              >
                <EllipsisIcon className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem disabled={busy} onClick={pairWithCode}>{gt`Pair with code`}</MenuItem>
              </MenuPopup>
            </Menu>
          )}
        </EnvironmentRow>
      );
    });
}

export function T3ConnectRefreshButton() {
  const gt = useGT();
  const { signedIn, isPending, refresh } = useT3ConnectDevices();
  if (!signedIn) return null;
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      aria-label={gt`Refresh T3 Connect`}
      title={gt`Refresh T3 Connect`}
      disabled={isPending}
      onClick={refresh}
    >
      {isPending ? <Spinner size="sm" /> : <RefreshCwIcon className="size-3.5" />}
    </Button>
  );
}
