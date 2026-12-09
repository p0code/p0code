import { type AccountProfile, type EnvironmentId } from "@t3tools/contracts";
import {
  addEnvironmentToProfiles,
  profilesMissingEnvironment,
} from "@t3tools/shared/accountProfiles";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useUpdatePrimarySettings } from "../hooks/useSettings";
import { readEnvironment, useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

/**
 * Asks which account profiles a machine added in this session joins. A profile that lists its
 * machines would otherwise leave the new one out and hide its threads.
 */
export function NewMachineProfilesPrompt() {
  const { isReady, environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const updatePrimarySettings = useUpdatePrimarySettings();
  // Machines already saved when the catalog loaded were set up before; only later ones ask.
  const [known, setKnown] = useState<ReadonlySet<EnvironmentId> | null>(null);
  const [answered, setAnswered] = useState<ReadonlySet<EnvironmentId>>(new Set());
  if (isReady && known === null) {
    setKnown(new Set(environments.map((environment) => environment.environmentId)));
  }
  const profiles =
    environments.find((environment) => environment.environmentId === primaryId)?.serverConfig
      ?.settings.accountProfiles ?? null;
  if (known === null || profiles === null) return null;
  const added = environments.find(
    (environment) =>
      environment.environmentId !== primaryId &&
      !known.has(environment.environmentId) &&
      !answered.has(environment.environmentId) &&
      profilesMissingEnvironment(profiles, environment.environmentId).length > 0,
  );
  if (added === undefined) return null;
  const finish = () => setAnswered((current) => new Set([...current, added.environmentId]));
  return (
    <ProfilesDialog
      key={added.environmentId}
      label={added.label}
      missing={profilesMissingEnvironment(profiles, added.environmentId)}
      onConfirm={(profileIds) => {
        if (profileIds.length > 0) {
          // The profiles as they are now, so edits made while the dialog was open are kept.
          const latest =
            (primaryId === null ? null : readEnvironment(primaryId))?.serverConfig?.settings
              .accountProfiles ?? profiles;
          void updatePrimarySettings({
            accountProfiles: addEnvironmentToProfiles(latest, profileIds, added.environmentId),
          });
        }
        finish();
      }}
      onSkip={finish}
    />
  );
}

function ProfilesDialog(props: {
  readonly label: string;
  readonly missing: ReadonlyArray<AccountProfile>;
  readonly onConfirm: (profileIds: ReadonlyArray<AccountProfile["id"]>) => void;
  readonly onSkip: () => void;
}) {
  const gt = useGT();
  const [chosen, setChosen] = useState<ReadonlySet<AccountProfile["id"]>>(
    () => new Set(props.missing.map((profile) => profile.id)),
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onSkip();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Add <Var>{props.label}</Var> to which profiles?
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              These profiles only show the machines they list. Its projects and threads stay hidden
              in the ones you leave unticked.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-1 rounded-lg border border-border/60 p-2">
            {props.missing.map((profile) => (
              <label key={profile.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  aria-label={profile.name}
                  checked={chosen.has(profile.id)}
                  onCheckedChange={(checked) =>
                    setChosen((current) => {
                      const next = new Set(current);
                      if (checked === true) next.add(profile.id);
                      else next.delete(profile.id);
                      return next;
                    })
                  }
                />
                <span className="truncate">{profile.name}</span>
              </label>
            ))}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={props.onSkip}>
            {gt`Not now`}
          </Button>
          <Button onClick={() => props.onConfirm([...chosen])}>{gt`Add`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
