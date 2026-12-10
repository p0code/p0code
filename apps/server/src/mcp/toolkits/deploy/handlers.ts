import { DeployError, type DeploymentStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { DeployService } from "../../../deploy/DeployService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DeployToolkit } from "./tools.ts";

const notMapped = (message: string): Effect.Effect<never, DeployError> =>
  Effect.fail(new DeployError({ reason: "not-mapped", message }));

export const layer = McpToolAccess.toLayer(DeployToolkit, {
  deploy_project: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadId = scope.thread?.threadId;
      const deploy = yield* DeployService;
      const overview = yield* deploy.overview;
      const mapping = overview.mappings[input.projectId];
      if (mapping === undefined) {
        return yield* notMapped(
          "This project has no deploy target. Choose one in Settings → Deploy, then ask again.",
        );
      }
      const account = overview.accounts.find((candidate) => candidate.id === mapping.accountId);
      if (account === undefined) {
        return yield* notMapped("This project's deploy account is not linked in this profile.");
      }
      const kinds = overview.providers.find(
        (candidate) => candidate.pluginId === account.pluginId,
      )?.supportedSourceKinds;
      // Deploy the working tree when the provider can take it; otherwise its Git connection.
      const sourceKind = kinds?.includes("local-build") === false ? "git" : "local-build";
      return yield* deploy.start({
        projectId: input.projectId,
        accountId: mapping.accountId,
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        sourceKind,
        ...(input.directory === undefined ? {} : { directory: input.directory }),
        ...(sourceKind === "git" && input.branch !== undefined ? { branch: input.branch } : {}),
        ...(input.envVars === undefined ? {} : { envVars: input.envVars }),
        ...(threadId === undefined ? {} : { threadId }),
      });
    }),
  ),
  deploy_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const deploy = yield* DeployService;
      const overview = yield* deploy.overview;
      const mapping = overview.mappings[input.projectId];
      const deployments = overview.deployments.filter(
        (record) => record.projectId === input.projectId,
      );
      const latest = deployments[0];
      const live: DeploymentStatus | null =
        latest === undefined
          ? null
          : yield* deploy
              .status({ accountId: latest.accountId, deploymentId: latest.deploymentId })
              .pipe(Effect.option, Effect.map(Option.getOrNull));
      return {
        target:
          mapping === undefined
            ? null
            : {
                accountId: mapping.accountId,
                provider:
                  overview.accounts.find((account) => account.id === mapping.accountId)?.pluginId ??
                  mapping.accountId,
                targetName: mapping.targetName,
                environment: mapping.defaultEnvironment,
              },
        deployments,
        live,
      };
    }),
  ),
  deploy_logs: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const deploy = yield* DeployService;
      const overview = yield* deploy.overview;
      const record =
        input.deploymentId === undefined
          ? overview.deployments.find((candidate) => candidate.projectId === input.projectId)
          : overview.deployments.find(
              (candidate) =>
                candidate.projectId === input.projectId &&
                candidate.deploymentId === input.deploymentId,
            );
      if (record === undefined) {
        return yield* notMapped("This project has no deployment to read logs from.");
      }
      const wanted = input.lines ?? 200;
      const lines = yield* deploy
        .logs({ accountId: record.accountId, deploymentId: record.deploymentId })
        .pipe(Stream.runCollect);
      return {
        deploymentId: record.deploymentId,
        lines: Array.from(lines).slice(-wanted),
      };
    }),
  ),
  deploy_rollback: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const deploy = yield* DeployService;
      return yield* deploy.rollback({
        projectId: input.projectId,
        ...(input.deploymentId === undefined ? {} : { deploymentId: input.deploymentId }),
      });
    }),
  ),
});
