import { assert, describe, it } from "vite-plus/test";

import { verifyPreloadBundle, verifySharePreloadBundle } from "./verify-preload-bundle.mjs";

const validPreload = `
  const electron = require("electron");
  const PICK_FOLDER_CHANNEL = "desktop:pick-folder";
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getClientPlatform: () => process.platform,
    getLocalEnvironmentBootstraps: () => [],
    getPathForFile: () => "",
    pickFolder: (options) => electron.ipcRenderer.invoke(PICK_FOLDER_CHANNEL, options),
  });
`;

describe("desktop preload bundle verifier", () => {
  it("rejects a required API whose exposed value is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          validPreload.replace(
            "getClientPlatform: () => process.platform,",
            "getClientPlatform: undefined,",
          ),
        ),
      /missing executable APIs: getClientPlatform/,
    );
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });

  it("verifies the share preload executes with the sandbox IPC bridge", () => {
    const validSharePreload = `
      const electron = require("electron");
      electron.ipcRenderer.send("share-stop");
      window.addEventListener("DOMContentLoaded", () => {
        electron.ipcRenderer.on("share-revoked", () => undefined);
      });
    `;
    verifySharePreloadBundle(validSharePreload);
    assert.throws(
      () => verifySharePreloadBundle(`${validSharePreload}\nrequire("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });
});
