import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DesktopComputerUsePreview } from "@t3tools/contracts";
import { type PreviewNode, runComputerPreview } from "./ComputerPreview.ts";
import { matchWindow } from "./PreviewWindow.ts";

vi.mock("electron", () => ({}));

const PID = process.pid + 1;
const bounds = { x: 10, y: 20, width: 800, height: 600 };
const image = "data:image/jpeg;base64,frame";

function node(overrides: Partial<PreviewNode> = {}): PreviewNode {
  return {
    pid: PID,
    name: "Document",
    role: "window",
    value: null,
    editable: false,
    visible: true,
    minimized: false,
    stableId: null,
    raw: {},
    bounds,
    children: async () => [],
    ...overrides,
  };
}

interface Setup {
  readonly name?: string;
  readonly windows?: boolean;
  readonly state?: {
    windows?: PreviewNode[];
    shown?: boolean;
    permitted?: boolean;
    id?: number | undefined;
  };
}

function setup({ name = "Editor", windows = false, ...initial }: Setup = {}) {
  const state = {
    windows: [node()],
    shown: true,
    permitted: true,
    id: 7 as number | undefined,
    ...initial.state,
  };
  const capture = { frame: vi.fn(async (): Promise<string | null> => image), close: vi.fn() };
  const host = {
    windows,
    permitted: () => state.permitted,
    findWindow: vi.fn(async () => state.id),
    capture: vi.fn((_id: number) => capture),
  };
  const emitted: DesktopComputerUsePreview[] = [];
  const stop = runComputerPreview(
    { name, pid: PID, windows: async () => state.windows },
    host,
    () => state.shown,
    (preview) => emitted.push(preview),
  );
  return { state, capture, host, emitted, stop };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("captures only the identified window and reuses it while nothing changes", async () => {
  const { host, capture, emitted, stop } = setup();
  await vi.advanceTimersByTimeAsync(5_000);
  stop();
  expect(host.findWindow).toHaveBeenCalledExactlyOnceWith(PID, bounds);
  expect(host.capture).toHaveBeenCalledExactlyOnceWith(7);
  expect(emitted.length).toBeGreaterThan(1);
  expect(emitted.every((preview) => preview.status === "live")).toBe(true);
  expect(capture.close).toHaveBeenCalledOnce();
});

const child = (overrides: Partial<PreviewNode>) => [
  node({ children: async () => [node({ role: "text_field", editable: true, ...overrides })] }),
];
const endless = (): PreviewNode => node({ children: async () => [endless()] });

it.each<
  [string, () => PreviewNode[], "private" | "unavailable", { name?: string; windows?: boolean }?]
>([
  ["no window", () => [], "unavailable"],
  ["several windows", () => [node(), node()], "unavailable"],
  ["another process's window", () => [node({ pid: PID + 1 })], "unavailable"],
  ["a minimized window", () => [node({ minimized: true })], "unavailable"],
  ["p0code in a browser", () => [node({ name: "Thread · p0code" })], "unavailable"],
  ["another p0code install", () => [node()], "unavailable", { name: "p0code Nightly" }],
  ["a window too large to check", () => [endless()], "unavailable"],
  ["a password manager", () => [node()], "private", { name: "1Password" }],
  ["a private browsing window", () => [node({ name: "New Tab (Incognito)" })], "private"],
  ["a labeled password field", () => child({ name: "Password", value: "" }), "private"],
  ["a masked value", () => child({ name: "PIN", value: "••••" }), "private"],
  [
    "an unlabeled macOS secure field",
    () => child({ name: null, raw: { ax_subrole: "AXSecureTextField" } }),
    "private",
  ],
  [
    "a Windows field that may be a password",
    () => child({ name: "Code", value: null }),
    "private",
    { windows: true },
  ],
])("never starts capturing %s", async (_case, windows, status, options) => {
  const { host, emitted, stop } = setup({ ...options, state: { windows: windows() } });
  await vi.advanceTimersByTimeAsync(1_000);
  stop();
  expect(emitted).toEqual([{ status }]);
  expect(host.capture).not.toHaveBeenCalled();
});

it("shows status only without permission, a visible app window or one OS match", async () => {
  for (const state of [{ permitted: false }, { shown: false }, { id: undefined }]) {
    const { host, emitted, stop } = setup({ state });
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    expect(emitted).toEqual([{ status: "unavailable" }]);
    expect(host.capture).not.toHaveBeenCalled();
  }
});

it("drops a frame and ends capture when private content appears while it is taken", async () => {
  const { state, capture, emitted, stop } = setup();
  capture.frame.mockImplementationOnce(async () => {
    state.windows = child({ name: "Password", value: "" });
    return image;
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(emitted).toEqual([{ status: "private" }]);
  expect(capture.close).toHaveBeenCalledOnce();
  stop();
});

it("discards a frame still in flight when access ends", async () => {
  const { capture, emitted, stop } = setup();
  const frame = Promise.withResolvers<string>();
  capture.frame.mockReturnValueOnce(frame.promise);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(capture.frame).toHaveBeenCalledOnce();
  stop();
  expect(capture.close).toHaveBeenCalledOnce();
  frame.resolve(image);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(emitted).toEqual([]);
  expect(capture.frame).toHaveBeenCalledOnce();
});

it("identifies the window again after it changes and never keeps the old stream", async () => {
  const { state, host, capture, stop } = setup();
  await vi.advanceTimersByTimeAsync(1_000);
  state.windows = [node({ name: "Other document" })];
  state.id = 8;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(host.capture.mock.calls).toEqual([[7], [8]]);
  expect(capture.close).toHaveBeenCalledOnce();
  stop();
});

it("never guesses between OS windows", () => {
  const at = (id: number, x: number) => ({ id, bounds: { ...bounds, x } });
  expect(matchWindow([at(1, 10), at(2, 400)], bounds, 2)).toBe(1);
  expect(matchWindow([at(1, 10), at(2, 11)], bounds, 2)).toBeUndefined();
  expect(matchWindow([at(2, 400)], bounds, 2)).toBeUndefined();
});
