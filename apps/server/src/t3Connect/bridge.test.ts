import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ActivityState } from "./context.ts";
import { BridgeContext } from "./context.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import { guestTunnelHostname, makeBridge, makeReplayGuard } from "./bridge.ts";
import * as Cloudflared from "./cloudflared.ts";
import * as RouteIngress from "./routeIngress.ts";
import { classifyConnectorLine } from "./cloudflared.ts";
import { generateKeyPair, hasBoundedLifetime, signJwt, verifyJwt } from "./jwt.ts";
import { clerkFrontendApiUrl, identityFromIdToken } from "./oauth.ts";
import { needsConfirmation, publishIdentity, toRelayState } from "./push.ts";
import { describeRefusal, normalizeRelayUrl, parseLocalOrigin, relayRequest } from "./relay.ts";
import { LinkResponse, RELAY_MINT_REQUEST_TYP, RELAY_MINT_RESPONSE_TYP } from "./relayProtocol.ts";

const ENVIRONMENT_ID = EnvironmentId.make("env-1");
const RELAY_ISSUER = "https://relay.example";
const decodeMintBody = Schema.decodeUnknownEffect(
  Schema.Struct({ credential: Schema.String, proof: Schema.String }),
);
const ResponseClaims = Schema.Struct({ requestNonce: Schema.String });
const decodeStoredKeys = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ publicKey: Schema.String })),
);

describe("public config", () => {
  it("derives Clerk's Frontend API from upstream's publishable key", () => {
    assert.strictEqual(
      clerkFrontendApiUrl("pk_live_Y2xlcmsudDMuY29kZXMk"),
      "https://clerk.t3.codes",
    );
    assert.isNull(clerkFrontendApiUrl("pk_live_not-base64!"));
  });

  it("accepts only bare HTTPS relay origins", () => {
    assert.strictEqual(normalizeRelayUrl("https://relay.t3.codes/"), "https://relay.t3.codes");
    assert.isNull(normalizeRelayUrl("http://relay.t3.codes"));
    assert.isNull(normalizeRelayUrl("https://relay.t3.codes/v1"));
  });

  it("signs the server's own loopback origin", () => {
    assert.deepStrictEqual(parseLocalOrigin("http://[::1]:3773").origin, {
      localHttpHost: "::1",
      localHttpPort: 3773,
    });
  });

  it("reads the account from an ID token", () => {
    const payload = Buffer.from(JSON.stringify({ email: "a@example.com" })).toString("base64url");
    assert.strictEqual(identityFromIdToken(`x.${payload}.y`), "a@example.com");
    assert.isNull(identityFromIdToken(undefined));
  });
});

describe("cloudflared output", () => {
  it("only offers the linked HTTPS host routed to this environment for guest links", () => {
    const hostname = "prod-this.t3coderelay.com";
    const endpoint = `https://${hostname}`;
    const ingress = "http://127.0.0.1:41000";
    const rules = [
      { hostname: "prod-other.t3coderelay.com", service: "http://127.0.0.1:41001" },
      { hostname, service: ingress },
      { service: "http_status:404" },
    ];
    assert.equal(guestTunnelHostname(endpoint, ingress, rules), hostname);
    assert.isNull(
      guestTunnelHostname(endpoint, ingress, [
        { hostname: "*.t3coderelay.com", service: "http_status:404" },
        ...rules,
      ]),
    );
    assert.isNull(guestTunnelHostname("https://prod-other.t3coderelay.com", ingress, rules));
    assert.isNull(
      guestTunnelHostname(endpoint, ingress, [{ hostname, service: ingress, path: "/api" }]),
    );
    for (const url of [
      `http://${hostname}`,
      `${endpoint}/other`,
      `https://user@${hostname}`,
      "https://localhost",
      "https://*.t3coderelay.com",
    ]) {
      assert.isNull(
        guestTunnelHostname(url, ingress, [{ hostname: new URL(url).hostname, service: ingress }]),
      );
    }
  });

  it("classifies registration, rejection and metrics lines", () => {
    assert.strictEqual(
      classifyConnectorLine(
        "2026-01-01 INF Registered tunnel connection connIndex=0 protocol=quic",
      ),
      "connected",
    );
    assert.strictEqual(
      classifyConnectorLine('ERR Register tunnel error from server side error="Unauthorized: bad"'),
      "rejected",
    );
    assert.strictEqual(
      classifyConnectorLine("INF Starting metrics server on 127.0.0.1:4567/metrics"),
      "metrics",
    );
  });
});

