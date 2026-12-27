import { contextBridge, ipcRenderer } from "electron";

// The remote guest page gets only its own invite, never the app's desktop bridge.
if (process.isMainFrame && window.location.pathname === "/guest") {
  let invite: string | null = ipcRenderer.sendSync("guest:take-invite");
  contextBridge.exposeInMainWorld("p0Guest", {
    takeInvite: () => {
      const value = invite;
      invite = null;
      return value;
    },
  });
}
