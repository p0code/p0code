import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  formatSubagentDisplayTitle,
  subagentDetailPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { promptTitle, type RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  isSubagentShellActive,
  resolveOverviewSubagentStopTarget,
  resolveShellReconciledSubagentTiming,
  type OverviewSubagentStopTarget,
  type SubagentShellTimingSource,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import {
  isOrchestrationV2WorkActive,
  type NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type PanelSubagentStopTarget = OverviewSubagentStopTarget;

export function toSubagentElapsedInput(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
}) {
  return {
    status: input.status,
    startedAt: input.startedAt ? DateTime.formatIso(input.startedAt) : null,
    completedAt: input.completedAt ? DateTime.formatIso(input.completedAt) : null,
  };
}

export function projectionToTimingSource(
  projection: Pick<ThreadStructure, "runs"> | null | undefined,
): SubagentShellTimingSource | null {
  if (projection == null) return null;
  const liveRun = resolveActiveThreadRun(projection);
  const latestRun = projection.runs.reduce<OrchestrationV2Run | null>(
    (best, run) => (best === null || run.ordinal >= best.ordinal ? run : best),
    null,
  );
  return {
    status: liveRun?.status ?? latestRun?.status ?? "idle",
    activityRunStatus: liveRun?.status ?? null,
    activityRunStartedAt: liveRun?.startedAt ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    updatedAt:
      liveRun?.startedAt ??
      latestRun?.completedAt ??
      latestRun?.startedAt ??
      latestRun?.requestedAt ??
      null,
  };
}

export function reconcileProjectedSubagent<
  Agent extends Pick<
    RuntimeSubagent,
    "status" | "startedAt" | "completedAt" | "updatedAt" | "progress" | "result" | "error"
  >,
>(
  agent: Agent | null | undefined,
  childShell: SubagentShellTimingSource | null | undefined,
): Agent | null {
  if (!agent || !childShell || isOrchestrationV2WorkActive(agent.status)) return agent ?? null;
  const parsed = Date.parse(agent.completedAt ?? agent.updatedAt ?? agent.startedAt ?? "");
  const timing = resolveShellReconciledSubagentTiming(
    Number.isFinite(parsed) ? parsed : 0,
    childShell,
  );
  if (timing === null) return agent;
  return {
    ...agent,
    status: timing.status,
    startedAt: timing.startedAt ? DateTime.formatIso(timing.startedAt) : null,
    completedAt: timing.completedAt ? DateTime.formatIso(timing.completedAt) : null,
    updatedAt: timing.updatedAt ? DateTime.formatIso(timing.updatedAt) : agent.updatedAt,
    progress: null,
    result: null,
    error: null,
  };
}

export function resolvePanelSubagentStopTarget(input: {
  readonly subagent: OrchestrationV2Subagent | null | undefined;
  readonly childThreadId: ThreadId | null;
  readonly childThread: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource"> | null;
  readonly active: boolean;
  readonly canOperate: boolean;
  readonly canOperateWorkflow: boolean;
}): PanelSubagentStopTarget | null {
  const target = resolveOverviewSubagentStopTarget({
    subagent: input.subagent ?? null,
    childThreadId: input.childThreadId,
    childShell: input.childThread,
    active: input.active,
  });
  if (target === null) return null;
  return (target.kind === "workflow" ? input.canOperateWorkflow : input.canOperate) ? target : null;
}

/** Whether any direct, nested, remote, or directly prompted child subagent is actively running. */
export function hasActiveFamilySubagents(input: {
  readonly projectedSubagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "status">>;
  readonly pendingSubagentTasks: ReadonlyArray<unknown>;
  readonly runningSubagentCount: number;
  readonly childSubagentShells: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">
  >;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId>;
}): boolean {
  return (
    input.pendingSubagentTasks.length > 0 ||
    input.runningSubagentCount > 0 ||
    input.reopenedRemoteTaskIds.size > 0 ||
    input.projectedSubagents.some((agent) => isOrchestrationV2WorkActive(agent.status)) ||
    input.childSubagentShells.some(isSubagentShellActive)
  );
}

/**
 * Stable key and active-id key representing the thread's subagents for proactive panel tracking.
 * Excludes workflow member threads (covered by their workflow id) and idle non-projected shells.
 * A child's key and its records (spawn plus each follow-up) share one `|`-joined entry, which
 * counts as already offered when any of its members was.
 */
export function deriveProactiveSubagentsKey(input: {
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "id" | "childThreadId" | "remoteChild" | "status" | "workflow">
  >;
  readonly childSubagentShells: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "id" | "activityRunStatus" | "status">
  >;
  readonly reopenedRemoteTaskIds?: ReadonlySet<NodeId> | undefined;
}): {
  readonly key: string | null;
  readonly activeKey: string | null;
} {
  const keys = new Set<string>();
  const activeIds = new Set<string>();
  const childRecords = new Map<string, { ids: string[]; active: boolean }>();
  const projectedChildThreadIds = new Set<ThreadId>();
  const activeShellIds = new Set(
    input.childSubagentShells.filter(isSubagentShellActive).map((shell) => shell.id),
  );
  for (const subagent of input.subagents) {
    if (subagent.childThreadId !== null) projectedChildThreadIds.add(subagent.childThreadId);
    const workflowAgents = subagent.workflow?.agents ?? [];
    for (const agent of workflowAgents) {
      if (agent.childThreadId != null) projectedChildThreadIds.add(agent.childThreadId as ThreadId);
    }
    const shellActive =
      (subagent.childThreadId !== null && activeShellIds.has(subagent.childThreadId)) ||
      workflowAgents.some(
        (agent) =>
          agent.childThreadId != null && activeShellIds.has(agent.childThreadId as ThreadId),
      );
    const active =
      isOrchestrationV2WorkActive(subagent.status) ||
      shellActive ||
      input.reopenedRemoteTaskIds?.has(subagent.id) === true;
    const childKey = subagentChildKey(subagent);
    const groupKey = childKey ?? subagent.id;
    const records = childRecords.get(groupKey);
    if (records === undefined) {
      childRecords.set(groupKey, {
        ids: childKey === null ? [subagent.id] : [childKey, subagent.id],
        active,
      });
    } else {
      records.ids.push(subagent.id);
      records.active ||= active;
    }
  }
  for (const records of childRecords.values()) {
    const entry = records.ids.toSorted().join("|");
    keys.add(entry);
    if (records.active) activeIds.add(entry);
  }
  for (const shell of input.childSubagentShells) {
    if (!projectedChildThreadIds.has(shell.id) && activeShellIds.has(shell.id)) {
      const shellKey = `thread:${shell.id}`;
      keys.add(shellKey);
      activeIds.add(shellKey);
    }
  }
  return {
    key: keys.size === 0 ? null : [...keys].sort().join(","),
    activeKey: activeIds.size === 0 ? null : [...activeIds].sort().join(","),
  };
}

function subagentChildKey(
  subagent: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">,
): string | null {
  if (subagent.childThreadId !== null) return `thread:${subagent.childThreadId}`;
  const remote = subagent.remoteChild;
  return remote === undefined ? null : `remote:${remote.environmentId}:${remote.threadId}`;
}

export type SubagentStatusBucket = "working" | "done" | "failed" | "stopped" | "idle";
export type SubagentStatusFilter = "all" | "attention" | SubagentStatusBucket;

/** The groups the panel footer counts, so a filter shows what its count promised. */
export function subagentStatusBucket(status: OrchestrationV2TurnItemStatus): SubagentStatusBucket {
  if (isOrchestrationV2WorkActive(status)) return "working";
  if (status === "completed") return "done";
  if (status === "failed" || status === "idle") return status;
  return "stopped";
}

export function subagentRowTitle(row: ThreadSubagentOverviewRow): string | null {
  const { subagent } = row;
  const title =
    row.workflowGroup?.workflow.workflowName?.trim() ||
    row.childShell?.title.trim() ||
    subagent?.title?.trim() ||
    (subagent?.prompt.trim() ? promptTitle(subagent.prompt) : null);
  return title ? formatSubagentDisplayTitle(title) : null;
}

/**
 * When each agent was first created. A follow-up or retry adds a record with a later start, and a
 * live child shell replaces the row's start with its latest run's, so neither is read from the row:
 * the child thread's own creation wins, then the earliest start among the agent's records. Null
 * when no record ever started.
 */
export function createSubagentCreationLookup(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
): (row: Pick<ThreadSubagentOverviewRow, "childShell" | "rawSubagent">) => DateTime.Utc | null {
  const earliest = new Map<string, DateTime.Utc>();
  for (const subagent of subagents) {
    if (subagent.startedAt === null) continue;
    const key = subagentChildKey(subagent) ?? subagent.id;
    const known = earliest.get(key);
    if (known === undefined || DateTime.isLessThan(subagent.startedAt, known)) {
      earliest.set(key, subagent.startedAt);
    }
  }
  return ({ childShell, rawSubagent }) =>
    childShell?.createdAt ??
    (rawSubagent === null
      ? null
      : (earliest.get(subagentChildKey(rawSubagent) ?? rawSubagent.id) ?? null));
}

/** Local calendar day as whole days since the epoch, so differences hold across DST shifts. */
export function localDayIndex(epochMs: number): number {
  const date = new Date(epochMs);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

/** "Today", "Yesterday", then the date, with its year once that differs from today's. */
export function formatSubagentDay(day: number, today: number, locale: string): string {
  const daysAgo = today - day;
  if (daysAgo === 0 || daysAgo === 1) {
    const label = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-daysAgo, "day");
    return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1);
  }
  const date = new Date(day * 86_400_000);
  const sameYear = date.getUTCFullYear() === new Date(today * 86_400_000).getUTCFullYear();
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(date);
}

