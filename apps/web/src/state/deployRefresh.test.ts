import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { createEnvironmentQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  type PluginCapability,
  type PluginInfo,
  PluginId as PluginIdSchema,
  type PluginsSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { createDeployOverviewRefreshTrigger, deployProviderPluginsKey } from "./deployRefresh";

const ENV = EnvironmentId.make("local");
const TARGET = new PrimaryConnectionTarget({
  environmentId: ENV,
  label: "Local",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const RPC_SESSION = {} as RpcSession;

const plugin = (
  id: string,
  {
    capabilities = ["deploy:provider"],
    state = "running",
    name = id,
    description = `${id} deploys.`,
    version = "1.0.0",
  }: {
    readonly capabilities?: ReadonlyArray<PluginCapability>;
    readonly state?: PluginInfo["state"];
    readonly name?: string;
    readonly description?: string;
    readonly version?: string;
  } = {},
): PluginInfo => ({
  manifest: {
    id: PluginIdSchema.make(id),
    name,
    description,
    version,
    unofficial: false,
    externalServices: [],
    capabilities: [...capabilities],
    httpRoutes: [],
  },
  origin: "bundled",
  enabled: state !== "disabled",
  state,
  message: null,
});

const snapshot = (
  ...plugins: ReadonlyArray<PluginInfo>
): AsyncResult.AsyncResult<PluginsSnapshot, unknown> => AsyncResult.success({ plugins });

const connectedState = (): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
});

const readQuery = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

const makeOverviewHarness = Effect.fn("DeployRefreshTest.makeOverviewHarness")(function* () {
  const activeProfile = Atom.make<string | null>("work");
  const pluginsSupported = Atom.make(true);
  const canManagePlugins = Atom.make(true);
  const pluginSnapshot = Atom.make<AsyncResult.AsyncResult<PluginsSnapshot, unknown>>(snapshot());
  let pluginReads = 0;
  const plugins = Atom.make((get) => {
    pluginReads += 1;
    return get(pluginSnapshot);
  });
  const refreshTrigger = createDeployOverviewRefreshTrigger({
    activeProfileAtom: () => activeProfile,
    pluginsSupportedAtom: () => pluginsSupported,
    canManagePluginsAtom: () => canManagePlugins,
    pluginsAtom: () => plugins,
  });

  const supervisorState = yield* SubscriptionRef.make(connectedState());
  const supervisorSession = yield* SubscriptionRef.make(Option.some(RPC_SESSION));
  const streamGeneration = yield* SubscriptionRef.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) =>
    SubscriptionRef.changes(streamGeneration).pipe(
      Stream.switchMap(() =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      ),
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
  );
  const fetchCounts = new Map<string, number>();
  const family = createEnvironmentQueryAtomFamily(runtime, {
    label: "test.deploy-overview",
    staleTimeMs: 60_000,
    execute: (input: { readonly includeOtherProfiles?: boolean }) =>
      Effect.sync(() => {
        const key = JSON.stringify(input);
        const fetch = (fetchCounts.get(key) ?? 0) + 1;
        fetchCounts.set(key, fetch);
        return { input, fetch };
      }),
    refreshTrigger: () => refreshTrigger(ENV),
  });
  const overview = family({ environmentId: ENV, input: {} });
  const overviewAll = family({
    environmentId: ENV,
    input: { includeOtherProfiles: true },
  });
  const reads = (input: { readonly includeOtherProfiles?: boolean }) =>
    fetchCounts.get(JSON.stringify(input)) ?? 0;
  return {
    activeProfile,
    pluginsSupported,
    canManagePlugins,
    pluginSnapshot,
    pluginReads: () => pluginReads,
    overview,
    overviewAll,
    reads,
  };
});

const settleUnmount = () => Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));

describe("deployProviderPluginsKey", () => {
  it("is stable across unrelated plugins and order, and changes with a deploy provider", () => {
    const docker = plugin("docker", { state: "disabled" });
    const dokploy = plugin("dokploy");
    const backup = plugin("backup", { capabilities: ["data:backup"] });

    const base = deployProviderPluginsKey([docker, dokploy, backup]);
    expect(deployProviderPluginsKey([dokploy, backup, docker])).toBe(base);
    expect(
      deployProviderPluginsKey([docker, { ...dokploy, state: "disabled", enabled: false }, backup]),
    ).not.toBe(base);
    expect(deployProviderPluginsKey([backup])).toBe("[]");
  });
});

