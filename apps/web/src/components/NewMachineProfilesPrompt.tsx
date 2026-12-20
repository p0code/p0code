import {
  AuthSettingsWriteScope,
  type AccountProfile,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  addEnvironmentToProfiles,
  profilesMissingEnvironment,
} from "@t3tools/shared/accountProfiles";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentScope } from "../state/session";
import { usePrimarySettings, useUpdatePrimarySettings } from "../hooks/useSettings";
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
  const canWrite = useEnvironmentScope(primaryId, AuthSettingsWriteScope);
  const profiles = usePrimarySettings((settings) => settings.accountProfiles);
  // Machines already saved when the catalog loaded were set up before; only later ones ask.
  const [known, setKnown] = useState<ReadonlySet<EnvironmentId> | null>(null);
  const [answered, setAnswered] = useState<ReadonlySet<EnvironmentId>>(new Set());
  if (isReady && known === null) {
    setKnown(new Set(environments.map((environment) => environment.environmentId)));
  }
  if (known === null || !canWrite) return null;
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
    <MachineProfilesDialog
      key={added.environmentId}
      label={added.label}
      missing={profilesMissingEnvironment(profiles, added.environmentId)}
      environmentId={added.environmentId}
      onClose={finish}
    />
  );
}

export function MachineProfilesDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly missing: ReadonlyArray<AccountProfile>;
  readonly onClose: () => void;
}) {
  const primaryId = usePrimaryEnvironmentId();
  const updatePrimarySettings = useUpdatePrimarySettings();
  const gt = useGT();
  const [chosen, setChosen] = useState<ReadonlySet<AccountProfile["id"]>>(
    () => new Set(props.missing.map((profile) => profile.id)),
  );
  const profiles = usePrimarySettings((settings) => settings.accountProfiles);
  const confirm = () => {
    // Keep edits made while the dialog was open and only add visible selections.
    const latest =
      (primaryId ? readEnvironment(primaryId)?.serverConfig?.settings.accountProfiles : null) ??
      profiles;
    const selected = props.missing
      .filter((profile) => chosen.has(profile.id))
      .map((profile) => profile.id);
    if (selected.length > 0) {
      void updatePrimarySettings({
        accountProfiles: addEnvironmentToProfiles(latest, selected, props.environmentId),
      });
    }
    props.onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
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
              Select where to show this machine’s projects and threads. You can add it later from
              the machine’s menu in Settings → Environments.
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
          <Button variant="ghost" onClick={props.onClose}>
            {gt`Not now`}
          </Button>
          <Button
            disabled={!props.missing.some((profile) => chosen.has(profile.id))}
            onClick={confirm}
          >{gt`Add`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
