import { resolveEnvironmentMachineKind, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { hostOf, useT3ConnectDevices } from "~/state/t3Connect";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { EnvironmentRow } from "./EnvironmentRow";

/**
 * Rows for the machines on the bridge's T3 Connect account that this app has not saved, shown
 * in the Environments list. T3 Connect only supplies the address; pairing still needs a code.
 */
export function T3ConnectDeviceRows({
  savedEnvironmentIds,
  onPair,
}: {
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onPair: (prefill: AddEnvironmentPrefill) => void;
}) {
  const gt = useGT();
  const { signedIn, devices, error } = useT3ConnectDevices();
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
          onClick={() =>
            onPair({
              environmentId: device.environmentId,
              label: device.label,
              host: device.httpBaseUrl,
            })
          }
        >
          {gt("Pair…")}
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
