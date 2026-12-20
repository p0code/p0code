import { expect, it, vi, afterEach } from "vite-plus/test";
import type { ComputerUseRequest } from "@t3tools/contracts";
import { makeComputerUse } from "./ComputerUse.ts";

function setup() {
  const control = {
    pid: 42123,
    name: "Search",
    role: "textbox",
    visible: true,
    enabled: true,
    editable: true,
    bounds: { x: 100, y: 200, width: 80, height: 20 } as {
      x: number;
      y: number;
      width: number;
      height: number;
    } | null,
    children: async () => [],
    press: vi.fn(async () => {}),
    setValue: vi.fn(async () => {}),
    scrollIntoView: vi.fn(async () => {}),
  };
  const app = {
    name: "Example",
    pid: control.pid,
    children: vi.fn(async () => [
      control,
      { ...control, pid: 312, name: "Foreign" },
      { ...control, name: "Password" },
    ]),
  };
  const bar = { show: vi.fn(async (_action: string) => {}), close: vi.fn() };
  const confirm = vi.fn(async (_title: string, _detail: string, _signal: AbortSignal) => true);
  const cursor = {
    point: vi.fn(async (_bounds: unknown, _action: string) => {}),
    click: vi.fn(async () => {}),
    close: vi.fn(),
  };
  const host = {
    find: async () => app,
    bar: vi.fn((_title: string, _stop: () => void, _threadId: string) => bar),
    cursor: vi.fn((_name: string) => cursor),
    confirm,
  };
  const client = makeComputerUse(host);
  const ready = vi.fn((id: string) => client.authorize(id));
  let id = 0;
  const call = (input: ComputerUseRequest["input"], overrides: Partial<ComputerUseRequest> = {}) =>
    client.handle(
      {
        type: "computerUseV2",
        provider: "codex",
        session: "s1",
        threadId: "thread",
        requestId: String(++id),
        input,
        ...overrides,
      },
      ready,
    );
  const start = () => call({ action: "start", app: "Example" });
  return { ready, app, bar, control, client, confirm, cursor, host, call, start };
}
afterEach(() => {
  vi.useRealTimers();
});
it("does not read the app before consent", async () => {
  const { confirm, start, app } = setup();
  confirm.mockResolvedValueOnce(false);
  expect((await start()).ok).toBe(false);
  expect(app.children).not.toHaveBeenCalled();
});
it("isolates provider, thread and session, filters labels and consumes each ref once", async () => {
  const { call, start, bar, control } = setup();
  const reply = await start();
  expect(reply.message).toBe('c1 "textbox Search" (editable)');
  for (const identity of [{ provider: "claude" }, { session: "s2" }, { threadId: "other" }]) {
    expect((await call({ action: "press", ref: "c1" }, identity)).ok).toBe(false);
  }
  expect(control.press).not.toHaveBeenCalled();
  expect((await call({ action: "fill", ref: "c1", text: "personal draft" })).ok).toBe(true);
  expect(control.setValue).toHaveBeenCalledWith("personal draft");
  expect(JSON.stringify(bar.show.mock.calls)).not.toContain("personal draft");
  expect((await call({ action: "press", ref: "c1" })).ok).toBe(false);
  expect(control.press).not.toHaveBeenCalled();
});
it("waits for matching server authorization after approval and honors cancellation", async () => {
  const { call, start, confirm, client, ready, control } = setup();
  await start();
  const approval = Promise.withResolvers<boolean>();
  confirm.mockReturnValueOnce(approval.promise);
  ready.mockImplementationOnce(() => {});
  const press = call({ action: "press", ref: "c1" });
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
  expect(ready).not.toHaveBeenCalled();
  client.authorize("2");
  approval.resolve(true);
  await vi.waitFor(() => expect(ready).toHaveBeenCalledWith("2"));
  client.authorize("stale");
  await Promise.resolve();
  expect(control.press).not.toHaveBeenCalled();
  client.cancel("2");
  client.authorize("2");
  expect((await press).ok).toBe(false);
  expect(control.press).not.toHaveBeenCalled();
});
it("revokes access during confirmation and blocks concurrent input", async () => {
  const { call, start, confirm, client, bar, control } = setup();
  await start();
  const approval = Promise.withResolvers<boolean>();
  confirm.mockReturnValueOnce(approval.promise);
  const press = call({ action: "press", ref: "c1" });
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
  expect((await call({ action: "snapshot" })).ok).toBe(false);
  client.stop();
  approval.resolve(true);
  expect((await press).ok).toBe(false);
  expect(control.press).not.toHaveBeenCalled();
  expect(bar.close).toHaveBeenCalledOnce();
});
it("checks the target again after confirmation", async () => {
  const { call, start, confirm, control } = setup();
  await start();
  confirm.mockImplementationOnce(async () => {
    control.name = "Delete";
    return true;
  });
  expect((await call({ action: "press", ref: "c1" })).ok).toBe(false);
  expect(control.press).not.toHaveBeenCalled();
});
it("closes on turn end, cancellation and idle expiry", async () => {
  vi.useFakeTimers();
  const { call, start, client, bar } = setup();
  await start();
  client.endTurn("other");
  expect(bar.close).not.toHaveBeenCalled();
  client.endTurn("thread");
  expect(bar.close).toHaveBeenCalledOnce();
  const second = start();
  client.cancel("2");
  expect((await second).ok).toBe(false);
  await start();
  await vi.advanceTimersByTimeAsync(90001);
  expect(bar.close).toHaveBeenCalledTimes(2);
  expect((await call({ action: "snapshot" })).ok).toBe(false);
});
it("points the agent cursor at the control before approval and before acting", async () => {
  const { call, start, cursor, host, control, confirm, client } = setup();
  confirm.mockResolvedValueOnce(false);
  await start();
  expect(host.cursor).not.toHaveBeenCalled();
  await start();
  expect(host.bar).toHaveBeenCalledWith("codex · Example", expect.any(Function), "thread");
  expect(host.cursor).toHaveBeenCalledWith("codex");
  const order: string[] = [];
  cursor.point.mockImplementation(async (_bounds, action) => void order.push("point " + action));
  cursor.click.mockImplementation(async () => void order.push("click"));
  confirm.mockImplementation(async () => {
    order.push("confirm");
    return true;
  });
  control.press.mockImplementation(async () => void order.push("press"));
  expect((await call({ action: "press", ref: "c1" })).ok).toBe(true);
  expect(order).toEqual(["point Awaiting approval", "confirm", "point Press", "click", "press"]);
  expect(cursor.point).toHaveBeenCalledWith(control.bounds, "Press");
  client.stop();
  expect(cursor.close).toHaveBeenCalledOnce();
});
it("never lets the cursor block, fail or bypass an action", async () => {
  vi.useFakeTimers();
  const { call, start, cursor, control } = setup();
  await start();
  cursor.point.mockRejectedValue(new Error("overlay gone"));
  cursor.click.mockReturnValue(new Promise<void>(() => {}));
  Object.defineProperty(control, "bounds", {
    get() {
      throw new Error("AX error");
    },
  });
  const press = call({ action: "press", ref: "c1" });
  await vi.advanceTimersByTimeAsync(1500);
  expect((await press).ok).toBe(true);
  expect(control.press).toHaveBeenCalledOnce();
  expect(cursor.point).toHaveBeenCalledWith(null, "Press");
});
it("checks the target after the cursor animation", async () => {
  const { call, start, cursor, control } = setup();
  await start();
  cursor.click.mockImplementationOnce(async () => {
    control.enabled = false;
  });
  expect((await call({ action: "press", ref: "c1" })).ok).toBe(false);
  expect(control.press).not.toHaveBeenCalled();
});
