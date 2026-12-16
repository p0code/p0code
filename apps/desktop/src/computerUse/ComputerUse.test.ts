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
  const confirm = vi.fn(async () => true);
  const client = makeComputerUse({ find: async () => app, bar: () => bar, confirm });
  let id = 0;
  const call = (input: ComputerUseRequest["input"], overrides: Partial<ComputerUseRequest> = {}) =>
    client.handle({
      type: "computerUse",
      provider: "codex",
      session: "s1",
      threadId: "thread",
      requestId: String(++id),
      input,
      ...overrides,
    });
  const start = () => call({ action: "start", app: "Example" });
  return { app, bar, control, client, confirm, call, start };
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
