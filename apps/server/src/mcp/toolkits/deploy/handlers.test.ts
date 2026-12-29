import {
  type DeployLinkExistingInput,
  type DeployMapProjectInput,
  type DeployOverview,
  type DeployRecord,
  type DeployStartInput,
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
const SCRATCH_PROJECT = ProjectId.make("project:scratch");
const threadId = ThreadId.make("thread-mcp-deploy");
const OTHER_THREAD = ThreadId.make("thread-mcp-other");
const accountId = "account-1";
let runtimeMode: RuntimeMode = "full-access";
let threadTitle: string | null = null;
let scratchProjectId: ProjectId | null = null;
let activeOverview: DeployOverview;
const linked: Array<DeployLinkExistingInput> = [];
const mapped: Array<DeployMapProjectInput> = [];
const started: Array<DeployStartInput> = [];
const storageChanges: Array<unknown> = [];
const domainChanges: Array<unknown> = [];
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

activeOverview = overview;

const portCalls: Array<Parameters<DeployService.DeployService["Service"]["ports"]>[0]> = [];
const deployLayer = Layer.mock(DeployService.DeployService)({
  ports: (input) =>
    Effect.sync(() => {
      portCalls.push(input);
      return { reviewUrl: "https://p0s.example.com/#/apps/web/ports", open: [], requests: [] };
    }),
  overview: Effect.suspend(() => Effect.succeed(activeOverview)),
  domains: (project, thread) =>
    Effect.sync(() => {
      expect(project).toBe(scratchProjectId ?? PROJECT);
      expect(thread).toBe(threadId);
      return [
        {
          name: "mine.example.org",
          kind: "generated" as const,
          settingsUrl: "https://p0s.example.com/#/apps/my-thread-a1b2c3d4/settings",
          cnameTarget: "cname.example.org",
        },
        { name: "shop.my.test", kind: "custom" as const, verified: false, message: "Add a CNAME." },
      ];
    }),
  getThreadTarget: () =>
    Effect.succeed(
      activeOverview.deployments.find((record) => record.threadId === threadId)?.targetName ?? null,
    ),
  isScratchProject: (projectId) => Effect.succeed(projectId === scratchProjectId),
  projectRoot: (projectId) =>
    Effect.succeed(
      projectId === SCRATCH_PROJECT
        ? "/home/me/.p0code/scratch"
        : projectId === PROJECT
          ? "/work/acme"
          : null,
    ),
  listProjects: () => Effect.succeed([]),
  discover: () =>
    Effect.succeed({
      targets: [
        {
          accountId,
          pluginId: "vercel",
          match: "vercel-link" as const,
          project: { id: "prj_1", kind: "vercel-project" as const, name: "acme" },
        },
      ],
      failures: [],
    }),
  linkExisting: (input) =>
    Effect.sync(() => {
      linked.push(input);
      return overview.mappings[PROJECT]!;
    }),
  mapProject: (input) =>
    Effect.sync(() => {
      mapped.push(input);
      if (input.mapping !== null) {
        activeOverview = {
          ...activeOverview,
          mappings: {
            ...activeOverview.mappings,
            [input.projectId]: { projectId: input.projectId, ...input.mapping },
          },
        };
      }
    }),
  start: (input) =>
    Effect.sync(() => {
      started.push(input);
      const mapping = activeOverview.mappings[input.projectId];
      const deployment: DeployRecord = {
        pluginId: mapping?.accountId === accountId ? "vercel" : "p0server",
        accountId: input.accountId,
        deploymentId: `dpl_${started.length}`,
        projectId: input.projectId,
        threadId: input.threadId ?? null,
        targetKind: mapping?.targetKind ?? "docker-app",
        targetName: mapping?.targetName ?? "app",
        environment: input.environment ?? mapping?.defaultEnvironment ?? "production",
        branch: null,
        url: null,
        state: "queued",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      return { _tag: "started" as const, deployment };
    }),
  status: ({ deploymentId }) => Effect.succeed({ deploymentId, state: "ready" as const }),
  logs: () => Stream.make("line one", "line two"),
  addStorage: (input) =>
    Effect.sync(() => {
      if (input.requireApproval) return { approvalId: "ask" };
      storageChanges.push(input);
      return ["/uploads", input.path];
    }),
  changeDomain: (input) =>
    Effect.sync(() => {
      domainChanges.push(input);
      return [{ name: input.change.domain, verified: true }];
    }),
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
    const scratchProject = scratchProjectId !== null && id === threadId ? scratchProjectId : null;
    const scratch = scratchProject !== null;
    return Effect.succeed({
      ...shell,
      projectId: scratchProject ?? shell.projectId,
      ...(threadTitle === null ? {} : { title: threadTitle }),
      ...(scratch ? { worktreePath: "/home/me/.p0code/scratch/2026-12-22-thread-abc12345" } : {}),
    });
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

const clientCapabilities = new McpSchema.ClientCapabilities({});
const clientInfo = McpSchema.Implementation.make({ name: "mcp-test", version: "1.0.0" });
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities,
  clientInfo,
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: clientCapabilities,
    clientInfo,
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

const scratchAccount = {
  id: "server-1",
  pluginId: "p0server",
  label: null,
  teamId: null,
  enabled: true,
  profileIds: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  status: { state: "linked" as const, accountLabel: "p0s.example.com", message: null },
} as const;

const p0serverProvider = {
  pluginId: "p0server",
  label: "Your server (p0server)",
  icon: null,
  running: true,
  origin: "builtin" as const,
  supportedSourceKinds: ["local-build" as const],
};

const deployRecord = (input: {
  readonly deploymentId: string;
  readonly threadId: ThreadId | null;
  readonly targetName: string;
}): DeployRecord => ({
  pluginId: "p0server",
  accountId: scratchAccount.id,
  deploymentId: input.deploymentId,
  projectId: SCRATCH_PROJECT,
  threadId: input.threadId,
  targetKind: "docker-app",
  targetName: input.targetName,
  environment: "production",
  branch: null,
  url: null,
  state: "ready",
  createdAt: "2026-01-01T00:00:00.000Z",
});

const scratchState = (overrides: Partial<DeployOverview> = {}) => {
  scratchProjectId = SCRATCH_PROJECT;
  activeOverview = {
    ...overview,
    providers: [p0serverProvider],
    accounts: [scratchAccount],
    mappings: {},
    deployments: [],
    approvals: [],
    ...overrides,
  };
};

const resetScratch = Effect.sync(() => {
  scratchProjectId = null;
  activeOverview = overview;
  threadTitle = null;
  linked.length = 0;
  mapped.length = 0;
  started.length = 0;
  storageChanges.length = 0;
  domainChanges.length = 0;
  rolledBack.length = 0;
});

const callTool = (
  name: string,
  arguments_: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = invocation(["orchestration", "background-wait"]),
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: arguments_ })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

it.effect(
  "limits discovery and linking to current matches in the full-access caller’s project without deploying",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        activeOverview = { ...overview, mappings: {}, deployments: [] };
        const match = { accountId, targetId: "prj_1" };
        runtimeMode = "auto-accept-edits";
        expect((yield* callTool("deploy_discover", {})).isError).toBe(true);
        expect((yield* callTool("deploy_link_existing", match)).isError).toBe(true);

        runtimeMode = "full-access";
        const before = yield* callTool("deploy_status", {});
        expect(before.structuredContent).toMatchObject({
          target: null,
          next: expect.stringContaining("deploy_discover"),
        });
        const found = yield* callTool("deploy_discover", {});
        expect(found.structuredContent).toMatchObject({
          targets: [{ accountId, project: { id: match.targetId } }],
        });
        expect(
          (yield* callTool("deploy_link_existing", { ...match, projectId: "project:other" }))
            .isError,
        ).toBe(true);
        expect(
          (yield* callTool("deploy_link_existing", { ...match, accountId: "other" })).isError,
        ).toBe(true);
        expect(
          (yield* callTool("deploy_link_existing", { ...match, targetId: "stale" })).isError,
        ).toBe(true);
        expect(linked).toHaveLength(0);
        expect((yield* callTool("deploy_link_existing", match)).isError).toBe(false);
        expect(linked).toEqual([{ projectId: PROJECT, ...match }]);
        scratchState();
        expect((yield* callTool("deploy_discover", {})).isError).toBe(true);
        expect((yield* callTool("deploy_link_existing", match)).isError).toBe(true);
        expect(linked).toHaveLength(1);
        expect(started).toHaveLength(0);
        expect(mapped).toHaveLength(0);
      }).pipe(Effect.ensuring(resetScratch)),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("uses an explicit Git branch instead of silently deploying local files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      runtimeMode = "full-access";
      activeOverview = {
        ...overview,
        providers: [{ ...overview.providers[0]!, supportedSourceKinds: ["git", "local-build"] }],
      };
      const result = yield* callTool("deploy_project", { branch: "feature" });
      expect(result.isError).toBe(false);
      expect(started).toMatchObject([
        { projectId: PROJECT, threadId, sourceKind: "git", branch: "feature" },
      ]);
      activeOverview = {
        ...overview,
        providers: [{ ...overview.providers[0]!, supportedSourceKinds: ["local-build"] }],
      };
      expect((yield* callTool("deploy_project", { branch: "feature" })).isError).toBe(true);
      scratchState();
      expect((yield* callTool("deploy_project", { branch: "feature" })).isError).toBe(true);
      expect(mapped).toHaveLength(0);
      expect(started).toHaveLength(1);
    }).pipe(Effect.ensuring(resetScratch)),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("auto-maps a No project thread to its own app named from the thread title and id", () =>
  Effect.scoped(
    Effect.gen(function* () {
      runtimeMode = "full-access";
      threadTitle = "Fix login page";
      scratchState();
      const result = yield* callTool("deploy_project", {
        projectId: SCRATCH_PROJECT,
        storage: ["/data"],
      });
      expect(started.at(-1)?.storage).toEqual(["/data"]);
      expect(result.isError).toBe(false);
      const mapping = mapped.at(-1)?.mapping;
      expect(mapping).toMatchObject({
        accountId: "server-1",
        targetKind: "docker-app",
        defaultEnvironment: "production",
      });
      expect(mapping?.targetId).toMatch(/^fix-login-page-[a-z0-9]{1,8}$/);
      expect(mapping?.targetId).not.toBe("scratch");
      expect(mapping?.targetName).toBe(mapping?.targetId);
      expect(started.at(-1)).toMatchObject({
        projectId: SCRATCH_PROJECT,
        accountId: "server-1",
        threadId,
      });

      const before = mapped.length;
      const again = yield* callTool("deploy_project", {
        projectId: SCRATCH_PROJECT,
        appName: mapping?.targetId,
      });
      expect(again.isError).toBe(false);
      expect(mapped).toHaveLength(before);
      expect(started.at(-1)).toMatchObject({ appName: mapping?.targetId });
      expect(started.at(-1)).toMatchObject({ projectId: SCRATCH_PROJECT, threadId });
    }).pipe(Effect.ensuring(resetScratch)),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("does not reuse or overwrite an old shared scratch mapping", () =>
  Effect.scoped(
    Effect.gen(function* () {
      runtimeMode = "full-access";
      threadTitle = "Landing page";
      const oldMapping = {
        projectId: SCRATCH_PROJECT,
        accountId: "server-1",
        targetKind: "docker-app" as const,
        targetId: "scratch",
        targetName: "scratch",
        defaultEnvironment: "production" as const,
      };
      scratchState({ mappings: { [SCRATCH_PROJECT]: oldMapping } });

      const status = yield* callTool("deploy_status", { projectId: SCRATCH_PROJECT });
      expect(status.isError).toBe(false);
      expect(status.structuredContent).toMatchObject({
        target: null,
      });

      const deploy = yield* callTool("deploy_project", { projectId: SCRATCH_PROJECT });
      expect(deploy.isError).toBe(false);
      expect(mapped).toHaveLength(0);
      expect(activeOverview.mappings[SCRATCH_PROJECT]).toEqual(oldMapping);
      expect(started.at(-1)).toMatchObject({
        projectId: SCRATCH_PROJECT,
        accountId: "server-1",
        threadId,
      });
    }).pipe(Effect.ensuring(resetScratch)),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("scopes deploy status, domains, logs and rollback to the calling No project thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      runtimeMode = "full-access";
      threadTitle = "My thread";
      scratchState({
        mappings: {
          [SCRATCH_PROJECT]: {
            projectId: SCRATCH_PROJECT,
            accountId: "server-1",
            targetKind: "docker-app",
            targetId: "scratch",
            targetName: "scratch",
            defaultEnvironment: "production",
          },
        },
        deployments: [
          deployRecord({
            deploymentId: "dpl_other",
            threadId: OTHER_THREAD,
            targetName: "other-thread-a1b2c3d4",
          }),
          deployRecord({
            deploymentId: "dpl_mine",
            threadId,
            targetName: "my-thread-a1b2c3d4",
          }),
        ],
      });

      const status = yield* callTool("deploy_status", { projectId: SCRATCH_PROJECT });
      expect(status.isError).toBe(false);
      expect(status.structuredContent).toMatchObject({
        target: { targetName: "my-thread-a1b2c3d4" },
        deployments: [{ deploymentId: "dpl_mine" }],
      });
      expect(
        (status.structuredContent as { deployments: ReadonlyArray<DeployRecord> }).deployments,
      ).toHaveLength(1);

      const domains = yield* callTool("deploy_domains", {});
      expect(domains.isError).toBe(false);
      expect(domains.structuredContent).toMatchObject({
        domains: [
          { settingsUrl: "https://p0s.example.com/#/apps/my-thread-a1b2c3d4/settings" },
          { verified: false },
        ],
        next: expect.stringMatching(/Custom domains.*request_user_input.*cname\.example\.org/),
      });
      expect((yield* callTool("deploy_domains", { projectId: PROJECT })).isError).toBe(true);
      const ownLogs = yield* callTool("deploy_logs", { projectId: SCRATCH_PROJECT });
      expect(ownLogs.isError).toBe(false);
      expect(ownLogs.structuredContent).toMatchObject({ deploymentId: "dpl_mine" });

      const otherLogs = yield* callTool("deploy_logs", {
        projectId: SCRATCH_PROJECT,
        deploymentId: "dpl_other",
      });
      expect(otherLogs.isError).toBe(true);

      const otherRollback = yield* callTool("deploy_rollback", {
        projectId: SCRATCH_PROJECT,
        deploymentId: "dpl_other",
      });
      expect(otherRollback.isError).toBe(true);
      expect(rolledBack).toHaveLength(0);

      const ownRollback = yield* callTool("deploy_rollback", {
        projectId: SCRATCH_PROJECT,
        deploymentId: "dpl_mine",
      });
      expect(ownRollback.isError).toBe(false);
      expect(rolledBack.at(-1)).toMatchObject({
        projectId: SCRATCH_PROJECT,
        threadId,
        deploymentId: "dpl_mine",
      });
    }).pipe(Effect.ensuring(resetScratch)),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("any thread checks its project's domains, and only Full access changes them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* resetScratch;
      runtimeMode = "auto-accept-edits";
      const checked = yield* callTool("deploy_domains", { projectId: PROJECT });
      expect(checked.structuredContent).toMatchObject({
        domains: [
          { kind: "generated" },
          { name: "shop.my.test", verified: false, message: "Add a CNAME." },
        ],
      });
      const add = { projectId: PROJECT, action: "add", domain: "shop.my.test" };
      expect((yield* callTool("deploy_change_domain", add)).isError).toBe(true);
      expect(domainChanges).toEqual([]);

      runtimeMode = "full-access";
      const other = yield* callTool("deploy_change_domain", { ...add, projectId: "project:other" });
      expect(other.isError).toBe(true);
      scratchState();
      expect(
        (yield* callTool("deploy_change_domain", { action: add.action, domain: add.domain }))
          .isError,
      ).toBe(false);
      expect(domainChanges).toEqual([
        { projectId: SCRATCH_PROJECT, threadId, change: { action: "add", domain: "shop.my.test" } },
      ]);
    }).pipe(Effect.ensuring(resetScratch)),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("only Full access can add a folder without waiting for approval", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* resetScratch;
      activeOverview = {
        ...overview,
        accounts: [scratchAccount],
        providers: [p0serverProvider],
        mappings: {
          [PROJECT]: {
            projectId: PROJECT,
            accountId: scratchAccount.id,
            targetKind: "docker-app",
            targetId: "my-shop",
            targetName: "My Shop",
            defaultEnvironment: "production",
          },
        },
      };
      const args = { app: "my-shop", path: "/data" };
      runtimeMode = "auto-accept-edits";
      expect((yield* callTool("deploy_add_storage", args)).structuredContent).toMatchObject({
        ...args,
        status: "pending",
        approvalId: "ask",
      });
      runtimeMode = "full-access";
      expect(
        (yield* callTool("deploy_add_storage", args, {
          ...invocation(["orchestration"]),
          runtimeModeCeiling: "auto",
        })).structuredContent,
      ).toMatchObject({ status: "pending" });
      expect((yield* callTool("deploy_add_storage", args, invocation([]))).isError).toBe(true);
      expect(storageChanges).toEqual([]);
      expect((yield* callTool("deploy_status", {})).structuredContent).toMatchObject({
        target: { targetName: args.app },
      });
      const result = yield* callTool("deploy_add_storage", args);
      expect(result.structuredContent).toEqual({ app: args.app, storage: ["/uploads", "/data"] });
      expect(storageChanges).toEqual([
        { projectId: PROJECT, threadId, ...args, requireApproval: false },
      ]);
      expect(started).toHaveLength(0);
    }).pipe(Effect.ensuring(resetScratch)),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("deploy_ports takes the thread and grant eligibility from the live caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const local = invocation(["orchestration"]);
      const request = (
        scope: McpInvocationContext.McpInvocationScope,
        hostPort = 1883,
        extra: Record<string, unknown> = {},
      ) =>
        server
          .callTool({
            name: "deploy_ports",
            arguments: {
              change: { action: "open", hostPort },
              ...extra,
            },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      portCalls.length = 0;
      runtimeMode = "auto";
      expect((yield* request(local)).isError).toBe(false);
      runtimeMode = "full-access";
      expect(
        (yield* request({ ...local, thread: { ...local.thread, subagent: true } })).isError,
      ).toBe(false);
      expect((yield* request({ ...local, runtimeModeCeiling: "auto" })).isError).toBe(false);
      expect((yield* request(invocation([]))).isError).toBe(false);
      expect((yield* request(local)).isError).toBe(false);
      for (const rejected of [
        request(local, 0),
        request(local, 1883, { allowGrant: true }),
        request({ ...local, thread: undefined }),
      ]) {
        expect(
          yield* rejected.pipe(
            Effect.match({ onFailure: () => true, onSuccess: (result) => result.isError }),
          ),
        ).toBe(true);
      }
      expect(portCalls.map((input) => input.allowGrant)).toEqual([
        false,
        false,
        false,
        false,
        true,
      ]);
      expect(
        portCalls.every((input) => input.projectId === PROJECT && input.threadId === threadId),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(layerTest)),
);
