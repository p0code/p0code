/**
 * The Docker Engine as the deploy code sees it: a few calls, run through the `docker` CLI so
 * `DOCKER_HOST`, contexts and Docker Desktop all work as they do in a terminal. Everything above
 * this file is tested against a fake; only argument building is tested here.
 */
import type { DockerContainerState, DockerHealth, DockerUsage } from "@t3tools/contracts";
import { resolveCommandPaths } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ProcessRunner, type ProcessRunInput } from "../../processRunner.ts";

export class DockerEngineError extends Schema.TaggedError<DockerEngineError>()(
  "DockerEngineError",
  {
    message: Schema.String,
    /** The `docker` command is not installed or the daemon does not answer. */
    unavailable: Schema.Boolean,
  },
) {}

export interface DockerContainer {
  readonly id: string;
  readonly name: string;
  /** The image reference the container was started from. */
  readonly image: string;
  readonly imageId: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly env: ReadonlyArray<string>;
  readonly state: DockerContainerState;
  readonly health: DockerHealth;
  readonly healthLog: ReadonlyArray<{
    readonly exitCode: number;
    readonly output: string;
    readonly at: string;
  }>;
  readonly restartCount: number;
  readonly exitCode: number;
  readonly error: string;
  /** The first published port; `host` is null while Docker has not assigned one. */
  readonly port: { readonly container: number; readonly host: number | null } | null;
}

export interface DockerRunSpec {
  readonly name: string;
  readonly image: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
  readonly port: { readonly container: number; readonly host: number | null } | null;
}

export interface DockerImageInfo {
  readonly id: string;
  readonly exposedPorts: ReadonlyArray<number>;
}

type Failing<A> = Effect.Effect<A, DockerEngineError>;

export class DockerEngine extends Context.Service<
  DockerEngine,
  {
    readonly version: Failing<string>;
    /** Every container, running or not, carrying `label`. */
    readonly listByLabel: (label: string) => Failing<ReadonlyArray<DockerContainer>>;
    readonly inspect: (nameOrId: string) => Failing<Option.Option<DockerContainer>>;
    readonly imageInfo: (ref: string) => Failing<Option.Option<DockerImageInfo>>;
    readonly pull: (image: string) => Failing<void>;
    readonly build: (input: {
      readonly context: string;
      readonly dockerfile: string;
      readonly tag: string;
      readonly labels: Readonly<Record<string, string>>;
    }) => Failing<void>;
    /** Starts a detached container and answers its id. */
    readonly run: (spec: DockerRunSpec) => Failing<string>;
    readonly start: (nameOrId: string) => Failing<void>;
    readonly stop: (nameOrId: string) => Failing<void>;
    readonly rename: (nameOrId: string, name: string) => Failing<void>;
    readonly remove: (nameOrId: string) => Failing<void>;
    /** Removes images carrying `label` except the `keep` ids. Images still in use stay. */
    readonly removeImages: (label: string, keep: ReadonlyArray<string>) => Effect.Effect<void>;
    /** The newest `lines` of stdout and stderr, oldest first, with Docker's timestamps. */
    readonly logs: (nameOrId: string, lines: number) => Failing<ReadonlyArray<string>>;
    readonly stats: (nameOrId: string) => Failing<DockerUsage>;
  }
>()("p0/deploy/docker/DockerEngine") {}

/**
 * `docker run` arguments. Nothing from a request becomes a flag of its own: no mounts, no host
 * network or PID namespace, no extra capabilities, and ports bind to loopback only.
 */
