// @effect-diagnostics nodeBuiltinImport:off - reads and writes the real roles file

import { expect, it } from "@effect/vitest";
import {
  AccountProfileId,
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
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  isLaunchingJudgeCoordinator,
  judgeRuntimeMode,
  makeJudgePanel,
  persistJudgeRoles,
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
  const resolved = resolveJudges(
    members,
    [provider("off", false), provider("first"), provider("second")],
    0,
  );
  expect(resolved.map((entry) => entry.target?.providerInstanceId)).toEqual([
    "first",
    "second",
    undefined,
  ]);
  const signedOut = resolveJudges(
    members.slice(0, 1),
    [{ ...provider("first"), auth: { status: "unauthenticated" } }],
    0,
  )[0];
  expect(signedOut?.target).toBeUndefined();
  expect(signedOut?.unavailableReason).toBe("provider unauthenticated");
  expect(
    resolveJudges(
      members.slice(0, 1),
      [{ ...provider("first"), installed: false }, provider("second")],
      0,
    )[0]?.target,
  ).toBeUndefined();
});

it("resolves an OpenCode source exception only on its allowed account", () => {
  const driverKind = ProviderDriverKind.make("opencode");
  const model = "openrouter/vendor/free";
  const first = ProviderInstanceId.make("first");
  const second = ProviderInstanceId.make("second");
  const judges = resolveJudges(
    [
      { driverKind, model, enabled: true },
      { providerInstanceId: first, model, enabled: true },
    ],
    [first, second].map((id) => ({
      ...provider(id),
      driver: driverKind,
      models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
    })),
    0,
    {
      ...DEFAULT_SERVER_SETTINGS,
      blockedSubagentModels: [],
      blockedOpenCodeSources: [
        { source: "openrouter", exceptions: [{ providerInstanceId: second, model }] },
      ],
    },
  );
  expect(judges.map((j) => j.target?.providerInstanceId)).toEqual([second, undefined]);
});

it("skips judges on an account or model blocked for subagents, trying the driver's next account", () => {
  const members = [
    { driverKind: ProviderDriverKind.make("codex"), model: "gpt-6.1-sol", enabled: true },
    { providerInstanceId: ProviderInstanceId.make("third"), model: "gpt-6.1-sol", enabled: true },
  ];
  const resolved = resolveJudges(
    members,
    [provider("first"), provider("second"), provider("third")],
    0,
    {
      ...DEFAULT_SERVER_SETTINGS,
      blockedSubagentModels: [
        { providerInstanceId: ProviderInstanceId.make("first") },
        { providerInstanceId: ProviderInstanceId.make("third"), model: "gpt-6.1-sol" },
      ],
    },
  );
  expect(resolved.map((entry) => entry.target?.providerInstanceId)).toEqual(["second", undefined]);
  expect(resolved[1]?.unavailableReason).toBe("blocked in Settings");
});

it("preserves a pinned judge when account failover can recover it", () => {
  const first = provider("first");
  const second = provider("second");
  const activeAccountProfileId = AccountProfileId.make("personal");
  const profile = {
    ...DEFAULT_SERVER_SETTINGS,
    activeAccountProfileId,
    accountProfiles: [
      {
        id: activeAccountProfileId,
        name: "Personal",
        instanceOrder: [first.instanceId, second.instanceId],
        excludedInstanceIds: [],
        linkedEnvironmentIds: [],
        autoSwitchOnLimit: true,
      },
    ],
    providerInstances: {
      first: { driver: first.driver, enabled: true },
      second: { driver: second.driver, enabled: true },
    },
  };
  const limited: ServerProvider = {
    ...first,
    usageLimits: {
      checkedAt: "1970-01-01T00:00:00.000Z",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 100,
          resetsAt: "2030-01-01T00:00:00.000Z",
        },
      ],
    },
  };
  const resolve = (providers: ServerProvider[]) =>
    resolveJudges(
      [{ providerInstanceId: first.instanceId, model: "gpt-6.1-sol", enabled: true }],
      providers,
      0,
      profile,
    )[0]?.target;
  expect(resolve([limited, second])?.providerInstanceId).toBe(first.instanceId);
  expect(resolve([limited])).toBeUndefined();
});

it.effect("skips an exhausted judge at launch without renumbering the remaining requests", () =>
  Effect.gen(function* () {
    const judges = ["first", "second"].map((id) => ({
      providerInstanceId: ProviderInstanceId.make(id),
      model: "gpt-6.1-sol",
      enabled: true,
    }));
    const launched: OrchestratorMcpDelegateTaskInput[] = [];
    const resetsAt = "2030-01-01T00:00:00.000Z";
    const coordinator = ThreadId.make("quota-panel");
    const panel = makeJudgePanel({
      settings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, judges }),
      providers: Effect.sync(() =>
        judges.map(({ providerInstanceId }, index) => ({
          ...provider(providerInstanceId),
          usageLimits: {
            checkedAt: "1970-01-01T00:00:00.000Z",
            windows: [
              {
                id: "primary",
                kind: "session" as const,
                label: "Session",
                modelIds: [index === 0 ? "gpt-6.1-sol" : "other"],
                usedPercent: launched.length ? 100 : 0,
                resetsAt,
              },
            ],
          },
        })),
      ),
      callerRuntimeMode: Effect.succeed("auto"),
      delegate: (_, input) => {
        launched.push(input);
        return Effect.succeed({
          ...result,
          childThreadId: input.role === "review" ? ThreadId.make("quota-reviewer") : coordinator,
        });
      },
    });
    yield* panel.convene(scope, {});
    const report = yield* panel.convene(
      { ...scope, thread: { ...scope.thread!, threadId: coordinator } },
      { asCoordinator: true },
    );
    expect(report.skipped).toEqual([`gpt-6.1-sol: usage limit until ${resetsAt}`]);
    expect(
      launched.slice(1).map((task) => [task.target?.providerInstanceId, task.clientRequestId]),
    ).toEqual([["second", "panel:judge:1"]]);
  }),
);

