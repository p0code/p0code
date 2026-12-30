// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's crypto has no P-256 signing.
import * as NodeCrypto from "node:crypto";

import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthPairingCredentialResult,
  AuthTokenExchangeGrantType,
  type BridgePairResult,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { computeDpopAccessTokenHash, computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import { DpopPublicJwk, normalizeDpopHtu } from "@t3tools/shared/dpopCommon";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BridgeError } from "./context.ts";
import { ManagedEndpoint } from "./relayProtocol.ts";
import { relayRequest } from "./relay.ts";

/**
 * Pairing with another machine on the T3 Connect account without a code. The bridge does what a
 * T3 Connect client does (relay DPoP token, relay connect, the machine's own token exchange), then
 * asks that machine for an ordinary one-time pairing code, which the app redeems like any other.
 */

/** The P-256 key the bridge proves itself with to the relay and the machines it pairs with. */
export const DpopKey = Schema.Struct({ privateKeyPem: Schema.String, publicJwk: DpopPublicJwk });
export type DpopKey = typeof DpopKey.Type;

const decodePublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);
const isBridgeError = Schema.is(BridgeError);

export const generateDpopKey = Effect.gen(function* () {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { kty, crv, x, y } = publicKey.export({ format: "jwk" });
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicJwk: yield* decodePublicJwk({ kty, crv, x, y }),
  } satisfies DpopKey;
}).pipe(
  Effect.mapError((cause) => new BridgeError({ message: "Could not create a proof key.", cause })),
);

