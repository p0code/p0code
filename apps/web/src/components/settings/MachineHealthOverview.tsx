import { useAtomValue } from "@effect/atom-react";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import { isSubagentShellActive } from "@t3tools/client-runtime/state/thread-subagents";
import { AuthOrchestrationReadScope, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";
import { resolveServerConfigVersionMismatch } from "~/versionSkew";
import { MachineLoadGauges, useMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { EnvironmentRow } from "./EnvironmentRow";
import { savedBackendStatus } from "./SavedEnvironmentRows";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** Every switched-on machine's connection, work and live load. Samples only while the page shows it. */
export function MachineHealthOverview() {
  const searchableSetting = useSearchableSetting();
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const machines = orderPinnedEnvironmentsFirst(
    environments.filter((environment) => environment.entry.enabled),
    (environment) => environment.environmentId === primaryId || environment.pinned,
  );
  if (machines.length === 0) return null;
  return (
    <SettingsSection {...searchableSetting("machine-health")}>
      {machines.map((environment) => (
        <MachineHealthRow key={environment.environmentId} environment={environment} />
      ))}
    </SettingsSection>
  );
}

function MachineHealthRow({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, serverConfig } = environment;
  const connected = environment.connection.phase === "connected";
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope) && connected;
  const load = useMachineLoad(environmentId, canRead);
  const activeThreads = useAtomValue(
    environmentThreadShells.environmentThreadsAtom(environmentId),
    (threads) => threads.filter(isSubagentShellActive).length,
  );
  const status = savedBackendStatus(environment, messages);
  const mismatch = resolveServerConfigVersionMismatch(serverConfig, messages);
  const details = [
    canRead
      ? gt`${plural(
          { count: activeThreads },
          {
            one: part`${{ count: activeThreads }} active thread`,
            other: part`${{ count: activeThreads }} active threads`,
          },
        )}`
      : null,
    mismatch
      ? gt`Update available: ${{ serverVersion: mismatch.serverVersion }} → ${{ clientVersion: mismatch.clientVersion }}`
      : (serverConfig?.environment.serverVersion ?? null),
  ].filter((detail) => detail !== null);
  return (
    <EnvironmentRow
      kind={resolveEnvironmentMachineKind(serverConfig ?? null)}
      label={environment.label}
      subtitle={
        <>
          <span className={cn(status.tone === "error" && "text-destructive")}>{status.text}</span>
          {details.map((detail) => ` · ${detail}`).join("")}
        </>
      }
      detail={
        load === null ? null : (
          // The gauges' own row padding lines their labels up with the machine's name.
          <div className="-mx-2.5 mt-1">
            <MachineLoadGauges
              environmentId={environmentId}
              load={load}
              className="sm:grid-cols-[repeat(3,auto_minmax(1.5rem,1fr)_auto)]"
            />
          </div>
        )
      }
    />
  );
}
