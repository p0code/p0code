import { PluginHost } from "../../../plugins/PluginHost.ts";
import * as PluginInstaller from "../../../plugins/installer.ts";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2LinkOrigin,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../../../serverSettings.ts";
import * as PublicTunnels from "../../../tunnels/PublicTunnels.ts";
import * as ProjectCostService from "../../../usage/ProjectCostService.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { declarationsFor } from "./api.ts";
import * as P0Handlers from "./handlers.ts";
import { P0_NAMESPACES } from "./namespaces.ts";
import { P0CodeToolkit } from "./tools.ts";

const runner = vi.hoisted(() => ({ sandboxOptions: vi.fn(), runSandboxCode: vi.fn() }));
vi.mock("../../../sandboxes/codeRunner.ts", () => runner);

const environmentId = EnvironmentId.make("environment:p0-code");
const threadId = ThreadId.make("thread:p0-code");

const exhaustedWeekly = {
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 100,
  resetsAt: "2999-01-01T00:00:00.000Z",
} as const;

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "me@example.com" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [exhaustedWeekly] },
  },
];

const costLine = (costUsd: number) => ({
  costUsd,
  partial: false,
  unpricedModels: [],
  input: 1,
  cachedInput: 2,
  cacheWrite: 3,
  output: 4,
});

type CallerModes = NonNullable<Parameters<typeof liveThreadShell>[1]> & {
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
};

const layerFor = (
  scope: Partial<McpInvocationContext.McpInvocationScope> = {},
  modes: CallerModes = {},
) =>
  McpToolAccess.HandlersLayer.layer(P0Handlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:p0-code",
          thread: {
            threadId,
            providerSessionId: "provider:p0-code",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId,
            label: "Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              ...liveThreadShell(threadId, modes),
              ...(modes.linkOrigin && { linkOrigin: modes.linkOrigin }),
            }),
        }),
        Layer.mock(PluginInstaller.PluginInstaller)({}),
        Layer.mock(PluginHost)({
          invoke: ({ pluginId, input }) =>
            pluginId === "test-vms" || pluginId === "instabox"
              ? Effect.succeed({
                  status:
                    typeof input === "object" &&
                    input !== null &&
                    "threadId" in input &&
                    input.threadId === threadId
                      ? "running"
                      : "wrong-owner",
                  id: pluginId === "instabox" ? "79ca4516-d8d1-4025-9448-cad79e40432a" : 44,
                  provider: "ssh",
                  ipv4: "192.0.2.3",
                  expiresAt: null,
                })
              : Effect.succeed({ ids: [123], cores: 1, memoryMiB: 512, diskGiB: 4 }),
        }),
        Layer.mock(PublicTunnels.PublicTunnels)({
          allowName: () => false,
          activeNames: () => [],
          accept: () => {},
          closeSockets: () => {},
          registerServerPort: () => {},
        }),
        ServerSettingsService.ServerSettingsService.layerTest(),
        Layer.mock(ProjectCostService.ProjectCostService)({
          readCostBreakdown: (input) =>
            Effect.succeed({
              total: costLine(10),
              threadCount: 2,
              byModel: [],
              topThreads:
                input.threadId === undefined && input.projectId === undefined
                  ? [
                      { ...costLine(7), threadId: "t-1", projectId: "p-1", title: "Refactor" },
                      { ...costLine(3), threadId: "t-2", projectId: "p-1", title: "Fix" },
                    ]
                  : [],
            }),
        }),
      ),
    ),
  );

const callTool = (
  code: string,
  scope?: Partial<McpInvocationContext.McpInvocationScope>,
  modes?: CallerModes,
) =>
  Effect.gen(function* () {
    const toolkit = yield* P0CodeToolkit;
    const results = yield* toolkit
      .handle("p0_code", { code })
      .pipe(Stream.unwrap, Stream.runCollect);
    return results.at(-1)?.result;
  }).pipe(Effect.provide(layerFor(scope, modes)));

it.live("runs a snippet written against the declarations the search gives", () =>
  Effect.gen(function* () {
    const declarations = declarationsFor(P0_NAMESPACES, "usage cost") ?? "";
    expect(declarations).toContain("function limits(): Promise<");
    expect(declarations).toContain("topThreads");

    const result = yield* callTool(`
      const { accounts } = await p0.usage.limits();
      const costs = await p0.usage.costs({ top: 5 });
      console.log("accounts", accounts.length);
      return {
        exhausted: accounts.filter((account) => account.exhausted).map((account) => account.name),
        costliest: costs.topThreads[0].title,
        share: Math.round((costs.topThreads[0].costUsd / costs.total.costUsd) * 100),
        estimate: costs.estimate,
      };
    `);

    expect(result).toEqual({
      result: { exhausted: ["Codex"], costliest: "Refactor", share: 70, estimate: true },
      logs: ["accounts 1"],
    });
  }),
);

it.live("returns the API declarations from p0.help", () =>
  Effect.gen(function* () {
    const result = yield* callTool(`return [await p0.help("cost"), await p0.help("browser")];`);
    expect(result).toEqual({
      result: [
        declarationsFor(P0_NAMESPACES, "cost"),
        "No p0 API matches. Namespaces: usage, tunnels, plugins, proxmox, testVm, regions, kicad, sandbox, instabox.",
      ],
    });
  }),
);

it.live("fails with the snippet's error and its console output", () =>
  Effect.gen(function* () {
    const result = yield* callTool(`console.log("before"); return await p0.usage.nope();`);
    expect(result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("p0.usage.nope is not a function"),
    });
    expect(result).toMatchObject({ message: expect.stringContaining("before") });
  }),
);