export const runArgs = (spec: DockerRunSpec, envFile: string | null): ReadonlyArray<string> => [
  "run",
  "--detach",
  "--name",
  spec.name,
  "--restart",
  "unless-stopped",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "1024",
  // json-file keeps `docker logs` working and the log files bounded whatever the daemon default.
  "--log-driver",
  "json-file",
  "--log-opt",
  "max-size=10m",
  "--log-opt",
  "max-file=3",
  ...Object.entries(spec.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
  ...(envFile === null ? [] : ["--env-file", envFile]),
  ...(spec.port === null
    ? []
    : ["--publish", `127.0.0.1:${spec.port.host ?? ""}:${spec.port.container}`]),
  "--",
  spec.image,
];

const Labels = Schema.NullOr(Schema.Record(Schema.String, Schema.String));
const PortBindings = Schema.NullOr(
  Schema.Record(
    Schema.String,
    Schema.NullOr(Schema.Array(Schema.Struct({ HostPort: Schema.optionalKey(Schema.String) }))),
  ),
);
const InspectedContainer = Schema.Struct({
  Id: Schema.String,
  Name: Schema.String,
  Image: Schema.String,
  RestartCount: Schema.Number,
  Config: Schema.Struct({
    Image: Schema.String,
    Labels: Schema.optionalKey(Labels),
    Env: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  }),
  State: Schema.Struct({
    Status: Schema.String,
    ExitCode: Schema.Number,
    Error: Schema.optionalKey(Schema.String),
    Health: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          Status: Schema.String,
          Log: Schema.optionalKey(
            Schema.NullOr(
              Schema.Array(
                Schema.Struct({
                  Start: Schema.String,
                  ExitCode: Schema.Number,
                  Output: Schema.String,
                }),
              ),
            ),
          ),
        }),
      ),
    ),
  }),
  HostConfig: Schema.Struct({ PortBindings: Schema.optionalKey(PortBindings) }),
  NetworkSettings: Schema.Struct({ Ports: Schema.optionalKey(PortBindings) }),
});
const decodeContainers = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(InspectedContainer)),
);
const InspectedImage = Schema.Struct({
  Id: Schema.String,
  Config: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        ExposedPorts: Schema.optionalKey(
          Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
        ),
      }),
    ),
  ),
});
const decodeImages = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(InspectedImage)),
);
const StatsLine = Schema.Struct({
  CPUPerc: Schema.String,
  MemUsage: Schema.String,
  NetIO: Schema.String,
  PIDs: Schema.String,
});
const decodeStats = Schema.decodeUnknownOption(Schema.fromJsonString(StatsLine));

const STATES = new Set<string>([
  "created",
  "running",
  "paused",
  "restarting",
  "exited",
  "dead",
  "removing",
]);
const HEALTH = new Set<string>(["healthy", "unhealthy", "starting"]);

const firstPort = (
  bindings: typeof PortBindings.Type | undefined,
): { readonly container: number; readonly host: number | null } | null => {
  // Docker lists every exposed port, published or not, so a published one wins.
  let unpublished: { readonly container: number; readonly host: null } | null = null;
  for (const [key, hosts] of Object.entries(bindings ?? {})) {
    const container = Number.parseInt(key, 10);
    if (!Number.isInteger(container) || !key.endsWith("/tcp")) continue;
    const host = Number.parseInt(hosts?.[0]?.HostPort ?? "", 10);
    if (Number.isInteger(host) && host > 0) return { container, host };
    unpublished ??= { container, host: null };
  }
  return unpublished;
};