describe("deploy overview refresh trigger", () => {
  it("combines active profile changes with live deploy:provider plugin changes", () => {
    const activeProfile = Atom.make<string | null>("work");
    const supported = Atom.make(true);
    const canManage = Atom.make(true);
    const pluginsSnapshot = Atom.make<AsyncResult.AsyncResult<PluginsSnapshot, unknown>>(
      snapshot(
        plugin("docker", { state: "disabled" }),
        plugin("backup", { capabilities: ["data:backup"] }),
      ),
    );
    const trigger = createDeployOverviewRefreshTrigger({
      activeProfileAtom: () => activeProfile,
      pluginsSupportedAtom: () => supported,
      canManagePluginsAtom: () => canManage,
      pluginsAtom: () => pluginsSnapshot,
    });
    const registry = AtomRegistry.make();
    const key = () => registry.get(trigger(ENV));

    const initial = key();
    registry.set(activeProfile, "home");
    const profileChanged = key();
    expect(profileChanged).not.toBe(initial);

    // A non-deploy plugin change leaves the key alone.
    registry.set(
      pluginsSnapshot,
      snapshot(
        plugin("docker", { state: "disabled" }),
        plugin("backup", { state: "running", capabilities: ["data:backup"] }),
      ),
    );
    expect(key()).toBe(profileChanged);

    registry.set(pluginsSnapshot, snapshot(plugin("docker", { state: "running" })));
    expect(key()).not.toBe(profileChanged);

    registry.dispose();
  });

  it("does not read the plugin stream without plugin support or manage permission", () => {
    const supported = Atom.make(false);
    const canManage = Atom.make(false);
    const pluginsSnapshot = Atom.make<AsyncResult.AsyncResult<PluginsSnapshot, unknown>>(
      snapshot(plugin("docker")),
    );
    let pluginReads = 0;
    const plugins = Atom.make((get) => {
      pluginReads += 1;
      return get(pluginsSnapshot);
    });
    const trigger = createDeployOverviewRefreshTrigger({
      activeProfileAtom: () => Atom.make("work"),
      pluginsSupportedAtom: () => supported,
      canManagePluginsAtom: () => canManage,
      pluginsAtom: () => plugins,
    });
    const registry = AtomRegistry.make();
    const key = () => registry.get(trigger(ENV));

    expect(key()).not.toContain("docker");
    expect(pluginReads).toBe(0);

    // Supporting plugins is not enough; managing them is what plugins.subscribe requires.
    registry.set(supported, true);
    expect(key()).not.toContain("docker");
    expect(pluginReads).toBe(0);

    registry.set(canManage, true);
    expect(key()).toContain("docker");
    expect(pluginReads).toBe(1);

    // Losing manage permission drops the plugin subscription again.
    registry.set(canManage, false);
    expect(key()).not.toContain("docker");
    expect(pluginReads).toBe(1);

    registry.set(canManage, true);
    registry.set(supported, false);
    const before = pluginReads;
    expect(key()).not.toContain("docker");
    expect(pluginReads).toBe(before);

    registry.dispose();
  });
});

describe("deploy overview cache refresh", () => {
  it.effect("refreshes warm overviews and includeOtherProfiles after Shop setup", () =>
    Effect.gen(function* () {
      const harness = yield* makeOverviewHarness();
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      const unmount = registry.mount(harness.overview);
      const unmountAll = registry.mount(harness.overviewAll);
      expect((yield* readQuery(registry, harness.overview)).fetch).toBe(1);
      expect((yield* readQuery(registry, harness.overviewAll)).fetch).toBe(1);
      expect(harness.reads({})).toBe(1);
      expect(harness.reads({ includeOtherProfiles: true })).toBe(1);

      unmount();
      unmountAll();
      yield* settleUnmount();

      // Shop setup turns Docker on while Deploy is unmounted.
      registry.set(harness.pluginSnapshot, snapshot(plugin("docker")));
      expect(harness.reads({})).toBe(1);
      expect(harness.reads({ includeOtherProfiles: true })).toBe(1);

      const remount = registry.mount(harness.overview);
      const remountAll = registry.mount(harness.overviewAll);
      expect((yield* readQuery(registry, harness.overview)).fetch).toBe(2);
      expect((yield* readQuery(registry, harness.overviewAll)).fetch).toBe(2);
      remount();
      remountAll();
    }),
  );

  it.effect("refreshes mounted views on deploy plugin and profile changes, not other plugins", () =>
    Effect.gen(function* () {
      const harness = yield* makeOverviewHarness();
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      const unmount = registry.mount(harness.overview);
      const unmountAll = registry.mount(harness.overviewAll);
      expect((yield* readQuery(registry, harness.overview)).fetch).toBe(1);
      expect((yield* readQuery(registry, harness.overviewAll)).fetch).toBe(1);

      registry.set(
        harness.pluginSnapshot,
        snapshot(plugin("backup", { state: "running", capabilities: ["data:backup"] })),
      );
      expect((yield* readQuery(registry, harness.overview)).fetch).toBe(1);
      expect((yield* readQuery(registry, harness.overviewAll)).fetch).toBe(1);

      registry.set(harness.pluginSnapshot, snapshot(plugin("docker")));
      expect((yield* readQuery(registry, harness.overview)).fetch).toBe(2);
      expect((yield* readQuery(registry, harness.overviewAll)).fetch).toBe(2);

      registry.set(harness.activeProfile, "home");
      expect((yield* readQuery(registry, harness.overview)).fetch).toBe(3);
      expect((yield* readQuery(registry, harness.overviewAll)).fetch).toBe(3);

      unmount();
      unmountAll();
    }),
  );

  it.effect("does not read the plugin stream for unauthorized viewers", () =>
    Effect.gen(function* () {
      const harness = yield* makeOverviewHarness();
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.set(harness.pluginsSupported, false);
      registry.set(harness.canManagePlugins, false);
      const unmount = registry.mount(harness.overview);
      expect((yield* readQuery(registry, harness.overview)).fetch).toBe(1);
      expect(harness.pluginReads()).toBe(0);
      unmount();
    }),
  );
});
