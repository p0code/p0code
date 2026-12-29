import type { DesktopComputerUseActivity } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../../test/render";
import { ComputerUseActivityStrip } from "./ComputerUseActivityStrip";

function installActivityBridge() {
  let listener: ((activity: DesktopComputerUseActivity | null) => void) | null = null;
  const unsubscribe = vi.fn();
  const stopComputerUse = vi.fn();
  const onComputerUseActivity = vi.fn(
    (next: (activity: DesktopComputerUseActivity | null) => void) => {
      listener = next;
      return unsubscribe;
    },
  );
  return {
    bridge: { onComputerUseActivity, stopComputerUse },
    onComputerUseActivity,
    unsubscribe,
    stopComputerUse,
    emit: (activity: DesktopComputerUseActivity | null) => listener?.(activity),
  };
}

const activity: DesktopComputerUseActivity = {
  threadId: "thread-a",
  title: "Claude · Safari",
  action: "Reading controls",
};

it("shows only the active thread's computer use, stops it, and unsubscribes", async () => {
  const bridge = installActivityBridge();
  using _bridge = stubGlobal("desktopBridge", bridge.bridge);
  await using screen = await render(<ComputerUseActivityStrip activeThreadId="thread-a" />);
  expect(bridge.onComputerUseActivity).toHaveBeenCalledTimes(1);
  expect(screen.container.querySelector('[data-computer-use-activity="true"]')).toBeNull();

  await act(() => bridge.emit({ ...activity, threadId: "thread-b" }));
  await expect.element(screen.getByText("Claude · Safari")).not.toBeInTheDocument();

  await act(() => bridge.emit(activity));
  await expect.element(screen.getByText("Claude · Safari")).toBeVisible();
  await expect.element(screen.getByText("Reading controls")).toBeVisible();

  await screen.rerender(<ComputerUseActivityStrip activeThreadId="thread-b" />);
  await expect.element(screen.getByText("Claude · Safari")).not.toBeInTheDocument();

  await screen.rerender(<ComputerUseActivityStrip activeThreadId="thread-a" />);
  await userEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(bridge.stopComputerUse).toHaveBeenCalledExactlyOnceWith("thread-a");
  await expect.element(screen.getByText("Claude · Safari")).not.toBeInTheDocument();

  await act(() => bridge.emit(activity));
  await expect.element(screen.getByText("Claude · Safari")).toBeVisible();
  await act(() => bridge.emit(null));
  await expect.element(screen.getByText("Claude · Safari")).not.toBeInTheDocument();

  await screen.unmount();
  expect(bridge.unsubscribe).toHaveBeenCalledTimes(1);
});

it("offers Accessibility only in the blocked thread and waits for a click before setup", async () => {
  let request: (threadId: string) => void = () => {};
  let allowed = false;
  const setupSnapShot = vi.fn(async () => {});
  const unsubscribe = vi.fn();
  using _bridge = stubGlobal("desktopBridge", {
    onComputerUseSetupNeeded(listener: typeof request) {
      request = listener;
      return unsubscribe;
    },
    setupSnapShot,
    onSnapShotEvent: () => () => {},
    getSnapShotState: async () => ({
      macPermissions: { accessibility: allowed, screenRecording: false },
    }),
  });
  await using screen = await render(<ComputerUseActivityStrip activeThreadId="thread-a" />);
  const button = screen.getByRole("button", { name: "Set up Accessibility" });
  await act(() => request("thread-b"));
  await expect.element(button).not.toBeInTheDocument();
  await act(() => request("thread-a"));
  await expect.element(button).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await expect.element(button).not.toBeInTheDocument();
  expect(setupSnapShot).not.toHaveBeenCalled();
  await act(() => request("thread-a"));
  await userEvent.click(button);
  expect(setupSnapShot).toHaveBeenCalledExactlyOnceWith("allow-accessibility");
  await expect.element(button).toBeVisible();
  allowed = true;
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(button).not.toBeInTheDocument();
  await screen.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
