import { definePlugin, PluginContext, PluginError } from "@t3tools/plugin-api";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const pluginId = "cloudflare-tunnel";
export const storageKey = "config";

const hostname = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
  Schema.makeFilter((value) => !isPrivateNetworkHost(value) && !value.endsWith(".internal")),
);

// Only the locally managed credential format keeps ingress under the server's control.
// Never pass an account token, remote tunnel token or additional fields to cloudflared.
const credentials = Schema.Struct({
  AccountTag: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/iu)),
  TunnelID: Schema.String.check(Schema.isUUID()),
  TunnelSecret: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{43}=$/u)),
});
const configuration = Schema.Struct({ hostname, credentials });
const encodeIngress = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(credentials));
const decodeConfig = Schema.decodeOption(Schema.fromJsonString(configuration));
const decodeCredentials = Schema.decodeOption(Schema.fromJsonString(credentials));
export const statusSchema = Schema.Struct({ hostname, running: Schema.Boolean });

export function encodeConfig(host: string, json: string) {
  const parsed = decodeCredentials(json);
  const name = host.toLowerCase();
  if (Option.isNone(parsed) || !Schema.is(hostname)(name)) return undefined;
  return new TextEncoder().encode(JSON.stringify({ hostname: name, credentials: parsed.value }));
}

const setupError = new PluginError({
  message: "Configure a locally managed named tunnel with p0 plugin cloudflare configure first.",
});

export function makeCloudflareTunnelPlugin(options: {
  readonly allowsRemote: boolean;
  readonly development: boolean;
}) {
  return definePlugin({
    manifest: {
      id: pluginId,
      name: "Cloudflare Tunnel",
      description:
        "Publish this environment at your own HTTPS hostname. Cloudflare terminates TLS. Configure with p0 plugin cloudflare configure.",
      version: "1.0.0",
      unofficial: true,
      capabilities: ["network:outbound", "process:spawn"],
      externalServices: ["Cloudflare Tunnel"],
      httpRoutes: [],
    },
    actions: { status: { input: Schema.Struct({}), output: statusSchema } },
    start: Effect.gen(function* () {
      if (!options.allowsRemote)
        return yield* new PluginError({ message: "Managed policy blocks this tunnel." });
      if (options.development)
        return yield* new PluginError({
          message: "Run a production server to enable this tunnel.",
        });
      const context = yield* PluginContext;
      const origin = yield* context.environment.localOrigin;
      const local = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/u.exec(origin);
      if (!local || Number(local[1]) > 65535)
        return yield* new PluginError({
          message: "Cloudflare Tunnel needs a loopback HTTP listener.",
        });
      const stored = yield* context.storage.get(storageKey);
      const config = Option.flatMap(stored, decodeConfig);
      if (Option.isNone(config)) return yield* setupError;
      const { hostname: host, credentials: credential } = config.value;
      const fs = yield* FileSystem.FileSystem;
      const configError = () =>
        new PluginError({ message: "Could not prepare Cloudflare ingress." });
      const file = yield* fs
        .makeTempFileScoped({
          directory: context.dataDir,
          suffix: ".yml",
        })
        .pipe(Effect.mapError(configError));
      yield* fs
        .writeFileString(
          file,
          yield* encodeIngress({
            tunnel: credential.TunnelID,
            ingress: [{ hostname: host, service: origin }, { service: "http_status:404" }],
          }).pipe(Effect.mapError(configError)),
        )
        .pipe(Effect.mapError(configError));

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const env = yield* HostProcess.Environment;
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            "cloudflared",
            [
              "tunnel",
              "--config",
              file,
              "--no-autoupdate",
              "--metrics",
              "127.0.0.1:0",
              "--grace-period",
              "2s",
              "run",
              credential.TunnelID,
            ],
            {
              shell: false,
              detached: false,
              forceKillAfter: "5 seconds",
              extendEnv: false,
              env: {
                PATH: env.PATH,
                SystemRoot: env.SystemRoot,
                TUNNEL_CRED_CONTENTS: Redacted.make(
                  yield* encodeCredentials(credential).pipe(Effect.mapError(configError)),
                ),
              },
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            },
          ),
        )
        .pipe(
          Effect.mapError(
            () =>
              new PluginError({
                message: "Could not start cloudflared. Install it on the server's PATH.",
              }),
          ),
        );
      yield* context.reportStatus(`Starting cloudflared for https://${host}`);
      // Connector logs can contain credentials and request metadata. Never forward them.
      yield* child.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => /\bRegistered tunnel connection\b/u.test(line)),
        Stream.runForEach(() =>
          context.reportStatus(`Registered https://${host} · p0 pair --cloudflare`),
        ),
        Effect.ignore,
        Effect.andThen(child.exitCode.pipe(Effect.ignore)),
        Effect.andThen(
          context.reportStatus(
            "cloudflared stopped. Check credentials and toggle the plugin to retry.",
          ),
        ),
        Effect.forkScoped,
      );
      return {
        actions: {
          status: () =>
            child.isRunning.pipe(
              Effect.orElseSucceed(() => false),
              Effect.map((running) => ({ hostname: host, running })),
            ),
        },
      };
    }),
  });
}
