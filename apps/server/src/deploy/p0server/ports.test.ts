import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient } from "effect/http";
import { vi } from "vite-plus/test";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { makePorts } from "./ports.ts";

const grant = "p0sg_" + "b".repeat(64);
const origin = "https://p0s.example.com";
const decision = {
  app: "mqtt",
  id: "1234567890abcdef",
  action: "open",
  hostPort: 1883,
  containerPort: 1883,
  status: "pending",
  expiresAt: "2027-01-01T00:00:00Z",
} as const;
const request = { action: "open" as const, hostPort: 1883 };

it.effect(
  "sends a port grant only for the exact approved credential and never follows redirects",
  () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ open: [], requests: [{ ...decision, requestedBy: grant }] }),
      )
      .mockResolvedValueOnce(
        Response.json(
          { ...decision, reviewUrl: "https://example.invalid", reason: grant },
          { status: 202 },
        ),
      )
      .mockResolvedValueOnce(Response.json({ ...decision, status: "applied" }))
      .mockResolvedValueOnce(Response.json(decision, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ message: grant }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ...decision, action: "close" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ ...decision, app: "other" }, { status: 202 }));
    const entries = new Map<string, Uint8Array>();
    const encode = (value: string) => new TextEncoder().encode(value);
    const credential = encode(JSON.stringify({ url: origin, token: "p0s_test" }));
    entries.set("deploy-builtin:p0server:account:connection", credential);
    return Effect.gen(function* () {
      const digest = yield* (yield* Digest.Digest).digestHex(Digest.sha256, credential);
      entries.set("p0server-port-grant:account", encode(digest + ":" + grant));
      const ports = yield* makePorts();
      const list = yield* ports("account", "mqtt", undefined, true);
      assert.notInclude(JSON.stringify(list), grant);
      const pending = yield* ports("account", "mqtt", request, false);
      assert.deepStrictEqual(pending, {
        reviewUrl: origin + "/#/apps/mqtt/ports",
        request: decision,
      });
      const applied = yield* ports("account", "mqtt", request, true);
      assert.deepStrictEqual(applied, {
        reviewUrl: pending.reviewUrl,
        request: { ...decision, status: "applied" },
      });
      entries.set(
        "deploy-builtin:p0server:account:connection",
        encode(JSON.stringify({ url: origin, token: "p0s_replaced" })),
      );
      yield* ports("account", "mqtt", request, true);
      entries.set("deploy-builtin:p0server:account:connection", credential);
      const denied = yield* ports("account", "mqtt", request, true).pipe(Effect.flip);
      assert.include(denied.message, "refused");
      assert.notInclude(JSON.stringify(denied), grant);
      const close = yield* ports("account", "mqtt", { action: "close", hostPort: 1883 }, false);
      assert.deepStrictEqual(close, {
        reviewUrl: pending.reviewUrl,
        request: { ...decision, action: "close" },
      });
      yield* ports("account", "mqtt", request, false).pipe(Effect.flip);
      entries.set(
        "deploy-builtin:p0server:account:connection",
        encode(JSON.stringify({ url: "http://127.0.0.1", token: "p0s_test" })),
      );
      yield* ports("account", "mqtt", request, true).pipe(Effect.flip);
      yield* ports("account", "../other", request, true).pipe(Effect.flip);
      assert.deepStrictEqual(
        upstream.mock.calls.map(([, init]) =>
          new Headers(init?.headers).get("P0server-Port-Grant"),
        ),
        [null, null, grant, null, grant, null, null],
      );
      for (const [url, init] of upstream.mock.calls) {
        assert.strictEqual(String(url), origin + "/api/deploy/docker/apps/mqtt/ports");
        assert.strictEqual(init?.redirect, "error");
        assert.strictEqual(init?.credentials, "omit");
      }
    }).pipe(
      Effect.provide(Layer.merge(FetchHttpClient.layer, NodeCrypto.layer)),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.provideService(ServerSecretStore.ServerSecretStore, {
        storage: { backend: "keychain", label: "test" },
        get: (key) => Effect.sync(() => Option.fromUndefinedOr(entries.get(key))),
        set: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
      }),
    );
  },
);
