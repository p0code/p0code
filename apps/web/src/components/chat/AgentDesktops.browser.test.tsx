import "~/index.css";
import {
  EnvironmentId,
  ThreadId,
  type AgentDesktopInput,
  type AgentDesktopControlInput,
  type AgentScreenResult,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useRightPanelStore } from "~/rightPanelStore";
import { act, fakeTimers, render } from "../../../test/render";
import { DesktopViewer } from "./AgentDesktops";

const threadRef = { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") };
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
    async ({ screenId }: AgentDesktopInput, _signal: AbortSignal): Promise<AgentScreenResult> => {
      if (screenId === undefined) return { status: "ready", screens };
      if (screenId === "1") return pending.promise;
      return { status: "frame", jpeg: "/9j/2Q==" };
    },
  );
  await using ui = await render(
    <DesktopViewer threadRef={threadRef} read={read} visible={false} />,
    { router: false },
  );
  expect(read).not.toHaveBeenCalled();
  await ui.rerender(<DesktopViewer threadRef={threadRef} read={read} visible />);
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
  await ui.rerender(<DesktopViewer threadRef={threadRef} read={read} visible={false} />);
  expect(latest.aborted).toBe(true);
  const hidden = read.mock.calls.length;
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(hidden);
  // Restoring another machine’s hidden panel must not show the last machine’s frame.
  await ui.rerender(
    <DesktopViewer
      threadRef={{ ...threadRef, environmentId: EnvironmentId.make("other") }}
      read={read}
      visible={false}
    />,
  );
  expect(ui.container.querySelector("img")).toBeNull();
  expect(read).toHaveBeenCalledTimes(hidden);
});

it("recovers from offline, empty and removed desktops", async () => {
  using _timers = fakeTimers();
  const read = vi
    .fn<(input: AgentDesktopInput) => Promise<AgentScreenResult>>()
    .mockResolvedValueOnce({ status: "unavailable" })
    .mockResolvedValueOnce({ status: "ready", screens: [] })
    .mockResolvedValueOnce({ status: "ready", screens })
    .mockResolvedValueOnce({ status: "missing" })
    .mockResolvedValue({ status: "frame", jpeg: "/9j/2Q==" });
  await using ui = await render(<DesktopViewer threadRef={threadRef} read={read} visible />, {
    router: false,
  });
  expect(ui.container.textContent).toContain("agent-screens");
  await act(() => ui.container.querySelector("button")!.click());
  expect(ui.container.textContent).toContain("No agent desktops");
  await advance(1000);
  expect(ui.container.querySelector("img")?.alt).toBe("Docs");
  expect(read.mock.calls.map(([input]) => input).slice(0, 5)).toEqual([
    {},
    { launchIfEmpty: true },
    {},
    { screenId: "1" },
    { screenId: "2" },
  ]);
});

it("stops only an owned desktop, after confirmation, without launching it again", async () => {
  const calls: AgentDesktopInput[] = [];
  const leaseId = "2ccd6b14-cd02-4953-9c66-490a5c9fe1ca";
  let stopped = false;
  const read = async (input: AgentDesktopInput): Promise<AgentScreenResult> => {
    calls.push(input);
    if (input.stopId) stopped = true;
    if (stopped) return { status: "ready", screens: [] };
    if (input.screenId) return { status: "frame", jpeg: "/9j/2Q==" };
    return { status: "ready", screens, ownedScreenId: "1", leaseId };
  };
  useRightPanelStore.getState().open(threadRef, "desktops");
  await using ui = await render(
    <DesktopViewer threadRef={threadRef} read={read} visible={false} />,
  );
  expect(calls).toEqual([]);
  await ui.rerender(<DesktopViewer threadRef={threadRef} read={read} visible />);
  const stop = page.getByRole("button", { name: "Stop desktop", exact: true });
  await userEvent.click(stop);
  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(stopped).toBe(false);
  await userEvent.click(stop);
  await userEvent.click(
    page.getByRole("alertdialog").getByRole("button", { name: "Stop desktop" }),
  );
  await expect.element(page.getByText("No agent desktops are running.")).toBeVisible();
  await ui.rerender(<DesktopViewer threadRef={threadRef} read={read} visible={false} />);
  await ui.rerender(<DesktopViewer threadRef={threadRef} read={read} visible />);
  expect(calls.filter((input) => input.stopId || input.launchIfEmpty)).toEqual([
    { launchIfEmpty: true },
    { stopId: "1", leaseId },
  ]);
});

it("only controls the focused desktop, maps letterboxed clicks and discards pending input on Escape", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 200;
  const jpeg = canvas.toDataURL("image/jpeg").split(",")[1]!;
  const controlId = "d".repeat(64);
  const read = async ({ screenId }: AgentDesktopInput): Promise<AgentScreenResult> =>
    screenId ? { status: "frame", jpeg, controlId } : { status: "ready", screens };
  const pending = Promise.withResolvers<boolean>();
  const control = vi.fn(async (input: AgentDesktopControlInput, _signal: AbortSignal) =>
    input.action.type === "text" ? pending.promise : true,
  );
  await using ui = await render(
    <div style={{ width: 400, height: 440 }}>
      <DesktopViewer threadRef={threadRef} visible read={read} control={control} />
    </div>,
    { router: false },
  );
  const image = ui.container.querySelector("img")!;
  await image.decode();
  await userEvent.click(page.getByRole("img"));
  expect(control).not.toHaveBeenCalled();
  const enable = page.getByRole("button", { name: "Control", exact: true });
  await userEvent.click(enable);
  const surface = page.getByRole("application");
  await userEvent.click(surface, { position: { x: 100, y: 8 } });
  expect(control).not.toHaveBeenCalled();
  await userEvent.click(surface);
  expect(control.mock.calls.find(([{ action }]) => action.type === "click")?.[0]).toMatchObject({
    screenId: "1",
    controlId,
    action: { type: "click", button: 1, x: expect.closeTo(0.5, 2), y: expect.closeTo(0.5, 2) },
  });
  await userEvent.keyboard("ab{Escape}");
  await expect.element(enable).toBeVisible();
  const text = control.mock.calls.filter(([{ action }]) => action.type === "text");
  expect(text).toHaveLength(1);
  expect(text[0]![0].action).toEqual({ type: "text", text: "a" });
  expect(text[0]![1].aborted).toBe(true);
  pending.resolve(true);
  await userEvent.click(enable);
  await userEvent.click(page.getByRole("button", { name: "Stop control" }));
  await expect.element(surface).not.toBeInTheDocument();
  expect(control.mock.calls.filter(([{ action }]) => action.type === "text")).toHaveLength(1);
});

it("releases control when a desktop slot is reused or input is refused", async () => {
  using _timers = fakeTimers();
  let controlId = "a".repeat(64);
  const read = async ({ screenId }: AgentDesktopInput): Promise<AgentScreenResult> =>
    screenId ? { status: "frame", jpeg: "/9j/2Q==", controlId } : { status: "ready", screens };
  const control = vi.fn(async () => false);
  await using ui = await render(
    <DesktopViewer threadRef={threadRef} visible read={read} control={control} />,
    { router: false },
  );
  const enable = () => ui.container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  await act(() => enable().click());
  expect(enable().getAttribute("aria-pressed")).toBe("true");
  controlId = "b".repeat(64);
  await advance(250);
  expect(enable().getAttribute("aria-pressed")).toBe("false");
  await act(() => enable().click());
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  expect(enable().getAttribute("aria-pressed")).toBe("false");
  expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
});
