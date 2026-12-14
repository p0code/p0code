import { isListedThreadLineage } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import {
  resolveThreadWorkingStartedAt,
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  effectiveSnoozed,
  isThreadWokeUnseen,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { hasPlanReadyPrompt } from "../../session-logic";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import { threadKey } from "@t3tools/client-runtime/state/entities";

/**
 * The board reads thread shells structurally, so its derivation and filters
 * can be tested without a full thread fixture. The page passes the live
 * shells from `useQuietThreadShells`, which satisfy this shape.
 */
export type BoardThreadInput = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "title"
  | "createdAt"
  | "updatedAt"
  | "archivedAt"
  | "deletedAt"
  | "settledOverride"
  | "settledAt"
  | "snoozedAt"
  | "snoozedUntil"
  | "lineage"
  | "providerInstanceId"
  | "modelSelection"
  | "runtime"
  | "latestRun"
  | "latestUserMessageAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingUserInputAt"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
  | "pendingBackgroundTasks"
  | "runningSubagentCount"
  | "goal"
  | "branch"
  | "worktreePath"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "lastVisitedAt"
  | "hasActionableProposedPlan"
  | "interactionMode"
>;

export const BOARD_COLUMNS = ["needsYou", "working", "done", "idle"] as const;
export type BoardColumnId = (typeof BOARD_COLUMNS)[number];

export interface BoardThreadDerived<T extends BoardThreadInput = BoardThreadInput> {
  readonly thread: T;
  readonly column: BoardColumnId;
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  /** A settled run whose plan awaits approval, which the sidebar shows as Plan Ready. */
  readonly isPlanReady: boolean;
  /** The shell-authored wake time to acknowledge, or null when the thread is not woke. */
  readonly wokeAt: string | null;
}

export interface BoardDerivationContext {
  /** ISO timestamp the snooze/wake checks read; pass a ticking minute so due wakes surface. */
  readonly now: string;
  /** The visit watermark the sidebar would resolve for a thread (server, else local). */
  readonly lastVisitedAtOf: (thread: BoardThreadInput) => string | undefined;
}

/**
 * Threads the board leaves out: archived or deleted ones are gone from the
 * sidebar lists, settled and snoozed ones are parked on purpose, and
 * subagent, side-chat and workflow-step threads only live inside their
 * parent's view. A snooze that has come due is not parked any more.
 */
export function isBoardThread(thread: BoardThreadInput, now: string): boolean {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (!isListedThreadLineage(thread.lineage)) return false;
  return !effectiveSnoozed(thread, { now });
}

const NEEDS_YOU_STATUSES: ReadonlySet<ThreadListStatus> = new Set([
  "approval",
  "input",
  "request",
  "failed",
  "limited",
]);

/**
 * `waiting` covers two different things: an idle runtime, which rests, and a
 * running one blocked on another thread, which is still work in flight. The
 * runtime decides; the connection statuses follow it too, since an agent keeps
 * working on a machine this client cannot reach.
 */
const WORKING_STATUSES: ReadonlySet<ThreadListStatus> = new Set([
  "preparing",
  "working",
  "waiting",
  "connecting",
  "reconnecting",
  "offline",
]);

function isActivelyWorking(
  status: ThreadListStatus,
  thread: Pick<BoardThreadInput, "runtime" | "pendingBackgroundTasks">,
): boolean {
  if (status === "preparing" || status === "working") return true;
  // Background work is work: the sidebar's pill says Working while a task runs,
  // even when the run itself has settled.
  if (thread.pendingBackgroundTasks.length > 0) return true;
  return WORKING_STATUSES.has(status) && threadRuntimeIsActive(thread.runtime);
}

/**
 * The column a thread belongs to, from the same row status and unseen
 * completion the sidebar shows. Nothing here is persisted: a status change
 * moves the card on the next shell push.
 */
export function deriveBoardThread<T extends BoardThreadInput>(
  thread: T,
  context: BoardDerivationContext,
): BoardThreadDerived<T> {
  const lastVisitedAt = context.lastVisitedAtOf(thread);
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  const wokeAt = threadWokeAt(thread, { now: context.now });
  const isWoke = isThreadWokeUnseen({
    wokeAt,
    settled: thread.settledOverride === "settled",
    lastVisitedAt,
    latestRunCompletedAt: thread.latestRun?.completedAt ?? null,
  });
  // A settled run with a plan to approve has nothing running, so the row status
  // says "ready"; the sidebar still shows Plan Ready and the board must too. A
  // pending background task outranks the plan there, so it does here as well.
  const isPlanReady = thread.pendingBackgroundTasks.length === 0 && hasPlanReadyPrompt(thread);
  const column: BoardColumnId =
    NEEDS_YOU_STATUSES.has(status) || isWoke || isPlanReady
      ? "needsYou"
      : isActivelyWorking(status, thread)
        ? "working"
        : isUnread
          ? "done"
          : "idle";
  return { thread, column, status, isUnread, isWoke, isPlanReady, wokeAt };
}

/** Activity time descending, so the freshest work leads its column. */
function compareBoardThreads(left: BoardThreadDerived, right: BoardThreadDerived): number {
  const byUpdatedAt =
    toTime(right.thread.updatedAt) - toTime(left.thread.updatedAt) ||
    toTime(right.thread.createdAt) - toTime(left.thread.createdAt);
  if (byUpdatedAt !== 0) return byUpdatedAt;
  const byId = left.thread.id.localeCompare(right.thread.id);
  return byId !== 0 ? byId : left.thread.environmentId.localeCompare(right.thread.environmentId);
}

function toTime(value: string | null | undefined): number {
  const parsed = value === null || value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function groupDerivedByColumn<T extends BoardThreadInput>(
  derived: ReadonlyArray<BoardThreadDerived<T>>,
): Record<BoardColumnId, ReadonlyArray<BoardThreadDerived<T>>> {
  const columns: Record<BoardColumnId, Array<BoardThreadDerived<T>>> = {
    needsYou: [],
    working: [],
    done: [],
    idle: [],
  };
  for (const entry of derived) columns[entry.column].push(entry);
  for (const column of BOARD_COLUMNS) columns[column].sort(compareBoardThreads);
  return columns;
}

export function buildBoardColumns<T extends BoardThreadInput>(
  threads: ReadonlyArray<T>,
  context: BoardDerivationContext,
): {
  readonly columns: Record<BoardColumnId, ReadonlyArray<BoardThreadDerived<T>>>;
  readonly derived: ReadonlyArray<BoardThreadDerived<T>>;
} {
  const derived = threads
    .filter((thread) => isBoardThread(thread, context.now))
    .map((thread) => deriveBoardThread(thread, context));
  return { columns: groupDerivedByColumn(derived), derived: derived.sort(compareBoardThreads) };
}

export interface BoardFilters {
  readonly projectKey: string | null;
  readonly providerInstanceId: string | null;
  readonly environmentId: string | null;
}

/** The provider instance a card shows: the running one, else the chosen one. */
export function boardProviderInstanceId(thread: BoardThreadInput): string {
  return thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
}

export function boardScopedProjectKey(thread: BoardThreadInput): string {
  return `${thread.environmentId}:${thread.projectId}`;
}

/** The logical project a thread groups under, or its own scoped key when it has none. */
function boardProjectKeyOf(
  thread: BoardThreadInput,
  logicalProjectKeyByScopedKey: ReadonlyMap<string, string>,
): string {
  return (
    logicalProjectKeyByScopedKey.get(boardScopedProjectKey(thread)) ?? boardScopedProjectKey(thread)
  );
}

export function applyBoardFilters<T extends BoardThreadInput>(
  derived: ReadonlyArray<BoardThreadDerived<T>>,
  filters: BoardFilters,
  logicalProjectKeyByScopedKey: ReadonlyMap<string, string>,
): ReadonlyArray<BoardThreadDerived<T>> {
  return derived.filter((entry) => {
    if (
      filters.projectKey !== null &&
      boardProjectKeyOf(entry.thread, logicalProjectKeyByScopedKey) !== filters.projectKey
    ) {
      return false;
    }
    if (
      filters.providerInstanceId !== null &&
      boardProviderInstanceId(entry.thread) !== filters.providerInstanceId
    ) {
      return false;
    }
    if (filters.environmentId !== null && entry.thread.environmentId !== filters.environmentId) {
      return false;
    }
    return true;
  });
}

export interface BoardLane<T extends BoardThreadInput = BoardThreadInput> {
  readonly projectKey: string;
  readonly columns: Record<BoardColumnId, ReadonlyArray<BoardThreadDerived<T>>>;
  readonly count: number;
}

/** One swimlane per logical project, freshest lane first. */
export function groupBoardByProject<T extends BoardThreadInput>(
  derived: ReadonlyArray<BoardThreadDerived<T>>,
  logicalProjectKeyByScopedKey: ReadonlyMap<string, string>,
): ReadonlyArray<BoardLane<T>> {
  const lanes = new Map<string, Array<BoardThreadDerived<T>>>();
  for (const entry of derived) {
    const key = boardProjectKeyOf(entry.thread, logicalProjectKeyByScopedKey);
    const lane = lanes.get(key);
    if (lane === undefined) lanes.set(key, [entry]);
    else lane.push(entry);
  }
  const result: Array<BoardLane<T>> = [];
  for (const [projectKey, entries] of lanes) {
    const columns: Record<BoardColumnId, Array<BoardThreadDerived<T>>> = {
      needsYou: [],
      working: [],
      done: [],
      idle: [],
    };
    for (const entry of entries) columns[entry.column].push(entry);
    for (const column of BOARD_COLUMNS) columns[column].sort(compareBoardThreads);
    result.push({ projectKey, columns, count: entries.length });
  }
  result.sort((left, right) => {
    const latestOf = (lane: BoardLane<T>) =>
      Math.max(
        ...BOARD_COLUMNS.map((column) =>
          lane.columns[column].reduce(
            (latest, entry) => Math.max(latest, toTime(entry.thread.updatedAt)),
            0,
          ),
        ),
      );
    return latestOf(right) - latestOf(left) || left.projectKey.localeCompare(right.projectKey);
  });
  return result;
}

/**
 * Direct child threads per parent key. Only children the lists still show
 * count: archive, settle and a departed handoff copy whose continuation is
 * listed each remove a child from every list. Running subagents are the
 * shell's own `runningSubagentCount`, not children here.
 */
export function boardChildCounts(
  threads: ReadonlyArray<
    BoardThreadInput & { readonly handoff?: EnvironmentThreadShell["handoff"] }
  >,
  now: string,
): ReadonlyMap<string, number> {
  const movedCopies = movedThreadCopyKeys(threads);
  const counts = new Map<string, number>();
  for (const thread of threads) {
    if (!isBoardThread(thread, now)) continue;
    const parentThreadId = thread.lineage.parentThreadId;
    if (parentThreadId === null) continue;
    const key = `${thread.environmentId}:${parentThreadId}`;
    if (movedCopies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }))) {
      continue;
    }
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export type BoardDropTarget = BoardColumnId | "archive";
export type BoardDropAction =
  | { readonly kind: "archive" }
  | { readonly kind: "markRead" }
  | { readonly kind: "none" };

/**
 * A drop never forces a derived column: landing on Needs you, Working or
 * Done is a no-op and the card settles back. Only the two actions that
 * already exist map over: Idle marks the thread read (or acknowledges a wake),
 * and the Archive zone archives it when its runtime allows archiving.
 */
export function resolveBoardDropAction(input: {
  readonly target: BoardDropTarget;
  readonly column: BoardColumnId;
  /** True for an unseen run or an unacknowledged wake, so the drop has something to do. */
  readonly canMarkRead: boolean;
  readonly canArchive: boolean;
}): BoardDropAction {
  if (input.target === "archive") {
    return input.canArchive ? { kind: "archive" } : { kind: "none" };
  }
  if (input.target === "idle") {
    return input.canMarkRead ? { kind: "markRead" } : { kind: "none" };
  }
  return { kind: "none" };
}

export function boardCanArchive(thread: BoardThreadInput): boolean {
  return threadRuntimeCanArchive(thread.runtime);
}

export function boardCanStop(thread: BoardThreadInput): boolean {
  return threadRuntimeIsActive(thread.runtime);
}

export type BoardActivity =
  | { readonly kind: "approval" }
  | { readonly kind: "input" }
  | { readonly kind: "guest" }
  | { readonly kind: "failed" }
  | { readonly kind: "limited" }
  | { readonly kind: "woke" }
  | { readonly kind: "planReady" }
  | { readonly kind: "goal" }
  | { readonly kind: "waitingOnThread" }
  | { readonly kind: "task"; readonly text: string }
  | { readonly kind: "preparing" }
  | { readonly kind: "working" }
  | { readonly kind: "done" }
  | { readonly kind: "idle" };

const MAX_ACTIVITY_TEXT_LENGTH = 90;

function truncateActivityText(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length <= MAX_ACTIVITY_TEXT_LENGTH) return trimmed;
  const limit = MAX_ACTIVITY_TEXT_LENGTH - 1;
  const end = splitsSurrogatePair(trimmed, limit) ? limit - 1 : limit;
  return `${trimmed.slice(0, end)}…`;
}

