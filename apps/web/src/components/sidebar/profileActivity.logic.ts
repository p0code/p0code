import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { type AccountProfileId, isEnvironmentAllowedInActiveProfile } from "@t3tools/contracts";
import { isThreadInActiveAccountProfile } from "@t3tools/shared/accountProfiles";

import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import {
  type ActiveProfileThreadVisibility,
  resolveEffectiveProfileSettings,
} from "../../state/projects";

/** What a thread contributes to its profile's activity, as the sidebar's folder dot reads it. */
export type ProfileActivityKind = "needsYou" | "failed" | "done" | "working";

export interface ProfileActivityCounts {
  /** Approval, input, a guest request or a usage limit. */
  readonly needsYou: number;
  /** A failed run not opened since. */
  readonly failed: number;
  /** A finished run not opened since. */
  readonly done: number;
  /** Running or setting up. */
  readonly working: number;
}

export const EMPTY_PROFILE_ACTIVITY: ProfileActivityCounts = {
  needsYou: 0,
  failed: 0,
  done: 0,
  working: 0,
};

export type ProfileActivityThread = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "lineage"
  | "archivedAt"
  | "settledOverride"
  | "snoozedUntil"
  | "latestRun"
  | "lastVisitedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
  | "pendingBackgroundTasks"
> &
  Parameters<typeof effectiveSnoozed>[0];

/** Same buckets as `resolveProjectFolderDot`, per thread. `lastVisitedAt` is the row's resolved visit. */
export function classifyProfileActivity(
  thread: Parameters<typeof resolveThreadListRowStatus>[0],
): ProfileActivityKind | null {
  const status = resolveThreadListRowStatus(thread);
  if (status === "input" || status === "approval" || status === "request" || status === "limited")
    return "needsYou";
  if (status === "failed") return "failed";
  if (status === "ready" && hasUnseenCompletion(thread)) return "done";
  if (status === "working" || status === "preparing") return "working";
  return null;
}

/** Whether a thread would show if `profileId` were the active profile. */
export function isThreadInProfile(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">,
  profileId: AccountProfileId,
  visibility: Omit<ActiveProfileThreadVisibility, "hiddenEnvironments" | "hiddenProjectKeys">,
): boolean {
  const asProfile = <S extends { readonly activeAccountProfileId?: unknown }>(settings: S) => ({
    ...settings,
    activeAccountProfileId: profileId,
  });
  // Machines: the primary's profiles decide when it separates, as `profileHiddenEnvironmentIds`.
  const machineSettings =
    visibility.primarySeparating ?? visibility.separatingByEnvironment.get(thread.environmentId);
  if (
    machineSettings !== undefined &&
    !isEnvironmentAllowedInActiveProfile(asProfile(machineSettings), thread.environmentId)
  ) {
    return false;
  }
  const settings = resolveEffectiveProfileSettings(
    thread.environmentId,
    visibility.separatingByEnvironment,
    visibility.primarySeparating,
  );
  if (settings === undefined) return true;
  const projectKey =
    thread.projectId === null ? null : `${thread.environmentId}:${thread.projectId}`;
  const isScratchProject =
    projectKey === null ? true : visibility.projectScratchByKey.get(projectKey);
  return isThreadInActiveAccountProfile(asProfile(settings), {
    id: thread.id,
    projectId: thread.projectId,
    ...(isScratchProject !== undefined ? { isScratchProject } : {}),
  });
}

/**
 * Activity counts by profile over the threads the active list would show: archived, settled,
 * snoozed and threads shown under a parent are left out. A thread counts once per profile it
 * shows in (normally one; every profile when profiles don't separate its machine).
 */
export function countProfileActivity(input: {
  readonly profileIds: ReadonlyArray<AccountProfileId>;
  readonly threads: ReadonlyArray<ProfileActivityThread>;
  readonly visibility: Omit<
    ActiveProfileThreadVisibility,
    "hiddenEnvironments" | "hiddenProjectKeys"
  >;
  readonly delegatedUnderParent: ReadonlySet<string>;
  /** Local visit watermarks by scoped thread key, for servers that don't send `lastVisitedAt`. */
  readonly localLastVisitedAtByKey: Readonly<Record<string, string>>;
  readonly now: string;
}): ReadonlyMap<AccountProfileId, ProfileActivityCounts> {
  const counts = new Map<
    AccountProfileId,
    { -readonly [K in keyof ProfileActivityCounts]: number }
  >(input.profileIds.map((id) => [id, { ...EMPTY_PROFILE_ACTIVITY }]));
  for (const thread of input.threads) {
    if (thread.archivedAt !== null || thread.settledOverride === "settled") continue;
    if (effectiveSnoozed(thread, { now: input.now })) continue;
    const ref = { environmentId: thread.environmentId, threadId: thread.id };
    if (isShownUnderParent(ref, thread.lineage, input.delegatedUnderParent)) continue;
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      input.localLastVisitedAtByKey[scopedThreadKey(ref)],
    );
    const kind = classifyProfileActivity({ ...thread, lastVisitedAt });
    if (kind === null) continue;
    for (const [profileId, profileCounts] of counts) {
      if (isThreadInProfile(thread, profileId, input.visibility)) profileCounts[kind] += 1;
    }
  }
  return counts;
}
