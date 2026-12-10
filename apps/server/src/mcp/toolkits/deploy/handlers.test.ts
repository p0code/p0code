import {
  type DeployOverview,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as DeployService from "../../../deploy/DeployService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

const PROJECT = ProjectId.make("project:mcp-test");
const threadId = ThreadId.make("thread-mcp-deploy");
const accountId = "account-1";
let runtimeMode: RuntimeMode = "full-access";
let threadTitle: string | null = null;
const rolledBack: Array<{ readonly threadId?: string; readonly projectId: string }> = [];

const overview: DeployOverview = {
  activeProfileId: null,
  providers: [
    {
      pluginId: "vercel",
      label: "Vercel",
      icon: null,
      running: true,
      origin: "builtin",
      supportedOperations: ["rollback", "logs"],
      supportedSourceKinds: ["git"],
    },
  ],
  accounts: [
    {
      id: accountId,
      pluginId: "vercel",
      label: null,
      teamId: null,
      enabled: true,
      profileIds: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      status: { state: "linked", accountLabel: "Acme", message: null },
    },
  ],
  mappings: {
    [PROJECT]: {
      projectId: PROJECT,
      accountId,
      targetKind: "vercel-project",
      targetId: "prj_1",
      targetName: "acme",
      defaultEnvironment: "production",
    },
  },
  deployments: [
    {
      pluginId: "vercel",
      accountId,
      deploymentId: "dpl_1",
      projectId: PROJECT,
      threadId: null,
      targetKind: "vercel-project",
      targetName: "acme",
      environment: "production",
      branch: null,
      url: "https://acme.app",
      state: "ready",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  approvals: [],
};

const deployLayer = Layer.mock(DeployService.DeployService)({
  overview: Effect.succeed(overview),
  logs: () => Stream.make("line one", "line two"),
  rollback: (input) => {
    rolledBack.push(input);
    return Effect.succeed({ deploymentId: "dpl_previous" });
  },
});

const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadShell: (id) => {
    const shell = liveThreadShell(id, {
      runtimeMode: id === threadId ? runtimeMode : "approval-required",
    });
    return Effect.succeed(threadTitle === null ? shell : { ...shell, title: threadTitle });
  },
});

const invocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => ({
  environmentId: EnvironmentId.make("environment-test"),
  requestNamespace: "provider-session-deploy-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-deploy-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerTest = McpHttpServer.layerDeployToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(deployLayer),
  Layer.provideMerge(threadsLayer),
);

it.effect("deploy_logs needs Full access and the calling thread's project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (arguments_: Record<string, unknown>) =>
        server
          .callTool({ name: "deploy_logs", arguments: arguments_ })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              invocation(["orchestration", "background-wait"]),
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      runtimeMode = "auto-accept-edits";
      const refused = yield* call({ projectId: PROJECT });
      expect(refused.isError).toBe(true);

      runtimeMode = "full-access";
      const otherProject = yield* call({ projectId: "project:other" });
      expect(otherProject.isError).toBe(true);

      const allowed = yield* call({ projectId: PROJECT });
      expect(allowed.isError).toBe(false);
      expect(allowed.structuredContent).toMatchObject({
        deploymentId: "dpl_1",
        lines: ["line one", "line two"],
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("deploy_rollback asks through the calling thread and its project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      runtimeMode = "auto-accept-edits";
      const result = yield* server
        .callTool({
          name: "deploy_rollback",
          arguments: { projectId: PROJECT, deploymentId: "dpl_1" },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["orchestration", "background-wait"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(false);
      expect(rolledBack.at(-1)).toMatchObject({ projectId: PROJECT, threadId });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("refuses deploy tools from a thread started to publish a site", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      runtimeMode = "full-access";
      threadTitle = "Publish web to Claude Artifacts";
      const result = yield* server
        .callTool({ name: "deploy_project", arguments: { projectId: PROJECT } })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["orchestration", "background-wait"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(true);
      threadTitle = null;
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("refuses deploy_status for another project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      runtimeMode = "full-access";
      const result = yield* server
        .callTool({ name: "deploy_status", arguments: { projectId: "project:other" } })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["orchestration", "background-wait"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(true);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a rollback for another project before it reaches the provider", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const before = rolledBack.length;
      const result = yield* server
        .callTool({ name: "deploy_rollback", arguments: { projectId: "project:other" } })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["orchestration", "background-wait"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(true);
      expect(rolledBack).toHaveLength(before);
    }),
  ).pipe(Effect.provide(layerTest)),
);
