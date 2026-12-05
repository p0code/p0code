// @effect-diagnostics nodeBuiltinImport:off -- The keychain binding is a native module loaded on demand.
import * as NodeModule from "node:module";
import { APP_HOME_DIRECTORY_NAME, STOCK_T3_HOME_DIRECTORY_NAME } from "@t3tools/shared/appHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  credentialNamespace,
  keychainSecrets,
  keyringStore,
  type KeychainStore,
} from "@t3tools/shared/credentialKeychain";
import {
  MIGRATION_MARKER_FILE,
  MigrateFromT3Error,
  migrateFromT3,
  PENDING_T3_IMPORT_FILE,
  shouldOfferT3Import,
} from "@t3tools/shared/migrateFromT3";
import type { DesktopT3ImportRunResult, DesktopT3ImportState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";

const requireExternal = NodeModule.createRequire(import.meta.url);

const loadRequestedKeychain = async (
  secretsDir: string,
  platform: NodeJS.Platform,
): Promise<KeychainStore | null> => {
  // The server reads files unless the keychain is asked for, and files never prompt.
  if (
    (process.env.P0CODE_SECRET_BACKEND ?? process.env.HHHCODE_SECRET_BACKEND)
      ?.trim()
      .toLowerCase() !== "keychain" ||
    process.env.VITEST
  ) {
    return null;
  }
  // No file fallback: a server asked for the keychain would keep what is there over these files.
  const keyring: typeof import("@napi-rs/keyring") = requireExternal("@napi-rs/keyring");
  const store = keyringStore(keyring, platform);
  await keychainSecrets(store, await credentialNamespace(secretsDir)).probe();
  return store;
};

const isUnsupportedSourceError = Schema.is(MigrateFromT3Error);

const formatImportFailure = (
  cause: unknown,
): { readonly message: string; readonly retryWithCli: boolean } => {
  if (isUnsupportedSourceError(cause) && cause.code === "source-unsupported") {
    return {
      message: m(
        msg(
          "This T3 Code install is newer than this p0code build understands. Update p0code, then import again.",
        ),
      ),
      retryWithCli: false,
    };
  }
  return {
    message: cause instanceof Error ? cause.message : String(cause),
    retryWithCli: true,
  };
};

/**
 * On the first launch of a default `~/.p0code` home next to a stock T3 Code install,
 * asks once whether to import it. Returns true when the app is relaunching.
 */
export const offerT3Import = Effect.fn("desktop.offerT3Import")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const defaultHome = path.join(environment.homeDirectory, APP_HOME_DIRECTORY_NAME);
  if (environment.isDevelopment || environment.baseDir !== defaultHome) return false;
  // The web welcome screen already staged consent; the server applies it on the next start.
  const pending = yield* fs
    .exists(path.join(environment.baseDir, "userdata", PENDING_T3_IMPORT_FILE))
    .pipe(Effect.orElseSucceed(() => false));
  if (pending) return false;
  const stockHome = path.join(environment.homeDirectory, STOCK_T3_HOME_DIRECTORY_NAME);
  const offer = yield* Effect.promise(() =>
    shouldOfferT3Import({ appHome: environment.baseDir, stockHome }),
  );
  if (!offer) return false;

  const dialog = yield* ElectronDialog.ElectronDialog;
  const { response } = yield* dialog.showMessageBox({
    type: "question",
    title: m(msg("Import from T3 Code")),
    message: m(msg("Bring your T3 Code threads, settings and providers over?")),
    detail: m(
      msg(
        "p0code keeps its data in {home}, separate from T3 Code in {stock}. Importing copies everything you need and never changes T3 Code's data. You can also do this later with `p0 migrate from-t3`.",
      ),
      { home: environment.baseDir, stock: stockHome },
    ),
    buttons: [
      m(msg("Import", { $context: "button, imports data from T3 Code" })),
      m(msg("Start fresh", { $context: "button, starts without importing" })),
    ],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return false;

  const platform = yield* HostProcess.Platform;
  const failure = yield* Effect.tryPromise({
    // The desktop has already written its own startup files here; they are moved aside.
    try: async () => {
      const keychain = await loadRequestedKeychain(
        path.join(environment.baseDir, "userdata", "secrets"),
        platform,
      );
      return migrateFromT3({ from: stockHome, to: environment.baseDir, force: true, keychain });
    },
    catch: formatImportFailure,
  }).pipe(Effect.match({ onFailure: (reason) => reason, onSuccess: () => undefined }));
  if (failure !== undefined) {
    yield* dialog.showErrorBox(
      m(msg("Could not import from T3 Code")),
      failure.retryWithCli
        ? m(
            msg(
              "{reason} Quit p0code and run `p0 migrate from-t3 --force` in a terminal to try again.",
            ),
            { reason: failure.message },
          )
        : failure.message,
    );
    return false;
  }
  const electronApp = yield* ElectronApp.ElectronApp;
  // Settings already loaded in this process belong to the empty home; start over from the import.
  yield* electronApp.relaunch({});
  yield* electronApp.quit;
  return true;
});

export const getT3ImportState = Effect.fn("desktop.getT3ImportState")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stockHome = path.join(environment.homeDirectory, STOCK_T3_HOME_DIRECTORY_NAME);
  const [hasStockData, alreadyMigrated] = yield* Effect.all([
    fs
      .exists(path.join(stockHome, "userdata", "statev2.sqlite"))
      .pipe(Effect.orElseSucceed(() => false)),
    fs
      .exists(path.join(environment.baseDir, "userdata", MIGRATION_MARKER_FILE))
      .pipe(Effect.orElseSucceed(() => false)),
  ]);
  return {
    supported: true,
    stockHome,
    appHome: environment.baseDir,
    hasStockData,
    alreadyMigrated,
  } satisfies DesktopT3ImportState;
});

