import { AuthDeployOperateScope, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../../auth/http.ts";
import { DockerDeploy } from "./DockerDeploy.ts";

/** `/api/deploy/docker/*` for scripts and CI; the same service and checks as the app and agents. */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "docker",
  Effect.fnUntraced(function* (handlers) {
    const docker = yield* DockerDeploy;
    const authorize = (name: string) =>
      annotateEnvironmentRequest(name).pipe(
        Effect.andThen(requireEnvironmentScope(AuthDeployOperateScope)),
      );
    return handlers
      .handle("list", (args) => authorize(args.endpoint.name).pipe(Effect.andThen(docker.list)))
      .handle("deploy", (args) =>
        authorize(args.endpoint.name).pipe(Effect.andThen(docker.deploy(args.payload))),
      )
      .handle("inspect", (args) =>
        authorize(args.endpoint.name).pipe(Effect.andThen(docker.inspect(args.params.name))),
      )
      .handle("logs", (args) =>
        authorize(args.endpoint.name).pipe(
          Effect.andThen(
            docker.logs({
              name: args.params.name,
              ...(args.query.lines === undefined ? {} : { lines: args.query.lines }),
            }),
          ),
        ),
      )
      .handle("action", (args) =>
        authorize(args.endpoint.name).pipe(
          Effect.andThen(docker.act({ name: args.params.name, action: args.payload.action })),
        ),
      );
  }),
);
