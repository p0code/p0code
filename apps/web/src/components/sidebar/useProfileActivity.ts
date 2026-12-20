import { useAtomValue } from "@effect/atom-react";
import type { AccountProfile, AccountProfileId } from "@t3tools/contracts";

import { useDelegatedUnderParent, useQuietThreadShells } from "../../state/entities";
import { activeProfileThreadVisibilityAtom } from "../../state/projects";
import { useUiStateStore } from "../../uiStateStore";
import { useSnoozeWakeClock } from "../Sidebar.logic";
import { countProfileActivity, type ProfileActivityCounts } from "./profileActivity.logic";

export {
  EMPTY_PROFILE_ACTIVITY,
  type ProfileActivityCounts,
  type ProfileActivityKind,
} from "./profileActivity.logic";

/**
 * Needs you / failed / done / working counts for each profile, keyed by profile id, using the same
 * thread statuses as the sidebar rows and the same filing as the active-profile filter. Every
 * profile passed in gets an entry, zeros included.
 */
export function useProfileActivity(
  profiles: ReadonlyArray<Pick<AccountProfile, "id">>,
): ReadonlyMap<AccountProfileId, ProfileActivityCounts> {
  const threads = useQuietThreadShells();
  const visibility = useAtomValue(activeProfileThreadVisibilityAtom);
  const delegatedUnderParent = useDelegatedUnderParent();
  const localLastVisitedAtByKey = useUiStateStore((state) => state.threadLastVisitedAtById);
  const nowMs = useSnoozeWakeClock(threads);
  return countProfileActivity({
    profileIds: profiles.map((profile) => profile.id),
    threads,
    visibility,
    delegatedUnderParent,
    localLastVisitedAtByKey,
    now: new Date(nowMs).toISOString(),
  });
}
