import {
  DeployEnvVars,
  DeployEnvironment,
  DeployError,
  DeployRecord,
  DeployResult,
  DeployStartResult,
  DeploymentStatus,
  OrchestratorMcpFailure,
  ProjectId,
  TrimmedNonEmptyString,
  clampedPositiveInt,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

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

const projectId = ProjectId.annotate({
  description: "The project to act on. Choose its app in Project settings → Deploy.",
});

const DeployProjectTool = Tool.make("deploy_project", {
  ...shared,
  description:
    "Deploy this thread’s project. Below Full access requires approval. Docker may create .p0code/Dockerfile. For a first No project deployment to Docker or p0server, set appName to an unused slug like gb10. Omit it to generate a name.",
  parameters: Schema.Struct({
    projectId,
    appName: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "First No project Docker/p0server deploy only. Exact unused name (1-48 lowercase letters, digits and hyphens), e.g. gb10.",
      }),
    ),
    environment: Schema.optional(
      DeployEnvironment.annotate({
        description:
          "Defaults to the project setting. On Vercel, preview creates a test URL and production updates live domains. A fixed container app always updates in place.",
      }),
    ),
    branch: Schema.optional(TrimmedNonEmptyString),
    directory: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Folder inside the project to deploy; the project root when omitted.",
      }),
    ),
    envVars: Schema.optional(DeployEnvVars),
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
    "Show a project's deploy target, its recent deployments and the live state and URL of the newest one.",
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

const DeployLogsTool = Tool.make("deploy_logs", {
  ...shared,
  description:
    "Read the log lines of the calling thread's own newest deployment, or one of its deployment ids. Needs Full access because logs can carry secrets.",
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
    "Roll the calling thread's own project back to a deployment, or to the one before the current. A thread below Full access gets an approval request instead.",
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

export const DeployToolkit = Toolkit.make(
  DeployProjectTool,
  DeployStatusTool,
  DeployLogsTool,
  DeployRollbackTool,
);
