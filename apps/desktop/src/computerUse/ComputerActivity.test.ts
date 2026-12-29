import * as NodeEvents from "node:events";
import type { DesktopComputerUsePreview } from "@t3tools/contracts";
import type * as Electron from "electron";
import { expect, it, vi } from "vite-plus/test";
import {
  COMPUTER_ACTIVITY_CHANNEL,
  COMPUTER_PREVIEW_CHANNEL,
  COMPUTER_SETUP_CHANNEL,
  COMPUTER_STOP_CHANNEL,
} from "../ipc/channels.ts";
import {
  attachComputerActivity,
  offerComputerPreview,
  publishComputerActivity,
  publishComputerSetupNeeded,
} from "./ComputerActivity.ts";

it("replays to the trusted main frame, limits Stop to the active thread and detaches on close", () => {
  const ipc = new NodeEvents.EventEmitter();
  const contents = new NodeEvents.EventEmitter();
  const mainFrame = {};
  const send = vi.fn();
  const stop = vi.fn();
  let url = "preview";
  const activity = { threadId: "thread", title: "provider · app", action: "Press" };
  attachComputerActivity(
    Object.assign(contents, {
      mainFrame,
      ipc,
      send,
      isDestroyed: () => false,
      getURL: () => url,
    }) as unknown as Electron.WebContents,
    (href) => href === "app",
    () => true,
  );
  const main = { senderFrame: mainFrame };
  const child = { senderFrame: {} };
  try {
    publishComputerSetupNeeded("thread");
    publishComputerActivity(activity, stop);
    ipc.emit(COMPUTER_ACTIVITY_CHANNEL, main);
    url = "app";
    ipc.emit(COMPUTER_ACTIVITY_CHANNEL, child);
    expect(send).not.toHaveBeenCalled();
    ipc.emit(COMPUTER_ACTIVITY_CHANNEL, main);
    expect(send).toHaveBeenCalledExactlyOnceWith(COMPUTER_ACTIVITY_CHANNEL, activity);
    ipc.emit(COMPUTER_STOP_CHANNEL, child, "thread");
    ipc.emit(COMPUTER_STOP_CHANNEL, main, "other");
    expect(stop).not.toHaveBeenCalled();
    ipc.emit(COMPUTER_STOP_CHANNEL, main, "thread");
    expect(stop).toHaveBeenCalledTimes(1);
    publishComputerActivity(null);
    expect(send).toHaveBeenLastCalledWith(COMPUTER_ACTIVITY_CHANNEL, null);
    publishComputerSetupNeeded("thread");
    expect(send).toHaveBeenLastCalledWith(COMPUTER_SETUP_CHANNEL, "thread");
    contents.emit("destroyed");
    publishComputerSetupNeeded("thread");
    publishComputerActivity(activity, stop);
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    contents.emit("destroyed");
    publishComputerActivity(null);
  }
});

it("previews only the watched thread's grant and stops on revoke, unwatch and reload", () => {
  const ipc = new NodeEvents.EventEmitter();
  const contents = new NodeEvents.EventEmitter();
  const mainFrame = {};
  const send = vi.fn();
  attachComputerActivity(
    Object.assign(contents, {
      mainFrame,
      ipc,
      send,
      isDestroyed: () => false,
      getURL: () => "app",
    }) as unknown as Electron.WebContents,
    (href) => href === "app",
    () => true,
  );
  const watch = (threadId: string | null, senderFrame: object = mainFrame) =>
    ipc.emit(COMPUTER_PREVIEW_CHANNEL, { senderFrame }, threadId);
  const frame = { status: "live", image: "data:image/jpeg;base64,x" } as const;
  const close = vi.fn();
  const open = vi.fn(
    (_shown: () => boolean, _emit: (preview: DesktopComputerUsePreview) => void) => close,
  );
  const revoke = offerComputerPreview({ threadId: "thread", open });
  try {
    watch("thread", {});
    watch("other");
    expect(open).not.toHaveBeenCalled();

    watch("thread");
    const emit = open.mock.calls[0]![1];
    emit(frame);
    expect(send).toHaveBeenLastCalledWith(COMPUTER_PREVIEW_CHANNEL, "thread", frame);
    watch(null);
    expect(close).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(COMPUTER_PREVIEW_CHANNEL, "thread", null);
    emit(frame);
    expect(send).toHaveBeenLastCalledWith(COMPUTER_PREVIEW_CHANNEL, "thread", null);

    watch("thread");
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(close).toHaveBeenCalledTimes(1);
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(close).toHaveBeenCalledTimes(2);

    watch("thread");
    revoke();
    expect(close).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledTimes(3);
  } finally {
    contents.emit("destroyed");
    revoke();
  }
});
