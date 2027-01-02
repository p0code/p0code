import { instaboxPlugin, readInstaBoxConfig } from "./instabox/plugin.ts";
import {
  HttpQuotaAccount,
  type PluginInfo,
  type PluginInvokeInput,
  type PluginManifest,
  PluginOperationError,
  type PluginSetEnabledInput,
  type PluginSettings,
  type PluginsSnapshot,
  pluginHttpRoutePath,
} from "@t3tools/contracts";
import {
  type Plugin,
  PluginContext,
  PluginError,
  type PluginRouteHandler,
  type PluginServices,
  type StartedDeployProvider,
  type StartedPlugin,
} from "@t3tools/plugin-api";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { isBuiltinDeployProviderId } from "../deploy/BuiltinDeployProviders.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { FailedInstallation } from "./loader.ts";
import { readTestVmConfig, testVmPlugin } from "./testVm.ts";

/** How a running plugin reaches the server; the live binding lives in `bindings.ts`. */
export class PluginHostBindings extends Context.Service<
  PluginHostBindings,
  {
    readonly contextFor: (
      manifest: PluginManifest,
      reportStatus: (message: string | null) => Effect.Effect<void>,
    ) => Effect.Effect<PluginContext["Service"]>;
    /** Ends the sessions and pairing links a plugin minted. */
    readonly revokeIssued: (pluginId: string) => Effect.Effect<void>;
    readonly migrateLegacyData: (
      settings: ServerSettings.ServerSettingsService["Service"],
    ) => Effect.Effect<void>;
    readonly platform: Context.Context<Exclude<PluginServices, PluginContext>>;
  }
>()("p0/plugins/PluginHost/PluginHostBindings") {}

export class BundledPlugins extends Context.Service<
  BundledPlugins,
  {
    /** Bundled plugins plus the installed ones the loader loaded. */
    readonly plugins: ReadonlyArray<Plugin>;
    /** Installed plugins that did not load; shown failed in the snapshot, never run. */
    readonly failures: ReadonlyArray<FailedInstallation>;
  }
>()("p0/plugins/PluginHost/BundledPlugins") {}

/**
 * Late-bound reader for active plugin instructions so orchestration layers built before
 * `PluginHost` can still query running plugins on every turn without a layer cycle.
 */
export class PluginAgentInstructions extends Context.Service<
  PluginAgentInstructions,
  {
    readonly read: Effect.Effect<ReadonlyArray<string>>;
    readonly attach: (read: Effect.Effect<ReadonlyArray<string>>) => Effect.Effect<void>;
  }
>()("p0/plugins/PluginHost/PluginAgentInstructions") {}

export const layerAgentInstructions = Layer.effect(
  PluginAgentInstructions,
  Effect.gen(function* () {
    const reader = yield* Ref.make<Effect.Effect<ReadonlyArray<string>>>(Effect.succeed([]));
    return PluginAgentInstructions.of({
      read: Effect.flatten(Ref.get(reader)),
      attach: Effect.fn("PluginAgentInstructions.attach")(function* (next) {
        yield* Ref.set(reader, next);
      }),
    });
  }),
);

export interface PluginUsageLimitSource {
  readonly pluginId: string;
  readonly label: string;
  /** Decoded at the host boundary; fails with the plugin's own message. */
  readonly read: Effect.Effect<ReadonlyArray<HttpQuotaAccount>, { readonly message: string }>;
}

/**
 * Late-bound reader for running plugins' usage limit sources, so `UsageLimitSources` (built far
 * below `PluginHost`) can list them without a layer cycle. `changes` fires on every plugin change.
 */
export class PluginUsageLimitSources extends Context.Service<
  PluginUsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<PluginUsageLimitSource>>;
    readonly changes: Stream.Stream<void>;
    readonly attach: (
      current: Effect.Effect<ReadonlyArray<PluginUsageLimitSource>>,
    ) => Effect.Effect<void>;
    readonly notify: Effect.Effect<void>;
  }
>()("p0/plugins/PluginHost/PluginUsageLimitSources") {}

export const layerUsageLimitSources = Layer.effect(
  PluginUsageLimitSources,
  Effect.gen(function* () {
    const reader = yield* Ref.make<Effect.Effect<ReadonlyArray<PluginUsageLimitSource>>>(
      Effect.succeed([]),
    );
    const pubsub = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
    return PluginUsageLimitSources.of({
      current: Effect.flatten(Ref.get(reader)),
      changes: Stream.fromPubSub(pubsub),
      attach: Effect.fn("PluginUsageLimitSources.attach")(function* (next) {
        yield* Ref.set(reader, next);
      }),
      notify: PubSub.publish(pubsub, undefined).pipe(Effect.asVoid),
    });
  }),
);

