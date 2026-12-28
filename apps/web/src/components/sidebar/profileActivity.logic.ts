import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  type AccountProfileId,
  type EnvironmentId,
  isEnvironmentAllowedInActiveProfile,
} from "@t3tools/contracts";
import { isThreadInActiveAccountProfile } from "@t3tools/shared/accountProfiles";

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

const EMPTY_PROFILE_ACTIVITY: ProfileActivityCounts = {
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

type ActivityVisibility = Omit<
  ActiveProfileThreadVisibility,
  "hiddenEnvironments" | "hiddenProjectKeys"
>;
type ActivityCounts = Record<ProfileActivityKind, number>;

function profilesForEnvironment(
  environmentId: EnvironmentId,
  visibility: ActivityVisibility,
  counts: ReadonlyMap<AccountProfileId, ActivityCounts>,
) {
  const settings = resolveEffectiveProfileSettings(
    environmentId,
    visibility.separatingByEnvironment,
    visibility.primarySeparating,
  );
  // The primary's machine links govern even when the remote's profiles haven't synced.
  const machineSettings =
    visibility.primarySeparating ?? visibility.separatingByEnvironment.get(environmentId);
  const profiles = [];
  for (const [activeAccountProfileId, profileCounts] of counts) {
    if (
      machineSettings !== undefined &&
      !isEnvironmentAllowedInActiveProfile(
        { accountProfiles: machineSettings.accountProfiles, activeAccountProfileId },
        environmentId,
      )
    )
      continue;
    profiles.push({
      counts: profileCounts,
      settings: settings && { ...settings, activeAccountProfileId },
    });
  }
  return profiles;
}

/**
 * Activity counts by profile over the threads the active list would show: archived, settled,
 * snoozed and threads shown under a parent are left out. A thread counts once per profile it
 * shows in (normally one; every profile when profiles don't separate its machine).
 */
export function countProfileActivity(input: {
  readonly profileIds: ReadonlyArray<AccountProfileId>;
  readonly threads: ReadonlyArray<ProfileActivityThread>;
  readonly visibility: ActivityVisibility;
  readonly delegatedUnderParent: ReadonlySet<string>;
  /** Local visit watermarks by scoped thread key, for servers that don't send `lastVisitedAt`. */
  readonly localLastVisitedAtByKey: Readonly<Record<string, string>>;
  readonly now: string;
}): ReadonlyMap<AccountProfileId, ProfileActivityCounts> {
  const counts = new Map<AccountProfileId, ActivityCounts>(
    input.profileIds.map((id) => [id, { ...EMPTY_PROFILE_ACTIVITY }]),
  );
  const profilesByEnvironment = new Map<EnvironmentId, ReturnType<typeof profilesForEnvironment>>();
  for (const thread of input.threads) {
    if (thread.archivedAt !== null || thread.settledOverride === "settled") continue;
    if (effectiveSnoozed(thread, { now: input.now })) continue;
    const ref = { environmentId: thread.environmentId, threadId: thread.id };
    if (isShownUnderParent(ref, thread.lineage, input.delegatedUnderParent)) continue;
    const localVisit =
      thread.lastVisitedAt === undefined
        ? input.localLastVisitedAtByKey[scopedThreadKey(ref)]
        : undefined;
    const kind = classifyProfileActivity(
      localVisit === undefined ? thread : { ...thread, lastVisitedAt: localVisit },
    );
    if (kind === null) continue;
    let profiles = profilesByEnvironment.get(thread.environmentId);
    if (!profiles) {
      profiles = profilesForEnvironment(thread.environmentId, input.visibility, counts);
      profilesByEnvironment.set(thread.environmentId, profiles);
    }
    const profiledThread = {
      id: thread.id,
      projectId: thread.projectId,
      isScratchProject:
        thread.projectId === null
          ? true
          : input.visibility.projectScratchByKey.get(`${thread.environmentId}:${thread.projectId}`),
    };
    for (const profile of profiles) {
      if (isThreadInActiveAccountProfile(profile.settings, profiledThread))
        profile.counts[kind] += 1;
    }
  }
  return counts;
}
