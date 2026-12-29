import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import { isSubagentShellActive } from "@t3tools/client-runtime/state/thread-subagents";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react";
import { BotIcon, ChevronRightIcon, MessageSquareIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";
import { useProfileThreads } from "~/state/entities";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";
import { resolveServerConfigVersionMismatch } from "~/versionSkew";
import { MachineLoadGauges, useMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { InlineButton } from "../ui/button";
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

// Navigation omits busy children shown under a parent. Keep those children here,
// but drop streaming updates that change nothing in this list.
const activeMachineThreadsAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return [];
    const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
    return get(environmentThreadShells.environmentThreadsAtom(environmentId))
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          isSubagentShellActive(thread) &&
          !hidden.has(threadKey(scopeThreadRef(environmentId, thread.id))),
      )
      .map(({ id, projectId, title, lineage }) => ({
        environmentId,
        id,
        projectId,
        title,
        subagent: lineage.relationshipToParent === "subagent",
      }));
  }).pipe(Atom.withEquality(Equal.equals)),
);

function MachineHealthRow({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, serverConfig } = environment;
  const connected = environment.connection.phase === "connected";
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope) && connected;
  const load = useMachineLoad(environmentId, canRead);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const threads = useProfileThreads(
    useAtomValue(activeMachineThreadsAtom(canRead ? environmentId : null)),
  );
  const activeThreads = threads.length;
  if (expanded && activeThreads === 0) setExpanded(false);
  const status = savedBackendStatus(environment, messages);
  const mismatch = resolveServerConfigVersionMismatch(serverConfig, messages);
  const countLabel = canRead
    ? gt`${plural(
        { count: activeThreads },
        {
          one: part`${{ count: activeThreads }} active thread`,
          other: part`${{ count: activeThreads }} active threads`,
        },
      )}`
    : null;
  const version = mismatch
    ? gt`Update available: ${{ serverVersion: mismatch.serverVersion }} → ${{ clientVersion: mismatch.clientVersion }}`
    : (serverConfig?.environment.serverVersion ?? null);
  return (
    <EnvironmentRow
      kind={resolveEnvironmentMachineKind(serverConfig ?? null)}
      label={environment.label}
      subtitle={
        <>
          <span className={cn(status.tone === "error" && "text-destructive")}>{status.text}</span>
          {countLabel !== null ? (
            <>
              {" · "}
              {activeThreads === 0 ? (
                countLabel
              ) : (
                <InlineButton
                  aria-expanded={expanded}
                  aria-controls={expanded ? listId : undefined}
                  aria-label={`${countLabel} · ${environment.label}`}
                  onClick={() => setExpanded(!expanded)}
                >
                  {countLabel}
                  <ChevronRightIcon aria-hidden className={cn("size-3", expanded && "rotate-90")} />
                </InlineButton>
              )}
            </>
          ) : null}
          {version && ` · ${version}`}
        </>
      }
      detail={
        <>
          {expanded ? (
            <ul id={listId} className="mt-1 max-h-48 overflow-y-auto overscroll-contain">
              {threads.map((thread) => {
                const Icon = thread.subagent ? BotIcon : MessageSquareIcon;
                const title = thread.title.trim() || gt`Untitled thread`;
                return (
                  <li key={thread.id}>
                    <Link
                      to="/$environmentId/$threadId"
                      params={buildThreadRouteParams(scopeThreadRef(environmentId, thread.id))}
                      preload={false}
                      title={title}
                      className="flex items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{title}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {load === null ? null : (
            // The gauges' own row padding lines their labels up with the machine's name.
            <div className="-mx-2.5 mt-1">
              <MachineLoadGauges
                environmentId={environmentId}
                load={load}
                className="sm:grid-cols-[repeat(3,auto_minmax(1.5rem,1fr)_auto)]"
              />
            </div>
          )}
        </>
      }
    />
  );
}