const decodeQuotaAccounts = Schema.decodeUnknownEffect(Schema.Array(HttpQuotaAccount));

export class PluginHost extends Context.Service<
  PluginHost,
  {
    readonly changes: Stream.Stream<PluginsSnapshot>;
    readonly snapshot: Effect.Effect<PluginsSnapshot>;
    readonly replace: (id: string, plugin: Plugin | null) => Effect.Effect<void>;
    readonly setEnabled: (
      input: PluginSetEnabledInput,
    ) => Effect.Effect<PluginsSnapshot, PluginOperationError>;
    readonly invoke: (input: PluginInvokeInput) => Effect.Effect<unknown, PluginOperationError>;
    /** The handler a running plugin serves at `path`, if any. */
    readonly route: (path: string, pluginId?: string) => Effect.Effect<PluginRouteHandler | null>;
    /** Instruction blocks from running plugins that declared `agent:instructions`. */
    readonly agentInstructions: Effect.Effect<ReadonlyArray<string>>;
    /** Every loaded plugin declaring `deploy:provider`, with its provider while it runs. */
    readonly deployProviders: Effect.Effect<ReadonlyArray<DeployProviderEntry>>;
  }
>()("p0/plugins/PluginHost") {}

export interface DeployProviderEntry {
  readonly manifest: PluginManifest;
  readonly provider: StartedDeployProvider | null;
}

const START_TIMEOUT = "30 seconds";
const STOP_TIMEOUT = "15 seconds";

interface Running {
  readonly plugin: Plugin;
  readonly scope: Scope.Closeable;
  readonly started: StartedPlugin;
}

const isEnabled = (settings: PluginSettings, id: string) =>
  Object.hasOwn(settings, id) && settings[id]?.enabled === true;

const failureMessage = (cause: Cause.Cause<{ readonly message: string }>) => {
  const failure = cause.reasons.find(Cause.isFailReason);
  // Plugin code is untyped at run time, so a failure may carry no message at all.
  const message: unknown = failure?.error?.message;
  return typeof message === "string" ? message : "The plugin stopped unexpectedly.";
};

