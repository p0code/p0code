/**
 * The built-in `docker` deploy provider: Docker Engine on this machine, in the shape Settings →
 * Deploy and project mappings already use. Linking only checks that Docker answers; it stores no
 * credential. A project mapped to a Docker app builds that project's Dockerfile.
 */
import {
  DOCKER_DEPLOY_PROVIDER_ID,
  type DeploymentState,
  type DockerApp,
  DockerAppName,
  type DockerDeployError,
} from "@t3tools/contracts";
import { checkDeployProvider, type DeployProvider, PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { BuiltinDeployProviderInfo } from "../BuiltinDeployProviders.ts";
import {
  detectProject,
  GENERATED_DOCKERFILE_DIR,
  GENERATED_DOCKERIGNORE_HEADER,
  GENERATED_DOCKERIGNORE_NAME,
} from "../detect.ts";
import { DockerDeploy } from "./DockerDeploy.ts";

export const DOCKER_PROVIDER_INFO: BuiltinDeployProviderInfo = {
  id: DOCKER_DEPLOY_PROVIDER_ID,
  label: "Docker",
  icon: "container",
  version: "1.0.0",
  description: "Run apps as containers on this machine's Docker Engine.",
  supportedOperations: [
    "link",
    "unlink",
    "status",
    "list-projects",
    "deploy",
    "deployment-status",
    "logs",
    "rollback",
    "list-domains",
  ],
  // Left empty on purpose: this list reaches every client with the overview, and clients from
  // before `docker-app` reject the whole overview when they see it.
  supportedTargetKinds: [],
  supportedSourceKinds: ["local-build"],
};

const LOG_LINES = 500;

const pluginError = (error: DockerDeployError) => new PluginError({ message: error.message });
const isAppName = Schema.is(DockerAppName);

const stateOf = (app: DockerApp): DeploymentState => {
  if (app.state === "running") {
    return app.health === "starting" ? "building" : app.health === "unhealthy" ? "error" : "ready";
  }
  return app.state === "created" || app.state === "restarting" ? "building" : "error";
};

export const makeDockerDeployProvider = Effect.gen(function* () {
  const docker = yield* DockerDeploy;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  /**
   * The Dockerfile to build: the folder's own, or one written from the detected framework. It
   * lives in `.p0code/` so it never shadows a Dockerfile the person wrote.
   */
  const dockerfileFor = Effect.fn("DockerDeployProvider.dockerfileFor")(function* (
    context: string,
  ) {
    const detection = yield* detectProject(context).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (detection === null) {
      return yield* new PluginError({
        message: `No Dockerfile in ${context}. Add one, or use a Next.js, Node (with a start script) or static folder that p0code can build.`,
      });
    }
    const dockerfile = path.join(context, detection.dockerfile);
    if (detection.generated === null) return dockerfile;
    const write = (target: string, contents: string, refreshGenerated: boolean) => {
      const create = fs
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(
          Effect.andThen(fs.writeFileString(target, contents)),
          Effect.provideService(FileSystem.FileSystem, fs),
        );
      return fs.exists(target).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.orElseSucceed(() => false),
        Effect.flatMap((present) => {
          if (!present) return create;
          if (!refreshGenerated) return Effect.void;
          return fs.readFileString(target).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.orElseSucceed(() => ""),
            // Only files p0code owns are refreshed; a hand-written one is left alone.
            Effect.flatMap((previous) =>
              previous.startsWith(GENERATED_DOCKERIGNORE_HEADER) ||
              previous.startsWith(".git\n.env\n")
                ? create
                : Effect.void,
            ),
          );
        }),
        Effect.mapError(
          (cause) =>
            new PluginError({
              message: `Could not write ${target}. Add a Dockerfile yourself or make the folder writable.`,
              cause,
            }),
        ),
      );
    };
    yield* write(dockerfile, detection.generated, false);
    if (detection.generatedDockerignore !== null) {
      yield* write(
        path.join(context, GENERATED_DOCKERFILE_DIR, GENERATED_DOCKERIGNORE_NAME),
        detection.generatedDockerignore,
        true,
      );
    }
    return dockerfile;
  });

  const appByContainer = (containerId: string) =>
    docker.list.pipe(
      Effect.mapError(pluginError),
      // A turned-off or unreachable engine lists nothing, which must not read as "this
      // container is gone".
      Effect.filterOrFail(
        (list) => list.engine.enabled && list.engine.available,
        (list) =>
          new PluginError({
            message: list.engine.enabled
              ? (list.engine.message ?? "Docker is not available.")
              : "Docker deploys are off on this environment.",
          }),
      ),
      Effect.map((list) => list.apps.find((app) => app.containerId === containerId.slice(0, 12))),
    );

  const requireName = (id: string): Effect.Effect<string, PluginError> =>
    isAppName(id)
      ? Effect.succeed(id)
      : Effect.fail(
          new PluginError({
            message: "Docker app names use lowercase letters, digits and dashes (max 48).",
          }),
        );

  const provider: DeployProvider = {
    link: () =>
      docker.engineStatus.pipe(
        Effect.flatMap((status) =>
          status.available
            ? Effect.succeed({
                _tag: "linked" as const,
                accountLabel: `Docker ${status.version ?? ""} on this machine`.replace("  ", " "),
              })
            : Effect.fail(
                new PluginError({ message: status.message ?? "Docker is not available." }),
              ),
        ),
      ),
    unlink: () => Effect.void,
    status: () =>
      docker.engineStatus.pipe(
        Effect.map((status) => ({
          state: status.available ? ("linked" as const) : ("error" as const),
          accountLabel: status.available ? `Docker ${status.version ?? ""}`.trim() : null,
          message: status.message,
        })),
      ),
    listProjects: () =>
      docker.list.pipe(
        Effect.mapError(pluginError),
        Effect.map((list) =>
          list.apps.map((app) => ({
            id: app.name,
            name: app.name,
            kind: "docker-app" as const,
            ...(app.localUrl === null ? {} : { url: app.localUrl }),
          })),
        ),
      ),
    deploy: Effect.fn("DockerDeployProvider.deploy")(function* (input) {
      const name = yield* requireName(input.target.id);
      const context = input.source.directory ?? input.source.projectRoot;
      if (input.source.kind !== "local-build" || context === undefined) {
        return yield* new PluginError({
          message: "Docker deploys build the project's Dockerfile.",
        });
      }
      // Only write a Dockerfile into the person's checkout once Docker can actually take the deploy.
      const engine = yield* docker.engineStatus.pipe(Effect.mapError(pluginError));
      if (!engine.enabled) {
        return yield* new PluginError({ message: "Docker deploys are off on this environment." });
      }
      if (!engine.available) {
        return yield* new PluginError({ message: engine.message ?? "Docker is not available." });
      }
      // DeployService resolved the folder and kept it inside the project unless the person
      // allowed one outside, as it does for every provider.
      const dockerfile = yield* dockerfileFor(context);
      const app = yield* docker
        .deploySource(
          name,
          {
            kind: "project",
            context,
            dockerfile,
            projectId: null,
          },
          input.envVars === undefined ? {} : { env: input.envVars },
        )
        .pipe(Effect.mapError(pluginError));
      return {
        deploymentId: app.containerId,
        ...(app.localUrl === null ? {} : { url: app.localUrl }),
      };
    }),
    deploymentStatus: (input) =>
      appByContainer(input.deploymentId).pipe(
        Effect.map((app) =>
          app === undefined
            ? {
                deploymentId: input.deploymentId,
                state: "canceled" as const,
                message: "This container was replaced or removed.",
              }
            : {
                deploymentId: input.deploymentId,
                state: stateOf(app),
                ...(app.localUrl === null ? {} : { url: app.localUrl }),
              },
        ),
      ),
    logs: (input) =>
      Stream.unwrap(
        appByContainer(input.deploymentId).pipe(
          Effect.flatMap((app) =>
            app === undefined
              ? Effect.fail(new PluginError({ message: "This container was replaced or removed." }))
              : docker
                  .logs({ name: app.name, lines: LOG_LINES })
                  .pipe(Effect.mapError(pluginError)),
          ),
          Effect.map((result) => Stream.fromIterable(result.lines)),
        ),
      ),
    rollback: (input) =>
      (input.deploymentId === undefined
        ? requireName(input.target.id)
        : Effect.fail(
            new PluginError({
              message:
                "Docker keeps only the previous image, so it cannot restore a chosen deployment. Use Roll back on the app under Docker settings.",
            }),
          )
      ).pipe(
        Effect.flatMap((name) =>
          docker.act({ name, action: "rollback" }).pipe(Effect.mapError(pluginError)),
        ),
        Effect.flatMap((app) =>
          app === null
            ? Effect.fail(new PluginError({ message: "The app was removed." }))
            : Effect.succeed({
                deploymentId: app.containerId,
                ...(app.localUrl === null ? {} : { url: app.localUrl }),
              }),
        ),
      ),
    listDomains: () => Effect.succeed([]),
    setEnv: () =>
      Effect.fail(
        new PluginError({
          message: "Docker apps take their variables with each deploy; pass them when deploying.",
        }),
      ),
  };
  return checkDeployProvider(
    {
      id: DOCKER_PROVIDER_INFO.id,
      label: DOCKER_PROVIDER_INFO.label,
      icon: DOCKER_PROVIDER_INFO.icon,
    },
    provider,
  );
});
