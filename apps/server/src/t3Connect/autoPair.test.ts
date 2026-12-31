import { EnvironmentId } from "@t3tools/contracts";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import { generateDpopKey, pairThroughRelay } from "./autoPair.ts";

const TARGET = EnvironmentId.make("env-2");
const BOX = "https://box.example";

const bodyText = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";

/** A relay and a machine that check every proof the way the real ones do. */
const fakeNetwork = (
  options: { readonly approvalPending?: boolean; readonly address?: string } = {},
) => {
  const seen: Array<string> = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const nowEpochSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      const proofOk = (request: HttpClientRequest.HttpClientRequest, accessToken?: string) =>
        verifyDpopProof({
          proof: request.headers["dpop"],
          method: request.method,
          url: request.url,
          nowEpochSeconds,
          ...(accessToken ? { expectedAccessToken: accessToken } : {}),
        }).ok;
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.origin}${url.pathname}`);
      const json = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (url.pathname === "/v1/client/dpop-token") {
        const form = new URLSearchParams(bodyText(request));
        if (form.get("subject_token") === "device-token") {
          return json({ _tag: "RelayAuthInvalidError", reason: "invalid_bearer" }, 401);
        }
        if (!proofOk(request) || form.get("subject_token") !== "cloud-token") {
          return json({ _tag: "RelayAuthError" }, 401);
        }
        return json({ access_token: "relay-at", token_type: "DPoP" });
      }
      if (url.pathname === `/v1/environments/${TARGET}/connect`) {
        if (request.headers["authorization"] !== "DPoP relay-at" || !proofOk(request, "relay-at")) {
          return json({ _tag: "RelayAuthError" }, 401);
        }
        return json({
          environmentId: TARGET,
          endpoint: {
            httpBaseUrl: options.address ?? BOX,
            wsBaseUrl: "wss://box.example",
            providerKind: "t3_relay",
          },
          credential: "relay-credential",
          expiresAt: "2030-01-01T00:00:00.000Z",
        });
      }
      if (url.pathname === "/.well-known/t3/environment") {
        return json({
          environmentId: TARGET,
          label: "Box",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        });
      }
      if (url.pathname === "/oauth/token") {
        const form = new URLSearchParams(bodyText(request));
        if (options.approvalPending) {
          return json({ code: "connect_approval_pending", traceId: "t" }, 403);
        }
        if (!proofOk(request) || form.get("subject_token") !== "relay-credential") {
          return json({ code: "invalid_credential" }, 401);
        }
        return json({
          access_token: "box-at",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "access:write",
        });
      }
      if (url.pathname === "/api/auth/pairing-token") {
        if (request.headers["authorization"] !== "DPoP box-at" || !proofOk(request, "box-at")) {
          return json({ code: "invalid_credential" }, 401);
        }
        return json({ id: "p1", credential: "PAIRCODE", expiresAt: "2030-01-01T00:00:00.000Z" });
      }
      return json({}, 404);
    }),
  );
  const layer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(HttpClient.HttpClient, http),
  );
  return { seen, layer };
};

const pairWith = (cloudToken: string, refreshCloudToken: Effect.Effect<string>) =>
  Effect.gen(function* () {
    return yield* pairThroughRelay({
      relayUrl: "https://relay.example",
      relayIssuer: "https://relay.example",
      cloudToken,
      refreshCloudToken,
      environmentId: TARGET,
      key: yield* generateDpopKey,
      label: "Laptop",
    });
  });

const pair = pairWith("cloud-token", Effect.die("Unexpected refresh"));
describe("pairing through T3 Connect", () => {
  it.effect("offers manual pairing after the refreshed sign-in is also rejected", () => {
    const network = fakeNetwork();
    return Effect.gen(function* () {
      const error = yield* pairWith("device-token", Effect.succeed("device-token")).pipe(
        Effect.flip,
      );
      assert.strictEqual(error.reason, "pairing_sign_in_rejected");
      assert.include(error.message, "lists machines");
      assert.include(error.message, "pairing code");
      assert.notInclude(error.message, "Sign in again");
      assert.deepStrictEqual(
        network.seen,
        Array(2).fill("POST https://relay.example/v1/client/dpop-token"),
      );
    }).pipe(Effect.provide(network.layer));
  });
  it.effect("renews a rejected sign-in once before pairing", () => {
    const network = fakeNetwork();
    return Effect.gen(function* () {
      const result = yield* pairWith("device-token", Effect.succeed("cloud-token"));
      assert.strictEqual(result.host, BOX);
      assert.strictEqual(network.seen.filter((url) => url.endsWith("/dpop-token")).length, 2);
    }).pipe(Effect.provide(network.layer));
  });
  it.effect("stops after a second refusal", () => {
    const network = fakeNetwork();
    return Effect.gen(function* () {
      yield* pairWith("expired", Effect.succeed("rejected")).pipe(Effect.flip);
      assert.strictEqual(network.seen.length, 2);
    }).pipe(Effect.provide(network.layer));
  });
  it.effect("connects through the relay and comes back with a pairing code", () => {
    const network = fakeNetwork();
    return Effect.gen(function* () {
      const result = yield* pair;
      assert.deepStrictEqual(result, { host: BOX, pairingCode: "PAIRCODE" });
      assert.deepStrictEqual(network.seen, [
        "POST https://relay.example/v1/client/dpop-token",
        `POST https://relay.example/v1/environments/${TARGET}/connect`,
        `GET ${BOX}/.well-known/t3/environment`,
        `POST ${BOX}/oauth/token`,
        `POST ${BOX}/api/auth/pairing-token`,
      ]);
    }).pipe(Effect.provide(network.layer));
  });

  it.effect("sends nothing to an address that is not https", () => {
    const network = fakeNetwork({ address: "http://box.example" });
    return Effect.gen(function* () {
      yield* pair.pipe(Effect.flip);
      assert.isFalse(network.seen.some((request) => request.includes("http://")));
    }).pipe(Effect.provide(network.layer));
  });

  it.effect("says when the machine still has to approve this one", () => {
    const network = fakeNetwork({ approvalPending: true });
    return Effect.gen(function* () {
      const error = yield* pair.pipe(Effect.flip);
      assert.include(error.message, "approve");
    }).pipe(Effect.provide(network.layer));
  });
});
