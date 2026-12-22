import {
  DOCKER_DEPLOY_PROVIDER_ID,
  DeployError,
  type DeployOverview,
  type DeploymentStatus,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isAgentPublishThread } from "../../../deploy/agentPublish/provider.ts";
import { DeployService, threadAppName } from "../../../deploy/DeployService.ts";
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
  return { threadId, title: shell.title };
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
  if (!taken.has(slug)) return slug;
  const suffix = projectId.slice(0, 4).toLowerCase();
  for (let attempt = 1; ; attempt += 1) {
    const tail = attempt === 1 ? suffix : `${suffix}-${attempt}`;
    const head = slug.slice(0, Math.max(1, 48 - tail.length - 1)).replace(/-+$/g, "") || "app";
    const candidate = `${head}-${tail}`.slice(0, 48);
    if (!taken.has(candidate)) return candidate;
  }
};

const linkedTarget = (overview: DeployOverview, scratch: boolean) => {
  const linked = (pluginId: string) =>
    overview.accounts.filter(
      (account) =>
        account.pluginId === pluginId &&
        account.enabled !== false &&
        account.status.state === "linked",
    );
  const servers = linked("p0server");
  if (servers.length === 1) return servers[0];
  if (!scratch || servers.length > 0) return undefined;
  const docker = linked(DOCKER_DEPLOY_PROVIDER_ID);
  return docker.length === 1 ? docker[0] : undefined;
};

/**
 * With no deploy target set and exactly one linked p0server (or Docker account), an agent's
 * deploy goes there as an app named after the project folder. No project threads each get their
 * own app named from the thread title plus a stable thread suffix, so unrelated threads never
 * deploy over each other.
 */
const mapToLinkedServer = Effect.fn("DeployToolkit.mapToLinkedServer")(function* (
  projectId: ProjectId,
  thread: { readonly threadId: ThreadId; readonly title: string },
) {
  const deploy = yield* DeployService;
  const overview = yield* deploy.overview;
  const isScratch = yield* deploy.isScratchProject(projectId);
  const account = linkedTarget(overview, isScratch);
  const root = yield* deploy.projectRoot(projectId);
  if (account === undefined || root === null) return false;
  const folder = root.split(/[\\/]/).findLast((part) => part !== "") ?? "app";
  const taken = new Set(Object.values(overview.mappings).map((mapping) => mapping.targetId));
  const targetId = isScratch
    ? threadAppName(thread.title, thread.threadId, taken)
    : serverAppName(folder, projectId, taken);
  const targetName = isScratch ? targetId : folder;
  yield* deploy.mapProject({
    projectId,
    mapping: {
      accountId: account.id,
      targetKind: "docker-app",
      targetId,
      targetName,
      defaultEnvironment: "production",
    },
  });
  return true;
});

export const layer = McpToolAccess.toLayer(DeployToolkit, {
  deploy_project: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      let overview = yield* deploy.overview;
      if (overview.mappings[input.projectId] === undefined) {
        if (yield* mapToLinkedServer(input.projectId, caller)) overview = yield* deploy.overview;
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
        ...(input.appName === undefined ? {} : { appName: input.appName }),
        projectId: input.projectId,
        accountId: mapping.accountId,
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        sourceKind,
        ...(input.directory === undefined ? {} : { directory: input.directory }),
        ...(sourceKind === "git" && input.branch !== undefined ? { branch: input.branch } : {}),
        ...(input.envVars === undefined ? {} : { envVars: input.envVars }),
        threadId: caller.threadId,
      });
    }),
  ),
  deploy_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      const overview = yield* deploy.overview;
      const isScratch = yield* deploy.isScratchProject(input.projectId);
      const mapping = overview.mappings[input.projectId];
      const deployments = overview.deployments.filter(
        (record) =>
          record.projectId === input.projectId &&
          (!isScratch || record.threadId === caller.threadId),
      );
      const latest = deployments[0];
      const live: DeploymentStatus | null =
        latest === undefined
          ? null
          : yield* deploy
              .status({ accountId: latest.accountId, deploymentId: latest.deploymentId })
              .pipe(Effect.option, Effect.map(Option.getOrNull));
      const account =
        mapping === undefined
          ? undefined
          : overview.accounts.find((candidate) => candidate.id === mapping.accountId);
      const threadTarget =
        isScratch &&
        mapping !== undefined &&
        mapping.targetKind === "docker-app" &&
        (account?.pluginId === "p0server" || account?.pluginId === DOCKER_DEPLOY_PROVIDER_ID)
          ? ((yield* deploy.getThreadTarget(mapping.accountId, caller.threadId)) ??
            threadAppName(caller.title, caller.threadId))
          : mapping?.targetName;
      return {
        target:
          mapping === undefined
            ? null
            : {
                accountId: mapping.accountId,
                provider: account?.pluginId ?? mapping.accountId,
                targetName: threadTarget ?? mapping.targetName,
                environment: mapping.defaultEnvironment,
              },
        deployments,
        live,
      };
    }),
  ),
  deploy_logs: McpToolAccess.reachesHost("read deployment logs", (input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      const overview = yield* deploy.overview;
      const isScratch = yield* deploy.isScratchProject(input.projectId);
      const mine = (candidate: (typeof overview.deployments)[number]) =>
        candidate.projectId === input.projectId &&
        (!isScratch || candidate.threadId === caller.threadId);
      const record =
        input.deploymentId === undefined
          ? overview.deployments.find(mine)
          : overview.deployments.find(
              (candidate) => mine(candidate) && candidate.deploymentId === input.deploymentId,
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
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      if (input.deploymentId !== undefined && (yield* deploy.isScratchProject(input.projectId))) {
        const overview = yield* deploy.overview;
        const record = overview.deployments.find(
          (candidate) =>
            candidate.projectId === input.projectId &&
            candidate.deploymentId === input.deploymentId &&
            candidate.threadId === caller.threadId,
        );
        if (record === undefined) {
          return yield* notMapped("This deployment belongs to another No project thread.");
        }
      }
      return yield* deploy.rollback({
        projectId: input.projectId,
        ...(input.deploymentId === undefined ? {} : { deploymentId: input.deploymentId }),
        threadId: caller.threadId,
      });
    }),
  ),
});
