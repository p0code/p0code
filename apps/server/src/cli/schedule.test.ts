import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { scheduleCommand } from "./schedule.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: (input) => {
        assert.strictEqual(input.access, "read-only");
        return Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        }));
      },
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

it.effect("lists failed tasks across projects without printing prompts or webhook settings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "p0-schedule-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const paused = {
      scheduledTaskId: "check",
      title: "Check builds",
      projectId: "project-a",
      enabled: false,
      lastRunStatus: "failed",
      boundThreadId: null,
      freshSession: false,
      nextRunAt: null,
      schedule: { type: "interval", everyMs: 60_000 },
    };
    const blocked = {
      ...paused,
      scheduledTaskId: "deploy",
      projectId: "project-b",
      title: "Deploy",
      blockedByPolicy: "Webhooks disabled",
      prompt: "private prompt",
      webhookUrl: "https://example.org/private",
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "headers.x-key", op: "equals", value: "private filter" }],
      },
    };
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, input) => {
          if (tool === "t3_project_list") {
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: paused.projectId, title: "A", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          }
          assert.strictEqual(tool, "list_scheduled_tasks");
          const tasks = [
            paused,
            blocked,
            { ...paused, scheduledTaskId: "ok", lastRunStatus: "succeeded" },
          ];
          return Effect.succeed({
            structuredContent: {
              tasks: tasks.filter(
                (task) => input.projectId === undefined || task.projectId === input.projectId,
              ),
            },
          });
        },
      }),
    );
    const run = Command.runWith(scheduleCommand, { version: "0.0.0" });
    const args = ["list", "--base-dir", baseDir, "--status", "failed"];
    yield* run([...args, "--json"]);
    const output = String((yield* TestConsole.logLines).at(-1));
    assert.notInclude(output, "private");
    const rows = JSON.parse(output) as Array<{ projectId: string; state: string }>;
    assert.deepStrictEqual(
      rows.map((row) => [row.projectId, row.state]),
      [
        ["project-a", "paused"],
        ["project-b", "blocked"],
      ],
    );
    yield* run([...args, "--state", "paused"]);
    const lines = (yield* TestConsole.logLines).slice(1);
    assert.lengthOf(lines, 1);
    assert.match(
      String(lines[0]),
      /^failed\s+paused\s+interval\s+-\s+Check builds\s+project-a\s+check$/,
    );
    yield* run([...args, "--project", baseDir, "--json"]);
    assert.deepStrictEqual(
      JSON.parse(String((yield* TestConsole.logLines).at(-1))),
      rows.slice(0, 1),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);