/**
 * What the agent is doing right now, read from the shell alone: the board
 * never loads a thread's projection just to fill a card line.
 */
export function boardActivity(derived: BoardThreadDerived): BoardActivity {
  const { thread, status, isUnread, isWoke, isPlanReady } = derived;
  // The column already decided whether the thread is at work, so the activity
  // line follows it and can never contradict where the card sits.
  if (derived.column === "working") {
    if (status === "preparing") return { kind: "preparing" };
    if (thread.blockedOnThreadWait === true) return { kind: "waitingOnThread" };
    if (thread.goal?.status === "active") return { kind: "goal" };
    const task = thread.pendingBackgroundTasks.at(-1);
    const taskText = task?.description ?? task?.command;
    if (taskText !== undefined && taskText.trim().length > 0) {
      return { kind: "task", text: truncateActivityText(taskText) };
    }
    return { kind: "working" };
  }
  switch (status) {
    case "approval":
      return { kind: "approval" };
    case "input":
      return { kind: "input" };
    case "request":
      return { kind: "guest" };
    case "failed":
      return { kind: "failed" };
    case "limited":
      return { kind: "limited" };
    case "preparing":
    case "working":
    case "waiting":
    case "connecting":
    case "reconnecting":
    case "offline":
      return isUnread ? { kind: "done" } : { kind: "idle" };
    case "ready":
      if (isWoke) return { kind: "woke" };
      if (isPlanReady) return { kind: "planReady" };
      return isUnread ? { kind: "done" } : { kind: "idle" };
  }
}

