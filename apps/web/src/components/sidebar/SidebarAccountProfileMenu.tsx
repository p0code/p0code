import type { AccountProfileId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import { lazy, Suspense, useRef, useState, type RefObject } from "react";
import { usePrimarySettings } from "../../hooks/useSettings";
import { setActiveAccountProfile } from "../../state/accountProfiles";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useProfileActivity } from "./useProfileActivity";
import { useProfileSwipe } from "./useProfileSwipe";

const ProfileEditor = lazy(() => import("./ProfileEditor"));

export function SidebarAccountProfileToggle({
  contentRef,
}: {
  contentRef?: RefObject<HTMLDivElement | null>;
}) {
  const enabled = usePrimarySettings((settings) => settings.accountProfiles.length > 0);
  return enabled ? <ProfileSwitches contentRef={contentRef} /> : null;
}
function reveal(node: HTMLElement | null) {
  if (node?.parentElement && node.parentElement.scrollWidth > node.parentElement.clientWidth)
    node.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function ProfileSwitches({
  contentRef,
}: {
  contentRef: RefObject<HTMLDivElement | null> | undefined;
}) {
  const [editing, setEditing] = useState<AccountProfileId | null>(null);
  const [pendingId, setPendingId] = useState<AccountProfileId | null>(null);
  const switching = useRef(false);
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const { accountProfiles, activeAccountProfileId } = usePrimarySettings((settings) => ({
    accountProfiles: settings.accountProfiles,
    activeAccountProfileId: settings.activeAccountProfileId,
  }));
  const activity = useProfileActivity(accountProfiles);
  const select = (id: AccountProfileId) => {
    if (!environmentId || switching.current || id === activeAccountProfileId) return;
    switching.current = true;
    setPendingId(id);
    void setActiveAccountProfile(environmentId, id).finally(() => {
      switching.current = false;
      setPendingId(null);
    });
  };
  const current = accountProfiles.findIndex((p) => p.id === activeAccountProfileId);
  const count = accountProfiles.length;
  useProfileSwipe(count > 1 && environmentId ? contentRef : null, (step) => {
    if (editing || count < 2) return;
    const next =
      accountProfiles[current < 0 ? (step > 0 ? 0 : count - 1) : (current + step + count) % count];
    if (next) select(next.id);
  });
  const selected = accountProfiles[current] ?? accountProfiles[0];
  if (!environmentId || !selected) return null;
  return (
    <div className="flex items-center gap-1 pb-1">
      <ToggleGroup
        aria-label={gt`Account profile`}
        variant="segmented"
        fill
        aria-busy={pendingId !== null}
        size="sm"
        className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]"
        value={activeAccountProfileId ? [activeAccountProfileId] : []}
        onValueChange={(next) => {
          const profile = accountProfiles.find((p) => p.id === next[0]);
          if (profile) select(profile.id);
        }}
      >
        {accountProfiles.map((profile) => {
          const counts =
            profile.id !== activeAccountProfileId ? activity.get(profile.id) : undefined;
          const color = counts?.needsYou
            ? "bg-amber-500"
            : counts?.failed
              ? "bg-red-500"
              : counts?.done
                ? "bg-emerald-500"
                : counts?.working
                  ? "bg-sky-500"
                  : null;
          const summary =
            counts && color
              ? gt`${{ needsYou: counts.needsYou }} need you, ${{ failed: counts.failed }} failed, ${{ done: counts.done }} done, ${{ working: counts.working }} working`
              : undefined;
          return (
            <SharedTooltipTrigger
              key={profile.id}
              label={summary ? profile.name + " · " + summary : profile.name}
              render={
                <Toggle
                  value={profile.id}
                  aria-description={summary}
                  ref={profile.id === activeAccountProfileId ? reveal : undefined}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setEditing(profile.id);
                  }}
                  className={
                    count === 2 ? "min-w-0 flex-1 sm:min-w-0" : "min-w-20 flex-1 sm:min-w-20"
                  }
                >
                  <span
                    className={
                      profile.id === activeAccountProfileId ? "truncate font-semibold" : "truncate"
                    }
                  >
                    {profile.name}
                  </span>
                  {color && (
                    <span aria-hidden className={"size-1.5 shrink-0 rounded-full " + color} />
                  )}
                </Toggle>
              }
            />
          );
        })}
      </ToggleGroup>
      <SharedTooltipTrigger
        label={gt`Manage profiles`}
        render={
          <button
            type="button"
            aria-label={gt`Manage profiles`}
            onClick={() => setEditing(selected.id)}
            className="grid size-7 focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <EllipsisIcon className="size-4" aria-hidden />
          </button>
        }
      />
      {editing && (
        <Suspense fallback={null}>
          <ProfileEditor
            environmentId={environmentId}
            profileId={editing}
            onClose={() => setEditing(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
