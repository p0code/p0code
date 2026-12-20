import { Persistence } from "@t3tools/client-runtime/platform";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { createDeployEnvironmentAtoms } from "@t3tools/client-runtime/state/deploy";
import { EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

const ENV = EnvironmentId.make("local");
const TARGET = new PrimaryConnectionTarget({
  environmentId: ENV,
  label: "Local",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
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

  const supported = Atom.make(true);
  const changes = yield* SubscriptionRef.make("initial");
  let subscriptions = 0;
  const counts = { current: 0, all: 0, hosts: 0 };
  const RPC_SESSION = {
    client: {
      [WS_METHODS.deployProviderChanges]: () =>
        Stream.suspend(() => {
          subscriptions++;
          return SubscriptionRef.changes(changes).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                subscriptions--;
              }),
            ),
          );
        }),
      [WS_METHODS.deployOverview]: (input: { includeOtherProfiles?: boolean }) =>
        Effect.sync(() => {
          counts[input.includeOtherProfiles ? "all" : "current"]++;
          return { accounts: [], providers: [], mappings: [] };
        }),
      [WS_METHODS.deployServerHosts]: () =>
        Effect.sync(() => {
          counts.hosts++;
          return [];
        }),
    },
  } as unknown as RpcSession;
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
    Layer.merge(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.mock(Persistence.EnvironmentCacheStore)({}),
    ),
  );

  const deploy = createDeployEnvironmentAtoms(runtime, {
    overviewRefreshTrigger: () => activeProfile,
    providerChangesSupported: () => supported,
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const current = deploy.overview({ environmentId: ENV, input: {} });
  const all = deploy.overview({ environmentId: ENV, input: { includeOtherProfiles: true } });
  const hosts = deploy.serverHosts({ environmentId: ENV, input: {} });
  return {
    registry,
    current,
    all,
    hosts,
    counts,
    activeProfile,
    supported,
    changes,
    subscriptions: () => subscriptions,
  };
});
const eventually = (check: () => void) =>
  Effect.promise(() => vi.waitFor(check, { interval: 10, timeout: 2500 }));
describe("deploy provider updates for read-only sessions", () => {
  it.effect(
    "refreshes mounted and warm overviews without a management stream or host refresh",
    () =>
      Effect.gen(function* () {
        const { registry, current, all, hosts, counts, changes, subscriptions, activeProfile } =
          yield* makeOverviewHarness();
        const stopHosts = registry.mount(hosts);
        const mount = () => {
          const a = registry.mount(current);
          const b = registry.mount(all);
          return () => {
            a();
            b();
          };
        };
        const stop = mount();
        yield* readQuery(registry, current);
        yield* readQuery(registry, all);
        yield* readQuery(registry, hosts);
        yield* eventually(() => expect(subscriptions()).toBe(1));
        const initial = { ...counts };
        yield* SubscriptionRef.set(changes, "docker");
        yield* eventually(() => {
          expect(counts.current).toBeGreaterThan(initial.current);
          expect(counts.all).toBeGreaterThan(initial.all);
        });
        expect(counts.hosts).toBe(initial.hosts);
        stop();
        yield* eventually(() => expect(subscriptions()).toBe(0));
        const before = { ...counts };
        yield* SubscriptionRef.set(changes, "dokploy");
        const finish = mount();
        yield* eventually(() => {
          expect(counts.current).toBeGreaterThan(before.current);
          expect(counts.all).toBeGreaterThan(before.all);
        });
        registry.set(activeProfile, "personal");
        yield* eventually(() => expect(counts.hosts).toBeGreaterThan(initial.hosts));
        finish();
        stopHosts();
      }),
  );
  it.effect("skips older servers and drops the stream when support disappears", () =>
    Effect.gen(function* () {
      const { registry, current, subscriptions, supported } = yield* makeOverviewHarness();
      registry.set(supported, false);
      const stop = registry.mount(current);
      yield* readQuery(registry, current);
      expect(subscriptions()).toBe(0);
      registry.set(supported, true);
      yield* eventually(() => expect(subscriptions()).toBe(1));
      registry.set(supported, false);
      yield* eventually(() => expect(subscriptions()).toBe(0));
      stop();
    }),
  );
});
