import { SavedConnectionsNotice } from "../SavedConnectionsNotice";
import { useAtomValue } from "@effect/atom-react";
import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { type AddableMachine, useAddableMachines } from "~/state/addableMachines";
import {
  useProfileProjects,
  useProfileThreads,
  useProjects,
  useVisibleThreadShells,
} from "~/state/entities";
import {
  type EnvironmentPresentation,
  useDevicesSupported,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { hostOf } from "~/state/t3Connect";
import { useAtomCommand } from "~/state/use-atom-command";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import {
  connectionPhaseDotClassName,
  connectionPhasePingClassName,
  ConnectionStatusDot,
} from "../ConnectionStatusDot";
import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { AddEnvironmentDialog } from "../settings/AddEnvironmentDialog";
import { EnvironmentRow } from "../settings/EnvironmentRow";
import { savedBackendStatus } from "../settings/SavedEnvironmentRows";
import { useConnectMachine } from "../settings/useConnectMachine";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { joiningRelayOrigin, RelayWorkspaceSwitch } from "./RelayWorkspace";

/** Every machine this app knows, added or not, with this app's own environment first. */
export function DevicesPage() {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const joining = useAtomValue(joiningRelayOrigin);
  const primaryId = usePrimaryEnvironmentId();
  const relayEnvironmentId = useDevicesSupported() ? primaryId : null;
  const addable = useAddableMachines(relayEnvironmentId, true);
  const connectMachine = useConnectMachine({
    relayEnvironmentId,
    bridgeEnvironmentId: addable.bridgeEnvironmentId,
  });
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled, { reportFailure: false });
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const openEnvironment = useOpenEnvironment();
  const [busyId, setBusyId] = useState<EnvironmentId | null>(null);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [prefill, setPrefill] = useState<AddEnvironmentPrefill | null>(null);
  const [addError, setAddError] = useState<string | null>(null);

  const saved = environments.toSorted(
    (left, right) =>
      Number(right.environmentId === primaryId) - Number(left.environmentId === primaryId) ||
      left.label.localeCompare(right.label),
  );
  const available = addable.machines.map((machine) => ({
    ...machine,
    label: machine.label ?? gt`Unnamed machine`,
  }));
  const labels = [...saved, ...available].map(({ label }) => label);
  const sharesLabel = (label: string) => labels.indexOf(label) !== labels.lastIndexOf(label);

  // A saved machine can be connected over LAN while its relay route is offline.
  const knownHosts = new Set<string>();
  for (const env of saved) {
    for (const url of [
      env.displayUrl,
      env.serverConfig?.environment.publicOrigin,
      ...connectionRoutes(env.entry).map(routeHttpBaseUrl),
    ]) {
      if (url) knownHosts.add(hostOf(url));
    }
  }
  const unavailable = addable.offline.filter(({ host }) => !knownHosts.has(hostOf(host)));

  const connect = async (machine: AddableMachine) => {
    setBusyId(machine.environmentId);
    const result = await connectMachine(machine);
    setBusyId(null);
    if (result.type === "connected") {
      toastManager.add({ type: "success", title: gt`Environment connected` });
    } else if (result.type === "needs-code") {
      setAddError(result.message);
      setPrefill({
        environmentId: machine.environmentId,
        label: machine.label ?? hostOf(machine.host),
        host: machine.host,
      });
    }
  };
  const reconnect = async ({ environmentId, entry }: EnvironmentPresentation) => {
    setBusyId(environmentId);
    const result: AtomCommandResult<unknown, unknown> = entry.enabled
      ? await retryNow(environmentId)
      : await setEnabled({ environmentId, enabled: true });
    setBusyId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not connect`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      }),
    );
  };

  const renderAdded = (environment: EnvironmentPresentation) => {
    const { environmentId, label } = environment;
    const { phase } = environment.connection;
    const status = savedBackendStatus(environment, m);
    const connecting = phase === "connecting" && environment.entry.enabled;
    return (
      <EnvironmentRow
        key={environmentId}
        kind={resolveEnvironmentMachineKind(environment.serverConfig)}
        label={label}
        subtitle={
          <span className="flex min-w-0 items-center gap-1.5">
            <ConnectionStatusDot
              dotClassName={connectionPhaseDotClassName(phase)}
              pingClassName={connectionPhasePingClassName(phase)}
            />
            <span className="min-w-0 truncate">
              {[
                status.text,
                environmentId === primaryId ? gt`Current` : null,
                sharesLabel(label) && environment.displayUrl
                  ? hostOf(environment.displayUrl)
                  : null,
              ]
                .filter((part) => part !== null)
                .join(" · ")}
            </span>
          </span>
        }
      >
        {phase === "connected" ? (
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Open ${{ environment: label }}`}
            onClick={() => void openEnvironment(environmentId)}
          >
            <T>Open</T>
          </Button>
        ) : phase === "unsupported" ? null : (
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Connect ${{ environment: label }}`}
            disabled={busyId !== null || connecting}
            onClick={() => void reconnect(environment)}
          >
            {busyId === environmentId || connecting ? <Spinner size="sm" /> : <T>Connect</T>}
          </Button>
        )}
      </EnvironmentRow>
    );
  };
  const renderDiscovered = (machine: (typeof available)[number]) => (
    <EnvironmentRow
      key={machine.environmentId}
      kind={resolveEnvironmentMachineKind(null)}
      label={machine.label}
      subtitle={
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate">
            {[
              machine.source === "self-relay" &&
              addable.relay?.pairablePeerOrigins &&
              !addable.relay.pairablePeerOrigins.includes(machine.host)
                ? gt`Account pairing off`
                : null,
              machine.source === "t3-connect" ? gt`T3 Connect` : gt`Self-hosted relay`,
              sharesLabel(machine.label) ? hostOf(machine.host) : null,
            ]
              .filter((part) => part !== null)
              .join(" · ")}
          </span>
        </span>
      }
    >
      <Button
        variant="outline"
        size="xs"
        aria-label={gt`Connect ${{ environment: machine.label }}`}
        disabled={busyId !== null || joining !== null}
        onClick={() => void connect(machine)}
      >
        {busyId === machine.environmentId || joining === machine.host ? (
          <Spinner size="sm" />
        ) : (
          <T>Connect</T>
        )}
      </Button>
    </EnvironmentRow>
  );

  const notice = addable.relayDown
    ? gt`Relay not ready`
    : addable.isPending
      ? null
      : !addable.hasAccount && addable.error === null
        ? gt`Connect T3 Connect or a self-hosted relay in Settings → Environments to see your machines here.`
        : null;

  return (
    <AppRouteModal
      label={gt`Devices`}
      popupClassName="sm:h-auto sm:min-h-80 sm:max-h-[min(80dvh,48rem)] sm:max-w-[40rem]"
    >
      <header className="flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-3">
        <h1 className="me-auto text-sm font-medium">
          <T>Devices</T>
        </h1>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Refresh machines`}
          disabled={addable.isPending}
          onClick={addable.refresh}
        >
          {addable.isPending ? <Spinner size="sm" /> : <RefreshCwIcon className="size-3.5" />}
        </Button>
        <AddEnvironmentDialog
          key={prefill?.environmentId ?? "any"}
          open={addDialogOpen || prefill !== null}
          relayEnvironmentId={relayEnvironmentId}
          prefill={prefill}
          routeTarget={null}
          error={addError}
          savedEnvironments={environments.filter(
            (environment) => environment.entry.target._tag !== "PrimaryConnectionTarget",
          )}
          onOpenChange={(open) => {
            setAddDialogOpen(open);
            if (open) return;
            setPrefill(null);
            setAddError(null);
          }}
          onErrorChange={setAddError}
        />
        <AppRouteModalClose />
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="px-5">
          <SavedConnectionsNotice />
        </div>
        {relayEnvironmentId && addable.relay ? (
          <RelayWorkspaceSwitch environmentId={relayEnvironmentId} relay={addable.relay} />
        ) : null}
        <div className="divide-y divide-border/60">{saved.map(renderAdded)}</div>
        {available.length > 0 ? (
          <section className="border-t">
            <h2 className="px-5 pt-3 text-xs font-medium text-muted-foreground">
              <T>Available to connect</T>
            </h2>
            <div className="divide-y divide-border/60">{available.map(renderDiscovered)}</div>
          </section>
        ) : null}
        {unavailable.length > 0 ? (
          <div className="border-t">
            <Collapsible>
              <CollapsibleTrigger className="flex w-full items-center gap-2 px-5 py-3 text-xs text-muted-foreground hover:text-foreground data-open:[&>svg]:rotate-90">
                <ChevronRightIcon aria-hidden className="size-3.5" />
                {gt`Unavailable`} · {unavailable.length}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <ul className="space-y-2 px-5 pb-3 text-xs text-muted-foreground">
                  {unavailable.map(({ host, label }) => (
                    <li key={host} className="flex flex-wrap justify-between gap-x-3">
                      <span className="wrap-anywhere">{label ?? hostOf(host)}</span>
                      <span>{label === null ? gt`Relay address` : gt`T3 Connect`}</span>
                    </li>
                  ))}
                </ul>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        ) : null}
        {addable.error !== null ? (
          <p role="alert" className="px-5 py-3 text-xs text-destructive">
            {addable.error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="px-5 py-3 text-xs text-muted-foreground">{notice}</p>
        ) : null}
      </ScrollArea>
      {addable.portalUrl !== null ? (
        <footer className="flex shrink-0 justify-end border-t px-3 py-2">
          <Button
            size="xs"
            variant="ghost-muted"
            // The portal replaces a browser's page, as it was the way in; the desktop app has no way back.
            render={
              <a
                href={addable.portalUrl}
                {...(isElectron ? { target: "_blank", rel: "noopener noreferrer" } : {})}
              />
            }
          >
            <T>Relay account</T>
            <ExternalLinkIcon aria-hidden className="size-3.5" />
          </Button>
        </footer>
      ) : null}
    </AppRouteModal>
  );
}

/** Opens a new thread on the machine: in its latest project, else without one, else by adding one. */
function useOpenEnvironment() {
  const projects = useProfileProjects(useProjects());
  const threads = useProfileThreads(useVisibleThreadShells());
  const handleNewThread = useNewThreadHandler();
  const { scratchWorkspaceRootFor, startScratchThread } = useScratchProject();
  return async (environmentId: EnvironmentId) => {
    const [project] = sortScopedProjectsForSidebar(
      projects.filter(
        (candidate) => candidate.environmentId === environmentId && candidate.archivedAt == null,
      ),
      threads,
      "updated_at",
    );
    if (project) await handleNewThread(scopeProjectRef(environmentId, project.id));
    else if (scratchWorkspaceRootFor(environmentId) !== null)
      await startScratchThread(environmentId);
    else openCommandPalette({ open: "add-project" });
  };
}
