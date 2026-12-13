import { DeployError, type DeploymentStatus, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isAgentPublishThread } from "../../../deploy/agentPublish/provider.ts";
import { DeployService } from "../../../deploy/DeployService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DeployToolkit } from "./tools.ts";

const notMapped = (message: string): Effect.Effect<never, DeployError> =>
  Effect.fail(new DeployError({ reason: "not-mapped", message }));

/** These tools act on the calling thread's own project, never another one's. */
const callerProject = Effect.fn("DeployToolkit.callerProject")(function* (projectId: ProjectId) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  if (threadId === undefined) {
    return yield* new DeployError({
      reason: "unknown-project",
      message: "This tool only works from a thread.",
    });
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(
    Effect.mapError(
      () =>
        new DeployError({
          reason: "provider-failed",
          message: "Could not read the calling thread's project.",
        }),
    ),
  );
  if (shell === null || shell.projectId !== projectId) {
    return yield* new DeployError({
      reason: "unknown-project",
      message: "This tool only works on the calling thread's project.",
    });
  }
  if (isAgentPublishThread(threadId, shell.title)) {
    return yield* new DeployError({
      reason: "unknown-project",
      message: "This thread was started to publish a site; it cannot deploy.",
    });
  }
  return threadId;
});

/** An app name from the folder name that fits `[a-z0-9-]{1,48}` and no other project uses. */
const serverAppName = (
  folder: string,
  projectId: ProjectId,
  taken: ReadonlySet<string>,
): string => {
  const slug =
    folder
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "app";
  return taken.has(slug) ? `${slug}-${projectId.slice(0, 4).toLowerCase()}`.slice(0, 48) : slug;
};

/**
 * With no deploy target set and exactly one linked p0server, an agent's deploy goes there as an
 * app named after the project folder, the same as the one-click button in the thread header.
 */
const mapToLinkedServer = Effect.fn("DeployToolkit.mapToLinkedServer")(function* (
  projectId: ProjectId,
) {
  const deploy = yield* DeployService;
  const overview = yield* deploy.overview;
  const servers = overview.accounts.filter(
    (account) =>
      account.pluginId === "p0server" &&
      account.enabled !== false &&
      account.status.state === "linked",
  );
  const root = yield* deploy.projectRoot(projectId);
  if (servers.length !== 1 || servers[0] === undefined || root === null) return false;
  const folder = root.split(/[\\/]/).findLast((part) => part !== "") ?? "app";
  const taken = new Set(
    Object.entries(overview.mappings)
      .filter(([mapped]) => mapped !== projectId)
      .map(([, mapping]) => mapping.targetId),
  );
  yield* deploy.mapProject({
    projectId,
    mapping: {
      accountId: servers[0].id,
      targetKind: "docker-app",
      targetId: serverAppName(folder, projectId, taken),
      targetName: folder,
      defaultEnvironment: "production",
    },
  });
  return true;
});

export const layer = McpToolAccess.toLayer(DeployToolkit, {
  deploy_project: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      let overview = yield* deploy.overview;
      if (overview.mappings[input.projectId] === undefined) {
        if (yield* mapToLinkedServer(input.projectId)) overview = yield* deploy.overview;
      }
      const mapping = overview.mappings[input.projectId];
      if (mapping === undefined) {
        return yield* notMapped(
          "This project has no deploy target. Choose one in Settings → Deploy (or link your server there), then ask again.",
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
        threadId,
      });
    }),
  ),
  deploy_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      yield* callerProject(input.projectId);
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
  deploy_logs: McpToolAccess.reachesHost("read deployment logs", (input) =>
    Effect.gen(function* () {
      yield* callerProject(input.projectId);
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
      const threadId = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      return yield* deploy.rollback({
        projectId: input.projectId,
        ...(input.deploymentId === undefined ? {} : { deploymentId: input.deploymentId }),
        threadId,
      });
    }),
  ),
});