const make = Effect.gen(function* () {
  const hosted = yield* BundledPlugins;
  const plugins: Array<Plugin> = [];
  for (const plugin of hosted.plugins) {
    if (isBuiltinDeployProviderId(plugin.manifest.id)) {
      yield* Effect.logWarning(
        `Refusing plugin "${plugin.manifest.id}" in PluginHost: it is reserved by a built-in deploy provider.`,
      );
      continue;
    }
    plugins.push(plugin);
  }
  const bindings = yield* PluginHostBindings;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const platform = bindings.platform;
  const lock = yield* Semaphore.make(1);
  // Separate from the lifecycle lock because plugins may issue links while starting.
  const issuance = yield* Semaphore.make(1);
  const running = new Map<string, Running>();
  const infos = new Map<string, PluginInfo>(
    plugins.map((plugin) => [
      plugin.manifest.id,
      {
        manifest: plugin.manifest,
        origin: plugin.origin ?? "bundled",
        enabled: false,
        state: "disabled",
        message: null,
      },
    ]),
  );
  // A broken install is not runnable, but it stays visible with why it failed.
  for (const failure of hosted.failures) {
    if (isBuiltinDeployProviderId(failure.manifest.id)) continue;
    infos.set(failure.manifest.id, {
      manifest: failure.manifest,
      origin: "installed",
      enabled: false,
      state: "failed",
      message: failure.message,
    });
  }
  const snapshotRef = yield* SubscriptionRef.make<PluginsSnapshot>({
    plugins: [...infos.values()],
  });
  const publish = Effect.suspend(() =>
    SubscriptionRef.set(snapshotRef, { plugins: [...infos.values()] }),
  );
  const updateInfo = (id: string, update: Partial<PluginInfo>) =>
    Effect.suspend(() => {
      const current = infos.get(id);
      if (current === undefined) return Effect.void;
      infos.set(id, { ...current, ...update });
      return publish;
    });

  const start = Effect.fn("PluginHost.start")(function* (plugin: Plugin) {
    const id = plugin.manifest.id;
    yield* updateInfo(id, { enabled: true, state: "starting", message: null });
    if (
      plugin.manifest.httpRoutes.length > 0 &&
      !plugin.manifest.capabilities.includes("http:routes")
    ) {
      return yield* updateInfo(id, {
        state: "failed",
        message: "Plugin routes require the http:routes capability.",
      });
    }
    const scope = yield* Scope.make();
    const context = yield* bindings.contextFor(plugin.manifest, (message) =>
      Effect.suspend(() =>
        running.has(id) || infos.get(id)?.state === "starting"
          ? updateInfo(id, { message })
          : Effect.void,
      ),
    );
    let starting = true;
    const exit = yield* plugin.start.pipe(
      // Innermost, so the plugin's finalizers land in its own scope and not one `platform` carries.
      Scope.provide(scope),
      Effect.provideService(PluginContext, {
        ...context,
        deviceAccess: {
          ...context.deviceAccess,
          // A request still in flight when the plugin stops must not mint access after the revoke.
          issueCredential: (input) =>
            issuance.withPermits(1)(
              Effect.suspend(() =>
                running.get(id)?.scope === scope || starting
                  ? context.deviceAccess.issueCredential(input)
                  : Effect.fail(new PluginError({ message: "The plugin is not running." })),
              ),
            ),
        },
      }),
      Effect.provideContext(platform),
      Effect.timeoutOrElse({
        duration: START_TIMEOUT,
        orElse: () => Effect.die(new Error("The plugin did not start in time.")),
      }),
      Effect.exit,
    );
    starting = false;
    if (Exit.isFailure(exit)) {
      yield* issuance.withPermits(1)(bindings.revokeIssued(id));
      yield* Scope.close(scope, exit).pipe(Effect.timeout(STOP_TIMEOUT), Effect.ignore);
      yield* Effect.logWarning("Plugin failed to start", { plugin: id, cause: exit.cause });
      return yield* updateInfo(id, { state: "failed", message: failureMessage(exit.cause) });
    }
    running.set(id, { plugin, scope, started: exit.value });
    yield* updateInfo(id, { state: "running" });
  });

  const stop = Effect.fn("PluginHost.stop")(function* (plugin: Plugin) {
    const id = plugin.manifest.id;
    const current = running.get(id);
    running.delete(id);
    if (current !== undefined) {
      yield* Scope.close(current.scope, Exit.void).pipe(
        Effect.timeout(STOP_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logWarning("Plugin did not stop cleanly", { plugin: id, cause }),
        ),
      );
    }
    // Sessions outlive the plugin's scope, and the version that issued them may not be the one
    // loaded now, so the host always ends them and never goes by this manifest.
    yield* issuance.withPermits(1)(bindings.revokeIssued(id));
    yield* updateInfo(id, { enabled: false, state: "disabled", message: null });
  });

  const reconcileUnlocked = (settings: PluginSettings) =>
    Effect.forEach(
      plugins,
      (plugin) => {
        const wanted = isEnabled(settings, plugin.manifest.id);
        const isRunning = running.has(plugin.manifest.id);
        const failed = infos.get(plugin.manifest.id)?.state === "failed";
        if (wanted && !isRunning && !failed) return start(plugin);
        if (!wanted && (isRunning || failed)) return stop(plugin);
        return Effect.void;
      },
      { discard: true },
    );

  const reconcile = (settings: PluginSettings) => lock.withPermits(1)(reconcileUnlocked(settings));

  const isUnloaded = (pluginId: string) =>
    !plugins.some((candidate) => candidate.manifest.id === pluginId) &&
    hosted.failures.some((candidate) => candidate.manifest.id === pluginId);

  const pluginById = (pluginId: string) => {
    const plugin = plugins.find((candidate) => candidate.manifest.id === pluginId);
    if (plugin !== undefined) return Effect.succeed(plugin);
    const failure = hosted.failures.find((candidate) => candidate.manifest.id === pluginId);
    return failure === undefined
      ? Effect.fail(new PluginOperationError({ pluginId, message: "Unknown plugin." }))
      : Effect.fail(
          new PluginOperationError({
            pluginId,
            message: `The plugin did not load, so it cannot be turned on: ${failure.message}`,
          }),
        );
  };

  const setEnabled: PluginHost["Service"]["setEnabled"] = Effect.fn("PluginHost.setEnabled")(
    function* (input) {
      // A plugin that did not load can still be turned off, which ends the access it issued before.
      if (!input.enabled && isUnloaded(input.pluginId)) {
        yield* settingsService
          .updateSettings({ plugins: { [input.pluginId]: { enabled: false } } })
          .pipe(
            Effect.mapError(
              (error) =>
                new PluginOperationError({ pluginId: input.pluginId, message: error.message }),
            ),
          );
        yield* lock.withPermits(1)(bindings.revokeIssued(input.pluginId));
        return yield* SubscriptionRef.get(snapshotRef);
      }
      const plugin = yield* pluginById(input.pluginId);
      // A failed paid opt-in must not silently become effective on a later server restart.
      // Start reads the file again, including for settings saved by older clients.
      if (input.enabled && (plugin === testVmPlugin || plugin === instaboxPlugin)) {
        const context = yield* bindings.contextFor(plugin.manifest, () => Effect.void);
        const validate =
          plugin === testVmPlugin
            ? Effect.asVoid(readTestVmConfig(context.dataDir))
            : Effect.asVoid(readInstaBoxConfig(context.dataDir));
        yield* validate.pipe(
          Effect.provideContext(platform),
          Effect.mapError(
            (error) =>
              new PluginOperationError({ pluginId: input.pluginId, message: error.message }),
          ),
        );
      }
      const settings = yield* settingsService
        .updateSettings({ plugins: { [plugin.manifest.id]: { enabled: input.enabled } } })
        .pipe(
          Effect.mapError(
            (error) =>
              new PluginOperationError({ pluginId: input.pluginId, message: error.message }),
          ),
        );
      // Turning a failed plugin back on is how someone retries it.
      if (input.enabled && infos.get(plugin.manifest.id)?.state === "failed") {
        yield* lock.withPermits(1)(stop(plugin));
      }
      yield* reconcile(settings.plugins);
      return yield* SubscriptionRef.get(snapshotRef);
    },
  );

  const invoke: PluginHost["Service"]["invoke"] = Effect.fn("PluginHost.invoke")(function* (input) {
    const current = running.get(input.pluginId);
    if (current === undefined) {
      return yield* new PluginOperationError({
        pluginId: input.pluginId,
        message: "Turn the plugin on first.",
      });
    }
    return yield* current.started
      .invoke(input.action, input.input)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.fail(
            new PluginOperationError({ pluginId: input.pluginId, message: failureMessage(cause) }),
          ),
        ),
      );
  });

  const route: PluginHost["Service"]["route"] = (path, pluginId) =>
    Effect.sync(() => {
      for (const { plugin, started } of running.values()) {
        if (pluginId !== undefined && plugin.manifest.id !== pluginId) continue;
        if (!plugin.manifest.capabilities.includes("http:routes")) continue;
        if (!plugin.manifest.httpRoutes.some((entry) => pluginHttpRoutePath(entry) === path))
          continue;
        const handler = started.routes.get(path);
        if (handler !== undefined) return handler;
      }
      return null;
    });

  const agentInstructions: PluginHost["Service"]["agentInstructions"] = Effect.gen(function* () {
    const blocks: Array<string> = [];
    for (const plugin of plugins) {
      if (!plugin.manifest.capabilities.includes("agent:instructions")) continue;
      const reader = running.get(plugin.manifest.id)?.started.agentInstructions;
      if (reader === undefined) continue;
      const text = yield* reader.pipe(
        Effect.timeout("5 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("Plugin agentInstructions failed", {
            plugin: plugin.manifest.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      if (typeof text === "string" && text.trim().length > 0) {
        blocks.push(text);
      }
    }
    return blocks;
  });

  const deployProviders: PluginHost["Service"]["deployProviders"] = Effect.sync(() =>
    plugins
      .filter((plugin) => plugin.manifest.capabilities.includes("deploy:provider"))
      .map((plugin) => ({
        manifest: plugin.manifest,
        provider: running.get(plugin.manifest.id)?.started.deployProvider ?? null,
      })),
  );

  const usageLimitSources = Effect.sync(() =>
    plugins.flatMap((plugin): ReadonlyArray<PluginUsageLimitSource> => {
      if (!plugin.manifest.capabilities.includes("usage:limit-source")) return [];
      const reader = running.get(plugin.manifest.id)?.started.usageLimits;
      if (reader === undefined) return [];
      return [
        {
          pluginId: plugin.manifest.id,
          label: plugin.manifest.name,
          // A defect in one plugin must not stop the host refreshing every other source.
          read: Effect.suspend(() => reader).pipe(
            Effect.flatMap((accounts) =>
              decodeQuotaAccounts(accounts).pipe(
                Effect.mapError(() => ({ message: "The plugin reported invalid usage limits." })),
              ),
            ),
            Effect.catchCause((cause) => Effect.fail({ message: failureMessage(cause) })),
          ),
        },
      ];
    }),
  );
  const usageSlot = yield* Effect.serviceOption(PluginUsageLimitSources);
  if (Option.isSome(usageSlot)) {
    yield* usageSlot.value.attach(usageLimitSources);
    yield* Effect.addFinalizer(() => usageSlot.value.attach(Effect.succeed([])));
    yield* SubscriptionRef.changes(snapshotRef).pipe(
      Stream.runForEach(() => usageSlot.value.notify),
      Effect.forkScoped,
    );
  }

  const instructionsSlot = yield* Effect.serviceOption(PluginAgentInstructions);
  if (Option.isSome(instructionsSlot)) {
    yield* instructionsSlot.value.attach(agentInstructions);
    yield* Effect.addFinalizer(() => instructionsSlot.value.attach(Effect.succeed([])));
  }

  yield* bindings.migrateLegacyData(settingsService);

  // A plugin turned off while the server was down may have left sessions behind.
  const initial = yield* settingsService.getSettings.pipe(
    Effect.map((settings) => settings.plugins),
    Effect.orElseSucceed((): PluginSettings => ({})),
  );
  yield* Effect.forEach(
    [...plugins, ...hosted.failures].filter(({ manifest }) => !isEnabled(initial, manifest.id)),
    ({ manifest }) => bindings.revokeIssued(manifest.id),
    { discard: true },
  );
  yield* Effect.addFinalizer(() =>
    lock.withPermits(1)(
      Effect.forEach(
        plugins.filter((plugin) => running.has(plugin.manifest.id)),
        (plugin) => {
          const current = running.get(plugin.manifest.id);
          running.delete(plugin.manifest.id);
          return current === undefined
            ? Effect.void
            : Scope.close(current.scope, Exit.void).pipe(
                Effect.timeout(STOP_TIMEOUT),
                Effect.ignore,
              );
        },
        { discard: true },
      ),
    ),
  );
  // Re-read under the lock: a forked startup reconcile or emitted snapshot can predate a write.
  const reconcileCurrent = lock.withPermits(1)(
    settingsService.getSettings.pipe(
      Effect.map((settings) => settings.plugins),
      Effect.orElseSucceed((): PluginSettings => ({})),
      Effect.flatMap(reconcileUnlocked),
    ),
  );
  yield* settingsService.streamChanges.pipe(
    Stream.runForEach(() => reconcileCurrent.pipe(Effect.ignore)),
    Effect.forkScoped,
  );
  yield* reconcileCurrent.pipe(Effect.forkScoped);

  return PluginHost.of({
    changes: SubscriptionRef.changes(snapshotRef),
    snapshot: SubscriptionRef.get(snapshotRef),
    replace: Effect.fn("PluginHost.replace")((id, plugin) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (
            plugin !== null &&
            (isBuiltinDeployProviderId(id) || isBuiltinDeployProviderId(plugin.manifest.id))
          ) {
            yield* Effect.logWarning(
              `Refusing to register plugin "${plugin.manifest.id}" in PluginHost: it is reserved by a built-in deploy provider.`,
            );
            return;
          }
          const index = plugins.findIndex((candidate) => candidate.manifest.id === id);
          const current = plugins[index];
          // A new version keeps the plugin on or off as it was, and a first install is turned on:
          // the person already consented to it. Removing a plugin turns it off.
          const wasEnabled = infos.get(id)?.enabled === true;
          const enabled = plugin !== null && (current === undefined || wasEnabled);
          if (current) {
            yield* stop(current);
            plugins.splice(index, 1);
          } else if (plugin === null) {
            yield* bindings.revokeIssued(id);
          }
          infos.delete(id);
          if (plugin) {
            plugins.push(plugin);
            infos.set(id, {
              manifest: plugin.manifest,
              origin: "installed",
              enabled: false,
              state: "disabled",
              message: null,
            });
          }
          const settings = yield* settingsService
            .updateSettings({ plugins: { [id]: { enabled } } })
            .pipe(Effect.orDie);
          yield* reconcileUnlocked(settings.plugins);
          yield* publish;
        }),
      ),
    ),
    setEnabled,
    invoke,
    route,
    agentInstructions,
    deployProviders,
  });
});

export const layer = Layer.effect(PluginHost, make);
