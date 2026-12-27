// @effect-diagnostics nodeBuiltinImport:off -- Stand-in for Electron's event emitters.
import * as NodeEvents from "node:events";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { restrictGuestWindow } from "./DesktopGuestLinks.ts";

vi.mock("electron", () => ({}));

it("gives an invite once to the exact guest page and blocks redirects, popups and other origins", () => {
  const origin = "https://host.example.com";
  const mainFrame = { url: origin + "/guest" };
  const ipc = new NodeEvents.EventEmitter();
  const onBeforeRequest = vi.fn();
  const setWindowOpenHandler = vi.fn();
  const downloadURL = vi.fn();
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    mainFrame,
    ipc,
    session: {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onBeforeRequest },
    },
    setWindowOpenHandler,
    downloadURL,
  });
  const window = Object.assign(new NodeEvents.EventEmitter(), { webContents });
  restrictGuestWindow(window as unknown as Electron.BrowserWindow, origin, "invite");

  const take = (senderFrame: typeof mainFrame) => {
    const event = { senderFrame, returnValue: undefined };
    ipc.emit("guest:take-invite", event);
    return event.returnValue;
  };
  assert.isNull(take({ ...mainFrame }));
  mainFrame.url = "https://other.example.com/guest";
  assert.isNull(take(mainFrame));
  mainFrame.url = origin + "/guest";
  assert.equal(take(mainFrame), "invite");
  assert.isNull(take(mainFrame));

  const allowed = (url: string, resourceType: string) => {
    const respond = vi.fn();
    onBeforeRequest.mock.calls[0]![0]({ url, resourceType }, respond);
    return respond.mock.calls[0]![0].cancel === false;
  };
  assert.isTrue(allowed(origin + "/guest", "mainFrame"));
  assert.isTrue(allowed(origin + "/api/guest/redeem", "xhr"));
  assert.isFalse(allowed(origin + "/pair", "mainFrame"));
  assert.isFalse(allowed("https://other.example.com/guest", "xhr"));
  const preventDefault = vi.fn();
  webContents.emit("will-redirect", { preventDefault });
  assert.equal(preventDefault.mock.calls.length, 1);
  const open = setWindowOpenHandler.mock.calls[0]![0];
  assert.deepEqual(open({ url: "https://other.example.com/api/guest/attachment" }), {
    action: "deny",
  });
  assert.deepEqual(open({ url: "p0code://pair#secret" }), { action: "deny" });
  assert.equal(downloadURL.mock.calls.length, 0);
});
