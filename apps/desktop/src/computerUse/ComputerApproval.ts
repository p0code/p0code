import * as Electron from "electron";

const allowUrl = "https://allow-once.invalid/";
const page = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}body{margin:0;background:#18232e;color:#eef4fb;font:14px/1.45 system-ui;user-select:none}
main{height:100vh;display:flex;flex-direction:column;padding:16px 18px;gap:10px;border:1px solid #475968}
header{color:#88e3d3;font-size:12px;font-weight:600;-webkit-app-region:drag}
strong{font-size:16px;overflow-wrap:anywhere;max-height:3em;overflow:auto}
pre{flex:1;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:plaintext;font:13px/1.5 system-ui;color:#ccd9e5;margin:0}
footer{display:flex;justify-content:flex-end;gap:8px}
a{padding:7px 14px;border-radius:9px;font-weight:600;background:#334351;color:inherit;text-decoration:none}
#allow{background:#88e3d3;color:#12232a}#allow:not([href]){opacity:.4}a:hover{filter:brightness(1.12)}
</style></head><body><main><header>p0code · Computer use</header><strong></strong><pre></pre>
<footer><a href="https://deny.invalid/">Deny</a><a id="allow">Allow once</a></footer></main></body></html>`;

// Wayland needs a regular visible window. Elsewhere, keep focus in the current app.
// No enter-to-approve shortcut and no untrusted HTML in the consent surface.
export async function confirmComputerAction(
  message: string,
  detail: string,
  signal: AbortSignal,
  wayland: boolean,
): Promise<boolean> {
  if (signal.aborted) return false;
  const area = Electron.screen.getPrimaryDisplay().workArea;
  const width = Math.min(410, area.width);
  const height = Math.min(258, area.height);
  const panel = new Electron.BrowserWindow({
    title: "p0code · Computer use",
    width,
    height,
    x: area.x + Math.max(0, area.width - width - 18),
    y: area.y + Math.max(0, area.height - height - 18),
    show: false,
    frame: false,
    acceptFirstMouse: true,
    alwaysOnTop: true,
    skipTaskbar: !wayland,
    focusable: wayland,
    resizable: false,
    fullscreenable: false,
    minimizable: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  });
  return new Promise<boolean>((resolve) => {
    let finished = false;
    let armed = false;
    const deny = () => finish(false);
    function finish(approved: boolean) {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", deny);
      resolve(approved && !signal.aborted);
      if (!panel.isDestroyed()) panel.destroy();
    }
    signal.addEventListener("abort", deny, { once: true });
    panel.once("closed", deny);
    panel.once("hide", deny);
    const contents = panel.webContents;
    contents.once("render-process-gone", deny);
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event, url) => {
      event.preventDefault();
      finish(armed && url === allowUrl);
    });
    const show = async () => {
      await panel.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(page));
      if (finished) return;
      await contents.executeJavaScript(
        'document.querySelector("strong").textContent=' +
          JSON.stringify(message) +
          ';document.querySelector("pre").textContent=' +
          JSON.stringify(detail) +
          ";void 0",
      );
      if (finished) return;
      if (wayland) panel.show();
      else panel.showInactive();
      if (!panel.isVisible()) return deny();
      // Don't accept a click already in flight when this window appeared.
      await contents.executeJavaScript("new Promise(resolve=>setTimeout(resolve,600))");
      if (finished) return;
      armed = true;
      await contents.executeJavaScript(
        'document.getElementById("allow").href=' + JSON.stringify(allowUrl),
      );
    };
    void show().catch(deny);
  });
}
