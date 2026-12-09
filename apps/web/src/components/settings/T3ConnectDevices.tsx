import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  resolveEnvironmentMachineKind,
  type BridgeDevice,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { connectPairing } from "~/connection/onboarding";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { serverEnvironment } from "~/state/server";
import { hostOf, useT3ConnectDevices } from "~/state/t3Connect";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { EnvironmentRow } from "./EnvironmentRow";

/**
 * Rows for the machines on the bridge's T3 Connect account that this app has not saved, shown
 * in the Environments list. Connect has the bridge fetch a pairing code from the machine and
 * redeems it; when that fails the add dialog opens on the machine's address for a code by hand.
 */
export function T3ConnectDeviceRows({
  savedEnvironmentIds,
  onPair,
}: {
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onPair: (prefill: AddEnvironmentPrefill) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { bridgeEnvironmentId, signedIn, devices, error } = useT3ConnectDevices();
  const requestCode = useAtomCommand(serverEnvironment.t3ConnectPair, { reportFailure: false });
  const redeem = useAtomCommand(connectPairing, { reportFailure: false });
  const [connecting, setConnecting] = useState<EnvironmentId | null>(null);

  const connect = async (device: BridgeDevice) => {
    const prefill = {
      environmentId: device.environmentId,
      label: device.label,
      host: device.httpBaseUrl,
    };
    if (bridgeEnvironmentId === null) return onPair(prefill);
    setConnecting(device.environmentId);
    const code = await requestCode({
      environmentId: bridgeEnvironmentId,
      input: { environmentId: device.environmentId },
    });
    const result =
      code._tag === "Success"
        ? await redeem({ ...code.value, expectedEnvironmentId: device.environmentId })
        : code;
    setConnecting(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt("Environment connected") });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "warning",
      title: gt("Pair with a code instead"),
      description:
        failure instanceof Error ? (thrownErrorMessage(failure, m) ?? failure.message) : undefined,
    });
    onPair(prefill);
  };

  if (!signedIn) return null;
  if (error !== null) {
    return (
      <EnvironmentRow
        kind={resolveEnvironmentMachineKind(null)}
        label={gt("Could not list T3 Connect devices")}
        dimmed
        subtitle={<span className="min-w-0 truncate">{error}</span>}
      />
    );
  }
  return devices
    .filter((device) => !device.current && !savedEnvironmentIds.has(device.environmentId))
    .map((device) => (
      <EnvironmentRow
        key={device.environmentId}
        kind={resolveEnvironmentMachineKind(null)}
        label={device.label}
        dimmed={!device.online}
        subtitle={
          <span className="min-w-0 truncate">
            {[
              hostOf(device.httpBaseUrl),
              device.online ? gt("Online") : gt("Offline"),
              gt("T3 Connect"),
            ].join(" · ")}
          </span>
        }
      >
        <Button
          size="xs"
          variant="outline"
          disabled={connecting !== null}
          onClick={() => void connect(device)}
        >
          {connecting === device.environmentId ? <Spinner size="sm" /> : gt("Connect")}
        </Button>
      </EnvironmentRow>
    ));
}

export function T3ConnectRefreshButton() {
  const gt = useGT();
  const { signedIn, isPending, refresh } = useT3ConnectDevices();
  if (!signedIn) return null;
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      aria-label={gt("Refresh T3 Connect")}
      title={gt("Refresh T3 Connect")}
      disabled={isPending}
      onClick={refresh}
    >
      {isPending ? <Spinner size="sm" /> : <RefreshCwIcon className="size-3.5" />}
    </Button>
  );
}
