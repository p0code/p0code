import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentCardPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  isActiveSubagentStatus,
  promptTitle,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { REASONING_EFFORT_OPTION_IDS } from "@t3tools/client-runtime/state/thread-execution";
import type {
  ThreadSubagentOverviewRow,
  ThreadSubagentsOverview,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export type SubagentRowTone = "working" | "completed" | "failed" | "stopped";

export interface SubagentRowPresentation {
  readonly title: string;
  readonly detail: string | null;
  readonly statusLabel: string;
  readonly tone: SubagentRowTone;
  readonly live: boolean;
  readonly canOpenThread: boolean;
  /** The linked environment the task runs in, when it runs in one. */
  readonly runsOn: string | null;
}

function rowTitle(
  subagent: Pick<OrchestrationV2Subagent, "title" | "prompt">,
  resolve: MessageResolver,
): string {
  const title = subagent.title?.trim();
  if (title) return formatSubagentDisplayTitle(title);
  const prompt = subagent.prompt.trim();
  if (prompt.length === 0) return resolve(msg("Subagent"));
  return promptTitle(prompt);
}

function rowTone(status: OrchestrationV2Subagent["status"]): SubagentRowTone {
  if (isActiveSubagentStatus(status)) return "working";
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "stopped";
}

function rowStatusLabel(
  status: OrchestrationV2Subagent["status"],
  resolve: MessageResolver,
): string {
  switch (status) {
    case "pending":
    case "running":
      return resolve(msg({ context: "agent status" })`Working`);
    case "waiting":
      return resolve(msg({ context: "agent status" })`Waiting`);
    case "idle":
      return resolve(msg({ context: "agent status" })`Idle`);
    case "completed":
      return resolve(msg({ context: "agent status" })`Completed`);
    case "failed":
      return resolve(msg({ context: "agent status" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "agent status" })`Cancelled`);
    case "interrupted":
      return resolve(msg({ context: "agent status" })`Interrupted`);
  }
}

export function resolveSubagentRowPresentation(
  subagent: Pick<
    OrchestrationV2Subagent,
    "title" | "prompt" | "status" | "progress" | "result" | "childThreadId" | "remoteChild"
  >,
  canOpenRemote = false,
  resolve: MessageResolver = m,
): SubagentRowPresentation {
  const live = isActiveSubagentStatus(subagent.status);
  return {
    title: rowTitle(subagent, resolve),
    detail: subagentCardPreview(subagent),
    statusLabel: rowStatusLabel(subagent.status, resolve),
    tone: rowTone(subagent.status),
    live,
    canOpenThread:
      subagent.childThreadId !== null || (subagent.remoteChild !== undefined && canOpenRemote),
    runsOn: subagent.remoteChild?.label ?? null,
  };
}

export type WorkflowRailTone = SubagentRowTone | "queued";

export interface WorkflowRailItem {
  readonly key: string;
  readonly title: string;
  readonly members: ReadonlyArray<RuntimeSubagent>;
  readonly completedCount: number;
  readonly tone: WorkflowRailTone;
}

function railTone(members: ReadonlyArray<RuntimeSubagent>): WorkflowRailTone {
  if (members.every((member) => member.status === "pending")) return "queued";
  if (members.some((member) => isActiveSubagentStatus(member.status) || member.status === "idle")) {
    return "working";
  }
  if (members.some((member) => member.status === "failed")) return "failed";
  return members.every((member) => member.status === "completed") ? "completed" : "stopped";
}

export function workflowRail(
  group: SubagentWorkflowGroup,
  resolve: MessageResolver = m,
): ReadonlyArray<WorkflowRailItem> {
  const items = group.phases.map((phase) => ({
    key: String(phase.index),
    title: phase.title,
    members: phase.members,
  }));
  if (group.unphasedMembers.length > 0) {
    items.push({
      key: "unphased",
      title:
        items.length === 0
          ? resolve(msg("Agents"))
          : resolve(msg({ context: "group of agents outside any workflow phase" })`Other`),
      members: group.unphasedMembers,
    });
  }
  return items.map((item) => ({
    ...item,
    completedCount: item.members.filter((member) => member.status === "completed").length,
    tone: railTone(item.members),
  }));
}

export function nextWorkflowSelection(
  rail: ReadonlyArray<WorkflowRailItem>,
  selected: string | null,
  tapped?: string,
): string | null {
  const open = rail.some((item) => item.key === selected) ? selected : null;
  if (tapped !== undefined) return tapped === open ? null : tapped;
  if (open !== null) return null;
  const filled = rail.filter((item) => item.members.length > 0);
  return (
    (
      filled.find((item) => item.tone === "working") ??
      filled.find((item) => item.tone === "failed") ??
      filled.at(-1)
    )?.key ?? null
  );
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function workflowMemberMetadata(
  member: Pick<RuntimeSubagent, "model" | "effort" | "speed">,
  provider: Pick<ServerProvider, "driver" | "models"> | undefined,
  resolve: MessageResolver = m,
) {
  const model = member.model?.trim()
    ? resolveSubagentMetadata({ model: member.model, provider }, resolve).modelLabel
    : null;
  const slug = provider
    ? resolveSelectableModel(provider.driver, member.model, provider.models)
    : null;
  const effortChoice = provider?.models
    .find((candidate) => candidate.slug === slug)
    ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" || REASONING_EFFORT_OPTION_IDS.includes(descriptor.id))
        ? descriptor.options
        : [],
    )
    .find((option) => option.id === member.effort);
  return {
    model,
    effort: member.effort ? (effortChoice?.label ?? capitalize(member.effort)) : null,
    speed: member.speed ? capitalize(member.speed) : null,
    fast: member.speed === "fast",
  };
}

export function workflowMemberDetail(
  member: Pick<RuntimeSubagent, "status" | "progress" | "result" | "error">,
) {
  return {
    detail: subagentCardPreview(member),
    error: member.status === "failed" ? subagentCardDetail(member.error) : null,
  };
}

/** The agent a row shows; an agent known only by its thread shell takes its details from there. */
export function overviewRowSubagent(row: ThreadSubagentOverviewRow) {
  if (row.subagent !== null) return row.subagent;
  if (row.childShell === null) return null;
  return {
    threadId: row.parentThreadId,
    childThreadId: row.childThreadId,
    model: row.childShell.modelSelection.model,
    modelSelection: row.childShell.modelSelection,
    providerInstanceId: row.childShell.providerInstanceId,
    title: row.childShell.title || null,
    prompt: "",
    status: row.status,
    result: null,
  };
}

export interface ThreadAgentsFilter {
  readonly query: string;
  readonly tone: SubagentRowTone | "attention" | null;
}

export interface FilteredThreadAgents {
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  readonly memberDescendants: ThreadSubagentsOverview["workflowMemberDescendants"];
  /** Workflow members to show, by member id. Null when nothing is filtered. */
  readonly memberIds: ReadonlySet<string> | null;
}

function keepWithAncestors(
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  matches: (row: ThreadSubagentOverviewRow) => boolean,
): ReadonlyArray<ThreadSubagentOverviewRow> {
  const kept: ThreadSubagentOverviewRow[] = [];
  // Rows come parent first, so walking back from a kept row the first shallower one is its parent.
  let keptDepth = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (!matches(row) && row.depth >= keptDepth) continue;
    kept.push(row);
    keptDepth = row.depth;
  }
  return kept.reverse();
}

