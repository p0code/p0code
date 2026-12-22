/**
 * Docker deploys on this machine, for HTTP, RPC, MCP and the `docker` plugin alike: off until the
 * plugin runs and a Docker account is enabled, only containers with its label, and nothing from a
 * request reaches `docker run` beyond `DockerEngine.runArgs`. Container labels are the only state.
 */
import {
  DOCKER_DEPLOY_PROVIDER_ID,
  DOCKER_LOG_LINES_DEFAULT,
  type DockerApp,
  type DockerAppActionInput,
  type DockerAppDetail,
  type DockerAppList,
  DockerDeployError,
  type DockerDeployInput,
  type DockerEngineStatus,
  DockerEnvName,
  type DockerLogsInput,
  type DockerLogsResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { DeployWorkspace } from "../DeployService.ts";
import { DeployStore } from "../DeployStore.ts";
import {
  type DockerContainer,
  DockerEngine,
  type DockerEngineError,
  type DockerRunSpec,
} from "./DockerEngine.ts";

export const LABEL_APP = "dev.p0code.deploy.app";
const LABEL_SOURCE = "dev.p0code.deploy.source";
/** The image reference, or the absolute build folder for project builds. */
const LABEL_REF = "dev.p0code.deploy.ref";
const LABEL_DOCKERFILE = "dev.p0code.deploy.dockerfile";
const LABEL_PROJECT = "dev.p0code.deploy.project";
const LABEL_PREVIOUS = "dev.p0code.deploy.previous";
const LABEL_ENV_KEYS = "dev.p0code.deploy.env";
const LABEL_AT = "dev.p0code.deploy.at";
/** The container port asked for, or "" when it follows the image's first EXPOSE. */
const LABEL_PORT = "dev.p0code.deploy.port";
/** The host port asked for, or "" when Docker picks one. */
const LABEL_HOST_PORT = "dev.p0code.deploy.hostport";
const LABEL_ATTEMPT = "dev.p0code.deploy.attempt";

/**
 * How long a new container gets to prove it started before the previous one is removed: it must
 * stay up for `settleMs` without restarting, and one with a health check must report healthy
 * within `limitMs`.
 */
export const DockerStartupCheck = Context.Reference<{
  readonly settleMs: number;
  readonly limitMs: number;
  readonly intervalMs: number;
}>("p0/deploy/docker/DockerStartupCheck", {
  defaultValue: () => ({ settleMs: 3_000, limitMs: 60_000, intervalMs: 500 }),
});

const containerName = (app: string) => `p0code-${app}`;

/** Where an image comes from once a request is resolved to this machine. */
export type DockerSource =
  | { readonly kind: "image"; readonly image: string }
  | {
      readonly kind: "project";
      /** Absolute, already checked to be inside the project. */
      readonly context: string;
      /** Absolute, inside `context`. */
      readonly dockerfile: string;
      readonly projectId: ProjectId | null;
    };

export interface DockerDeployOptions {
  readonly port?: number;
  readonly hostPort?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export class DockerDeploy extends Context.Service<
  DockerDeploy,
  {
    /** Never fails: an unreachable engine is reported in the status. */
    readonly engineStatus: Effect.Effect<DockerEngineStatus>;
    /** Lists nothing, without failing, while Docker is off or unreachable. */
    readonly list: Effect.Effect<DockerAppList, DockerDeployError>;
    readonly inspect: (name: string) => Effect.Effect<DockerAppDetail, DockerDeployError>;
    readonly logs: (input: DockerLogsInput) => Effect.Effect<DockerLogsResult, DockerDeployError>;
    readonly deploy: (input: DockerDeployInput) => Effect.Effect<DockerApp, DockerDeployError>;
    /** For callers that already resolved and checked the source, such as the deploy provider. */
    readonly deploySource: (
      name: string,
      source: DockerSource,
      options: DockerDeployOptions,
    ) => Effect.Effect<DockerApp, DockerDeployError>;
    readonly act: (
      input: DockerAppActionInput,
    ) => Effect.Effect<DockerApp | null, DockerDeployError>;
    /** Set by the bundled Docker plugin while it runs; Docker stays off otherwise. */
    readonly setPluginActive: (active: boolean) => Effect.Effect<void>;
  }
>()("p0/deploy/docker/DockerDeploy") {}

const fail = (reason: DockerDeployError["reason"], message: string) =>
  Effect.fail(new DockerDeployError({ reason, message }));

const fromEngine = (error: DockerEngineError) =>
  new DockerDeployError({
    reason: error.unavailable ? "unavailable" : "failed",
    message: error.message,
  });

const ENV_VALUE_FORBIDDEN = /[\r\n\0]/;
const MAX_ENV_VARS = 200;
const isEnvName = Schema.is(DockerEnvName);

const toApp = (container: DockerContainer): DockerApp => {
  const labels = container.labels;
  // A pinned host port stays configured on a stopped container, where nothing listens.
  const host = container.state === "running" ? (container.port?.host ?? null) : null;
  return {
    name: labels[LABEL_APP] ?? container.name,
    containerId: container.id.slice(0, 12),
    image: container.image,
    sourceKind: labels[LABEL_SOURCE] === "project" ? "project" : "image",
    state: container.state,
    health: container.health,
    restartCount: container.restartCount,
    deployedAt: labels[LABEL_AT] ?? "1970-01-01T00:00:00.000Z",
    port: container.port?.container ?? null,
    localUrl: host === null ? null : `http://127.0.0.1:${host}`,
    canRollback: (labels[LABEL_PREVIOUS] ?? "") !== "",
  };
};

/** The values of the variables this system set, read back from the container. */
const ownEnv = (container: DockerContainer): Record<string, string> => {
  const keys = new Set((container.labels[LABEL_ENV_KEYS] ?? "").split(",").filter(Boolean));
  const env: Record<string, string> = {};
  for (const entry of container.env) {
    const at = entry.indexOf("=");
    const key = at === -1 ? entry : entry.slice(0, at);
    if (keys.has(key)) env[key] = at === -1 ? "" : entry.slice(at + 1);
  }
  return env;
};

const sourceOf = (container: DockerContainer): DockerSource | null => {
  const labels = container.labels;
  const ref = labels[LABEL_REF];
  if (!ref) return null;
  if (labels[LABEL_SOURCE] === "project") {
    const dockerfile = labels[LABEL_DOCKERFILE];
    if (!dockerfile) return null;
    return {
      kind: "project",
      context: ref,
      dockerfile,
      projectId: (labels[LABEL_PROJECT] as ProjectId | undefined) ?? null,
    };
  }
  return { kind: "image", image: ref };
};

/** A port label as a number; null when it is empty or absent. */
const labelPort = (container: DockerContainer | null, label: string): number | null => {
  const value = Number.parseInt(container?.labels[label] ?? "", 10);
  return Number.isInteger(value) && value > 0 ? value : null;
};

const isUp = (container: DockerContainer) =>
  container.state === "running" || container.state === "restarting";

const make = Effect.gen(function* () {
  const engine = yield* DockerEngine;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* DeployStore;
  const workspace = yield* DeployWorkspace;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // One change at a time: deploys replace containers by name and share loopback ports.
  const lock = yield* Semaphore.make(1);
  const pluginActive = yield* Ref.make(false);

  const enabled = Effect.gen(function* () {
    if (!(yield* Ref.get(pluginActive))) return false;
    const accounts = yield* store.listAccounts;
    return accounts.some(
      (account) => account.pluginId === DOCKER_DEPLOY_PROVIDER_ID && account.enabled !== false,
    );
  }).pipe(Effect.orElseSucceed(() => false));

  const requireEnabled = Effect.gen(function* () {
    if (!(yield* enabled)) {
      return yield* fail(
        "disabled",
        "Docker deploys are off. Turn on the Docker plugin in Settings → Plugins, then link Docker under Settings → Deploy.",
      );
    }
  });

  const engineStatus: Effect.Effect<DockerEngineStatus> = Effect.gen(function* () {
    const isEnabled = yield* enabled;
    return yield* engine.version.pipe(
      Effect.map((version): DockerEngineStatus => ({
        available: true,
        version,
        enabled: isEnabled,
        message: null,
      })),
      Effect.catch((error) =>
        Effect.succeed<DockerEngineStatus>({
          available: false,
          version: null,
          enabled: isEnabled,
          message: error.message,
        }),
      ),
    );
  });

  /** The app's container, failing when its name is taken by one this system did not make. */
  const findOwn = Effect.fn("DockerDeploy.findOwn")(function* (name: string) {
    const found = yield* engine.inspect(containerName(name)).pipe(Effect.mapError(fromEngine));
    if (Option.isNone(found)) return null;
    if (found.value.labels[LABEL_APP] !== name) {
      return yield* fail(
        "not-ours",
        `A container named ${containerName(name)} exists that p0code did not create. Pick another name.`,
      );
    }
    return found.value;
  });

  const requireOwn = Effect.fn("DockerDeploy.requireOwn")(function* (name: string) {
    const found = yield* findOwn(name);
    if (found === null) return yield* fail("not-found", `No Docker app named ${name}.`);
    return found;
  });

  const isContained = (base: string, candidate: string) => {
    const relative = path.relative(base, candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };

  const realPath = (target: string, what: string) =>
    fs
      .realPath(target)
      .pipe(
        Effect.mapError(
          () => new DockerDeployError({ reason: "invalid", message: `${what} does not exist.` }),
        ),
      );

  /** A folder and Dockerfile inside the project, with symlinks resolved. */
  const resolveProject = Effect.fn("DockerDeploy.resolveProject")(function* (
    projectId: ProjectId,
    directory: string | undefined,
    dockerfile: string | undefined,
  ) {
    const root = yield* workspace.projectRoot(projectId);
    if (root === null)
      return yield* fail("not-found", "This project's folder is not known on this server.");
    const realRoot = yield* realPath(root, "The project folder");
    const context = yield* realPath(path.resolve(realRoot, directory ?? "."), "The build folder");
    if (!isContained(realRoot, context)) {
      return yield* fail("invalid", "The build folder must be inside the project.");
    }
    const file = yield* realPath(
      path.resolve(context, dockerfile ?? "Dockerfile"),
      "The Dockerfile",
    );
    if (!isContained(context, file)) {
      return yield* fail("invalid", "The Dockerfile must be inside the build folder.");
    }
    return { kind: "project", context, dockerfile: file, projectId } satisfies DockerSource;
  });

  const checkEnv = (env: Readonly<Record<string, string>>) =>
    Object.keys(env).length > MAX_ENV_VARS
      ? fail("invalid", `At most ${MAX_ENV_VARS} variables.`)
      : !Object.keys(env).every(isEnvName)
        ? fail("invalid", "Variable names use letters, digits and underscores.")
        : Object.values(env).some((value) => ENV_VALUE_FORBIDDEN.test(value))
          ? fail("invalid", "Variable values cannot contain line breaks or NUL.")
          : Effect.void;

  /** Why a new container did not start, with its newest log lines. */
  const startupFailure = Effect.fn("DockerDeploy.startupFailure")(function* (
    id: string,
    container: DockerContainer | null,
    why: string,
  ) {
    const lines = yield* engine.logs(id, 10).pipe(Effect.orElseSucceed(() => []));
    const exit = container?.exitCode ? ` (exit code ${container.exitCode})` : "";
    const detail = container?.error ? `\n${container.error}` : "";
    const logs = lines.length === 0 ? "" : `\nLast log lines:\n${lines.join("\n")}`;
    return yield* fail("failed", `The new container ${why}${exit}.${detail}${logs}`);
  });

  /**
   * Waits for a just-started container to stay up and, when it has a health check, report
   * healthy. Fails with what went wrong and its newest log lines otherwise.
   */
  const awaitStartup = Effect.fn("DockerDeploy.awaitStartup")(function* (id: string) {
    const check = yield* DockerStartupCheck;
    const startedAt = yield* Clock.currentTimeMillis;
    while (true) {
      const found = yield* engine.inspect(id).pipe(Effect.mapError(fromEngine));
      if (Option.isNone(found))
        return yield* startupFailure(id, null, "disappeared right after it started");
      const container = found.value;
      if (container.state !== "running" || container.restartCount > 0) {
        return yield* startupFailure(id, container, "stopped right after it started");
      }
      if (container.health === "unhealthy") {
        return yield* startupFailure(id, container, "failed its health check");
      }
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      if (
        (container.health === "none" || container.health === "healthy") &&
        elapsed >= check.settleMs
      )
        return container;
      if (elapsed >= check.limitMs) {
        return yield* startupFailure(
          id,
          container,
          `did not pass its health check within ${Math.round(check.limitMs / 1000)} seconds`,
        );
      }
      yield* Effect.sleep(check.intervalMs);
    }
  });

  /** Runs `spec` and waits for it to start; a container that does not is removed again. */
  const runChecked = Effect.fn("DockerDeploy.runChecked")(function* (spec: DockerRunSpec) {
    const id = yield* engine.run(spec).pipe(Effect.mapError(fromEngine));
    yield* awaitStartup(id).pipe(Effect.tapError(() => engine.remove(id).pipe(Effect.ignore)));
    return id;
  });

  /**
   * Starts `spec` in place of `current`, which is set aside, and only stopped when the new
   * container needs its host port, until the new one has started. A failed start puts it back,
   * so a bad deploy never takes the app down.
   */
  const swap = Effect.fn("DockerDeploy.swap")(function* (
    current: DockerContainer,
    spec: DockerRunSpec,
  ) {
    // App names have no dots, so this cannot be another app's container.
    const aside = `${spec.name}.old`;
    const leftover = yield* engine.inspect(aside).pipe(Effect.mapError(fromEngine));
    if (Option.isSome(leftover)) {
      return yield* fail(
        "failed",
        `A previous deployment left ${aside} behind. Inspect it before retrying.`,
      );
    }
    yield* engine.rename(current.id, aside).pipe(Effect.mapError(fromEngine));
    const wasUp = isUp(current);
    // The old container has to let go of its port before the new one binds it.
    const stopFirst = wasUp && spec.port?.host != null && spec.port.host === current.port?.host;
    const restore = Effect.gen(function* () {
      // A failed `docker run` can leave a created container holding the name.
      const failed = yield* engine.inspect(spec.name);
      if (
        Option.isSome(failed) &&
        failed.value.labels[LABEL_ATTEMPT] === spec.labels[LABEL_ATTEMPT] &&
        failed.value.labels[LABEL_APP] === spec.labels[LABEL_APP]
      )
        yield* engine.remove(failed.value.id);
      yield* engine.rename(current.id, spec.name);
      if (stopFirst) yield* engine.start(current.id);
    }).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not restore the previous Docker container", {
          container: aside,
          error: error.message,
        }),
      ),
    );
    const id = yield* Effect.gen(function* () {
      if (stopFirst) yield* engine.stop(current.id).pipe(Effect.mapError(fromEngine));
      return yield* runChecked(spec);
    }).pipe(Effect.onError(() => restore));
    yield* engine
      .remove(current.id)
      .pipe(Effect.catch((error) => Effect.logWarning(error.message, { container: aside })));
    return id;
  });

  /** Pulls or builds, then swaps the container. Call with the lock held. */
  const replace = Effect.fn("DockerDeploy.replace")(function* (
    name: string,
    source: DockerSource,
    options: DockerDeployOptions & { readonly image?: string },
  ) {
    const current = yield* findOwn(name);
    const now = yield* DateTime.now;
    let image = options.image;
    if (image === undefined) {
      if (source.kind === "image") {
        const pulled = yield* engine.pull(source.image).pipe(Effect.result);
        // A local-only image cannot be pulled; use it when it is there.
        if (
          Result.isFailure(pulled) &&
          Option.isNone(yield* engine.imageInfo(source.image).pipe(Effect.mapError(fromEngine)))
        ) {
          return yield* fromEngine(pulled.failure);
        }
        image = source.image;
      } else {
        image = `p0code/${name}:${DateTime.formatIso(now)
          .replace(/[^0-9]/g, "")
          .slice(0, 14)}`;
        yield* engine
          .build({
            context: source.context,
            dockerfile: source.dockerfile,
            tag: image,
            labels: { [LABEL_APP]: name },
          })
          .pipe(Effect.mapError(fromEngine));
      }
    }
    const info = yield* engine.imageInfo(image).pipe(Effect.mapError(fromEngine));
    if (Option.isNone(info)) return yield* fail("failed", `Image ${image} is not on this machine.`);

    // Ports asked for stay pinned across redeploys and rollbacks; the rest follow the image and
    // Docker. Containers from before the port label kept their container port, so keep it.
    const explicitPort =
      options.port ??
      (current !== null && !(LABEL_PORT in current.labels)
        ? (current.port?.container ?? null)
        : labelPort(current, LABEL_PORT));
    const explicitHostPort =
      options.hostPort ??
      (current !== null && !(LABEL_HOST_PORT in current.labels)
        ? (current.port?.host ?? null)
        : labelPort(current, LABEL_HOST_PORT));
    const containerPort =
      explicitPort ?? info.value.exposedPorts[0] ?? current?.port?.container ?? null;
    // A running app keeps its address when Docker picked it; the label still says auto.
    const hostPort =
      explicitHostPort ??
      (current !== null && isUp(current) && current.port?.container === containerPort
        ? current.port.host
        : null);
    const env = options.env ?? (current === null ? {} : ownEnv(current));
    yield* checkEnv(env);

    const previous =
      current === null || current.imageId === info.value.id
        ? (current?.labels[LABEL_PREVIOUS] ?? "")
        : current.imageId;
    const spec: DockerRunSpec = {
      name: containerName(name),
      image: source.kind === "image" && options.image === undefined ? source.image : image,
      env,
      port: containerPort === null ? null : { container: containerPort, host: hostPort },
      labels: {
        [LABEL_APP]: name,
        [LABEL_ATTEMPT]: yield* random.uuidV4(),
        [LABEL_SOURCE]: source.kind,
        [LABEL_REF]: source.kind === "image" ? source.image : source.context,
        ...(source.kind === "project"
          ? {
              [LABEL_DOCKERFILE]: source.dockerfile,
              ...(source.projectId === null ? {} : { [LABEL_PROJECT]: source.projectId }),
            }
          : {}),
        [LABEL_PREVIOUS]: previous,
        [LABEL_ENV_KEYS]: Object.keys(env).join(","),
        [LABEL_PORT]: explicitPort === null ? "" : String(explicitPort),
        [LABEL_HOST_PORT]: explicitHostPort === null ? "" : String(explicitHostPort),
        [LABEL_AT]: DateTime.formatIso(now),
      },
    };
    const id = yield* current === null ? runChecked(spec) : swap(current, spec);
    yield* Effect.logInfo("Docker app deployed", { app: name, image: spec.image });
    // Builds pile up otherwise; keep the running image and the one `rollback` returns to.
    yield* engine.removeImages(`${LABEL_APP}=${name}`, [info.value.id, previous]);
    const started = yield* engine.inspect(id).pipe(Effect.mapError(fromEngine));
    return Option.isSome(started)
      ? toApp(started.value)
      : yield* fail("failed", "The container disappeared right after it started.");
  });

  const deploySource = (name: string, source: DockerSource, options: DockerDeployOptions) =>
    requireEnabled.pipe(Effect.andThen(lock.withPermits(1)(replace(name, source, options))));

  return DockerDeploy.of({
    setPluginActive: Effect.fn("DockerDeploy.setPluginActive")((active: boolean) =>
      Ref.set(pluginActive, active),
    ),
    engineStatus,
    list: Effect.gen(function* () {
      const engineState = yield* engineStatus;
      if (!engineState.enabled || !engineState.available) return { engine: engineState, apps: [] };
      const containers = yield* engine.listByLabel(LABEL_APP).pipe(Effect.mapError(fromEngine));
      return {
        engine: engineState,
        apps: containers
          // Only containers this naming scheme owns; a copied label on another name is ignored.
          .filter(
            (container) => container.name === containerName(container.labels[LABEL_APP] ?? ""),
          )
          .map(toApp)
          .toSorted((a, b) => a.name.localeCompare(b.name)),
      };
    }),
    inspect: Effect.fn("DockerDeploy.inspect")(function* (name) {
      yield* requireEnabled;
      const container = yield* requireOwn(name);
      const usage =
        container.state === "running"
          ? yield* engine.stats(container.id).pipe(Effect.option)
          : Option.none();
      return {
        app: toApp(container),
        healthChecks: container.healthLog,
        usage: Option.getOrNull(usage),
        exitCode: container.state === "running" ? null : container.exitCode,
        error: container.error || null,
      };
    }),
    logs: Effect.fn("DockerDeploy.logs")(function* (input) {
      yield* requireEnabled;
      const container = yield* requireOwn(input.name);
      const lines = input.lines ?? DOCKER_LOG_LINES_DEFAULT;
      const output = yield* engine.logs(container.id, lines).pipe(Effect.mapError(fromEngine));
      // Keep a response small whatever the lines hold.
      let budget = 512 * 1024;
      const kept: Array<string> = [];
      for (let index = output.length - 1; index >= 0 && budget > 0; index -= 1) {
        const line = output[index] ?? "";
        budget -= line.length + 1;
        if (budget >= 0) kept.push(line);
      }
      return { lines: kept.toReversed(), truncated: kept.length < output.length };
    }),
    deploy: Effect.fn("DockerDeploy.deploy")(function* (input) {
      yield* requireEnabled;
      const source: DockerSource =
        input.source._tag === "image"
          ? { kind: "image", image: input.source.image }
          : yield* resolveProject(
              input.source.projectId,
              input.source.directory,
              input.source.dockerfile,
            );
      if (input.env !== undefined) yield* checkEnv(input.env);
      return yield* deploySource(input.name, source, {
        ...(input.port === undefined ? {} : { port: input.port }),
        ...(input.hostPort === undefined ? {} : { hostPort: input.hostPort }),
        ...(input.env === undefined ? {} : { env: input.env }),
      });
    }),
    deploySource,
    act: Effect.fn("DockerDeploy.act")(function* ({ name, action }) {
      yield* requireEnabled;
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const container = yield* requireOwn(name);
          switch (action) {
            case "start":
              yield* engine.start(container.id).pipe(Effect.mapError(fromEngine));
              break;
            case "stop":
              yield* engine.stop(container.id).pipe(Effect.mapError(fromEngine));
              break;
            case "remove":
              yield* engine.remove(container.id).pipe(Effect.mapError(fromEngine));
              yield* engine.removeImages(`${LABEL_APP}=${name}`, []);
              yield* Effect.logInfo("Docker app removed", { app: name });
              return null;
            case "redeploy":
            case "rollback": {
              const source = sourceOf(container);
              if (source === null)
                return yield* fail("failed", "This app's labels are incomplete; deploy it again.");
              const previous = container.labels[LABEL_PREVIOUS] ?? "";
              if (action === "rollback" && previous === "") {
                return yield* fail("invalid", "There is no earlier image to roll back to.");
              }
              // Ports come from the container's labels, so an auto port stays auto.
              return yield* replace(name, source, action === "rollback" ? { image: previous } : {});
            }
          }
          return toApp(yield* requireOwn(name));
        }),
      );
    }),
  });
});

export const layer = Layer.effect(DockerDeploy, make);
