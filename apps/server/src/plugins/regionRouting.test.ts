import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { routeRegions } from "./regionRouting.ts";

const config = {
  hostname: "api.example.com",
  zoneId: "a".repeat(32),
  balancerId: "b".repeat(32),
  token: "fake-secret",
};
const primary = "1".repeat(32);
const replica = "2".repeat(32);
const pools = [primary, replica];
const base = {
  name: config.hostname,
  id: config.balancerId,
  proxied: true,
  enabled: true,
  default_pools: [primary],
  fallback_pool: primary,
  steering_policy: "off",
  session_affinity: "none",
  rules: [],
  region_pools: {},
  country_pools: null,
};
const reply = (result: unknown) => Response.json({ success: true, result });

it.effect("checks before and after each cutover and avoids redundant writes", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    let lb = base;
    const request: typeof fetch = async (url, init) => {
      expect(url).toBe(
        `https://api.cloudflare.com/client/v4/zones/${config.zoneId}/load_balancers/${config.balancerId}`,
      );
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fake-secret");
      calls.push(init?.method ?? "");
      if (init?.method === "PATCH") {
        const forward = lb.steering_policy === "off";
        const patch = {
          default_pools: forward ? pools : [primary],
          fallback_pool: primary,
          steering_policy: forward ? "random" : "off",
        };
        expect(JSON.parse(String(init.body))).toEqual(patch);
        lb = { ...lb, ...patch };
      }
      return reply(lb);
    };
    expect(yield* routeRegions(config, pools, "multi", request)).toBe("multi");
    expect(yield* routeRegions(config, pools, "multi", request)).toBe("multi");
    expect(yield* routeRegions(config, pools, "primary", request)).toBe("primary");
    expect(calls).toEqual(["GET", "PATCH", "GET", "GET", "GET", "PATCH", "GET"]);
  }),
);

it.effect("inspects drift without changing it and requires readback after a write", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const request: typeof fetch = async (_, init) => {
      calls.push(init?.method ?? "");
      return reply({
        ...base,
        default_pools: pools,
        steering_policy: init?.method === "PATCH" ? "random" : "off",
      });
    };
    expect(yield* routeRegions(config, pools, "inspect", request)).toBe("other");
    const failure = yield* Effect.flip(routeRegions(config, pools, "multi", request));
    expect(failure.message).toContain("not confirmed");
    expect(calls).toEqual(["GET", "GET", "PATCH", "GET"]);
  }),
);

it.effect("refuses to patch a different, disabled, unproxied or customized balancer", () =>
  Effect.gen(function* () {
    const foreign = "3".repeat(32);
    for (const override of [
      { id: foreign },
      { name: "other.example.com" },
      { enabled: false },
      { proxied: false },
      { default_pools: [foreign] },
      { fallback_pool: foreign },
      { rules: [{}] },
      { pool_sets: [{}] },
      { pop_pools: { LAX: [foreign] } },
      { country_pools: { US: [primary] } },
      { region_pools: { WEU: [foreign] } },
      { session_affinity: "cookie" },
      { random_steering: { pool_weights: { [foreign]: 1 } } },
    ]) {
      const calls: string[] = [];
      yield* Effect.flip(
        routeRegions(config, pools, "multi", async (_, init) => {
          calls.push(init?.method ?? "");
          return reply({ ...base, ...override });
        }),
      );
      expect(calls).toEqual(["GET"]);
    }
  }),
);

it.effect("rejects invalid IDs locally and never echoes secrets or upstream errors", () =>
  Effect.gen(function* () {
    let calls = 0;
    const request: typeof fetch = async () => {
      calls++;
      throw new Error(config.token);
    };
    for (const ids of [
      [primary],
      [primary, primary],
      ["../", primary],
      Array.from({ length: 9 }, (_, i) => String(i).repeat(32)),
    ]) {
      yield* Effect.flip(routeRegions(config, ids, "primary", request));
    }
    yield* Effect.flip(routeRegions({ ...config, zoneId: "../" }, pools, "primary", request));
    expect(calls).toBe(0);
    for (const fake of [
      request,
      async () => new Response(config.token, { status: 403 }),
      async () => Response.json({ success: false, errors: [config.token] }),
      async () => reply({ id: config.token }),
    ]) {
      const failure = yield* Effect.flip(routeRegions(config, pools, "multi", fake));
      expect(failure.message).not.toContain(config.token);
    }
  }),
);
