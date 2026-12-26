import type { AgentScreenInput, AgentScreenResult } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { DesktopViewer } from "./AgentDesktops";

const screens = [
  { id: "1", label: "Editor" },
  { id: "2", label: "Docs" },
];
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it("switches desktops, cancels hidden reads and never overlaps frame requests", async () => {
  using _timers = fakeTimers();
  const pending = Promise.withResolvers<AgentScreenResult>();
  const read = vi.fn(
    async ({ screenId }: AgentScreenInput, _signal: AbortSignal): Promise<AgentScreenResult> => {
      if (screenId === undefined) return { status: "ready", screens };
      if (screenId === "1") return pending.promise;
      return { status: "frame", jpeg: "/9j/2Q==" };
    },
  );
  await using ui = await render(<DesktopViewer read={read} visible={false} />, { router: false });
  expect(read).not.toHaveBeenCalled();
  await ui.rerender(<DesktopViewer read={read} visible />);
  await advance(1500);
  expect(read).toHaveBeenCalledTimes(2);
  const first = read.mock.calls[1]![1];
  const select = ui.container.querySelector("select")!;
  await act(() => {
    select.value = "2";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(first.aborted).toBe(true);
  await act(() => pending.resolve({ status: "missing" }));
  expect(ui.container.querySelector("img")?.alt).toBe("Docs");
  await act(() => ui.container.querySelector("button")!.click());
  const calls = read.mock.calls.length;
  await advance(7000);
  expect(read).toHaveBeenCalledTimes(calls);
  await act(() => ui.container.querySelector("button")!.click());
  await advance(250);
  expect(read.mock.calls.at(-1)?.[0]).toEqual({ screenId: "2" });
  using background = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const before = read.mock.calls.length;
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(before);
  background.mockReturnValue(false);
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(read.mock.calls.length).toBeGreaterThan(before);
  const latest = read.mock.calls.at(-1)![1];
  await ui.rerender(<DesktopViewer read={read} visible={false} />);
  expect(latest.aborted).toBe(true);
  const hidden = read.mock.calls.length;
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(hidden);
});

it("recovers from offline, empty and removed desktops", async () => {
  using _timers = fakeTimers();
  const read = vi
    .fn<() => Promise<AgentScreenResult>>()
    .mockResolvedValueOnce({ status: "unavailable" })
    .mockResolvedValueOnce({ status: "ready", screens: [] })
    .mockResolvedValueOnce({ status: "ready", screens })
    .mockResolvedValueOnce({ status: "missing" })
    .mockResolvedValueOnce({ status: "ready", screens: screens.slice(1) })
    .mockResolvedValue({ status: "frame", jpeg: "/9j/2Q==" });
  await using ui = await render(<DesktopViewer read={read} visible />, { router: false });
  expect(ui.container.textContent).toContain("agent-screens");
  await act(() => ui.container.querySelector("button")!.click());
  expect(ui.container.textContent).toContain("No agent desktops");
  await advance(5500);
  expect(ui.container.querySelector("img")?.alt).toBe("Docs");
});
