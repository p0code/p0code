import { DockerDeployError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { DockerDeploy } from "../../../deploy/docker/DockerDeploy.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DockerToolkit } from "./tools.ts";

// Starting containers runs code as this machine's user, like a full-access thread does.
const deploys = "deploy Docker containers";

export const layer = McpToolAccess.toLayer(DockerToolkit, {
  docker_list: McpToolAccess.reads(() => DockerDeploy.use((docker) => docker.list)),
  docker_inspect: McpToolAccess.reads((input) =>
    DockerDeploy.use((docker) =>
      Effect.all({
        detail: docker.inspect(input.name),
        logs: docker.logs({ name: input.name, lines: input.logLines ?? 50 }),
      }),
    ),
  ),
  docker_deploy: McpToolAccess.writesOwnerWork(deploys, (input) =>
    Effect.gen(function* () {
      const docker = yield* DockerDeploy;
      const { image, projectId } = input;
      if ((image === undefined) === (projectId === undefined)) {
        return yield* new DockerDeployError({
          reason: "invalid",
          message: "Pass exactly one of image or projectId.",
        });
      }
      return yield* docker.deploy({
        name: input.name,
        source:
          projectId === undefined
            ? { _tag: "image", image: image ?? "" }
            : {
                _tag: "project",
                projectId,
                ...(input.directory === undefined ? {} : { directory: input.directory }),
                ...(input.dockerfile === undefined ? {} : { dockerfile: input.dockerfile }),
              },
        ...(input.port === undefined ? {} : { port: input.port }),
        ...(input.env === undefined ? {} : { env: input.env }),
      });
    }),
  ),
  docker_control: McpToolAccess.writesOwnerWork(deploys, (input) =>
    DockerDeploy.use((docker) => docker.act({ name: input.name, action: input.action })),
  ),
});
