import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { makeRegionalActions, parseRegionalConfig, regionalConfig } from "./multiRegion.ts";

const primary = {
  server: "https://eu.example.org",
  poolId: "1".repeat(32),
  token: "p0s_" + "a".repeat(43),
};
const replica = {
  server: "https://us.example.org",
  poolId: "2".repeat(32),
  token: "p0s_" + "b".repeat(43),
};
const config = Schema.decodeSync(regionalConfig)({
  relayUrl: "https://relay.test",
  app: "shop",
  repository: "ghcr.io/example/shop",
  port: 8080,
  routing: {
    hostname: "shop.example.org",
    zoneId: "3".repeat(32),
    balancerId: "4".repeat(32),
    token: "c".repeat(40),
  },
  regions: [primary, replica],
});
const relay = {
  connected: true,
  relayUrl: config.relayUrl,
  deployOrigins: config.regions.map(({ server }) => server),
};
const image = config.repository + "@sha256:" + "f".repeat(64);
const deploy = { image, confirm: config.app };
const app = { name: config.app, state: "running", health: "none", image, port: config.port };
const apps = "/api/deploy/docker/apps";
const details = apps + "/shop";

// Regional actions enqueue a scoped job. Wait for that job before reading status.
function runJob<A, E, R>(launch: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const fibers: Fiber.Fiber<unknown, unknown>[] = [];
    const accepted = yield* Effect.withSupervisor(launch, {
      onStart: (fiber) => fibers.push(fiber),
      onEnd: () => {},
      onBlock: () => {},
      onUnblock: () => {},
    });
    yield* Fiber.awaitAll(fibers);
    return accepted;
  });
}

it("requires HTTPS origins, a valid routing host and distinct servers and pools", () => {
  for (const patch of [
    { relayUrl: "http://relay.test" },
    { routing: { ...config.routing, hostname: "https://shop.example.org" } },
    { routing: { ...config.routing, zoneId: "invalid" } },
    { regions: [primary, { ...replica, server: "http://us.example.org" }] },
    { regions: [primary, { ...replica, server: "https://us.example.org/path" }] },
    { regions: [primary, { ...replica, server: primary.server }] },
    { regions: [primary, { ...replica, poolId: primary.poolId }] },
  ]) {
    expect(Schema.is(regionalConfig)({ ...config, ...patch })).toBe(false);
  }
});

it.effect("identifies the faulty configuration section without exposing deployment tokens", () =>
  Effect.gen(function* () {
    for (const [source, field] of [
      [JSON.stringify({ ...config, regions: [primary, primary] }), "server list"],
      [
        JSON.stringify({ ...config, routing: { ...config.routing, token: "private token" } }),
        "routing",
      ],
      [JSON.stringify({ ...config, relayUrl: "https://user:private@relay.test" }), "relayUrl"],
      [JSON.stringify(config).slice(0, -1), "JSON"],
    ] as const) {
      const error = yield* Effect.flip(parseRegionalConfig(source));
      expect(error.message).toContain(field);
      expect(error.message).not.toContain(primary.token);
      expect(error.message).not.toContain(config.routing.token);
      expect(error.message).not.toContain("private");
    }
  }),
);

it.effect("rejects mismatched relays and missing regions before dispatching to a replica", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    for (const status of [
      { ...relay, connected: false },
      { ...relay, relayUrl: "https://other.test" },
      { ...relay, deployOrigins: [replica.server] },
    ]) {
      const actions = yield* makeRegionalActions(config, Effect.succeed(status), async (url) => {
        calls.push(String(url));
        return new Response(null, { status: 403 });
      });
      yield* Effect.flip(actions.deploy(deploy));
    }
    expect(calls).toEqual([]);
  }),
);

it.effect("requires the configured app name and a digest in the configured repository", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const actions = yield* makeRegionalActions(config, Effect.succeed(relay), async (url) => {
      calls.push(String(url));
      return new Response(null, { status: 403 });
    });
    yield* Effect.flip(actions.deploy({ ...deploy, confirm: "other" }));
    yield* Effect.flip(actions.deploy({ ...deploy, image: config.repository + ":latest" }));
    yield* Effect.flip(actions.deploy({ ...deploy, image: image.replace("/shop@", "/other@") }));
    yield* Effect.flip(actions.route({ mode: "multi", confirm: "other" }));
    expect((yield* actions.status({})).state).toBe("idle");
    expect(calls).toEqual([]);
  }),
);

