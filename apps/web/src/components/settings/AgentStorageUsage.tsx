import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type StorageUsage,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { ensureLocalApi } from "../../localApi";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { useSettingsSearchTarget, useSettingsSearchTargetId } from "./settingsLayout";

/** Linking to `/settings/about` with this hash scrolls to the machine's storage and measures it. */
export const agentStorageTargetId = (environmentId: EnvironmentId) => `storage-${environmentId}`;

/** Settings lists a machine's storage only when it has the RPC and the session may read diagnostics. */
export function useCanOpenAgentStorage(environmentId: EnvironmentId): boolean {
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.agentStorage === true;
  return useEnvironmentScope(environmentId, AuthDiagnosticsReadScope) && supported;
}

export function AgentStorageUsage({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const gt = useGT();
  const inspect = useAtomCommand(serverEnvironment.inspectStorage);
  const purge = useAtomCommand(serverEnvironment.purgeAgentStorage);
  const allowed = useAtomValue(serverEnvironment.purgeAgentStorage.permissionAtom(environmentId));
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  const targetId = agentStorageTargetId(environmentId);
  const targetRef = useSettingsSearchTarget<HTMLElement>(targetId);
  const linkedHere = useSettingsSearchTargetId() === targetId;
  const scan = async () => {
    const result = await inspect({ environmentId, input: {} });
    setUsage(result._tag === "Success" ? result.value : null);
    if (result._tag !== "Success") {
      const error = gt`Could not measure storage.`;
      setStatus((previous) => [previous, error].filter(Boolean).join(" "));
    }
  };
  const purgeAndScan = async (remove: boolean) => {
    if (remove && usage) {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        gt`Remove up to ${{ size: formatBytes(usage.reclaimable) }} of cached npm downloads and verified device tool installations on ${{ machine: label }}?`,
        { variant: "destructive" },
      );
      if (!confirmed) return;
      const result = await purge({ environmentId, input: { plan: usage.plan } });
      const recovered =
        result._tag === "Success"
          ? gt`Recovered ${{ size: formatBytes(result.value.bytesFreed) }}.`
          : "";
      const failure =
        result._tag !== "Success" || result.value.failed
          ? gt`Cleanup failed. Refresh and try again.`
          : "";
      setStatus([recovered, failure].filter(Boolean).join(" "));
    }
    await scan();
  };
  const run = async (remove: boolean) => {
    if (pending) return;
    setPending(true);
    setStatus("");
    await purgeAndScan(remove).catch(() => setStatus(gt`Cleanup failed. Refresh and try again.`));
    setPending(false);
  };
  return (
    <section
      ref={(section) => {
        targetRef(section);
        // A "see what's using space" link lands here, so measuring takes no second click.
        if (section && linkedHere && !pending) void run(false);
      }}
      id={targetId}
      tabIndex={-1}
      className="space-y-3 px-3 py-3 text-sm sm:px-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-medium">{gt`Storage on ${{ machine: label }}`}</h2>
        <Button variant="outline" size="sm" disabled={pending} onClick={() => void run(false)}>
          {pending ? gt`Working…` : usage ? gt`Refresh` : gt`Measure storage`}
        </Button>
      </div>
      {usage && (
        <>
          <div className="font-medium tabular-nums">
            {gt`${{ size: formatBytes(Object.values(usage.sizes).reduce((sum, n) => sum + n, 0)) }} in the p0code home folder`}
          </div>
          <dl className="flex flex-wrap gap-x-7 gap-y-2">
            {(
              [
                [gt`User data`, usage.sizes.userdata],
                [gt`Worktrees and scratch`, usage.sizes.worktrees],
                [gt`Tools`, usage.sizes.tools],
                [gt`Caches`, usage.sizes.caches],
                [gt`Other`, usage.sizes.other],
              ] as const
            ).map(([name, bytes]) => (
              <div key={name}>
                <dt className="text-muted-foreground">{name}</dt>
                <dd className="tabular-nums">{formatBytes(bytes)}</dd>
              </div>
            ))}
          </dl>
          {allowed && (
            <Button
              variant="outline"
              size="sm"
              disabled={pending || !usage.reclaimable}
              onClick={() => void run(true)}
            >
              {gt`Purge agent cache and dependencies (${{ size: formatBytes(usage.reclaimable) }})`}
            </Button>
          )}
          {usage.busy && (
            <p className="text-muted-foreground">
              {gt`Cleanup is paused while threads are active.`}
            </p>
          )}
        </>
      )}
      <p role="status" className="text-muted-foreground">
        {status}
      </p>
    </section>
  );
}
