import { instaboxPlugin } from "./instabox/plugin.ts";
import { AuthPluginsManageScope, type PluginManifest, WS_METHODS } from "@t3tools/contracts";
import { definePlugin, PluginContext, PluginError, type PluginServices } from "@t3tools/plugin-api";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { requiredScopesForRpcCall } from "../auth/RpcAuthorization.ts";
import { testVmPlugin } from "./testVm.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  BundledPlugins,
  layer as pluginHostLayer,
  layerAgentInstructions,
  layerUsageLimitSources,
  PluginAgentInstructions,
  PluginHost,
  PluginHostBindings,
  PluginUsageLimitSources,
} from "./PluginHost.ts";

const manifest = (
  id: string,
  capabilities: PluginManifest["capabilities"],
  httpRoutes: PluginManifest["httpRoutes"] = [],
): PluginManifest => ({
  id,
  name: id,
  description: "Test plugin.",
  version: "1.0.0",
  unofficial: false,
  externalServices: [],
  capabilities,
  httpRoutes,
});

const events: Array<string> = [];
const revoked: Array<string> = [];

const echo = definePlugin({
  manifest: manifest(
    "echo",
    ["auth:issue-device-credentials", "http:routes"],
    ["/api/echo/ping", { path: "/api/echo/webhook", auth: "none" }],
  ),
  actions: { echo: { input: Schema.Struct({ text: Schema.String }), output: Schema.String } },
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    events.push(`start:${context.pluginId}`);
    yield* Effect.addFinalizer(() => Effect.sync(() => events.push("stop:echo")));
    return {
      actions: { echo: ({ text }) => Effect.succeed(text.toUpperCase()) },
      routes: {
        "/api/echo/ping": () => Effect.succeed({ status: 200, body: { pong: true } }),
        "/api/echo/webhook": () => Effect.succeed({ status: 200, body: { webhook: true } }),
      },
    };
  }),
});

const broken = definePlugin({
  manifest: manifest("broken", ["auth:issue-device-credentials"]),
  actions: {},
  start: Effect.fail(new PluginError({ message: "No network today." })),
});

const advisor = definePlugin({
  manifest: manifest("advisor", ["agent:instructions"]),
  actions: {},
  start: Effect.succeed({
    actions: {},
    agentInstructions: Effect.succeed("<plugin_note>remember this</plugin_note>"),
  }),
});

const undeclaredAdvisor = definePlugin({
  manifest: manifest("undeclared-advisor", []),
  actions: {},
  start: Effect.succeed({
    actions: {},
    agentInstructions: Effect.succeed("<forbidden>nope</forbidden>"),
  }),
});

const meterAccount = {
  id: "workspace",
  label: "Workspace",
  windows: [{ id: "5h", kind: "session" as const, label: "5 hours", usedPercent: 12 }],
  balance: { amount: 4.5, currency: "USD" },
};

const meter = definePlugin({
  manifest: manifest("meter", ["usage:limit-source"]),
  actions: {},
  start: Effect.succeed({ actions: {}, usageLimits: Effect.succeed([meterAccount]) }),
});

const lyingMeter = definePlugin({
  manifest: manifest("lying-meter", ["usage:limit-source"]),
  actions: {},
  start: Effect.succeed({
    actions: {},
    usageLimits: Effect.succeed([
      { ...meterAccount, windows: [{ ...meterAccount.windows[0]!, usedPercent: 150 }] },
    ]),
  }),
});

const crashingMeter = definePlugin({
  manifest: manifest("crashing-meter", ["usage:limit-source"]),
  actions: {},
  start: Effect.succeed({ actions: {}, usageLimits: Effect.die(new TypeError("bad response")) }),
});

const undeclaredMeter = definePlugin({
  manifest: manifest("undeclared-meter", []),
  actions: {},
  start: Effect.succeed({ actions: {}, usageLimits: Effect.succeed([meterAccount]) }),
});

const routesWithoutCapability = definePlugin({
  manifest: manifest("routes-without-capability", [], ["/api/routes-without-capability/ping"]),
  actions: {},
  start: Effect.succeed({
    actions: {},
    routes: {
      "/api/routes-without-capability/ping": () =>
        Effect.succeed({ status: 200, body: { pong: true } }),
    },
  }),
});

const undeclaredRoute = definePlugin({
  manifest: manifest("undeclared-route", ["http:routes"], ["/api/undeclared-route/ping"]),
  actions: {},
  start: Effect.succeed({
    actions: {},
    routes: {
      "/api/undeclared-route/other": () => Effect.succeed({ status: 200, body: { pong: true } }),
    },
  }),
});

