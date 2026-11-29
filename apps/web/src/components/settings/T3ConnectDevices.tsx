import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { hostOf, useT3ConnectDevices } from "~/state/t3Connect";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * The other environments on the bridge's T3 Connect account, as app.t3.codes lists them. Each
 * one this app has not saved can be added at its T3 Connect address.
 */
export function T3ConnectDevices({
  savedEnvironmentIds,
  onAdd,
}: {
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onAdd: (prefill: AddEnvironmentPrefill) => void;
}) {
  const gt = useGT();
  const { signedIn, devices, error, isPending, refresh } = useT3ConnectDevices();
  if (!signedIn) return null;
  const others = devices.filter((device) => !device.current);
  return (
    <SettingsSection
      id="t3-connect-devices"
      title={gt("T3 Connect")}
      headerAction={
        <Button size="xs" variant="ghost-muted" disabled={isPending} onClick={refresh}>
          {isPending ? <Spinner size="sm" /> : null}
          <T>Refresh</T>
        </Button>
      }
    >
      {error !== null ? (
        <SettingsRow title={gt("Could not list T3 Connect devices")} description={error} />
      ) : others.length === 0 ? (
        <SettingsRow
          title={isPending ? gt("Looking for devices…") : gt("No other devices")}
          description={
            isPending
              ? undefined
              : gt("Link another machine to your T3 Connect account and it shows up here.")
          }
        />
      ) : (
        others.map((device) => (
          <SettingsRow
            key={device.environmentId}
            title={device.label}
            description={
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className={
                    device.online
                      ? "size-1.5 shrink-0 rounded-full bg-success"
                      : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                  }
                />
                <span className="truncate">
                  {device.online ? gt("Online") : gt("Offline")} · {hostOf(device.httpBaseUrl)}
                </span>
              </span>
            }
            control={
              savedEnvironmentIds.has(device.environmentId) ? (
                <Badge variant="outline" size="sm">
                  <T>Added</T>
                </Badge>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    onAdd({
                      environmentId: device.environmentId,
                      label: device.label,
                      host: device.httpBaseUrl,
                    })
                  }
                >
                  <T>Connect</T>
                </Button>
              )
            }
          />
        ))
      )}
    </SettingsSection>
  );
}