/** Narrows the overview to matching agents and the agents above them, so nesting still reads. */
export function filterThreadAgents(
  overview: Pick<ThreadSubagentsOverview, "rows" | "workflowMemberDescendants">,
  filter: ThreadAgentsFilter,
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  resolve: MessageResolver = m,
): FilteredThreadAgents {
  const query = filter.query.trim().toLowerCase();
  if (query === "" && filter.tone === null) {
    return {
      rows: overview.rows,
      memberDescendants: overview.workflowMemberDescendants,
      memberIds: null,
    };
  }
  // Workflow members have a child id but no shell on the row. Use the live family snapshot for both.
  const needsAttention = new Set<string>();
  if (filter.tone === "attention") {
    for (const shell of shells) {
      if (subagentRequest(shell) !== null) needsAttention.add(shell.id);
    }
  }
  const matchesTone = (status: OrchestrationV2Subagent["status"], childThreadId: string | null) =>
    filter.tone === "attention"
      ? childThreadId !== null && needsAttention.has(childThreadId)
      : filter.tone === null || rowTone(status) === filter.tone;
  const matchesQuery = (...texts: ReadonlyArray<string | null | undefined>) =>
    query === "" || texts.some((text) => text?.toLowerCase().includes(query));
  const matchesAgent = (row: ThreadSubagentOverviewRow) => {
    const agent = overviewRowSubagent(row);
    if (agent === null || !matchesTone(row.status, row.childThreadId)) return false;
    if (query === "") return true;
    const { title, detail, runsOn } = resolveSubagentRowPresentation(agent, false, resolve);
    return matchesQuery(title, detail, runsOn, agent.model);
  };

  const memberDescendants = new Map<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>();
  for (const [threadId, rows] of overview.workflowMemberDescendants) {
    const kept = keepWithAncestors(rows, matchesAgent);
    if (kept.length > 0) memberDescendants.set(threadId, kept);
  }

  const memberIds = new Set<string>();
  const rows = keepWithAncestors(overview.rows, (row) => {
    if (row.workflowGroup === null) return matchesAgent(row);
    const { workflow, phases, unphasedMembers } = row.workflowGroup;
    const nameMatches = matchesQuery(workflow.workflowName, workflow.title);
    let memberMatches = false;
    for (const member of [...phases.flatMap((phase) => phase.members), ...unphasedMembers]) {
      const matches =
        (matchesTone(member.status, member.childThreadId) &&
          (nameMatches ||
            matchesQuery(member.title, subagentCardPreview(member), member.error, member.model))) ||
        (member.childThreadId !== null && memberDescendants.has(member.childThreadId as ThreadId));
      if (!matches) continue;
      memberIds.add(member.id);
      memberMatches = true;
    }
    return memberMatches || (nameMatches && matchesTone(row.status, row.childThreadId));
  });
  return { rows, memberDescendants, memberIds };
}
