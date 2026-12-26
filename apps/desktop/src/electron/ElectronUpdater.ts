// @effect-diagnostics nodeBuiltinImport:off -- Run the native package installer without blocking Electron.
// @effect-diagnostics globalTimers:off -- The RPM deadline bounds the wait without killing a package transaction.
import * as NodeChildProcess from "node:child_process";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { AppImageUpdater, autoUpdater, DebUpdater, RpmUpdater } from "electron-updater";
import * as Electron from "electron";
import { MacGitHubUpdater } from "../updates/MacGitHubUpdater.ts";

// `app` exists only in the Electron main process; reading it anywhere else throws under module mocks.
const macUpdater =
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This native adapter selects the running Electron platform before an Effect runtime exists.
  process.platform === "darwin" && process.versions.electron && Electron.app.isPackaged
    ? new MacGitHubUpdater("p0code/p0code")
    : null;
let useMacUpdater = macUpdater !== null;

type AutoUpdater = typeof autoUpdater;
type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

const relaunchWithoutInheritedDescriptors = (updater: AppImageUpdater) => {
  const spawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
    return spawnLog.call(
      this,
      "bash",
      ["-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],
      ...rest,
    );
  };
};

interface LinuxUpdaterInternals {
  readonly installerPath: string | null;
  readonly downloadedUpdateHelper: {
    readonly file: string | null;
    readonly downloadedFileInfo: unknown;
  } | null;
  quitAndInstallCalled: boolean;
  readonly app: { relaunch: () => void };
  readonly _logger: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
  hasCommand: (cmd: string) => boolean;
  detectPackageManager: <T extends string>(pms: Array<T>) => T;
  runCommandWithSudoIfNeeded: (commandWithArgs: Array<string>) => string;
  spawnSyncLog: (cmd: string, args?: Array<string>, env?: object) => string;
  sanitizeEnvPath: (envPath: string) => string;
  doInstall: (options: { readonly isForceRunAfter: boolean }) => boolean;
}

// DebUpdater runs pkexec/sudo and the installer through spawnSync, which freezes the main thread for the
// whole polkit prompt and install. This resolves the exact command it would run (sudo choice,
// quoting, PATH sanitizing) and runs it asynchronously instead.
const runWithSudoInBackground = (
  updater: LinuxUpdaterInternals,
  commandWithArgs: Array<string>,
) => {
  const spawnSyncLog = updater.spawnSyncLog;
  let resolved: { cmd: string; args: Array<string> } | undefined;
  updater.spawnSyncLog = function (cmd, args = [], env) {
    if (cmd === "command") return spawnSyncLog.call(this, cmd, args, env);
    resolved = { cmd, args };
    return "";
  };
  try {
    updater.runCommandWithSudoIfNeeded(commandWithArgs);
  } finally {
    delete (updater as Partial<LinuxUpdaterInternals>).spawnSyncLog;
  }
  const { cmd, args } = resolved!;
  updater._logger.info(`Executing: ${cmd} with args: ${args}`);
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(cmd, args, {
      env: { ...process.env, PATH: updater.sanitizeEnvPath(process.env.PATH ?? "") },
      shell: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (status) => {
      if (status === 0) return resolve();
      updater._logger.error(stderr);
      reject(new Error(`Command ${cmd} exited with code ${status}`));
    });
  });
};

// Use the already downloaded RPM without waiting for a repository refresh. Keep the
// package manager's signature and dependency checks, including for a local package.
const rpmInstallArgs = (updater: LinuxUpdaterInternals, file: string) => {
  switch (updater.detectPackageManager(["zypper", "dnf5", "dnf", "yum", "rpm"])) {
    case "dnf5":
      return ["/usr/bin/dnf5", "--disable-repo=*", "install", "-y", file];
    case "dnf":
      return ["/usr/bin/dnf", "--disablerepo=*", "install", "-y", file];
    case "yum":
      return ["/usr/bin/yum", "--disablerepo=*", "install", "-y", file];
    case "zypper":
      return ["/usr/bin/zypper", "--non-interactive", "--no-refresh", "install", file];
    case "rpm":
      return ["/usr/bin/rpm", "--upgrade", file];
    default:
      throw new Error("Unsupported RPM package manager. Install the release RPM manually.");
  }
};

