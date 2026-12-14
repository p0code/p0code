import { useGT } from "gt-react";
import { CheckIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { setActiveAccountProfile } from "../../state/accountProfiles";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

/** One-click segmented toggle between account profiles (e.g. Work / Personal) above the sidebar utility bar. */
export function SidebarAccountProfileToggle() {
  const [pendingId, setPendingId] = useState<string | null>(null);
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const { accountProfiles, activeAccountProfileId } = usePrimarySettings((settings) => ({
    accountProfiles: settings.accountProfiles,
    activeAccountProfileId: settings.activeAccountProfileId,
  }));
  if (environmentId === null || accountProfiles.length < 2) return null;
  return (
    <div className="pb-1">
      <ToggleGroup
        aria-label={gt`Account profile`}
        variant="segmented"
        aria-busy={pendingId !== null}
        size="sm"
        className="w-full"
        value={activeAccountProfileId ? [activeAccountProfileId] : []}
        onValueChange={(next) => {
          const id = next[0];
          if (pendingId !== null || id === undefined || id === activeAccountProfileId) return;
          const profile = accountProfiles.find((candidate) => candidate.id === id);
          if (!profile) return;
          setPendingId(profile.id);
          void setActiveAccountProfile(environmentId, profile.id).finally(() => setPendingId(null));
        }}
      >
        {accountProfiles.map((profile) => (
          <Toggle
            key={profile.id}
            value={profile.id}
            title={profile.name}
            variant="emphasized"
            className="min-w-0 flex-1"
          >
            {pendingId === profile.id ? (
              <LoaderCircleIcon aria-hidden className="size-3.5 motion-safe:animate-spin" />
            ) : activeAccountProfileId === profile.id ? (
              <CheckIcon aria-hidden className="size-3.5 opacity-100" strokeWidth={3} />
            ) : null}
            <span className="truncate">{profile.name}</span>
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}