describe("proof checks", () => {
  it("rejects long-lived or future proofs", () => {
    assert.isTrue(hasBoundedLifetime({ iat: 100, exp: 160, nowSeconds: 100 }));
    assert.isFalse(hasBoundedLifetime({ iat: 100, exp: 1_000, nowSeconds: 100 }));
    assert.isFalse(hasBoundedLifetime({ iat: 500, exp: 560, nowSeconds: 100 }));
  });

  it("spends each guard key once", () => {
    const consume = makeReplayGuard();
    assert.isTrue(consume(["a", "b"], 0));
    assert.isFalse(consume(["b"], 1));
    assert.isTrue(consume(["b"], 11 * 60_000));
  });
});

describe("activity publishing", () => {
  const state: ActivityState = {
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-1"),
    projectTitle: "Project",
    threadTitle: "Thread",
    phase: "running",
    headline: "Working",
    modelTitle: "model",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deepLink: "/threads/env-1/thread-1",
  };

  it("ignores timestamp-only changes and holds completions", () => {
    assert.strictEqual(
      publishIdentity(state),
      publishIdentity({ ...state, updatedAt: "2026-01-02T00:00:00.000Z" }),
    );
    assert.isTrue(needsConfirmation(null));
    assert.isTrue(needsConfirmation({ ...state, phase: "completed" }));
    assert.isFalse(needsConfirmation(state));
  });

  it("drops states the relay would reject", () => {
    assert.isTrue(Option.isSome(toRelayState(state)));
    assert.isTrue(Option.isNone(toRelayState({ ...state, threadTitle: "" })));
  });
});

const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);
const layerWithHttp = (http: HttpClient.HttpClient) =>
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http));

const makeTestContext = (storage: Map<string, string>, issued: Array<string> = []) => {
  return BridgeContext.of({
    dataDir: "/nonexistent",
    routeSecret: "test-route-secret",
    storage: {
      get: (key) => Effect.succeed(Option.fromNullishOr(storage.get(key))),
      set: (key, value) => Effect.sync(() => void storage.set(key, value)),
      remove: (key) => Effect.sync(() => void storage.delete(key)),
    },
    reportStatus: Effect.void,
    environment: {
      environmentId: Effect.succeed(ENVIRONMENT_ID),
      descriptor: Effect.die("unused"),
      localOrigin: Effect.succeed("http://127.0.0.1:3773"),
    },
    deviceAccess: {
      issueCredential: ({ proofKeyThumbprint }) =>
        DateTime.now.pipe(
          Effect.map((now) => {
            issued.push(proofKeyThumbprint);
            return {
              credential: "pairing-credential",
              expiresAt: DateTime.add(now, { minutes: 2 }),
            };
          }),
        ),
      revokeAll: Effect.void,
    },
    agentActivity: {
      changes: Stream.empty,
      read: () => Effect.succeed(null),
      activeThreadIds: Effect.succeed([]),
    },
  });
};

const mintProof = (input: {
  readonly privateKeyPem: string;
  readonly nonce: string;
  readonly scope?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    return yield* signJwt({
      privateKeyPem: input.privateKeyPem,
      typ: RELAY_MINT_REQUEST_TYP,
      payload: {
        iss: RELAY_ISSUER,
        aud: `t3-env:${ENVIRONMENT_ID}`,
        sub: "user_1",
        jti: `jti-${input.nonce}`,
        iat: now,
        exp: now + 60,
        environmentId: ENVIRONMENT_ID,
        clientProofKeyThumbprint: "thumb",
        cnf: { jkt: "thumb" },
        nonce: input.nonce,
        scope: input.scope ?? ["environment:connect"],
      },
    });
  });