export type SubagentPanelLine =
  | {
      readonly kind: "header";
      readonly key: string;
      readonly section: "working" | "history";
      /** Null for history whose creation time is unknown. */
      readonly day: number | null;
      readonly count: number;
    }
  | {
      readonly kind: "row";
      readonly key: string;
      readonly row: ThreadSubagentOverviewRow;
      /** The day the row's section already names. */
      readonly day: number | null;
    };

interface SubagentMatches {
  readonly rows: ReadonlySet<string>;
  readonly members: ReadonlySet<string>;
}

/** The flat list and the nested workflow views must reveal the same paths to matches. */
function matchSubagents(
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  descendants: ReadonlyMap<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>,
  shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  query: string,
  filter: SubagentStatusFilter,
  remoteTitles: ReadonlyMap<string, string> | undefined,
): SubagentMatches | null {
  if (query === "" && filter === "all") return null;
  const keptRows = new Set<string>();
  const keptMembers = new Set<string>();
  // Match every term on one agent, even when its title, machine and model each supply a term.
  const terms = Array.from(query.matchAll(/"([^"]+)"|\S+/gu), (match) => match[1] ?? match[0]);
  const includes = (...values: ReadonlyArray<string | null | undefined>) => {
    if (!terms.length) return true;
    const fields = values.map((value) => value?.toLowerCase());
    return terms.every((term) => fields.some((field) => field?.includes(term)));
  };
  const matchesStatus = (status: OrchestrationV2TurnItemStatus, childId: string | null) => {
    if (filter !== "attention") return filter === "all" || subagentStatusBucket(status) === filter;
    const shell = childId === null ? undefined : shellsById.get(childId as ThreadId);
    return shell !== undefined && subagentRequest(shell) !== null;
  };
  // Walking backwards lets a match keep its entire launcher chain at decreasing depths.
  function visit(branch: ReadonlyArray<ThreadSubagentOverviewRow>): boolean {
    let launcherDepth = -1;
    let found = false;
    for (const row of branch.toReversed()) {
      const { subagent, workflowGroup } = row;
      let keep =
        row.depth === launcherDepth ||
        (matchesStatus(row.status, row.childThreadId) &&
          includes(
            remoteTitles?.get(row.key),
            subagentRowTitle(row),
            subagent?.model,
            row.childShell?.modelSelection.model,
            row.childShell?.branch,
            subagent?.remoteChild?.label,
            query && subagent ? subagentDetailPreview(subagent) : null,
          ));
      if (workflowGroup) {
        const members = [
          ...workflowGroup.phases.flatMap((phase) => phase.members),
          ...workflowGroup.unphasedMembers,
        ];
        for (const member of members) {
          const nested =
            member.childThreadId === null
              ? undefined
              : descendants.get(member.childThreadId as ThreadId);
          if (
            (nested && visit(nested)) ||
            (matchesStatus(member.status, member.childThreadId) &&
              includes(
                member.title,
                member.model,
                query
                  ? subagentDetailPreview({
                      status: member.status,
                      result: member.error ?? member.result,
                      progress: member.progress,
                    })
                  : null,
              ))
          ) {
            keptMembers.add(member.id);
            keep = true;
          }
        }
      }
      if (keep) {
        keptRows.add(row.key);
        launcherDepth = row.depth - 1;
        found = true;
      }
    }
    return found;
  }
  visit(rows);
  return { rows: keptRows, members: keptMembers };
}

