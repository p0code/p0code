import type { DesktopComputerUseActivity, DesktopComputerUsePreview } from "@t3tools/contracts";
import type * as Electron from "electron";
import {
  COMPUTER_ACTIVITY_CHANNEL,
  COMPUTER_PREVIEW_CHANNEL,
  COMPUTER_SETUP_CHANNEL,
  COMPUTER_STOP_CHANNEL,
} from "../ipc/channels.ts";

// The desktop has one active grant. Only the main renderer can subscribe or
// revoke it. Preview guests and the target app receive neither IPC capability.
let current: DesktopComputerUseActivity | null = null;
let revoke: (() => void) | undefined;
const listeners = new Set<() => void>();

// A denied start can offer setup in the requesting thread, never grant access or open Settings.
const setupListeners = new Set<(threadId: string) => void>();
export function publishComputerSetupNeeded(threadId: string) {
  for (const listener of setupListeners) listener(threadId);
}

interface PreviewOffer {
  readonly threadId: string;
  /** Captures only between this call and the returned one. */
  readonly open: (
    shown: () => boolean,
    emit: (preview: DesktopComputerUsePreview) => void,
  ) => () => void;
}
let previewOffer: PreviewOffer | undefined;
const previewListeners = new Set<() => void>();

/** Makes the active grant's window available to the main renderer. Nothing runs until it asks. */
export function offerComputerPreview(offer: PreviewOffer): () => void {
  previewOffer = offer;
  for (const listener of previewListeners) listener();
  return () => {
    if (previewOffer !== offer) return;
    previewOffer = undefined;
    for (const listener of previewListeners) listener();
  };
}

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
  isShown: () => boolean,
) {
  const send = () => {
    if (!contents.isDestroyed() && trustedUrl(contents.getURL())) {
      contents.send(COMPUTER_ACTIVITY_CHANNEL, current);
    }
  };
  const sendSetup = (threadId: string) => {
    if (!contents.isDestroyed() && trustedUrl(contents.getURL()))
      contents.send(COMPUTER_SETUP_CHANNEL, threadId);
  };
  setupListeners.add(sendSetup);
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
  let watching: string | null = null;
  let preview: { readonly offer: PreviewOffer; readonly close: () => void } | undefined;
  const sendPreview = (threadId: string, value: DesktopComputerUsePreview | null) => {
    if (!contents.isDestroyed() && trustedUrl(contents.getURL()))
      contents.send(COMPUTER_PREVIEW_CHANNEL, threadId, value);
  };
  const syncPreview = () => {
    const next =
      watching !== null && previewOffer?.threadId === watching ? previewOffer : undefined;
    if (preview?.offer === next) return;
    const ended = preview;
    preview = undefined;
    if (ended) {
      ended.close();
      sendPreview(ended.offer.threadId, null);
    }
    if (next)
      preview = {
        offer: next,
        close: next.open(
          () => !contents.isDestroyed() && isShown(),
          (value) => {
            if (preview?.offer === next) sendPreview(next.threadId, value);
          },
        ),
      };
  };
  const watch = (event: Electron.IpcMainEvent, threadId: unknown) => {
    if (event.senderFrame !== contents.mainFrame || !trustedUrl(contents.getURL())) return;
    watching = typeof threadId === "string" ? threadId : null;
    syncPreview();
  };
  // A reloaded or crashed page never sends its unwatch.
  const unwatch = () => {
    watching = null;
    syncPreview();
  };
  previewListeners.add(syncPreview);
  contents.ipc.on(COMPUTER_PREVIEW_CHANNEL, watch);
  contents.on("render-process-gone", unwatch);
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) unwatch();
  });
  contents.ipc.on(COMPUTER_ACTIVITY_CHANNEL, subscribe);
  contents.ipc.on(COMPUTER_STOP_CHANNEL, stop);
  contents.once("destroyed", () => {
    listeners.delete(send);
    setupListeners.delete(sendSetup);
    previewListeners.delete(syncPreview);
    unwatch();
  });
}
