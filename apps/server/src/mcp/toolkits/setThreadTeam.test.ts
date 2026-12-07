import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";

const threadId = ThreadId.make("team-thread");
const childId = ThreadId.make("team-child");
const claude = ProviderInstanceId.make("claude");

const scopeFor = (id: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("team-environment"),
  requestNamespace: "team-session",
  thread: {
    threadId: id,
    providerSessionId: "team-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "team", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "team", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const layer = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => {
        const shell = McpToolAccessTestkit.liveThreadShell(id);
        return Effect.succeed(
          id === childId
            ? {
                ...shell,
                lineage: {
                  rootThreadId: threadId,
                  parentThreadId: threadId,
                  relationshipToParent: "subagent" as const,
                },
              }
            : shell,
        );
      },
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([{ instanceId: claude } as ServerProvider]),
    }),
  ),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
  Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
  Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
  Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
  Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
  Layer.provide(Layer.mock(ThreadHandoff.ThreadHandoff)({})),
  Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
);

const setTeam = (args: Record<string, unknown>, caller: ThreadId = threadId) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "set_thread_team", arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(caller)),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const threadTeam = (id: ThreadId) =>
  ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) => settings.getSettings),
    Effect.map((settings) => settings.threadTeams?.[id]),
  );

const reviewer = {
  name: "Reviewer",
  whenToUse: "Review diffs",
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
};

it.effect("saves a custom team with the caller's model as orchestrator", () =>
  Effect.gen(function* () {
    const result = yield* setTeam({ mode: "custom", members: [reviewer] });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ members: ["Reviewer"] });
    expect(yield* threadTeam(threadId)).toEqual({
      orchestrator: { providerInstanceId: "codex", model: "gpt-5" },
      members: [
        {
          ...reviewer,
          id: "agent-1",
          instructions: "",
          runtimeMode: "inherit",
        },
      ],
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("turns the team off, then back to the user's default", () =>
  Effect.gen(function* () {
    const off = yield* setTeam({ mode: "off" });
    expect(off.structuredContent).toEqual({ members: [] });
    expect(yield* threadTeam(threadId)).toBeNull();
    const fallback = yield* setTeam({ mode: "default" });
    expect(fallback.isError).toBe(false);
    // Inheriting the default leaves no entry, so the thread stops counting as opted out.
    expect(yield* threadTeam(threadId)).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses members without custom mode and an unknown provider", () =>
  Effect.gen(function* () {
    const stray = yield* setTeam({ mode: "off", members: [reviewer] });
    expect(declaredFailure(stray)).toMatchObject({ code: "invalid_request" });
    const unknown = yield* setTeam({
      mode: "custom",
      members: [{ ...reviewer, providerInstanceId: "nowhere" }],
    });
    expect(declaredFailure(unknown)).toMatchObject({
      code: "invalid_request",
      message: "Unknown providerInstanceId: nowhere",
    });
    expect(yield* threadTeam(threadId)).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a delegated child", () =>
  Effect.gen(function* () {
    const result = yield* setTeam({ mode: "custom", members: [reviewer] }, childId);
    expect(declaredFailure(result)).toMatchObject({ code: "invalid_request" });
    expect(yield* threadTeam(childId)).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses an oversized roster before it is saved", () =>
  Effect.gen(function* () {
    const error = yield* setTeam({
      mode: "custom",
      members: Array.from({ length: 9 }, (_, index) => ({ ...reviewer, name: `R${index}` })),
    }).pipe(Effect.flip);
    expect(error).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* threadTeam(threadId)).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);