/**
 * The panel's lines: working agents first, then the rest under the day each was created, newest
 * first. A nested agent stays under its launcher, whose creation places the whole family. A match
 * keeps its launchers so it never loses its place.
 */
export function buildSubagentPanelLines(input: {
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  readonly shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly workflowMemberDescendants: ReadonlyMap<
    ThreadId,
    ReadonlyArray<ThreadSubagentOverviewRow>
  >;
  readonly createdAtOf: (row: ThreadSubagentOverviewRow) => DateTime.Utc | null;
  readonly today: number;
  readonly remoteTitles?: ReadonlyMap<string, string>;
  readonly query: string;
  readonly filter: SubagentStatusFilter;
}): { readonly lines: ReadonlyArray<SubagentPanelLine>; readonly matches: SubagentMatches | null } {
  const matches = matchSubagents(
    input.rows,
    input.workflowMemberDescendants,
    input.shellsById,
    input.query.trim().toLowerCase(),
    input.filter,
    input.remoteTitles,
  );
  const families: Array<{
    readonly root: ThreadSubagentOverviewRow;
    readonly createdMs: number | null;
    readonly rows: ThreadSubagentOverviewRow[];
  }> = [];
  for (const row of input.rows) {
    if (matches && !matches.rows.has(row.key)) continue;
    const family = families.at(-1);
    if (row.depth > 0 && family !== undefined) {
      family.rows.push(row);
      continue;
    }
    const createdAt = input.createdAtOf(row);
    families.push({
      root: row,
      createdMs: createdAt === null ? null : DateTime.toEpochMillis(createdAt),
      rows: [row],
    });
  }
  families.sort(
    (left, right) =>
      Number(right.root.subtreeActive) - Number(left.root.subtreeActive) ||
      (right.createdMs ?? -Infinity) - (left.createdMs ?? -Infinity) ||
      left.root.key.localeCompare(right.root.key),
  );

  const lines: SubagentPanelLine[] = [];
  let headerKey: string | null = null;
  let headerIndex = 0;
  let count = 0;
  for (const family of families) {
    const working = family.root.subtreeActive;
    const day = working
      ? input.today
      : family.createdMs === null
        ? null
        : localDayIndex(family.createdMs);
    const key = working ? "section:working" : `section:${day ?? "unknown"}`;
    if (headerKey !== key) {
      headerKey = key;
      headerIndex = lines.length;
      count = 0;
    }
    count += working
      ? family.rows.filter((row) => row.active || (row.workflowGroup !== null && row.subtreeActive))
          .length
      : family.rows.length;
    lines[headerIndex] = {
      kind: "header",
      key,
      section: working ? "working" : "history",
      day,
      count,
    };
    for (const row of family.rows) lines.push({ kind: "row", key: row.key, row, day });
  }
  return { lines, matches };
}