describe("relay requests", () => {
  it.live("mints a device credential only for a fresh, relay-signed proof", () =>
    Effect.gen(function* () {
      const relayKeys = yield* generateKeyPair;
      const storage = new Map<string, string>([
        [
          "link",
          JSON.stringify({
            relayUrl: RELAY_ISSUER,
            relayIssuer: RELAY_ISSUER,
            cloudUserId: "user_1",
            environmentCredential: "credential",
            cloudMintPublicKey: relayKeys.publicKey,
            endpointRuntime: null,
          }),
        ],
      ]);
      const issued: Array<string> = [];
      const context = makeTestContext(storage, issued);

      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, context),
      );
      const proof = yield* mintProof({ privateKeyPem: relayKeys.privateKey, nonce: "n1" });
      const minted = yield* bridge.routes.mintCredential({ proof });
      assert.strictEqual(minted.status, 200);
      assert.deepStrictEqual(issued, ["thumb"]);

      const body = yield* decodeMintBody(minted.body);
      assert.strictEqual(body.credential, "pairing-credential");
      const environmentKeys = yield* decodeStoredKeys(storage.get("signing-key"));
      const response = yield* verifyJwt(ResponseClaims, {
        publicKeyPem: environmentKeys.publicKey,
        token: body.proof,
        typ: RELAY_MINT_RESPONSE_TYP,
        issuer: `t3-env:${ENVIRONMENT_ID}`,
        audience: RELAY_ISSUER,
      });
      assert.strictEqual(response.requestNonce, "n1");

      const replayed = yield* bridge.routes.mintCredential({ proof });
      assert.strictEqual(replayed.status, 409);
      const wrongScope = yield* mintProof({
        privateKeyPem: relayKeys.privateKey,
        nonce: "n2",
        scope: ["environment:status"],
      }).pipe(Effect.flatMap((token) => bridge.routes.mintCredential({ proof: token })));
      assert.strictEqual(wrongScope.status, 401);
      const forged = yield* generateKeyPair.pipe(
        Effect.flatMap((keys) => mintProof({ privateKeyPem: keys.privateKey, nonce: "n3" })),
        Effect.flatMap((token) => bridge.routes.mintCredential({ proof: token })),
      );
      assert.strictEqual(forged.status, 401);
      assert.deepStrictEqual(issued, ["thumb"]);
    }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
  );
});

describe("link refusals", () => {
  const refusal = (reason: string, traceId?: string) =>
    JSON.stringify({
      _tag: "RelayEnvironmentLinkProofInvalidError",
      reason,
      ...(traceId === undefined ? {} : { traceId }),
    });

  it("gives every reason its own sentence for the panel", () => {
    const reasons = [
      "environment_key_mismatch",
      "invalid_signature_or_scope",
      "descriptor_mismatch",
      "replayed_nonce",
      "challenge_invalid",
      "origin_not_allowed",
      "endpoint_not_secure",
    ];
    const messages = reasons.map((reason) =>
      describeRefusal({ _tag: "RelayEnvironmentLinkProofInvalidError", reason }),
    );
    assert.strictEqual(new Set(messages).size, reasons.length);
    const mismatch = describeRefusal({
      _tag: "RelayEnvironmentLinkProofInvalidError",
      reason: "environment_key_mismatch",
      traceId: "trace-1",
    });
    assert.include(mismatch, "already linked with a different key");
    assert.include(mismatch, "Unlink it here and link again, or restore the old key");
    assert.include(mismatch, "environment_key_mismatch");
    assert.include(mismatch, "trace-1");
    assert.notInclude(messages[5], "different key");
    const rejected = describeRefusal({
      _tag: "RelayAuthInvalidError",
      reason: "invalid_bearer",
      traceId: "trace-2",
    });
    assert.include(rejected, "Sign in again");
    assert.include(rejected, "trace-2");
    const unknown = describeRefusal({ _tag: "RelayBadRequestError", reason: "new_reason" });
    assert.include(unknown, "RelayBadRequestError");
    assert.include(unknown, "new_reason");
    assert.strictEqual(
      describeRefusal({ _tag: "RelayBadRequestError" }),
      "T3 Connect refused the request (RelayBadRequestError).",
    );
  });

  it.live("carries the relay's reason into the failure message", () => {
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(refusal("environment_key_mismatch", "trace-1"), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const error = yield* relayRequest({
        method: "POST",
        url: `${RELAY_ISSUER}/v1/client/environment-links`,
        bearer: "token",
        body: { proof: "x" },
        schema: LinkResponse,
      }).pipe(Effect.flip);
      assert.include(error.message, "environment_key_mismatch");
      assert.include(error.message, "already linked with a different key");
      assert.include(error.message, "trace-1");
    }).pipe(Effect.provide(layerWithHttp(http)));
  });
});

