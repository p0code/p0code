// @effect-diagnostics cryptoRandomUUID:off -- Synchronous Electron session identifiers.
// @effect-diagnostics nodeBuiltinImport:off -- This platform boundary asks the OS for one process's windows with Node.
import * as NodeChildProcess from "node:child_process";
import * as Electron from "electron";
import * as Schema from "effect/Schema";

import { loadWindowsForegroundApi } from "../electron/WindowsForeground.ts";
import type { Rect } from "./AgentCursor.ts";
import type { PreviewHost, WindowCapture } from "./ComputerPreview.ts";

type OsWindow = { readonly id: number; readonly bounds: Rect };

const MAC_WINDOWS_SCRIPT = `
ObjC.import("CoreGraphics");
function run([pid]) {
  const list = $.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
    $.kCGNullWindowID,
  );
  $.CFMakeCollectable(list);
  const windows = [];
  for (let i = 0; i < $.CFArrayGetCount(list); i++) {
    const w = ObjC.castRefToObject($.CFArrayGetValueAtIndex(list, i));
    if (w.objectForKey("kCGWindowOwnerPID").js !== Number(pid)) continue;
    if (w.objectForKey("kCGWindowLayer").js !== 0 || !(w.objectForKey("kCGWindowAlpha").js > 0)) continue;
    const b = ObjC.deepUnwrap(w.objectForKey("kCGWindowBounds"));
    windows.push({
      id: w.objectForKey("kCGWindowNumber").js,
      bounds: { x: b.X, y: b.Y, width: b.Width, height: b.Height },
    });
  }
  return JSON.stringify(windows);
}`;
const decodeMacWindows = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.Number,
        bounds: Schema.Struct({
          x: Schema.Number,
          y: Schema.Number,
          width: Schema.Number,
          height: Schema.Number,
        }),
      }),
    ),
  ),
);

function macWindows(pid: number): Promise<ReadonlyArray<OsWindow>> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MAC_WINDOWS_SCRIPT, String(pid)],
      { timeout: 5_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          resolve(decodeMacWindows(stdout.trim()));
        } catch (cause) {
          reject(cause);
        }
      },
    );
  });
}

const GW_HWNDNEXT = 2;

async function windowsWindows(pid: number): Promise<ReadonlyArray<OsWindow>> {
  const api = await loadWindowsForegroundApi();
  const { DataType, load, open } = await import("ffi-rs");
  const library = "p0-preview-user32";
  open({ library, path: "user32.dll" });
  const next = (handle: bigint) =>
    load({
      library,
      funcName: "GetWindow",
      retType: DataType.BigInt,
      paramsType: [DataType.BigInt, DataType.U32],
      paramsValue: [handle, GW_HWNDNEXT],
    }) as bigint;
  const visible = (handle: bigint) =>
    load({
      library,
      funcName: "IsWindowVisible",
      retType: DataType.Boolean,
      paramsType: [DataType.BigInt],
      paramsValue: [handle],
    });
  const found: OsWindow[] = [];
  // The order can change while walking it, so a repeated handle ends the walk.
  const seen = new Set<bigint>();
  let handle = load({
    library,
    funcName: "GetTopWindow",
    retType: DataType.BigInt,
    paramsType: [DataType.BigInt],
    paramsValue: [0n],
  }) as bigint;
  while (handle !== 0n && !seen.has(handle)) {
    seen.add(handle);
    if (api.getWindowThreadAndProcessId(handle).processId === pid && visible(handle)) {
      const bounds = api.getWindowRect(handle);
      if (bounds) found.push({ id: Number(handle), bounds });
    }
    handle = next(handle);
  }
  return found;
}

/** No match and more than one match are both undefined: the caller must not guess. */
export function matchWindow(
  windows: ReadonlyArray<OsWindow>,
  bounds: Rect,
  tolerance: number,
): number | undefined {
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  const matches = windows.filter(
    ({ bounds: other }) =>
      other.width > 0 &&
      other.height > 0 &&
      near(other.x, bounds.x) &&
      near(other.y, bounds.y) &&
      near(other.width, bounds.width) &&
      near(other.height, bounds.height),
  );
  return matches.length === 1 ? matches[0]!.id : undefined;
}

