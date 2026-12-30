import { shareControl, remoteCancel, remoteInput, type Controller } from "./ShareControl.ts";
import { expect, it, vi, afterEach } from "vite-plus/test";
import type { ComputerUseReply, ComputerUseRequest } from "@t3tools/contracts";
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
  const endPreview = vi.fn();
  const host = {
    preview: vi.fn((_app: unknown, _threadId: string) => endPreview),
    accessibilityGranted: vi.fn(() => true),
    explainAccessibilityDenial: vi.fn(async () => "denied" as const),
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
  return { endPreview, ready, app, bar, control, client, confirm, cursor, host, call, start };
}
afterEach(() => {
  vi.useRealTimers();
});
it("does not read the app before consent", async () => {
  const { confirm, start, app, host } = setup();
  confirm.mockResolvedValueOnce(false);
  expect((await start()).ok).toBe(false);
  expect(app.children).not.toHaveBeenCalled();
  expect(host.preview).not.toHaveBeenCalled();
});
it("accepts a late macOS grant only after the app rechecks it and still asks for consent", async () => {
  const { host, start, confirm, app } = setup();
  host.accessibilityGranted.mockReturnValueOnce(false);
  confirm.mockResolvedValueOnce(false);
  expect(await start()).toMatchObject({ ok: false, message: expect.stringContaining("declined") });
  expect(host.explainAccessibilityDenial).toHaveBeenCalledOnce();
  expect(confirm).toHaveBeenCalledOnce();
  expect(app.children).not.toHaveBeenCalled();
});
it("ends the grant if Accessibility is revoked during local approval", async () => {
  const { call, start, host, confirm, control, bar } = setup();
  await start();
  confirm.mockImplementationOnce(async () => {
    host.accessibilityGranted.mockReturnValue(false);
    return true;
  });
  expect(await call({ action: "press", ref: "c1" })).toMatchObject({
    ok: false,
    message: expect.stringContaining("Accessibility"),
  });
  expect(control.press).not.toHaveBeenCalled();
  expect(host.explainAccessibilityDenial).not.toHaveBeenCalled();
  expect(bar.close).toHaveBeenCalledOnce();
  host.accessibilityGranted.mockReturnValue(true);
  expect((await call({ action: "snapshot" })).ok).toBe(false);
});
it("blames permissions only when the accessibility library reports a permission error", async () => {
  const { app, start } = setup();
  app.children.mockRejectedValueOnce(new Error("AX timeout"));
  const failed = await start();
  expect(failed.ok).toBe(false);
  expect(failed.message).not.toMatch(/permission/i);
  const denied = Object.assign(new Error("denied"), { name: "PermissionDeniedError" });
  app.children.mockRejectedValueOnce(denied);
  expect(await start()).toMatchObject({
    ok: false,
    message: expect.stringContaining("accessibility permissions"),
  });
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
  const { call, start, client, bar, endPreview, app, host } = setup();
  await start();
  expect(host.preview).toHaveBeenCalledExactlyOnceWith(app, "thread");
  client.endTurn("other");
  expect(endPreview).not.toHaveBeenCalled();
  expect(bar.close).not.toHaveBeenCalled();
  client.endTurn("thread");
  expect(bar.close).toHaveBeenCalledOnce();
  expect(endPreview).toHaveBeenCalledOnce();
  const second = start();
  client.cancel("2");
  expect((await second).ok).toBe(false);
  await start();
  await vi.advanceTimersByTimeAsync(90001);
  expect(bar.close).toHaveBeenCalledTimes(2);
  expect(endPreview).toHaveBeenCalledTimes(2);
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

it("rejects peer lifecycle, arbitrary commands and extra fields", () => {
  for (const raw of [
    "bad",
    "null",
    ...[
      { action: "start", app: "Example" },
      { action: "stop" },
      { action: "exec", text: "x" },
      { action: "snapshot", session: "s1" },
      { action: "press", ref: "c1", x: 10 },
      { action: "press", ref: "other" },
      { action: "fill", ref: "c1", text: "x".repeat(2001) },
    ].map((value) => JSON.stringify(value)),
  ])
    expect(remoteInput(raw)).toBeUndefined();
  for (const input of [
    { action: "snapshot" },
    { action: "scroll_into_view", ref: "c1" },
    { action: "fill", ref: "c1", text: "" },
  ])
    expect(remoteInput(JSON.stringify(input))).toEqual(input);
});

it("requires a local grant and native consent for each viewer request", async () => {
  const { client, confirm, control } = setup();
  const peer = shareControl(client);
  const snapshot = '{"action":"snapshot"}';
  expect(await peer.request(snapshot)).toBeUndefined();
  expect((await peer.grant("Example"))?.ok).toBe(true);
  expect((await peer.request(snapshot))?.ok).toBe(true);
  expect((await peer.request('{"action":"press","ref":"c2"}'))?.ok).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(control.press).toHaveBeenCalledOnce();
  peer.close();
  expect(await peer.request(snapshot)).toBeUndefined();
});
it("disconnect aborts pending viewer actions and discards late replies", async () => {
  const { client, confirm, control } = setup();
  const peer = shareControl(client);
  await peer.grant("Example");
  const approval = Promise.withResolvers<boolean>();
  const waiting = Promise.withResolvers<void>();
  confirm.mockImplementationOnce(() => {
    waiting.resolve();
    return approval.promise;
  });
  const pending = peer.request('{"action":"press","ref":"c1"}');
  await waiting.promise;
  expect(await peer.request('{"action":"snapshot"}')).toBeUndefined();
  peer.close();
  approval.resolve(true);
  expect(await pending).toBeUndefined();
  expect(control.press).not.toHaveBeenCalled();
});

it("rechecks the host grant before authorizing a viewer action", async () => {
  const authorize = vi.fn();
  let requestId = "";
  let ready: ((id: string) => void) | undefined;
  let finish: ((ok: boolean) => void) | undefined;
  const reply = (request: ComputerUseRequest, ok: boolean, message: string): ComputerUseReply => ({
    type: "computerUseResult",
    requestId: request.requestId,
    ok,
    message,
  });
  const controller: Controller = {
    authorize,
    onStop: () => () => {},
    handle: (request, onReady) => {
      if (request.input.action !== "press")
        return Promise.resolve(
          reply(request, true, request.input.action === "start" ? "Started." : "Stopped."),
        );
      requestId = request.requestId;
      ready = onReady;
      return new Promise((resolve) => {
        finish = (ok) => resolve(reply(request, ok, "Action finished."));
      });
    },
  };
  const peer = shareControl(controller);
  expect((await peer.grant("Example"))?.ok).toBe(true);
  const pending = peer.request('{"action":"press","ref":"c1"}');
  await vi.waitFor(() => expect(ready).toBeDefined());
  expect(authorize).not.toHaveBeenCalled();
  peer.close();
  ready?.(requestId);
  expect(authorize).not.toHaveBeenCalled();
  finish?.(false);
  expect(await pending).toBeUndefined();
});
it("authorizes viewer actions while the host grant is active", async () => {
  const authorize = vi.fn();
  let requestId = "";
  let ready: ((id: string) => void) | undefined;
  let finish: ((ok: boolean) => void) | undefined;
  const reply = (request: ComputerUseRequest, ok: boolean, message: string): ComputerUseReply => ({
    type: "computerUseResult",
    requestId: request.requestId,
    ok,
    message,
  });
  const controller: Controller = {
    authorize,
    onStop: () => () => {},
    handle: (request, onReady) => {
      if (request.input.action !== "press")
        return Promise.resolve(
          reply(request, true, request.input.action === "start" ? "Started." : "Stopped."),
        );
      requestId = request.requestId;
      ready = onReady;
      return new Promise((resolve) => {
        finish = (ok) => resolve(reply(request, ok, "Action finished."));
      });
    },
  };
  const peer = shareControl(controller);
  await peer.grant("Example");
  const pending = peer.request('{"action":"press","ref":"c1"}');
  await vi.waitFor(() => expect(ready).toBeDefined());
  ready?.(requestId);
  expect(authorize).toHaveBeenCalledExactlyOnceWith(requestId);
  finish?.(true);
  expect((await pending)?.ok).toBe(true);
  peer.close();
});
it("revokes shared control and notifies when the host grant stops", async () => {
  const { client } = setup();
  const revoked = vi.fn();
  const peer = shareControl(client, revoked);
  expect((await peer.grant("Example"))?.ok).toBe(true);
  expect((await peer.request('{"action":"snapshot"}'))?.ok).toBe(true);
  client.stop();
  expect(revoked).toHaveBeenCalledOnce();
  expect(await peer.request('{"action":"snapshot"}')).toBeUndefined();
  expect((await peer.grant("Example"))?.ok).toBe(true);
  peer.close();
  expect(revoked).toHaveBeenCalledOnce();
});
it("notifies native stop listeners when the active grant ends", async () => {
  const { client, host, start } = setup();
  const stopped = vi.fn();
  const unsubscribe = client.onStop(stopped);
  await start();
  const nativeStop = host.bar.mock.calls[0]?.[1];
  nativeStop?.();
  expect(stopped).toHaveBeenCalledOnce();
  await start();
  unsubscribe();
  client.stop();
  expect(stopped).toHaveBeenCalledOnce();
});

it("accepts only an exact viewer cancel message and cancels the host's own pending request", async () => {
  for (const raw of [
    "bad",
    JSON.stringify({ action: "cancel", extra: true }),
    JSON.stringify({ action: "press", ref: "c1" }),
  ]) {
    expect(remoteCancel(raw)).toBe(false);
  }
  expect(remoteCancel(JSON.stringify({ action: "cancel" }))).toBe(true);

  const cancel = vi.fn();
  const authorize = vi.fn();
  let requestId = "";
  let finish: ((ok: boolean) => void) | undefined;
  const controller: Controller = {
    authorize,
    cancel,
    onStop: (listener) => {
      controllerStop = listener;
      return () => {};
    },
    handle: (request, _onReady) => {
      if (request.input.action === "start") {
        return Promise.resolve({
          type: "computerUseResult",
          requestId: request.requestId,
          ok: true,
          message: "Started.",
        });
      }
      if (request.input.action === "stop") {
        return Promise.resolve({
          type: "computerUseResult",
          requestId: request.requestId,
          ok: true,
          message: "Stopped.",
        });
      }
      requestId = request.requestId;
      return new Promise((resolve) => {
        finish = (ok) =>
          resolve({
            type: "computerUseResult",
            requestId: request.requestId,
            ok,
            message: ok ? "Done." : "Computer use stopped.",
          });
      });
    },
  };
  let controllerStop: (() => void) | undefined;
  const peer = shareControl(controller);
  await peer.grant("Example");
  peer.cancel();
  expect(cancel).not.toHaveBeenCalled();
  const pending = peer.request('{"action":"press","ref":"c1"}');
  await vi.waitFor(() => expect(requestId).not.toBe(""));
  peer.cancel();
  expect(cancel).toHaveBeenCalledExactlyOnceWith(requestId);
  controllerStop?.();
  finish?.(false);
  expect((await pending)?.ok).toBe(false);
  peer.close();
  peer.cancel();
  expect(cancel).toHaveBeenCalledOnce();
});
