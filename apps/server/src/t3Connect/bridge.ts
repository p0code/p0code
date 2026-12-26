import {
  BridgeContext,
  BridgeError,
  transientLinkErrors,
  type BridgeRouteHandler,
} from "./context.ts";
import * as Clock from "effect/Clock";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { answersAs, DpopKey, generateDpopKey, pairThroughRelay } from "./autoPair.ts";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import { makeRouteIngress } from "./routeIngress.ts";
import {
  BridgeConfig,
  type BridgeConfigPatch,
  type BridgeDeviceList,
  type BridgeStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  classifyConnectorLine,
  ensureCloudflared,
  METRICS_LINE,
  spawnConnector,
} from "./cloudflared.ts";
import {
  generateKeyPair,
  hasBoundedLifetime,
  hasExactScope,
  isValidPublicKey,
  KeyPair,
  normalizeIssuer,
  signJwt,
  unverifiedIssuedAt,
  verifyJwt,
} from "./jwt.ts";
import {
  type DeviceAuthorization,
  pollDeviceToken,
  refreshIfNeeded,
  startDeviceAuthorization,
  StoredToken,
} from "./oauth.ts";
import {
  HealthProofPayload,
  LinkChallengeResponse,
  LinkResponse,
  ListEnvironmentsResponse,
  ManagedEndpointRuntimeConfig,
  MintCredentialProofPayload,
  OkResponse,
  ProofRequest,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
} from "./relayProtocol.ts";
import { normalizeRelayUrl, parseLocalOrigin, relayRequest, RelayRequestError } from "./relay.ts";

export const StoredLink = Schema.Struct({
  relayUrl: Schema.String,
  relayIssuer: Schema.String,
  cloudUserId: Schema.String,
  environmentCredential: Schema.String,
  cloudMintPublicKey: Schema.String,
  endpointRuntime: Schema.NullOr(ManagedEndpointRuntimeConfig),
});
export type StoredLink = typeof StoredLink.Type;

const KEYS = {
  config: "config",
  token: "token",
  link: "link",
  signingKey: "signing-key",
  wantLinked: "want-linked",
  dpopKey: "dpop-key",
} as const;

const DEFAULT_CONFIG = Schema.decodeSync(BridgeConfig)({});
const decodeProofRequest = Schema.decodeUnknownOption(ProofRequest);

const RECOVERY_COOLDOWN = Duration.minutes(2);
const RECOVERY_MAX_COOLDOWN = Duration.minutes(30);
const REJECTIONS_BEFORE_RELINK = 4;

const ConnectorRule = Schema.Struct({
  hostname: Schema.optional(Schema.NullOr(Schema.String)),
  service: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
});
const ConnectorConfigBody = Schema.Struct({
  config: Schema.Struct({
    ingress: Schema.optional(Schema.NullOr(Schema.Array(ConnectorRule))),
  }),
});

/** A link belongs to this environment only while its connector routes that host to our ingress. */
export function guestTunnelHostname(
  endpoint: string,
  ingress: string,
  rules: ReadonlyArray<typeof ConnectorRule.Type>,
): string | null {
  const origin = normalizeRelayUrl(endpoint);
  if (origin === null) return null;
  const { hostname, port } = new URL(origin);
  if (port || isPrivateNetworkHost(hostname) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(hostname)) {
    return null;
  }
  // Cloudflared uses the first matching rule. A wildcard or catch-all isn't proof of this host.
  const rule = rules.find(
    ({ hostname: name }) =>
      !name ||
      name === hostname ||
      name === "*" ||
      (name.startsWith("*.") && hostname.endsWith(name.slice(1))),
  );
  if (rule?.hostname !== hostname || rule.path) return null;
  return rule.service === ingress || rule.service === `${ingress}/` ? hostname : null;
}

interface RuntimeState {
  readonly pendingSignIn: { readonly verificationUrl: string; readonly userCode: string } | null;
  readonly tunnel: BridgeStatus["tunnel"];
  readonly hostname: string | null;
  readonly guestHostname: string | null;
  readonly error: string | null;
}

