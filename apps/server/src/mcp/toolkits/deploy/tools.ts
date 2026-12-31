import {
  DeployAccountId,
  DeployDiscoverResult,
  DeployDomain,
  DeployEnvVars,
  DeployEnvironment,
  DeployError,
  DeployProjectMapping,
  DeployRecord,
  DeployResult,
  DeployStartResult,
  DeployStorage,
  DeployStoragePath,
  DeploymentStatus,
  OrchestratorMcpFailure,
  ProjectId,
  TrimmedNonEmptyString,
  clampedPositiveInt,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { PortChange, PortResult } from "../../../deploy/p0server/ports.ts";
import { DeployService } from "../../../deploy/DeployService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([DeployError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DeployService,
  ],
};

const projectId = Schema.optional(
  ProjectId.annotate({
    description: "Current project only.",
  }),
);

const DeployDiscoverTool = Tool.make("deploy_discover", {
  ...shared,
  description:
    "Full access. Read active profile Vercel/Dokploy matches. Prefer Vercel links or repository matches. Ask about ambiguous or name-only matches.",
  parameters: Schema.Struct({ projectId }),
  success: DeployDiscoverResult,
})
  .annotate(Tool.Title, "Find existing deploy targets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployLinkExistingTool = Tool.make("deploy_link_existing", {
  ...shared,
  description:
    "Full access. Link a deploy_discover match by accountId and project.id (targetId). No overwrite or deploy. Deploy only on request.",
  parameters: Schema.Struct({
    projectId,
    accountId: DeployAccountId,
    targetId: TrimmedNonEmptyString,
  }),
  success: DeployProjectMapping,
})
  .annotate(Tool.Title, "Link existing deploy target")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployProjectTool = Tool.make("deploy_project", {
  ...shared,
  description:
    "Only on request. Check deploy_status for target and defaults first, and verify success there before sharing a URL. Docker may create .p0code/Dockerfile. Below Full access report pending approval and stop.",
  parameters: Schema.Struct({
    projectId,
    appName: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "First No project Docker/p0server deploy. Generated unless requested. Unused, 1-48 lowercase letters, digits, internal hyphens. No scratch.",
      }),
    ),
    environment: Schema.optional(
      DeployEnvironment.annotate({
        description:
          "Project default. Vercel preview creates a test URL, production updates live domains. Fixed containers update in place.",
      }),
    ),
    branch: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Pushed Git branch. Defaults to working tree if supported.",
      }),
    ),
    directory: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Checkout subfolder. Defaults to mapped folder or project root.",
      }),
    ),
    envVars: Schema.optional(DeployEnvVars),
    storage: Schema.optional(
      DeployStorage.annotate({
        description:
          "First p0server deploy only, e.g. ['/data']. For existing apps omit and use deploy_add_storage.",
      }),
    ),
  }),
  success: DeployStartResult,
})
  .annotate(Tool.Title, "Deploy project")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployStatusTool = Tool.make("deploy_status", {
  ...shared,
  description:
    "Read this thread's target, next step, history, live state and URL. Queued or building means unfinished.",
  parameters: Schema.Struct({ projectId }),
  success: Schema.Struct({
    target: Schema.NullOr(
      Schema.Struct({
        accountId: TrimmedNonEmptyString,
        provider: TrimmedNonEmptyString,
        targetName: TrimmedNonEmptyString,
        environment: TrimmedNonEmptyString,
      }),
    ),
    next: Schema.String,
    deployments: Schema.Array(DeployRecord),
    live: Schema.NullOr(DeploymentStatus),
  }),
})
  .annotate(Tool.Title, "Show deploy status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployDomainsTool = Tool.make("deploy_domains", {
  ...shared,
  description:
    "Check this app’s domains. On p0server see CNAME, portal link and DNS/HTTPS results when available.",
  parameters: Schema.Struct({ projectId }),
  success: Schema.Struct({ domains: Schema.Array(DeployDomain), next: Schema.String }),
})
  .annotate(Tool.Title, "Show deploy domains")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployAddStorageTool = Tool.make("deploy_add_storage", {
  ...shared,
  description:
    "Only on request. Persist one existing p0server folder (/data) on deploy_status target.targetName. Restarts app, preserves mounts, copies only this folder. Back up other data first. Full access/default applies directly. Otherwise report pending approval and stop. Verify live.storage before deploying.",
  parameters: Schema.Struct({ app: TrimmedNonEmptyString, path: DeployStoragePath }),
  success: Schema.Union([
    Schema.Struct({ app: Schema.String, storage: DeployStorage }),
    Schema.Struct({
      app: Schema.String,
      path: DeployStoragePath,
      status: Schema.Literal("pending"),
      approvalId: Schema.String,
      next: Schema.String,
    }),
  ]),
})
  .annotate(Tool.Title, "Add persistent storage")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployPortsTool = Tool.make("deploy_ports", {
  ...shared,
  description:
    "List this app’s public p0server TCP ports and decisions. Only when asked, pass change to open or close a port. This restarts the app and bypasses web protections. If pending, share reviewUrl and stop.",
  parameters: Schema.Struct({ change: Schema.optionalKey(PortChange) }),
  success: PortResult,
})
  .annotate(Tool.Title, "Manage public TCP ports")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployLogsTool = Tool.make("deploy_logs", {
  ...shared,
  description:
    "Full access. Read deployment logs by ID or latest. Redact secrets before summarizing.",
  parameters: Schema.Struct({
    projectId,
    deploymentId: Schema.optional(TrimmedNonEmptyString),
    lines: Schema.optional(
      clampedPositiveInt(500).annotate({ description: "Newest lines to return. Default 200." }),
    ),
  }),
  success: Schema.Struct({
    deploymentId: TrimmedNonEmptyString,
    lines: Schema.Array(Schema.String),
  }),
})
  .annotate(Tool.Title, "Read deploy logs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployRollbackTool = Tool.make("deploy_rollback", {
  ...shared,
  description:
    "Only on request. Restore a deployment (default previous). Report pending approval without retrying.",
  parameters: Schema.Struct({
    projectId,
    deploymentId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: DeployResult,
})
  .annotate(Tool.Title, "Roll back a deploy")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeployChangeDomainTool = Tool.make("deploy_change_domain", {
  ...shared,
  description:
    "Full access. Change a p0server hostname only on request. Removal signs visitors out of protected apps. Leave DNS to the user. Recheck with deploy_domains.",
  parameters: Schema.Struct({
    projectId,
    action: Schema.Literals(["add", "remove"]),
    domain: TrimmedNonEmptyString.annotate({ description: "Hostname only." }),
  }),
  success: Schema.Struct({ domains: Schema.Array(DeployDomain) }),
})
  .annotate(Tool.Title, "Change a custom domain")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DeployToolkit = Toolkit.make(
  DeployDiscoverTool,
  DeployLinkExistingTool,
  DeployProjectTool,
  DeployStatusTool,
  DeployDomainsTool,
  DeployAddStorageTool,
  DeployPortsTool,
  DeployLogsTool,
  DeployRollbackTool,
  DeployChangeDomainTool,
);
