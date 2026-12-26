import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerThreadOverlay } from "./threadOverlayRetention";

export const threadKeysDialogAtom = Atom.make<{
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("thread-keys:dialog"));

export function openThreadKeysDialog(threadRef: ScopedThreadRef, title: string) {
  appAtomRegistry.set(threadKeysDialogAtom, { threadRef, title });
}

export function closeThreadKeysDialog() {
  appAtomRegistry.set(threadKeysDialogAtom, null);
}

registerThreadOverlay((threadKey) => {
  const dialog = appAtomRegistry.get(threadKeysDialogAtom);
  if (dialog && scopedThreadKey(dialog.threadRef) !== threadKey) closeThreadKeysDialog();
});
