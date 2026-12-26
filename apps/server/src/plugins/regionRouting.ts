import { PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const encodePatch = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const identifier = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
export const routingConfig = Schema.Struct({
  hostname: Schema.String.check(
    Schema.isMaxLength(253),
    Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
  ),
  zoneId: identifier,
  balancerId: identifier,
  token: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,512}$/u)),
});
const pools = Schema.Array(identifier).check(Schema.isMinLength(2), Schema.isMaxLength(8));

const emptyList = Schema.optionalKey(
  Schema.NullOr(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(0))),
);
const emptyMap = Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Never)));
const balancerResponse = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({
    id: identifier,
    name: Schema.String,
    enabled: Schema.Literal(true),
    proxied: Schema.Literal(true),
    default_pools: Schema.Array(identifier).check(Schema.isMinLength(1)),
    fallback_pool: identifier,
    steering_policy: Schema.String,
    // These can override or narrow the routing decision. Leave custom configurations alone.
    rules: emptyList,
    pool_sets: emptyList,
    country_pools: emptyMap,
    region_pools: emptyMap,
    pop_pools: emptyMap,
    session_affinity: Schema.optionalKey(Schema.Literals(["none", ""])),
    random_steering: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          default_weight: Schema.optionalKey(Schema.Literal(1)),
          pool_weights: emptyMap,
        }),
      ),
    ),
  }),
});

const isSuccess = Schema.is(Schema.Struct({ success: Schema.Literal(true) }));
const isBalancer = Schema.is(balancerResponse);
const validConfig = Schema.is(routingConfig);
const validPools = Schema.is(pools);

type Routing = "multi" | "primary" | "other";
const error = (message: string) => new PluginError({ message });

/** Mutate only the dedicated zone balancer. Never log the request, response or schema errors. */
export const routeRegions: (
  config: typeof routingConfig.Type,
  poolIds: readonly string[],
  mode: "multi" | "primary" | "inspect",
  request: typeof fetch,
) => Effect.Effect<Routing, PluginError> = Effect.fn("MultiRegion.routeRegions")(
  function* (config, poolIds, mode, request) {
    if (!validConfig(config) || !validPools(poolIds) || new Set(poolIds).size !== poolIds.length) {
      return yield* error("Invalid Cloudflare routing config or region pool IDs.");
    }
    const { hostname, zoneId, balancerId, token } = config;
    const ids = [...poolIds];
    const primary = ids[0]!;
    const url = `https://api.cloudflare.com/client/v4/zones/${zoneId}/load_balancers/${balancerId}`;
    const send = (patch?: string) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await request(url, {
            method: patch ? "PATCH" : "GET",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            ...(patch ? { body: patch } : {}),
          });
          if (!response.ok) {
            await response.body?.cancel();
            return { status: response.status, data: null };
          }
          return { status: response.status, data: (await response.json()) as unknown };
        },
        catch: () =>
          error("Cloudflare routing request failed. Inspect the balancer before retrying."),
      }).pipe(
        Effect.flatMap(({ status, data }) =>
          isSuccess(data)
            ? Effect.succeed(data)
            : Effect.fail(
                error(
                  `Cloudflare rejected the routing request (HTTP ${status}). Check permissions and inspect the balancer.`,
                ),
              ),
        ),
      );

    const inspect = Effect.gen(function* () {
      const reply = yield* send();
      if (!isBalancer(reply)) {
        return yield* error(
          "Expected an enabled, proxied Cloudflare balancer without custom routing.",
        );
      }
      const lb = reply.result;
      const current = lb.default_pools;
      if (
        lb.id !== balancerId ||
        lb.name !== hostname ||
        !ids.includes(lb.fallback_pool) ||
        current.some((id) => !ids.includes(id)) ||
        new Set(current).size !== current.length
      ) {
        return yield* error(
          "Cloudflare balancer identity or pools do not match the configured regions.",
        );
      }
      if (lb.fallback_pool !== primary) return "other" as const;
      if (current.length === ids.length && lb.steering_policy === "random") return "multi" as const;
      if (
        current.length === 1 &&
        current[0] === primary &&
        (lb.steering_policy === "off" || lb.steering_policy === "")
      )
        return "primary" as const;
      return "other" as const;
    });
    const before = yield* inspect;
    if (mode === "inspect" || before === mode) return before;
    yield* send(
      encodePatch({
        default_pools: mode === "multi" ? ids : [primary],
        fallback_pool: primary,
        steering_policy: mode === "multi" ? "random" : "off",
      }),
    );
    if ((yield* inspect) !== mode) {
      return yield* error(
        "Cloudflare routing change was not confirmed. Inspect the balancer before retrying.",
      );
    }
    return mode;
  },
);