it.live("tells the snippet which options were invalid", () =>
  Effect.gen(function* () {
    const result = yield* callTool(`return await p0.usage.costs({ top: "ten" });`);
    expect(result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("Invalid options for p0.usage.costs"),
    });
  }),
);

it.live("refuses a caller that is not a thread", () =>
  Effect.gen(function* () {
    const result = yield* callTool(`return 1;`, {
      thread: undefined,
      client: { sessionId: "client", label: "Outside", access: "full-access" },
    });
    expect(result).toMatchObject({ code: "thread_credential_required" });
  }),
);

it.live("runs no snippet for a thread below Full access or in Plan mode", () =>
  Effect.gen(function* () {
    const held: ReadonlyArray<CallerModes> = [
      { runtimeMode: "approval-required" },
      { runtimeMode: "auto-accept-edits" },
      { runtimeMode: "auto" },
      { interactionMode: "plan" },
    ];
    for (const modes of held) {
      expect(yield* callTool(`return 1;`, undefined, modes)).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("full-access"),
      });
    }
  }),
);

it.live("refuses a credential that cannot read threads", () =>
  Effect.gen(function* () {
    const result = yield* callTool(`return 1;`, { capabilities: new Set() });
    expect(result).toMatchObject({ code: "capability_denied" });
  }),
);

it.live("never lets a read-only client sideload a plugin", () =>
  Effect.gen(function* () {
    const refused = yield* callTool(`return await p0.plugins.install({ source: "owner/repo" });`, {
      client: { access: "read-only" } as McpInvocationContext.McpInvocationScope["client"],
    });
    expect(JSON.stringify(refused)).toContain("read-only");
  }),
);

it.live("exposes the enabled Proxmox plugin to local full-access threads", () =>
  Effect.gen(function* () {
    expect(yield* callTool("return await p0.proxmox.options();")).toMatchObject({
      result: { ids: [123] },
    });
    const denied = yield* callTool(
      'return await p0.proxmox.create({vmid:123,hostname:"web",os:"alpine"});',
      { client: { access: "read-only" } as McpInvocationContext.McpInvocationScope["client"] },
    );
    expect(JSON.stringify(denied)).toContain("read-only");
  }),
);

it.live("binds paid VM requests to the active local thread and enforces its access ceiling", () =>
  Effect.gen(function* () {
    expect(declarationsFor(P0_NAMESPACES, "VM")).toContain("acceptCharges: true");
    const create =
      'return await p0.testVm.create({acceptCharges:true, threadId:"not-the-caller"});';
    expect(yield* callTool(create)).toMatchObject({ result: { status: "running", id: 44 } });
    expect(yield* callTool("return await p0.testVm.create({});")).toMatchObject({
      code: "invalid_request",
    });
    for (const scope of [
      { runtimeModeCeiling: "auto" as const },
      { client: { sessionId: "outside", label: "Outside", access: "full-access" as const } },
    ]) {
      expect(yield* callTool(create, scope)).toMatchObject({ code: "invalid_request" });
    }
  }),
);

it.live("binds InstaBox to local Full access callers", () =>
  Effect.gen(function* () {
    const create = 'return await p0.instabox.create({provider:"ssh",threadId:"other"});';
    expect(yield* callTool(create)).toMatchObject({
      result: { status: "running", provider: "ssh" },
    });
    for (const scope of [
      { runtimeModeCeiling: "auto" as const },
      { client: { sessionId: "outside", label: "Outside", access: "full-access" as const } },
    ]) {
      expect(yield* callTool(create, scope)).toMatchObject({ code: "invalid_request" });
    }
  }),
);
it.live("keeps sandbox code and configuration behind the local Full access boundary", () =>
  Effect.gen(function* () {
    const api = declarationsFor(P0_NAMESPACES, "sandbox");
    expect(api).toContain("declare namespace p0.sandbox");
    expect(api).toContain('provider?: "local" | "boat" | "organization"');
    expect(api).not.toContain("declare namespace p0.usage");
    const run = 'return await p0.sandbox.run({language:"python", code:"print(42)"});';
    const options = "return await p0.sandbox.options();";
    const outside = { sessionId: "outside", label: "Outside", access: "full-access" as const };
    for (const code of [options, run]) {
      for (const scope of [{ runtimeModeCeiling: "auto" as const }, { client: outside }]) {
        expect(yield* callTool(code, scope)).toMatchObject({ code: "invalid_request" });
      }
      expect(yield* callTool(code, undefined, { linkOrigin: outside })).toMatchObject({
        code: "invalid_request",
      });
    }
    expect(runner.sandboxOptions).not.toHaveBeenCalled();
    expect(runner.runSandboxCode).not.toHaveBeenCalled();

    const policy = {
      defaultProvider: "organization",
      organizationOnly: true,
      boatConfigured: false,
      organizationConfigured: true,
    };
    runner.sandboxOptions.mockReturnValueOnce(policy);
    expect(yield* callTool(options)).toEqual({ result: policy });

    const output = {
      provider: "organization",
      stdout: "42\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
    };
    runner.runSandboxCode.mockReturnValueOnce(Effect.succeed(output));
    expect(yield* callTool(run)).toEqual({ result: output });
    expect(runner.runSandboxCode).toHaveBeenCalledExactlyOnceWith({
      language: "python",
      code: "print(42)",
    });

    runner.runSandboxCode.mockReturnValueOnce(
      Effect.fail({ message: "Organization policy refused this provider.", cause: "private" }),
    );
    expect(
      yield* callTool(
        'return await p0.sandbox.run({provider:"boat", allowPaid:true, language:"shell", code:"true"});',
      ),
    ).toMatchObject({
      code: "invalid_request",
      message: "Organization policy refused this provider.",
    });
    expect(runner.runSandboxCode).toHaveBeenCalledTimes(2);
  }),
);
