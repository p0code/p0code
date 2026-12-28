import type { AccountProfileId } from "@t3tools/contracts";
import { providerInstanceInitials } from "@t3tools/client-runtime/state/provider-instance-display";
import { useGT } from "gt-react";
import {
  BriefcaseIcon,
  ChevronDownIcon,
  EllipsisIcon,
  GraduationCapIcon,
  UserRoundIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState, type MouseEvent, type RefObject } from "react";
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
import { SidebarMenuItem } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useProfileActivity } from "./useProfileActivity";
import { useProfileSwipe } from "./useProfileSwipe";

const ProfileEditor = lazy(() => import("./ProfileEditor"));

const PROFILE_ICONS = new Map([
  ["personal", <UserRoundIcon key="personal" className="size-4" aria-hidden />],
  ["school", <GraduationCapIcon key="school" className="size-4" aria-hidden />],
  ["work", <BriefcaseIcon key="work" className="size-4" aria-hidden />],
]);

/** Known names get an icon; others show initials, which tell custom profiles apart. */
function ProfileGlyph({ name }: { name: string }) {
  const icon = PROFILE_ICONS.get(name.trim().toLowerCase());
  if (icon) return icon;
  return (
    <span aria-hidden className="text-2xs font-semibold">
      {providerInstanceInitials(name)}
    </span>
  );
}

// Rem widths of one shortcut and of the menu button with its gap.
const SHORTCUT_WIDTH = 1.75;
const MENU_WIDTH = 1.875;

export function expandedProfileWidth(count: number) {
  return Math.min(count, 3) * SHORTCUT_WIDTH + (count > 2 ? MENU_WIDTH : 0);
}

