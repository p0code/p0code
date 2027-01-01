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
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import { updateBackendConfig } from "./backend.ts";
import { setServerExposureMode, setTailscaleServeEnabled } from "./serverExposure.ts";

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

const exposed = {
  mode: "network-accessible",
  endpointUrl: "http://192.0.2.10:3773",
  advertisedHost: "192.0.2.10",
  tailscaleServeEnabled: true,
  tailscaleServePort: 8443,
} as const;

const exposureWorld = (input: { readonly serviceStops: boolean }) => {
  const events: string[] = [];
  const record = (event: string) => Effect.sync(() => void events.push(event));
  const layer = Layer.mergeAll(
    DesktopBackendService.layerTest({
      resolveEffectiveMode: Effect.succeed("local-service"),
      controlService: (action) =>
        input.serviceStops
          ? record(`${action} service`)
          : Effect.fail(
              new DesktopBackendService.BackendServiceDriverError({
                operation: "stop",
                message: "still shutting down",
              }),
            ),
    }),
    Layer.mock(DesktopBackendPool.DesktopBackendPool, {
      primary: Effect.succeed({
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        start: record("attach"),
        stop: () => record("detach"),
      } as unknown as DesktopBackendPool.DesktopBackendInstance),
    }),
    Layer.mock(DesktopServerExposure.DesktopServerExposure, {
      getState: Effect.succeed(exposed),
      setMode: (mode) =>
        record(`save ${mode}`).pipe(
          Effect.as({ state: { ...exposed, mode }, requiresRelaunch: true }),
        ),
      setTailscaleServeEnabled: ({ enabled, port }) =>
        record(`save serve ${enabled} ${port ?? "same port"}`).pipe(
          Effect.as({
            state: { ...exposed, tailscaleServeEnabled: enabled },
            requiresRelaunch: true,
          }),
        ),
    }),
    Layer.mock(DesktopLifecycle.DesktopLifecycle, { relaunch: () => record("relaunch") }),
    Layer.succeed(
      DesktopEnvironment.DesktopEnvironment,
      {} as DesktopEnvironment.DesktopEnvironment["Service"],
    ),
    DesktopShutdown.layer,
    DesktopState.layer,
    Layer.mock(DesktopWindow.DesktopWindow, {}),
    Layer.mock(ElectronApp.ElectronApp, {}),
    Layer.mock(ElectronTheme.ElectronTheme, {}),
  );
  return { events, layer };
};

describe("server exposure IPC", () => {
  it.effect("stops the running backend service before relaunching with new network access", () =>
    Effect.gen(function* () {
      const network = exposureWorld({ serviceStops: true });
      yield* setServerExposureMode.handler("local-only").pipe(Effect.provide(network.layer));
      assert.deepEqual(network.events, ["save local-only", "detach", "stop service", "relaunch"]);

      const serve = exposureWorld({ serviceStops: true });
      yield* setTailscaleServeEnabled.handler({ enabled: false }).pipe(Effect.provide(serve.layer));
      assert.deepEqual(serve.events, [
        "save serve false same port",
        "detach",
        "stop service",
        "relaunch",
      ]);
    }),
  );

  it.effect("keeps the saved network access when the backend service will not stop", () =>
    Effect.gen(function* () {
      const network = exposureWorld({ serviceStops: false });
      const error = yield* setServerExposureMode
        .handler("local-only")
        .pipe(
          Effect.provide(network.layer),
          Effect.match({ onFailure: (failure) => failure.message, onSuccess: () => null }),
        );
      assert.equal(error, "still shutting down");
      assert.deepEqual(network.events, [
        "save local-only",
        "detach",
        "save network-accessible",
        "attach",
      ]);

      const serve = exposureWorld({ serviceStops: false });
      yield* setTailscaleServeEnabled
        .handler({ enabled: false })
        .pipe(Effect.provide(serve.layer), Effect.ignore);
      assert.deepEqual(serve.events, [
        "save serve false same port",
        "detach",
        "save serve true 8443",
        "attach",
      ]);
    }),
  );
});