describe("unlinking", () => {
  it.live("asks the relay even when this home has no stored link", () => {
    const requests: Array<{ readonly method: string; readonly url: string }> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push({ method: request.method, url: request.url });
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }),
    );
    return Effect.gen(function* () {
      const now = yield* DateTime.now;
      const storage = new Map<string, string>([
        ["config", JSON.stringify({ relayUrl: "https://relay.example" })],
        [
          "token",
          JSON.stringify({
            accessToken: "access",
            refreshToken: "refresh",
            expiresAtEpochMs: now.epochMilliseconds + 60 * 60_000,
            identity: "me@example.com",
          }),
        ],
      ]);
      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(storage)),
      );
      const status = yield* bridge.actions.unlink();
      assert.isFalse(status.linked);
      assert.isNull(status.error);
      assert.deepEqual(requests, [
        { method: "DELETE", url: "https://relay.example/v1/client/environment-links/env-1" },
      ]);
      assert.isFalse(storage.has("link"));
      assert.isFalse(storage.has("want-linked"));
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });
});

describe("link retries", () => {
  const signedIn = () =>
    DateTime.now.pipe(
      Effect.map(
        (now) =>
          new Map<string, string>([
            ["config", JSON.stringify({ relayUrl: "https://relay.example" })],
            [
              "token",
              JSON.stringify({
                accessToken: "access",
                refreshToken: "refresh",
                expiresAtEpochMs: now.epochMilliseconds + 60 * 60_000,
                identity: "me@example.com",
              }),
            ],
          ]),
      ),
    );

  it.effect("publishes the local guest host only for the lifetime of the matching connector", () =>
    Effect.gen(function* () {
      const ingress = "http://127.0.0.1:43210";
      const hostname = "prod-current.t3coderelay.com";
      const keys = yield* generateKeyPair;
      let environmentId = "other";
      let registered = false;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          const response =
            path === "/config"
              ? { config: { ingress: registered ? [{ hostname, service: ingress }] : [] } }
              : path.endsWith("link-challenges")
                ? { challenge: "challenge", expiresAt: "2030-01-01T00:00:00Z" }
                : {
                    ok: true,
                    environmentId,
                    cloudUserId: "test",
                    relayIssuer: RELAY_ISSUER,
                    endpoint: {
                      providerKind: "cloudflare_tunnel",
                      httpBaseUrl: `https://${hostname}`,
                      wsBaseUrl: `wss://${hostname}`,
                    },
                    endpointRuntime: { providerKind: "cloudflare_tunnel", connectorToken: "fake" },
                    cloudMintPublicKey: keys.publicKey,
                    environmentCredential: "fake",
                  };
          return HttpClientResponse.fromWeb(request, Response.json(response));
        }),
      );
      using _ingress = vi
        .spyOn(RouteIngress, "makeRouteIngress")
        .mockReturnValue(Effect.succeed(ingress));
      using _binary = vi
        .spyOn(Cloudflared, "ensureCloudflared")
        .mockReturnValue(Effect.succeed("fake"));
      using _connector = vi.spyOn(Cloudflared, "spawnConnector").mockImplementation(({ onLine }) =>
        Effect.gen(function* () {
          yield* onLine("Starting metrics server on 127.0.0.1:4567/metrics");
          yield* onLine("Registered tunnel connection");
          return yield* Effect.never;
        }),
      );
      const context = makeTestContext(yield* signedIn());
      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, {
          ...context,
          environment: {
            ...context.environment,
            descriptor: Effect.succeed({
              environmentId: ENVIRONMENT_ID,
              label: "This machine",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          },
        }),
        Effect.provideService(HttpClient.HttpClient, http),
      );
      yield* Effect.flip(bridge.actions.link());
      assert.isNull(yield* bridge.guestHostname);
      environmentId = ENVIRONMENT_ID;
      yield* bridge.actions.link();
      yield* TestClock.adjust("1 second");
      assert.isNull(yield* bridge.guestHostname);
      registered = true;
      yield* TestClock.adjust("1 second");
      assert.equal(yield* bridge.guestHostname, hostname);
      yield* bridge.actions.unlink();
      assert.isNull(yield* bridge.guestHostname);
    }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
  );

  it.effect("keeps the saved sign-in when refresh times out during restart", () => {
    const paths: string[] = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        paths.push(new URL(request.url).pathname);
        const response =
          paths.length === 1
            ? new Response("", { status: 408 })
            : paths.length === 2
              ? Response.json({ access_token: "fresh", expires_in: 3600 })
              : new Response("", { status: 403 });
        return HttpClientResponse.fromWeb(request, response);
      }),
    );
    return Effect.gen(function* () {
      const storage = yield* signedIn();
      storage.set("want-linked", "true");
      yield* TestClock.adjust("1 hour");
      yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(storage)),
      );
      yield* TestClock.adjust("6 seconds");
      assert.deepStrictEqual(paths, [
        "/oauth/token",
        "/oauth/token",
        "/v1/client/environment-link-challenges",
      ]);
      assert.isTrue(storage.has("token"));
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });

  it.effect("resumes a saved link after a relay outage but stops retrying on refusal", () => {
    const responses: number[] = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const status = responses.length === 0 ? 504 : 403;
        responses.push(status);
        return HttpClientResponse.fromWeb(request, new Response("", { status }));
      }),
    );
    return Effect.gen(function* () {
      const storage = yield* signedIn();
      storage.set("want-linked", "true");
      yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(storage)),
      );
      yield* TestClock.adjust("4 seconds");
      assert.deepStrictEqual(responses, [504]);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(responses, [504, 403]);
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(responses, [504, 403]);
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });

  it.effect("does not resume a saved link after the user unlinks during startup backoff", () => {
    const methods: string[] = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        methods.push(request.method);
        return HttpClientResponse.fromWeb(request, new Response("", { status: 504 }));
      }),
    );
    return Effect.gen(function* () {
      const storage = yield* signedIn();
      storage.set("want-linked", "true");
      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(storage)),
      );
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(methods, ["POST"]);
      yield* bridge.actions.unlink();
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(methods, ["POST", "DELETE"]);
      assert.isFalse(storage.has("want-linked"));
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });

  it.effect("tries again three times, a minute apart, when T3 Connect is unavailable", () => {
    const requests: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request.url);
        return HttpClientResponse.fromWeb(request, new Response("", { status: 504 }));
      }),
    );
    return Effect.gen(function* () {
      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(yield* signedIn())),
      );
      const first = yield* bridge.actions.link().pipe(Effect.flip);
      assert.include(first.message, "HTTP 504");
      const afterFirst = requests.length;
      assert.isAtLeast(afterFirst, 1);
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(requests.length, afterFirst);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        yield* TestClock.adjust(attempt === 1 ? "1 second" : "1 minute");
        assert.strictEqual(requests.length, afterFirst * (attempt + 1));
      }
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(requests.length, afterFirst * 4);
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });

  it.effect("an unlink ends the retries", () => {
    const requests: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request.method);
        return HttpClientResponse.fromWeb(request, new Response("", { status: 504 }));
      }),
    );
    return Effect.gen(function* () {
      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(yield* signedIn())),
      );
      yield* bridge.actions.link().pipe(Effect.flip);
      yield* bridge.actions.unlink();
      const afterUnlink = requests.length;
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(requests.length, afterUnlink);
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });

  it.effect("a newer link request replaces the retries of an older one", () => {
    const requests: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request.url);
        return HttpClientResponse.fromWeb(request, new Response("", { status: 504 }));
      }),
    );
    return Effect.gen(function* () {
      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(yield* signedIn())),
      );
      yield* bridge.actions.link().pipe(Effect.flip);
      const perAttempt = requests.length;
      yield* bridge.actions.link().pipe(Effect.flip);
      yield* TestClock.adjust("10 minutes");
      // Two requests of their own, then three retries from the newer one only.
      assert.strictEqual(requests.length, perAttempt * 5);
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });

  it.effect("does not retry a refusal", () => {
    const requests: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request.url);
        return HttpClientResponse.fromWeb(request, new Response("", { status: 403 }));
      }),
    );
    return Effect.gen(function* () {
      const bridge = yield* makeBridge(Effect.void).pipe(
        Effect.provideService(BridgeContext, makeTestContext(yield* signedIn())),
      );
      yield* bridge.actions.link().pipe(Effect.flip);
      const afterFirst = requests.length;
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(requests.length, afterFirst);
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });
});