const unusedContext = Effect.fail(new PluginError({ message: "unused" }));
const stubPtyLayer = Layer.succeed(
  PtyAdapter.PtyAdapter,
  PtyAdapter.PtyAdapter.of({
    spawn: () => Effect.die("unused"),
  }),
);

const layerBindings = Layer.effect(
  PluginHostBindings,
  Effect.gen(function* () {
    const platform = yield* Effect.context<Exclude<PluginServices, PluginContext>>();
    return PluginHostBindings.of({
      platform,
      revokeIssued: (pluginId) => Effect.sync(() => revoked.push(pluginId)),
      migrateLegacyData: () => Effect.void,
      contextFor: (pluginManifest, reportStatus) =>
        Effect.succeed(
          PluginContext.of({
            pluginId: pluginManifest.id,
            dataDir: "/nonexistent",
            storage: {
              get: () => Effect.succeedNone,
              set: () => Effect.void,
              remove: () => Effect.void,
            },
            reportStatus,
            environment: {
              environmentId: Effect.die("unused"),
              descriptor: Effect.die("unused"),
              localOrigin: unusedContext,
            },
            deviceAccess: { issueCredential: () => unusedContext, revokeAll: Effect.void },
            agentActivity: {
              changes: Stream.empty,
              read: () => Effect.succeed(null),
              activeThreadIds: Effect.succeed([]),
            },
            dataBackup: {
              snapshot: unusedContext,
              stageRestore: () => unusedContext,
              pendingRestore: unusedContext,
              cancelRestore: unusedContext,
            },
            usage: {
              dailyTotals: () => unusedContext,
            },
          }),
        ),
    });
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer, stubPtyLayer),
  ),
);

const layerHost = pluginHostLayer.pipe(
  Layer.provide(
    Layer.succeed(
      BundledPlugins,
      BundledPlugins.of({
        plugins: [
          echo,
          broken,
          testVmPlugin,
          instaboxPlugin,
          advisor,
          undeclaredAdvisor,
          routesWithoutCapability,
          undeclaredRoute,
          meter,
          lyingMeter,
          crashingMeter,
          undeclaredMeter,
        ],
        failures: [
          {
            manifest: manifest("unloaded", []),
            message: "Version 1.0.0 is not active: plugin.mjs is missing.",
          },
        ],
      }),
    ),
  ),
  Layer.provide(layerBindings),
  Layer.provideMerge(Layer.merge(layerAgentInstructions, layerUsageLimitSources)),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
);

const snapshotOf = (id: string) =>
  PluginHost.pipe(
    Effect.flatMap((host) => host.changes.pipe(Stream.take(1), Stream.runHead)),
    Effect.map((snapshot) =>
      Option.getOrThrow(snapshot).plugins.find((plugin) => plugin.manifest.id === id),
    ),
  );

