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
    description: "Omit to use this thread’s project. Other projects are refused.",
  }),
);

const DeployDiscoverTool = Tool.make("deploy_discover", {
  ...shared,
  description:
    "Full access. Find existing Vercel or Dokploy apps matching this project in the active profile without changing anything. Prefer a Vercel link or repository match. Resolve ambiguous or name-only matches with the user.",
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
    "Full access. Save the intended deploy_discover match as this project’s target. Use its accountId and project.id as targetId. Never replaces a target or deploys. Only call deploy_project if deployment was requested.",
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
    "Deploy only when asked. Check deploy_status first for the destination and default environment. Docker may create .p0code/Dockerfile. Below Full access, report the pending approval and stop. Otherwise verify the deployment with deploy_status before sharing the URL.",
  parameters: Schema.Struct({
    projectId,
    appName: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "First No project Docker/p0server deploy only. Omit to generate one, or pass the requested unused name (1-48 lowercase letters, digits and internal hyphens, except scratch).",
      }),
    ),
    environment: Schema.optional(
      DeployEnvironment.annotate({
        description:
          "Defaults to the project setting. On Vercel, preview creates a test URL and production updates live domains. A fixed container app always updates in place.",
      }),
    ),
    branch: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Use a pushed Git branch. Omit to deploy the working tree when supported.",
      }),
    ),
    directory: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "Local folder inside the checkout. Defaults to the mapped folder or project root.",
      }),
    ),
    envVars: Schema.optional(DeployEnvVars),
    storage: Schema.optional(
      DeployStorage.annotate({
        description:
          "First p0server deploy only. Persist container folders across replacements, e.g. ['/data'] for SQLite and uploads. Omit to keep existing folders. Check deploy_status live.storage.",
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
    "Check this thread’s destination, next step, recent deployments and the latest live state and URL. Read-only. A queued or building deployment is still in progress.",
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
    "Full access. Diagnose a failed deployment in this project by ID or read the latest logs. Redact secrets before summarizing.",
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
    "Only when asked, restore an earlier deployment of this project. Omit deploymentId for the previous version. If approval is requested, report it without retrying.",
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
  DeployPortsTool,
  DeployLogsTool,
  DeployRollbackTool,
  DeployChangeDomainTool,
);
