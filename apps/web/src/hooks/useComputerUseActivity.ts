import type { DesktopComputerUseActivity } from "@t3tools/contracts";
import { useEffect, useState } from "react";

/** The desktop's one computer-use session, whichever thread owns it. */
export function useComputerUseActivity() {
  const state = useState<DesktopComputerUseActivity | null>(null);
  const [, setActivity] = state;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- desktop IPC reports the active computer-use session and clears it when revoked
  useEffect(() => {
    const subscribe = window.desktopBridge?.onComputerUseActivity;
    if (!subscribe) return;
    return subscribe((next) => {
      setActivity((current) => {
        if (next === null) return current === null ? current : null;
        return current !== null &&
          current.threadId === next.threadId &&
          current.title === next.title &&
          current.action === next.action
          ? current
          : next;
      });
    });
  }, [setActivity]);

  return state;
}