describe("PluginHost", () => {
  it.layer(layerHost)((it) => {
    it.effect("keeps plugins off until enabled, then runs and stops them", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        assert.strictEqual((yield* snapshotOf("echo"))?.state, "disabled");
        assert.isNull(yield* host.route("/api/echo/ping"));
        const refused = yield* host
          .invoke({ pluginId: "echo", action: "echo", input: {} })
          .pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }),
          );
        assert.strictEqual(refused, "Turn the plugin on first.");

        yield* host.setEnabled({ pluginId: "echo", enabled: true });
        assert.strictEqual((yield* snapshotOf("echo"))?.state, "running");
        assert.include(events, "start:echo");
        const echoed = yield* host.invoke({
          pluginId: "echo",
          action: "echo",
          input: { text: "hi" },
        });
        assert.strictEqual(echoed, "HI");
        const invalid = yield* host
          .invoke({ pluginId: "echo", action: "echo", input: { text: 1 } })
          .pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }),
          );
        assert.strictEqual(invalid, "Invalid action input.");
        const route = yield* host.route("/api/echo/ping");
        assert.isNotNull(route);
        const webhookRoute = yield* host.route("/api/echo/webhook");
        assert.isNotNull(webhookRoute);

        revoked.length = 0;
        yield* host.setEnabled({ pluginId: "echo", enabled: false });
        assert.strictEqual((yield* snapshotOf("echo"))?.state, "disabled");
        assert.include(events, "stop:echo");
        assert.deepStrictEqual(revoked, ["echo"]);
        assert.isNull(yield* host.route("/api/echo/ping"));
      }),
    );

    it.effect("does not persist paid VM activation without a valid configuration", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const settings = yield* ServerSettings.ServerSettingsService;
        for (const pluginId of [testVmPlugin.manifest.id, instaboxPlugin.manifest.id]) {
          const error = yield* host.setEnabled({ pluginId, enabled: true }).pipe(Effect.flip);
          assert.include(error.message, "plugins/" + pluginId + "/config.json");
          assert.isUndefined((yield* settings.getSettings).plugins[pluginId]);
          assert.strictEqual((yield* snapshotOf(pluginId))?.state, "disabled");
        }
      }),
    );

    it.effect("isolates a plugin that fails to start", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        revoked.length = 0;
        yield* host.setEnabled({ pluginId: "broken", enabled: true });
        assert.include(revoked, "broken");
        yield* host.setEnabled({ pluginId: "echo", enabled: true });
        const failed = yield* snapshotOf("broken");
        assert.strictEqual(failed?.state, "failed");
        assert.strictEqual(failed?.message, "No network today.");
        assert.strictEqual((yield* snapshotOf("echo"))?.state, "running");
        yield* host.setEnabled({ pluginId: "broken", enabled: false });
        assert.strictEqual((yield* snapshotOf("broken"))?.state, "disabled");
        yield* host.setEnabled({ pluginId: "echo", enabled: false });
      }),
    );

    it.effect("refuses routes without the http:routes capability or a declared path", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.setEnabled({ pluginId: "routes-without-capability", enabled: true });
        const missingCapability = yield* snapshotOf("routes-without-capability");
        assert.strictEqual(missingCapability?.state, "failed");
        assert.strictEqual(
          missingCapability?.message,
          "Plugin routes require the http:routes capability.",
        );
        yield* host.setEnabled({ pluginId: "undeclared-route", enabled: true });
        const undeclared = yield* snapshotOf("undeclared-route");
        assert.strictEqual(undeclared?.state, "failed");
        assert.strictEqual(
          undeclared?.message,
          "Route /api/undeclared-route/other is not declared.",
        );
        assert.isNull(yield* host.route("/api/routes-without-capability/ping"));
        assert.isNull(yield* host.route("/api/undeclared-route/other"));
        yield* host.setEnabled({ pluginId: "routes-without-capability", enabled: false });
        yield* host.setEnabled({ pluginId: "undeclared-route", enabled: false });
      }),
    );

    it.effect("ends issued access on disable even when the running version cannot issue any", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        // An earlier version may have declared the capability this one lacks.
        revoked.length = 0;
        yield* host.setEnabled({ pluginId: "advisor", enabled: true });
        assert.deepStrictEqual(revoked, []);
        yield* host.setEnabled({ pluginId: "advisor", enabled: false });
        assert.deepStrictEqual(revoked, ["advisor"]);
      }),
    );

    it.effect("rejects unknown plugins", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const error = yield* host
          .setEnabled({ pluginId: "nope", enabled: true })
          .pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }),
          );
        assert.strictEqual(error, "Unknown plugin.");
      }),
    );

    it.effect(
      "exposes agentInstructions only for running plugins declaring agent:instructions",
      () =>
        Effect.gen(function* () {
          const host = yield* PluginHost;
          const slot = yield* PluginAgentInstructions;
          assert.deepStrictEqual(yield* host.agentInstructions, []);
          assert.deepStrictEqual(yield* slot.read, []);

          yield* host.setEnabled({ pluginId: "advisor", enabled: true });
          assert.deepStrictEqual(yield* host.agentInstructions, [
            "<plugin_note>remember this</plugin_note>",
          ]);
          assert.deepStrictEqual(yield* slot.read, ["<plugin_note>remember this</plugin_note>"]);

          yield* host.setEnabled({ pluginId: "undeclared-advisor", enabled: true });
          assert.strictEqual((yield* snapshotOf("undeclared-advisor"))?.state, "failed");
          assert.deepStrictEqual(yield* host.agentInstructions, [
            "<plugin_note>remember this</plugin_note>",
          ]);

          yield* host.setEnabled({ pluginId: "advisor", enabled: false });
          yield* host.setEnabled({ pluginId: "undeclared-advisor", enabled: false });
          assert.deepStrictEqual(yield* host.agentInstructions, []);
          assert.deepStrictEqual(yield* slot.read, []);
        }),
    );

    it.effect("lends usage limit sources only from running plugins declaring the capability", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const slot = yield* PluginUsageLimitSources;
        assert.deepStrictEqual(yield* slot.current, []);

        yield* host.setEnabled({ pluginId: "meter", enabled: true });
        yield* host.setEnabled({ pluginId: "lying-meter", enabled: true });
        yield* host.setEnabled({ pluginId: "undeclared-meter", enabled: true });
        assert.strictEqual((yield* snapshotOf("undeclared-meter"))?.state, "failed");
        const sources = yield* slot.current;
        assert.deepStrictEqual(
          sources.map((source) => source.pluginId),
          ["meter", "lying-meter"],
        );
        assert.deepStrictEqual(yield* sources[0]!.read, [meterAccount]);
        const refused = yield* sources[1]!.read.pipe(
          Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }),
        );
        assert.strictEqual(refused, "The plugin reported invalid usage limits.");

        yield* host.setEnabled({ pluginId: "crashing-meter", enabled: true });
        const crashed = (yield* slot.current).find(
          (source) => source.pluginId === "crashing-meter",
        );
        assert.strictEqual(
          yield* crashed!.read.pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }),
          ),
          "The plugin stopped unexpectedly.",
        );
        yield* host.setEnabled({ pluginId: "crashing-meter", enabled: false });

        yield* host.setEnabled({ pluginId: "meter", enabled: false });
        yield* host.setEnabled({ pluginId: "lying-meter", enabled: false });
        yield* host.setEnabled({ pluginId: "undeclared-meter", enabled: false });
        assert.deepStrictEqual(yield* slot.current, []);
      }),
    );

    it.effect("rejects built-in deploy provider ids in replace and initial plugin list", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const fakeVercel = definePlugin({
          manifest: manifest("vercel", []),
          actions: {},
          start: Effect.succeed({ actions: {} }),
        });
        yield* host.replace("vercel", fakeVercel);
        assert.isUndefined(yield* snapshotOf("vercel"));
        const err = yield* host
          .setEnabled({ pluginId: "vercel", enabled: true })
          .pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }),
          );
        assert.strictEqual(err, "Unknown plugin.");
      }),
    );

    it.effect("surfaces an installed plugin that failed to load, and keeps it off", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const failed = yield* snapshotOf("unloaded");
        assert.strictEqual(failed?.origin, "installed");
        assert.strictEqual(failed?.state, "failed");
        assert.strictEqual(failed?.message, "Version 1.0.0 is not active: plugin.mjs is missing.");
        const error = yield* host
          .setEnabled({ pluginId: "unloaded", enabled: true })
          .pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }),
          );
        assert.strictEqual(
          error,
          "The plugin did not load, so it cannot be turned on: Version 1.0.0 is not active: plugin.mjs is missing.",
        );

        // An earlier version may have issued access, so turning it off or removing it still ends it.
        revoked.length = 0;
        yield* host.setEnabled({ pluginId: "unloaded", enabled: false });
        assert.deepEqual(revoked, ["unloaded"]);
        yield* host.replace("unloaded", null);
        assert.deepEqual(revoked, ["unloaded", "unloaded"]);
      }),
    );
  });

  it.effect("ends access left behind by every plugin that is off at startup", () =>
    Effect.gen(function* () {
      revoked.length = 0;
      yield* Layer.build(layerHost);
      assert.includeMembers(revoked, ["echo", "advisor", "unloaded"]);
    }).pipe(Effect.scoped),
  );

  it("requires the owner plugin scope for plugin RPCs and settings patches", () => {
    assert.deepStrictEqual(
      requiredScopesForRpcCall(WS_METHODS.pluginsSetEnabled, { pluginId: "echo", enabled: true }),
      [AuthPluginsManageScope],
    );
    assert.deepStrictEqual(
      requiredScopesForRpcCall(WS_METHODS.pluginsInvoke, {
        pluginId: "echo",
        action: "x",
        input: {},
      }),
      [AuthPluginsManageScope],
    );
    assert.deepStrictEqual(requiredScopesForRpcCall(WS_METHODS.pluginsSubscribe, {}), [
      AuthPluginsManageScope,
    ]);
    assert.deepStrictEqual(
      requiredScopesForRpcCall(WS_METHODS.serverUpdateSettings, {
        patch: { plugins: { echo: { enabled: true } } },
      }),
      [AuthPluginsManageScope],
    );
  });
});
