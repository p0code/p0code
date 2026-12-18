import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";

/**
 * Hides a modal, then unmounts it and runs what was picked. `onDismiss` belongs on the `Modal`;
 * only iOS calls it.
 */
export function useModalDismissal(onClose: () => void) {
  const [visible, setVisible] = useState(true);
  const pendingAction = useRef<(() => void) | null>(null);
  const closing = useRef(false);
  const dismissed = useRef(false);
  const dismissFallback = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onDismiss = () => {
    if (dismissFallback.current !== null) clearTimeout(dismissFallback.current);
    dismissFallback.current = null;
    if (dismissed.current) return;
    dismissed.current = true;
    // Present navigation sheets only after UIKit has dismissed this modal.
    onClose();
    pendingAction.current?.();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the dismiss fallback timer on unmount
  useEffect(
    () => () => {
      if (dismissFallback.current !== null) clearTimeout(dismissFallback.current);
    },
    [],
  );

  const close = (run?: () => void) => {
    if (closing.current) return;
    closing.current = true;
    pendingAction.current = run ?? null;
    setVisible(false);
    // Android's hidden Modal renders nothing and never reports dismissal, so there is no wait.
    if (Platform.OS === "android") onDismiss();
    // iOS may drop onDismiss during presentation or competing sheets; a fallback clears stale state.
    else dismissFallback.current = setTimeout(onDismiss, 400);
  };

  return { visible, close, onDismiss };
}
