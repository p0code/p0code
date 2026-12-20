import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import * as ServerConfig from "../../../config.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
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
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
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

const toolClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "switch-account-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "switch-account-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const idleShell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  ({
    ...target,
    id: ThreadId.make("unrelated"),
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      rootThreadId: ThreadId.make("unrelated"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    creationSource: "web",
    updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

const outsideScope = (
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
  client: Partial<McpInvocationContext.McpClientCaller> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("local"),
  requestNamespace: "client:outside",
  thread: undefined,
  client: { sessionId: "outside", label: "OpenClaw", access: "full-access", ...client },
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  ...overrides,
});

const localScope = (
  callerId: ThreadId,
  providerInstanceId = first,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("local"),
  requestNamespace: `provider:${callerId}`,
  thread: { threadId: callerId, providerSessionId: "session", providerInstanceId },
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
});

const accountSwitchToolLayer = (input: {
  readonly getSettings: () => ServerSettings;
  readonly getProviders: () => readonly ServerProvider[];
  readonly getShell: (threadId: ThreadId) => OrchestrationV2ThreadShell | null;
  readonly isScratchProject?: (projectId: ProjectId) => boolean;
  readonly commands: Array<unknown>;
}) =>
  McpHttpServer.layerProjectRegistration.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(ServerSettingsService)({ getSettings: Effect.sync(input.getSettings) }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry)({ getProviders: Effect.sync(() => input.getProviders()) }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService)({
        getThreadShell: (threadId) => Effect.sync(() => input.getShell(threadId)),
        dispatch: (command) =>
          Effect.sync(() => {
            input.commands.push(command);
            return { sequence: 1 } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ManagedProjectFolders)({
        isScratchProject: (projectId) =>
          Effect.succeed(input.isScratchProject?.(projectId) ?? true),
      }),
    ),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(ThreadImportService.ThreadImportService)({})),
    Layer.provide(Layer.mock(HandoffImport.HandoffImport)({})),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(VcsProcess.layer),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-account-switch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const callSwitchAccount = (
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) =>
      server.callTool({ name: "t3_thread_switch_account", arguments: args }),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, toolClient),
  );

