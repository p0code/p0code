import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach, vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopSavedEnvironments from "../settings/DesktopSavedEnvironments.ts";
import * as ElectronSafeStorage from "./ElectronSafeStorage.ts";

const electron = vi.hoisted(() => {
  const blocking = () => {
    throw new Error("a synchronous safeStorage call would hold the main process");
  };
  return {
    isEncryptionAvailable: vi.fn(blocking),
    encryptString: vi.fn(blocking),
    decryptString: vi.fn(blocking),
    encryptStringAsync: vi.fn<(value: string) => Promise<Buffer>>(),
    decryptStringAsync:
      vi.fn<(value: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>>(),
  };
});

vi.mock("electron", () => ({ safeStorage: electron }));

const sealed = (value: string) => Buffer.from(`v10${value}`);

/** A Keychain whose prompt stays open until the test answers it. */
function pendingKeychain() {
  const prompt = Promise.withResolvers<"allow" | "deny">();
  const asked = Promise.withResolvers<void>();
  const whenAllowed = async <A>(value: () => A) => {
    asked.resolve();
    if ((await prompt.promise) === "deny") throw new Error("temporarily unavailable");
    return value();
  };
  electron.encryptStringAsync.mockImplementation((value) => whenAllowed(() => sealed(value)));
  electron.decryptStringAsync.mockImplementation((value) =>
    whenAllowed(() => ({ result: value.toString().slice(3), shouldReEncrypt: false })),
  );
  return {
    asked: Effect.promise(() => asked.promise),
    answer: (choice: "allow" | "deny") =>
      Effect.promise(async () => {
        prompt.resolve(choice);
        await prompt.promise;
      }),
  };
}

const layerFor = (platform: NodeJS.Platform) =>
  ElectronSafeStorage.layer.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, platform)));

const layerCatalogFor = (baseDir: string) =>
  DesktopConnectionCatalogStore.layer.pipe(
    Layer.provideMerge(DesktopSavedEnvironments.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        layerFor("darwin"),
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: baseDir,
          platform: "darwin",
          processArch: "arm64",
          appVersion: "1.2.3",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
          ),
        ),
      ),
    ),
  );

const emptyCatalog =
  '{"schemaVersion":1,"targets":[],"profiles":[],"credentials":[],"remoteDpopTokens":[],"disabledEnvironmentIds":[]}';

/** Runs the effect that raises the prompt, letting the wait limit pass unanswered. */
const afterTheWait = <A, E, R>(asked: Effect.Effect<void>, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* asked;
    yield* TestClock.adjust(ElectronSafeStorage.KEYCHAIN_ANSWER_WAIT);
    return yield* Fiber.join(fiber);
  });

describe("ElectronSafeStorage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.effect("stops waiting on an unanswered macOS prompt and asks only once", () =>
    Effect.gen(function* () {
      const keychain = pendingKeychain();
      const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;

      assert.isFalse(yield* afterTheWait(keychain.asked, safeStorage.isEncryptionAvailable));
      // Later callers do not queue behind the same prompt.
      assert.isFalse(yield* safeStorage.isEncryptionAvailable);

      const waiting = yield* Effect.forkChild(safeStorage.waitForKeychain!);
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(waiting.pollUnsafe());
      yield* keychain.answer("allow");
      yield* Fiber.join(waiting);
      assert.isTrue(yield* safeStorage.isEncryptionAvailable);
      assert.equal(electron.encryptStringAsync.mock.calls.length, 1);
      assert.equal(yield* safeStorage.decryptString(sealed("saved before")), "saved before");
      assert.equal(electron.isEncryptionAvailable.mock.calls.length, 0);
      assert.equal(electron.decryptString.mock.calls.length, 0);
    }).pipe(Effect.provide(layerFor("darwin"))),
  );

  it.effect("reports a refused macOS prompt without asking again", () =>
    Effect.gen(function* () {
      const keychain = pendingKeychain();
      yield* keychain.answer("deny");
      const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;

      assert.isFalse(yield* safeStorage.isEncryptionAvailable);
      assert.isFalse(yield* safeStorage.isEncryptionAvailable);
      assert.equal(electron.encryptStringAsync.mock.calls.length, 1);
    }).pipe(Effect.provide(layerFor("darwin"))),
  );

  it.effect("keeps the synchronous calls where no prompt can appear", () =>
    Effect.gen(function* () {
      electron.isEncryptionAvailable.mockImplementationOnce(() => true as never);
      const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;

      assert.isTrue(yield* safeStorage.isEncryptionAvailable);
      assert.equal(electron.encryptStringAsync.mock.calls.length, 0);
    }).pipe(Effect.provide(layerFor("win32"))),
  );

  it.effect("leaves the sealed connection catalog untouched until the prompt is answered", () =>
    Effect.gen(function* () {
      const keychain = pendingKeychain();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-keychain-prompt-test-",
      });
      const stateDir = path.join(baseDir, "userdata");
      const catalogPath = path.join(stateDir, "connection-catalog.json");
      const raw = JSON.stringify({
        version: 1,
        encryptedCatalog: sealed(emptyCatalog).toString("base64"),
      });
      yield* fileSystem.makeDirectory(stateDir, { recursive: true });
      yield* fileSystem.writeFileString(catalogPath, raw);

      yield* Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;

        const locked = yield* afterTheWait(keychain.asked, store.read);
        assert.isNull(locked.catalog);
        assert.equal(locked.catalogError?.reason, "encryption-unavailable");
        assert.equal(
          (yield* Effect.flip(store.set(emptyCatalog)))._tag,
          "DesktopConnectionCatalogEncryptionUnavailableError",
        );
        assert.equal(yield* fileSystem.readFileString(catalogPath), raw);
        assert.deepStrictEqual(yield* store.recovery, Option.none());

        yield* keychain.answer("allow");
        assert.deepStrictEqual(yield* store.read, { catalog: emptyCatalog, catalogError: null });
      }).pipe(Effect.provide(layerCatalogFor(baseDir)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