/** A list item for the sidebar's utility row. */
export function SidebarAccountProfileToggle({
  contentRef,
  availableWidth = Infinity,
}: {
  contentRef?: RefObject<HTMLDivElement | null>;
  /** Rem left for profiles in the row. When the shortcuts do not fit, one menu replaces them. */
  availableWidth?: number;
}) {
  const enabled = usePrimarySettings((settings) => settings.accountProfiles.length > 0);
  return enabled ? (
    <ProfileSwitches contentRef={contentRef} availableWidth={availableWidth} />
  ) : null;
}
// A keyboard switch can replace the third shortcut. Leave focus outside the group alone.
function focusActiveProfile(node: HTMLElement | null) {
  if (node?.parentElement?.contains(document.activeElement)) node.focus({ preventScroll: true });
}
function ProfileSwitches({
  contentRef,
  availableWidth,
}: {
  contentRef: RefObject<HTMLDivElement | null> | undefined;
  availableWidth: number;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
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
  const compact = count > 1 && availableWidth < expandedProfileWidth(count);
  // Keep the first two shortcuts stable and the active profile in view.
  const visible = compact
    ? accountProfiles.filter((p) => p.id === activeAccountProfileId)
    : current > 2
      ? [...accountProfiles.slice(0, 2), selected]
      : accountProfiles.slice(0, 3);
  const activitySummary = (profile: typeof selected) => {
    const counts = profile.id !== activeAccountProfileId ? activity.get(profile.id) : undefined;
    return counts && (counts.needsYou || counts.failed || counts.done || counts.working)
      ? gt`${{ needsYou: counts.needsYou }} need you, ${{ failed: counts.failed }} failed, ${{ done: counts.done }} done, ${{ working: counts.working }} working`
      : undefined;
  };
  const hidden = accountProfiles.filter((p) => !visible.includes(p));
  const hiddenSummary = hidden
    .flatMap((profile) => {
      const summary = activitySummary(profile);
      return summary ? [profile.name + ": " + summary] : [];
    })
    .join(" · ");
  const switchLabel = gt`Switch account profile`;
  const menuLabel = compact
    ? [accountProfiles[current]?.name, switchLabel].filter(Boolean).join(" · ")
    : hidden.length
      ? gt`Switch account profile · ${{ count: hidden.length }} more`
      : switchLabel;
  const edit = (id: AccountProfileId) => (event: MouseEvent) => {
    event.preventDefault();
    setMenuOpen(false);
    setEditing(id);
  };
  return (
    <SidebarMenuItem className="shrink-0">
      <div className="flex items-center gap-0.5">
        {!compact && (
          <ToggleGroup
            aria-label={gt`Account profile`}
            variant="segmented"
            fill
            aria-busy={pendingId !== null}
            size="sm"
            value={activeAccountProfileId ? [activeAccountProfileId] : []}
            onValueChange={(next) => {
              const profile = accountProfiles.find((p) => p.id === next[0]);
              if (profile) select(profile.id);
            }}
          >
            {visible.map((profile, index) => {
              const summary = activitySummary(profile);
              return (
                <SharedTooltipTrigger
                  key={index === 2 ? "slot:third" : "profile:" + profile.id}
                  label={summary ? profile.name + " · " + summary : profile.name}
                  render={
                    <Toggle
                      value={profile.id}
                      className="min-w-7"
                      ref={profile.id === activeAccountProfileId ? focusActiveProfile : undefined}
                      aria-label={profile.name}
                      aria-description={summary}
                      onContextMenu={edit(profile.id)}
                    >
                      <ProfileGlyph name={profile.name} />
                    </Toggle>
                  }
                />
              );
            })}
          </ToggleGroup>
        )}
        {(compact || count > 2) && (
          <Menu open={menuOpen} onOpenChange={setMenuOpen}>
            <SharedTooltipTrigger
              label={hiddenSummary ? menuLabel + " · " + hiddenSummary : menuLabel}
              render={
                <MenuTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant={compact ? "secondary" : "ghost-muted"}
                      className={compact ? "w-8 sm:w-8" : "w-7"}
                      aria-label={menuLabel}
                      aria-description={hiddenSummary || undefined}
                      aria-busy={compact && pendingId !== null}
                      onContextMenu={compact ? edit(selected.id) : undefined}
                    />
                  }
                />
              }
            >
              {compact && current >= 0 ? (
                <span className="flex items-center gap-1">
                  <ProfileGlyph name={selected.name} />
                  <ChevronDownIcon className="size-3 opacity-70" aria-hidden />
                </span>
              ) : count > 3 && !compact ? (
                <span aria-hidden className="text-xs">
                  +{count - 3}
                </span>
              ) : (
                <EllipsisIcon className="size-4" aria-hidden />
              )}
            </SharedTooltipTrigger>
            <MenuPopup side="top" align="end">
              <MenuRadioGroup
                value={activeAccountProfileId ?? ""}
                onValueChange={(id) => {
                  const profile = accountProfiles.find((p) => p.id === id);
                  if (profile) select(profile.id);
                }}
              >
                {accountProfiles.map((profile) => {
                  const summary = activitySummary(profile);
                  return (
                    <MenuRadioItem
                      key={profile.id}
                      value={profile.id}
                      aria-description={summary}
                      title={summary}
                      onContextMenu={edit(profile.id)}
                    >
                      <span className="flex items-center gap-2">
                        <span className="flex w-5 shrink-0 justify-center">
                          <ProfileGlyph name={profile.name} />
                        </span>
                        <span className="break-all">{profile.name}</span>
                      </span>
                    </MenuRadioItem>
                  );
                })}
              </MenuRadioGroup>
              <MenuSeparator />
              <MenuItem onClick={() => setEditing(selected.id)}>{gt`Manage profiles`}</MenuItem>
            </MenuPopup>
          </Menu>
        )}
      </div>
      {editing && (
        <Suspense fallback={null}>
          <ProfileEditor
            environmentId={environmentId}
            profileId={editing}
            onClose={() => setEditing(null)}
          />
        </Suspense>
      )}
    </SidebarMenuItem>
  );
}
