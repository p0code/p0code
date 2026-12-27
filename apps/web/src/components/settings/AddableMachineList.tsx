import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { RefreshCwIcon, ServerIcon } from "lucide-react";

import type { AddableMachine } from "~/state/addableMachines";
import { hostOf } from "~/state/t3Connect";
import { Button } from "../ui/button";
import { DiscoveryList, DiscoveryListRow } from "../ui/discovery-list";
import { Spinner } from "../ui/spinner";

/** The reachable machines on the user's connected accounts that this app has not added yet. */
export function AddableMachineList({
  machines,
  someUnreachable,
  hasAccount,
  isPending,
  error,
  refresh,
  connectingId,
  disabled,
  onSelect,
}: {
  readonly machines: ReadonlyArray<AddableMachine>;
  readonly someUnreachable: boolean;
  readonly hasAccount: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
  readonly connectingId: EnvironmentId | null;
  readonly disabled: boolean;
  readonly onSelect: (machine: AddableMachine) => void;
}) {
  const gt = useGT();
  const sharesLabel = (machine: AddableMachine) =>
    machines.some(
      (other) => other.environmentId !== machine.environmentId && other.label === machine.label,
    );
  return (
    <section className="space-y-2" aria-label={gt`Your machines`}>
      <div className="flex h-7 items-center justify-between">
        <h3 className="text-sm font-medium text-foreground">
          <T>Your machines</T>
        </h3>
        {hasAccount || error !== null ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Refresh machines`}
            disabled={isPending || disabled}
            onClick={refresh}
          >
            {isPending ? <Spinner size="sm" /> : <RefreshCwIcon className="size-3.5" />}
          </Button>
        ) : null}
      </div>
      {machines.length > 0 ? (
        <DiscoveryList>
          {machines.map((machine) => {
            const source = machine.source === "t3-connect" ? gt`T3 Connect` : gt`Self-hosted relay`;
            return (
              <DiscoveryListRow
                key={machine.environmentId}
                icon={<ServerIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
                title={machine.label ?? gt`Unnamed machine`}
                // Addresses can be opaque, so one appears only to tell same-named machines apart.
                description={sharesLabel(machine) ? `${source} · ${hostOf(machine.host)}` : source}
                disabled={disabled}
                onClick={() => onSelect(machine)}
                action={
                  machine.environmentId === connectingId ? (
                    <Spinner size="sm" />
                  ) : (
                    <span aria-hidden className="shrink-0 text-xs font-medium text-foreground">
                      {gt`Connect`}
                    </span>
                  )
                }
              />
            );
          })}
        </DiscoveryList>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {machines.length === 0 && error === null ? (
        <p className="text-xs text-muted-foreground">
          {isPending
            ? gt`Looking for your machines…`
            : !hasAccount
              ? gt`Connect T3 Connect or a self-hosted relay in Settings → Environments to see your machines here.`
              : someUnreachable
                ? null
                : gt`No other machines to add.`}
        </p>
      ) : null}
      {someUnreachable && !isPending ? (
        <p className="text-xs text-muted-foreground">
          <T>Some machines on your accounts did not answer. Check that they are running.</T>
        </p>
      ) : null}
    </section>
  );
}
