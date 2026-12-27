// @effect-diagnostics cryptoRandomUUID:off -- Synchronous Electron IPC session identifiers.
// @effect-diagnostics globalTimers:off -- Hard deadline independent of the sharing renderer.
import type {
  DesktopBrowserEvent,
  RemoteComputerBinding,
  RemoteComputerStep,
  RemoteComputerStepEvent,
  RemoteComputerThread,
} from "@t3tools/contracts";
import { BrowserWindow, desktopCapturer, session, type DesktopCapturerSource } from "electron";
import { shareControl, type Controller } from "./ShareControl.ts";
import { screenSharePairing } from "./ScreenSharePairing.ts";

export interface ShareRemoteTransport {
  readonly listThreads: () => Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly threads: ReadonlyArray<RemoteComputerThread>;
  }>;
  readonly grant: (
    input: { readonly threadId: string } & RemoteComputerBinding,
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly revoke: (binding: RemoteComputerBinding) => void;
  readonly emit: (event: DesktopBrowserEvent) => void;
}

interface PendingAgentStep {
  readonly binding: RemoteComputerBinding;
  readonly emit: (event: DesktopBrowserEvent) => void;
}

interface ShareAgentPanel {
  readonly wc: Electron.WebContents;
  readonly isDestroyed: () => boolean;
  binding: RemoteComputerBinding | undefined;
  readonly pending: Map<string, PendingAgentStep>;
}

let controller: Controller | undefined;
let registration: symbol | undefined;
let shareTransport: ShareRemoteTransport | undefined;
let transportRegistration: symbol | undefined;
let panel: BrowserWindow | undefined;
let closePanel: (() => void) | undefined;
let agentPanel: ShareAgentPanel | undefined;

function closeSharePanel() {
  const close = closePanel;
  closePanel = undefined;
  panel = undefined;
  close?.();
}

const sameBinding = (left: RemoteComputerBinding, right: RemoteComputerBinding) =>
  left.peerId === right.peerId &&
  left.sessionId === right.sessionId &&
  left.grantId === right.grantId;

const stringField = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
};

const cleanId = (value: unknown, max = 128): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed === value && trimmed.length <= max ? trimmed : undefined;
};

function parseBinding(raw: unknown): RemoteComputerBinding | undefined {
  const peerId = cleanId(stringField(raw, "peerId"));
  const sessionId = cleanId(stringField(raw, "sessionId"));
  const grantId = cleanId(stringField(raw, "grantId"));
  if (peerId === undefined || sessionId === undefined || grantId === undefined) return undefined;
  return { peerId, sessionId, grantId };
}

function parseGrantPayload(
  raw: unknown,
): ({ readonly threadId: string } & RemoteComputerBinding) | undefined {
  const threadId = cleanId(stringField(raw, "threadId"), 200);
  const binding = parseBinding(raw);
  if (threadId === undefined || binding === undefined) return undefined;
  return { threadId, ...binding };
}

function parseStepResult(
  raw: unknown,
): { readonly requestId: string; readonly ok: boolean; readonly message: string } | undefined {
  const requestId = cleanId(stringField(raw, "requestId"));
  if (typeof raw !== "object" || raw === null || !("ok" in raw) || typeof raw.ok !== "boolean") {
    return undefined;
  }
  const message = stringField(raw, "message");
  if (requestId === undefined || message === undefined) return undefined;
  return { requestId, ok: raw.ok, message: message.slice(0, 65_535) };
}

/** Stop this backend's sharing session without unregistering it on a transient disconnect. */
export function stopBackendShare(value: Controller) {
  if (controller === value) closeSharePanel();
}

export function registerShareController(value: Controller) {
  const token = Symbol();
  if (controller !== undefined && controller !== value) closeSharePanel();
  controller = value;
  registration = token;
  return () => {
    if (registration !== token) return;
    registration = undefined;
    controller = undefined;
    closeSharePanel();
  };
}

