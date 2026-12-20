import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type AccountProfileId,
} from "@t3tools/contracts";
import { T } from "gt-react";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { AccountProfilesSettings } from "../settings/AccountProfilesSettings";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";

export default function ProfileEditor({
  environmentId,
  profileId,
  onClose,
}: {
  environmentId: EnvironmentId;
  profileId: AccountProfileId;
  onClose: () => void;
}) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Manage profiles</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <AccountProfilesSettings
            initialProfileId={profileId}
            environmentId={environmentId}
            providers={providers}
            readOnly={!writable}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
