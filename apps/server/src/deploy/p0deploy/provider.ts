/**
 * The built-in `p0deploy` deploy provider: a project's `p0deploy.json` builds a Docker image on
 * this machine, copies it over ssh and swaps it in behind Traefik on the servers it names. Linking
 * stores no credential; p0deploy uses this machine's ssh setup and its own deploy key.
 */
import type { DeployProviderDeployInput, DeployProviderProject } from "@t3tools/contracts";
import * as P0Deploy from "@t3tools/p0deploy";
import { checkDeployProvider, type DeployProvider, PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Digest from "effect/crypto/Digest";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { BuiltinDeployProviderInfo } from "../BuiltinDeployProviders.ts";
import { p0deployConfigHash } from "./snapshot.ts";

export const P0DEPLOY_PROVIDER_ID = "p0deploy" as const;

export const P0DEPLOY_PROVIDER_INFO: BuiltinDeployProviderInfo = {
  id: P0DEPLOY_PROVIDER_ID,
  label: "Remote server (SSH)",
  icon: "server",
  version: "1.0.0",
  description:
    "Build a project's Dockerfile and ship it over SSH to the servers in its p0deploy.json, behind Traefik.",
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
  supportedTargetKinds: [],
  supportedSourceKinds: ["local-build"],
};

/** The one pseudo-project a p0deploy account maps to; the config file names the real servers. */
const P0DEPLOY_PROJECT_ID = "config";

const CONFIG_FILE = "p0deploy.json";
const LOG_LINES = 200;
const ACCOUNT_LABEL = "SSH servers (p0deploy.json)";

// Only the server's recorded deployment id supplies the config digest for SSH reads.
// Keep old directory|image ids readable for rollback, which has a separate approval.
const deploymentIdOf = (directory: string, image: string, configHash: string) =>
  "p0deploy:" + configHash + "|" + directory + "|" + image;
export const splitDeploymentId = (deploymentId: string) => {
  const prefix = /^p0deploy:([a-f0-9]{64})\|/.exec(deploymentId);
  const start = prefix?.[0].length ?? 0;
  const at = deploymentId.lastIndexOf("|");
  return at <= start
    ? null
    : {
        directory: deploymentId.slice(start, at),
        image: deploymentId.slice(at + 1),
        configHash: prefix?.[1],
      };
};

const pluginError = (cause: unknown): PluginError =>
  isPluginError(cause)
    ? cause
    : new PluginError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const isPluginError = Schema.is(PluginError);

/** A cheap check that this machine can reach anything at all over ssh. */
const sshVersion: Effect.Effect<void, P0Deploy.DeployError, P0Deploy.Shell> = Effect.gen(
  function* () {
    const shell = yield* P0Deploy.Shell;
    const result = yield* shell.exec(["ssh", "-V"]);
    if (result.exitCode !== 0) {
      return yield* new P0Deploy.DeployError({
        code: "COMMAND_FAILED",
        message: "The ssh command is not available on this machine.",
      });
    }
  },
);

export const makeP0DeployProvider = Effect.fn("makeP0DeployProvider")(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const digester = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  /** A generated or hand-written config may not point the build outside the folder being deployed. */
  const contained = (root: string, candidate: string): boolean => {
    const relative = path.relative(root, candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };

  const realPath = (target: string) =>
    fs
      .realPath(target)
      .pipe(
        Effect.mapError(
          (cause) =>
            new PluginError({ message: `${target} does not exist or cannot be read.`, cause }),
        ),
      );

  /** p0deploy's shell, wired to this server's process spawner so ssh and docker run here. */
  const runP0 = <A, E>(
    effect: Effect.Effect<A, E, P0Deploy.Shell | FileSystem.FileSystem | Path.Path>,
  ) =>
    effect.pipe(
      Effect.provide(P0Deploy.layerShell({ verbose: false })),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(pluginError),
    );

  const load = (directory: string) =>
    runP0(P0Deploy.loadConfig(path.join(directory, CONFIG_FILE))).pipe(
      Effect.flatMap((loaded) =>
        Effect.gen(function* () {
          const realDirectory = yield* realPath(directory);
          const context = yield* realPath(loaded.contextDir);
          const dockerfile = yield* realPath(loaded.dockerfilePath);
          if (!contained(realDirectory, context) || !contained(context, dockerfile)) {
            return yield* new PluginError({
              message: `${CONFIG_FILE} points its build outside ${directory}. Keep build.context and build.dockerfile inside the project.`,
            });
          }
          return loaded;
        }),
      ),
    );

  /** Refuses a config other than the one whose approval card a person accepted. */
  const requireApprovedConfig = Effect.fnUntraced(function* (
    config: P0Deploy.DeployConfig,
    approvedHash: string | undefined,
    operation: "deploy" | "inspect" = "deploy",
  ) {
    const hash = yield* p0deployConfigHash(config).pipe(
      Effect.provideService(Digest.Digest, digester),
      Effect.mapError(pluginError),
    );
    if (approvedHash !== undefined && hash !== approvedHash) {
      return yield* new PluginError({
        message:
          operation === "inspect"
            ? "The p0deploy config changed since deployment. Restore the original settings or deploy again before reading remote status and logs."
            : "The p0deploy config changed after this was requested. Ask for it again and approve the new request.",
      });
    }
    return hash;
  });

  const loadRecordedConfig = Effect.fnUntraced(function* (
    parts: NonNullable<ReturnType<typeof splitDeploymentId>>,
  ) {
    if (!parts.configHash) {
      return yield* new PluginError({
        message:
          "This deployment has no saved SSH configuration fingerprint. Deploy again to enable remote status and logs.",
      });
    }
    const loaded = yield* load(parts.directory);
    yield* requireApprovedConfig(loaded.config, parts.configHash, "inspect");
    return loaded;
  });

  const provider: DeployProvider = {
    link: () =>
      runP0(sshVersion).pipe(
        Effect.as({ _tag: "linked" as const, accountLabel: ACCOUNT_LABEL }),
        Effect.orElseSucceed(() => ({
          _tag: "linked" as const,
          accountLabel: ACCOUNT_LABEL,
          warnings: [
            {
              code: "ssh-missing",
              message: "The ssh command is not available here, so deploys cannot reach a server.",
            },
          ],
        })),
      ),
    unlink: () => Effect.void,
    status: () =>
      runP0(sshVersion).pipe(
        Effect.as({ state: "linked" as const, accountLabel: ACCOUNT_LABEL, message: null }),
        Effect.orElseSucceed(() => ({
          state: "error" as const,
          accountLabel: null,
          message: "The ssh command is not available on this machine.",
        })),
      ),
    listProjects: (): Effect.Effect<ReadonlyArray<DeployProviderProject>, PluginError> =>
      Effect.succeed([
        {
          id: P0DEPLOY_PROJECT_ID,
          name: "Servers in p0deploy.json",
          kind: "docker-app",
        },
      ]),
    deploy: Effect.fn("P0DeployProvider.deploy")(function* (input: DeployProviderDeployInput) {
      const directory = input.source.directory ?? input.source.projectRoot;
      if (input.source.kind !== "local-build" || directory === undefined) {
        return yield* new PluginError({
          message: "p0deploy builds the project on this machine; choose Local build.",
        });
      }
      if (input.envVars !== undefined && Object.keys(input.envVars).length > 0) {
        return yield* new PluginError({
          message:
            "p0deploy takes variables from target.envFile or target.forwardEnv in p0deploy.json.",
        });
      }
      const loaded = yield* load(directory);
      const hash = yield* requireApprovedConfig(loaded.config, input.source.providerConfigHash);
      // P0Deploy.up uses the config this call loaded and verified, so it never re-reads it.
      const result = yield* runP0(P0Deploy.up(loaded));
      const url = result.targets.flatMap((target) => target.urls)[0];
      return {
        deploymentId: deploymentIdOf(directory, result.build.image, hash),
        ...(url === undefined ? {} : { url }),
      };
    }),
    deploymentStatus: Effect.fn("P0DeployProvider.deploymentStatus")(function* (input) {
      const parts = splitDeploymentId(input.deploymentId);
      if (parts === null) {
        return yield* new PluginError({ message: "Unknown p0deploy deployment." });
      }
      const loaded = yield* loadRecordedConfig(parts);
      const statuses = yield* Effect.forEach(loaded.config.targets, (target) =>
        runP0(P0Deploy.status(loaded, target)),
      );
      const matching =
        statuses.find((status) => status.current?.image === parts.image) ?? statuses[0];
      if (matching === undefined) {
        return {
          deploymentId: input.deploymentId,
          state: "error" as const,
          message: "p0deploy.json has no targets.",
        };
      }
      const running = matching.current?.status === "running";
      return {
        deploymentId: input.deploymentId,
        state: running ? ("ready" as const) : ("error" as const),
        ...(running
          ? {}
          : {
              message: `${matching.target} on ${matching.host} is not running.${
                matching.previous ? " The previous image is kept." : ""
              }`,
            }),
        ...(matching.urls[0] === undefined ? {} : { url: matching.urls[0] }),
      };
    }),
    logs: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const parts = splitDeploymentId(input.deploymentId);
          if (parts === null) {
            return yield* new PluginError({ message: "Unknown p0deploy deployment." });
          }
          const loaded = yield* loadRecordedConfig(parts);
          const target = loaded.config.targets[0];
          if (target === undefined) {
            return yield* new PluginError({ message: "p0deploy.json has no targets." });
          }
          const result = yield* runP0(P0Deploy.logs(loaded, target, { tail: LOG_LINES }));
          return Stream.fromIterable(result.logs.split("\n").slice(-LOG_LINES));
        }).pipe(Effect.mapError(pluginError)),
      ),
    rollback: Effect.fn("P0DeployProvider.rollback")(function* (input) {
      const parts = input.deploymentId === undefined ? null : splitDeploymentId(input.deploymentId);
      if (parts === null) {
        return yield* new PluginError({
          message: "Roll back from a deployment's page so p0deploy knows which image to restore.",
        });
      }
      const loaded = yield* load(parts.directory);
      const hash = yield* requireApprovedConfig(loaded.config, input.providerConfigHash);
      const tag = parts.image.slice(parts.image.lastIndexOf(":") + 1);
      const results = yield* Effect.forEach(loaded.config.targets, (target) =>
        runP0(P0Deploy.rollback(loaded, target, { to: tag })),
      );
      const url = results.flatMap((result) => result.urls)[0];
      return {
        deploymentId: deploymentIdOf(parts.directory, parts.image, hash),
        ...(url === undefined ? {} : { url }),
      };
    }),
    listDomains: () => Effect.succeed([]),
    setEnv: () =>
      Effect.fail(
        new PluginError({
          message:
            "p0deploy takes variables from target.envFile or target.forwardEnv in p0deploy.json.",
        }),
      ),
  };

  return checkDeployProvider(
    {
      id: P0DEPLOY_PROVIDER_INFO.id,
      label: P0DEPLOY_PROVIDER_INFO.label,
      icon: P0DEPLOY_PROVIDER_INFO.icon,
    },
    provider,
  );
});