export function registerShareRemoteTransport(value: ShareRemoteTransport) {
  const token = Symbol();
  if (shareTransport !== undefined && shareTransport !== value) closeSharePanel();
  shareTransport = value;
  transportRegistration = token;
  return () => {
    if (transportRegistration !== token) return;
    transportRegistration = undefined;
    shareTransport = undefined;
    closeSharePanel();
  };
}

/** Forward a server-requested agent step to the live viewer panel, pinned to its grant. */
export function forwardShareAgentStep(
  message: RemoteComputerStepEvent,
  emit: (event: DesktopBrowserEvent) => void,
) {
  const current = agentPanel;
  const binding = current?.binding;
  if (
    current === undefined ||
    current.isDestroyed() ||
    binding === undefined ||
    !sameBinding(binding, message) ||
    current.pending.has(message.requestId)
  ) {
    emit({
      type: "remoteComputerStepResult",
      requestId: message.requestId,
      ok: false,
      message: "Shared computer is not connected.",
    });
    return;
  }
  current.pending.set(message.requestId, {
    binding: { peerId: binding.peerId, sessionId: binding.sessionId, grantId: binding.grantId },
    emit,
  });
  current.wc.send("share-agent-step", {
    requestId: message.requestId,
    step: message.step satisfies RemoteComputerStep,
  });
}

export function cancelShareAgentStep(requestId: string) {
  const current = agentPanel;
  if (current === undefined) return;
  if (!current.pending.delete(requestId)) return;
  if (!current.isDestroyed()) current.wc.send("share-agent-cancel", { requestId });
}

/** End the viewer grant when the server stopped it (agent stop, expiry, or lost thread). */
export function endShareAgentGrant(binding: RemoteComputerBinding, message: string) {
  const current = agentPanel;
  if (current === undefined || current.binding === undefined) return;
  if (!sameBinding(current.binding, binding)) return;
  const ended = current.binding;
  current.binding = undefined;
  for (const [requestId, entry] of current.pending) {
    if (!sameBinding(entry.binding, ended)) continue;
    current.pending.delete(requestId);
    entry.emit({
      type: "remoteComputerStepResult",
      requestId,
      ok: false,
      message: message.slice(0, 4_000) || "Shared computer access ended.",
    });
  }
  if (!current.isDestroyed()) {
    current.wc.send(
      "share-agent-revoked",
      message.slice(0, 4_000) || "Shared computer access ended.",
    );
  }
}

