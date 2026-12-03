import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  isLaunchingJudgeCoordinator,
  judgeRuntimeMode,
  makeJudgePanel,
  resolveJudges,
} from "./JudgePanelService.ts";

const provider = (id: string, enabled = true): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("codex"),
  enabled,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-25T00:00:00.000Z",
  models: [{ slug: "gpt-6.1-sol", name: "Sol", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("test"),
  requestNamespace: "test",
  thread: {
    threadId: ThreadId.make("parent"),
    providerSessionId: "test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const result: OrchestratorMcpDelegateTaskResult = {
  taskId: NodeId.make("task"),
  childThreadId: ThreadId.make("child"),
  childRunId: null,
  childNodeId: NodeId.make("node"),
  status: "running",
  workState: "working",
  hasPendingChildRuns: false,
  latestTerminalRunId: null,
  latestTerminalStatus: null,
  latestTerminalSummary: null,
  latestTerminalResultContextTransferId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.1-sol",
  summary: null,
  resultContextTransferId: null,
  hasPendingQuestion: false,
  pendingApproval: null,
  waitTimedOut: false,
};

it("resolves unpinned drivers to the first enabled instance, preserves pins, and skips missing models", () => {
  const members = [
    { driverKind: ProviderDriverKind.make("codex"), model: "gpt-6.1-sol", enabled: true },
    { providerInstanceId: ProviderInstanceId.make("second"), model: "gpt-6.1-sol", enabled: true },
    { driverKind: ProviderDriverKind.make("codex"), model: "missing", enabled: true },
    { driverKind: ProviderDriverKind.make("codex"), model: "gpt-6.1-sol", enabled: false },
  ];
  const resolved = resolveJudges(members, [
    provider("off", false),
    provider("first"),
    provider("second"),
  ]);
  expect(resolved.map((entry) => entry.target?.providerInstanceId)).toEqual([
    "first",
    "second",
    undefined,
  ]);
  const signedOut = resolveJudges(members.slice(0, 1), [
    { ...provider("first"), auth: { status: "unauthenticated" } },
  ])[0];
  expect(signedOut?.target).toBeUndefined();
  expect(signedOut?.unavailableReason).toBe("provider unauthenticated");
  expect(
    resolveJudges(members.slice(0, 1), [
      { ...provider("first"), installed: false },
      provider("second"),
    ])[0]?.target,
  ).toBeUndefined();
});

it.effect("fans out every available judge and retains launches when another judge fails", () =>
  Effect.gen(function* () {
    const launched: OrchestratorMcpDelegateTaskInput[] = [];
    const judges = ["first", "second"].map((id) => ({
      providerInstanceId: ProviderInstanceId.make(id),
      model: "gpt-6.1-sol",
      enabled: true,
    }));
    const panel = makeJudgePanel({
      settings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, judges }),
      providers: Effect.succeed([
        provider("first"),
        { ...provider("second"), supportedRuntimeModes: ["approval-required", "full-access"] },
      ]),
      callerRuntimeMode: Effect.succeed("full-access"),
      delegate: (_, input) => {
        launched.push(input);
        return input.target?.providerInstanceId === "second"
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Provider unavailable",
              }),
            )
          : Effect.succeed(result);
      },
    });
    const denied = yield* panel.convene(scope, { asCoordinator: true }).pipe(Effect.flip);
    expect(denied.code).toBe("capability_denied");
    yield* panel.convene(scope, {});
    expect(isLaunchingJudgeCoordinator(result.childThreadId!)).toBe(true);
    launched.length = 0;
    const report = yield* panel.convene(
      { ...scope, thread: { ...scope.thread!, threadId: result.childThreadId! } },
      {
        asCoordinator: true,
        focus: "Review authentication",
        clientRequestId: "panel",
      },
    );
    expect(
      launched.map((task) => [
        task.target?.providerInstanceId,
        task.role,
        task.isolation,
        task.mode,
      ]),
    ).toEqual([
      ["first", "review", "shared", "async"],
      ["second", "review", "shared", "async"],
    ]);
    expect(isLaunchingJudgeCoordinator(result.childThreadId!)).toBe(false);
    expect(launched.map((task) => [task.interactionMode, task.runtimeMode])).toEqual([
      ["inherit", "auto"],
      ["inherit", "full-access"],
    ]);
    expect(report.tasks).toEqual([result]);
    expect(report.skipped).toEqual(["gpt-6.1-sol: Provider unavailable"]);
    expect(launched.map((task) => task.clientRequestId)).toEqual([
      "panel:judge:0",
      "panel:judge:1",
    ]);
  }),
);

it.effect("starts one coordinator and rejects panels with no available judges", () =>
  Effect.gen(function* () {
    const launched: OrchestratorMcpDelegateTaskInput[] = [];
    const panel = makeJudgePanel({
      settings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, judgeRuntimeMode: "full-access" }),
      providers: Effect.succeed([provider("codex")]),
      callerRuntimeMode: Effect.succeed("auto-accept-edits"),
      delegate: (_, input) => {
        launched.push(input);
        return Effect.succeed(result);
      },
    });
    const report = yield* panel.convene(
      { ...scope, environmentId: EnvironmentId.make("other") },
      {},
    );
    expect(launched.map((task) => [task.interactionMode, task.runtimeMode])).toEqual([
      ["inherit", "auto-accept-edits"],
    ]);
    expect(report.tasks).toEqual([result]);
    expect(report.skipped).toHaveLength(3);
    expect(launched).toHaveLength(1);
    const error = yield* panel.convene(scope, { members: [] }).pipe(Effect.flip);
    expect(error.code).toBe("invalid_request");
    expect(launched).toHaveLength(1);
  }),
);

it("keeps judges at or below the caller and steps Auto up only where a provider lacks it", () => {
  expect(judgeRuntimeMode("auto", "full-access", undefined)).toBe("auto");
  expect(judgeRuntimeMode("auto", "full-access", ["approval-required", "full-access"])).toBe(
    "full-access",
  );
  expect(judgeRuntimeMode("auto", "auto", ["approval-required", "full-access"])).toBe(
    "approval-required",
  );
  expect(judgeRuntimeMode("auto", "full-access", ["approval-required", "auto-accept-edits"])).toBe(
    "auto-accept-edits",
  );
  expect(judgeRuntimeMode("full-access", "approval-required", undefined)).toBe("approval-required");
  expect(
    judgeRuntimeMode("auto-accept-edits", "full-access", ["approval-required", "full-access"]),
  ).toBe("approval-required");
});
