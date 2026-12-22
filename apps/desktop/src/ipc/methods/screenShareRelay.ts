import { ScreenShareRelayEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import { screenSharePairing } from "../../computerUse/ScreenSharePairing.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

let registeredWebContents: Electron.WebContents | null = null;
let detachListeners: (() => void) | null = null;
let detachPairing: (() => void) | null = null;

function clearRendererRegistration() {
  const listeners = detachListeners;
  detachListeners = null;
  listeners?.();
  registeredWebContents = null;
  const pairing = detachPairing;
  detachPairing = null;
  if (pairing !== null) pairing();
  else screenSharePairing.clearRenderer();
}

function attachMainRenderer(webContents: Electron.WebContents) {
  clearRendererRegistration();
  registeredWebContents = webContents;
  const onUnavailable = () => {
    if (registeredWebContents === webContents) clearRendererRegistration();
  };
  const onNavigation = (
    event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => {
    if (event.isMainFrame && !event.isSameDocument) onUnavailable();
  };
  webContents.on("did-start-navigation", onNavigation);
  webContents.on("render-process-gone", onUnavailable);
  webContents.once("destroyed", onUnavailable);
  detachListeners = () => {
    webContents.removeListener("did-start-navigation", onNavigation);
    webContents.removeListener("render-process-gone", onUnavailable);
    webContents.removeListener("destroyed", onUnavailable);
  };
  detachPairing = screenSharePairing.attachRenderer((command) => {
    if (!webContents.isDestroyed())
      webContents.send(IpcChannels.SCREEN_SHARE_RELAY_COMMAND_CHANNEL, command);
  });
}

export const setReady = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SCREEN_SHARE_RELAY_READY_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.screenShareRelay.setReady")(function* (ready, event) {
    if (!ready) {
      if (event === undefined || registeredWebContents?.id === event.sender.id) {
        clearRendererRegistration();
      }
      return;
    }
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const main = yield* electronWindow.main;
    if (Option.isNone(main)) return;
    const webContents = main.value.webContents;
    if (webContents.isDestroyed()) return;
    if (event !== undefined && event.sender.id !== webContents.id) return;
    if (registeredWebContents === webContents && screenSharePairing.rendererAttached) return;
    attachMainRenderer(webContents);
  }),
});

export const emit = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SCREEN_SHARE_RELAY_EVENT_CHANNEL,
  payload: ScreenShareRelayEvent,
  result: Schema.Void,
  handler: (event, invokeEvent) => {
    if (registeredWebContents === null) return Effect.void;
    if (invokeEvent !== undefined && invokeEvent.sender.id !== registeredWebContents.id)
      return Effect.void;
    screenSharePairing.receive(event);
    return Effect.void;
  },
});
