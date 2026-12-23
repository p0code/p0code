import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import { makeP0DeployProvider } from "./provider.ts";

describe("p0deploy provider", () => {
  it("refuses a config that no longer matches the approved digest", async () => {
    const messages = await Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "p0deploy-approval-" });
        yield* fs.writeFileString(
          path.join(directory, "p0deploy.json"),
          JSON.stringify({
            app: "web",
            targets: [{ name: "site", host: "deploy@example.test", port: 3000 }],
          }),
        );
        yield* fs.writeFileString(path.join(directory, "Dockerfile"), "FROM nginx:alpine\n");
        const provider = yield* makeP0DeployProvider();
        const error = yield* provider
          .deploy({
            account: { accountId: "account" },
            target: { kind: "docker-app", id: "config" },
            environment: "production",
            source: {
              kind: "local-build",
              projectRoot: directory,
              directory,
              providerConfigHash: "not-the-approved-digest",
            },
          })
          .pipe(Effect.flip);
        const rollbackError = yield* provider
          .rollback({
            account: { accountId: "account" },
            target: { kind: "docker-app", id: "config" },
            deploymentId: `${directory}|web:1`,
            providerConfigHash: "not-the-approved-digest",
          })
          .pipe(Effect.flip);
        return [error.message, rollbackError.message];
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.runPromise);

    for (const message of messages) {
      expect(message).toContain("changed after this was requested");
    }
  });
});