describe("listing devices", () => {
  it.live("lists the account's environments and whether each answers as itself", () => {
    const requests: Array<{ readonly method: string; readonly url: string }> = [];
    const descriptor = (environmentId: string) => ({
      environmentId,
      label: environmentId,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    });
    const endpoint = (host: string) => ({
      httpBaseUrl: `https://${host}`,
      wsBaseUrl: `wss://${host}`,
      providerKind: "t3_relay",
    });
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push({ method: request.method, url: request.url });
        const url = new URL(request.url);
        if (url.origin === "https://relay.example") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              environments: [
                {
                  environmentId: "env-1",
                  label: "This one",
                  endpoint: endpoint("self.example"),
                  linkedAt: "2026-01-01T00:00:00.000Z",
                },
                {
                  environmentId: "env-2",
                  label: "Box",
                  endpoint: endpoint("box.example"),
                  linkedAt: "2026-01-01T00:00:00.000Z",
                },
                {
                  environmentId: "env-3",
                  label: "Moved",
                  endpoint: endpoint("moved.example"),
                  linkedAt: "2026-01-01T00:00:00.000Z",
                },
              ],
            }),
          );
        }
        // moved.example now answers as another environment.
        const answers = { "self.example": "env-1", "box.example": "env-2" }[url.hostname];
        return HttpClientResponse.fromWeb(
          request,
          Response.json(descriptor(answers ?? "env-other")),
        );
      }),
    );
    return Effect.gen(function* () {
      const now = yield* DateTime.now;
      const storage = new Map<string, string>([
        ["config", JSON.stringify({ relayUrl: "https://relay.example" })],
        [
          "token",
          JSON.stringify({
            accessToken: "access",
            refreshToken: "refresh",
            expiresAtEpochMs: now.epochMilliseconds + 60 * 60_000,
            identity: "me@example.com",
          }),
        ],
      ]);
      const bridge = yield* makeBridge(Effect.void, false).pipe(
        Effect.provideService(BridgeContext, makeTestContext(storage)),
      );
      const { devices } = yield* bridge.actions.listDevices();
      assert.deepStrictEqual(
        devices.map(({ environmentId, current, online }) => ({ environmentId, current, online })),
        [
          { environmentId: "env-1", current: true, online: true },
          { environmentId: "env-2", current: false, online: true },
          { environmentId: "env-3", current: false, online: false },
        ],
      );
      assert.deepEqual(requests[0], {
        method: "GET",
        url: "https://relay.example/v1/environments",
      });
    }).pipe(Effect.scoped, Effect.provide(layerWithHttp(http)));
  });
});
