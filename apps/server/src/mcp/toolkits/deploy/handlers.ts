import {
  DEPLOY_DISCOVERY_PROVIDER_IDS,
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

const storageApprovalHint =
  "Wait for approval in p0code Settings → Deploy. Do not redeploy. Confirm the folder in deploy_status live.storage after approval.";

/** These tools act on the calling thread's own project, never another one's. */
const callerProject = Effect.fn("DeployToolkit.callerProject")(function* (
  projectId: ProjectId | undefined,
) {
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
  if (shell === null || (projectId !== undefined && shell.projectId !== projectId)) {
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
  return { threadId, title: shell.title, projectId: shell.projectId, shell };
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

const localFilesOnly = () =>
  new DeployError({
    reason: "provider-failed",
    message:
      "This provider deploys local files only. Verify the checkout matches the requested branch, then omit branch.",
  });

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
  branch: string | undefined,
) {
  const deploy = yield* DeployService;
  const overview = yield* deploy.overview;
  if (overview.mappings[projectId] !== undefined) return true;
  const isScratch = yield* deploy.isScratchProject(projectId);
  const account = linkedTarget(overview, isScratch);
  if (account === undefined) return false;
  if (branch !== undefined) return yield* localFilesOnly();
  const root = yield* deploy.projectRoot(projectId);
  if (root === null) return false;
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

const discover = Effect.fn("DeployToolkit.discover")(function* (projectId: ProjectId) {
  const deploy = yield* DeployService;
  if (yield* deploy.isScratchProject(projectId)) {
    return yield* notMapped(
      "No project threads use separate apps. Check deploy_status for this thread’s destination.",
    );
  }
  return yield* deploy.discover(projectId);
});

const unmappedHint = (overview: DeployOverview, scratch: boolean) => {
  const automatic = linkedTarget(overview, scratch);
  if (automatic) {
    return `deploy_project defaults to production on ${automatic.pluginId}. Proceed only if intended.${scratch ? " This thread gets its own app." : " For an existing Vercel or Dokploy app, use deploy_discover first."}`;
  }
  if (
    !scratch &&
    overview.accounts.some(
      (account) =>
        DEPLOY_DISCOVERY_PROVIDER_IDS.includes(account.pluginId) &&
        account.enabled !== false &&
        account.status.state === "linked",
    )
  ) {
    return "With Full access, use deploy_discover and deploy_link_existing for an intended match. Otherwise choose the target in Project settings → Deploy.";
  }
  return scratch
    ? "Choose a Docker or p0server account in this thread’s Deploy menu. Connect one in Settings → Deploy if needed."
    : overview.accounts.length === 0
      ? "Connect a provider for the active profile in Settings → Deploy."
      : "Choose an app in Project settings → Deploy. Check the account in Settings → Deploy if unavailable.";
};

export const layer = McpToolAccess.toLayer(DeployToolkit, {
  deploy_discover: McpToolAccess.reachesHost("find existing deploy targets", (input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      return yield* discover(caller.projectId);
    }),
  ),
  deploy_link_existing: McpToolAccess.reachesHost("link a deploy target", (input) =>
    Effect.gen(function* () {
      const { projectId } = yield* callerProject(input.projectId);
      const { targets } = yield* discover(projectId);
      const match = targets.find(
        (target) => target.accountId === input.accountId && target.project.id === input.targetId,
      );
      if (!match)
        return yield* notMapped("That app is not a current match. Refresh with deploy_discover.");
      const deploy = yield* DeployService;
      return yield* deploy.linkExisting({
        projectId,
        accountId: match.accountId,
        targetId: match.project.id,
      });
    }),
  ),
  deploy_project: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      let overview = yield* deploy.overview;
      if (overview.mappings[caller.projectId] === undefined) {
        if (yield* mapToLinkedServer(caller.projectId, caller, input.branch))
          overview = yield* deploy.overview;
      }
      const mapping = overview.mappings[caller.projectId];
      if (mapping === undefined) {
        return yield* notMapped(
          unmappedHint(overview, yield* deploy.isScratchProject(caller.projectId)),
        );
      }
      const account = overview.accounts.find((candidate) => candidate.id === mapping.accountId);
      if (account === undefined) {
        return yield* notMapped("This project's deploy account is not linked in this profile.");
      }
      const kinds = overview.providers.find(
        (candidate) => candidate.pluginId === account.pluginId,
      )?.supportedSourceKinds;
      if (input.branch !== undefined && kinds?.includes("git") === false) {
        return yield* localFilesOnly();
      }
      const sourceKind =
        input.branch !== undefined || kinds?.includes("local-build") === false
          ? "git"
          : "local-build";
      return yield* deploy.start({
        ...(input.appName === undefined ? {} : { appName: input.appName }),
        projectId: caller.projectId,
        accountId: mapping.accountId,
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        sourceKind,
        ...(input.directory === undefined ? {} : { directory: input.directory }),
        ...(sourceKind === "git" && input.branch !== undefined ? { branch: input.branch } : {}),
        ...(input.envVars === undefined ? {} : { envVars: input.envVars }),
        ...(input.storage === undefined ? {} : { storage: input.storage }),
        threadId: caller.threadId,
      });
    }),
  ),
  deploy_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      const overview = yield* deploy.overview;
      const isScratch = yield* deploy.isScratchProject(caller.projectId);
      const mapping = overview.mappings[caller.projectId];
      const deployments = overview.deployments.filter(
        (record) =>
          record.projectId === caller.projectId &&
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
          ? yield* deploy.getThreadTarget(mapping.accountId, caller.threadId)
          : account?.pluginId === "p0server"
            ? mapping?.targetId
            : mapping?.targetName;
      const pending = overview.approvals.filter(
        (approval) =>
          approval.projectId === caller.projectId && approval.threadId === caller.threadId,
      );
      const next = () => {
        if (pending.some((approval) => approval.operation === "add-storage"))
          return storageApprovalHint;
        if (pending.length > 0)
          return `Waiting for approval in ${isScratch ? "Settings → Deploy" : "Project settings → Deploy"}. Do not submit again.`;
        if (mapping === undefined) return unmappedHint(overview, isScratch);
        if (account?.enabled === false || account?.status.state !== "linked") {
          return "Check the mapped account in Settings → Deploy before deploying.";
        }
        if (threadTarget === null)
          return `If requested, deploy_project creates a separate app for this thread on ${account.pluginId}.`;
        if (live?.state === "error")
          return "Diagnose the failed deployment with deploy_logs (Full access).";
        if (live?.state === "building" || live?.state === "queued") {
          return "Deployment in progress. Check deploy_status again before reporting success.";
        }
        if (
          overview.providers.some(
            (provider) => provider.pluginId === account.pluginId && provider.agentDriver,
          )
        ) {
          return "This publishes a public static site through a Full access agent. No server code, database or runtime variables.";
        }
        if (account.pluginId === "p0server")
          return "Check live.storage before replacing an app. To preserve an existing folder use deploy_add_storage before deploying. It recreates the app and can discard other unmounted files. For domains or TLS errors use deploy_domains. Deploy only when asked.";
        return "Use deploy_project only for a requested deployment to this target.";
      };
      return {
        next: next(),
        target:
          mapping === undefined || threadTarget === null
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
  deploy_domains: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      const domains = yield* deploy.domains(caller.projectId, caller.threadId);
      const generated = domains.find((domain) => domain.kind === "generated");
      if (!domains.some((domain) => domain.settingsUrl)) {
        return {
          domains,
          next: "Check the mapped provider’s app settings. For p0server, confirm the base domain and TLS are configured in the portal. An empty list does not establish DNS or TLS status.",
        };
      }
      if (generated?.url?.startsWith("http://")) {
        return {
          domains,
          next: "Custom domains require HTTPS. Ask the server operator to enable TLS before adding a hostname in the p0server portal.",
        };
      }
      const dns = generated?.cnameTarget
        ? `If a DNS record is needed, use request_user_input or request_user_input_async when available to ask the user to check or create a CNAME at their DNS provider. Include the exact requested hostname and target ${generated.cnameTarget}. Confirm the hostname first if unclear.`
        : "Confirm the DNS target in the portal before asking the user to create a record. Do not guess.";
      return {
        domains,
        next: [
          "Compare the requested hostname with the custom rows. For a requested addition or removal use deploy_change_domain with Full access. Otherwise, or on older servers, share settingsUrl for Custom domains in the signed-in portal. Only the portal can turn off Require Cloudflare.",
          "Use verified and message for DNS and HTTPS status. Missing verification means unchecked. Recheck with deploy_domains. Never change DNS automatically.",
          dns,
          "Cloudflare 525 means the origin TLS handshake failed. Check the hostname, origin settings and certificate without weakening protections.",
        ].join(" "),
      };
    }),
  ),
  deploy_add_storage: McpToolAccess.writes(
    ({ app, path }) =>
      Effect.gen(function* () {
        const { projectId, threadId, shell } = yield* callerProject(undefined);
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const deploy = yield* DeployService;
        const result = yield* deploy.addStorage({
          projectId,
          threadId,
          app,
          path,
          requireApproval:
            shell.runtimeMode !== "full-access" ||
            shell.interactionMode !== "default" ||
            (scope.runtimeModeCeiling ?? "full-access") !== "full-access",
        });
        if ("approvalId" in result)
          return {
            app,
            path,
            status: "pending" as const,
            approvalId: result.approvalId,
            next: storageApprovalHint,
          };
        return { app, storage: result };
      }),
    { operation: "add persistent storage" },
  ),
  deploy_ports: McpToolAccess.actsAsCaller(({ change }) =>
    Effect.gen(function* () {
      const { threadId, projectId, shell } = yield* callerProject(undefined);
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const allowGrant =
        scope.capabilities.has("orchestration") &&
        scope.client === undefined &&
        scope.thread?.subagent !== true &&
        (scope.runtimeModeCeiling ?? "full-access") === "full-access" &&
        shell.runtimeMode === "full-access" &&
        shell.interactionMode === "default" &&
        shell.linkOrigin === undefined &&
        shell.createdBy === "user" &&
        (shell.creationSource === "web" || shell.creationSource === "mobile") &&
        shell.activeRunId !== null &&
        shell.lineage.parentThreadId === null;
      const deploy = yield* DeployService;
      return yield* deploy.ports({
        projectId,
        threadId,
        ...(change ? { change } : {}),
        allowGrant,
      });
    }),
  ),
  deploy_logs: McpToolAccess.reachesHost("read deployment logs", (input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      const overview = yield* deploy.overview;
      const isScratch = yield* deploy.isScratchProject(caller.projectId);
      const mine = (candidate: (typeof overview.deployments)[number]) =>
        candidate.projectId === caller.projectId &&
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
      if (input.deploymentId !== undefined && (yield* deploy.isScratchProject(caller.projectId))) {
        const overview = yield* deploy.overview;
        const record = overview.deployments.find(
          (candidate) =>
            candidate.projectId === caller.projectId &&
            candidate.deploymentId === input.deploymentId &&
            candidate.threadId === caller.threadId,
        );
        if (record === undefined) {
          return yield* notMapped("This deployment belongs to another No project thread.");
        }
      }
      return yield* deploy.rollback({
        projectId: caller.projectId,
        ...(input.deploymentId === undefined ? {} : { deploymentId: input.deploymentId }),
        threadId: caller.threadId,
      });
    }),
  ),
  deploy_change_domain: McpToolAccess.reachesHost("change custom domains", (input) =>
    Effect.gen(function* () {
      const caller = yield* callerProject(input.projectId);
      const deploy = yield* DeployService;
      return {
        domains: yield* deploy.changeDomain({
          projectId: caller.projectId,
          threadId: caller.threadId,
          change: { action: input.action, domain: input.domain },
        }),
      };
    }),
  ),
});
