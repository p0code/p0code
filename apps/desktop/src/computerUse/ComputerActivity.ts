import type { DesktopComputerUseActivity } from "@t3tools/contracts";
import type * as Electron from "electron";
import { COMPUTER_ACTIVITY_CHANNEL, COMPUTER_STOP_CHANNEL } from "../ipc/channels.ts";

// The desktop has one active grant. Only the main renderer can subscribe or
// revoke it. Preview guests and the target app receive neither IPC capability.
let current: DesktopComputerUseActivity | null = null;
let revoke: (() => void) | undefined;
const listeners = new Set<() => void>();

export function publishComputerActivity(
  state: DesktopComputerUseActivity | null,
  stop?: () => void,
) {
  current = state;
  revoke = state ? stop : undefined;
  for (const listener of listeners) listener();
}

export function attachComputerActivity(
  contents: Electron.WebContents,
  trustedUrl: (url: string) => boolean,
) {
  const send = () => {
    if (!contents.isDestroyed() && trustedUrl(contents.getURL())) {
      contents.send(COMPUTER_ACTIVITY_CHANNEL, current);
    }
  };
  const subscribe = (event: Electron.IpcMainEvent) => {
    if (event.senderFrame !== contents.mainFrame || !trustedUrl(contents.getURL())) return;
    listeners.add(send);
    send();
  };
  const stop = (event: Electron.IpcMainEvent, threadId: unknown) => {
    if (
      event.senderFrame === contents.mainFrame &&
      trustedUrl(contents.getURL()) &&
      current &&
      current.threadId === threadId
    )
      revoke?.();
  };
  contents.ipc.on(COMPUTER_ACTIVITY_CHANNEL, subscribe);
  contents.ipc.on(COMPUTER_STOP_CHANNEL, stop);
  contents.once("destroyed", () => listeners.delete(send));
}
