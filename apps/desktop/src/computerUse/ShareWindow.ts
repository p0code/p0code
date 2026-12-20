// @effect-diagnostics cryptoRandomUUID:off -- Synchronous Electron IPC session identifiers.
// @effect-diagnostics globalTimers:off -- Hard deadline independent of the sharing renderer.
import { BrowserWindow, desktopCapturer, session, type DesktopCapturerSource } from "electron";
import { shareControl, type Controller } from "./ShareControl.ts";
import { screenSharePairing } from "./ScreenSharePairing.ts";

let controller: Controller | undefined;
let registration: symbol | undefined;
let panel: BrowserWindow | undefined;
let closePanel: (() => void) | undefined;

function closeSharePanel() {
  const close = closePanel;
  closePanel = undefined;
  panel = undefined;
  close?.();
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

export function openShare(preload: string) {
  if (panel) {
    if (!panel.isDestroyed()) return panel.focus();
    closeSharePanel();
  }
  const isolated = session.fromPartition("share-" + crypto.randomUUID());
  const url = "https://share.invalid/";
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
    width: 560,
    height: 620,
    minWidth: 400,
    minHeight: 340,
    alwaysOnTop: true,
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
  const control =
    controller &&
    shareControl(controller, () => {
      if (!wc.isDestroyed()) wc.send("share-revoked");
    });
  const stop = () => {
    closeRelay();
    control?.close();
    if (!win.isDestroyed()) win.destroy();
  };
  panel = win;
  closePanel = stop;
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const deadline = setTimeout(stop, 10 * 60_000);
  win.once("closed", () => {
    clearTimeout(deadline);
    closeRelay();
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
  wc.ipc.handle("share-sources", async () => {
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
  wc.ipc.on("share-stop", stop);
  void win.loadURL(url).catch(stop);
}
