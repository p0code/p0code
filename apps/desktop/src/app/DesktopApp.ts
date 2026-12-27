import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as NetService from "@t3tools/shared/Net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { msg } from "gt-i18n";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopBackendService from "../backend/DesktopBackendService.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import { m } from "../i18n/messages.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as DesktopRemoteUpdates from "../updates/DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopTray from "../window/DesktopTray.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopConnectionCatalogStore from "./DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopGuestLinks from "./DesktopGuestLinks.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandler.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";
import { offerT3Import } from "./DesktopT3Import.ts";

const DEFAULT_DESKTOP_BACKEND_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;

const LinuxDesktopSessionConfig = Config.all({
  current: Config.String("XDG_CURRENT_DESKTOP").pipe(Config.option),
  session: Config.String("XDG_SESSION_DESKTOP").pipe(Config.option),
});

const makeDesktopRunId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((value) => value.replaceAll("-", "").slice(0, 12)),
);

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {
    startPort: Schema.Int,
    maxPort: Schema.Int,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

export class DesktopDevelopmentBackendPortRequiredError extends Schema.TaggedError<DesktopDevelopmentBackendPortRequiredError>()(
  "DesktopDevelopmentBackendPortRequiredError",
  {},
) {
  override get message(): string {
    return "T3CODE_PORT is required in desktop development.";
  }
}

const { logInfo: logBootstrapInfo, logWarning: logBootstrapWarning } =
  DesktopObservability.makeComponentLogger("desktop-bootstrap");

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");

const resolveDesktopBackendPort = Effect.fn("resolveDesktopBackendPort")(function* (
  configuredPort: Option.Option<number>,
) {
  if (Option.isSome(configuredPort)) {
    return {
      port: configuredPort.value,
      selectedByScan: false,
    } as const;
  }

  const net = yield* NetService.NetService;
  for (let port = DEFAULT_DESKTOP_BACKEND_PORT; port <= MAX_TCP_PORT; port += 1) {
    let availableOnEveryHost = true;

    for (const host of DESKTOP_BACKEND_PORT_PROBE_HOSTS) {
      if (!(yield* net.canListenOnHost(port, host))) {
        availableOnEveryHost = false;
        break;
      }
    }

    if (availableOnEveryHost) {
      return {
        port,
        selectedByScan: true,
      } as const;
    }
  }

  return yield* new DesktopBackendPortUnavailableError({
    startPort: DEFAULT_DESKTOP_BACKEND_PORT,
    maxPort: MAX_TCP_PORT,
    hosts: DESKTOP_BACKEND_PORT_PROBE_HOSTS,
  });
});

const handleFatalStartupError = Effect.fn("desktop.startup.handleFatalStartupError")(function* (
  stage: string,
  error: unknown,
): Effect.fn.Return<
  void,
  never,
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog
> {
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const message = error instanceof Error ? error.message : String(error);
  const detail =
    error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
  yield* logStartupError("fatal startup error", {
    stage,
    message,
    ...(detail.length > 0 ? { detail } : {}),
  });
  const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
  if (!wasQuitting) {
    yield* electronDialog.showErrorBox(
      m(msg("p0code failed to start")),
      `Stage: ${stage}\n${message}${detail}`,
    );
  }
  yield* shutdown.request;
  yield* electronApp.quit;
});

const fatalStartupCause = <E>(stage: string, cause: Cause.Cause<E>) =>
  handleFatalStartupError(stage, Cause.pretty(cause)).pipe(Effect.andThen(Effect.failCause(cause)));

/** A recovered catalog must never look like a fresh install, and must say where its file went. */
const showCatalogRecoveryNotice = Effect.fn("desktop.app.showCatalogRecoveryNotice")(function* (
  recovery: DesktopConnectionCatalogStore.DesktopConnectionCatalogRecovery,
  reattached: boolean,
) {
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const reconnect = reattached
    ? m(msg("This machine was reconnected automatically."))
    : m(
        msg(
          "Reconnect this machine from Settings > Connections once its local service is running.",
        ),
      );
  const detail = m(
    msg`This usually happens when the app's signature changed between versions, so macOS refuses to decrypt the saved connection list. The unreadable file was kept at ${{ keptPath: recovery.keptPath }}. Pairing or remote environments may need to be added again. ${{ reconnect }}`,
  );
  yield* electronDialog
    .showMessageBox({
      type: "warning",
      title: m(msg("Saved connections couldn't be read")),
      message: m(
        msg(
          "p0code couldn't read your saved connection list, so it started with a fresh one. Your projects and threads are untouched.",
        ),
      ),
      detail,
      buttons: [m(msg("OK"))],
      defaultId: 0,
      noLink: true,
    })
    .pipe(
      Effect.catch((error) =>
        logBootstrapWarning("failed to show the connection catalog recovery notice", {
          error: error.message,
        }),
      ),
    );
  yield* logBootstrapWarning("saved connections could not be read; started from a fresh catalog", {
    reason: recovery.reason,
    keptPath: recovery.keptPath,
    reattached,
  });
});

const stopAllPoolInstances = Effect.fn("desktop.app.stopAllPoolInstances")(
  function* (): Effect.fn.Return<void, never, DesktopBackendPool.DesktopBackendPool> {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const instances = yield* pool.list;
    yield* Effect.forEach(
      instances,
      (instance) => instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
      { concurrency: "unbounded" },
    );
  },
);

// Spawns the local backend as soon as the protocol, IPC, and legacy storage that every window needs exist.
/**
 * The server reads T3CODE_FEATURE_FLAGS once at start, from the value cached at the last
 * discovery. When the login shell now sets different flags, restart it so they apply.
 */
const restartOnFeatureFlagChange = Effect.fn("desktop.restartOnFeatureFlagChange")(function* (
  backend: DesktopBackendManager.DesktopBackendInstance,
) {
  const state = yield* DesktopState.DesktopState;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  let startedWith = (yield* HostProcess.Environment).T3CODE_FEATURE_FLAGS;
  yield* shellEnvironment.updates.pipe(
    Stream.filter((snapshot) => snapshot.discovered),
    Stream.runForEach(
      Effect.fnUntraced(function* (snapshot) {
        const flags = snapshot.environment.T3CODE_FEATURE_FLAGS ?? undefined;
        if (flags === startedWith || (yield* Ref.get(state.quitting))) return;
        startedWith = flags;
        yield* logBootstrapInfo("restarting backend for changed T3CODE_FEATURE_FLAGS");
        yield* backend.stop();
        yield* backend.start;
      }),
    ),
  );
});

const startLocalBackend = Effect.gen(function* () {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* logBootstrapInfo("bootstrap start");

  const settings = yield* desktopSettings.get;
  const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
  const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
  yield* electronProtocol.registerDesktopProtocol({
    custom: frontend.current,
    scheme: ElectronProtocol.getDesktopScheme(environment.isDevelopment),
    ...(environment.isDevelopment
      ? { targetOrigin: Option.getOrThrow(environment.devServerUrl) }
      : { assetDirectory: environment.clientAssetsDir }),
  });
  yield* installDesktopIpcHandlers();
  yield* logBootstrapInfo("bootstrap ipc handlers registered");
  // Before any window: the preload merges these items before the app reads storage.
  yield* (yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage).load(
    yield* (yield* DesktopAppIdentity.DesktopAppIdentity).resolveUserDataPath,
  );

  const backendService = yield* DesktopBackendService.DesktopBackendService;
  // Read the catalog before the renderer does, so an unreadable one is explained and replaced
  // once, and a running local service is chosen before the first window paints an empty list.
  const catalogStore = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
  yield* catalogStore.get.pipe(
    Effect.catch((error) =>
      logBootstrapWarning("failed to read the connection catalog during startup", {
        error: error.message,
      }),
    ),
  );
  const catalogRecovery = yield* catalogStore.recovery;
  if (Option.isSome(catalogRecovery)) {
    const reattached = settings.localEnvironmentEnabled
      ? yield* backendService.reattachLocalEnvironment
      : false;
    yield* showCatalogRecoveryNotice(catalogRecovery.value, reattached);
  }

  if (!settings.localEnvironmentEnabled) {
    yield* logBootstrapInfo("bootstrap skipping local environment (disabled in settings)");
    return false;
  }

  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  if (yield* offerT3Import()) return false;
  // Before any window: a backend the app can't use would only show a dead-end error. Nothing
  // falls back silently; the user retries or picks the deprecated Node backend for this launch.
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  if ((yield* backendService.resolveEffectiveMode) === "local-service") {
    // p0d's Node sidecar inherits this process's environment, so it needs the login-shell PATH
    // and the exposure settings before p0d starts.
    yield* (yield* DesktopShellEnvironment.DesktopShellEnvironment).installIntoProcess;
    yield* serverExposure.configureFromSettings({
      port: Option.getOrElse(environment.configuredBackendPort, () => DEFAULT_DESKTOP_BACKEND_PORT),
    });
  }
  let selectedBackend = yield* backendService.prepareSelectedBackend;
  while (selectedBackend.failure !== null) {
    const choice = yield* electronDialog
      .showMessageBox({
        type: "error",
        title: m(msg("p0code's backend couldn't start")),
        message:
          selectedBackend.mode === "local-service"
            ? m(msg("p0d, the p0code backend, couldn't start."))
            : m(msg("p0code couldn't start the backend you selected.")),
        detail: m(
          msg`${{ reason: selectedBackend.failure }}

Retry, or run the deprecated Node backend until you quit. Your saved choice stays the same.`,
        ),
        buttons: [m(msg("Retry")), m(msg("Use legacy Node backend this once")), m(msg("Quit"))],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      })
      .pipe(
        Effect.catch((error) =>
          logBootstrapWarning("failed to show the backend failure notice", {
            error: error.message,
          }).pipe(Effect.as({ response: 2 })),
        ),
      );
    if (choice.response === 0) {
      selectedBackend = yield* backendService.prepareSelectedBackend;
      continue;
    }
    if (choice.response === 2) {
      yield* (yield* ElectronApp.ElectronApp).quit;
      return false;
    }
    yield* backendService.useLegacyBackendForThisLaunch;
    selectedBackend = { mode: "embedded", failure: null };
  }
  const effectiveBackendMode = selectedBackend.mode;
  const isExternalMode = DesktopBackendService.isExternalBackendMode(effectiveBackendMode);

  if (
    !isExternalMode &&
    environment.isDevelopment &&
    Option.isNone(environment.configuredBackendPort)
  ) {
    return yield* new DesktopDevelopmentBackendPortRequiredError();
  }
  if (!isExternalMode) {
    yield* DesktopBackendPool.recoverLocalBackend;
    // A service left from background-service mode holds the home the in-app backend needs.
    yield* backendService.stopOwnNodeService.pipe(
      Effect.catch((error) =>
        logBootstrapWarning("failed to stop the background service", { error: error.message }),
      ),
    );
    // A backend started while another server holds this home's lock can only exit with code 78.
    if (
      !(settings.wslOnly && settings.wslBackendEnabled) &&
      !(yield* DesktopHomeOwner.awaitHomeAvailable())
    ) {
      const owner = yield* DesktopHomeOwner.readLiveHomeOwner();
      yield* logBootstrapWarning("bootstrap found another server owning the T3 home", {
        owner: Option.getOrNull(owner),
      });
      yield* (yield* ElectronDialog.ElectronDialog).showErrorBox(
        m(msg("This T3 home is unavailable")),
        DesktopHomeOwner.homeOwnedMessage(owner),
      );
      yield* (yield* ElectronApp.ElectronApp).quit;
      return false;
    }
  }

  if (effectiveBackendMode === "embedded") {
    const backendPortSelection = yield* resolveDesktopBackendPort(
      environment.configuredBackendPort,
    );
    const backendPort = backendPortSelection.port;
    yield* logBootstrapInfo(
      backendPortSelection.selectedByScan
        ? "selected backend port via sequential scan"
        : "using configured backend port",
      {
        port: backendPort,
        ...(backendPortSelection.selectedByScan ? { startPort: DEFAULT_DESKTOP_BACKEND_PORT } : {}),
      },
    );

    if (settings.serverExposureMode !== environment.defaultDesktopSettings.serverExposureMode) {
      yield* logBootstrapInfo("bootstrap restoring persisted server exposure mode", {
        mode: settings.serverExposureMode,
      });
    }
    const serverExposureState = yield* serverExposure.configureFromSettings({ port: backendPort });
    const backendConfig = yield* serverExposure.backendConfig;
    yield* logBootstrapInfo("bootstrap resolved backend endpoint", {
      baseUrl: backendConfig.httpBaseUrl.href,
    });
    if (serverExposureState.endpointUrl) {
      yield* logBootstrapInfo("bootstrap enabled network access", {
        endpointUrl: serverExposureState.endpointUrl,
      });
    } else if (
      settings.serverExposureMode === "network-accessible" &&
      serverExposureState.mode === "local-only"
    ) {
      yield* logBootstrapWarning(
        "bootstrap fell back to local-only because no advertised network host was available",
      );
    }
  } else if (effectiveBackendMode === "local-service") {
    yield* logBootstrapInfo("bootstrap using p0d");
  } else {
    yield* logBootstrapInfo("bootstrap using remote backend mode", {
      remoteUrl: settings.backendRemoteUrl ?? null,
    });
  }

  if (yield* Ref.get(state.quitting)) {
    return false;
  }
  if (
    effectiveBackendMode === "embedded" &&
    settings.wslOnly === true &&
    settings.wslBackendEnabled === true
  ) {
    yield* desktopWindow.showConnectingSplash;
  }
  yield* primaryBackend.start;
  yield* logBootstrapInfo("bootstrap backend start requested");
  if (!isExternalMode) {
    yield* Effect.forkScoped(restartOnFeatureFlagChange(primaryBackend));
  }
  // The renderer asks for this token first; minting it at readiness saves a round trip.
  yield* Effect.forkScoped(
    (yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth).getBearerToken.pipe(
      Effect.ignore,
    ),
  );
  return true;
}).pipe(Effect.withSpan("desktop.startLocalBackend"));

const bootstrap = Effect.fn("desktop.bootstrap")(function* (backendStarted: boolean) {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
  const tray = yield* DesktopTray.DesktopTray;
  const appActivation = yield* DesktopAppActivation.DesktopAppActivation;
  const settings = yield* desktopSettings.get;
  if (settings.localEnvironmentEnabled && (!backendStarted || (yield* Ref.get(state.quitting)))) {
    return;
  }

  // Register capture shortcuts and tray concurrently so window creation does not wait on OS APIs.
  const snapShotInitFiber = yield* Effect.forkScoped(snapShot.initialize, {
    startImmediately: true,
  });
  const startAppActivation = Fiber.join(snapShotInitFiber).pipe(
    Effect.andThen(appActivation.start),
    Effect.tap(() => logBootstrapInfo("desktop app control socket ready")),
    Effect.catch((error) => logStartupError("desktop app control socket unavailable", { error })),
  );
  yield* Effect.forkScoped(tray.initialize, {
    startImmediately: true,
  });
  // Only the user's own login shell PATH shows every p0 a new terminal runs; a fresh install has
  // no cached one. Without it, the command is left to Settings.
  const installCli = (yield* DesktopCliCommand.DesktopCliCommand).installOnFirstLaunch;
  yield* Effect.forkScoped(
    (yield* DesktopShellEnvironment.DesktopShellEnvironment).awaitUserShellDiscovery.pipe(
      Effect.flatMap((found) =>
        found || environment.platform === "win32"
          ? installCli
          : logBootstrapInfo("skipped installing the p0 command without the shell PATH"),
      ),
    ),
  );

  if (!settings.localEnvironmentEnabled) {
    // The backend config refreshes the launcher when the local environment runs; an update may move the app.
    yield* DesktopCliShim.install;
    if (!(yield* Ref.get(state.quitting))) {
      yield* desktopWindow.createMainIfBackendReady;
    }
    // `p0 <dir>` still reaches the renderer, which opens it on this machine's connected service.
    yield* startAppActivation;
    return;
  }

  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const config = yield* primaryBackend.currentConfig;
  const isExternalMode =
    Option.isSome(config) &&
    DesktopBackendService.isExternalBackendMode(config.value.backendMode ?? "embedded");
  if (
    !environment.isDevelopment &&
    (isExternalMode || (Option.isSome(config) && Option.isNone(config.value.preflightFailure)))
  ) {
    yield* desktopWindow.ensureMain;
  }
  yield* startAppActivation;
  yield* Effect.forkScoped((yield* DesktopWslBackend.DesktopWslBackend).reconcile);
});

const startup = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const electronApp = yield* ElectronApp.ElectronApp;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const linuxUrlHandler = yield* DesktopLinuxUrlHandler.DesktopLinuxUrlHandler;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const preReadyElectronOptions = yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;

  yield* shellEnvironment.installIntoProcess;
  const hasCommandLinePasswordStore =
    preReadyElectronOptions.linuxPasswordStoreCommandLine !== null;
  const linuxElectronOptions =
    environment.platform === "linux" && !hasCommandLinePasswordStore
      ? DesktopPreReadyPlatform.resolveEarlyLinuxElectronOptionsFromProcess(
          yield* HostProcess.HomeDirectory,
        )
      : preReadyElectronOptions.linux;
  if (linuxElectronOptions !== null && !hasCommandLinePasswordStore) {
    if (
      linuxElectronOptions.passwordStore !== null ||
      preReadyElectronOptions.linux?.passwordStore !== null
    ) {
      yield* electronApp.removeCommandLineSwitch("password-store");
    }
    if (linuxElectronOptions.passwordStore !== null) {
      yield* electronApp.appendCommandLineSwitch(
        "password-store",
        linuxElectronOptions.passwordStore,
      );
    }
  }
  const userDataPath = yield* appIdentity.resolveUserDataPath;
  yield* electronApp.setPath("userData", userDataPath);
  yield* logStartupInfo("runtime logging configured", { logDir: environment.logDir });
  yield* desktopSettings.load;

  if (linuxElectronOptions !== null) {
    const xdgDesktop = yield* LinuxDesktopSessionConfig;
    yield* logStartupInfo("linux password store configured", {
      passwordStore: hasCommandLinePasswordStore
        ? "command-line"
        : (linuxElectronOptions.passwordStore ?? "electron-default"),
      xdgCurrentDesktop: Option.getOrNull(xdgDesktop.current),
      xdgSessionDesktop: Option.getOrNull(xdgDesktop.session),
    });
  }

  yield* appIdentity.configure;
  yield* lifecycle.register;

  yield* electronApp.whenReady.pipe(
    Effect.withSpan("desktop.electron.whenReady"),
    Effect.catchCause((cause) => fatalStartupCause("whenReady", cause)),
  );
  yield* logStartupInfo("app ready");
  if (environment.platform === "win32" && environment.isPackaged) {
    yield* electronApp.setAsDefaultProtocolClient(
      ElectronProtocol.getDesktopScheme(environment.isDevelopment),
    );
  }
  if (environment.platform === "linux") {
    const selectedBackend = yield* safeStorage.selectedStorageBackend;
    yield* logStartupInfo("safe storage ready", {
      backend: Option.getOrElse(selectedBackend, () => "unknown"),
    });
  }
  yield* appIdentity.configure;
  // Sets canInstallUpdates, which the backend bootstrap payload reads.
  yield* updates.configure;
  yield* DesktopRemoteUpdates.listen;
  yield* DesktopStartupRecovery.listen;
  // Resolve the saved frontend alongside the backend so the first window usually loads it.
  const frontendStarted = yield* Effect.forkScoped(
    (yield* DesktopCustomFrontend.DesktopCustomFrontend).start,
    { startImmediately: true },
  );
  const backendStarted = yield* startLocalBackend.pipe(
    Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)),
  );
  yield* previewPasskeys.configure;
  yield* Fiber.join(frontendStarted);
  yield* applicationMenu.configure;
  // Portal identity is prepared pre-ready; MIME helpers must not gate the backend or window.
  yield* linuxUrlHandler.register.pipe(Effect.forkScoped);
  yield* bootstrap(backendStarted).pipe(
    Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)),
  );
}).pipe(Effect.withSpan("desktop.startup"));

const scopedProgram = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeDesktopRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ scope: "desktop", runId });

    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;

    yield* Effect.addFinalizer(() =>
      // Quit can outrun layer finalizers; stop pooled backends here so they receive SIGTERM before OS teardown.
      stopAllPoolInstances().pipe(
        Effect.ensuring(rendererHistory.shutdown),
        Effect.ensuring(shutdown.markComplete),
        Effect.withSpan("desktop.app.shutdown"),
      ),
    );

    yield* startup;
    yield* DesktopGuestLinks.listen;
    yield* shutdown.awaitRequest;
  }),
);

export const program = scopedProgram.pipe(Effect.withSpan("desktop.app"));
