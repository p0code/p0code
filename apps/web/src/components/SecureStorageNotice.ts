import { msg } from "gt-react";

import { environmentCatalog } from "../connection/catalog";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { toastManager } from "./ui/toast";

/**
 * Says why saved connections are missing while the desktop host cannot unseal them, without
 * covering the app: the keychain may be waiting on a prompt that nobody is there to answer.
 */
export function startSecureStorageNotice(): () => void {
  let toastId: ReturnType<typeof toastManager.add> | null = null;

  const unsubscribe = appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    (catalog) => {
      if (
        catalog.storageCatalogError?.reason !== "encryption-unavailable" ||
        catalog.storageCatalogError.pending
      ) {
        if (toastId !== null) toastManager.close(toastId);
        toastId = null;
        return;
      }
      if (toastId !== null) {
        return;
      }
      toastId = toastManager.add({
        type: "warning",
        title: m(msg("Saved connections are locked")),
        description: m(
          msg(
            "p0code can't open them until your system keychain allows it. Everything else works, but connection changes will only be kept until this window closes. If you denied access, quit and reopen p0code to be asked again.",
          ),
        ),
        timeout: 0,
        data: { actionLayout: "stacked-end" },
        actionProps: {
          children: m(msg("Retry secure storage")),
          onClick: () => window.location.reload(),
        },
      });
    },
    { immediate: true },
  );

  return () => {
    unsubscribe();
    if (toastId !== null) toastManager.close(toastId);
  };
}