/**
 * Stops the running local backend cleanly, imports stock T3 Code data into this home
 * (credentials straight to the OS keychain), and relaunches p0code.
 */
export const runT3ImportOnTheFly = Effect.fn("desktop.runT3ImportOnTheFly")(function* (input: {
  readonly keepEnvironmentId: boolean;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const stockHome = path.join(environment.homeDirectory, STOCK_T3_HOME_DIRECTORY_NAME);

  const preflight = yield* Effect.tryPromise({
    try: async () => {
      const keychain = await loadRequestedKeychain(
        path.join(environment.baseDir, "userdata", "secrets"),
        platform,
      );
      await migrateFromT3({
        from: stockHome,
        to: environment.baseDir,
        dryRun: true,
        force: true,
        keepEnvironmentId: input.keepEnvironmentId,
        isProcessAlive: () => false,
        keychain,
      });
      return keychain;
    },
    catch: (cause) => formatImportFailure(cause).message,
  }).pipe(Effect.result);

  if (preflight._tag === "Failure") {
    return { ok: false, error: preflight.failure } satisfies DesktopT3ImportRunResult;
  }

  const keychain = preflight.success;
  yield* Effect.gen(function* () {
    yield* Effect.yieldNow;
    yield* Ref.set(state.quitting, true);
    yield* shutdown.request;
    yield* shutdown.awaitComplete;
    const failure = yield* Effect.tryPromise({
      try: () =>
        migrateFromT3({
          from: stockHome,
          to: environment.baseDir,
          force: true,
          keepEnvironmentId: input.keepEnvironmentId,
          keychain,
        }),
      catch: formatImportFailure,
    }).pipe(Effect.match({ onFailure: (reason) => reason, onSuccess: () => undefined }));
    if (failure !== undefined) {
      yield* dialog.showErrorBox(
        m(msg("Could not import from T3 Code")),
        failure.retryWithCli
          ? m(
              msg(
                "{reason} Quit p0code and run `p0 migrate from-t3 --force` in a terminal to try again.",
              ),
              { reason: failure.message },
            )
          : failure.message,
      );
    }
    yield* electronApp.relaunch({});
    yield* electronApp.exit(0);
  }).pipe(Effect.forkDetach, Effect.asVoid);

  return { ok: true } satisfies DesktopT3ImportRunResult;
});