it.effect(
  "a directly connected full-access outside client switches an idle thread through the tool only when both Labs settings are on",
  () =>
    Effect.gen(function* () {
      const { settings, source, destination } = fixture();
      const commands: Array<unknown> = [];
      const shell = idleShell();
      expect(settings.agentAccountSwitchingForOutsideClientsEnabled).toBe(false);
      const both = { ...settings, agentAccountSwitchingForOutsideClientsEnabled: true };
      let currentSettings = both;
      const layer = accountSwitchToolLayer({
        getSettings: () => currentSettings,
        getProviders: () => [source, destination],
        getShell: (threadId) => (threadId === shell.id ? shell : null),
        commands,
      });
      yield* Effect.gen(function* () {
        const scope = outsideScope();
        const result = yield* callSwitchAccount({ threadId: shell.id, accountId: second }, scope);
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toEqual({ threadId: shell.id, accountId: second });
        expect(commands).toMatchObject([
          {
            type: "provider.switch",
            threadId: shell.id,
            modelSelection: { ...target.modelSelection, instanceId: second },
            accountSwitchFrom: {
              selection: target.modelSelection,
              projectId: target.projectId,
              outsideClient: true,
            },
          },
        ]);

        // Extra parameters never reach model, options or driver changes.
        const extra = yield* Effect.result(
          callSwitchAccount(
            {
              threadId: shell.id,
              accountId: second,
              model: "other",
              options: [],
              environmentId: "remote",
            },
            scope,
          ),
        );
        expect(commands).toHaveLength(1);
        expect(extra._tag === "Failure" || extra.success.isError).toBe(true);

        // The master switch alone keeps existing users from gaining outside-client grants.
        for (const next of [
          settings,
          { ...settings, agentAccountSwitchingEnabled: false },
          {
            ...settings,
            agentAccountSwitchingEnabled: false,
            agentAccountSwitchingForOutsideClientsEnabled: true,
          },
        ]) {
          currentSettings = next;
          const denied = yield* callSwitchAccount({ threadId: shell.id, accountId: second }, scope);
          expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
        }
        expect(commands).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "an outside client is refused unless directly connected with full access and default interaction mode",
  () =>
    Effect.gen(function* () {
      const { settings, source, destination } = fixture();
      const commands: Array<unknown> = [];
      const shell = idleShell();
      const layer = accountSwitchToolLayer({
        getSettings: () => ({
          ...settings,
          agentAccountSwitchingForOutsideClientsEnabled: true,
        }),
        getProviders: () => [source, destination],
        getShell: (threadId) => (threadId === shell.id ? shell : null),
        commands,
      });
      yield* Effect.gen(function* () {
        const cases = [
          outsideScope({}, { linked: true }),
          outsideScope({}, { access: "read-only" }),
          outsideScope({}, { access: "auto" }),
          outsideScope({}, { access: "approval-required" }),
          outsideScope({}, { access: "auto-accept-edits" }),
          outsideScope(
            {},
            {
              access: "full-access",
              narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
            },
          ),
          outsideScope(
            {},
            {
              access: "full-access",
              narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
            },
          ),
          outsideScope({ runtimeModeCeiling: "auto" }),
        ];
        for (const scope of cases) {
          const result = yield* callSwitchAccount({ threadId: shell.id, accountId: second }, scope);
          expect(result.isError, JSON.stringify(scope)).toBe(true);
          expect(declaredFailure(result), JSON.stringify(scope)).toBeDefined();
        }
        expect(commands).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "an outside client cannot bypass profile, project, account, target state, driver or model checks",
  () =>
    Effect.gen(function* () {
      const { settings, source, destination } = fixture();
      const commands: Array<unknown> = [];
      let shell = idleShell();
      let isScratchProject = true;
      let currentSettings: ServerSettings = {
        ...settings,
        agentAccountSwitchingForOutsideClientsEnabled: true,
      };
      let providers: readonly ServerProvider[] = [source, destination];
      const layer = accountSwitchToolLayer({
        getSettings: () => currentSettings,
        getProviders: () => providers,
        getShell: (threadId) => (threadId === shell.id ? shell : null),
        isScratchProject: () => isScratchProject,
        commands,
      });
      yield* Effect.gen(function* () {
        const scope = outsideScope();
        const refused = (label: string) =>
          callSwitchAccount({ threadId: shell.id, accountId: second }, scope).pipe(
            Effect.map((result) => {
              expect(result.isError, label).toBe(true);
              expect(declaredFailure(result), label).toMatchObject({ code: "invalid_request" });
            }),
          );
        const restore = () => {
          shell = idleShell();
          isScratchProject = true;
          currentSettings = {
            ...settings,
            agentAccountSwitchingForOutsideClientsEnabled: true,
          };
          providers = [source, destination];
        };
        const check = (label: string, change: () => void) =>
          Effect.gen(function* () {
            restore();
            change();
            yield* refused(label);
          });

        yield* check("linked target", () => {
          shell = idleShell({
            linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" },
          });
        });
        yield* check("native subagent target", () => {
          shell = idleShell({
            lineage: {
              rootThreadId: ThreadId.make("parent"),
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
            creationSource: "provider",
          });
        });
        yield* check("busy target", () => {
          shell = idleShell({ activeRunId: "run:busy" as never });
        });
        yield* check("queued target", () => {
          shell = idleShell({ status: "queued" });
        });
        yield* check("moving target", () => {
          shell = idleShell({
            handoff: {
              state: "departing",
              handoffId: "move",
              environmentId: EnvironmentId.make("remote"),
              label: "Remote",
            },
          });
        });
        yield* check("departed target", () => {
          shell = idleShell({
            handoff: {
              state: "departed",
              handoffId: "move",
              environmentId: EnvironmentId.make("remote"),
              label: "Remote",
              threadId: ThreadId.make("remote-thread"),
            },
          });
        });
        yield* check("archived target", () => {
          shell = idleShell({ archivedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z") });
        });
        yield* check("hidden target profile", () => {
          currentSettings = {
            ...currentSettings,
            accountProfiles: [
              {
                name: "personal",
                id: AccountProfileId.make("personal"),
                instanceOrder: [],
                excludedInstanceIds: [],
                linkedEnvironmentIds: [],
                autoSwitchOnLimit: false,
              },
              {
                name: "work",
                id: AccountProfileId.make("work"),
                instanceOrder: [],
                excludedInstanceIds: [],
                linkedEnvironmentIds: [],
                autoSwitchOnLimit: false,
              },
            ],
            activeAccountProfileId: AccountProfileId.make("personal"),
            threadAccountProfileIds: { [shell.id]: AccountProfileId.make("work") },
          };
        });
        yield* check("hidden project profile", () => {
          isScratchProject = false;
          currentSettings = {
            ...currentSettings,
            accountProfiles: [
              {
                name: "personal",
                id: AccountProfileId.make("personal"),
                instanceOrder: [],
                excludedInstanceIds: [],
                linkedEnvironmentIds: [],
                autoSwitchOnLimit: false,
              },
              {
                name: "work",
                id: AccountProfileId.make("work"),
                instanceOrder: [],
                excludedInstanceIds: [],
                linkedEnvironmentIds: [],
                autoSwitchOnLimit: false,
              },
            ],
            activeAccountProfileId: AccountProfileId.make("personal"),
            projectAccountProfileIds: { [shell.projectId]: AccountProfileId.make("work") },
          };
        });
        yield* check("excluded destination account", () => {
          currentSettings = {
            ...currentSettings,
            accountProfiles: [
              {
                name: "personal",
                id: AccountProfileId.make("personal"),
                instanceOrder: [],
                excludedInstanceIds: [second],
                linkedEnvironmentIds: [],
                autoSwitchOnLimit: false,
              },
            ],
            activeAccountProfileId: AccountProfileId.make("personal"),
          };
        });
        yield* check("destination disabled for project", () => {
          currentSettings = {
            ...currentSettings,
            projectSettingsOverrides: {
              [shell.projectId]: { providerInstances: { [second]: { enabled: false } } },
            },
          };
        });
        yield* check("destination driver mismatch", () => {
          providers = [source, { ...destination, driver: ProviderDriverKind.make("claudeAgent") }];
        });
        yield* check("destination lacks exact model", () => {
          providers = [source, { ...destination, models: [] }];
        });
        yield* check("destination model is only an alias", () => {
          providers = [
            source,
            {
              ...destination,
              models: [
                {
                  slug: "other",
                  aliases: [model],
                  name: model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
          ];
        });
        yield* check("excluded source model", () => {
          currentSettings = {
            ...currentSettings,
            providerModelPreferences: {
              [first]: { hiddenModels: [model], modelOrder: [] },
            },
          };
        });
        expect(commands).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("preserves local thread switching through the tool", () =>
  Effect.gen(function* () {
    const { settings, source, destination } = fixture();
    const commands: Array<unknown> = [];
    const callerId = ThreadId.make("caller");
    const shell = idleShell();
    let callerShell = idleShell({ id: callerId, activeRunId: "run:caller" as never });
    const layer = accountSwitchToolLayer({
      getSettings: () => settings,
      getProviders: () => [source, destination],
      getShell: (threadId) =>
        threadId === shell.id ? shell : threadId === callerId ? callerShell : null,
      commands,
    });
    yield* Effect.gen(function* () {
      const result = yield* callSwitchAccount(
        { threadId: shell.id, accountId: second },
        localScope(callerId),
      );
      expect(result.isError).toBe(false);
      expect(commands).toHaveLength(1);
      expect(commands[0]).not.toMatchObject({ accountSwitchFrom: { outsideClient: true } });

      callerShell = idleShell({
        id: callerId,
        activeRunId: "run:caller" as never,
        linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" },
      });
      const linkedCaller = yield* callSwitchAccount(
        { threadId: shell.id, accountId: second },
        localScope(callerId),
      );
      expect(declaredFailure(linkedCaller)).toMatchObject({ code: "capability_denied" });
      expect(commands).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  }),
);