const RPM_STILL_RUNNING =
  "The RPM installer is still running. Finish or dismiss the system prompt, then restart p0code to check the installed version.";
let activeRpmInstaller: NodeChildProcess.ChildProcess | undefined;

const installRpmInBackground = (updater: LinuxUpdaterInternals, file: string) => {
  if (activeRpmInstaller) throw new Error(RPM_STILL_RUNNING);
  if (!file.startsWith("/") || !file.endsWith(".rpm")) {
    throw new Error("Invalid RPM download path. Download the release RPM again.");
  }
  const args = rpmInstallArgs(updater, file);
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn("/usr/bin/pkexec", ["--disable-internal-agent", ...args], {
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
    });
    activeRpmInstaller = child;
    // If polkit or the package manager stalls, recover the app but never interrupt
    // a transaction, start a second one, or relaunch on a late success.
    const deadline = setTimeout(() => reject(new Error(RPM_STILL_RUNNING)), 5 * 60_000);
    const cleanup = () => {
      clearTimeout(deadline);
      if (activeRpmInstaller === child) activeRpmInstaller = undefined;
    };
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-2048);
    });
    child.once("error", (error) => {
      cleanup();
      reject(
        new Error(`Cannot run pkexec. Install polkit or update the RPM manually. ${error.message}`),
      );
    });
    // A package script can leave stderr open in a descendant after the installer exits.
    child.once("exit", (status, signal) => {
      cleanup();
      if (status === 0) return resolve();
      if (status === 126) {
        return reject(new Error("RPM update authorization was cancelled. Retry to authorize it."));
      }
      if (status === 127) {
        return reject(
          new Error(
            "RPM update authorization failed. Check your desktop's polkit agent and administrator permissions, or update the RPM manually.",
          ),
        );
      }
      const detail = stderr.trim().split(/\r?\n/).at(-1) ?? "";
      reject(
        new Error(
          `RPM update failed (${signal ?? status}). Open the release RPM in your software manager. ${detail}`,
        ),
      );
    });
  });
};

const installDebInBackground = async (updater: LinuxUpdaterInternals, installerPath: string) => {
  if (!updater.hasCommand("dpkg") && !updater.hasCommand("apt")) {
    throw new Error("Neither dpkg nor apt command found. Cannot install .deb package.");
  }
  // The upstream runner is synchronous, so handle dpkg's failure asynchronously below.
  let install: Array<string> | undefined;
  DebUpdater.installWithCommandRunner(
    updater.detectPackageManager(["dpkg", "apt"]),
    installerPath,
    (command) => {
      install = command;
    },
    updater._logger,
  );
  if (!install) throw new Error("No package install command provided");
  try {
    await runWithSudoInBackground(updater, install);
  } catch (error) {
    if (install[0] !== "dpkg") throw error;
    updater._logger.warn(String(error instanceof Error ? error.message : error));
    updater._logger.warn(
      "dpkg installation failed, trying to fix broken dependencies with apt-get",
    );
    await runWithSudoInBackground(updater, ["apt-get", "install", "-f", "-y"]);
  }
};

