// @effect-diagnostics nodeBuiltinImport:off -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater, DebUpdater, RpmUpdater } from "electron-updater";
import * as NodeFS from "node:fs";
import { vi } from "vite-plus/test";

// electron-updater requires Electron natively and picks its autoUpdater class from
// resources/package-type the first time the singleton is read.
const electronApp = vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const state = { relaunches: 0, onQuit: (): void => undefined };
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "T3 Code",
      isPackaged: true,
      relaunch: () => {
        state.relaunches += 1;
      },
      quit: () => state.onQuit(),
      once: () => undefined,
    },
    autoUpdater: new NodeEvents.EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
  return {
    state,
    loadUpdater(resourcesPath: string) {
      Object.assign(process, { resourcesPath });
      delete require.cache[require.resolve("electron-updater")];
      return (require("electron-updater") as typeof import("electron-updater")).autoUpdater;
    },
  };
});

vi.mock("electron-updater", async (importOriginal) => {
  const { AppImageUpdater, DebUpdater, RpmUpdater } =
    await importOriginal<typeof import("electron-updater")>();
  return {
    AppImageUpdater,
    DebUpdater,
    RpmUpdater,
    get autoUpdater() {
      return currentUpdater;
    },
  };
});

let currentUpdater: typeof autoUpdater;

import * as ElectronUpdater from "./ElectronUpdater.ts";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater Linux package install",
  () => {
    it.live.each([
      { packageType: "deb", manager: "dpkg", args: "-i", Updater: DebUpdater },
      { packageType: "rpm", manager: "dnf", args: "install --nogpgcheck -y", Updater: RpmUpdater },
    ])(
      "keeps the main process responsive while $manager installs, then quits",
      ({ packageType, manager, args, Updater }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-package-install-" });
          const bin = path.join(dir, "bin");
          const startedPath = path.join(dir, "started");
          const releasedPath = path.join(dir, "released");
          const installedPath = path.join(dir, "installed");
          yield* fileSystem.makeDirectory(bin);
          const tools = {
            pkexec: '[ "$1" = --disable-internal-agent ] && shift\nexec "$@"',
            // Blocks on one read of a FIFO that only the main event loop's watcher writes to. The
            // read's bound only lets a blocked main thread (the bug) fail instead of hanging forever.
            [manager]: `/usr/bin/mkfifo '${releasedPath}'\nexec 3<>'${releasedPath}'\n/usr/bin/touch '${startedPath}'\nread -t 10 _ <&3 || exit 1\necho "$@" > '${installedPath}'`,
            "apt-get": "exit 1",
          };
          for (const [name, script] of Object.entries(tools)) {
            yield* fileSystem.writeFileString(path.join(bin, name), `#!/bin/bash\n${script}\n`);
            yield* fileSystem.chmod(path.join(bin, name), 0o755);
          }
          yield* Effect.acquireRelease(
            Effect.sync(() => vi.stubEnv("PATH", bin)),
            () => Effect.sync(() => vi.unstubAllEnvs()),
          );

          yield* fileSystem.writeFileString(path.join(dir, "package-type"), packageType);
          currentUpdater = electronApp.loadUpdater(dir);
          assert.isTrue(autoUpdater instanceof Updater);
          const file = path.join(dir, `p0code-1.0.1.${packageType}`);
          autoUpdater.logger = null;
          Object.assign(autoUpdater, {
            downloadedUpdateHelper: {
              file,
              downloadedFileInfo: { isAdminRightsRequired: false },
            },
          });
          const quit = yield* Deferred.make<void>();
          electronApp.state.relaunches = 0;
          electronApp.state.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);

          // The watcher fires only if the main thread is free while the installer runs.
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeFS.watch(dir, (_event, name) => {
                if (name !== "started") return;
                // Non-blocking: once the installer has given up there is no reader, and the open fails instead
                // of wedging the main thread.
                try {
                  const fifo = NodeFS.openSync(
                    releasedPath,
                    NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK,
                  );
                  NodeFS.writeSync(fifo, "\n");
                  NodeFS.closeSync(fifo);
                } catch {}
              }),
            ),
            (watcher) => Effect.sync(() => watcher.close()),
          );

          const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
          yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
          yield* Deferred.await(quit);

          assert.strictEqual(
            (yield* fileSystem.readFileString(installedPath)).trim(),
            `${args} ${file}`,
          );
          assert.strictEqual(electronApp.state.relaunches, 1);
        }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);
