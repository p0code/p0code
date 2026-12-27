import { expect, it, vi, beforeEach } from "vite-plus/test";
import {
  EnvironmentId,
  type ComputerUseReply,
  type ComputerUseRequest,
  type ScreenShareRelayCommand,
} from "@t3tools/contracts";
import { decodeScreenShareCode } from "./ScreenShareCode.ts";
import type { Controller } from "./ShareControl.ts";
import {
  cancelShareAgentStep,
  endShareAgentGrant,
  forwardShareAgentStep,
  openShare,
  registerShareController,
  registerShareRemoteTransport,
  stopBackendShare,
  type ShareRemoteTransport,
} from "./ShareWindow.ts";

import { screenSharePairing } from "./ScreenSharePairing.ts";

type Listener = (...args: unknown[]) => void;
type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
type DisplayHandler = (
  request: { frame: unknown; userGesture: boolean; audioRequested: boolean },
  callback: (value: { video?: unknown }) => void,
) => void;

const electron = vi.hoisted(() => {
  class Emitter {
    readonly listeners = new Map<string, Listener[]>();

    on(event: string, listener: Listener) {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    once(event: string, listener: Listener) {
      const wrap: Listener = (...args) => {
        this.off(event, wrap);
        listener(...args);
      };
      return this.on(event, wrap);
    }

    off(event: string, listener: Listener) {
      const list = this.listeners.get(event);
      if (!list) return this;
      this.listeners.set(
        event,
        list.filter((entry) => entry !== listener),
      );
      return this;
    }

    emit(event: string, ...args: unknown[]) {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }
  }

  class FakeWebContents extends Emitter {
    readonly mainFrame = {};
    readonly sent = vi.fn();
    readonly setWindowOpenHandler = vi.fn();
    readonly ipc = {
      handlers: new Map<string, IpcHandler>(),
      listeners: new Map<string, Listener>(),
      handle: (channel: string, handler: IpcHandler) => {
        this.ipc.handlers.set(channel, handler);
      },
      on: (channel: string, listener: Listener) => {
        this.ipc.listeners.set(channel, listener);
      },
    };
    destroyed = false;

    isDestroyed() {
      return this.destroyed;
    }

    send(...args: unknown[]) {
      this.sent(...args);
    }
  }

  class FakeWindow extends Emitter {
    readonly webContents = new FakeWebContents();
    readonly focus = vi.fn();
    readonly maximize = vi.fn();
    readonly setVisibleOnAllWorkspaces = vi.fn();
    readonly getMediaSourceId = vi.fn(() => "self-window");
    readonly loadURL = vi.fn(async (_url: string) => {});
    destroyed = false;

    constructor(_options: Record<string, unknown>) {
      super();
    }

    isDestroyed() {
      return this.destroyed;
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.emit("closed");
    }
  }

  class FakeSession {
    displayHandler: DisplayHandler | undefined;
    readonly protocol = {
      handlers: new Map<string, () => unknown>(),
      handle: (protocol: string, handler: () => unknown) => {
        this.protocol.handlers.set(protocol, handler);
      },
      unhandle: (protocol: string) => {
        this.protocol.handlers.delete(protocol);
      },
    };

    setDisplayMediaRequestHandler(handler: DisplayHandler | null) {
      this.displayHandler = handler ?? undefined;
    }
  }

  const windows: FakeWindow[] = [];
  const sessions: FakeSession[] = [];
  const BrowserWindow = vi.fn(function BrowserWindow(options: Record<string, unknown>) {
    const window = new FakeWindow(options);
    windows.push(window);
    return window;
  });
  const fromPartition = vi.fn((_partition: string) => {
    const session = new FakeSession();
    sessions.push(session);
    return session;
  });
  const getSources = vi.fn(
    async (_options: Record<string, unknown>): Promise<Array<{ id: string; name: string }>> => [],
  );
  return {
    windows,
    sessions,
    BrowserWindow,
    session: { fromPartition },
    desktopCapturer: { getSources },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: electron.BrowserWindow,
  desktopCapturer: electron.desktopCapturer,
  session: electron.session,
}));

function makeController() {
  const stopListeners = new Set<() => void>();
  const handle = vi.fn(async (request: ComputerUseRequest, _ready: (requestId: string) => void) => {
    const reply: ComputerUseReply = {
      type: "computerUseResult",
      requestId: request.requestId,
      ok: true,
      message: request.input.action === "start" ? "Started." : "Done.",
    };
    return reply;
  });
  const authorize = vi.fn();
  const onStop = vi.fn((listener: () => void) => {
    stopListeners.add(listener);
    return () => {
      stopListeners.delete(listener);
    };
  });
  const controller: Controller = { handle, authorize, onStop };
  return {
    controller,
    handle,
    authorize,
    onStop,
    stop() {
      for (const listener of stopListeners) listener();
    },
  };
}

beforeEach(() => {
  electron.windows.length = 0;
  electron.sessions.length = 0;
  vi.clearAllMocks();
  electron.desktopCapturer.getSources.mockResolvedValue([]);
});

it("focuses a live panel and safely replaces a destroyed panel", () => {
  const unregister = registerShareController(makeController().controller);
  try {
    openShare("/preload.cjs");
    openShare("/preload.cjs");
    expect(electron.windows).toHaveLength(1);
    expect(electron.windows[0]?.focus).toHaveBeenCalledOnce();

    const first = electron.windows[0]!;
    first.destroyed = true;
    openShare("/preload.cjs");
    expect(electron.windows).toHaveLength(2);
    const second = electron.windows[1]!;
    first.emit("closed");
    openShare("/preload.cjs");
    expect(electron.windows).toHaveLength(2);
    expect(second.focus).toHaveBeenCalledOnce();
  } finally {
    unregister();
  }
});

it("closes the old panel on controller replacement and ignores stale cleanup", () => {
  const first = registerShareController(makeController().controller);
  const secondController = makeController();
  let second: (() => void) | undefined;
  try {
    openShare("/preload.cjs");
    const firstWindow = electron.windows[0]!;
    second = registerShareController(secondController.controller);
    expect(firstWindow.destroyed).toBe(true);

    openShare("/preload.cjs");
    const secondWindow = electron.windows[1]!;
    first();
    expect(secondWindow.destroyed).toBe(false);
    openShare("/preload.cjs");
    expect(secondWindow.focus).toHaveBeenCalledOnce();

    second();
    expect(secondWindow.destroyed).toBe(true);
  } finally {
    first();
    second?.();
  }
});

it("revokes share control on native stop, notifies the panel and stops on finalization", async () => {
  const fake = makeController();
  const unregister = registerShareController(fake.controller);
  try {
    openShare("/preload.cjs");
    const win = electron.windows[0]!;
    const wc = win.webContents;
    const isolated = electron.sessions[0]!;
    electron.desktopCapturer.getSources.mockResolvedValueOnce([{ id: "screen-1", name: "Screen" }]);
    const sources = await wc.ipc.handlers.get("share-sources")?.({});
    expect(sources).toEqual(["Screen"]);
    wc.ipc.listeners.get("share-select")?.({}, 0);
    const callback = vi.fn();
    isolated.displayHandler?.(
      { frame: wc.mainFrame, userGesture: true, audioRequested: false },
      callback,
    );
    expect(callback).toHaveBeenCalledOnce();

    const grant = wc.ipc.handlers.get("share-grant");
    const granted = (await grant?.({}, "Example")) as { ok: boolean; message: string } | undefined;
    expect(granted).toEqual({ ok: true, message: "Started." });
    expect(fake.handle).toHaveBeenCalledWith(
      expect.objectContaining({ input: { action: "start", app: "Example" } }),
      expect.any(Function),
    );

    fake.stop();
    expect(wc.sent).toHaveBeenCalledWith("share-revoked");
    expect(
      await wc.ipc.handlers.get("share-request")?.({}, '{"action":"snapshot"}'),
    ).toBeUndefined();
    const regranted = (await grant?.({}, "Example")) as { ok: boolean } | undefined;
    expect(regranted?.ok).toBe(true);

    unregister();
    expect(win.destroyed).toBe(true);
    expect(fake.handle).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: { action: "stop" } }),
      expect.any(Function),
    );
  } finally {
    unregister();
  }
});