const isBridgeError = Schema.is(BridgeError);
const LINK_RETRY_DELAY = Duration.minutes(1);
const LINK_RETRY_ATTEMPTS = 3;
const toBridgeError = (error: RelayRequestError | BridgeError) => {
  if (isBridgeError(error)) return error;
  const bridgeError = new BridgeError({ message: error.message });
  if (error.rejection === "unavailable") transientLinkErrors.add(bridgeError);
  return bridgeError;
};
const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));
const isoFromSeconds = (seconds: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(seconds * 1_000));

/** Single-use guards for relay proofs, which live at most five minutes. */
export function makeReplayGuard() {
  const seen = new Map<string, number>();
  return (keys: ReadonlyArray<string>, nowMs: number) => {
    for (const [key, expiresAt] of seen) if (expiresAt <= nowMs) seen.delete(key);
    if (keys.some((key) => seen.has(key))) return false;
    for (const key of keys) seen.set(key, nowMs + 10 * 60_000);
    return true;
  };
}

type BridgeServices =
  | BridgeContext
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Signature.Signature;

export const makeBridge = Effect.fn("bridge.make")(function* (
  onLinked: Effect.Effect<void>,
  active: boolean = true,
) {
  const ctx = yield* BridgeContext;
  const services = yield* Effect.context<BridgeServices>();
  const provided = <A, E>(effect: Effect.Effect<A, E, BridgeServices>) =>
    effect.pipe(Effect.provideContext(services));
  const bridgeScope = yield* Effect.scope;
  const ingressOrigin = yield* Effect.cached(
    Effect.gen(function* () {
      return yield* makeRouteIngress(yield* ctx.environment.localOrigin, ctx.routeSecret).pipe(
        Scope.provide(bridgeScope),
      );
    }),
  );
  const state = yield* Ref.make<RuntimeState>({
    pendingSignIn: null,
    tunnel: "off",
    hostname: null,
    guestHostname: null,
    error: null,
  });
  const linkLock = yield* Semaphore.make(1);
  let linkRetryGeneration = 0;
  const consumeReplay = makeReplayGuard();
  let tunnelScope: Scope.Closeable | null = null;
  let signInFiber: Fiber.Fiber<void> | null = null;
  let lastRecoveryAt = Number.NEGATIVE_INFINITY;
  let recoveryCooldown = RECOVERY_COOLDOWN;

  const readJson = <A, I>(key: string, schema: Schema.Codec<A, I>) =>
    ctx.storage
      .get(key)
      .pipe(Effect.map(Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(schema)))));
  const writeJson = <A, I>(key: string, schema: Schema.Codec<A, I>, value: A) =>
    Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.mapError(
        (cause) => new BridgeError({ message: "Could not save T3 Connect state.", cause }),
      ),
      Effect.flatMap((json) => ctx.storage.set(key, json)),
    );

  const readConfig = readJson(KEYS.config, BridgeConfig).pipe(
    Effect.map(Option.getOrElse(() => DEFAULT_CONFIG)),
  );
  const readLink = readJson(KEYS.link, StoredLink).pipe(Effect.map(Option.getOrNull));

  const signingKey = Effect.gen(function* () {
    const existing = yield* readJson(KEYS.signingKey, KeyPair);
    if (Option.isSome(existing)) return existing.value;
    const created = yield* generateKeyPair;
    yield* writeJson(KEYS.signingKey, KeyPair, created);
    return created;
  });

  const setState = (update: Partial<RuntimeState>) =>
    Ref.update(state, (current) => ({ ...current, ...update })).pipe(Effect.andThen(publishStatus));

  const status = Effect.gen(function* () {
    const [config, token, link, runtime] = yield* Effect.all([
      readConfig,
      readJson(KEYS.token, StoredToken),
      readLink,
      Ref.get(state),
    ]);
    return {
      enabled: active,
      account: Option.isSome(token) ? token.value.identity : null,
      signedIn: Option.isSome(token),
      pendingSignIn: runtime.pendingSignIn,
      linked: link !== null,
      tunnel: runtime.tunnel,
      hostname: runtime.hostname,
      error: runtime.error,
      config,
    } satisfies BridgeStatus;
  });

  const publishStatus = ctx.reportStatus;

  const tokenLock = yield* Semaphore.make(1);
  const readValidToken = (rejected?: string) =>
    tokenLock.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* readJson(KEYS.token, StoredToken);
        if (Option.isNone(stored)) {
          return yield* new BridgeError({ message: "Sign in to T3 Connect first." });
        }
        const config = yield* readConfig;
        const fresh = yield* refreshIfNeeded(
          config,
          stored.value,
          rejected === stored.value.accessToken,
        );
        if (Option.isNone(fresh)) {
          yield* ctx.storage.remove(KEYS.token);
          return yield* new BridgeError({
            message: "The T3 Connect sign-in expired. Sign in again.",
          });
        }
        if (fresh.value !== stored.value) yield* writeJson(KEYS.token, StoredToken, fresh.value);
        return fresh.value;
      }),
    );
  const validToken = readValidToken();

  const stopTunnel = Effect.gen(function* () {
    const scope = tunnelScope;
    tunnelScope = null;
    if (scope !== null) yield* Scope.close(scope, Exit.void);
    yield* Ref.update(state, (current) => ({
      ...current,
      tunnel: "off" as const,
      hostname: null,
      guestHostname: null,
    }));
  });

  const readIngress = (metricsAddress: string) =>
    HttpClient.HttpClient.pipe(
      Effect.flatMap((client) => client.get(`http://${metricsAddress}/config`)),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ConnectorConfigBody)),
      Effect.map((body) => body.config.ingress ?? []),
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => []),
      Effect.repeat({
        until: (rules) => rules.some((rule) => rule.hostname),
        schedule: Schedule.exponential("500 millis"),
        times: 7,
      }),
    );

  // Recovery replaces the relay-side tunnel by linking again; back off when it keeps failing.
  const relinkAfterRejection = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const since = now - lastRecoveryAt;
    recoveryCooldown =
      since > Duration.toMillis(recoveryCooldown) + 10 * 60_000
        ? RECOVERY_COOLDOWN
        : Duration.min(Duration.times(recoveryCooldown, 2), RECOVERY_MAX_COOLDOWN);
    const wait = Duration.toMillis(recoveryCooldown) - since;
    if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
    lastRecoveryAt = yield* Clock.currentTimeMillis;
    yield* Effect.logWarning("T3 Connect rejected the tunnel; linking again");
    yield* link.pipe(Effect.catch((error) => setState({ error: error.message })));
  });

  let rejections = 0;
  const onConnectorLine = (
    line: string,
    endpoint: string,
    ingress: string,
    registered: Deferred.Deferred<void>,
  ) => {
    switch (classifyConnectorLine(line)) {
      case "connected":
        rejections = 0;
        return Deferred.succeed(registered, undefined).pipe(
          Effect.flatMap((first) =>
            first ? setState({ tunnel: "connected", error: null }) : Effect.void,
          ),
        );
      case "metrics": {
        const address = METRICS_LINE.exec(line)?.[1];
        if (address === undefined) return Effect.void;
        // Config trails registration. End discovery with this child so a late result from a
        // replaced connector can never publish its host.
        return Deferred.await(registered).pipe(
          Effect.andThen(readIngress(address)),
          Effect.flatMap((rules) =>
            setState({
              hostname: rules.find((rule) => rule.hostname)?.hostname ?? null,
              guestHostname: guestTunnelHostname(endpoint, ingress, rules),
            }),
          ),
          Effect.forkChild,
          Effect.asVoid,
        );
      }
      case "rejected":
        rejections += 1;
        return rejections === REJECTIONS_BEFORE_RELINK
          ? relinkAfterRejection.pipe(Effect.forkIn(bridgeScope), Effect.asVoid)
          : Effect.void;
      case "other":
        return Effect.logDebug("cloudflared", { line });
    }
  };

  const superviseTunnel = Effect.fn("bridge.superviseTunnel")(
    function* (runtime: ManagedEndpointRuntimeConfig, endpoint: string, ingress: string) {
      const executable = yield* ensureCloudflared(ctx.dataDir);
      let backoffMs = 1_000;
      while (true) {
        yield* setState({ tunnel: "starting", hostname: null, guestHostname: null });
        const registered = yield* Deferred.make<void>();
        const startedAt = yield* Clock.currentTimeMillis;
        rejections = 0;
        const exit = yield* Effect.scoped(
          spawnConnector({
            executable,
            connectorToken: runtime.connectorToken,
            onLine: (line) => provided(onConnectorLine(line, endpoint, ingress, registered)),
          }).pipe(Effect.flatMap((child) => child.exitCode)),
        ).pipe(Effect.exit);
        const uptime = (yield* Clock.currentTimeMillis) - startedAt;
        backoffMs = uptime > 30_000 ? 1_000 : Math.min(backoffMs * 2, 60_000);
        yield* Effect.logWarning("cloudflared exited; restarting", { exit, backoffMs });
        yield* setState({ tunnel: "failed", hostname: null, guestHostname: null });
        yield* Effect.sleep(Duration.millis(backoffMs));
      }
    },
    Effect.catch((error) => setState({ tunnel: "failed", error: error.message })),
  );

  const startTunnel = Effect.fn("bridge.startTunnel")(function* (
    linked: LinkResponse,
    ingress: string,
  ) {
    yield* stopTunnel;
    const runtime = linked.endpointRuntime;
    if (runtime === null || runtime.providerKind !== "cloudflare_tunnel") return;
    const scope = yield* Scope.fork(bridgeScope);
    tunnelScope = scope;
    yield* superviseTunnel(runtime, linked.endpoint.httpBaseUrl, ingress).pipe(
      Effect.forkIn(scope),
    );
  });

  const linkUnlocked = Effect.gen(function* () {
    const config = yield* readConfig;
    const token = yield* validToken;
    const relayUrl = normalizeRelayUrl(config.relayUrl);
    if (relayUrl === null) {
      return yield* new BridgeError({ message: "The relay URL must be an HTTPS origin." });
    }
    const local = parseLocalOrigin(yield* ingressOrigin);
    const capabilities = {
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
    };
    const challenge = yield* relayRequest({
      method: "POST",
      url: `${relayUrl}/v1/client/environment-link-challenges`,
      bearer: token.accessToken,
      body: capabilities,
      schema: LinkChallengeResponse,
    });
    const [environmentId, descriptor, keys] = yield* Effect.all([
      ctx.environment.environmentId,
      ctx.environment.descriptor,
      signingKey,
    ]);
    const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    // Borrow the relay's clock; the relay still verifies and consumes the challenge.
    const issuedAt = (yield* unverifiedIssuedAt(challenge.challenge)) ?? nowSeconds;
    const proof = yield* signJwt({
      privateKeyPem: keys.privateKey,
      typ: RELAY_LINK_PROOF_TYP,
      payload: {
        iss: `t3-env:${environmentId}`,
        aud: normalizeIssuer(relayUrl),
        sub: environmentId,
        jti: yield* uuid,
        iat: issuedAt,
        exp: issuedAt + 5 * 60,
        challenge: challenge.challenge,
        descriptor,
        environmentId,
        environmentPublicKey: keys.publicKey.trim(),
        endpoint: {
          httpBaseUrl: local.httpBaseUrl,
          wsBaseUrl: local.wsBaseUrl,
          providerKind: "cloudflare_tunnel",
        },
        origin: local.origin,
        scopes: ["agent_activity_notifications", "managed_tunnels"],
      },
    });
    const linked = yield* relayRequest({
      method: "POST",
      url: `${relayUrl}/v1/client/environment-links`,
      bearer: token.accessToken,
      body: { proof, ...capabilities },
      schema: LinkResponse,
      timeout: "2 minutes",
    });
    if (!linked.ok || linked.environmentId !== environmentId) {
      return yield* new BridgeError({ message: "T3 Connect did not link this environment." });
    }
    if (!(yield* isValidPublicKey(linked.cloudMintPublicKey))) {
      return yield* new BridgeError({ message: "T3 Connect returned an invalid signing key." });
    }
    yield* writeJson(KEYS.link, StoredLink, {
      relayUrl,
      relayIssuer: linked.relayIssuer,
      cloudUserId: linked.cloudUserId,
      environmentCredential: linked.environmentCredential,
      cloudMintPublicKey: linked.cloudMintPublicKey,
      endpointRuntime: linked.endpointRuntime,
    });
    yield* ctx.storage.set(KEYS.wantLinked, "true");
    yield* setState({ error: null });
    yield* startTunnel(linked, local.httpBaseUrl);
    yield* onLinked;
  }).pipe(Effect.mapError(toBridgeError));

  const linkReportingError = linkUnlocked.pipe(
    Effect.tapError((error) => setState({ error: error.message })),
  );
  // Check under the lock so a pending retry cannot undo a newer link or unlink.
  const retryLink = (generation: number) =>
    linkLock.withPermits(1)(
      Effect.suspend(() => (generation === linkRetryGeneration ? linkReportingError : Effect.void)),
    );

  // Any new link request, and any unlink, ends the retries a failed link left pending.
  const link: Effect.Effect<void, BridgeError, BridgeServices> = Effect.sync(
    () => (linkRetryGeneration += 1),
  ).pipe(Effect.andThen(linkLock.withPermits(1)(linkReportingError)));

  /** Cloudflare bills provisioned tunnels, so a stopped bridge releases its tunnel. */
  const releaseTunnel = Effect.gen(function* () {
    const storedLink = yield* readLink;
    yield* stopTunnel;
    if (storedLink?.endpointRuntime == null) return;
    const token = yield* validToken;
    const environmentId = yield* ctx.environment.environmentId;
    yield* relayRequest({
      method: "DELETE",
      url: `${storedLink.relayUrl}/v1/client/environment-links/${encodeURIComponent(environmentId)}/tunnel`,
      bearer: token.accessToken,
      schema: OkResponse,
      timeout: "5 seconds",
    });
    yield* writeJson(KEYS.link, StoredLink, { ...storedLink, endpointRuntime: null });
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not release the T3 Connect tunnel", { error }),
    ),
  );

  const unlinkUnlocked = Effect.gen(function* () {
    const [storedLink, config] = yield* Effect.all([readLink, readConfig]);
    yield* stopTunnel;
    yield* ctx.storage.remove(KEYS.wantLinked);
    // A link can exist upstream without local state: another home, a migrated key, or a lost
    // secret. Unlink is the only escape hatch for that, so ask the relay even with nothing stored.
    const relayUrl = storedLink?.relayUrl ?? normalizeRelayUrl(config.relayUrl);
    const environmentId = yield* ctx.environment.environmentId;
    const token = yield* validToken.pipe(Effect.option);
    if (relayUrl !== null && Option.isSome(token)) {
      yield* relayRequest({
        method: "DELETE",
        url: `${relayUrl}/v1/client/environment-links/${encodeURIComponent(environmentId)}`,
        bearer: token.value.accessToken,
        schema: OkResponse,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("T3 Connect did not confirm the unlink", { error }),
        ),
      );
    }
    yield* ctx.storage.remove(KEYS.link);
    yield* ctx.deviceAccess.revokeAll;
    yield* setState({ error: null });
  });
  const unlink = Effect.sync(() => (linkRetryGeneration += 1)).pipe(
    Effect.andThen(linkLock.withPermits(1)(unlinkUnlocked)),
  );

  /**
   * T3 Connect being down is usually brief, so a link that failed because it was unreachable is
   * tried again up to three times, a minute apart. A refusal, a new link request or an unlink
   * ends the retries.
   */
  const linkWithRetry: Effect.Effect<void, BridgeError, BridgeServices> = Effect.suspend(() => {
    const generation = (linkRetryGeneration += 1);
    return linkLock
      .withPermits(1)(linkReportingError)
      .pipe(
        Effect.tapError((error) => {
          if (!transientLinkErrors.has(error)) return Effect.void;
          const attempt = retryLink(generation);
          return Effect.gen(function* () {
            for (let tries = 1; tries <= LINK_RETRY_ATTEMPTS; tries += 1) {
              yield* Effect.sleep(LINK_RETRY_DELAY);
              const exit = yield* attempt.pipe(Effect.exit);
              if (Exit.isSuccess(exit)) return;
              const failure = Cause.squash(exit.cause);
              if (!isBridgeError(failure) || !transientLinkErrors.has(failure)) return;
            }
          }).pipe(Effect.forkIn(bridgeScope));
        }),
      );
  });

  const listDevices = Effect.gen(function* () {
    const [storedLink, config] = yield* Effect.all([readLink, readConfig]);
    const relayUrl = storedLink?.relayUrl ?? normalizeRelayUrl(config.relayUrl);
    if (relayUrl === null) {
      return yield* new BridgeError({ message: "The T3 Connect relay URL must be HTTPS." });
    }
    const token = yield* validToken;
    const listed = yield* relayRequest({
      method: "GET",
      url: `${relayUrl}/v1/environments`,
      bearer: token.accessToken,
      schema: ListEnvironmentsResponse,
    }).pipe(Effect.mapError(toBridgeError));
    const self = yield* ctx.environment.environmentId;
    const devices = yield* Effect.forEach(
      listed.environments,
      (environment) =>
        answersAs(environment.endpoint.httpBaseUrl, environment.environmentId).pipe(
          Effect.map((online) => ({
            environmentId: environment.environmentId,
            label: environment.label,
            httpBaseUrl: environment.endpoint.httpBaseUrl,
            current: environment.environmentId === self,
            online,
          })),
        ),
      { concurrency: "unbounded" },
    );
    return { devices } satisfies BridgeDeviceList;
  });

  const dpopKey = Effect.gen(function* () {
    const existing = yield* readJson(KEYS.dpopKey, DpopKey);
    if (Option.isSome(existing)) return existing.value;
    const created = yield* generateDpopKey;
    yield* writeJson(KEYS.dpopKey, DpopKey, created);
    return created;
  });

  /** A one-time pairing code from another machine on the account, so the app needs no code. */
  const pair = Effect.fn("bridge.pair")(function* (environmentId: EnvironmentId) {
    const [storedLink, config] = yield* Effect.all([readLink, readConfig]);
    const relayUrl = storedLink?.relayUrl ?? normalizeRelayUrl(config.relayUrl);
    if (relayUrl === null) {
      return yield* new BridgeError({ message: "The T3 Connect relay URL must be HTTPS." });
    }
    const [token, key, descriptor] = yield* Effect.all([
      validToken,
      dpopKey,
      ctx.environment.descriptor,
    ]);
    return yield* pairThroughRelay({
      relayUrl,
      relayIssuer: storedLink?.relayIssuer ?? relayUrl,
      cloudToken: token.accessToken,
      refreshCloudToken: readValidToken(token.accessToken).pipe(
        Effect.map((fresh) => fresh.accessToken),
      ),
      environmentId,
      key,
      label: descriptor.label,
    });
  });

  const cancelSignIn = Effect.gen(function* () {
    const fiber = signInFiber;
    signInFiber = null;
    if (fiber !== null) yield* Fiber.interrupt(fiber);
    yield* Ref.update(state, (current) => ({ ...current, pendingSignIn: null }));
  });

  const signIn = Effect.gen(function* () {
    if ((yield* Ref.get(state)).pendingSignIn !== null) return;
    const config = yield* readConfig;
    const authorization: DeviceAuthorization = yield* startDeviceAuthorization(config);
    yield* setState({
      pendingSignIn: {
        verificationUrl: authorization.verificationUrl,
        userCode: authorization.userCode,
      },
      error: null,
    });
    signInFiber = yield* pollDeviceToken(config, authorization).pipe(
      Effect.flatMap((token) => writeJson(KEYS.token, StoredToken, token)),
      Effect.andThen(setState({ pendingSignIn: null })),
      // Signing in is only ever for linking, so finish the job.
      Effect.andThen(link),
      Effect.catch((error) => setState({ pendingSignIn: null, error: error.message })),
      Effect.ensuring(Effect.sync(() => (signInFiber = null))),
      Effect.forkIn(bridgeScope),
    );
  });

  const signOut = Effect.gen(function* () {
    yield* cancelSignIn;
    yield* unlink;
    yield* ctx.storage.remove(KEYS.token);
    yield* setState({ error: null });
  });

  const setConfig = Effect.fn("bridge.setConfig")(function* (patch: BridgeConfigPatch) {
    const current = yield* readConfig;
    const next = { ...current, ...patch };
    if (normalizeRelayUrl(next.relayUrl) === null) {
      return yield* new BridgeError({ message: "The relay URL must be an HTTPS origin." });
    }
    yield* writeJson(KEYS.config, BridgeConfig, next);
  });

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1_000)));

  const reject = (status: number, message: string) =>
    Effect.succeed({ status, body: { _tag: "EnvironmentHttpError", message } });

  /** Verifies a relay-signed proof against the link's mint key and spends its jti and nonce. */
  const verifyRelayProof = Effect.fn("bridge.verifyRelayProof")(function* <
    A extends { jti: string; nonce: string; iat: number; exp: number },
  >(
    body: unknown,
    schema: Schema.Codec<A, unknown>,
    typ: string,
    accept: (claims: A, context: { environmentId: string; cloudUserId: string }) => boolean,
  ) {
    const request = decodeProofRequest(body);
    const storedLink = yield* readLink.pipe(Effect.orElseSucceed(() => null));
    if (Option.isNone(request) || storedLink === null) return null;
    const environmentId = yield* ctx.environment.environmentId;
    const claims = yield* verifyJwt(schema, {
      publicKeyPem: storedLink.cloudMintPublicKey,
      token: request.value.proof,
      typ,
      issuer: normalizeIssuer(storedLink.relayIssuer),
      audience: `t3-env:${environmentId}`,
    }).pipe(Effect.option);
    if (
      Option.isNone(claims) ||
      !hasBoundedLifetime({ ...claims.value, nowSeconds: yield* nowSeconds }) ||
      !accept(claims.value, { environmentId, cloudUserId: storedLink.cloudUserId })
    ) {
      return null;
    }
    const fresh = consumeReplay(
      [`${typ}:jti:${claims.value.jti}`, `${typ}:nonce:${claims.value.nonce}`],
      yield* Clock.currentTimeMillis,
    );
    return fresh ? { claims: claims.value, storedLink, environmentId } : ("replayed" as const);
  });

  const health = Effect.fn("bridge.health")(
    function* (body: unknown) {
      const verified = yield* verifyRelayProof(
        body,
        HealthProofPayload,
        RELAY_HEALTH_REQUEST_TYP,
        (claims, context) =>
          claims.environmentId === context.environmentId &&
          claims.sub === context.cloudUserId &&
          hasExactScope(claims.scope, "environment:status"),
      );
      if (verified === null) return yield* reject(401, "Invalid T3 Connect health request.");
      if (verified === "replayed") return yield* reject(409, "Health request already used.");
      const keys = yield* signingKey;
      const descriptor = yield* ctx.environment.descriptor;
      const issuedAt = yield* nowSeconds;
      const checkedAt = isoFromSeconds(issuedAt);
      const proof = yield* signJwt({
        privateKeyPem: keys.privateKey,
        typ: RELAY_HEALTH_RESPONSE_TYP,
        payload: {
          iss: `t3-env:${verified.environmentId}`,
          aud: normalizeIssuer(verified.storedLink.relayIssuer),
          sub: verified.environmentId,
          jti: yield* uuid,
          iat: issuedAt,
          exp: issuedAt + 5 * 60,
          environmentId: verified.environmentId,
          requestNonce: verified.claims.nonce,
          status: "online",
          descriptor,
          checkedAt,
        },
      });
      return {
        status: 200,
        body: {
          environmentId: verified.environmentId,
          status: "online",
          descriptor,
          checkedAt,
          proof,
        },
      };
    },
    Effect.catch((error) => reject(500, error.message)),
  );

  const mintCredential = Effect.fn("bridge.mintCredential")(
    function* (body: unknown) {
      const verified = yield* verifyRelayProof(
        body,
        MintCredentialProofPayload,
        RELAY_MINT_REQUEST_TYP,
        (claims, context) =>
          claims.environmentId === context.environmentId &&
          claims.sub === context.cloudUserId &&
          claims.cnf.jkt === claims.clientProofKeyThumbprint &&
          hasExactScope(claims.scope, "environment:connect"),
      );
      if (verified === null) return yield* reject(401, "Invalid T3 Connect mint request.");
      if (verified === "replayed") return yield* reject(409, "Mint request already used.");
      const issued = yield* ctx.deviceAccess.issueCredential({
        proofKeyThumbprint: verified.claims.clientProofKeyThumbprint,
        label: "T3 Connect",
      });
      const keys = yield* signingKey;
      const issuedAt = yield* nowSeconds;
      const proof = yield* signJwt({
        privateKeyPem: keys.privateKey,
        typ: RELAY_MINT_RESPONSE_TYP,
        payload: {
          iss: `t3-env:${verified.environmentId}`,
          aud: normalizeIssuer(verified.storedLink.relayIssuer),
          sub: verified.environmentId,
          jti: yield* uuid,
          iat: issuedAt,
          exp: Math.floor(issued.expiresAt.epochMilliseconds / 1_000),
          environmentId: verified.environmentId,
          clientProofKeyThumbprint: verified.claims.clientProofKeyThumbprint,
          requestNonce: verified.claims.nonce,
          credential: issued.credential,
        },
      });
      return {
        status: 200,
        body: {
          credential: issued.credential,
          expiresAt: DateTime.formatIso(issued.expiresAt),
          proof,
        },
      };
    },
    Effect.catch((error) => reject(500, error.message)),
  );

  /** Relinks a link that was active when the bridge last stopped; its tunnel was released. */
  const startupGeneration = linkRetryGeneration;
  const resume = Effect.gen(function* () {
    const wanted = yield* ctx.storage.get(KEYS.wantLinked);
    if (Option.isNone(wanted)) return;
    yield* retryLink(startupGeneration).pipe(
      Effect.retry({
        while: (error) => transientLinkErrors.has(error),
        schedule: Schedule.exponential("5 seconds"),
        times: 8,
      }),
      Effect.ignore,
    );
  });

  yield* publishStatus;
  if (active) {
    yield* Effect.addFinalizer(() =>
      cancelSignIn.pipe(Effect.andThen(provided(releaseTunnel)), Effect.ignore),
    );
    yield* resume.pipe(Effect.forkIn(bridgeScope));
  }

  const withStatus = <E>(effect: Effect.Effect<void, E, BridgeServices>) =>
    provided(effect.pipe(Effect.andThen(publishStatus), Effect.andThen(status)));

  return {
    readLink,
    guestHostname: Ref.get(state).pipe(
      Effect.map((current) =>
        tunnelScope !== null && current.tunnel === "connected" ? current.guestHostname : null,
      ),
    ),
    readConfig,
    signingKey: provided(signingKey),
    routes: {
      health: ((body) => provided(health(body))) satisfies BridgeRouteHandler,
      mintCredential: ((body) => provided(mintCredential(body))) satisfies BridgeRouteHandler,
    },
    actions: {
      status: () => provided(status),
      signIn: () => withStatus(signIn),
      cancelSignIn: () => withStatus(cancelSignIn),
      signOut: () => withStatus(signOut),
      link: () => withStatus(linkWithRetry),
      unlink: () => withStatus(unlink),
      setConfig: (patch: BridgeConfigPatch) => withStatus(setConfig(patch)),
      listDevices: () => provided(listDevices),
      pair: (environmentId: EnvironmentId) => provided(pair(environmentId)),
    },
  };
});
