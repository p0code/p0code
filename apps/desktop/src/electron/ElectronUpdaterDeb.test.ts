// @effect-diagnostics nodeBuiltinImport:off -- A synchronous fs watcher proves the main thread stays free.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater, DebUpdater, RpmUpdater } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import { expect, vi } from "vite-plus/test";

const spawnInstaller = vi.hoisted(() =>
  vi.fn<
    (cmd: string, args: string[], options: NodeChildProcess.SpawnOptions) => NodeEvents.EventEmitter
  >(),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeChildProcess>()),
  spawn: spawnInstaller,
}));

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

const rpmFile = "/home/user's cache/p0code $1.rpm";

function setupRpm() {
  currentUpdater = new RpmUpdater();
  currentUpdater.logger = null;
  Object.assign(currentUpdater, {
    downloadedUpdateHelper: { file: rpmFile, downloadedFileInfo: {} },
    detectPackageManager: () => "dnf5",
  });
  electronApp.state.relaunches = 0;
  const quit = Deferred.makeUnsafe<void>();
  electronApp.state.onQuit = () => Deferred.doneUnsafe(quit, Effect.void);
  spawnInstaller.mockReset();
  const child = Object.assign(new NodeEvents.EventEmitter(), {
    stderr: new NodeEvents.EventEmitter(),
  });
  spawnInstaller.mockReturnValue(child);
  const install = ElectronUpdater.make.quitAndInstall({ isSilent: true, isForceRunAfter: true });
  return {
    child,
    install,
    attempt: Effect.forkChild(Effect.flip(install), { startImmediately: true }),
    quit: Deferred.await(quit),
  };
}

describe("ElectronUpdater RPM authorization", () => {
  it.effect(
    "retries a cancelled graphical prompt with the original path and quits only on success",
    () =>
      Effect.gen(function* () {
        const { child, install, attempt, quit } = setupRpm();
        const cancelled = yield* attempt;
        expect(spawnInstaller).toHaveBeenCalledWith(
          "/usr/bin/pkexec",
          [
            "--disable-internal-agent",
            "/usr/bin/dnf5",
            "--disable-repo=*",
            "install",
            "-y",
            rpmFile,
          ],
          { shell: false, stdio: ["ignore", "ignore", "pipe"] },
        );
        child.emit("exit", 126);
        assert.match(String((yield* Fiber.join(cancelled)).cause), /cancelled/);
        assert.equal(electronApp.state.relaunches, 0);
        const retry = yield* Effect.forkChild(install, { startImmediately: true });
        child.emit("exit", 0);
        yield* Fiber.join(retry);
        yield* quit;
        assert.equal(electronApp.state.relaunches, 1);
      }),
  );

  it.effect("surfaces authorization and package errors without a terminal fallback", () =>
    Effect.gen(function* () {
      const { child, attempt } = setupRpm();
      const missing = yield* attempt;
      child.emit("error", new Error("spawn /usr/bin/pkexec ENOENT"));
      assert.match(String((yield* Fiber.join(missing)).cause), /Install polkit/);
      const denied = yield* attempt;
      child.emit("exit", 127);
      assert.match(String((yield* Fiber.join(denied)).cause), /polkit agent/);
      const failed = yield* attempt;
      child.stderr.emit("data", "Error\nmissing dependency\n");
      child.emit("exit", 1);
      assert.match(String((yield* Fiber.join(failed)).cause), /missing dependency/);
      expect(spawnInstaller).toHaveBeenCalledTimes(3);
      assert.equal(electronApp.state.relaunches, 0);
    }),
  );

  it.effect(
    "recovers from a stall without overlapping transactions or quitting on late success",
    () =>
      Effect.gen(function* () {
        const { child, install, attempt } = setupRpm();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const stalled = yield* attempt;
          vi.advanceTimersByTime(5 * 60_000);
          assert.match(String((yield* Fiber.join(stalled)).cause), /still running/);
          const retry = yield* Effect.flip(install);
          assert.match(String(retry.cause), /still running/);
          expect(spawnInstaller).toHaveBeenCalledOnce();
          child.emit("exit", 0);
          assert.equal(electronApp.state.relaunches, 0);
        } finally {
          vi.useRealTimers();
        }
      }),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater Linux package install",
  () => {
    it.live.each([
      { packageType: "deb", manager: "dpkg", args: "-i", Updater: DebUpdater },
      {
        packageType: "rpm",
        manager: "dnf",
        args: "--disablerepo=* install -y",
        Updater: RpmUpdater,
      },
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
          const native = yield* Effect.promise(() =>
            vi.importActual<typeof NodeChildProcess>("node:child_process"),
          );
          spawnInstaller.mockReset().mockImplementation((cmd, args, options) => {
            if (packageType === "deb") return native.spawn(cmd, args, options);
            assert.equal(cmd, "/usr/bin/pkexec");
            assert.deepEqual(args.slice(0, 2), ["--disable-internal-agent", "/usr/bin/dnf"]);
            return native.spawn(path.join(bin, "pkexec"), [manager, ...args.slice(2)], options);
          });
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
