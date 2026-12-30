import { explainAccessibilityDenial } from "../permissions/MacAccessibility.ts";
import { isWaylandSession } from "../snapShot/snapShot.ts";
import { createAgentCursor } from "./AgentCursor.ts";
import { offerComputerPreview, publishComputerSetupNeeded } from "./ComputerActivity.ts";
import { confirmComputerAction } from "./ComputerApproval.ts";
import { runComputerPreview } from "./ComputerPreview.ts";
import { makeComputerUse } from "./ComputerUse.ts";
import { previewHost } from "./PreviewWindow.ts";
import * as Electron from "electron";

const markup = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
body{margin:0;font:13px system-ui;color:#f4f8fc;user-select:none}
main{box-sizing:border-box;height:62px;border:1px solid #435765;border-radius:18px;background:#14222e;display:flex;align-items:center;gap:15px;padding:0 12px 0 20px;-webkit-app-region:drag}
i{width:9px;height:9px;border-radius:50%;background:#60e3ce;box-shadow:0 0 0 5px #214248}
section{min-width:0;flex:1}
b,span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
span{font-size:12px;margin-top:3px;color:#afc4d2}
a{-webkit-app-region:no-drag;background:#562d38;color:#ffdee3;padding:8px 14px;border-radius:11px;font-weight:600;text-decoration:none}
a:hover{background:#823445}
</style></head><body><main><i></i><section><b></b><span></span></section><a href="https://stop.invalid/">Stop</a></main></body></html>`;

export type ComputerUseActivity = { threadId: string; title: string; action: string };

export function desktopComputerUse(
  platform: NodeJS.Platform,
  onActivity?: (state: ComputerUseActivity | null) => void,
) {
  const wayland = isWaylandSession(platform, process.env);
  const previews = previewHost(platform);
  return makeComputerUse({
    setupNeeded: publishComputerSetupNeeded,
    accessibilityGranted: () =>
      platform !== "darwin" || Electron.systemPreferences.isTrustedAccessibilityClient(false),
    explainAccessibilityDenial,
    async find(name) {
      const { App } = await import("@crowecawcaw/xa11y");
      const matches = (await App.list()).filter((app) => app.name === name);
      if (!wayland) return matches.length === 1 ? matches[0] : undefined;
      // AT-SPI can register several roots for one process. windows() merges them by PID.
      const first = matches[0];
      if (!first?.pid || matches.some((app) => app.pid !== first.pid)) return undefined;
      return { name: first.name, pid: first.pid, children: () => first.windows() };
    },
    confirm: (message, detail, signal) => confirmComputerAction(message, detail, signal, wayland),
    // Wayland does not allow positioning a pointer window over another application.
    cursor: (name) =>
      wayland
        ? { point: async () => {}, click: async () => {}, close: () => {} }
        : createAgentCursor(name, platform === "win32"),
    preview(app, threadId) {
      const windows = app.windows?.bind(app);
      // Outside clients and shared-computer viewers have no thread of their own to show it in.
      if (!previews || !windows || threadId === "external-mcp") return () => {};
      const target = { name: app.name, pid: app.pid, windows };
      return offerComputerPreview({
        threadId,
        open: (shown, emit) => runComputerPreview(target, previews, shown, emit),
      });
    },
    bar(title, stop, threadId) {
      const area = Electron.screen.getPrimaryDisplay().workArea;
      const width = Math.min(area.width, 420);
      const window = new Electron.BrowserWindow({
        title: "p0code · Computer use",
        width,
        height: 62,
        x: area.x + Math.floor((area.width - width) / 2),
        y: area.y + 16,
        frame: false,
        acceptFirstMouse: true,
        transparent: true,
        show: false,
        skipTaskbar: !wayland,
        alwaysOnTop: true,
        resizable: false,
        fullscreenable: false,
        minimizable: false,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          devTools: false,
        },
      });
      if (!wayland) window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      const contents = window.webContents;
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.on("will-navigate", (event) => {
        event.preventDefault();
        stop();
      });
      contents.once("render-process-gone", stop);
      window.once("closed", stop);
      window.once("hide", stop);
      const ready = window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(markup));
      return {
        async show(action) {
          await ready;
          await contents.executeJavaScript(
            'document.querySelector("b").textContent=' +
              JSON.stringify(action) +
              '; document.querySelector("span").textContent=' +
              JSON.stringify(title),
          );
          if (!window.isVisible()) {
            if (wayland) window.show();
            else window.showInactive();
          }
          if (!window.isVisible()) throw new Error("Computer use indicator unavailable");
          onActivity?.({ threadId, title, action });
        },
        close() {
          window.removeListener("closed", stop);
          window.removeListener("hide", stop);
          contents.removeListener("render-process-gone", stop);
          if (!window.isDestroyed()) window.destroy();
          onActivity?.(null);
        },
      };
    },
  });
}
