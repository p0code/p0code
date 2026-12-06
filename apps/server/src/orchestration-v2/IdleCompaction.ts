import {
  isListedThreadLineage,
  type OrchestrationV2ThreadProjection,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { usageLimitsForModel } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
// How close to its reset a usage window counts as expiring, and how much must be left.
const USAGE_EXPIRY_LEAD_MS = 60 * 60_000;
const MIN_USAGE_LEFT_PERCENT = 5;
// A thread that just finished or was just opened may still be read or replied to; leave it alone.
const USAGE_EXPIRY_MIN_IDLE_MS = 15 * 60_000;

/**
 * Whether the model's quota is about to lapse unused: a weekly or monthly window
 * resets soon, and every window that limits the model still has room. A session
 * window resetting is not enough, since spending it also spends the weekly one.
 */
export function expiringUsageLeft(
  limits: ServerProviderUsageLimits,
  model: string,
  nowMs: number,
): boolean {
  const windows = usageLimitsForModel(limits, model).windows.filter(
    (window) => window.resetsAt === undefined || Date.parse(window.resetsAt) > nowMs,
  );
  return (
    windows.every((window) => 100 - window.usedPercent >= MIN_USAGE_LEFT_PERCENT) &&
    windows.some(
      (window) =>
        (window.kind === "weekly" || window.kind === "monthly") &&
        window.resetsAt !== undefined &&
        Date.parse(window.resetsAt) - nowMs <= USAGE_EXPIRY_LEAD_MS,
    )
  );
}

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

/**
 * An idle Claude thread large enough to compact, with its latest usage, or null
 * when compacting it would be wrong.
 */
function idleCompactionCandidate(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
) {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this Claude session.
  if (
    providerThread?.driver !== "claudeAgent" ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return null;
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  if ((usages[0]?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  return { runId: latestRun.id, usage: usages[0]! };
}

/**
 * An idle compaction candidate for spending expiring quota, or null while the user may still be on
 * the thread: its last run finished, or they last opened it, under 15 minutes ago.
 */
export function usageExpiryCompactionCandidate(records: IdleCompactionRecords, nowMs: number) {
  const candidate = idleCompactionCandidate(records, nowMs);
  if (candidate === null) return null;
  const completedAt = records.runs.find((run) => run.id === candidate.runId)?.completedAt;
  const lastActiveMs = Math.max(
    completedAt == null ? nowMs : DateTime.toEpochMillis(completedAt),
    records.thread.lastVisitedAt == null ? 0 : DateTime.toEpochMillis(records.thread.lastVisitedAt),
  );
  return nowMs - lastActiveMs < USAGE_EXPIRY_MIN_IDLE_MS ? null : candidate;
}

/**
 * When an idle Claude thread should compact, or null when it should not. The
 * window ends when the prompt cache of Claude's last request expires (1h on
 * subscriptions, 5m on API keys); compacting after that pays a full uncached
 * read.
 */
export function idleCompactionWindow(
  records: IdleCompactionRecords,
  nowMs: number,
): {
  readonly runId: IdleCompactionRecords["runs"][number]["id"];
  readonly startMs: number;
  readonly endMs: number;
} | null {
  const candidate = idleCompactionCandidate(records, nowMs);
  if (candidate === null) return null;
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. Treat it as unknown and skip.
  const expiresAt = candidate.usage.promptCacheExpiresAt;
  const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId: candidate.runId, startMs: endMs - LEAD_MS, endMs };
}
