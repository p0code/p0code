import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import type {
  DeployOverview,
  DeployPendingApproval,
  DeployRecord,
  EnvironmentId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { collectLimitAccounts, type LimitAccount } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

import type { Thread } from "../types";
import { threadsNeedingYou } from "./CommandPalette.logic";

/** The share used at which usage rows elsewhere turn to a warning tone. */
const LOW_QUOTA_USED_PERCENT = 80;

export interface AgentThreadActivity {
  readonly kind: "approval" | "input" | "failure" | "limited" | "command";
  readonly thread: Thread;
  /** The listed thread a child works for; null for a thread of its own. */
  readonly parent: Thread | null;
  readonly at: string;
}

const threadKeyOf = (thread: Pick<Thread, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const newestFirst = (left: { readonly at: string }, right: { readonly at: string }) =>
  Date.parse(right.at) - Date.parse(left.at);

export function collectThreadActivity(input: {
  readonly visible: ReadonlyArray<Thread>;
  readonly writable: ReadonlySet<EnvironmentId>;
  readonly now: string;
}): AgentThreadActivity[] {
  const { visible, writable, now } = input;
  const byKey = new Map(visible.map((thread) => [threadKeyOf(thread), thread]));
  const parentOf = (thread: Thread) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const parentKey = scopedThreadKey(resolveListedAncestorThreadRef(ref, visible));
    return parentKey === scopedThreadKey(ref) ? null : (byKey.get(parentKey) ?? null);
  };
  const isParked = (thread: Thread) =>
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.handoff?.state === "departed" ||
    effectiveSnoozed(thread, { now });

  const requests = threadsNeedingYou(input);
  const requesting = new Set(requests.map(threadKeyOf));
  const activity = requests.map((thread): AgentThreadActivity => ({
    kind: thread.hasPendingApprovals ? "approval" : "input",
    thread,
    parent: parentOf(thread),
    at: thread.source.pendingRuntimeRequest
      ? DateTime.formatIso(thread.source.pendingRuntimeRequest.createdAt)
      : (thread.pendingUserInputAt ?? thread.updatedAt),
  }));

  for (const thread of visible) {
    const failed = hasUnseenRunFailure(thread);
    const running = thread.pendingBackgroundTasks.some((task) => task.kind === "command");
    if (
      (!failed && !running) ||
      !writable.has(thread.environmentId) ||
      requesting.has(threadKeyOf(thread)) ||
      isParked(thread)
    )
      continue;
    const parent = parentOf(thread);
    if (parent && isParked(parent)) continue;
    if (failed) {
      const limited = thread.runtime?.lastErrorClass === "usage_limit";
      const at = thread.latestRun?.completedAt ?? thread.updatedAt;
      // A newer parent turn handles an unseen child failure, but its command may still be running.
      const parentTurnAt = parent?.latestRun?.requestedAt;
      const handled = parentTurnAt && Date.parse(parentTurnAt) > Date.parse(at);
      if (!handled && !(limited && thread.limitRecovery?.autoResume)) {
        activity.push({ kind: limited ? "limited" : "failure", thread, parent, at });
        continue;
      }
    }
    if (running) activity.push({ kind: "command", thread, parent, at: thread.updatedAt });
  }
  return activity.toSorted(newestFirst);
}

export interface DeployActivity {
  readonly environmentId: EnvironmentId;
  readonly failures: ReadonlyArray<DeployRecord>;
  readonly approvals: ReadonlyArray<DeployPendingApproval>;
}

/** Targets whose newest deployment failed, and deploys held for approval, in shown projects. */
export function collectDeployActivity(
  overviews: ReadonlyMap<EnvironmentId, DeployOverview>,
  /** `environmentId:projectId` keys the active profile shows. */
  projectKeys: ReadonlySet<string>,
): DeployActivity[] {
  return [...overviews].map(([environmentId, overview]) => {
    const shown = (item: { readonly projectId: string }) =>
      projectKeys.has(`${environmentId}:${item.projectId}`);
    const seen = new Set<string>();
    // The server lists deployments newest first.
    const failures = overview.deployments.filter((record) => {
      const target = JSON.stringify([
        record.projectId,
        record.accountId,
        record.targetName,
        record.environment,
      ]);
      if (seen.has(target)) return false;
      seen.add(target);
      return record.state === "error" && shown(record);
    });
    return { environmentId, failures, approvals: overview.approvals.filter(shown) };
  });
}

export interface QuotaActivity {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
}

/** Each account's fullest limit window, once it is nearly used up. */
export function collectQuotaActivity(
  hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly providers: ReadonlyArray<ServerProvider>;
  }>,
  now: number,
): QuotaActivity[] {
  const accounts = collectLimitAccounts(
    new Map(
      hosts.map(({ environmentId, label, providers }) => [
        environmentId,
        { entry: { target: { label } }, serverConfig: { providers } },
      ]),
    ),
  );
  return accounts
    .flatMap((account) => {
      const window = account.limits.windows
        .filter(
          ({ usedPercent, resetsAt }) =>
            usedPercent >= LOW_QUOTA_USED_PERCENT &&
            // A reading from before the reset says nothing about the window running now.
            !(resetsAt !== undefined && Date.parse(resetsAt) <= now),
        )
        .toSorted((left, right) => right.usedPercent - left.usedPercent)[0];
      return window === undefined ? [] : [{ account, window }];
    })
    .toSorted((left, right) => right.window.usedPercent - left.window.usedPercent);
}