export function boardWorkingStartedAt(thread: BoardThreadInput): string | null {
  return resolveThreadWorkingStartedAt(thread);
}

export interface BoardPullRequest {
  readonly number: number;
  readonly url: string;
  readonly title: string | null;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  /** False for a bare link with no snapshot: the card shows the number only. */
  readonly stateKnown: boolean;
}

/**
 * The pull request a card badges, from the link snapshot the shell already
 * carries. The board adds no per-card fetch on top of the sidebar's reads.
 */
export function boardPullRequest(
  thread: BoardThreadInput,
  supportsMultiplePullRequests: boolean,
): BoardPullRequest | null {
  const current = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests ?? [])
    : null;
  if (current !== null) {
    const snapshot = current.snapshot;
    return {
      number: current.number,
      url: current.url,
      title: snapshot?.title ?? null,
      state: snapshot?.state ?? "open",
      isDraft: snapshot?.isDraft ?? false,
      stateKnown: snapshot !== null,
    };
  }
  // With multiple links the server is the only source; a bare legacy link would
  // badge a pull request the sidebar no longer shows for this thread.
  const fallback =
    (supportsMultiplePullRequests ? null : thread.linkedPullRequest) ??
    thread.branchPullRequest ??
    null;
  if (fallback === null) return null;
  return {
    number: fallback.number,
    url: fallback.url,
    title: null,
    state: "open",
    isDraft: false,
    stateKnown: false,
  };
}
