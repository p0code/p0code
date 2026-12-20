import type { AccountProfileId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import { lazy, Suspense, useRef, useState, type RefObject } from "react";
import { usePrimarySettings } from "../../hooks/useSettings";
import { setActiveAccountProfile } from "../../state/accountProfiles";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuItem,
} from "../ui/menu";
import { Button } from "../ui/button";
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
// A keyboard switch can replace the third shortcut. Leave focus outside the group alone.
function focusActiveProfile(node: HTMLElement | null) {
  if (node?.parentElement?.contains(document.activeElement)) node.focus({ preventScroll: true });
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
  // Keep the first two shortcuts stable and the active profile in view.
  const visible =
    current > 2 ? [...accountProfiles.slice(0, 2), selected] : accountProfiles.slice(0, 3);
  const status = (profile: typeof selected) => {
    const counts = profile.id !== activeAccountProfileId ? activity.get(profile.id) : undefined;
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
    return { color, summary };
  };
  const hidden = accountProfiles.filter((p) => !visible.includes(p));
  const hiddenStatus = hidden.map(status);
  const priority = ["bg-amber-500", "bg-red-500", "bg-emerald-500", "bg-sky-500"];
  const hiddenColor = priority.find((color) => hiddenStatus.some((item) => item.color === color));
  const menuLabel = hidden.length
    ? gt`Switch account profile · ${{ count: hidden.length }} more`
    : gt`Switch account profile`;
  return (
    <div className="flex items-center gap-1 pb-1">
      <ToggleGroup
        aria-label={gt`Account profile`}
        variant="segmented"
        fill
        aria-busy={pendingId !== null}
        size="sm"
        className="min-w-0 flex-1"
        value={activeAccountProfileId ? [activeAccountProfileId] : []}
        onValueChange={(next) => {
          const profile = accountProfiles.find((p) => p.id === next[0]);
          if (profile) select(profile.id);
        }}
      >
        {visible.map((profile, index) => {
          const { color, summary } = status(profile);
          return (
            <SharedTooltipTrigger
              key={index === 2 ? "slot:third" : "profile:" + profile.id}
              label={summary ? profile.name + " · " + summary : profile.name}
              render={
                <Toggle
                  value={profile.id}
                  ref={profile.id === activeAccountProfileId ? focusActiveProfile : undefined}
                  aria-description={summary}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setEditing(profile.id);
                  }}
                  className={
                    count >= 3 ? "min-w-0 flex-auto sm:min-w-0" : "min-w-0 flex-1 sm:min-w-0"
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
      {count > 2 ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={menuLabel}
                title={menuLabel}
                aria-description={
                  hiddenStatus
                    .map((item) => item.summary)
                    .filter(Boolean)
                    .join(" · ") || undefined
                }
              />
            }
          >
            {count > 3 ? (
              <span aria-hidden className="text-xs">
                +{count - 3}
                {hiddenColor && (
                  <span className={"absolute right-0 top-0 size-1.5 rounded-full " + hiddenColor} />
                )}
              </span>
            ) : (
              <EllipsisIcon className="size-4" aria-hidden />
            )}
          </MenuTrigger>
          <MenuPopup side="top" align="end">
            <MenuRadioGroup
              value={activeAccountProfileId ?? ""}
              onValueChange={(id) => {
                const profile = accountProfiles.find((p) => p.id === id);
                if (profile) select(profile.id);
              }}
            >
              {accountProfiles.map((profile) => {
                const { color, summary } = status(profile);
                return (
                  <MenuRadioItem
                    key={profile.id}
                    value={profile.id}
                    aria-description={summary}
                    title={summary}
                  >
                    <span className="break-all">{profile.name}</span>
                    {color && (
                      <span aria-hidden className={"size-1.5 shrink-0 rounded-full " + color} />
                    )}
                  </MenuRadioItem>
                );
              })}
            </MenuRadioGroup>
            <MenuSeparator />
            <MenuItem onClick={() => setEditing(selected.id)}>{gt`Manage profiles`}</MenuItem>
          </MenuPopup>
        </Menu>
      ) : (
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
      )}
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
