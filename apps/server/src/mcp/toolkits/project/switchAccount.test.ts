import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { expect, it } from "@effect/vitest";
import {
  AccountProfileId,
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { accountSelection, switchAccount } from "./switchAccount.ts";
import { ProjectToolkit } from "./tools.ts";

const first = ProviderInstanceId.make("first");
const second = ProviderInstanceId.make("second");
const model = "exact-model-v2";
const target = {
  projectId: ProjectId.make("p"),
  providerInstanceId: first,
  modelSelection: {
    instanceId: first,
    model,
    options: [
      { id: "effort", value: "high" },
      { id: "fast", value: false },
    ],
  },
  activeRunId: null,
  status: "completed",
  archivedAt: null,
  deletedAt: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
} as const;

function fixture(kind = "codex") {
  const driver = ProviderDriverKind.make(kind);
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    agentAccountSwitchingEnabled: true,
    providerInstances: Object.fromEntries(
      [first, second].map((id) => [id, { driver, enabled: true }]),
    ),
  };
  const source: ServerProvider = {
    instanceId: first,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-25T11:00:00.000Z",
    models: [{ slug: model, name: "Exact", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  const destination = { ...source, instanceId: second };
  return { settings, source, destination };
}

it.each(["codex", "claudeAgent", "antigravity"])("changes only the instance for %s", (kind) => {
  const { settings, source, destination } = fixture(kind);
  expect(accountSelection(settings, target, second, [source, destination], 0)).toEqual({
    ...target.modelSelection,
    instanceId: second,
  });
});

it("refuses pending moves and read-only local copies but allows a failed move", () => {
  const { settings, source, destination } = fixture();
  const move = { handoffId: "move", environmentId: EnvironmentId.make("remote"), label: "Remote" };
  const select = (handoff: OrchestrationV2ThreadShell["handoff"]) =>
    accountSelection(settings, { ...target, handoff }, second, [source, destination], 0);
  expect(select({ ...move, state: "pending" })).toBeNull();
  expect(select({ ...move, state: "departing" })).toBeNull();
  expect(
    select({ ...move, state: "departed", threadId: ThreadId.make("remote-thread") }),
  ).toBeNull();
  expect(select({ ...move, state: "failed", lastError: "offline" })?.instanceId).toBe(second);
});

it("requires opt-in, an idle target and an allowlisted driver", () => {
  for (const kind of ["codex", "cursor"]) {
    const { settings, source, destination } = fixture(kind);
    const providers = [source, destination];
    expect(
      accountSelection(
        { ...settings, agentAccountSwitchingEnabled: false },
        target,
        second,
        providers,
        0,
      ),
    ).toBeNull();
    for (const status of ["running", "waiting", "queued", "starting", "preparing"] as const)
      expect(accountSelection(settings, { ...target, status }, second, providers, 0)).toBeNull();
    if (kind === "cursor")
      expect(accountSelection(settings, target, second, providers, 0)).toBeNull();
  }
});

it("refuses unknown, incompatible, disabled and alias-only accounts", () => {
  const { settings, source, destination } = fixture();
  const changes: Partial<ServerProvider>[] = [
    { driver: ProviderDriverKind.make("claudeAgent") },
    { models: [] },
    { enabled: false },
    { installed: false },
    { availability: "unavailable" },
    { auth: { status: "unknown" } },
    {
      models: [
        { slug: "other", aliases: [model], name: model, isCustom: false, capabilities: null },
      ],
    },
  ];
  for (const change of changes)
    expect(
      accountSelection(settings, target, second, [source, { ...destination, ...change }], 0),
    ).toBeNull();
  expect(accountSelection(settings, target, second, [source], 0)).toBeNull();
  expect(accountSelection(settings, target, first, [source, destination], 0)).toBeNull();
});

it("accepts only thread and account IDs at the MCP boundary", () => {
  const decode = Schema.decodeUnknownSync(
    ProjectToolkit.tools.t3_thread_switch_account.parametersSchema,
    { onExcessProperty: "error" },
  );
  const input = { threadId: "thread-a", accountId: second };
  expect(decode(input)).toEqual(input);
  for (const extra of [
    { model: "other" },
    { environmentId: "remote" },
    { options: {} },
    { token: "secret" },
  ])
    expect(() => decode({ ...input, ...extra })).toThrow();
});

it.effect(
  "switches an unrelated local thread without returning provider details and refuses a hidden target",
  () =>
    Effect.gen(function* () {
      const { settings, source, destination } = fixture();
      const callerId = ThreadId.make("caller");
      const threadId = ThreadId.make("unrelated");
      const commands: unknown[] = [];
      const call = (preferences: ServerSettings, full = true) =>
        switchAccount({ threadId, accountId: second }).pipe(
          Effect.provideService(McpInvocationContext, {
            environmentId: EnvironmentId.make("local"),
            thread: { threadId: callerId, providerSessionId: "session", providerInstanceId: first },
            client: undefined,
            requestNamespace: "test",
            issuedAt: 0,
            capabilities: new Set(["orchestration"] as const),
          }),
          Effect.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ServerSettingsService)({ getSettings: Effect.succeed(preferences) }),
              Layer.mock(ManagedProjectFolders)({ isScratchProject: () => Effect.succeed(true) }),
              Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([source, destination]) }),
              Layer.mock(ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed({
                    ...target,
                    id,
                    runtimeMode: full ? "full-access" : "auto",
                    interactionMode: "default",
                    lineage: { relationshipToParent: null },
                  } as unknown as OrchestrationV2ThreadShell),
                dispatch: (command) =>
                  Effect.sync(() => {
                    commands.push(command);
                    return { sequence: 1 } as never;
                  }),
              }),
            ),
          ),
        );
      expect(yield* call(settings)).toEqual({ threadId, accountId: second });
      expect(commands).toMatchObject([
        {
          type: "provider.switch",
          threadId,
          modelSelection: { ...target.modelSelection, instanceId: second },
        },
      ]);
      const profiles = ["personal", "work"].map((name) => ({
        name,
        id: AccountProfileId.make(name),
        instanceOrder: [],
        excludedInstanceIds: [],
        linkedEnvironmentIds: [],
        autoSwitchOnLimit: false,
      }));
      expect(
        yield* Effect.flip(
          call({
            ...settings,
            accountProfiles: profiles,
            activeAccountProfileId: AccountProfileId.make("personal"),
            threadAccountProfileIds: { [threadId]: AccountProfileId.make("work") },
          }),
        ),
      ).toMatchObject({ code: "invalid_request" });
      expect(yield* Effect.flip(call(settings, false))).toMatchObject({
        code: "capability_denied",
      });
      expect(commands).toHaveLength(1);
    }),
);