// Frames stay in this page's memory: one newest frame, scaled down, replaced as the next arrives.
const runtime = `(async () => {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    audio: false,
    video: { width: { max: 640 }, height: { max: 640 }, frameRate: { max: 5 } },
  });
  const [track] = stream.getVideoTracks();
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let latest = null;
  let arrived;
  const first = new Promise((resolve) => { arrived = resolve; });
  const drop = () => { latest?.close(); latest = null; arrived(); };
  track.addEventListener("ended", drop);
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return drop();
      latest?.close();
      latest = value;
      arrived();
    }
  })().catch(drop);
  const canvas = document.createElement("canvas");
  window.previewFrame = async () => {
    await Promise.race([first, new Promise((resolve) => setTimeout(resolve, 1500))]);
    if (!latest || track.readyState !== "live" || track.muted) return null;
    const scale = Math.min(1, 480 / latest.displayWidth, 480 / latest.displayHeight);
    canvas.width = Math.max(1, Math.round(latest.displayWidth * scale));
    canvas.height = Math.max(1, Math.round(latest.displayHeight * scale));
    canvas.getContext("2d").drawImage(latest, 0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL("image/jpeg", 0.7);
    canvas.width = canvas.height = 0;
    return image;
  };
})()`;

const PAGE_URL = "https://preview.invalid/";
const MAX_FRAME_LENGTH = 512 * 1024;

/** A hidden, sandboxed, offline page that may capture this one window and nothing else. */
function captureWindow(windowId: number): WindowCapture {
  // No "persist:" prefix, so the session never touches disk.
  const isolated = Electron.session.fromPartition("computer-preview-" + crypto.randomUUID());
  isolated.protocol.handle("https", (request) =>
    request.url === PAGE_URL
      ? new Response('<!doctype html><meta charset="utf-8"><title>Preview</title>', {
          headers: {
            "Content-Type": "text/html",
            "Content-Security-Policy": "default-src 'none'",
          },
        })
      : new Response(null, { status: 404 }),
  );
  const window = new Electron.BrowserWindow({
    title: "p0code · Computer preview",
    width: 160,
    height: 120,
    show: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      session: isolated,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      backgroundThrottling: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  let granted = false;
  isolated.setDisplayMediaRequestHandler((request, callback) => {
    if (granted || request.frame !== contents.mainFrame || request.audioRequested)
      return callback({});
    granted = true;
    callback({ video: { id: `window:${windowId}:0`, name: "Preview" } });
  });
  const ready = window.loadURL(PAGE_URL).then(() => contents.executeJavaScript(runtime, true));
  // frame() reports a failed start. This keeps one that is closed first from going unhandled.
  ready.catch(() => {});
  return {
    async frame() {
      await ready;
      if (window.isDestroyed()) return null;
      const image: unknown = await contents.executeJavaScript("previewFrame()");
      return typeof image === "string" &&
        image.startsWith("data:image/jpeg;base64,") &&
        image.length <= MAX_FRAME_LENGTH
        ? image
        : null;
    },
    close() {
      isolated.setDisplayMediaRequestHandler(null);
      isolated.protocol.unhandle("https");
      if (!window.isDestroyed()) window.destroy();
    },
  };
}

/** Undefined where the OS cannot name one window of another process: Linux, X11 and Wayland alike. */
export function previewHost(platform: NodeJS.Platform): PreviewHost | undefined {
  if (platform === "darwin")
    return {
      windows: false,
      permitted: () =>
        Electron.systemPreferences.isTrustedAccessibilityClient(false) &&
        Electron.systemPreferences.getMediaAccessStatus("screen") === "granted",
      findWindow: async (pid, bounds) => matchWindow(await macWindows(pid), bounds, 2),
      capture: captureWindow,
    };
  if (platform === "win32")
    return {
      windows: true,
      permitted: () => true,
      // UI Automation leaves out the invisible resize border that GetWindowRect includes.
      findWindow: async (pid, bounds) => matchWindow(await windowsWindows(pid), bounds, 16),
      capture: captureWindow,
    };
  return undefined;
}
