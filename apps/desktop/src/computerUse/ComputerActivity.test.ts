import * as NodeEvents from "node:events";
import type * as Electron from "electron";
import { expect, it, vi } from "vite-plus/test";
import { COMPUTER_ACTIVITY_CHANNEL, COMPUTER_STOP_CHANNEL } from "../ipc/channels.ts";
import { attachComputerActivity, publishComputerActivity } from "./ComputerActivity.ts";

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
  );
  const main = { senderFrame: mainFrame };
  const child = { senderFrame: {} };
  try {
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
    contents.emit("destroyed");
    publishComputerActivity(activity, stop);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    contents.emit("destroyed");
    publishComputerActivity(null);
  }
});
