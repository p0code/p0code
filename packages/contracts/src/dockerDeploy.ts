import * as Schema from "effect/Schema";

import { IsoDateTime, PortSchema, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Docker deploys run containers on the environment's own Docker Engine. The server only manages
 * containers it labeled itself, publishes ports on loopback only, and never takes host mounts,
 * host networking or privileged mode from a request. Reaching a deployed app from elsewhere goes
 * through the environment's own forwarded ports, so its auth stays in front.
 */

/** The deploy provider id the built-in Docker provider registers under. */
export const DOCKER_DEPLOY_PROVIDER_ID = "docker" as const;

/** A lowercase slug; the container is named `p0code-<name>`. */
export const DockerAppName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/),
).annotate({
  description: "Lowercase letters, digits and dashes, starting with a letter or digit (max 48).",
});
export type DockerAppName = typeof DockerAppName.Type;

/** An image reference such as `nginx:1.27` or `ghcr.io/org/app@sha256:…`; never an option. */
export const DockerImageRef = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/),
).annotate({ description: "An image reference, e.g. nginx:1.27 or ghcr.io/org/app:tag." });
export type DockerImageRef = typeof DockerImageRef.Type;

/** Environment variable names Docker accepts without quoting surprises. */
export const DockerEnvName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
);
export const DockerEnv = Schema.Record(DockerEnvName, Schema.String);
export type DockerEnv = typeof DockerEnv.Type;

/** Builds the project's Dockerfile, or runs an existing image. */
export const DockerAppSource = Schema.Union([
  Schema.TaggedStruct("image", { image: DockerImageRef }),
  Schema.TaggedStruct("project", {
    projectId: ProjectId,
    /** A folder inside the project to build from; the project root when absent. */
    directory: Schema.optionalKey(TrimmedNonEmptyString),
    /** The Dockerfile, relative to the build folder; `Dockerfile` when absent. */
    dockerfile: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);
export type DockerAppSource = typeof DockerAppSource.Type;

export const DockerDeployInput = Schema.Struct({
  name: DockerAppName,
  source: DockerAppSource,
  /** The port the app listens on inside the container; absent uses the image's first EXPOSE. */
  port: Schema.optionalKey(PortSchema),
  /** The loopback port to publish it on; absent keeps the current one or lets Docker pick. */
  hostPort: Schema.optionalKey(PortSchema),
  /** Runtime variables. On a redeploy, absent keeps the current ones. */
  env: Schema.optionalKey(DockerEnv),
});
export type DockerDeployInput = typeof DockerDeployInput.Type;

export const DockerAppAction = Schema.Literals(["redeploy", "rollback", "start", "stop", "remove"]);
export type DockerAppAction = typeof DockerAppAction.Type;

export const DockerAppActionInput = Schema.Struct({
  name: DockerAppName,
  action: DockerAppAction,
});
export type DockerAppActionInput = typeof DockerAppActionInput.Type;

export const DockerAppInput = Schema.Struct({ name: DockerAppName });
export type DockerAppInput = typeof DockerAppInput.Type;

export const DOCKER_LOG_LINES_DEFAULT = 200;
export const DOCKER_LOG_LINES_MAX = 2_000;

export const DockerLogsInput = Schema.Struct({
  name: DockerAppName,
  /** The newest lines to return. */
  lines: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: DOCKER_LOG_LINES_MAX })),
  ),
});
export type DockerLogsInput = typeof DockerLogsInput.Type;

export const DockerLogsResult = Schema.Struct({
  lines: Schema.Array(Schema.String),
  /** Lines were cut to stay under the size limit. */
  truncated: Schema.Boolean,
});
export type DockerLogsResult = typeof DockerLogsResult.Type;

export const DockerContainerState = Schema.Literals([
  "created",
  "running",
  "paused",
  "restarting",
  "exited",
  "dead",
  "removing",
]);
export type DockerContainerState = typeof DockerContainerState.Type;

/** Docker's own HEALTHCHECK result; `none` when the image defines no health check. */
export const DockerHealth = Schema.Literals(["healthy", "unhealthy", "starting", "none"]);
export type DockerHealth = typeof DockerHealth.Type;

export const DockerApp = Schema.Struct({
  name: DockerAppName,
  containerId: TrimmedNonEmptyString,
  image: Schema.String,
  sourceKind: Schema.Literals(["image", "project"]),
  state: DockerContainerState,
  health: DockerHealth,
  restartCount: Schema.Number,
  /** When the image or build folder last went out. */
  deployedAt: IsoDateTime,
  /** The port inside the container, when one is published. */
  port: Schema.NullOr(PortSchema),
  /** `http://127.0.0.1:<hostPort>` on the server's machine, when a port is published. */
  localUrl: Schema.NullOr(Schema.String),
  /** Whether `rollback` has an earlier image to go back to. */
  canRollback: Schema.Boolean,
});
export type DockerApp = typeof DockerApp.Type;

export const DockerHealthCheck = Schema.Struct({
  exitCode: Schema.Number,
  output: Schema.String,
  at: Schema.String,
});

export const DockerUsage = Schema.Struct({
  cpuPercent: Schema.Number,
  memoryBytes: Schema.Number,
  memoryLimitBytes: Schema.Number,
  networkRxBytes: Schema.Number,
  networkTxBytes: Schema.Number,
  pids: Schema.Number,
});
export type DockerUsage = typeof DockerUsage.Type;

export const DockerAppDetail = Schema.Struct({
  app: DockerApp,
  /** Docker's last few health check results, newest last. */
  healthChecks: Schema.Array(DockerHealthCheck),
  /** Null while the container is not running. */
  usage: Schema.NullOr(DockerUsage),
  exitCode: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.String),
});
export type DockerAppDetail = typeof DockerAppDetail.Type;

export const DockerEngineStatus = Schema.Struct({
  /** Whether Docker Engine answers on this machine. */
  available: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  /** Whether a person turned Docker on under Settings → Deploy. */
  enabled: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export type DockerEngineStatus = typeof DockerEngineStatus.Type;

export const DockerAppList = Schema.Struct({
  engine: DockerEngineStatus,
  apps: Schema.Array(DockerApp),
});
export type DockerAppList = typeof DockerAppList.Type;

export const DockerDeployErrorReason = Schema.Literals([
  "disabled",
  "unavailable",
  "not-found",
  "not-ours",
  "invalid",
  "failed",
]);
export type DockerDeployErrorReason = typeof DockerDeployErrorReason.Type;

export class DockerDeployError extends Schema.TaggedError<DockerDeployError>()(
  "DockerDeployError",
  { reason: DockerDeployErrorReason, message: Schema.String },
  { httpApiStatus: 400 },
) {}