it("ends video on backend disconnect and keeps the controller available for a new session", () => {
  const { controller } = makeController();
  const unregister = registerShareController(controller);
  try {
    openShare("/preload.cjs");
    const first = electron.windows[0]!;
    stopBackendShare(makeController().controller);
    expect(first.destroyed).toBe(false);
    stopBackendShare(controller);
    expect(first.destroyed).toBe(true);
    openShare("/preload.cjs");
    stopBackendShare(controller);
    expect(electron.windows[1]!.destroyed).toBe(true);
  } finally {
    unregister();
  }
});

it("forwards share-panel relay signals to the main renderer and unsubscribes on close", async () => {
  const environmentId = EnvironmentId.make("environment-secondary");
  const commands: ScreenShareRelayCommand[] = [];
  const detach = screenSharePairing.attachRenderer((command) => commands.push(command));
  try {
    openShare("/preload.cjs");
    const win = electron.windows[0]!;
    const wc = win.webContents;
    const subscribed = await wc.ipc.handlers.get("share-relay-subscribe")?.(
      {},
      {
        sessionId: "abcdefghijklmnopqrstuv",
        role: "host",
        environmentId,
      },
    );
    expect(subscribed).toEqual({ ok: true });
    const command = commands.find((entry) => entry.type === "subscribe");
    expect(command).toMatchObject({
      type: "subscribe",
      environmentId,
      input: { sessionId: "abcdefghijklmnopqrstuv", role: "host" },
    });
    if (command?.type !== "subscribe") return;

    const sent = wc.ipc.handlers.get("share-relay-send")?.(
      {},
      {
        sessionId: "abcdefghijklmnopqrstuv",
        to: "viewer",
        signal: { type: "offer", sdp: "v=0" },
      },
    );
    const sendCommand = commands.find((entry) => entry.type === "send");
    expect(sendCommand).toMatchObject({ type: "send", environmentId });
    if (sendCommand?.type !== "send") return;
    screenSharePairing.receive({
      type: "send-result",
      requestId: sendCommand.requestId,
      ok: true,
    });
    await expect(sent).resolves.toEqual({ ok: true });

    screenSharePairing.receive({
      type: "delivery",
      subscriptionId: command.subscriptionId,
      delivery: { fromSession: "client-2", signal: { type: "join", viewerName: "Sam" } },
    });
    expect(wc.sent).toHaveBeenCalledWith("share-relay-delivery", {
      fromSession: "client-2",
      signal: { type: "join", viewerName: "Sam" },
    });

    win.destroy();
    expect(commands.at(-1)).toEqual({
      type: "unsubscribe",
      subscriptionId: command.subscriptionId,
    });
  } finally {
    detach();
  }
});