export const toContainer = (raw: typeof InspectedContainer.Type): DockerContainer => {
  const live = firstPort(raw.NetworkSettings.Ports);
  const configured = firstPort(raw.HostConfig.PortBindings);
  const health = raw.State.Health?.Status ?? "none";
  return {
    id: raw.Id,
    name: raw.Name.replace(/^\//, ""),
    image: raw.Config.Image,
    imageId: raw.Image,
    labels: raw.Config.Labels ?? {},
    env: raw.Config.Env ?? [],
    state: STATES.has(raw.State.Status) ? (raw.State.Status as DockerContainerState) : "dead",
    health: HEALTH.has(health) ? (health as DockerHealth) : "none",
    healthLog: (raw.State.Health?.Log ?? []).slice(-5).map((entry) => ({
      exitCode: entry.ExitCode,
      output: entry.Output.slice(0, 2_000),
      at: entry.Start,
    })),
    restartCount: raw.RestartCount,
    exitCode: raw.State.ExitCode,
    error: raw.State.Error ?? "",
    // A stopped container has no live bindings, only the ones it was configured with.
    port: live?.host == null ? (configured ?? live) : live,
  };
};

const UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

/** `12.5MiB` → bytes; unknown text → 0. */
export const parseSize = (text: string): number => {
  const match = /^\s*([\d.]+)\s*([a-zA-Z]*)\s*$/.exec(text);
  if (!match) return 0;
  const value = Number.parseFloat(match[1] ?? "");
  const unit = UNITS[(match[2] || "b").toLowerCase()];
  return Number.isFinite(value) && unit !== undefined ? Math.round(value * unit) : 0;
};

export const parseStats = (line: string): Option.Option<DockerUsage> =>
  decodeStats(line.trim()).pipe(
    Option.map((stats) => {
      const [memory = "", limit = ""] = stats.MemUsage.split("/");
      const [rx = "", tx = ""] = stats.NetIO.split("/");
      return {
        cpuPercent: Number.parseFloat(stats.CPUPerc) || 0,
        memoryBytes: parseSize(memory),
        memoryLimitBytes: parseSize(limit),
        networkRxBytes: parseSize(rx),
        networkTxBytes: parseSize(tx),
        pids: Number.parseInt(stats.PIDs, 10) || 0,
      };
    }),
  );

/** Merges `docker logs --timestamps` stdout and stderr in time order and keeps the newest. */
export const mergeLogs = (stdout: string, stderr: string, lines: number): ReadonlyArray<string> =>
  [...stdout.split("\n"), ...stderr.split("\n")]
    .filter((line) => line.length > 0)
    // RFC 3339 UTC timestamps sort as text; a stable sort keeps each stream's own order.
    .toSorted((a, b) => a.slice(0, 30).localeCompare(b.slice(0, 30)))
    .slice(-lines)
    .map((line) => (line.length > 4_000 ? `${line.slice(0, 4_000)}…` : line));

const tail = (text: string, lines: number) => text.trim().split("\n").slice(-lines).join("\n");

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnv = yield* HostProcess.Environment;
  const executable = yield* resolveCommandPaths("docker", { env: hostEnv, until: () => true }).pipe(
    Effect.map(([found]) => found ?? "docker"),
    Effect.timeoutOption("2 seconds"),
    Effect.map(Option.getOrElse(() => "docker")),
    Effect.orElseSucceed(() => "docker"),
  );

  const docker = (
    args: ReadonlyArray<string>,
    options?: Pick<ProcessRunInput, "timeout" | "maxOutputBytes">,
  ) =>
    runner
      .run({
        command: executable,
        args,
        timeout: options?.timeout ?? "30 seconds",
        ...(options?.maxOutputBytes === undefined
          ? {}
          : { maxOutputBytes: options.maxOutputBytes, outputMode: "truncate" as const }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new DockerEngineError({
              message:
                cause._tag === "ProcessSpawnError"
                  ? "Docker is not installed on this machine, or `docker` is not on the server's PATH."
                  : cause._tag === "ProcessTimeoutError"
                    ? `docker ${args[0]} timed out.`
                    : `docker ${args[0]} failed.`,
              unavailable: cause._tag === "ProcessSpawnError",
            }),
        ),
      );

  const checked = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    options?: Pick<ProcessRunInput, "timeout" | "maxOutputBytes">,
  ) {
    const output = yield* docker(args, options);
    if (output.code !== 0) {
      const detail = tail(`${output.stdout}\n${output.stderr}`, 20);
      return yield* new DockerEngineError({
        message: detail || `docker ${args[0]} exited with ${output.code}.`,
        unavailable: /Cannot connect to the Docker daemon|error during connect/i.test(detail),
      });
    }
    return output.stdout;
  });

  const inspectMany = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
    if (ids.length === 0) return [];
    const output = yield* docker(["container", "inspect", "--", ...ids]);
    // A container removed between `ps` and `inspect` makes the exit code non-zero; keep the rest.
    return Option.getOrElse(decodeContainers(output.stdout.trim() || "[]"), () => []).map(
      toContainer,
    );
  });

  const writeEnvFile = Effect.fnUntraced(function* (env: Readonly<Record<string, string>>) {
    if (Object.keys(env).length === 0) return null;
    // A file, not argv or the CLI's own environment: values stay out of `ps` and cannot change
    // how `docker` itself behaves (DOCKER_HOST, PATH).
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "p0-docker-env-" });
    const file = path.join(dir, "env");
    yield* fs.writeFileString(
      file,
      Object.entries(env)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
      { mode: 0o600 },
    );
    return file;
  });

  return DockerEngine.of({
    version: checked(["version", "--format", "{{.Server.Version}}"], {
      timeout: "10 seconds",
    }).pipe(Effect.map((text) => text.trim())),
    listByLabel: Effect.fn("DockerEngine.listByLabel")(function* (label) {
      const ids = yield* checked([
        "ps",
        "--all",
        "--no-trunc",
        "--filter",
        `label=${label}`,
        "--format",
        "{{.ID}}",
      ]);
      return yield* inspectMany(ids.split("\n").filter((id) => id.length > 0));
    }),
    inspect: Effect.fn("DockerEngine.inspect")(function* (nameOrId) {
      return Option.fromNullishOr((yield* inspectMany([nameOrId]))[0]);
    }),
    imageInfo: Effect.fn("DockerEngine.imageInfo")(function* (ref) {
      const output = yield* docker(["image", "inspect", "--", ref]);
      if (output.code !== 0) return Option.none();
      return decodeImages(output.stdout).pipe(
        Option.flatMap((images) => Option.fromNullishOr(images[0])),
        Option.map((image) => ({
          id: image.Id,
          exposedPorts: Object.keys(image.Config?.ExposedPorts ?? {})
            .filter((key) => key.endsWith("/tcp"))
            .map((key) => Number.parseInt(key, 10))
            .filter(Number.isInteger)
            .toSorted((a, b) => a - b),
        })),
      );
    }),
    pull: Effect.fn("DockerEngine.pull")(function* (image) {
      yield* checked(["pull", "--quiet", "--", image], { timeout: "20 minutes" });
    }),
    build: Effect.fn("DockerEngine.build")(function* (input) {
      yield* checked(
        [
          "build",
          "--file",
          input.dockerfile,
          "--tag",
          input.tag,
          ...Object.entries(input.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
          "--",
          input.context,
        ],
        { timeout: "30 minutes", maxOutputBytes: 4 * 1024 * 1024 },
      );
    }),
    run: Effect.fn("DockerEngine.run")(function* (spec) {
      const output = yield* Effect.scoped(
        writeEnvFile(spec.env).pipe(
          Effect.mapError(
            () =>
              new DockerEngineError({
                message: "Could not write the container's environment file.",
                unavailable: false,
              }),
          ),
          Effect.flatMap((envFile) => checked(runArgs(spec, envFile), { timeout: "2 minutes" })),
        ),
      );
      return output.trim();
    }),
    start: Effect.fn("DockerEngine.start")(function* (nameOrId) {
      yield* checked(["start", "--", nameOrId]);
    }),
    stop: Effect.fn("DockerEngine.stop")(function* (nameOrId) {
      yield* checked(["stop", "--time", "10", "--", nameOrId], { timeout: "1 minute" });
    }),
    rename: Effect.fn("DockerEngine.rename")(function* (nameOrId, name) {
      yield* checked(["rename", "--", nameOrId, name]);
    }),
    remove: Effect.fn("DockerEngine.remove")(function* (nameOrId) {
      // `--volumes` drops the container's anonymous volumes; a new container never reuses them.
      yield* checked(["rm", "--force", "--volumes", "--", nameOrId], { timeout: "1 minute" });
    }),
    removeImages: Effect.fn("DockerEngine.removeImages")(function* (label, keep) {
      const listed = yield* checked([
        "image",
        "ls",
        "--quiet",
        "--no-trunc",
        "--filter",
        `label=${label}`,
      ]).pipe(Effect.orElseSucceed(() => ""));
      const ids = [
        ...new Set(listed.split("\n").filter((id) => id.length > 0 && !keep.includes(id))),
      ];
      if (ids.length > 0) yield* docker(["image", "rm", "--", ...ids]).pipe(Effect.ignore);
    }),
    logs: Effect.fn("DockerEngine.logs")(function* (nameOrId, lines) {
      const output = yield* docker(
        ["logs", "--timestamps", "--tail", String(lines), "--", nameOrId],
        { maxOutputBytes: 2 * 1024 * 1024 },
      );
      if (output.code !== 0) {
        return yield* new DockerEngineError({
          message: tail(output.stderr, 5),
          unavailable: false,
        });
      }
      return mergeLogs(output.stdout, output.stderr, lines);
    }),
    stats: Effect.fn("DockerEngine.stats")(function* (nameOrId) {
      const text = yield* checked([
        "stats",
        "--no-stream",
        "--format",
        "{{json .}}",
        "--",
        nameOrId,
      ]);
      return yield* Effect.fromOption(parseStats(text)).pipe(
        Effect.mapError(
          () =>
            new DockerEngineError({
              message: "Could not read container stats.",
              unavailable: false,
            }),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(DockerEngine, make);