it.effect(
  "deploys the digest to replicas first and leaves each region's other settings intact",
  () =>
    Effect.gen(function* () {
      const posts: Array<{ url: string; body: unknown; authorization: string | null }> = [];
      const actions = yield* makeRegionalActions(
        config,
        Effect.succeed(relay),
        async (url, init) => {
          if (init?.method !== "POST") return new Response(null, { status: 404 });
          posts.push({
            url: String(url),
            body: JSON.parse(String(init.body)),
            authorization: new Headers(init.headers).get("authorization"),
          });
          return Response.json(app);
        },
      );
      expect((yield* runJob(actions.deploy(deploy))).state).toBe("running");
      expect((yield* actions.status({})).state).toBe("complete");
      expect(posts).toEqual(
        [replica, primary].map((region) => ({
          url: region.server + apps,
          authorization: "Bearer " + region.token,
          body: { name: config.app, source: { _tag: "image", image }, port: config.port },
        })),
      );
    }),
);

it.effect("stops at a failed replica without leaking the response or touching the primary", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const actions = yield* makeRegionalActions(config, Effect.succeed(relay), async (url, init) => {
      calls.push(String(url));
      if (init?.method !== "POST") return new Response(null, { status: 404 });
      return new Response(replica.token, { status: 503 });
    });
    yield* runJob(actions.deploy(deploy));
    const result = yield* actions.status({});
    expect(result.state).toBe("failed");
    expect(JSON.stringify(result)).not.toContain(replica.token);
    expect(calls).toContain(replica.server + apps);
    expect(calls.every((url) => url.startsWith(replica.server + "/"))).toBe(true);
  }),
);

it.effect("does not redeploy a healthy running digest on retry", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const actions = yield* makeRegionalActions(config, Effect.succeed(relay), async (url, init) => {
      calls.push((init?.method ?? "GET") + " " + String(url));
      return Response.json({ app });
    });
    yield* runJob(actions.deploy(deploy));
    expect((yield* actions.status({})).state).toBe("complete");
    expect(calls).toEqual([replica, primary].map(({ server }) => "GET " + server + details));
  }),
);

it.effect("keeps routing unchanged when a replica is unhealthy or on a different digest", () =>
  Effect.gen(function* () {
    for (const patch of [
      { health: "unhealthy" },
      { image: config.repository + "@sha256:" + "e".repeat(64) },
    ]) {
      const calls: string[] = [];
      const actions = yield* makeRegionalActions(
        config,
        Effect.succeed(relay),
        async (url, init) => {
          calls.push((init?.method ?? "GET") + " " + String(url));
          return Response.json({
            app: String(url) === replica.server + details ? { ...app, ...patch } : app,
          });
        },
      );
      yield* runJob(actions.route({ mode: "multi", confirm: config.app }));
      expect((yield* actions.status({})).state).toBe("failed");
      const expected = [primary, replica].map(({ server }) => "GET " + server + details);
      expect(calls).toContain("GET " + replica.server + details);
      expect(calls.every((call) => expected.includes(call))).toBe(true);
    }
  }),
);

it.effect(
  "checks both apps before enabling multi-region routing and verifies the balancer afterwards",
  () =>
    Effect.gen(function* () {
      const { zoneId, balancerId, hostname } = config.routing;
      const endpoint = `https://api.cloudflare.com/client/v4/zones/${zoneId}/load_balancers/${balancerId}`;
      const calls: string[] = [];
      const multi = {
        default_pools: [primary.poolId, replica.poolId],
        fallback_pool: primary.poolId,
        steering_policy: "random",
      };
      let patch: unknown;
      const actions = yield* makeRegionalActions(
        config,
        Effect.succeed(relay),
        async (url, init) => {
          calls.push((init?.method ?? "GET") + " " + String(url));
          if (String(url) !== endpoint) return Response.json({ app });
          if (init?.method === "PATCH") {
            patch = JSON.parse(String(init.body));
            return Response.json({ success: true });
          }
          return Response.json({
            success: true,
            result: {
              id: balancerId,
              name: hostname,
              enabled: true,
              proxied: true,
              ...(patch
                ? multi
                : {
                    default_pools: [primary.poolId],
                    fallback_pool: primary.poolId,
                    steering_policy: "off",
                  }),
            },
          });
        },
      );
      yield* runJob(actions.route({ mode: "multi", confirm: config.app }));
      expect((yield* actions.status({})).state).toBe("complete");
      expect(patch).toEqual(multi);
      expect(calls).toEqual([
        "GET " + primary.server + details,
        "GET " + replica.server + details,
        "GET " + endpoint,
        "PATCH " + endpoint,
        "GET " + endpoint,
      ]);
    }),
);