it("issues a host share code for the connected environment chosen by the renderer", async () => {
  const environmentId = EnvironmentId.make("environment-secondary");
  const commands: ScreenShareRelayCommand[] = [];
  const detach = screenSharePairing.attachRenderer((command) => commands.push(command));
  try {
    openShare("/preload.cjs");
    const win = electron.windows[0]!;
    const wc = win.webContents;
    const pending = wc.ipc.handlers.get("share-relay-host")?.({}) as Promise<{
      ok: boolean;
      code?: string;
      environmentId?: string;
    }>;
    const command = commands[0];
    expect(command?.type).toBe("host-environment");
    if (command?.type !== "host-environment") return;
    screenSharePairing.receive({
      type: "host-environment-result",
      requestId: command.requestId,
      environmentId,
    });
    const issued = await pending;
    expect(issued.ok).toBe(true);
    expect(issued.environmentId).toBe(environmentId);
    expect(issued.code).toBeDefined();
    const decoded = decodeScreenShareCode(issued.code ?? "");
    expect(decoded?.environmentId).toBe(environmentId);
  } finally {
    electron.windows[0]?.destroy();
    detach();
  }
});

it("scopes viewer agent grants to the live panel and revokes them on Stop, close or server end", async () => {
  const remote = {
    listThreads: vi.fn(async () => ({
      ok: true,
      message: "Choose",
      threads: [{ threadId: "thread-1", title: "Full access" }],
    })),
    grant: vi.fn(async () => ({ ok: true, message: "Allowed" })),
    revoke: vi.fn(),
    emit: vi.fn(),
  } satisfies ShareRemoteTransport;
  const fake = makeController();
  const unregisterController = registerShareController(fake.controller);
  const unregisterTransport = registerShareRemoteTransport(remote);
  try {
    openShare("/preload.cjs");
    const win = electron.windows[0]!;
    const wc = win.webContents;
    const event = { senderFrame: wc.mainFrame };
    const binding = { peerId: "peer-1", sessionId: "session-1", grantId: "grant-1" };

    await expect(wc.ipc.handlers.get("share-agent-threads")?.(event)).resolves.toEqual({
      ok: true,
      message: "Choose",
      threads: [{ threadId: "thread-1", title: "Full access" }],
    });
    await expect(
      wc.ipc.handlers.get("share-agent-threads")?.({ senderFrame: {} }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      wc.ipc.handlers.get("share-agent-grant")?.(event, {
        threadId: "thread-1",
        ...binding,
      }),
    ).resolves.toEqual({ ok: true, message: "Allowed" });
    expect(remote.grant).toHaveBeenCalledWith({ threadId: "thread-1", ...binding });

    const emitted: unknown[] = [];
    forwardShareAgentStep(
      { type: "remoteComputerStep", requestId: "step-1", ...binding, step: { action: "snapshot" } },
      (value) => emitted.push(value),
    );
    expect(wc.sent).toHaveBeenCalledWith("share-agent-step", {
      requestId: "step-1",
      step: { action: "snapshot" },
    });
    forwardShareAgentStep(
      {
        type: "remoteComputerStep",
        requestId: "step-wrong",
        peerId: "other",
        sessionId: "session-1",
        grantId: "grant-1",
        step: { action: "snapshot" },
      },
      (value) => emitted.push(value),
    );
    expect(emitted).toContainEqual({
      type: "remoteComputerStepResult",
      requestId: "step-wrong",
      ok: false,
      message: "Shared computer is not connected.",
    });

    wc.ipc.listeners.get("share-agent-step-result")?.(event, {
      requestId: "step-1",
      ok: true,
      message: "c1 Button".repeat(700),
    });
    expect(emitted).toContainEqual({
      type: "remoteComputerStepResult",
      requestId: "step-1",
      ok: true,
      message: "c1 Button".repeat(700),
    });

    forwardShareAgentStep(
      { type: "remoteComputerStep", requestId: "step-2", ...binding, step: { action: "snapshot" } },
      (value) => emitted.push(value),
    );
    cancelShareAgentStep("step-2");
    expect(wc.sent).toHaveBeenCalledWith("share-agent-cancel", { requestId: "step-2" });

    endShareAgentGrant(binding, "The grant expired.");
    expect(wc.sent).toHaveBeenCalledWith("share-agent-revoked", "The grant expired.");
    expect(remote.revoke).not.toHaveBeenCalled();

    await wc.ipc.handlers.get("share-agent-grant")?.(event, {
      threadId: "thread-1",
      ...binding,
      grantId: "grant-2",
    });
    wc.ipc.listeners.get("share-agent-revoke")?.(event, {
      ...binding,
      grantId: "grant-1",
    });
    expect(remote.revoke).not.toHaveBeenCalled();
    wc.ipc.listeners.get("share-agent-revoke")?.(event, {
      ...binding,
      grantId: "grant-2",
    });
    expect(remote.revoke).toHaveBeenCalledWith({ ...binding, grantId: "grant-2" });

    await wc.ipc.handlers.get("share-agent-grant")?.(event, {
      threadId: "thread-1",
      ...binding,
      grantId: "grant-3",
    });
    win.emit("hide");
    expect(win.destroyed).toBe(true);
    expect(remote.revoke).toHaveBeenCalledWith({ ...binding, grantId: "grant-3" });
  } finally {
    unregisterTransport();
    unregisterController();
  }
});

it("revokes a grant if the panel closes before approval arrives", async () => {
  const approval = Promise.withResolvers<{ ok: boolean; message: string }>();
  const remote = {
    listThreads: vi.fn(),
    grant: vi.fn(() => approval.promise),
    revoke: vi.fn(),
    emit: vi.fn(),
  } satisfies ShareRemoteTransport;
  const unregisterController = registerShareController(makeController().controller);
  const unregisterTransport = registerShareRemoteTransport(remote);
  try {
    openShare("/preload.cjs");
    const win = electron.windows[0]!;
    const wc = win.webContents;
    const binding = { peerId: "peer", sessionId: "session", grantId: "late" };
    const result = wc.ipc.handlers.get("share-agent-grant")?.(
      { senderFrame: wc.mainFrame },
      { threadId: "thread", ...binding },
    );
    expect(remote.grant).toHaveBeenCalledOnce();
    win.emit("hide");
    expect(remote.revoke).toHaveBeenCalledWith(binding);
    approval.resolve({ ok: true, message: "Approved" });
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(remote.revoke).toHaveBeenLastCalledWith(binding);
  } finally {
    unregisterTransport();
    unregisterController();
  }
});

it("opens a viewer panel that can never offer or capture this computer", async () => {
  const unregister = registerShareController(makeController().controller);
  const returnToChat = vi.fn();
  try {
    openShare("/preload.cjs", { returnToChat });
    const win = electron.windows[0]!;
    const { ipc, mainFrame } = win.webContents;
    expect(win.loadURL).toHaveBeenCalledWith("https://share.invalid/#view");
    expect(win.maximize).toHaveBeenCalledOnce();
    expect(electron.BrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ alwaysOnTop: false }),
    );

    expect(await ipc.handlers.get("share-sources")?.({})).toEqual([]);
    expect(electron.desktopCapturer.getSources).not.toHaveBeenCalled();
    expect(await ipc.handlers.get("share-relay-host")?.({})).toMatchObject({ ok: false });
    const callback = vi.fn();
    electron.sessions[0]!.displayHandler?.(
      { frame: mainFrame, userGesture: true, audioRequested: false },
      callback,
    );
    expect(callback).toHaveBeenCalledWith({});

    ipc.listeners.get("share-return-to-chat")?.({});
    expect(returnToChat).toHaveBeenCalledOnce();
    expect(win.destroyed).toBe(false);
  } finally {
    unregister();
  }
});
