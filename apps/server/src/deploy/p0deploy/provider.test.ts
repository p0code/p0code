import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeP0DeployProvider } from "./provider.ts";

const calls = vi.hoisted(() => ({ status: vi.fn(), logs: vi.fn() }));
vi.mock("@t3tools/p0deploy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/p0deploy")>()),
  up: () => Effect.succeed({ build: { image: "web:1" }, targets: [] }),
  rollback: () => Effect.die("unexpected rollback"),
  status: calls.status,
  logs: calls.logs,
}));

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
        const account = { accountId: "account" };
        const { deploymentId } = yield* provider.deploy({
          account,
          target: { kind: "docker-app", id: "config" },
          environment: "production",
          source: { kind: "local-build", projectRoot: directory, directory },
        });
        calls.status.mockReturnValue(
          Effect.succeed({ current: { image: "web:1", status: "running" }, urls: [] }),
        );
        calls.logs.mockReturnValue(Effect.succeed({ logs: "ready" }));
        expect((yield* provider.deploymentStatus({ account, deploymentId })).state).toBe("ready");
        expect(yield* Stream.runCollect(provider.logs({ account, deploymentId }))).toEqual([
          "ready",
        ]);
        yield* fs.writeFileString(
          path.join(directory, "p0deploy.json"),
          JSON.stringify({
            app: "web",
            targets: [{ name: "site", host: "other@example.test", port: 3000 }],
          }),
        );
        const statusError = yield* provider
          .deploymentStatus({ account, deploymentId })
          .pipe(Effect.flip);
        const logsError = yield* provider
          .logs({ account, deploymentId })
          .pipe(Stream.runDrain, Effect.flip);
        const legacy = yield* provider
          .deploymentStatus({ account, deploymentId: directory + "|web:1" })
          .pipe(Effect.flip);
        expect(legacy.message).toContain("no saved SSH configuration");
        expect(statusError.message).toContain("changed since deployment");
        expect(logsError.message).toContain("changed since deployment");
        expect(calls.status).toHaveBeenCalledTimes(1);
        expect(calls.logs).toHaveBeenCalledTimes(1);
        return [error.message, rollbackError.message];
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.runPromise);

    for (const message of messages) {
      expect(message).toContain("changed after this was requested");
    }
  });
});
