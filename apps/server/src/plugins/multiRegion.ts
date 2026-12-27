import type { SelfRelayStatus } from "@t3tools/contracts";
import { definePlugin, PluginContext, PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { routeRegions, routingConfig } from "./regionRouting.ts";

const fail = (message: string) => new PluginError({ message });
const origin = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      URL.canParse(value) && value.startsWith("https://") && new URL(value).origin === value,
  ),
);
const region = Schema.Struct({
  server: origin,
  token: Schema.String.check(Schema.isPattern(/^p0s_[\w-]+$/)),
  poolId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
});
export const regionalConfig = Schema.Struct({
  relayUrl: origin,
  app: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/)),
  repository: Schema.String.check(
    Schema.isPattern(/^[a-z0-9][a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9][a-z0-9._-]*)+$/),
    Schema.isMaxLength(180),
  ),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  routing: routingConfig,
  regions: Schema.Array(region).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(8),
    Schema.makeFilter(
      (values) =>
        new Set(values.map((r) => r.server)).size === values.length &&
        new Set(values.map((r) => r.poolId)).size === values.length,
    ),
  ),
});
type Config = typeof regionalConfig.Type;
type Relay = Effect.Effect<Pick<SelfRelayStatus, "connected" | "relayUrl" | "deployOrigins">>;
const view = Schema.Struct({
  app: Schema.String,
  hostname: Schema.String,
  servers: Schema.Array(Schema.String),
  state: Schema.Literals(["idle", "running", "failed", "complete"]),
  message: Schema.String,
});
const appView = Schema.Struct({
  name: Schema.String,
  state: Schema.String,
  health: Schema.String,
  image: Schema.String,
});
const detail = Schema.Struct({ app: appView });
export const regionActions = {
  status: { input: Schema.Struct({}), output: view },
  inspect: { input: Schema.Struct({}), output: view },
  deploy: { input: Schema.Struct({ image: Schema.String, confirm: Schema.String }), output: view },
  route: {
    input: Schema.Struct({ mode: Schema.Literals(["primary", "multi"]), confirm: Schema.String }),
    output: view,
  },
};
const isPluginError = Schema.is(PluginError);
const decodeApp = Schema.decodeUnknownEffect(appView);
const decodeDetail = Schema.decodeUnknownEffect(detail);
const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(regionalConfig));
// A schema error can contain the entire file, including every deployment token.
const configIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: () => "",
  checkHook: () => "",
});
export const parseRegionalConfig = (text: string) =>
  decodeConfig(text).pipe(
    Effect.mapError(({ issue }) => {
      const field = configIssues(issue).issues[0]?.path?.[0];
      switch (field) {
        case "regions":
          return fail(
            "Invalid multi-region server list. Specify 2 to 8 distinct HTTPS servers, deployment tokens and unique pool IDs.",
          );
        case "routing":
          return fail(
            "Invalid multi-region routing. Check the Cloudflare hostname, zone ID, balancer ID and token.",
          );
        case "relayUrl":
          return fail(
            "Invalid multi-region relayUrl. Use an HTTPS origin with no path or trailing slash.",
          );
        case "app":
        case "repository":
        case "port":
          return fail(
            `Invalid multi-region ${field}. Check the application settings in config.json.`,
          );
        default:
          return fail(
            "Invalid multi-region configuration. Check the JSON in plugins/multi-region/config.json.",
          );
      }
    }),
  );
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The relay advertises candidates. Only locally configured exact origins ever receive credentials. */
export const makeRegionalActions = Effect.fn("multiRegion.make")(function* (
  config: Config,
  relay: Relay,
  send: typeof fetch,
) {
  const scope = yield* Effect.scope;
  const { app, repository, regions, routing, port } = config;
  const servers = regions.map((r) => r.server);
  const pools = regions.map((r) => r.poolId);
  const first = regions[0]!;
  const checkRelay = Effect.gen(function* () {
    const status = yield* relay;
    if (
      !status.connected ||
      status.relayUrl !== config.relayUrl ||
      !servers.every((server) => status.deployOrigins?.includes(server))
    ) {
      return yield* fail(
        "Connect the configured relay and advertise every regional server in RELAY_DEPLOY_SERVERS.",
      );
    }
  });
  const validImage = (image: string) =>
    image.startsWith(repository + "@sha256:") &&
    /^[a-f0-9]{64}$/.test(image.slice(repository.length + 8));
  const call = (target: typeof region.Type, image?: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const path = "/api/deploy/docker/apps";
        const response = await send(target.server + path + (image ? "" : "/" + app), {
          method: image ? "POST" : "GET",
          redirect: "error",
          credentials: "omit",
          signal: AbortSignal.any([signal, AbortSignal.timeout(image ? 310000 : 15000)]),
          headers: { Authorization: "Bearer " + target.token, "Content-Type": "application/json" },
          ...(image ? { body: encode({ name: app, source: { _tag: "image", image }, port }) } : {}),
        });
        if (!image && response.status === 404) {
          await response.body?.cancel();
          return undefined;
        }
        if (!response.ok)
          throw fail(
            target.server +
              " returned HTTP " +
              response.status +
              ". Check the app before retrying.",
          );
        const json: unknown = await response.json();
        return json;
      },
      catch: (e) =>
        isPluginError(e)
          ? e
          : fail("Could not confirm " + target.server + ". Check its deployment before retrying."),
    }).pipe(
      Effect.flatMap((value) => {
        if (value === undefined && !image) return Effect.succeed(null);
        const decoded = image
          ? decodeApp(value)
          : decodeDetail(value).pipe(Effect.map((d) => d.app));
        return decoded.pipe(
          Effect.mapError(() => fail("Invalid app response from " + target.server)),
          Effect.filterOrFail(
            (result) => result.name === app,
            () => fail("Unexpected app at " + target.server),
          ),
        );
      }),
    );
  const ready = (value: typeof appView.Type | null) =>
    value?.state === "running" && (value.health === "none" || value.health === "healthy");
  let job: typeof view.Type = {
    app,
    hostname: routing.hostname,
    servers,
    state: "idle",
    message: "Inspect the configured regions before deploying.",
  };
  // The plugin scope outlives individual MCP calls. Never keep a deploy request open in a snippet.
  const start = Effect.fn("multiRegion.start")(function* (
    confirm: string,
    work: Effect.Effect<string, PluginError>,
  ) {
    if (confirm !== app) return yield* fail("Confirm the configured application name.");
    yield* checkRelay;
    if (job.state === "running")
      return yield* fail("Another regional operation is running. Check status.");
    job = { ...job, state: "running", message: "Checking regions." };
    yield* work.pipe(
      Effect.match({
        onFailure: (e) => {
          job = { ...job, state: "failed", message: e.message };
        },
        onSuccess: (message) => {
          job = { ...job, state: "complete", message };
        },
      }),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    return job;
  }, Effect.uninterruptible);
  const deploy = Effect.fn("multiRegion.deploy")(function* ({
    image,
    confirm,
  }: typeof regionActions.deploy.input.Type) {
    if (!validImage(image)) return yield* fail("Use a sha256 digest from " + repository + ".");
    return yield* start(
      confirm,
      Effect.gen(function* () {
        for (const target of regions.toReversed()) {
          yield* checkRelay;
          job = { ...job, message: "Deploying " + target.server };
          const current = yield* call(target);
          const next = current?.image === image ? current : yield* call(target, image);
          if (!ready(next) || next?.image !== image)
            return yield* fail(
              "Check app readiness at " + target.server + ". Later regions were skipped.",
            );
        }
        return "Deployed " + image + " to all regions. Routing unchanged.";
      }),
    );
  });
  const route = ({ mode, confirm }: typeof regionActions.route.input.Type) =>
    start(
      confirm,
      Effect.gen(function* () {
        let image: string | undefined;
        for (const target of mode === "multi" ? regions : [first]) {
          const current = yield* call(target);
          if (
            !ready(current) ||
            !current ||
            (mode === "multi" && (!validImage(current.image) || (image && image !== current.image)))
          )
            return yield* fail(
              "Check readiness and image at " + target.server + ". Routing unchanged.",
            );
          image = current.image;
        }
        yield* checkRelay;
        const state = yield* routeRegions(routing, pools, mode, send);
        return "Routing " + routing.hostname + " in " + state + " mode.";
      }),
    );
  return {
    status: (_: object) => Effect.sync(() => job),
    inspect: (_: object) =>
      start(
        app,
        Effect.gen(function* () {
          const summaries: string[] = [];
          for (const target of regions) {
            const current = yield* call(target).pipe(
              Effect.catch((e) => Effect.succeed(e.message)),
            );
            if (typeof current === "string") {
              summaries.push(current);
              continue;
            }
            summaries.push(
              target.server +
                " " +
                (current ? [current.state, current.health, current.image].join(" ") : "absent"),
            );
          }
          const mode = yield* routeRegions(routing, pools, "inspect", send).pipe(
            Effect.catch((e) => Effect.succeed("unknown. " + e.message)),
          );
          return ["Routing " + mode, ...summaries].join("\n");
        }),
      ),
    deploy,
    route,
  };
});

export const makeRegionalPlugin = (relay: Relay) =>
  definePlugin({
    manifest: {
      id: "multi-region",
      name: "Multi-region deployments",
      version: "1.0.0",
      unofficial: true,
      description:
        "Deploy a pinned image to the configured p0servers on your relay and switch traffic through Cloudflare Load Balancing.",
      capabilities: ["network:outbound", "agent:instructions"],
      externalServices: ["Cloudflare", "p0server"],
      httpRoutes: [],
    },
    actions: regionActions,
    start: Effect.gen(function* () {
      const context = yield* PluginContext;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* fs.readFileString(path.join(context.dataDir, "config.json")).pipe(
        Effect.mapError(() =>
          fail(
            "Cannot read plugins/multi-region/config.json. Create it in this server’s data directory and check its permissions.",
          ),
        ),
        Effect.flatMap(parseRegionalConfig),
      );
      return {
        actions: yield* makeRegionalActions(config, relay, fetch),
        agentInstructions: Effect.succeed(
          "For multi-region deploys use p0_code with p0.regions.inspect() then status(). Confirm the app and digest before deploy, and ask separately before changing live Cloudflare routing. Check status after each operation.",
        ),
      };
    }),
  });
