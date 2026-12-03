import { DockerDeployError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { DockerDeploy } from "../../../deploy/docker/DockerDeploy.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DockerToolkit } from "./tools.ts";

// Containers run code outside any sandbox, and their logs can carry an app's secrets.
const reads = "read Docker apps";
const deploys = "deploy Docker containers";

export const layer = McpToolAccess.toLayer(DockerToolkit, {
  docker_list: McpToolAccess.reachesHost(reads, () => DockerDeploy.use((docker) => docker.list)),
  docker_inspect: McpToolAccess.reachesHost(reads, (input) =>
    DockerDeploy.use((docker) =>
      Effect.all({
        detail: docker.inspect(input.name),
        logs: docker.logs({ name: input.name, lines: input.logLines ?? 50 }),
      }),
    ),
  ),
  docker_deploy: McpToolAccess.reachesHost(deploys, (input) =>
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
  docker_control: McpToolAccess.reachesHost(deploys, (input) =>
    DockerDeploy.use((docker) => docker.act({ name: input.name, action: input.action })),
  ),
});
