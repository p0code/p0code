import {
  AuthStandardClientScopes,
  BridgeError,
  type BridgeActionInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { PairingGrantStore } from "../auth/PairingGrantStore.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { SessionStore } from "../auth/SessionStore.ts";
import { base64UrlEncode } from "../auth/utils.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { makeAgentActivity } from "../orchestration-v2/AgentActivity.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import { makeBridge } from "./bridge.ts";
import { BridgeContext, type BridgeRouteHandler } from "./context.ts";
import { runActivityPublisher } from "./push.ts";

const legacyId = "t3-connect-bridge";
const subject = `plugin:${legacyId}`;
const enabledKey = "t3-connect-enabled";
const routeSecretKey = "t3-connect-route-secret";
const bridgeError = (message: string) => (cause: unknown) => new BridgeError({ message, cause });

type BridgeSecrets = Pick<ServerSecretStore["Service"], "get" | "set" | "remove">;

export function bridgeStorage(secrets: BridgeSecrets) {
  // Existing links, signing keys, tokens and config remain in their original namespace.
  const name = (key: string) => `plugin-${legacyId}-${key}`;
  return {
    get: (key: string) =>
      secrets
        .get(name(key))
        .pipe(
          Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
          Effect.mapError(bridgeError("Could not read T3 Connect state.")),
        ),
    set: (key: string, value: string) =>
      secrets
        .set(name(key), new TextEncoder().encode(value))
        .pipe(Effect.mapError(bridgeError("Could not save T3 Connect state."))),
    remove: (key: string) =>
      secrets
        .remove(name(key))
        .pipe(Effect.mapError(bridgeError("Could not remove T3 Connect state."))),
  };
}

export const persistBridgeEnabled = (secrets: BridgeSecrets, enabled: boolean) =>
  secrets.set(enabledKey, new TextEncoder().encode(String(enabled)));

export const migrateBridgeEnabled = Effect.fn("BridgeService.migrateEnabled")(function* (
  secrets: BridgeSecrets,
  readSettings: ServerSettingsService["Service"]["getSettings"],
) {
  const stored = yield* secrets.get(enabledKey);
  if (Option.isSome(stored)) return new TextDecoder().decode(stored.value) === "true";
  const settings = yield* readSettings;
  const enabled = settings.plugins[legacyId]?.enabled === true;
  yield* persistBridgeEnabled(secrets, enabled);
  return enabled;
});

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore;
  const config = yield* ServerConfig;
  const settings = yield* ServerSettingsService;
  const environment = yield* ServerEnvironment;
  const auth = yield* EnvironmentAuth;
  const sessions = yield* SessionStore;
  const grants = yield* PairingGrantStore;
  const httpServer = yield* HttpServer.HttpServer;
  const threads = yield* ThreadManagementService;
  const projects = yield* ProjectService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const routeSecret = base64UrlEncode(yield* secrets.getOrCreateRandom(routeSecretKey, 32));
  const dataDir = path.join(config.stateDir, "plugins", legacyId);
  const changed = yield* SubscriptionRef.make(0);
  const reportStatus = SubscriptionRef.update(changed, (value) => value + 1);
  const gate = yield* Semaphore.make(1);
  const routeGate = yield* Semaphore.make(1);

  const revokeAll = Effect.gen(function* () {
    const active = yield* sessions.listActive();
    yield* Effect.forEach(
      active.filter((session) => session.subject === subject),
      (session) => sessions.revoke(session.sessionId),
      { discard: true },
    );
    const links = yield* grants.listActive();
    yield* Effect.forEach(
      links.filter((grant) => grant.subject === subject),
      (grant) => grants.revoke(grant.id),
      { discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not revoke T3 Connect sessions", { cause }),
    ),
  );

  const activity = makeAgentActivity(environment, threads, projects);
  const context = BridgeContext.of({
    dataDir,
    routeSecret,
    storage: bridgeStorage(secrets),
    reportStatus,
    environment: {
      environmentId: environment.getEnvironmentId,
      descriptor: environment.getDescriptor,
      localOrigin: Effect.suspend(() => {
        const address = httpServer.address;
        return typeof address === "string" || !("port" in address)
          ? Effect.fail(new BridgeError({ message: "This server has no TCP address." }))
          : Effect.succeed(`http://${loopbackUrlHostForAddress(address)}:${address.port}`);
      }),
    },
    deviceAccess: {
      issueCredential: ({ label, proofKeyThumbprint }) =>
        auth
          .createPairingLink({
            scopes: AuthStandardClientScopes,
            subject,
            ttl: Duration.minutes(2),
            label,
            proofKeyThumbprint,
          })
          .pipe(
            Effect.map(({ credential, expiresAt }) => ({ credential, expiresAt })),
            Effect.mapError(bridgeError("Could not issue a T3 Connect device credential.")),
          ),
      revokeAll,
    },
    agentActivity: {
      changes: activity.changes,
      read: (threadId) =>
        activity.read(threadId).pipe(Effect.mapError(bridgeError("Could not read activity."))),
      activeThreadIds: activity.activeThreadIds.pipe(
        Effect.mapError(bridgeError("Could not read activity.")),
      ),
    },
  });
  const offline = yield* makeBridge(Effect.void, false).pipe(
    Effect.provideService(BridgeContext, context),
  );
  const start = Effect.gen(function* () {
    yield* fs
      .makeDirectory(dataDir, { recursive: true })
      .pipe(Effect.mapError(bridgeError("Could not prepare the T3 Connect directory.")));
    const scope = yield* Scope.make();
    const bridge = yield* Effect.gen(function* () {
      const catchUpRequests = yield* Queue.sliding<void>(1);
      const bridge = yield* makeBridge(Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid));
      yield* runActivityPublisher({
        readLink: bridge.readLink,
        readConfig: bridge.readConfig,
        signingKey: bridge.signingKey,
        catchUpRequests,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("T3 Connect activity publisher stopped", { cause }),
        ),
        Effect.forkScoped,
      );
      return bridge;
    }).pipe(
      Effect.provideService(BridgeContext, context),
      Scope.provide(scope),
      Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
    );
    return { bridge, scope };
  });
  const startProvided = yield* Effect.context<Effect.Services<typeof start>>();
  let running: Effect.Success<typeof start> | undefined;
  const stop = Effect.suspend(() => {
    const current = running;
    running = undefined;
    return current ? Scope.close(current.scope, Exit.void) : Effect.void;
  });
  yield* Effect.addFinalizer(() => gate.withPermits(1)(stop));

  const enabled = yield* migrateBridgeEnabled(secrets, settings.getSettings);
  if (enabled) running = yield* start;
  else yield* revokeAll;

  const status = Effect.suspend(() => (running?.bridge ?? offline).actions.status());
  const setEnabled = (enabled: boolean) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (enabled === (running !== undefined)) return;
        if (enabled) {
          const next = yield* restore(start.pipe(Effect.provideContext(startProvided)));
          yield* persistBridgeEnabled(secrets, true).pipe(
            Effect.onError(() => Scope.close(next.scope, Exit.void)),
            Effect.mapError(bridgeError("Could not enable T3 Connect.")),
          );
          running = next;
        } else {
          yield* persistBridgeEnabled(secrets, false).pipe(
            Effect.mapError(bridgeError("Could not disable T3 Connect.")),
          );
          yield* stop;
          yield* routeGate.withPermits(1)(revokeAll);
        }
        yield* reportStatus;
      }),
    );

  const invoke = Effect.fn("BridgeService.invoke")(
    function* (input: BridgeActionInput) {
      if (input.action === "setEnabled") {
        yield* setEnabled(input.enabled);
        return yield* status;
      }
      const bridge = running?.bridge;
      if (!bridge) return yield* new BridgeError({ message: "Turn on T3 Connect first." });
      return yield* input.action === "setConfig"
        ? bridge.actions.setConfig(input.patch)
        : bridge.actions[input.action]();
    },
    gate.withPermits(1),
    Effect.mapError((error) => new BridgeError({ message: error.message })),
  );

  const listDevices = Effect.suspend(() => {
    const bridge = running?.bridge;
    return bridge
      ? bridge.actions.listDevices()
      : Effect.fail(new BridgeError({ message: "Turn on T3 Connect first." }));
  }).pipe(Effect.mapError((error) => new BridgeError({ message: error.message })));

  const pair = (environmentId: EnvironmentId) =>
    Effect.suspend(() => {
      const bridge = running?.bridge;
      return bridge
        ? bridge.actions.pair(environmentId)
        : Effect.fail(new BridgeError({ message: "Turn on T3 Connect first." }));
    }).pipe(
      Effect.mapError(
        ({ message, reason }) => new BridgeError({ message, ...(reason ? { reason } : {}) }),
      ),
    );

  return {
    changes: SubscriptionRef.changes(changed).pipe(
      Stream.mapEffect(() => status),
      Stream.mapError((error) => new BridgeError({ message: error.message })),
    ),
    invoke,
    listDevices,
    pair,
    routeSecret,
    route: (name: "health" | "mintCredential", body: unknown) =>
      routeGate.withPermits(1)(
        Effect.suspend(
          (): ReturnType<BridgeRouteHandler> =>
            running?.bridge.routes[name](body) ?? Effect.succeed({ status: 404, body: null }),
        ),
      ),
    isEnabled: Effect.sync(() => running !== undefined),
    guestHostname: Effect.suspend(() => running?.bridge.guestHostname ?? Effect.succeed(null)),
  };
});

export class BridgeService extends Context.Service<BridgeService, Effect.Success<typeof make>>()(
  "p0/t3Connect/BridgeService",
) {}

export const layer = Layer.effect(BridgeService, make);
