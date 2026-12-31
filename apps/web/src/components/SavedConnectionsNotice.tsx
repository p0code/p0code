import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { LockKeyholeIcon } from "lucide-react";

import { environmentCatalog } from "~/connection/catalog";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";

/** Discovery still works when the desktop cannot open the saved list. Keep the two states distinct. */
export function SavedConnectionsNotice() {
  const gt = useGT();
  const error = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (state) => state.storageCatalogError,
  );
  if (!error) return null;
  const locked = error.reason === "encryption-unavailable";
  return (
    <Alert variant="warning" className="my-2" role="status">
      <LockKeyholeIcon />
      <AlertTitle>
        {locked
          ? gt`Saved connections are locked`
          : gt`Your saved environments could not be loaded`}
      </AlertTitle>
      <AlertDescription>
        {locked
          ? error.pending
            ? gt`Allow keychain access to load your saved machines. Wait before pairing them again.`
            : gt`Unlock your system keychain, then quit and reopen p0code. Machines shown by T3 Connect may already be saved. New connections are temporary.`
          : error.keptPath
            ? gt`Preserved copy: ${{ path: error.keptPath }}`
            : gt`Your projects and threads are still on disk. Reconnect this machine or add your remote environments again.`}
      </AlertDescription>
    </Alert>
  );
}
