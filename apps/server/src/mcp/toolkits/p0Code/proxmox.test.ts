import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { PluginHost } from "../../../plugins/PluginHost.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { proxmoxNamespace } from "./proxmox.ts";

it.effect(
  "binds a test box to the live local Full access caller and ignores injected guest and thread IDs",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("owner");
      const calls: unknown[] = [];
      const create = proxmoxNamespace.methods.find((entry) => entry.name === "createBox")!;
      const call = (
        modes: Parameters<typeof liveThreadShell>[1] = {},
        scope: Partial<McpInvocationScope> = {},
      ) =>
        create.run({ os: "alpine", threadId: "someone-else", vmid: 123 }).pipe(
          Effect.asVoid,
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(McpInvocationContext, {
                environmentId: EnvironmentId.make("local"),
                requestNamespace: "provider:test",
                thread: {
                  threadId,
                  providerSessionId: "provider:test",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                client: undefined,
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
                ...scope,
              }),
              Layer.mock(ThreadManagementService)({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId, modes)),
              }),
              Layer.mock(PluginHost)({
                invoke: (input) => {
                  calls.push(input);
                  return Effect.succeed({
                    status: "creating",
                    leaseId: null,
                    vmid: 401,
                    expiresAt: null,
                    ssh: null,
                  });
                },
              }),
            ),
          ),
        );
      yield* Effect.flip(call({ runtimeMode: "auto" }));
      yield* Effect.flip(call({ interactionMode: "plan" }));
      yield* Effect.flip(call({ activeRunId: null }));
      yield* Effect.flip(call({}, { runtimeModeCeiling: "auto" }));
      yield* Effect.flip(
        call({}, { client: { sessionId: "client", label: "Outside", access: "full-access" } }),
      );
      yield* call();
      expect(calls).toEqual([
        { pluginId: "proxmox-lxc", action: "createBox", input: { threadId, os: "alpine" } },
      ]);
    }),
);