/** With `view`, the panel can only watch another computer: this one is never offered or captured. */
export function openShare(preload: string, view?: { readonly returnToChat: () => void }) {
  if (panel) {
    if (!panel.isDestroyed()) return panel.focus();
    closeSharePanel();
  }
  const isolated = session.fromPartition("share-" + crypto.randomUUID());
  const url = "https://share.invalid/" + (view ? "#view" : "");
  isolated.protocol.handle(
    "https",
    () =>
      new Response(
        '<!doctype html><meta charset="utf-8"><title>Computer sharing</title><body></body>',
        {
          headers: {
            "Content-Type": "text/html",
            "Content-Security-Policy":
              "default-src 'none'; style-src 'unsafe-inline'; media-src blob:",
          },
        },
      ),
  );
  const win = new BrowserWindow({
    width: view ? 1100 : 560,
    height: view ? 760 : 620,
    minWidth: 400,
    minHeight: 340,
    alwaysOnTop: !view,
    minimizable: false,
    fullscreenable: false,
    webPreferences: {
      session: isolated,
      preload,
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      devTools: false,
      backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  let relaySubscriptionId: string | undefined;
  const closeRelay = () => {
    const subscriptionId = relaySubscriptionId;
    relaySubscriptionId = undefined;
    if (subscriptionId !== undefined) screenSharePairing.unsubscribePanel(subscriptionId);
  };
  const agentState: ShareAgentPanel = {
    wc,
    isDestroyed: () => win.isDestroyed() || wc.isDestroyed(),
    binding: undefined,
    pending: new Map(),
  };
  agentPanel = agentState;
  const failPending = (message: string) => {
    const pending = [...agentState.pending.entries()];
    agentState.pending.clear();
    for (const [requestId, entry] of pending) {
      entry.emit({
        type: "remoteComputerStepResult",
        requestId,
        ok: false,
        message,
      });
    }
  };
  let pendingGrant: RemoteComputerBinding | undefined;
  const revokeAgent = (notifyServer: boolean, message: string) => {
    if (pendingGrant) {
      shareTransport?.revoke(pendingGrant);
      pendingGrant = undefined;
    }
    const binding = agentState.binding;
    agentState.binding = undefined;
    if (notifyServer && binding !== undefined) shareTransport?.revoke(binding);
    failPending(message);
    return binding;
  };
  const control =
    controller &&
    shareControl(controller, () => {
      if (!wc.isDestroyed()) wc.send("share-revoked");
    });
  const stop = () => {
    closeRelay();
    revokeAgent(true, "Sharing stopped.");
    control?.close();
    if (!win.isDestroyed()) win.destroy();
  };
  panel = win;
  closePanel = stop;
  if (view) win.maximize();
  else win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const deadline = setTimeout(stop, 10 * 60_000);
  win.once("closed", () => {
    clearTimeout(deadline);
    closeRelay();
    revokeAgent(true, "Sharing closed.");
    if (agentPanel === agentState) agentPanel = undefined;
    control?.close();
    isolated.setDisplayMediaRequestHandler(null);
    isolated.protocol.unhandle("https");
    if (panel === win) {
      panel = undefined;
      closePanel = undefined;
    }
  });
  win.once("hide", stop);
  win.once("unresponsive", stop);
  wc.once("render-process-gone", stop);
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (e) => e.preventDefault());
  let sources: DesktopCapturerSource[] = [];
  let selected: DesktopCapturerSource | undefined;
  let viewing = false;
  const trusted = (event: { readonly senderFrame?: unknown }) => event.senderFrame === wc.mainFrame;
  wc.ipc.on("share-return-to-chat", () => view?.returnToChat());
  wc.ipc.handle("share-sources", async () => {
    if (view) return [];
    sources = (
      await desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 0, height: 0 },
      })
    ).filter((source) => source.id !== win.getMediaSourceId());
    return sources.map((source) => source.name);
  });
  wc.ipc.on("share-select", (_, index: number) => {
    selected = sources[index];
  });
  isolated.setDisplayMediaRequestHandler((request, callback) => {
    const video = selected;
    selected = undefined;
    if (
      view ||
      !video ||
      viewing ||
      request.frame !== wc.mainFrame ||
      !request.userGesture ||
      request.audioRequested
    )
      return callback({});
    viewing = true;
    callback({ video });
  });
  wc.ipc.handle("share-grant", (_, app: string) =>
    !win.isDestroyed() && viewing && control ? control.grant(app) : undefined,
  );
  wc.ipc.handle("share-request", (_, raw: unknown) =>
    !win.isDestroyed() ? control?.request(raw) : undefined,
  );
  wc.ipc.handle("share-relay-host", () => {
    if (win.isDestroyed()) return { ok: false, message: "The sharing panel is closed." };
    if (view) return { ok: false, message: "This panel only views another computer." };
    closeRelay();
    return screenSharePairing.createHostCode();
  });
  wc.ipc.handle("share-relay-subscribe", (_, raw: unknown) => {
    if (win.isDestroyed()) return { ok: false, message: "The sharing panel is closed." };
    closeRelay();
    let subscriptionId: string | undefined;
    const result = screenSharePairing.subscribePanel(raw, {
      deliver: (delivery) => {
        if (!wc.isDestroyed()) wc.send("share-relay-delivery", delivery);
      },
      close: (message) => {
        if (subscriptionId !== undefined && relaySubscriptionId === subscriptionId) {
          relaySubscriptionId = undefined;
        }
        if (!wc.isDestroyed()) wc.send("share-relay-closed", message);
      },
    });
    if (result.ok) {
      subscriptionId = result.subscriptionId;
      relaySubscriptionId = result.subscriptionId;
    }
    return result.ok ? { ok: true as const } : { ok: false as const, message: result.message };
  });
  wc.ipc.handle("share-relay-send", (_, raw: unknown) => {
    if (win.isDestroyed()) return { ok: false, message: "The sharing panel is closed." };
    return screenSharePairing.send(raw).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : "Could not send pairing signal.",
      }),
    );
  });
  wc.ipc.handle("share-relay-close", () => {
    closeRelay();
  });
  wc.ipc.handle("share-cancel", () => {
    if (win.isDestroyed()) return;
    control?.cancel();
  });
  wc.ipc.handle("share-agent-threads", async (event) => {
    if (!trusted(event) || win.isDestroyed() || shareTransport === undefined) {
      return {
        ok: false,
        message: "Local agent control unavailable.",
        threads: [],
      };
    }
    try {
      return await shareTransport.listThreads();
    } catch {
      return { ok: false, message: "Could not list local agent threads.", threads: [] };
    }
  });
  wc.ipc.handle("share-agent-grant", async (event, raw: unknown) => {
    if (!trusted(event) || win.isDestroyed() || shareTransport === undefined) {
      return { ok: false, message: "Local agent control unavailable." };
    }
    const transport = shareTransport;
    if (pendingGrant) return { ok: false, message: "Already allowing an agent." };
    const parsed = parseGrantPayload(raw);
    if (parsed === undefined) return { ok: false, message: "Invalid local agent selection." };
    if (agentState.binding !== undefined) {
      const previous = agentState.binding;
      agentState.binding = undefined;
      shareTransport.revoke(previous);
      failPending("The viewer changed the agent selection.");
    }
    const binding = { peerId: parsed.peerId, sessionId: parsed.sessionId, grantId: parsed.grantId };
    pendingGrant = binding;
    try {
      const result = await transport.grant(parsed);
      if (result.ok) {
        if (
          pendingGrant !== binding ||
          win.isDestroyed() ||
          agentPanel !== agentState ||
          shareTransport !== transport
        ) {
          transport.revoke(binding);
          return { ok: false, message: "Sharing ended." };
        }
        agentState.binding = binding;
      }
      return { ok: result.ok, message: result.message };
    } catch {
      transport.revoke(binding);
      return { ok: false, message: "Could not allow that agent thread." };
    } finally {
      if (pendingGrant === binding) pendingGrant = undefined;
    }
  });
  wc.ipc.on("share-agent-revoke", (event, raw: unknown) => {
    if (!trusted(event)) return;
    const binding = parseBinding(raw);
    if (binding === undefined || agentState.binding === undefined) return;
    if (!sameBinding(agentState.binding, binding)) return;
    const previous = agentState.binding;
    agentState.binding = undefined;
    shareTransport?.revoke(previous);
    failPending("Shared computer control ended.");
  });
  wc.ipc.on("share-agent-step-result", (event, raw: unknown) => {
    if (!trusted(event)) return;
    const parsed = parseStepResult(raw);
    if (parsed === undefined) return;
    const pending = agentState.pending.get(parsed.requestId);
    if (pending === undefined) return;
    agentState.pending.delete(parsed.requestId);
    pending.emit({
      type: "remoteComputerStepResult",
      requestId: parsed.requestId,
      ok: parsed.ok,
      message: parsed.message,
    });
    if (
      !parsed.ok &&
      agentState.binding !== undefined &&
      sameBinding(agentState.binding, pending.binding)
    ) {
      const binding = agentState.binding;
      agentState.binding = undefined;
      shareTransport?.revoke(binding);
      if (!wc.isDestroyed()) {
        wc.send("share-agent-revoked", parsed.message || "Shared computer control ended.");
      }
    }
  });
  wc.ipc.on("share-stop", stop);
  void win.loadURL(url).catch(stop);
}
