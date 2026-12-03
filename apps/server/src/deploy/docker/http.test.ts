import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  type AuthEnvironmentScope,
  type DockerApp,
  DockerDeployError,
  type DockerDeployInput,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { DockerDeploy } from "./DockerDeploy.ts";
import * as DockerHttp from "./http.ts";

class DockerTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.docker) {}

const app: DockerApp = {
  name: "web",
  containerId: "c00000000001",
  image: "nginx:1.27",
  sourceKind: "image",
  state: "running",
  health: "none",
  restartCount: 0,
  deployedAt: "2026-01-01T00:00:00.000Z",
  port: 80,
  localUrl: "http://127.0.0.1:40000",
  canRollback: false,
};

const serve = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Effect.gen(function* () {
    const deployed: Array<DockerDeployInput> = [];
    const routes = HttpApiBuilder.layer(DockerTestApi).pipe(
      Layer.provide(DockerHttp.layer),
      Layer.provide(
        Layer.mock(DockerDeploy)({
          deploy: (input) => Effect.sync(() => (deployed.push(input), app)),
          act: () =>
            Effect.fail(
              new DockerDeployError({ reason: "not-found", message: "No Docker app named web." }),
            ),
        }),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("docker-http-test")),
        }),
      ),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.suspend(() =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test-session"),
                subject: "test",
                method: "bearer-access-token",
                scopes: new Set(scopes),
              }),
            ),
          ),
        ),
      ),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const post = (path: string, body: unknown) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      );
    return { deployed, post };
  });

const deployBody = { name: "web", source: { _tag: "image", image: "nginx:1.27" } };

it.effect("needs deploy:operate even for a session that operates threads", () =>
  Effect.gen(function* () {
    const { deployed, post } = yield* serve(["orchestration:read", "orchestration:operate"]);
    const response = yield* post("/api/deploy/docker/apps", deployBody);
    expect(response.status).toBe(403);
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      code: "insufficient_scope",
      requiredPermission: "deploy:operate",
    });
    expect(deployed).toEqual([]);
  }),
);

it.effect("deploys with deploy:operate alone and rejects malformed names before the service", () =>
  Effect.gen(function* () {
    const { deployed, post } = yield* serve(["deploy:operate"]);
    const response = yield* post("/api/deploy/docker/apps", deployBody);
    expect(response.status).toBe(200);
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ name: "web" });

    const traversal = yield* post("/api/deploy/docker/apps", { ...deployBody, name: "../etc" });
    expect(traversal.status).toBe(400);
    const option = yield* post("/api/deploy/docker/apps", {
      ...deployBody,
      source: { _tag: "image", image: "--privileged" },
    });
    expect(option.status).toBe(400);
    expect(deployed).toHaveLength(1);

    const missing = yield* post("/api/deploy/docker/apps/web/actions", { action: "stop" });
    expect(missing.status).toBe(400);
    expect(yield* Effect.promise(() => missing.json())).toMatchObject({
      _tag: "DockerDeployError",
      reason: "not-found",
    });
  }),
);
