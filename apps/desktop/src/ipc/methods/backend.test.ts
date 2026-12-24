import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopBackendService from "../../backend/DesktopBackendService.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { updateBackendConfig } from "./backend.ts";

const switchToInAppBackend = Effect.fnUntraced(function* (serviceStops: boolean) {
  const fileSystem = yield* FileSystem.FileSystem;
  const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "p0-backend-switch-" });
  // The service holds its home until it exits, a moment after it was told to stop.
  const lock = new NodeSqlite.DatabaseSync(`${stateDir}/server-owner.sqlite`);
  lock.exec("BEGIN EXCLUSIVE");
  yield* Effect.addFinalizer(() => Effect.sync(() => lock.isOpen && lock.close()));

  const events: string[] = [];
  const record = (event: string) => Effect.sync(() => void events.push(event));
  const layer = Layer.mergeAll(
    DesktopBackendService.layerTest({
      resolveEffectiveMode: Effect.succeed("local-service"),
      stopOwnNodeService: serviceStops
        ? record("stop service").pipe(
            Effect.andThen(
              Effect.sleep("3 seconds").pipe(
                Effect.andThen(Effect.sync(() => lock.close())),
                Effect.andThen(record("service gone")),
                Effect.forkDetach,
              ),
            ),
          )
        : new DesktopBackendService.BackendServiceDriverError({
            operation: "stop",
            message: "still shutting down",
          }),
      updateConfig: () => record("save").pipe(Effect.as({ changed: true, error: null })),
    }),
    Layer.mock(DesktopBackendPool.DesktopBackendPool, {
      primary: Effect.succeed({
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        start: record("attach"),
        stop: () => record("detach"),
        snapshot: Effect.succeed({
          ready: false,
          desiredRunning: false,
          activePid: Option.none(),
        }),
        currentConfig: Effect.succeedNone,
      } as unknown as DesktopBackendPool.DesktopBackendInstance),
    }),
    Layer.mock(DesktopLifecycle.DesktopLifecycle, { relaunch: () => record("relaunch") }),
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      stateDir,
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
    DesktopShutdown.layer,
    DesktopState.layer,
    Layer.mock(DesktopWindow.DesktopWindow, {}),
    Layer.mock(ElectronApp.ElectronApp, {}),
    Layer.mock(ElectronTheme.ElectronTheme, {}),
  );
  const switching = yield* updateBackendConfig
    .handler({ mode: "embedded" })
    .pipe(Effect.provide(layer), Effect.forkChild);
  yield* TestClock.adjust("1 minute");
  return { events, status: yield* Fiber.join(switching) };
});

describe("backend IPC", () => {
  it.effect("leaves the background service only once its home is free", () =>
    Effect.gen(function* () {
      const { events } = yield* switchToInAppBackend(true);
      assert.deepEqual(events, ["detach", "stop service", "service gone", "save", "relaunch"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the background service when it will not stop, and says why", () =>
    Effect.gen(function* () {
      const { events, status } = yield* switchToInAppBackend(false);
      assert.deepEqual(events, ["detach", "attach"]);
      assert.include(JSON.stringify(status), "still shutting down");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
