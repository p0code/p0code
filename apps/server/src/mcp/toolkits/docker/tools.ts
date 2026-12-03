import {
  DockerApp,
  DockerAppAction,
  DockerAppDetail,
  DockerAppList,
  DockerAppName,
  DockerDeployError,
  DockerEnv,
  DockerImageRef,
  DockerLogsResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PortSchema,
  ProjectId,
  TrimmedNonEmptyString,
  clampedPositiveInt,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { DockerDeploy } from "../../../deploy/docker/DockerDeploy.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([DockerDeployError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DockerDeploy,
  ],
};

const name = DockerAppName.annotate({ description: "The app's name from docker_list." });

const DockerListTool = Tool.make("docker_list", {
  ...shared,
  description:
    "List Docker apps p0code deployed on this machine: state, health, image and local URL. Also says whether Docker is available and turned on.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: DockerAppList,
})
  .annotate(Tool.Title, "List Docker apps")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const DockerInspectTool = Tool.make("docker_inspect", {
  ...shared,
  description:
    "Check one Docker app: state, health check results, CPU/memory/network usage, exit code, and its newest log lines.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    name,
    logLines: Schema.optional(
      clampedPositiveInt(500).annotate({
        description: "Newest log lines to include. Default 50, max 500.",
      }),
    ),
  }),
  success: Schema.Struct({ detail: DockerAppDetail, logs: DockerLogsResult }),
})
  .annotate(Tool.Title, "Inspect Docker app")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const DockerDeployTool = Tool.make("docker_deploy", {
  ...shared,
  description:
    "Create or update a Docker app on this machine from an image or a project's Dockerfile, then start it. Pass exactly one of image or projectId. Waits for the build. The app is published on 127.0.0.1 only; expose its port to share it.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    name: DockerAppName.annotate({
      description: "App name: lowercase letters, digits and dashes. Reusing one replaces that app.",
    }),
    image: Schema.optional(DockerImageRef),
    projectId: Schema.optional(
      ProjectId.annotate({ description: "Build this project's Dockerfile." }),
    ),
    directory: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Build folder inside the project." }),
    ),
    dockerfile: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Dockerfile path inside the build folder." }),
    ),
    port: Schema.optional(
      PortSchema.annotate({
        description: "Port the app listens on. Defaults to the image's EXPOSE.",
      }),
    ),
    env: Schema.optional(
      DockerEnv.annotate({
        description: "Runtime variables. Omit on an update to keep the current ones.",
      }),
    ),
  }),
  success: DockerApp,
})
  .annotate(Tool.Title, "Deploy Docker app")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const DockerControlTool = Tool.make("docker_control", {
  ...shared,
  description:
    "Redeploy (pull or rebuild the same source), roll back to the previous image, start, stop or remove a Docker app. Remove answers null.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    name,
    action: DockerAppAction,
  }),
  success: Schema.NullOr(DockerApp),
})
  .annotate(Tool.Title, "Control Docker app")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const DockerToolkit = Toolkit.make(
  DockerListTool,
  DockerInspectTool,
  DockerDeployTool,
  DockerControlTool,
);