it.effect("refuses a panel whose every judge is blocked for subagents", () =>
  Effect.gen(function* () {
    const panel = makeJudgePanel({
      settings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        judges: [
          {
            providerInstanceId: ProviderInstanceId.make("first"),
            model: "gpt-6.1-sol",
            enabled: true,
          },
        ],
        blockedSubagentModels: [{ providerInstanceId: ProviderInstanceId.make("first") }],
      }),
      providers: Effect.succeed([provider("first")]),
      callerRuntimeMode: Effect.succeed("full-access"),
      delegate: () => Effect.die("a blocked judge must not launch"),
    });
    const refused = yield* panel.convene(scope, {}).pipe(Effect.flip);
    expect(refused.message).toContain("gpt-6.1-sol: blocked in Settings");
  }),
);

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

it.effect("keeps the picked panel across a restart and launches it once", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "judge-roles-"));
    const file = NodePath.join(directory, "judge-roles.json");
    persistJudgeRoles(file);
    const launched: OrchestratorMcpDelegateTaskInput[] = [];
    const options = [{ id: "reasoningEffort", value: "high" }];
    const panel = makeJudgePanel({
      settings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        judges: [
          {
            providerInstanceId: ProviderInstanceId.make("configured"),
            model: "gpt-6.1-sol",
            options,
            enabled: true,
          },
        ],
      }),
      providers: Effect.succeed([provider("configured"), provider("picked")]),
      callerRuntimeMode: Effect.succeed("full-access"),
      delegate: (_, input) => {
        launched.push(input);
        return Effect.succeed({ ...result, childThreadId: ThreadId.make("restarted") });
      },
    });
    const picked = {
      providerInstanceId: ProviderInstanceId.make("picked"),
      model: "gpt-6.1-sol",
      enabled: true,
    };
    yield* panel.convene(scope, { members: [picked], focus: "Auth" });
    // The coordinator runs on the picked judge and can still see its own tool.
    expect(launched[0]?.target?.providerInstanceId).toBe("picked");
    expect(launched[0]?.role).toBe("general");

    persistJudgeRoles(file);
    expect(isLaunchingJudgeCoordinator("restarted")).toBe(true);
    launched.length = 0;
    const coordinator = {
      ...scope,
      thread: { ...scope.thread!, threadId: ThreadId.make("restarted") },
    };
    // It drops the member list; the stored panel still wins.
    const [first, second] = yield* Effect.all(
      [
        panel.convene(coordinator, { asCoordinator: true }).pipe(Effect.result),
        panel.convene(coordinator, { asCoordinator: true }).pipe(Effect.result),
      ],
      { concurrency: "unbounded" },
    );
    expect([first._tag, second._tag].toSorted()).toEqual(["Failure", "Success"]);
    expect(launched.map((task) => task.target?.providerInstanceId)).toEqual(["picked"]);
    expect(launched.map((task) => task.clientRequestId)).toEqual(["panel:judge:0"]);

    // Asking for the same panel again returns the same coordinator without reopening its launch.
    yield* panel.convene(scope, { members: [picked], focus: "Auth" });
    persistJudgeRoles(file);
    expect(isLaunchingJudgeCoordinator("restarted")).toBe(false);

    // A judge named only by model keeps its configured instance and options.
    launched.length = 0;
    yield* panel.convene(scope, { members: [{ model: "gpt-6.1-sol", enabled: true }] });
    expect(launched[0]?.target?.providerInstanceId).toBe("configured");
    expect(launched[0]?.target?.options).toEqual(options);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }),
);

it.effect("keeps a driver-configured judge available and a picked coordinator unrestrictive", () =>
  Effect.gen(function* () {
    const launched: OrchestratorMcpDelegateTaskInput[] = [];
    const panel = makeJudgePanel({
      settings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        judges: [
          { driverKind: ProviderDriverKind.make("codex"), model: "gpt-6.1-sol", enabled: true },
        ],
      }),
      providers: Effect.succeed([
        provider("auto"),
        { ...provider("noauto"), supportedRuntimeModes: ["approval-required", "full-access"] },
      ]),
      callerRuntimeMode: Effect.succeed("full-access"),
      delegate: (_, input) => {
        launched.push(input);
        return Effect.succeed({ ...result, childThreadId: ThreadId.make("modes") });
      },
    });
    yield* panel.convene(scope, { members: [{ model: "gpt-6.1-sol", enabled: true }] });
    expect(launched[0]?.target?.providerInstanceId).toBe("auto");

    launched.length = 0;
    yield* panel.convene(scope, {
      members: ["auto", "noauto"].map((id) => ({
        providerInstanceId: ProviderInstanceId.make(id),
        model: "gpt-6.1-sol",
        enabled: true,
      })),
    });
    expect([launched[0]?.target?.providerInstanceId, launched[0]?.runtimeMode]).toEqual([
      "noauto",
      "full-access",
    ]);
  }),
);