const encodeSegment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** An RFC 9449 proof for one request; `accessToken` binds it to the token it is sent with. */
const dpopProof = Effect.fn("bridge.dpopProof")(function* (
  key: DpopKey,
  input: { readonly method: string; readonly url: string; readonly accessToken?: string },
) {
  const random = yield* SecureRandom.SecureRandom;
  const header = encodeSegment({ typ: "dpop+jwt", alg: "ES256", jwk: key.publicJwk });
  const payload = encodeSegment({
    htm: input.method,
    htu: normalizeDpopHtu(input.url) ?? input.url,
    jti: yield* random.uuidV4(),
    iat: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
    ...(input.accessToken === undefined
      ? {}
      : { ath: computeDpopAccessTokenHash(input.accessToken) }),
  });
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: key.privateKeyPem,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${payload}.${signature}`;
});

const RelayDpopToken = Schema.Struct({ access_token: Schema.String, token_type: Schema.String });
const RelayConnectResponse = Schema.Struct({
  environmentId: EnvironmentId,
  endpoint: ManagedEndpoint,
  credential: Schema.String,
});
const TargetErrorBody = Schema.Struct({ code: Schema.optional(Schema.String) });

/** Whether `httpBaseUrl` answers as `environmentId`: the descriptor read any client makes first. */
export const answersAs = Effect.fn("bridge.answersAs")(
  function* (httpBaseUrl: string, environmentId: string) {
    const url = new URL("/.well-known/t3/environment", httpBaseUrl);
    // The relay supplies this address, and a pairing credential goes to it next.
    if (url.protocol !== "https:") return false;
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(url);
    const descriptor = yield* HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)(
      response,
    );
    return descriptor.environmentId === environmentId;
  },
  Effect.timeout(Duration.seconds(3)),
  Effect.orElseSucceed(() => false),
);

/** A request to the machine being paired with, whose refusals read differently from the relay's. */
const targetRequest = Effect.fn("bridge.autoPair.target")(
  function* <A, I>(input: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly form?: Readonly<Record<string, string>>;
    readonly body?: unknown;
    readonly schema: Schema.Codec<A, I>;
  }) {
    const client = yield* HttpClient.HttpClient;
    const base = HttpClientRequest.post(input.url).pipe(
      HttpClientRequest.setHeaders(input.headers),
    );
    const request =
      input.form !== undefined
        ? HttpClientRequest.bodyUrlParams(base, input.form)
        : yield* HttpClientRequest.bodyJson(base, input.body ?? {});
    const response = yield* client.execute(request);
    if (response.status >= 200 && response.status < 300) {
      return yield* HttpClientResponse.schemaBodyJson(input.schema)(response);
    }
    const body = yield* HttpClientResponse.schemaBodyJson(TargetErrorBody)(response).pipe(
      Effect.option,
    );
    const code = Option.isSome(body) ? body.value.code : undefined;
    return yield* new BridgeError({
      message:
        code === "connect_approval_pending"
          ? "That machine has to approve this one first. Approve it there, then try again."
          : `That machine refused to pair (HTTP ${response.status}${code ? `, ${code}` : ""}).`,
    });
  },
  (effect) => effect.pipe(Effect.timeout("10 seconds")),
  Effect.mapError((cause) =>
    isBridgeError(cause)
      ? cause
      : new BridgeError({ message: "Could not reach that machine through T3 Connect." }),
  ),
);

export const pairThroughRelay = Effect.fn("bridge.pairThroughRelay")(function* (input: {
  readonly relayUrl: string;
  readonly relayIssuer: string;
  readonly cloudToken: string;
  readonly refreshCloudToken: Effect.Effect<string, BridgeError, HttpClient.HttpClient>;
  readonly environmentId: EnvironmentId;
  readonly key: DpopKey;
  /** How the paired machine lists this one among its clients. */
  readonly label: string;
}) {
  const { key } = input;
  const relayFailed = (error: { readonly message: string }) =>
    new BridgeError({ message: error.message });

  const tokenUrl = `${input.relayUrl}/v1/client/dpop-token`;
  const exchange = Effect.fn("bridge.exchange")(function* (cloudToken: string) {
    return yield* relayRequest({
      method: "POST",
      url: tokenUrl,
      headers: { dpop: yield* dpopProof(key, { method: "POST", url: tokenUrl }) },
      form: {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: cloudToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        resource: input.relayIssuer,
        scope: "environment:connect",
        client_id: "t3-web",
      },
      schema: RelayDpopToken,
    });
  });
  // Retry only the initial exchange. A rejection can also mean a stale token.
  const relayToken = yield* exchange(input.cloudToken).pipe(
    Effect.catchIf(
      (error) => error.rejection === "unauthorized",
      () => input.refreshCloudToken.pipe(Effect.flatMap(exchange)),
    ),
    Effect.mapError((error) =>
      "reason" in error && error.reason === "invalid_bearer"
        ? new BridgeError({
            reason: "pairing_sign_in_rejected",
            message:
              "Your T3 Connect sign-in lists machines but cannot pair them automatically. Use a pairing code from the other machine.",
          })
        : relayFailed(error),
    ),
  );

  const connectUrl = `${input.relayUrl}/v1/environments/${encodeURIComponent(input.environmentId)}/connect`;
  const connected = yield* relayRequest({
    method: "POST",
    url: connectUrl,
    headers: {
      authorization: `DPoP ${relayToken.access_token}`,
      dpop: yield* dpopProof(key, {
        method: "POST",
        url: connectUrl,
        accessToken: relayToken.access_token,
      }),
    },
    body: { clientProofKeyThumbprint: computeDpopJwkThumbprint(key.publicJwk) },
    schema: RelayConnectResponse,
  }).pipe(Effect.mapError(relayFailed));

  const host = connected.endpoint.httpBaseUrl;
  if (
    connected.environmentId !== input.environmentId ||
    !(yield* answersAs(host, input.environmentId))
  ) {
    return yield* new BridgeError({
      message: "That machine is offline, or its address answered as a different machine.",
    });
  }

  const oauthUrl = new URL("/oauth/token", host).toString();
  const session = yield* targetRequest({
    url: oauthUrl,
    headers: { dpop: yield* dpopProof(key, { method: "POST", url: oauthUrl }) },
    form: {
      grant_type: AuthTokenExchangeGrantType,
      subject_token: connected.credential,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
      client_label: input.label,
    },
    schema: AuthAccessTokenResult,
  });

  const pairingUrl = new URL("/api/auth/pairing-token", host).toString();
  const pairing = yield* targetRequest({
    url: pairingUrl,
    headers:
      session.token_type === "DPoP"
        ? {
            authorization: `DPoP ${session.access_token}`,
            dpop: yield* dpopProof(key, {
              method: "POST",
              url: pairingUrl,
              accessToken: session.access_token,
            }),
          }
        : { authorization: `Bearer ${session.access_token}` },
    body: { label: input.label, expiresInSeconds: 300 },
    schema: AuthPairingCredentialResult,
  });

  return { host, pairingCode: pairing.credential } satisfies BridgePairResult;
});
