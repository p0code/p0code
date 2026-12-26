import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { PluginContext } from "@t3tools/plugin-api";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { encodeConfig, makeCloudflareTunnelPlugin } from "./cloudflareTunnel.ts";

const credentials = {
  AccountTag: "a".repeat(32),
  TunnelID: "00000000-0000-4000-8000-000000000001",
  TunnelSecret: "A".repeat(43) + "=",
};
const hostname = "p0.example.com";
const stored = new TextDecoder().decode(encodeConfig(hostname, JSON.stringify(credentials)));
const options = { allowsRemote: true, development: false };

it("accepts only a DNS hostname and local tunnel credentials, dropping extra fields", () => {
  for (const host of [
    "*.example.com",
    "foo.localhost",
    "127.0.0.1",
    "foo.local",
    "example.com:443",
    "example.com@other.com",
    "https://p0.example.com",
    "p0.example.com/path",
    "p0.example.com\n",
  ])
    expect(encodeConfig(host, JSON.stringify(credentials))).toBeUndefined();
  expect(encodeConfig(hostname, "opaque-token")).toBeUndefined();
  expect(
    encodeConfig(hostname, JSON.stringify({ ...credentials, TunnelID: "--url" })),
  ).toBeUndefined();
  expect(
    new TextDecoder().decode(
      encodeConfig(
        hostname,
        JSON.stringify({
          ...credentials,
          Endpoint: "https://elsewhere.example.com",
        }),
      ),
    ),
  ).toBe(stored);
});

const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  FetchHttpClient.layer,
  Layer.mock(PtyAdapter.PtyAdapter)({}),
);

const context = (
  origin: string,
  dataDir: string,
  reportStatus: PluginContext["Service"]["reportStatus"],
  value = stored,
) =>
  Layer.succeed(PluginContext, {
    pluginId: "cloudflare-tunnel",
    deviceAccess: { issueCredential: () => Effect.die("unused"), revokeAll: Effect.die("unused") },
    agentActivity: {
      changes: Stream.empty,
      read: () => Effect.die("unused"),
      activeThreadIds: Effect.die("unused"),
    },
    dataBackup: {
      snapshot: Effect.die("unused"),
      stageRestore: () => Effect.die("unused"),
      pendingRestore: Effect.die("unused"),
      cancelRestore: Effect.die("unused"),
    },
    usage: { dailyTotals: () => Effect.die("unused") },
    dataDir,
    environment: {
      localOrigin: Effect.succeed(origin),
      descriptor: Effect.die("unused"),
      environmentId: Effect.die("unused"),
    },
    storage: {
      get: () => Effect.succeedSome(value),
      set: () => Effect.die("unused"),
      remove: () => Effect.die("unused"),
    },
    reportStatus,
  });

it.effect(
  "refuses non-loopback origins, development servers and policy restrictions before spawning",
  () =>
    Effect.gen(function* () {
      for (const [origin, restriction, value] of [
        ["http://127.0.0.1:3773", {}, credentials.TunnelSecret],
        ["http://127.0.0.1:3773", { allowsRemote: false }],
        ["http://127.0.0.1:3773", { development: true }],
        ["http://192.168.1.10:9000", {}],
        ["http://127.0.0.1:3773/path", {}],
        ["http://127.0.0.1:3773@other.example.com", {}],
      ] as const) {
        const error = yield* makeCloudflareTunnelPlugin({ ...options, ...restriction }).start.pipe(
          Effect.provide(context(origin, "/unused", () => Effect.void, value)),
          Effect.flip,
        );
        expect(error.message).toMatch(/loopback|policy|production|Configure/);
        expect(JSON.stringify(error)).not.toContain(credentials.TunnelSecret);
      }
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
      ),
      Effect.provide(platform),
    ),
);

it.effect(
  "isolates one hostname and its secret, drops connector logs and closes the child with the plugin",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const registered = yield* Deferred.make<void>();
      const messages: Array<string | null> = [];
      const origin = "http://[::1]:4567";
      let configPath = "";
      let closed = false;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipeline");
          expect(command.command).toBe("cloudflared");
          expect(command.options.shell).toBe(false);
          expect(command.options.extendEnv).toBe(false);
          expect(command.options.env?.TUNNEL_TOKEN).toBeUndefined();
          expect(command.args.join(" ")).not.toContain(credentials.TunnelSecret);
          const secret = command.options.env?.TUNNEL_CRED_CONTENTS;
          if (!Redacted.isRedacted(secret)) return yield* Effect.die("unredacted credentials");
          expect(Redacted.value(secret)).toBe(JSON.stringify(credentials));
          configPath = String(command.args[command.args.indexOf("--config") + 1]);
          expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
            tunnel: credentials.TunnelID,
            ingress: [{ hostname, service: origin }, { service: "http_status:404" }],
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
            }),
          );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.make(
              new TextEncoder().encode(
                `Registered tunnel connection ${credentials.TunnelSecret}\n`,
              ),
            ),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      yield* Effect.gen(function* () {
        const plugin = yield* makeCloudflareTunnelPlugin(options).start;
        yield* Deferred.await(registered);
        expect(plugin.routes.size).toBe(0);
        expect(yield* plugin.invoke("status", {})).toEqual({ hostname, running: true });
        expect(messages.join(" ")).not.toContain(credentials.TunnelSecret);
        expect(closed).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          context(origin, dir, (message) =>
            Effect.gen(function* () {
              messages.push(message);
              if (message?.startsWith("Registered")) yield* Deferred.succeed(registered, undefined);
            }),
          ),
        ),
        Effect.provideService(HostProcess.Environment, { TUNNEL_TOKEN: "must-not-inherit" }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      expect(closed).toBe(true);
      expect(yield* fs.exists(configPath)).toBe(false);
    }).pipe(Effect.provide(platform)),
);