const installLinuxPackageInBackground = async (
  packageUpdater: DebUpdater | RpmUpdater,
  isSilent: boolean,
  isForceRunAfter: boolean,
) => {
  const updater = packageUpdater as unknown as LinuxUpdaterInternals;
  if (updater.quitAndInstallCalled) return;
  // LinuxUpdater.installerPath is shell-escaped. pkexec takes the raw path as one argument.
  const download = updater.downloadedUpdateHelper;
  const installerPath =
    packageUpdater instanceof RpmUpdater ? download?.file : updater.installerPath;
  if (installerPath == null || download?.downloadedFileInfo == null) {
    throw new Error("No update filepath provided, can't quit and install");
  }
  updater.quitAndInstallCalled = true;
  try {
    if (packageUpdater instanceof RpmUpdater) await installRpmInBackground(updater, installerPath);
    else await installDebInBackground(updater, installerPath);
  } finally {
    updater.quitAndInstallCalled = false;
  }
  // The package is installed; let electron-updater's own quitAndInstall relaunch and quit.
  updater.doInstall = function ({ isForceRunAfter }) {
    if (isForceRunAfter) this.app.relaunch();
    return true;
  };
  try {
    packageUpdater.quitAndInstall(isSilent, isForceRunAfter);
  } finally {
    delete (updater as Partial<LinuxUpdaterInternals>).doInstall;
  }
};

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to check for updates on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to download the update on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    channel: Schema.NullOr(Schema.String),
    isSilent: Schema.Boolean,
    isForceRunAfter: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to quit and install the update on channel ${this.channel ?? "default"} (silent: ${this.isSilent}, force run after: ${this.isForceRunAfter}).`;
  }
}

export const ElectronUpdaterError = Schema.Union([
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
]);
export type ElectronUpdaterError = typeof ElectronUpdaterError.Type;

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronUpdater") {}

/** @public */
export const make = ElectronUpdater.of({
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(function (options) {
    return Effect.suspend(() => {
      if (
        typeof options !== "string" &&
        "provider" in options &&
        options.provider === "github" &&
        "owner" in options &&
        "repo" in options &&
        typeof options.owner === "string" &&
        typeof options.repo === "string" &&
        macUpdater
      ) {
        macUpdater.setRepository(options.owner, options.repo);
        useMacUpdater = true;
      } else {
        useMacUpdater = false;
        autoUpdater.setFeedURL(options);
      }
      return Effect.void;
    });
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoDownload = value;
      return Effect.void;
    });
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoInstallOnAppQuit = value;
      return Effect.void;
    });
  }),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function (channel) {
    return Effect.suspend(() => {
      autoUpdater.channel = channel;
      if (macUpdater) macUpdater.channel = channel;
      return Effect.void;
    });
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowPrerelease = value;
      return Effect.void;
    });
  }),
  allowDowngrade: Effect.sync(() => autoUpdater.allowDowngrade),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowDowngrade = value;
      if (macUpdater) macUpdater.allowDowngrade = value;
      return Effect.void;
    });
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.fullChangelog = value;
      return Effect.void;
    });
  }),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    function (value) {
      return Effect.suspend(() => {
        autoUpdater.disableDifferentialDownload = value;
        return Effect.void;
      });
    },
  ),
  checkForUpdates: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    return Effect.tryPromise({
      try: async () => {
        if (useMacUpdater) await macUpdater!.checkForUpdates();
        else await autoUpdater.checkForUpdates();
      },
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
    }).pipe(Effect.asVoid);
  }),
  downloadUpdate: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    return Effect.tryPromise({
      try: async () => {
        if (useMacUpdater) await macUpdater!.downloadUpdate();
        else await autoUpdater.downloadUpdate();
      },
      catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel, cause }),
    }).pipe(Effect.asVoid);
  }),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(function ({
    isSilent,
    isForceRunAfter,
  }) {
    return Effect.suspend(() => {
      const channel = autoUpdater.channel;
      if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);
      return Effect.tryPromise({
        try: async () => {
          if (useMacUpdater) await macUpdater!.quitAndInstall();
          else if (autoUpdater instanceof DebUpdater || autoUpdater instanceof RpmUpdater) {
            await installLinuxPackageInBackground(autoUpdater, isSilent, isForceRunAfter);
          } else autoUpdater.quitAndInstall(isSilent, isForceRunAfter);
        },
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function (eventName, listener) {
    const eventTarget = (useMacUpdater ? macUpdater! : autoUpdater) as unknown as {
      on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
    };
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    return Effect.acquireRelease(
      Effect.sync(() => {
        eventTarget.on(eventName, untypedListener);
      }),
      () =>
        Effect.sync(() => {
          eventTarget.removeListener(eventName, untypedListener);
        }),
    ).pipe(Effect.asVoid);
  }),
});

export const layer = Layer.succeed(ElectronUpdater, make);
