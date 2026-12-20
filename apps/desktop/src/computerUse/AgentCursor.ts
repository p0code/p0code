import * as Electron from "electron";

export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };
/** A purely visual pointer. It never moves, warps or clicks the physical mouse. */
export interface AgentCursor {
  point(bounds: Rect | null, action: string): Promise<void>;
  click(): Promise<void>;
  close(): void;
}

const INSET = 6;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/** Where the cursor tip rests for a control: its centre, kept inside the display it is on. */
export function cursorPoint(bounds: Rect | null, display: Rect): Point | undefined {
  if (!bounds) return undefined;
  const { x, y, width, height } = bounds;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined;
  return {
    x: Math.round(clamp(x + width / 2, display.x + INSET, display.x + display.width - INSET)),
    y: Math.round(clamp(y + height / 2, display.y + INSET, display.y + display.height - INSET)),
  };
}

const markup = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none;user-select:none}
#c{position:absolute;left:0;top:0;opacity:0;will-change:transform,opacity}
#c svg{display:block;filter:drop-shadow(0 2px 3px rgba(0,0,0,.28)) drop-shadow(0 8px 18px rgba(0,0,0,.18));transform-origin:3px 2px}
#c em{position:absolute;left:24px;top:22px;font:600 12px/1 system-ui,-apple-system,sans-serif;font-style:normal;color:#fff;background:#111827;border:1px solid rgba(255,255,255,.14);padding:6px 10px;border-radius:999px;white-space:nowrap;max-width:280px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 6px 18px rgba(0,0,0,.22)}
#c i{position:absolute;left:-15px;top:-15px;width:30px;height:30px;border-radius:50%;border:2px solid #111827;opacity:0;box-sizing:border-box}
</style></head><body><div id="c"><i></i><svg width="22" height="26" viewBox="0 0 22 26"><path d="M3 2.2v19.4c0 .9 1.1 1.3 1.7.6l4.5-5.1 3.1 7c.3.6 1 .9 1.6.6l2.1-.9c.6-.3.9-1 .6-1.6l-3-6.8h6.6c.9 0 1.3-1.1.7-1.7L4.7 1.5C4.1.9 3 1.3 3 2.2z" fill="#111827" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><em></em></div></body></html>`;

/** Installed once into the overlay page; every call below resolves when its animation finishes. */
const runtime = `(() => {
  const cursor = document.getElementById("c");
  const label = cursor.querySelector("em");
  const ring = cursor.querySelector("i");
  const arrow = cursor.querySelector("svg");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const at = (p) => "translate(" + p.x + "px," + p.y + "px)";
  let here = null;
  let moving = null;
  window.agentCursor = {
    async move(x, y, text) {
      label.textContent = text;
      moving?.cancel();
      const to = { x, y };
      if (!here) {
        moving = cursor.animate(
          [{ transform: at({ x: x + 28, y: y + 22 }) + " scale(.7)", opacity: 0 }, { transform: at(to), opacity: 1 }],
          { duration: still ? 0 : 320, easing: "cubic-bezier(.2,.8,.2,1)", fill: "forwards" },
        );
      } else {
        const dx = x - here.x, dy = y - here.y, distance = Math.hypot(dx, dy);
        const bend = Math.min(distance * 0.08, 40);
        const mid = { x: here.x + dx / 2 - (dy / (distance || 1)) * bend, y: here.y + dy / 2 + (dx / (distance || 1)) * bend };
        moving = cursor.animate(
          [{ transform: at(here), opacity: 1 }, { transform: at(mid), opacity: 1, offset: 0.5 }, { transform: at(to), opacity: 1 }],
          { duration: still ? 0 : Math.min(260 + distance * 0.35, 720), easing: "cubic-bezier(.45,0,.2,1)", fill: "forwards" },
        );
      }
      here = to;
      await moving.finished.catch(() => {});
    },
    jump() { here = null; },
    async click() {
      if (!here || still) return;
      await Promise.all([
        arrow.animate([{ transform: "scale(1)" }, { transform: "scale(.82)" }, { transform: "scale(1)" }], { duration: 260, easing: "ease-out" }).finished,
        ring.animate([{ transform: "scale(.3)", opacity: .7 }, { transform: "scale(1.5)", opacity: 0 }], { duration: 420, easing: "ease-out" }).finished,
      ]).catch(() => {});
    },
  };
})()`;

/**
 * A transparent, non-focusable, click-through overlay that covers the target's display and draws an
 * animated pointer near the control the agent acts on. Input goes through accessibility APIs; this
 * window only shows the user where.
 */
export function createAgentCursor(name: string, windows = false): AgentCursor {
  const window = new Electron.BrowserWindow({
    title: "p0code · Agent cursor",
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    show: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    enableLargerThanScreen: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      devTools: false,
      backgroundThrottling: false,
    },
  });
  window.setIgnoreMouseEvents(true);
  window.setAlwaysOnTop(true, "screen-saver");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  const ready = window
    .loadURL("data:text/html;charset=utf-8," + encodeURIComponent(markup))
    .then(() => contents.executeJavaScript(runtime));
  let display: Rect | undefined;
  const alive = () => !window.isDestroyed();
  return {
    async point(bounds, action) {
      if (!bounds || !alive()) return;
      // UI Automation reports physical pixels. Electron positions windows in DIPs.
      if (windows) bounds = Electron.screen.screenToDipRect(null, bounds);
      const nearest = Electron.screen.getDisplayNearestPoint({
        x: Math.round(bounds.x + bounds.width / 2),
        y: Math.round(bounds.y + bounds.height / 2),
      }).bounds;
      const target = cursorPoint(bounds, nearest);
      if (!target) return;
      await ready;
      if (!alive()) return;
      const moved =
        !display ||
        display.x !== nearest.x ||
        display.y !== nearest.y ||
        display.width !== nearest.width ||
        display.height !== nearest.height;
      if (moved) {
        display = nearest;
        window.setBounds(nearest);
        await contents.executeJavaScript("agentCursor.jump()");
      }
      if (!window.isVisible()) window.showInactive();
      await contents.executeJavaScript(
        `agentCursor.move(${target.x - nearest.x}, ${target.y - nearest.y}, ${JSON.stringify(name + " · " + action)})`,
      );
    },
    async click() {
      if (!display || !alive()) return;
      await contents.executeJavaScript("agentCursor.click()");
    },
    close() {
      if (alive()) window.destroy();
    },
  };
}
