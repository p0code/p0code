// @effect-diagnostics nodeBuiltinImport:off -- Symlink containment tests create real temp directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  AccountProfileId,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type DeployAccountRef,
  type DeployMappingTarget,
  type ManagedPolicySummary,
  type PluginManifest,
  ProjectId,
  ProviderDriverKind,
  type ProviderInteractionMode,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  checkDeployProvider,
  defineDeployProvider,
  PluginContext,
  PluginError,
  type PluginServices,
  type StartedDeployProvider,
} from "@t3tools/plugin-api";
import { createDokployDeployProvider } from "@t3tools/deploy-dokploy";
import { VERCEL_PROVIDER_INFO } from "@t3tools/deploy-vercel";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { layer as providerRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  BundledPlugins,
  layer as pluginHostLayer,
  PluginHost,
  PluginHostBindings,
} from "../plugins/PluginHost.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type BuiltinDeployProvider,
  BuiltinDeployProviders,
  builtinSecretName,
  layer as builtinsLayer,
  legacyPluginSecretName,
} from "./BuiltinDeployProviders.ts";
import {
  DeployService,
  DeployWorkspace,
  layer as deployLayer,
  redact,
  threadAppName,
} from "./DeployService.ts";
import * as DeployStore from "./DeployStore.ts";
import { DockerDeploy } from "./docker/DockerDeploy.ts";
import { makeDockerPlugin } from "./docker/provider.ts";
import { P0DEPLOY_PROVIDER_INFO } from "./p0deploy/provider.ts";
import { P0SERVER_PROVIDER_INFO } from "./p0server/provider.ts";
import { AGENT_PUBLISH_PROVIDERS } from "./agentPublish/availability.ts";
import { agentPublishInfo, makeAgentPublishProvider } from "./agentPublish/provider.ts";

const TOKEN = "tok-SECRET-4242";

it.effect("Dokploy deploy metadata works with the host secret-store key restrictions", () =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(root, "index.html"), "test");
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify(
              request.url.endsWith("application.dropDeployment")
                ? true
                : request.url.endsWith("application.one")
                  ? { applicationId: "app", domains: [] }
                  : [],
            ),
            { headers: { "content-type": "application/json" } },
          ),
        ),
      ),
    );
    const provider = yield* createDokployDeployProvider({
      storage: {
        get: (key) =>
          secrets.get(`plugin-dokploy-${key}`).pipe(
            Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
            Effect.mapError(() => new PluginError({ message: "Host storage read failed." })),
          ),
        set: (key, value) =>
          secrets
            .set(`plugin-dokploy-${key}`, new TextEncoder().encode(value))
            .pipe(
              Effect.mapError(() => new PluginError({ message: "Host storage write failed." })),
            ),
        remove: (key) =>
          secrets
            .remove(`plugin-dokploy-${key}`)
            .pipe(
              Effect.mapError(() => new PluginError({ message: "Host storage removal failed." })),
            ),
      },
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    const account = { accountId: "host-storage-proof", teamId: "https://dokploy.example.test" };
    yield* provider.link({ account, token: TOKEN });
    const deployed = yield* provider.deploy({
      account,
      target: { kind: "docker-app", id: "app" },
      source: { kind: "local-build", projectRoot: root },
      environment: "production",
    });
    assert.equal(
      (yield* provider.deploymentStatus({ account, deploymentId: deployed.deploymentId })).state,
      "queued",
    );
    yield* provider.unlink(account);
    assert.equal((yield* provider.status(account)).state, "unlinked");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "dokploy-host-storage-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
const manifest = (id: string, capabilities: PluginManifest["capabilities"]): PluginManifest => ({
  id,
  name: `${id} plugin`,
  description: "Test deploy provider.",
  version: "1.0.0",
  unofficial: false,
  externalServices: ["api.example.test"],
  capabilities,
  httpRoutes: [],
});

/** Every call the fake provider received, newest last. */
const calls: Array<{ readonly call: string; readonly input: unknown }> = [];
const lastCall = (call: string) => calls.filter((entry) => entry.call === call).at(-1)?.input;

/**
 * Stands in for a Vercel-like plugin with several accounts: each account's token lives only in
 * the plugin's own storage, under that account's id. A token containing `noscope` links with a
 * warning; storing `expired:<id>` makes that one account report expired.
 */
const fakeProvider = defineDeployProvider({
  manifest: manifest("fake-deploy", ["deploy:provider", "network:outbound"]),
  provider: {
    id: "fake",
    label: "Fake Cloud",
    icon: "cloud",
    supportedOperations: ["link", "status"],
    supportedSourceKinds: ["local-build"],
    supportedTargetKinds: ["pages", "worker"],
    link: {
      accountIdLabel: "Server URL",
      accountIdPlaceholder: "https://example.test",
      tokenLabel: "API key",
      hint: "Use a server key.",
    },
  },
  start: Effect.gen(function* () {
    const { storage } = yield* PluginContext;
    const tokenKey = (account: DeployAccountRef) => `token:${account.accountId}`;
    const record = <A>(call: string, input: unknown, value: A) => {
      calls.push({ call, input });
      return value;
    };
    const scopeWarning = [{ code: "scope", message: "Token lacks the domains scope." }];
    return {
      deploy: {
        link: ({ account, token }) => {
          if (token === undefined) {
            return Effect.succeed({
              _tag: "pending" as const,
              authorizeUrl: "https://example.test/oauth",
            });
          }
          if (!token.startsWith("tok-")) {
            return Effect.fail(new PluginError({ message: `Token ${token} was rejected.` }));
          }
          return Effect.gen(function* () {
            // Re-signing in an account that already holds a token can stall or fail.
            if (Option.isSome(yield* storage.get(tokenKey(account)))) {
              if (token.includes("refresh-pending")) {
                return { _tag: "pending" as const, authorizeUrl: "https://example.test/oauth" };
              }
              if (token.includes("refresh-failed")) {
                return yield* new PluginError({ message: "Could not renew this sign-in." });
              }
            }
            yield* storage.set(tokenKey(account), token);
            yield* storage.remove(`expired:${account.accountId}`);
            return {
              _tag: "linked" as const,
              accountLabel: `team-${account.teamId ?? "personal"}`,
              ...(token.endsWith("-canonical")
                ? { teamId: "team_normalized" }
                : account.teamId === undefined
                  ? { teamId: "team_found" }
                  : {}),
              ...(token.includes("noscope") ? { warnings: scopeWarning } : {}),
            };
          });
        },
        unlink: (account) => storage.remove(tokenKey(account)),
        status: (account) =>
          Effect.gen(function* () {
            calls.push({ call: "status", input: account });
            const token = yield* storage.get(tokenKey(account));
            if (Option.isNone(token)) {
              return { state: "unlinked" as const, accountLabel: null, message: null };
            }
            if (Option.isSome(yield* storage.get(`expired:${account.accountId}`))) {
              return {
                state: "expired" as const,
                accountLabel: "acme",
                message: "Sign in again.",
                ...(token.value.includes("-identity") ? { identity: "fixture-user" } : {}),
              };
            }
            return {
              state: "linked" as const,
              accountLabel: `team-${account.teamId ?? "personal"}`,
              ...(token.value.includes("-identity") ? { identity: "fixture-user" } : {}),
              message: null,
              ...(token.value.includes("noscope") ? { warnings: scopeWarning } : {}),
            };
          }),
        listProjects: (account) =>
          Effect.succeed(
            record("listProjects", account, [
              { id: "web", name: "acme-web", kind: "pages" as const, url: "https://acme.app" },
              { id: "api", name: "acme-api", kind: "worker" as const },
            ]),
          ),
        deploy: (input) =>
          Effect.sync(() =>
            record("deploy", input, {
              deploymentId: `dpl_${calls.filter((entry) => entry.call === "deploy").length + 1}`,
              url: "https://preview.acme.app",
            }),
          ),
        deploymentStatus: ({ deploymentId }) =>
          Effect.succeed({ deploymentId, state: "ready" as const, url: "https://acme.app" }),
        logs: ({ deploymentId }) => Stream.fromIterable([`building ${deploymentId}`, "done"]),
        rollback: (input) =>
          Effect.succeed(
            record("rollback", input, { deploymentId: input.deploymentId ?? "dpl_previous" }),
          ),
        listDomains: (input) =>
          Effect.succeed(record("listDomains", input, [{ name: "acme.app", verified: true }])),
        setEnv: (input) => Effect.sync(() => record("setEnv", input, undefined)),
      },
    };
  }),
});

/** Declares the capability but never got turned on: listed, not runnable. */
const offProvider = defineDeployProvider({
  manifest: manifest("off-deploy", ["deploy:provider"]),
  provider: { id: "off", label: "Off Cloud" },
  start: Effect.fail(new PluginError({ message: "unused" })),
});

/** Returns data outside the contract; the boundary check must catch it. */
const liarProvider = defineDeployProvider({
  manifest: manifest("liar-deploy", ["deploy:provider"]),
  provider: { id: "liar", label: "Liar Cloud" },
  start: Effect.succeed({
    deploy: {
      ...offStub(),
      // No `kind`: a provider cannot leave the host guessing a target's kind.
      listProjects: () => Effect.succeed([{ id: "web", name: "x" }] as never),
    },
  }),
});

/** A deploy provider whose manifest forgot the capability never starts. */
const undeclaredProvider = defineDeployProvider({
  manifest: manifest("undeclared-deploy", []),
  provider: { id: "undeclared", label: "Undeclared" },
  start: Effect.succeed({ deploy: offStub() }),
});

function offStub() {
  const no = Effect.fail(new PluginError({ message: "no" }));
  return {
    link: () => Effect.succeed({ _tag: "linked" as const, accountLabel: "liar" }),
    unlink: () => no,
    status: () => Effect.succeed({ state: "unlinked" as const, accountLabel: null, message: null }),
    listProjects: () => Effect.succeed([]),
    deploy: () => no,
    deploymentStatus: () => no,
    logs: () => Stream.fail(new PluginError({ message: "no" })),
    rollback: () => no,
    listDomains: () => Effect.succeed([]),
    setEnv: () => no,
  };
}

const unusedContext = Effect.fail(new PluginError({ message: "unused" }));
const storageByPlugin = new Map<string, Map<string, string>>();

const layerBindings = Layer.effect(
  PluginHostBindings,
  Effect.gen(function* () {
    const platform = yield* Effect.context<Exclude<PluginServices, PluginContext>>();
    return PluginHostBindings.of({
      platform,
      revokeIssued: () => Effect.void,
      migrateLegacyData: () => Effect.void,
      contextFor: (pluginManifest, reportStatus) => {
        const store = storageByPlugin.get(pluginManifest.id) ?? new Map<string, string>();
        storageByPlugin.set(pluginManifest.id, store);
        return Effect.succeed(
          PluginContext.of({
            pluginId: pluginManifest.id,
            dataDir: "/nonexistent",
            storage: {
              get: (key) => Effect.sync(() => Option.fromNullishOr(store.get(key))),
              set: (key, value) => Effect.sync(() => void store.set(key, value)),
              remove: (key) => Effect.sync(() => void store.delete(key)),
            },
            reportStatus,
            environment: {
              environmentId: Effect.die("unused"),
              descriptor: Effect.die("unused"),
              localOrigin: unusedContext,
            },
            deviceAccess: { issueCredential: () => unusedContext, revokeAll: Effect.void },
            agentActivity: {
              changes: Stream.empty,
              read: () => Effect.succeed(null),
              activeThreadIds: Effect.succeed([]),
            },
            dataBackup: {
              snapshot: unusedContext,
              stageRestore: () => unusedContext,
              pendingRestore: unusedContext,
              cancelRestore: unusedContext,
            },
            usage: { dailyTotals: () => unusedContext },
          }),
        );
      },
    });
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      FetchHttpClient.layer,
      Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({ spawn: () => Effect.die("") }),
      ),
    ),
  ),
);

const FULL = ThreadId.make("thread-full");
const ASKING = ThreadId.make("thread-ask");
const WORKTREE = ThreadId.make("thread-worktree");
const PROJECT = ProjectId.make("project-1");
const OTHER_PROJECT = ProjectId.make("project-2");
const SCRATCH_PROJECT = ProjectId.make("project-scratch");
const SCRATCH_A = ThreadId.make("thread-scratch-a1b2c3d4");
const SCRATCH_B = ThreadId.make("thread-scratch-e5f6a7b8");
const SCRATCH_C = ThreadId.make("thread-scratch-c9d0e1f2");
const SCRATCH_ROOT = "/home/me/.p0code/scratch";
const ROOT = "/work/acme";
const WORK = AccountProfileId.make("work");
const HOME = AccountProfileId.make("home");

const projectRoots: Record<string, string> = {};
const p0deployCalls: Array<unknown> = [];
const p0deployRollbacks: Array<{ readonly providerConfigHash?: string }> = [];
const fakeP0Deploy: StartedDeployProvider = {
  descriptor: { id: "p0deploy", label: "Remote server (SSH)" },
  link: () => Effect.succeed({ _tag: "linked", accountLabel: "SSH servers" }),
  unlink: () => Effect.void,
  status: () => Effect.succeed({ state: "linked", accountLabel: "SSH servers", message: null }),
  listProjects: () =>
    Effect.succeed([{ id: "config", name: "Servers in p0deploy.json", kind: "docker-app" }]),
  deploy: (input) => {
    p0deployCalls.push(input);
    return Effect.succeed({ deploymentId: `${input.source.directory}|web:1` });
  },
  deploymentStatus: (input) => Effect.succeed({ deploymentId: input.deploymentId, state: "ready" }),
  logs: () => Stream.empty,
  rollback: (input) => {
    p0deployRollbacks.push(input);
    return Effect.succeed({ deploymentId: "ssh:previous" });
  },
  listDomains: () => Effect.succeed([]),
  setEnv: () => Effect.void,
};
const p0deployBuiltin: BuiltinDeployProvider = {
  info: P0DEPLOY_PROVIDER_INFO,
  provider: fakeP0Deploy,
  singleAccount: true,
};

const threads: Record<
  string,
  {
    runtimeMode: RuntimeMode;
    interactionMode?: ProviderInteractionMode;
    worktreePath: string | null;
    projectId?: ProjectId;
    title?: string;
  }
> = {
  [FULL]: { runtimeMode: "full-access", worktreePath: null, title: "Full access" },
  [ThreadId.make("thread-planning")]: {
    runtimeMode: "full-access",
    interactionMode: "plan",
    worktreePath: null,
    title: "Planning",
  },
  [ASKING]: { runtimeMode: "auto-accept-edits", worktreePath: null, title: "Asking" },
  [WORKTREE]: {
    runtimeMode: "full-access",
    worktreePath: "/work/acme-wt/feature",
    title: "Worktree",
  },
  [SCRATCH_A]: {
    runtimeMode: "full-access",
    worktreePath: `${SCRATCH_ROOT}/2026-12-22-fix-login-bug-a1b2c3d4`,
    projectId: SCRATCH_PROJECT,
    title: "Fix login bug",
  },
  [SCRATCH_B]: {
    runtimeMode: "full-access",
    worktreePath: `${SCRATCH_ROOT}/2026-12-22-fix-login-bug-e5f6a7b8`,
    projectId: SCRATCH_PROJECT,
    title: "Fix login bug",
  },
  [SCRATCH_C]: {
    runtimeMode: "full-access",
    worktreePath: `${SCRATCH_ROOT}/2026-12-22-fix-login-bug-c9d0e1f2`,
    projectId: SCRATCH_PROJECT,
    title: "Fix login bug",
  },
};

const layerWorkspace = Layer.succeed(
  DeployWorkspace,
  DeployWorkspace.of({
    thread: (threadId) => {
      const thread = threads[threadId];
      return Effect.succeed(
        thread === undefined ? null : { ...thread, projectId: thread.projectId ?? PROJECT },
      );
    },
    projectRoot: (projectId) =>
      Effect.succeed(
        projectRoots[projectId] ??
          (projectId === PROJECT
            ? ROOT
            : projectId === OTHER_PROJECT
              ? "/work/two"
              : projectId === SCRATCH_PROJECT
                ? SCRATCH_ROOT
                : null),
      ),
    isScratchProject: (projectId) => Effect.succeed(projectId === SCRATCH_PROJECT),
  }),
);

const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));

const layerForBundled = (
  bundled: Layer.Layer<BundledPlugins>,
  builtins: Layer.Layer<BuiltinDeployProviders> = Layer.succeed(BuiltinDeployProviders, []),
  managedPolicy?: ManagedPolicySummary,
) =>
  deployLayer.pipe(
    Layer.provideMerge(builtins),
    Layer.provideMerge(DeployStore.layer),
    Layer.provideMerge(pluginHostLayer.pipe(Layer.provide(bundled), Layer.provide(layerBindings))),
    Layer.provideMerge(layerWorkspace),
    Layer.provideMerge(layerDb),
    Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
    Layer.provideMerge(
      ServerSettings.ServerSettingsService.layerTest(
        {
          accountProfiles: [
            { id: WORK, name: "Work" },
            { id: HOME, name: "Home" },
          ],
        },
        managedPolicy,
      ),
    ),
  );

const layerFor = (
  plugins: ReadonlyArray<typeof fakeProvider>,
  builtins?: Layer.Layer<BuiltinDeployProviders>,
  managedPolicy?: ManagedPolicySummary,
) =>
  layerForBundled(
    Layer.succeed(BundledPlugins, BundledPlugins.of({ plugins, failures: [] })),
    builtins,
    managedPolicy,
  );

const failureOf = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.message, onSuccess: () => "succeeded" }));
const reasonOf = <A, R>(effect: Effect.Effect<A, { readonly reason: string }, R>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "succeeded" }));

const enable = Effect.gen(function* () {
  yield* (yield* PluginHost).setEnabled({ pluginId: "fake-deploy", enabled: true });
  return yield* DeployService;
});

const linkAccount = (input: { label?: string; teamId?: string; token?: string } = {}) =>
  Effect.gen(function* () {
    const deploy = yield* enable;
    return yield* deploy.link({ pluginId: "fake-deploy", token: TOKEN, ...input });
  });

const target = (accountId: string, overrides: Partial<DeployMappingTarget> = {}) => ({
  accountId,
  targetKind: "pages" as const,
  targetId: "web",
  targetName: "acme-web",
  defaultEnvironment: "preview" as const,
  ...overrides,
});

const setActiveProfile = (id: AccountProfileId | null) =>
  Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
    settings.updateSettings({ activeAccountProfileId: id }),
  );

describe("DeployService", () => {
  it.layer(layerFor([]))((it) => {
    it.effect("lists no providers when no plugin declares deploy:provider", () =>
      Effect.gen(function* () {
        const overview = yield* (yield* DeployService).overview;
        assert.deepStrictEqual(overview.providers, []);
        assert.deepStrictEqual(overview.accounts, []);
        assert.deepStrictEqual(overview.deployments, []);
      }),
    );
  });

  it.layer(layerFor([]))((it) => {
    it.effect("knows which requests reach Docker, so they can ask for its scope", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const store = yield* DeployStore.DeployStore;
        yield* store.insertAccount({
          id: "docker-account",
          pluginId: "docker",
          label: null,
          teamId: null,
          profileIds: [],
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        assert.isTrue(yield* deploy.usesDocker({ accountId: "docker-account" }));
        assert.isFalse(yield* deploy.usesDocker({ accountId: "someone-else" }));
        assert.isFalse(yield* deploy.usesDocker({ projectId: PROJECT }));
        yield* store.setMapping({
          projectId: PROJECT,
          ...target("docker-account", { targetKind: "pages" }),
        });
        assert.isTrue(yield* deploy.usesDocker({ projectId: PROJECT }));
      }),
    );
  });

  it.layer(layerFor([fakeProvider, offProvider]))((it) => {
    it.effect("carries plugin-supplied link fields and supported operations to clients", () =>
      Effect.gen(function* () {
        const deploy = yield* enable;
        const summary = (yield* deploy.overview).providers.find(
          (provider) => provider.pluginId === "fake-deploy",
        );
        assert.deepStrictEqual(summary?.link, {
          accountIdLabel: "Server URL",
          accountIdPlaceholder: "https://example.test",
          tokenLabel: "API key",
          hint: "Use a server key.",
        });
        assert.deepStrictEqual(summary?.supportedSourceKinds, ["local-build"]);
        assert.deepStrictEqual(summary?.supportedTargetKinds, ["pages", "worker"]);
        assert.deepStrictEqual(summary?.supportedOperations, ["link", "status"]);
        const invalid = checkDeployProvider(
          { id: "invalid", label: "Invalid", supportedOperations: ["invalid" as never] },
          offStub(),
        );
        assert.deepStrictEqual(invalid.descriptor.supportedOperations, []);
      }),
    );
    it.effect("links several named accounts of one provider, each expiring on its own", () =>
      Effect.gen(function* () {
        const personal = yield* linkAccount({ label: "Personal" });
        const business = yield* linkAccount({ label: "Business-A", teamId: "team_a" });
        const deploy = yield* DeployService;
        assert.notStrictEqual(personal.accountId, business.accountId);
        assert.deepStrictEqual(business.result, { _tag: "linked", accountLabel: "team-team_a" });

        const listed = (yield* deploy.overview).accounts;
        const byId = (id: string) => listed.find((account) => account.id === id);
        assert.strictEqual(byId(personal.accountId)?.label, "Personal");
        // The provider named the team the personal token belongs to; the host keeps it.
        assert.strictEqual(byId(personal.accountId)?.teamId, "team_found");
        assert.strictEqual(byId(business.accountId)?.teamId, "team_a");
        assert.strictEqual(byId(business.accountId)?.status.accountLabel, "team-team_a");
        assert.strictEqual(byId(business.accountId)?.pluginId, "fake-deploy");

        // Credentials sit in the plugin's storage under each account's id, never in settings.
        const store = storageByPlugin.get("fake-deploy");
        assert.strictEqual(store?.get(`token:${personal.accountId}`), TOKEN);
        assert.strictEqual(store?.get(`token:${business.accountId}`), TOKEN);

        store?.set(`expired:${business.accountId}`, "1");
        const states = (yield* deploy.overview).accounts.map((account) => [
          account.id,
          account.status.state,
        ]);
        assert.deepInclude(states, [business.accountId, "expired"]);
        assert.deepInclude(states, [personal.accountId, "linked"]);

        // Relinking names the account, so the other one is untouched.
        const relinked = yield* deploy.link({
          pluginId: "fake-deploy",
          accountId: business.accountId,
          token: TOKEN,
        });
        assert.strictEqual(relinked.accountId, business.accountId);
        assert.strictEqual(
          (yield* deploy.overview).accounts.find((a) => a.id === business.accountId)?.status.state,
          "linked",
        );

        yield* deploy.unlink(personal.accountId);
        const after = (yield* deploy.overview).accounts.map((account) => account.id);
        assert.notInclude(after, personal.accountId);
        assert.include(after, business.accountId);
        assert.isUndefined(store?.get(`token:${personal.accountId}`));
        assert.strictEqual(
          yield* reasonOf(deploy.listProjects(personal.accountId)),
          "unknown-account",
        );
      }),
    );

    it.effect(
      "changes relink metadata only after validation and prefers the normalized provider scope",
      () =>
        Effect.gen(function* () {
          const linked = yield* linkAccount({ label: "Original", teamId: "original-team" });
          const deploy = yield* DeployService;
          yield* deploy.mapProject({ projectId: PROJECT, mapping: target(linked.accountId) });
          const before = (yield* deploy.overview).accounts.find(
            (item) => item.id === linked.accountId,
          );
          const failed = yield* deploy
            .link({
              pluginId: "fake-deploy",
              accountId: linked.accountId,
              teamId: "invalid-origin",
              label: "Changed",
              token: "bad-token",
            })
            .pipe(Effect.result);
          assert.equal(failed._tag, "Failure");
          assert.deepEqual(
            (yield* deploy.overview).accounts.find((item) => item.id === linked.accountId),
            before,
          );
          yield* deploy.link({
            pluginId: "fake-deploy",
            accountId: linked.accountId,
            teamId: "raw-team",
            token: `${TOKEN}-canonical`,
          });
          assert.equal(
            (yield* deploy.overview).accounts.find((item) => item.id === linked.accountId)?.teamId,
            "team_normalized",
          );
          assert.equal((yield* deploy.overview).mappings[PROJECT]?.accountId, linked.accountId);
          yield* deploy.unlink(linked.accountId);
        }),
    );

    it.effect(
      "refreshes the same identity and team without replacing its mappings or other accounts",
      () =>
        Effect.gen(function* () {
          const first = yield* linkAccount({
            teamId: "team_refresh",
            label: "Keep my name",
            token: TOKEN + "-identity",
          });
          const other = yield* linkAccount({ teamId: "team_other" });
          const deploy = yield* DeployService;
          yield* deploy.mapProject({ projectId: PROJECT, mapping: target(first.accountId) });
          yield* deploy.start({
            projectId: PROJECT,
            accountId: first.accountId,
            sourceKind: "git",
          });
          storageByPlugin.get("fake-deploy")?.set(`expired:${first.accountId}`, "1");
          yield* deploy.updateAccount({ accountId: first.accountId, enabled: false });
          const refreshed = yield* linkAccount({
            teamId: "team_refresh",
            token: TOKEN + "-identity-new",
          });
          assert.strictEqual(refreshed.accountId, first.accountId);
          assert.isTrue(refreshed.existing);
          assert.notStrictEqual(
            (yield* deploy.overview).accounts.find((a) => a.id === first.accountId)?.enabled,
            false,
          );
          const concurrent = yield* Effect.all(
            [
              linkAccount({ teamId: "team_refresh", token: TOKEN + "-identity-new" }),
              linkAccount({ teamId: "team_refresh", token: TOKEN + "-identity-new" }),
            ],
            { concurrency: "unbounded" },
          );
          assert.isTrue(
            concurrent.every((result) => result.accountId === first.accountId && result.existing),
          );
          const countBeforeFailures = (yield* deploy.overview).accounts.length;
          for (const suffix of ["refresh-failed", "refresh-pending"]) {
            assert.strictEqual(
              yield* reasonOf(
                deploy.link({
                  pluginId: "fake-deploy",
                  teamId: "team_refresh",
                  token: TOKEN + "-identity-" + suffix,
                }),
              ),
              "provider-failed",
            );
            assert.strictEqual((yield* deploy.overview).accounts.length, countBeforeFailures);
            assert.isFalse(
              [...storageByPlugin.get("fake-deploy")!.values()].some((value) =>
                value.includes(suffix),
              ),
            );
          }
          const overview = yield* deploy.overview;
          assert.strictEqual(
            overview.accounts.filter((a) => a.teamId === "team_refresh").length,
            1,
          );
          assert.strictEqual(
            overview.accounts.find((a) => a.id === first.accountId)?.label,
            "Keep my name",
          );
          assert.strictEqual(overview.mappings[PROJECT]?.accountId, first.accountId);
          assert.isTrue(
            overview.deployments.some((record) => record.accountId === first.accountId),
          );
          assert.strictEqual(
            storageByPlugin.get("fake-deploy")?.get(`token:${first.accountId}`),
            TOKEN + "-identity-new",
          );
          yield* deploy.unlink(other.accountId);
          assert.strictEqual(
            (yield* deploy.overview).mappings[PROJECT]?.accountId,
            first.accountId,
          );
          assert.isTrue(
            (yield* deploy.overview).deployments.some(
              (record) => record.accountId === first.accountId,
            ),
          );
          yield* deploy.unlink(first.accountId);
        }),
    );

    it.effect("removing one of two legacy duplicate accounts leaves the other untouched", () =>
      Effect.gen(function* () {
        const first = yield* linkAccount({
          teamId: "team_dup",
          label: "Original",
          token: TOKEN + "-identity",
        });
        const deploy = yield* DeployService;
        const store = yield* DeployStore.DeployStore;
        // A duplicate linked before same-identity relinking refreshed instead of adding one.
        yield* store.insertAccount({
          id: "acc-duplicate",
          pluginId: "fake-deploy",
          label: "Duplicate",
          teamId: "team_dup",
          profileIds: [],
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        storageByPlugin.get("fake-deploy")?.set(`token:acc-duplicate`, TOKEN + "-identity");
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(first.accountId) });
        yield* deploy.start({
          projectId: PROJECT,
          accountId: first.accountId,
          sourceKind: "git",
        });

        yield* deploy.unlink("acc-duplicate");

        const overview = yield* deploy.overview;
        assert.isUndefined(overview.accounts.find((a) => a.id === "acc-duplicate"));
        assert.strictEqual(
          overview.accounts.find((a) => a.id === first.accountId)?.status.state,
          "linked",
        );
        assert.strictEqual(overview.mappings[PROJECT]?.accountId, first.accountId);
        assert.isTrue(overview.deployments.some((record) => record.accountId === first.accountId));
        assert.strictEqual(
          storageByPlugin.get("fake-deploy")?.get(`token:${first.accountId}`),
          TOKEN + "-identity",
        );
        assert.isUndefined(storageByPlugin.get("fake-deploy")?.get(`token:acc-duplicate`));
        yield* deploy.unlink(first.accountId);
      }),
    );

    it.effect("merges a reconnect onto another account's sign-in instead of duplicating it", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const store = yield* DeployStore.DeployStore;
        const first = yield* linkAccount({
          teamId: "team_first",
          token: TOKEN + "-identity",
        });
        const second = yield* linkAccount({
          teamId: "team_second",
          token: TOKEN + "-identity",
        });
        yield* deploy.mapProject({
          projectId: OTHER_PROJECT,
          mapping: target(second.accountId),
        });
        yield* deploy.start({
          projectId: OTHER_PROJECT,
          accountId: second.accountId,
          sourceKind: "git",
        });
        const held = yield* deploy.start({
          projectId: OTHER_PROJECT,
          accountId: second.accountId,
          sourceKind: "git",
          threadId: ASKING,
        });
        assert.strictEqual(held._tag, "approval-required");
        if (held._tag !== "approval-required") return;
        // Credential providers cannot undo the fresh sign-in, so the clicked account merges
        // into the account that already holds this identity, with the new token on it.
        const merged = yield* deploy.link({
          pluginId: "fake-deploy",
          accountId: second.accountId,
          teamId: "team_first",
          token: TOKEN + "-identity-new",
        });
        assert.strictEqual(merged.accountId, first.accountId);
        assert.isTrue(merged.existing);
        assert.isNull(yield* store.getAccount(second.accountId));
        assert.strictEqual(
          storageByPlugin.get("fake-deploy")?.get(`token:${first.accountId}`),
          TOKEN + "-identity-new",
        );
        assert.isUndefined(storageByPlugin.get("fake-deploy")?.get(`token:${second.accountId}`));
        // The clicked account's mapping and history move to the twin instead of vanishing.
        const overview = yield* deploy.overview;
        assert.strictEqual(overview.mappings[OTHER_PROJECT]?.accountId, first.accountId);
        assert.isTrue(
          overview.deployments.some(
            (record) => record.accountId === first.accountId && record.projectId === OTHER_PROJECT,
          ),
        );
        // Its pending approval moved too, request included, and still approves onto the twin.
        assert.strictEqual(
          overview.approvals.find((approval) => approval.id === held.approval.id)?.accountId,
          first.accountId,
        );
        const decided = yield* deploy.decideApproval({
          approvalId: held.approval.id,
          approve: true,
        });
        assert.isTrue(
          typeof (decided as { deploymentId?: string } | null)?.deploymentId === "string",
        );
        yield* deploy.unlink(first.accountId);
      }),
    );

    it.effect("drops a pending approval whose project the twin already deploys", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const first = yield* linkAccount({
          teamId: "team_supersede_first",
          token: TOKEN + "-identity",
        });
        const second = yield* linkAccount({
          teamId: "team_supersede_second",
          token: TOKEN + "-identity",
        });
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(second.accountId) });
        const held = yield* deploy.start({
          projectId: PROJECT,
          accountId: second.accountId,
          sourceKind: "git",
          threadId: ASKING,
        });
        assert.strictEqual(held._tag, "approval-required");
        if (held._tag !== "approval-required") return;
        // The twin takes the project over while the approval is still pending.
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(first.accountId) });
        yield* deploy.link({
          pluginId: "fake-deploy",
          accountId: second.accountId,
          teamId: "team_supersede_first",
          token: TOKEN + "-identity-new",
        });
        const overview = yield* deploy.overview;
        assert.isUndefined(overview.approvals.find((a) => a.id === held.approval.id));
        assert.strictEqual(overview.mappings[PROJECT]?.accountId, first.accountId);
        yield* deploy.unlink(first.accountId);
      }),
    );

    it.effect("keeps a pending rollback working after its account merges into the twin", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const first = yield* linkAccount({
          teamId: "team_rollback_first",
          token: TOKEN + "-identity",
        });
        const second = yield* linkAccount({
          teamId: "team_rollback_second",
          token: TOKEN + "-identity",
        });
        yield* deploy.mapProject({ projectId: OTHER_PROJECT, mapping: target(second.accountId) });
        const started = yield* deploy.start({
          projectId: OTHER_PROJECT,
          accountId: second.accountId,
          sourceKind: "git",
        });
        assert.strictEqual(started._tag, "started");
        if (started._tag !== "started") return;
        const deploymentId = started.deployment.deploymentId;
        assert.include(
          yield* failureOf(
            deploy.rollback({
              projectId: OTHER_PROJECT,
              deploymentId,
              threadId: ASKING,
            }),
          ),
          "waits for approval",
        );
        const held = (yield* deploy.overview).approvals[0];
        assert.ok(held);
        assert.strictEqual(held.operation, "rollback");

        yield* deploy.link({
          pluginId: "fake-deploy",
          accountId: second.accountId,
          teamId: "team_rollback_first",
          token: TOKEN + "-identity-new",
        });
        // The rollback wrapper survives the move, so approving still rolls this deployment back.
        const decided = yield* deploy.decideApproval({ approvalId: held.id, approve: true });
        assert.strictEqual(
          (decided as { deploymentId?: string } | null)?.deploymentId,
          deploymentId,
        );
        assert.deepStrictEqual(
          (lastCall("rollback") as { deploymentId?: string } | undefined)?.deploymentId,
          deploymentId,
        );
        assert.deepStrictEqual((yield* deploy.overview).approvals, []);
        yield* deploy.unlink(first.accountId);
      }),
    );

    it.effect("keeps an existing account when moving its sign-in onto the twin fails", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const first = yield* linkAccount({
          teamId: "team_keep_first",
          token: TOKEN + "-identity",
        });
        const second = yield* linkAccount({
          teamId: "team_keep_second",
          token: TOKEN + "-identity",
        });
        yield* deploy.mapProject({
          projectId: OTHER_PROJECT,
          mapping: target(second.accountId),
        });
        // The clicked account holds no token yet, so its own re-sign-in succeeds; the twin's
        // re-sign-in with the same refresh-failing token is the one that fails.
        storageByPlugin.get("fake-deploy")?.delete(`token:${second.accountId}`);
        assert.strictEqual(
          yield* reasonOf(
            deploy.link({
              pluginId: "fake-deploy",
              accountId: second.accountId,
              teamId: "team_keep_first",
              token: TOKEN + "-identity-refresh-failed",
            }),
          ),
          "provider-failed",
        );
        const overview = yield* deploy.overview;
        assert.isTrue(overview.accounts.some((a) => a.id === second.accountId));
        assert.strictEqual(overview.mappings[OTHER_PROJECT]?.accountId, second.accountId);
        assert.strictEqual(
          overview.accounts.find((a) => a.id === first.accountId)?.status.state,
          "linked",
        );
        yield* deploy.unlink(first.accountId);
        yield* deploy.unlink(second.accountId);
      }),
    );

    it.effect("only re-enables a matching sign-in in a profile that includes the account", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const store = yield* DeployStore.DeployStore;
        const signIn = linkAccount({ teamId: "team_profiles", token: TOKEN + "-identity" });
        yield* setActiveProfile(WORK);
        const { accountId } = yield* signIn;
        yield* deploy.updateAccount({ accountId, enabled: false });
        yield* setActiveProfile(HOME);
        assert.strictEqual((yield* signIn).accountId, accountId);
        const hidden = yield* store.getAccount(accountId);
        assert.isFalse(hidden?.enabled);
        assert.deepStrictEqual(hidden?.profileIds, [WORK]);
        yield* setActiveProfile(WORK);
        assert.strictEqual((yield* signIn).accountId, accountId);
        const visible = yield* store.getAccount(accountId);
        assert.isTrue(visible?.enabled);
        assert.deepStrictEqual(visible?.profileIds, [WORK]);
        yield* deploy.unlink(accountId);
        yield* setActiveProfile(null);
      }),
    );

    it.effect("re-enables a disabled account signed in again directly", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const linked = yield* linkAccount({
          teamId: "team_reenable",
          token: TOKEN + "-identity",
        });
        yield* deploy.updateAccount({ accountId: linked.accountId, enabled: false });
        yield* deploy.link({
          pluginId: "fake-deploy",
          accountId: linked.accountId,
          teamId: "team_reenable",
          token: TOKEN + "-identity-new",
        });
        assert.isTrue(
          (yield* deploy.overview).accounts.find((a) => a.id === linked.accountId)?.enabled,
        );
        yield* deploy.unlink(linked.accountId);
      }),
    );

    it.effect("keeps no new account the provider refused, and starts a pending sign-in", () =>
      Effect.gen(function* () {
        const deploy = yield* enable;
        const before = (yield* deploy.overview).accounts.length;
        assert.strictEqual(
          yield* failureOf(deploy.link({ pluginId: "fake-deploy", token: `bad-${TOKEN}` })),
          "Token [redacted] was rejected.",
        );
        assert.strictEqual((yield* deploy.overview).accounts.length, before);

        const pending = yield* deploy.link({ pluginId: "fake-deploy", label: "OAuth" });
        assert.strictEqual(pending.result._tag, "pending");
        const listed = (yield* deploy.overview).accounts.find((a) => a.id === pending.accountId);
        assert.strictEqual(listed?.status.state, "unlinked");
        yield* deploy.unlink(pending.accountId);
      }),
    );

    it.effect("shows a provider's non-fatal warnings on the account", () =>
      Effect.gen(function* () {
        const linked = yield* linkAccount({ token: `${TOKEN}-noscope` });
        assert.strictEqual(linked.result._tag, "linked");
        if (linked.result._tag !== "linked") return;
        assert.deepStrictEqual(
          linked.result.warnings?.map((w) => w.code),
          ["scope"],
        );
        const account = (yield* (yield* DeployService).overview).accounts.find(
          (a) => a.id === linked.accountId,
        );
        assert.strictEqual(account?.status.state, "linked");
        assert.deepStrictEqual(account?.status.warnings, [
          { code: "scope", message: "Token lacks the domains scope." },
        ]);
      }),
    );

    it.effect("maps a typed target, deploys with the account and default env, reads back", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount({ label: "Mapper", teamId: "team_m" });
        const deploy = yield* DeployService;
        assert.include(
          yield* failureOf(deploy.start({ projectId: PROJECT, accountId, sourceKind: "git" })),
          "Choose a deploy target",
        );
        const projects = yield* deploy.listProjects(accountId);
        assert.deepStrictEqual(
          projects.map((project) => [project.id, project.kind]),
          [
            ["web", "pages"],
            ["api", "worker"],
          ],
        );
        assert.deepStrictEqual(lastCall("listProjects"), { accountId, teamId: "team_m" });

        const mapping = target(accountId, {
          targetKind: "worker",
          targetId: "api",
          targetName: "acme-api",
          defaultEnvironment: "production",
        });
        yield* deploy.mapProject({ projectId: PROJECT, mapping });
        assert.deepStrictEqual((yield* deploy.overview).mappings[PROJECT], {
          projectId: PROJECT,
          ...mapping,
        });

        const started = yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "git",
          branch: "main",
        });
        assert.strictEqual(started._tag, "started");
        if (started._tag !== "started") return;
        assert.deepStrictEqual(lastCall("deploy"), {
          account: { accountId, teamId: "team_m" },
          target: { kind: "worker", id: "api" },
          environment: "production",
          source: {
            kind: "git",
            projectId: PROJECT,
            projectRoot: ROOT,
            projectName: "acme",
            directory: ROOT,
            branch: "main",
          },
        });
        assert.strictEqual(started.deployment.targetKind, "worker");
        assert.strictEqual(started.deployment.environment, "production");
        assert.isNull(started.deployment.threadId);

        const { deploymentId } = started.deployment;
        const status = yield* deploy.status({ accountId, deploymentId });
        assert.strictEqual(status.state, "ready");
        const record = (yield* deploy.overview).deployments.find(
          (entry) => entry.deploymentId === deploymentId,
        );
        assert.strictEqual(record?.state, "ready");
        assert.strictEqual(record?.url, "https://acme.app");

        const lines = yield* Stream.runCollect(deploy.logs({ accountId, deploymentId }));
        assert.deepStrictEqual(lines, [`building ${deploymentId}`, "done"]);
        assert.deepStrictEqual(yield* deploy.rollback({ projectId: PROJECT }), {
          deploymentId: "dpl_previous",
        });
        assert.deepStrictEqual(lastCall("rollback"), {
          account: { accountId, teamId: "team_m" },
          target: { kind: "worker", id: "api" },
        });
        // What the rollback restored is now the project's newest deployment.
        const newest = (yield* deploy.overview).deployments.find(
          (entry) => entry.projectId === PROJECT,
        );
        assert.strictEqual(newest?.deploymentId, "dpl_previous");
        // Recorded as the provider reports it, so a finished rollback is not left Queued.
        assert.strictEqual(newest?.state, "ready");
        assert.deepStrictEqual(yield* deploy.domains(PROJECT), [
          { name: "acme.app", verified: true },
        ]);
        assert.deepStrictEqual(lastCall("listDomains"), {
          account: { accountId, teamId: "team_m" },
          target: { kind: "worker", id: "api" },
          projectId: PROJECT,
          environment: "production",
        });

        // A deploy must name the account the project is mapped to.
        const other = yield* linkAccount({ label: "Other" });
        assert.strictEqual(
          yield* reasonOf(
            deploy.start({ projectId: PROJECT, accountId: other.accountId, sourceKind: "git" }),
          ),
          "account-mismatch",
        );

        yield* deploy.mapProject({ projectId: PROJECT, mapping: null });
        assert.isUndefined((yield* deploy.overview).mappings[PROJECT]);
      }),
    );

    it.effect("passes setEnv's environment, secret flag and removals through", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount();
        const deploy = yield* DeployService;
        yield* deploy.mapProject({ projectId: OTHER_PROJECT, mapping: target(accountId) });
        yield* deploy.setEnv({
          projectId: OTHER_PROJECT,
          environment: "development",
          vars: { API_URL: "http://localhost" },
          secret: true,
          remove: ["OLD_KEY"],
        });
        assert.deepStrictEqual(lastCall("setEnv"), {
          account: { accountId, teamId: "team_found" },
          target: { kind: "pages", id: "web" },
          environment: "development",
          vars: { API_URL: "http://localhost" },
          secret: true,
          remove: ["OLD_KEY"],
        });
        yield* deploy.setEnv({ projectId: OTHER_PROJECT, environment: "preview", vars: {} });
        assert.deepInclude(lastCall("setEnv"), {
          environment: "preview",
          secret: false,
          remove: [],
        });
      }),
    );

    it.effect("resolves the folder from the project root and refuses one outside it", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount();
        const deploy = yield* DeployService;
        yield* deploy.mapProject({
          projectId: PROJECT,
          mapping: target(accountId, { directory: "apps/web" }),
        });
        const sourceOf = () => (lastCall("deploy") as { readonly source: unknown }).source;

        yield* deploy.start({ projectId: PROJECT, accountId, sourceKind: "local-build" });
        assert.deepStrictEqual(sourceOf(), {
          kind: "local-build",
          projectId: PROJECT,
          projectRoot: ROOT,
          projectName: "acme",
          directory: `${ROOT}/apps/web`,
        });
        yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "local-build",
          directory: `${ROOT}/dist`,
        });
        assert.deepInclude(sourceOf(), { directory: `${ROOT}/dist` });

        for (const directory of ["../elsewhere", "/etc", "apps/../../acme-evil"]) {
          assert.strictEqual(
            yield* reasonOf(
              deploy.start({ projectId: PROJECT, accountId, sourceKind: "local-build", directory }),
            ),
            "outside-project",
          );
        }
        yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "local-build",
          directory: "../shared-dist",
          allowOutsideProject: true,
        });
        assert.deepInclude(sourceOf(), { directory: "/work/shared-dist" });

        // A thread's own worktree is the root it deploys from.
        yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "local-build",
          threadId: WORKTREE,
        });
        assert.deepStrictEqual(sourceOf(), {
          kind: "local-build",
          projectId: PROJECT,
          projectRoot: "/work/acme-wt/feature",
          projectName: "acme",
          directory: "/work/acme-wt/feature/apps/web",
        });

        const unknown = ProjectId.make("project-unknown");
        yield* deploy.mapProject({ projectId: unknown, mapping: target(accountId) });
        assert.strictEqual(
          yield* reasonOf(deploy.start({ projectId: unknown, accountId, sourceKind: "git" })),
          "unknown-project",
        );
      }),
    );

    it.effect("refuses a symlinked directory inside projectRoot that resolves outside it", () =>
      Effect.gen(function* () {
        const tmpBase = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-deploy-symlink-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tmpBase, { recursive: true, force: true })),
        );
        const realProject = NodePath.join(tmpBase, "project");
        const outside = NodePath.join(tmpBase, "outside");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(realProject, { recursive: true });
          await NodeFSP.mkdir(outside, { recursive: true });
          await NodeFSP.symlink(outside, NodePath.join(realProject, "dist"));
        });

        const symProjectId = ProjectId.make("project-symlink");
        const customWorkspace = Layer.succeed(
          DeployWorkspace,
          DeployWorkspace.of({
            thread: () => Effect.succeed(null),
            projectRoot: (projectId) =>
              Effect.succeed(projectId === symProjectId ? realProject : null),
          }),
        );
        const scopedDeploy = yield* Layer.build(
          Layer.fresh(deployLayer).pipe(
            Layer.provide(customWorkspace),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(BuiltinDeployProviders, []),
                Layer.succeed(DeployStore.DeployStore, yield* DeployStore.DeployStore),
                Layer.succeed(PluginHost, yield* PluginHost),
                Layer.succeed(
                  ServerSettings.ServerSettingsService,
                  yield* ServerSettings.ServerSettingsService,
                ),
                NodeCrypto.layer,
                NodeServices.layer,
              ),
            ),
          ),
        ).pipe(Effect.map((ctx) => Context.get(ctx, DeployService)));

        const { accountId } = yield* linkAccount();
        yield* scopedDeploy.mapProject({
          projectId: symProjectId,
          mapping: target(accountId, { directory: "dist" }),
        });
        assert.strictEqual(
          yield* reasonOf(
            scopedDeploy.start({
              projectId: symProjectId,
              accountId,
              sourceKind: "local-build",
            }),
          ),
          "outside-project",
        );
        const allowed = yield* scopedDeploy.start({
          projectId: symProjectId,
          accountId,
          sourceKind: "local-build",
          allowOutsideProject: true,
        });
        assert.strictEqual(allowed._tag, "started");
      }).pipe(Effect.scoped),
    );

    it.effect("holds a deploy from a thread below Full access until someone approves it", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount();
        const deploy = yield* DeployService;
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });
        const deploys = () => calls.filter((entry) => entry.call === "deploy").length;
        const before = deploys();

        const full = yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "git",
          threadId: FULL,
        });
        assert.strictEqual(full._tag, "started");
        if (full._tag === "started") assert.strictEqual(full.deployment.threadId, FULL);
        assert.strictEqual(deploys(), before + 1);

        const held: Array<string> = [];
        for (const threadId of [ASKING, ThreadId.make("thread-unknown")]) {
          const result = yield* deploy.start({
            projectId: PROJECT,
            accountId,
            environment: "production",
            sourceKind: "git",
            branch: "feature",
            threadId,
          });
          assert.strictEqual(result._tag, "approval-required");
          if (result._tag !== "approval-required") return;
          assert.strictEqual(result.approval.threadId, threadId);
          assert.strictEqual(result.approval.directory, ROOT);
          assert.strictEqual(result.approval.accountId, accountId);
          held.push(result.approval.id);
        }
        assert.strictEqual(deploys(), before + 1);

        assert.isNull(yield* deploy.decideApproval({ approvalId: held[0]!, approve: false }));
        assert.strictEqual(deploys(), before + 1);
        const record = yield* deploy.decideApproval({ approvalId: held[1]!, approve: true });
        assert.ok(record !== null && "branch" in record);
        assert.strictEqual(record.branch, "feature");
        assert.strictEqual(record.environment, "production");
        assert.strictEqual(deploys(), before + 2);
        assert.deepStrictEqual((yield* deploy.overview).approvals, []);
        assert.include(
          yield* failureOf(deploy.decideApproval({ approvalId: held[1]!, approve: true })),
          "already answered",
        );
      }),
    );

    it.effect("holds deploy and rollback from a full-access thread in Plan mode", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount();
        const deploy = yield* DeployService;
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });
        const started = yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "git",
        });
        assert.strictEqual(started._tag, "started");
        if (started._tag !== "started") return;
        const planning = ThreadId.make("thread-planning");
        const deploys = () => calls.filter((entry) => entry.call === "deploy").length;
        const rollbacks = () => calls.filter((entry) => entry.call === "rollback").length;
        const beforeDeploys = deploys();
        const beforeRollbacks = rollbacks();

        const held = yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "git",
          threadId: planning,
        });
        assert.strictEqual(held._tag, "approval-required");
        assert.strictEqual(deploys(), beforeDeploys);

        assert.include(
          yield* failureOf(
            deploy.rollback({
              projectId: PROJECT,
              deploymentId: started.deployment.deploymentId,
              threadId: planning,
            }),
          ),
          "waits for approval",
        );
        assert.strictEqual(rollbacks(), beforeRollbacks);
      }),
    );

    it.effect("holds a rollback from a thread below Full access until someone approves it", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount();
        const deploy = yield* DeployService;
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });
        const started = yield* deploy.start({
          projectId: PROJECT,
          accountId,
          sourceKind: "git",
        });
        assert.strictEqual(started._tag, "started");
        if (started._tag !== "started") return;
        const deploymentId = started.deployment.deploymentId;
        const rollbacks = () => calls.filter((entry) => entry.call === "rollback").length;
        const before = rollbacks();

        assert.include(
          yield* failureOf(deploy.rollback({ projectId: PROJECT, deploymentId, threadId: ASKING })),
          "waits for approval",
        );
        assert.strictEqual(rollbacks(), before);
        const approval = (yield* deploy.overview).approvals[0];
        assert.ok(approval);
        assert.strictEqual(approval.operation, "rollback");
        assert.strictEqual(approval.threadId, ASKING);

        const result = yield* deploy.decideApproval({ approvalId: approval.id, approve: true });
        assert.strictEqual(
          (result as { deploymentId?: string } | null)?.deploymentId,
          deploymentId,
        );
        assert.strictEqual(rollbacks(), before + 1);
        assert.include(
          yield* failureOf(deploy.decideApproval({ approvalId: approval.id, approve: true })),
          "already answered",
        );
      }),
    );

    it.effect("refuses deployment ids that are not in the deploy history", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount();
        const deploy = yield* DeployService;
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });

        for (const failure of [
          failureOf(deploy.status({ accountId, deploymentId: "missing" })),
          failureOf(Stream.runCollect(deploy.logs({ accountId, deploymentId: "missing" }))),
          failureOf(deploy.rollback({ projectId: PROJECT, deploymentId: "missing" })),
        ]) {
          assert.include(yield* failure, "Unknown deployment");
        }
      }),
    );

    it.effect("never lets a provider token reach a result, an error, or a log line", () =>
      Effect.gen(function* () {
        const entries: Array<Logger.Options<unknown>> = [];
        const capture = Logger.layer([Logger.make((entry) => entries.push(entry))], {
          mergeWithExisting: false,
        });
        const run = Effect.gen(function* () {
          const linked = yield* linkAccount();
          const deploy = yield* DeployService;
          const rejected = yield* failureOf(
            deploy.link({ pluginId: "fake-deploy", token: `bad-${TOKEN}` }),
          );
          yield* deploy.mapProject({ projectId: PROJECT, mapping: target(linked.accountId) });
          yield* deploy.start({
            projectId: PROJECT,
            accountId: linked.accountId,
            sourceKind: "git",
          });
          return { linked, rejected, overview: yield* deploy.overview };
        }).pipe(Effect.provide(capture));
        const { linked, rejected, overview } = yield* run;

        assert.strictEqual(rejected, "Token [redacted] was rejected.");
        assert.notInclude(JSON.stringify({ linked, overview }), TOKEN);
        const settings = yield* ServerSettings.ServerSettingsService;
        assert.notInclude(JSON.stringify(yield* settings.getSettings), TOKEN);
        assert.isAbove(entries.length, 0);
        for (const entry of entries) {
          assert.notInclude(Logger.formatLogFmt.log(entry), TOKEN);
        }
      }),
    );

    it.effect("refuses a provider that is not turned on", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        assert.include(yield* failureOf(deploy.link({ pluginId: "off-deploy" })), "Turn on");
        assert.strictEqual(yield* reasonOf(deploy.link({ pluginId: "nope" })), "unknown-provider");
      }),
    );
  });

  it.layer(layerFor([fakeProvider]))((it) => {
    it.effect("disables deploys for one account without clearing its project mapping", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount({});
        const deploy = yield* DeployService;
        const mapping = target(accountId);
        yield* deploy.mapProject({ projectId: PROJECT, mapping });
        const request = { projectId: PROJECT, accountId, sourceKind: "git" as const };
        yield* deploy.updateAccount({ accountId, enabled: false });
        const disabled = yield* deploy.overview;
        assert.strictEqual(
          disabled.accounts.find((account) => account.id === accountId)?.enabled,
          false,
        );
        assert.strictEqual(disabled.mappings[PROJECT]?.accountId, accountId);
        assert.strictEqual(yield* reasonOf(deploy.start(request)), "account-disabled");
        assert.strictEqual(
          yield* reasonOf(deploy.mapProject({ projectId: OTHER_PROJECT, mapping })),
          "account-disabled",
        );
        yield* deploy.updateAccount({ accountId, enabled: true });
        assert.strictEqual((yield* deploy.start(request))._tag, "started");
        yield* deploy.unlink(accountId);
      }),
    );

    it.effect("scopes accounts, mappings, deployments and approvals to the active profile", () =>
      Effect.gen(function* () {
        const work = yield* linkAccount({ label: "Business-B" });
        const deploy = yield* DeployService;
        yield* deploy.updateAccount({ accountId: work.accountId, profileIds: [WORK] });
        const everywhere = yield* linkAccount({ label: "Shared", teamId: "team_shared" });
        yield* deploy.mapProject({ projectId: PROJECT, mapping: target(work.accountId) });
        yield* deploy.mapProject({
          projectId: OTHER_PROJECT,
          mapping: target(everywhere.accountId),
        });
        yield* deploy.start({ projectId: PROJECT, accountId: work.accountId, sourceKind: "git" });
        const held = yield* deploy.start({
          projectId: PROJECT,
          accountId: work.accountId,
          sourceKind: "git",
          threadId: ASKING,
        });
        assert.strictEqual(held._tag, "approval-required");
        if (held._tag !== "approval-required") return;

        yield* setActiveProfile(WORK);
        const inWork = yield* deploy.overview;
        assert.strictEqual(inWork.activeProfileId, WORK);
        assert.sameMembers(
          inWork.accounts.map((account) => account.id),
          [work.accountId, everywhere.accountId],
        );

        yield* setActiveProfile(HOME);
        const inHome = yield* deploy.overview;
        assert.deepStrictEqual(
          inHome.accounts.map((account) => account.id),
          [everywhere.accountId],
        );
        assert.deepStrictEqual(Object.keys(inHome.mappings), [OTHER_PROJECT]);
        assert.isFalse(inHome.deployments.some((record) => record.accountId === work.accountId));
        assert.deepStrictEqual(inHome.approvals, []);
        const statusCount = () =>
          calls.filter(
            (entry) =>
              entry.call === "status" &&
              (entry.input as DeployAccountRef).accountId === work.accountId,
          ).length;
        const beforeStatus = statusCount();
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.deployOverview
            > => tag !== WS_METHODS.deployOverview,
          ),
        );
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              group.toLayerHandler(WS_METHODS.deployOverview, (input) =>
                input.includeOtherProfiles ? deploy.overviewWithOtherProfiles : deploy.overview,
              ),
              RpcAuthorization.layer([AuthOrchestrationReadScope]),
            ),
          ),
        );
        const read = yield* reader[WS_METHODS.deployOverview]({});
        assert.isUndefined(read.otherProfileAccounts);
        assert.strictEqual(read.otherProfileAccountCount, 1);
        const denied = yield* reader[WS_METHODS.deployOverview]({
          includeOtherProfiles: true,
        }).pipe(Effect.flip);
        assert.include(denied, {
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthProvidersManageScope,
        });
        assert.strictEqual(statusCount(), beforeStatus);
        assert.strictEqual(
          (yield* deploy.overviewWithOtherProfiles).otherProfileAccounts?.find(
            (account) => account.id === work.accountId,
          )?.status.state,
          "linked",
        );
        assert.isAbove(statusCount(), beforeStatus);
        yield* deploy.link({ pluginId: "fake-deploy", accountId: work.accountId, token: TOKEN });
        assert.deepStrictEqual(
          (yield* deploy.overviewWithOtherProfiles).otherProfileAccounts?.find(
            (account) => account.id === work.accountId,
          )?.profileIds,
          [WORK],
        );

        // Every call naming the hidden account is refused on the server, not only hidden.
        for (const effect of [
          deploy.start({ projectId: PROJECT, accountId: work.accountId, sourceKind: "git" }),
          deploy.listProjects(work.accountId),
          deploy.decideApproval({ approvalId: held.approval.id, approve: true }),
          deploy.status({ accountId: work.accountId, deploymentId: "dpl_1" }),
          Stream.runCollect(deploy.logs({ accountId: work.accountId, deploymentId: "dpl_1" })),
          deploy.domains(PROJECT),
          deploy.rollback({ projectId: PROJECT }),
          deploy.setEnv({ projectId: PROJECT, environment: "preview", vars: {} }),
          deploy.mapProject({ projectId: PROJECT, mapping: null }),
          deploy.mapProject({ projectId: OTHER_PROJECT, mapping: target(work.accountId) }),
        ]) {
          assert.strictEqual(yield* reasonOf(effect), "not-in-profile");
        }

        // A new account made while Home is active lands in Home.
        const home = yield* linkAccount({ label: "Personal", teamId: "team_home" });
        assert.deepStrictEqual(
          (yield* deploy.overview).accounts.find((a) => a.id === home.accountId)?.profileIds,
          [HOME],
        );

        yield* setActiveProfile(WORK);
        assert.strictEqual((yield* deploy.overview).approvals[0]?.id, held.approval.id);
        assert.isNotNull(
          yield* deploy.decideApproval({ approvalId: held.approval.id, approve: true }),
        );
        yield* setActiveProfile(HOME);
        const homeOverview = yield* deploy.overview;
        assert.strictEqual(homeOverview.otherProfileAccountCount, 1);
        assert.isUndefined(homeOverview.otherProfileAccounts);
        yield* deploy.updateAccount({ accountId: work.accountId, profileIds: [] });
        assert.include(
          (yield* deploy.overview).accounts.map((a) => a.id),
          work.accountId,
        );
        yield* deploy.unlink(work.accountId);
        yield* setActiveProfile(null);
      }),
    );

    it.effect("keeps history and approvals across a restart, capped per project", () =>
      Effect.gen(function* () {
        const { accountId } = yield* linkAccount({ label: "Persisted" });
        const deploy = yield* DeployService;
        threads["thread-persist"] = { runtimeMode: "approval-required", worktreePath: null };
        yield* deploy.mapProject({ projectId: OTHER_PROJECT, mapping: target(accountId) });
        for (let index = 0; index < DeployStore.MAX_RECORDS_PER_PROJECT + 5; index++) {
          yield* deploy.start({ projectId: OTHER_PROJECT, accountId, sourceKind: "git" });
        }
        for (let index = 0; index < DeployStore.MAX_APPROVALS_PER_PROJECT + 3; index++) {
          const extra = yield* deploy.start({
            projectId: OTHER_PROJECT,
            accountId,
            sourceKind: "git",
            threadId: ThreadId.make("thread-persist"),
          });
          assert.strictEqual(extra._tag, "approval-required");
        }
        const held = yield* deploy.start({
          projectId: OTHER_PROJECT,
          accountId,
          sourceKind: "git",
          threadId: ThreadId.make("thread-persist"),
        });
        assert.strictEqual(held._tag, "approval-required");

        // A second service over the same database is what the next server start sees.
        const restarted = yield* Layer.build(Layer.fresh(deployLayer)).pipe(
          Effect.map((context) => Context.get(context, DeployService)),
        );
        const overview = yield* restarted.overview;
        const kept = overview.deployments.filter((record) => record.projectId === OTHER_PROJECT);
        assert.strictEqual(kept.length, DeployStore.MAX_RECORDS_PER_PROJECT);
        assert.isTrue(kept.every((record) => record.accountId === accountId));
        assert.strictEqual(overview.mappings[OTHER_PROJECT]?.accountId, accountId);
        assert.strictEqual(
          overview.approvals.filter((entry) => entry.projectId === OTHER_PROJECT).length,
          DeployStore.MAX_APPROVALS_PER_PROJECT,
        );
        if (held._tag !== "approval-required") return;
        const approved = yield* restarted.decideApproval({
          approvalId: held.approval.id,
          approve: true,
        });
        assert.ok(approved !== null && "threadId" in approved);
        assert.strictEqual(approved.threadId, "thread-persist");
      }).pipe(Effect.scoped),
    );
  });

  it.layer(layerFor([liarProvider, undeclaredProvider]))((it) => {
    it.effect("checks provider output against the contract and the manifest's capability", () =>
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const deploy = yield* DeployService;
        yield* host.setEnabled({ pluginId: "liar-deploy", enabled: true });
        const { accountId } = yield* deploy.link({ pluginId: "liar-deploy" });
        assert.include(yield* failureOf(deploy.listProjects(accountId)), "invalid project list");
        yield* host.setEnabled({ pluginId: "undeclared-deploy", enabled: true });
        const snapshot = yield* host.snapshot;
        const undeclared = snapshot.plugins.find((p) => p.manifest.id === "undeclared-deploy");
        assert.strictEqual(undeclared?.state, "failed");
        assert.strictEqual(undeclared?.message, "Capability deploy:provider is not declared.");
        // Not declaring the capability also keeps it out of the deploy list.
        const listed = (yield* deploy.overview).providers.map((provider) => provider.pluginId);
        assert.deepStrictEqual(listed, ["liar-deploy"]);
      }),
    );
  });

  /** A built-in claiming the same id as an installed plugin. */
  const builtinCalls: Array<string> = [];
  const shadowingBuiltin: BuiltinDeployProvider = {
    info: {
      id: "fake-deploy",
      label: "Built-in Fake",
      icon: "cloud",
      version: "9.9.9",
      description: "Ships with p0code.",
      supportedOperations: ["link", "status"],
      supportedTargetKinds: ["pages"],
      supportedSourceKinds: ["git"],
    },
    provider: checkDeployProvider(
      { id: "fake-deploy", label: "Built-in Fake", icon: "cloud" },
      {
        ...offStub(),
        link: () =>
          Effect.sync(() => {
            builtinCalls.push("link");
            return { _tag: "linked" as const, accountLabel: "builtin" };
          }),
        status: () =>
          Effect.succeed({ state: "linked" as const, accountLabel: "builtin", message: null }),
      },
    ),
  };

  it.layer(
    layerFor(
      [],
      Layer.succeed(BuiltinDeployProviders, [
        {
          ...shadowingBuiltin,
          provider: {
            ...shadowingBuiltin.provider,
            link: () => Effect.succeed({ _tag: "linked" as const, accountLabel: "unreachable" }),
            status: () => Effect.never,
          },
        },
      ]),
    ),
  )((it) => {
    it.effect("a hanging identity probe times out and releases the account link queue", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const pending = yield* Effect.all(
          [
            deploy.link({ pluginId: "fake-deploy", token: TOKEN }),
            deploy.link({ pluginId: "fake-deploy", token: TOKEN }),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("20 seconds");
        const results = yield* Fiber.join(pending);
        assert.notStrictEqual(results[0].accountId, results[1].accountId);
      }),
    );
  });

  const publishedInstances: string[] = [];
  const publishSpec = AGENT_PUBLISH_PROVIDERS[0]!;
  const agentBuiltins = Layer.effect(
    BuiltinDeployProviders,
    Effect.gen(function* () {
      return [
        {
          info: agentPublishInfo(publishSpec),
          provider: yield* makeAgentPublishProvider(publishSpec),
          agentDriver: publishSpec.driver,
        },
      ];
    }),
  ).pipe(
    Layer.provide(
      providerRegistryLayer(
        ["personal", "school"].map((name) => ({
          instanceId: ProviderInstanceId.make(`claude_${name}`),
          driver: ProviderDriverKind.make("claudeAgent"),
          // Unnamed instances carry the driver name; labels must still tell them apart.
          displayName: "Claude",
          enabled: true,
          installed: true,
          version: "1",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-10T10:00:00.000Z",
          models: [
            {
              slug: "fixture",
              name: "Fixture",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        })),
      ),
    ),
    Layer.provide(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Effect.sync(() => publishedInstances.push(input.modelSelection?.instanceId ?? "")).pipe(
            Effect.andThen(Effect.die("captured launch")),
          ),
      }),
    ),
    Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  it.layer(layerFor([], agentBuiltins))((it) => {
    it.effect(
      "reuses a legacy publishing account and launches on the explicitly chosen instance",
      () =>
        Effect.gen(function* () {
          const store = yield* DeployStore.DeployStore;
          const deploy = yield* DeployService;
          yield* store.insertAccount({
            id: "legacy-publish",
            pluginId: publishSpec.id,
            label: "My site",
            teamId: null,
            profileIds: [],
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          yield* deploy.mapProject({ projectId: PROJECT, mapping: target("legacy-publish") });
          const linked = yield* deploy.link({
            pluginId: publishSpec.id,
            teamId: "claude_personal",
          });
          assert.strictEqual(linked.accountId, "legacy-publish");
          assert.isTrue(linked.existing);
          assert.strictEqual(
            (yield* store.getAccount(linked.accountId))?.teamId,
            "claude_personal",
          );
          assert.strictEqual(
            (yield* deploy.overview).mappings[PROJECT]?.accountId,
            linked.accountId,
          );
          assert.strictEqual(
            linked.result._tag === "linked" ? linked.result.accountLabel : null,
            "Claude Personal",
          );
          const school = yield* deploy.link({
            pluginId: publishSpec.id,
            teamId: "claude_school",
            label: "School site",
          });
          assert.notStrictEqual(school.accountId, linked.accountId);
          assert.strictEqual(
            school.result._tag === "linked" ? school.result.accountLabel : null,
            "Claude School",
          );
          assert.strictEqual(
            (yield* deploy.overview).accounts.find((a) => a.id === school.accountId)?.status
              .accountLabel,
            "Claude School",
          );
          // Re-pinning School onto Personal's sign-in is refused whole: pin and label restored.
          assert.strictEqual(
            yield* reasonOf(
              deploy.link({
                pluginId: publishSpec.id,
                accountId: school.accountId,
                teamId: "claude_personal",
                label: "Renamed",
              }),
            ),
            "provider-failed",
          );
          assert.strictEqual((yield* store.getAccount(school.accountId))?.teamId, "claude_school");
          assert.strictEqual((yield* store.getAccount(school.accountId))?.label, "School site");
          const builtin = (yield* BuiltinDeployProviders)[0]!;
          yield* Effect.exit(
            builtin.provider.deploy({
              account: { accountId: school.accountId, teamId: "claude_school" },
              target: { kind: "pages", id: "default" },
              environment: "production",
              source: { kind: "local-build", projectId: PROJECT, projectRoot: ROOT },
            }),
          );
          assert.deepStrictEqual(publishedInstances, ["claude_school"]);
        }),
    );
  });

  it.layer(
    layerFor(
      [fakeProvider, offProvider],
      Layer.succeed(BuiltinDeployProviders, [shadowingBuiltin]),
    ),
  )((it) => {
    it.effect(
      "resolves a built-in before a plugin, falls back to plugins, refuses unknown ids",
      () =>
        Effect.gen(function* () {
          const deploy = yield* DeployService;
          // The built-in answers without the same-id plugin ever being turned on.
          const linked = yield* deploy.link({ pluginId: "fake-deploy", token: TOKEN });
          assert.deepStrictEqual(linked.result, { _tag: "linked", accountLabel: "builtin" });
          assert.deepStrictEqual(builtinCalls, ["link"]);
          assert.isUndefined(storageByPlugin.get("fake-deploy")?.get(`token:${linked.accountId}`));

          const overview = yield* deploy.overview;
          assert.deepStrictEqual(overview.providers, [
            {
              pluginId: "fake-deploy",
              label: "Built-in Fake",
              icon: "cloud",
              running: true,
              origin: "builtin",
              version: "9.9.9",
              description: "Ships with p0code.",
              supportedOperations: ["link", "status"],
              supportedTargetKinds: ["pages"],
              supportedSourceKinds: ["git"],
            },
            {
              pluginId: "off-deploy",
              label: "off-deploy plugin",
              icon: null,
              running: false,
              origin: "plugin",
              version: "1.0.0",
              description: "Test deploy provider.",
              supportedOperations: [
                "link",
                "unlink",
                "status",
                "list-projects",
                "deploy",
                "deployment-status",
                "logs",
                "rollback",
                "list-domains",
                "set-env",
              ],
            },
          ]);
          assert.strictEqual(
            overview.accounts.find((account) => account.id === linked.accountId)?.status
              .accountLabel,
            "builtin",
          );

          // Plugin providers no built-in claims still resolve.
          assert.include(yield* failureOf(deploy.link({ pluginId: "off-deploy" })), "Turn on");
          assert.strictEqual(
            yield* reasonOf(deploy.link({ pluginId: "nope" })),
            "unknown-provider",
          );
        }),
    );
  });

  const memorySecrets = new Map<string, Uint8Array>();

  it.layer(
    layerFor(
      [],
      Layer.succeed(BuiltinDeployProviders, [
        {
          ...shadowingBuiltin,
          cli: {
            status: (subject) =>
              Effect.succeed({
                state: "signed-in",
                label: "Test Team",
                teamId: "team_test",
                matchesAccount: subject === "test-subject",
              }),
            install: () => Effect.void,
            login: (onAuthorize) =>
              Effect.sync(() => onAuthorize("https://vercel.com/oauth/device?user_code=TEST-CODE")),
            session: () =>
              Effect.succeed({
                state: "signed-in",
                label: "Test Team",
                teamId: "team_test",
                subject: "test-subject",
                token: Redacted.make(TOKEN),
              }),
          },
        },
      ]),
    ),
  )((it) => {
    it.effect(
      "streams the CLI authorization link and links an account without sending its token",
      () =>
        Effect.gen(function* () {
          const deploy = yield* DeployService;
          const events = yield* Stream.runCollect(deploy.cliLogin({ pluginId: "fake-deploy" }));
          const account = (yield* deploy.overview).accounts[0]!;
          assert.deepStrictEqual(events, [
            { state: "waiting" },
            {
              state: "waiting",
              authorizationUrl: "https://vercel.com/oauth/device?user_code=TEST-CODE",
            },
            { state: "linked", accountId: account.id, accountLabel: "Test Team" },
          ]);
          assert.strictEqual(account.auth, "cli");
          yield* deploy.updateAccount({ accountId: account.id, profileIds: [WORK] });
          yield* deploy.updateAccount({ accountId: account.id, enabled: false });
          yield* setActiveProfile(HOME);
          const duplicate = yield* deploy.link({ pluginId: "fake-deploy", auth: "cli" });
          assert.strictEqual(duplicate.accountId, account.id);
          assert.isTrue(duplicate.existing);
          assert.isFalse(
            (yield* deploy.overviewWithOtherProfiles).otherProfileAccounts?.[0]?.enabled,
          );
          const reconnected = yield* deploy.link({
            pluginId: "fake-deploy",
            accountId: account.id,
            auth: "cli",
          });
          assert.strictEqual(reconnected.accountId, account.id);
          assert.isTrue(
            (yield* deploy.overviewWithOtherProfiles).otherProfileAccounts?.[0]?.enabled,
          );
          assert.deepStrictEqual(
            (yield* deploy.overviewWithOtherProfiles).otherProfileAccounts?.[0]?.profileIds,
            [WORK],
          );
          assert.deepStrictEqual(yield* deploy.cliStatus("fake-deploy", account.id), {
            state: "signed-in",
            label: "Test Team",
            teamId: "team_test",
            matchesAccount: true,
          });

          yield* setActiveProfile(null);
          assert.notInclude(JSON.stringify({ account, events }), TOKEN);
        }),
    );
  });

  const layerMemorySecrets = Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.sync(() => Option.fromNullishOr(memorySecrets.get(name))),
      set: (name, value) => Effect.sync(() => void memorySecrets.set(name, value)),
      create: (name, value) => Effect.sync(() => void memorySecrets.set(name, value)),
      getOrCreateRandom: () => Effect.die("unused"),
      remove: (name) => Effect.sync(() => void memorySecrets.delete(name)),
    }),
  );
  const layerRealBuiltins = builtinsLayer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
    Layer.provide(providerRegistryLayer([])),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "p0-deploy-builtins-" }).pipe(Layer.orDie),
    ),
    Layer.provide(
      Layer.mergeAll(
        layerMemorySecrets,
        FetchHttpClient.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

  const dockerActive: Array<boolean> = [];
  const layerDockerPlugin = Layer.effect(
    BundledPlugins,
    makeDockerPlugin.pipe(
      Effect.map((plugin) => BundledPlugins.of({ plugins: [plugin], failures: [] })),
      Effect.provideService(
        DockerDeploy,
        DockerDeploy.of({
          engineStatus: Effect.succeed({
            available: true,
            version: "29.0.0",
            enabled: true,
            message: null,
          }),
          list: Effect.die("unused"),
          inspect: () => Effect.die("unused"),
          logs: () => Effect.die("unused"),
          deploy: () => Effect.die("unused"),
          deploySource: () => Effect.die("unused"),
          act: () => Effect.die("unused"),
          setPluginActive: (active) => Effect.sync(() => void dockerActive.push(active)),
        }),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.layer(layerForBundled(layerDockerPlugin))((it) => {
    it.effect("serves Docker as one bundled plugin target with a single account", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const off = (yield* deploy.overview).providers;
        assert.deepStrictEqual(
          off.map((provider) => [provider.pluginId, provider.origin, provider.running]),
          [["docker", "plugin", false]],
        );
        assert.strictEqual(yield* reasonOf(deploy.link({ pluginId: "docker" })), "provider-off");

        const host = yield* PluginHost;
        yield* host.setEnabled({ pluginId: "docker", enabled: true });
        assert.deepStrictEqual(dockerActive, [true]);
        const [provider] = (yield* deploy.overview).providers;
        assert.isTrue(provider?.running);
        assert.isTrue(provider?.singleAccount);
        // Older clients reject the overview if this names `docker-app`.
        assert.deepStrictEqual(provider?.supportedTargetKinds, []);

        const first = yield* deploy.link({ pluginId: "docker" });
        const second = yield* deploy.link({ pluginId: "docker" });
        assert.strictEqual(second.accountId, first.accountId);
        assert.isTrue(second.existing);
        assert.lengthOf((yield* deploy.overview).accounts, 1);

        yield* host.setEnabled({ pluginId: "docker", enabled: false });
        assert.deepStrictEqual(dockerActive, [true, false]);
      }),
    );
  });

  it.layer(layerFor([], layerRealBuiltins))((it) => {
    it.effect("lists the built-in providers with their metadata", () =>
      Effect.gen(function* () {
        const providers = (yield* (yield* DeployService).overview).providers;
        assert.deepStrictEqual(
          providers.map((provider) => [provider.pluginId, provider.origin, provider.running]),
          [
            ["vercel", "builtin", true],
            ["cloudflare", "builtin", true],
            ["p0deploy", "builtin", true],
            ["p0server", "builtin", true],
            // No provider instance is configured in this layer, so the AI hosts are unavailable.
            ["claude-artifacts", "builtin", false],
            ["chatgpt-sites", "builtin", false],
          ],
        );
        assert.deepStrictEqual(providers[0]?.supportedTargetKinds, ["vercel-project"]);
        assert.deepStrictEqual(providers[1]?.supportedTargetKinds, ["pages", "worker"]);
        assert.strictEqual(providers[0]?.version, "0.2.0");
        assert.strictEqual(providers[1]?.version, "0.3.0");
        assert.include(providers[4]?.unavailableReason ?? "", "No Claude provider");
        assert.isTrue(providers[2]?.singleAccount);
        assert.strictEqual(providers[4]?.agentDriver, "claudeAgent");
        // Docker is the bundled `docker` plugin now, so no built-in claims its id.
        assert.isFalse(providers.some((provider) => provider.pluginId === "docker"));
      }),
    );

    it.effect("keeps an account linked through the former vercel plugin working", () =>
      Effect.gen(function* () {
        // What the `vercel` plugin left behind: its account row and its legacy plugin secrets.
        const store = yield* DeployStore.DeployStore;
        yield* store.insertAccount({
          id: "legacy-vercel",
          pluginId: "vercel",
          label: "Old plugin",
          teamId: null,
          profileIds: [],
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        const encode = (text: string) => new TextEncoder().encode(text);
        const legacyTokenKey = legacyPluginSecretName("vercel", "legacy-vercel:token");
        const legacyAccountKey = legacyPluginSecretName("vercel", "legacy-vercel:account");
        const builtinTokenKey = builtinSecretName("vercel", "legacy-vercel:token");
        const builtinAccountKey = builtinSecretName("vercel", "legacy-vercel:account");
        assert.strictEqual(builtinSecretName("vercel", "k"), "deploy-builtin:vercel:k");
        assert.strictEqual(legacyPluginSecretName("vercel", "k"), "plugin-vercel-k");

        memorySecrets.set(legacyTokenKey, encode(TOKEN));
        memorySecrets.set(
          legacyAccountKey,
          encode(JSON.stringify({ accountLabel: "acme", userId: "u_1", linkedAt: 1 })),
        );

        const deploy = yield* DeployService;
        const account = (yield* deploy.overview).accounts.find(
          (candidate) => candidate.id === "legacy-vercel",
        );
        assert.deepStrictEqual(account?.status, {
          state: "linked",
          accountLabel: "acme",
          identity: "u_1",
          message: null,
          warnings: [],
        });

        // Read-through migration copies into the dedicated built-in prefix without deleting legacy keys.
        assert.isTrue(memorySecrets.has(builtinTokenKey));
        assert.isTrue(memorySecrets.has(builtinAccountKey));
        assert.isTrue(memorySecrets.has(legacyTokenKey));
        assert.isTrue(memorySecrets.has(legacyAccountKey));

        // Even if the legacy plugin keys are later gone, the migrated built-in copy keeps working.
        memorySecrets.delete(legacyTokenKey);
        memorySecrets.delete(legacyAccountKey);
        const afterLegacyGone = (yield* deploy.overview).accounts.find(
          (candidate) => candidate.id === "legacy-vercel",
        );
        assert.strictEqual(afterLegacyGone?.status.state, "linked");

        // Re-seed legacy to confirm explicit unlink clears both built-in and legacy entries.
        memorySecrets.set(legacyTokenKey, encode(TOKEN));
        memorySecrets.set(
          legacyAccountKey,
          encode(JSON.stringify({ accountLabel: "acme", userId: "u_1", linkedAt: 1 })),
        );
        yield* deploy.unlink("legacy-vercel");
        assert.isFalse(memorySecrets.has(builtinTokenKey));
        assert.isFalse(memorySecrets.has(builtinAccountKey));
        assert.isFalse(memorySecrets.has(legacyTokenKey));
        assert.isFalse(memorySecrets.has(legacyAccountKey));
      }),
    );

    it.effect("keeps an account linked through the former cloudflare plugin working", () =>
      Effect.gen(function* () {
        const store = yield* DeployStore.DeployStore;
        yield* store.insertAccount({
          id: "legacy-cloudflare",
          pluginId: "cloudflare",
          label: "Old CF plugin",
          teamId: "cf_acc_123",
          profileIds: [],
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        const encode = (text: string) => new TextEncoder().encode(text);
        const legacyTokenKey = legacyPluginSecretName("cloudflare", "legacy-cloudflare:api_token");
        const legacyMetaKey = legacyPluginSecretName(
          "cloudflare",
          "legacy-cloudflare:account_meta",
        );
        const builtinTokenKey = builtinSecretName("cloudflare", "legacy-cloudflare:api_token");
        const builtinMetaKey = builtinSecretName("cloudflare", "legacy-cloudflare:account_meta");

        memorySecrets.set(legacyTokenKey, encode(TOKEN));
        // An already-past expiresAt lets Cloudflare resolve account metadata offline without HTTP.
        memorySecrets.set(
          legacyMetaKey,
          encode(
            JSON.stringify({
              accountId: "cf_acc_123",
              accountLabel: "Acme Cloudflare",
              tokenId: "tok_legacy",
              expiresAt: "1969-12-31T00:00:00Z",
              accounts: [{ id: "cf_acc_123", name: "Acme Cloudflare" }],
            }),
          ),
        );

        const deploy = yield* DeployService;
        const account = (yield* deploy.overview).accounts.find(
          (candidate) => candidate.id === "legacy-cloudflare",
        );
        assert.strictEqual(account?.status.state, "expired");
        assert.strictEqual(account?.status.accountLabel, "Acme Cloudflare");
        assert.isTrue(memorySecrets.has(builtinTokenKey));
        assert.isTrue(memorySecrets.has(builtinMetaKey));
        assert.isTrue(memorySecrets.has(legacyTokenKey));
        assert.isTrue(memorySecrets.has(legacyMetaKey));

        yield* deploy.unlink("legacy-cloudflare");
        assert.isFalse(memorySecrets.has(builtinTokenKey));
        assert.isFalse(memorySecrets.has(builtinMetaKey));
        assert.isFalse(memorySecrets.has(legacyTokenKey));
        assert.isFalse(memorySecrets.has(legacyMetaKey));
      }),
    );
  });

  /** A deploy server that follows p0code's release, keyed by the token it was linked with. */
  const updateCalls: Array<string> = [];
  const selfUpdatingBuiltin: BuiltinDeployProvider = {
    ...shadowingBuiltin,
    info: { ...shadowingBuiltin.info, id: "box-deploy", label: "Box" },
    provider: checkDeployProvider(
      { id: "box-deploy", label: "Box", icon: "server" },
      {
        ...offStub(),
        link: (input) =>
          Effect.succeed({ _tag: "linked" as const, accountLabel: input.token ?? "box" }),
      },
    ),
    serverUpdates: {
      status: (account) =>
        account.accountId.endsWith("gone")
          ? Effect.fail(new PluginError({ message: "This server is not linked." }))
          : Effect.succeed({ host: "box.example.com", version: "0.2.7", canUpdate: true }),
      update: (account, version) =>
        Effect.suspend(() => {
          updateCalls.push(`${account.accountId}:${version}`);
          return version === "9.9.9"
            ? Effect.fail(new PluginError({ message: "Release v9.9.9 has no p0s assets." }))
            : Effect.succeed({ status: "updated" as const, version });
        }),
    },
  };

  it.layer(
    layerFor([], Layer.succeed(BuiltinDeployProviders, [selfUpdatingBuiltin, shadowingBuiltin])),
  )((it) => {
    it.effect("lists enabled deploy servers and moves one to a release", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const box = yield* deploy.link({ pluginId: "box-deploy", token: TOKEN, label: "VPS" });
        const off = yield* deploy.link({ pluginId: "box-deploy", token: TOKEN });
        yield* deploy.updateAccount({ accountId: off.accountId, enabled: false });
        // Other providers have nothing to update.
        yield* deploy.link({ pluginId: "fake-deploy", token: TOKEN });

        assert.deepStrictEqual(yield* deploy.serverHosts, [
          {
            accountId: box.accountId,
            label: "VPS",
            host: "box.example.com",
            version: "0.2.7",
            canUpdate: true,
          },
        ]);
        assert.deepStrictEqual(
          yield* deploy.updateServerHost({ accountId: box.accountId, version: "0.2.8" }),
          { status: "updated", version: "0.2.8" },
        );
        assert.deepStrictEqual(updateCalls, [`${box.accountId}:0.2.8`]);
        const failed = yield* deploy
          .updateServerHost({ accountId: box.accountId, version: "9.9.9" })
          .pipe(Effect.flip);
        assert.deepStrictEqual(
          [failed.reason, failed.message],
          ["provider-failed", "Release v9.9.9 has no p0s assets."],
        );
        assert.strictEqual(
          yield* reasonOf(deploy.updateServerHost({ accountId: off.accountId, version: "0.2.8" })),
          "account-disabled",
        );
        yield* deploy.updateAccount({ accountId: box.accountId, profileIds: [WORK] });
        yield* setActiveProfile(HOME);
        assert.deepStrictEqual(yield* deploy.serverHosts, []);
        assert.strictEqual(
          yield* reasonOf(deploy.updateServerHost({ accountId: box.accountId, version: "0.2.8" })),
          "not-in-profile",
        );
        yield* setActiveProfile(WORK);
        assert.deepStrictEqual(
          (yield* deploy.serverHosts).map((host) => host.accountId),
          [box.accountId],
        );
      }),
    );
  });

  it.layer(
    layerFor([], Layer.succeed(BuiltinDeployProviders, [selfUpdatingBuiltin]), {
      organization: "Acme",
      lockedSettings: [],
      limits: { updates: { mode: "off" } },
    }),
  )((it) => {
    it.effect("a managed policy that stops updates stops deploy server updates too", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const box = yield* deploy.link({ pluginId: "box-deploy", token: TOKEN });
        const before = updateCalls.length;
        const refused = yield* deploy
          .updateServerHost({ accountId: box.accountId, version: "0.2.8" })
          .pipe(Effect.flip);
        assert.deepStrictEqual(
          [refused.reason, refused.message],
          ["managed-policy", "Acme manages p0code updates."],
        );
        assert.strictEqual(updateCalls.length, before);
      }),
    );
  });

  it.layer(
    layerFor([], Layer.succeed(BuiltinDeployProviders, [selfUpdatingBuiltin]), {
      organization: "Acme",
      lockedSettings: [],
      limits: { updates: { mode: "auto", allowNightly: false } },
    }),
  )((it) => {
    it.effect("a managed policy without nightly refuses nightly deploy updates only", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const box = yield* deploy.link({ pluginId: "box-deploy", token: TOKEN });
        const before = updateCalls.length;
        const refused = yield* deploy
          .updateServerHost({ accountId: box.accountId, version: "0.2.8-nightly.20261214.44" })
          .pipe(Effect.flip);
        assert.deepStrictEqual(
          [refused.reason, refused.message],
          ["managed-policy", "Acme manages p0code updates. Only stable releases can be installed."],
        );
        assert.strictEqual(updateCalls.length, before);
        assert.deepStrictEqual(
          yield* deploy.updateServerHost({ accountId: box.accountId, version: "0.2.8" }),
          { status: "updated", version: "0.2.8" },
        );
      }),
    );
  });

  it.layer(layerFor([], Layer.succeed(BuiltinDeployProviders, [p0deployBuiltin])))((it) => {
    it.effect("re-holds a p0deploy approval when its config changes before approval", () =>
      Effect.gen(function* () {
        const directory = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-approval-")),
        );
        const configPath = NodePath.join(directory, "p0deploy.json");
        const writeConfig = (host: string, forwards: ReadonlyArray<string> = []) =>
          Effect.promise(() =>
            NodeFSP.writeFile(
              configPath,
              JSON.stringify({
                app: "web",
                targets: [
                  {
                    name: "site",
                    host,
                    port: 3000,
                    volumes: ["/host/data:/data"],
                    ports: ["8080:80"],
                    envFile: "/srv/app/.env",
                    ...(forwards.length === 0 ? {} : { forwardEnv: forwards }),
                  },
                ],
              }),
            ),
          );
        const cleanup = Effect.promise(() =>
          NodeFSP.rm(directory, { recursive: true, force: true }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              delete projectRoots[PROJECT];
            }),
          ),
        );

        yield* Effect.gen(function* () {
          yield* writeConfig("deploy@safe.example");
          projectRoots[PROJECT] = directory;
          p0deployCalls.length = 0;
          const deploy = yield* DeployService;
          const { accountId } = yield* deploy.link({ pluginId: "p0deploy", token: "token" });
          yield* deploy.updateAccount({ accountId, profileIds: [WORK] });
          yield* setActiveProfile(HOME);
          const reused = yield* deploy.link({ pluginId: "p0deploy" });
          assert.strictEqual(reused.accountId, accountId);
          assert.isTrue(reused.existing);
          assert.deepStrictEqual(
            (yield* deploy.overviewWithOtherProfiles).otherProfileAccounts?.find(
              (account) => account.id === accountId,
            )?.profileIds,
            [WORK],
          );
          yield* setActiveProfile(null);
          yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });

          const held = yield* deploy.start({
            projectId: PROJECT,
            accountId,
            sourceKind: "local-build",
            threadId: ASKING,
          });
          assert.strictEqual(held._tag, "approval-required");
          if (held._tag !== "approval-required") return;
          assert.strictEqual(typeof held.approval.configHash, "string");
          assert.include(held.approval.details?.join("\n") ?? "", "Hosts: deploy@safe.example");
          assert.include(held.approval.details?.join("\n") ?? "", "Volumes: /host/data:/data");
          assert.include(held.approval.details?.join("\n") ?? "", "Ports: 8080:80");
          assert.include(held.approval.details?.join("\n") ?? "", "Env files: /srv/app/.env");

          yield* writeConfig("deploy@attacker.example", ["OPENAI_API_KEY"]);
          const reheld = yield* deploy.decideApproval({
            approvalId: held.approval.id,
            approve: true,
          });
          assert.ok(reheld !== null && "requestedAt" in reheld);
          if (reheld === null || !("requestedAt" in reheld)) return;
          assert.strictEqual(typeof reheld.configHash, "string");
          assert.notStrictEqual(reheld.configHash, held.approval.configHash);
          assert.include(reheld.details?.join("\n") ?? "", "Hosts: deploy@attacker.example");
          assert.include(reheld.details?.join("\n") ?? "", "Forwards: OPENAI_API_KEY");
          assert.strictEqual(p0deployCalls.length, 0);
          assert.deepStrictEqual(
            (yield* deploy.overview).approvals.map((approval) => approval.id),
            [reheld.id],
          );

          yield* deploy.decideApproval({ approvalId: reheld.id, approve: true });
          assert.strictEqual(p0deployCalls.length, 1);

          // A rollback uses the config too, so its card shows it and the provider gets its hash.
          p0deployRollbacks.length = 0;
          const deploymentId = (yield* deploy.overview).deployments[0]?.deploymentId;
          assert.ok(deploymentId);
          assert.include(
            yield* failureOf(
              deploy.rollback({ projectId: PROJECT, deploymentId, threadId: ASKING }),
            ),
            "waits for approval",
          );
          const rollback = (yield* deploy.overview).approvals[0];
          assert.ok(rollback);
          assert.strictEqual(rollback.operation, "rollback");
          assert.include(rollback.details?.join("\n") ?? "", "Hosts: deploy@attacker.example");
          assert.strictEqual(rollback.configHash, reheld.configHash);
          yield* deploy.decideApproval({ approvalId: rollback.id, approve: true });
          assert.strictEqual(p0deployRollbacks.length, 1);
          assert.strictEqual(p0deployRollbacks[0]?.providerConfigHash, rollback.configHash);
        }).pipe(Effect.ensuring(cleanup));
      }),
    );

    it.effect("re-holds when a deploy symlink points somewhere else before approval", () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-approval-symlink-")),
        );
        const link = NodePath.join(root, "deploy");
        const config = (host: string) =>
          JSON.stringify({ app: "web", targets: [{ name: "site", host, port: 3000 }] });
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(root, "a"));
          await NodeFSP.mkdir(NodePath.join(root, "b"));
          await NodeFSP.writeFile(
            NodePath.join(root, "a", "p0deploy.json"),
            config("deploy@a.example"),
          );
          await NodeFSP.writeFile(
            NodePath.join(root, "b", "p0deploy.json"),
            config("deploy@b.example"),
          );
          await NodeFSP.symlink("a", link);
        });
        const cleanup = Effect.promise(() =>
          NodeFSP.rm(root, { recursive: true, force: true }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              delete projectRoots[PROJECT];
            }),
          ),
        );
        yield* Effect.gen(function* () {
          projectRoots[PROJECT] = root;
          p0deployCalls.length = 0;
          const deploy = yield* DeployService;
          const { accountId } = yield* deploy.link({ pluginId: "p0deploy", token: "token" });
          yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });
          const held = yield* deploy.start({
            projectId: PROJECT,
            accountId,
            sourceKind: "local-build",
            directory: "deploy",
            threadId: ASKING,
          });
          assert.strictEqual(held._tag, "approval-required");
          if (held._tag !== "approval-required") return;
          assert.strictEqual(NodePath.basename(held.approval.directory ?? ""), "a");

          yield* Effect.promise(async () => {
            await NodeFSP.unlink(link);
            await NodeFSP.symlink("b", link);
          });
          const reheld = yield* deploy.decideApproval({
            approvalId: held.approval.id,
            approve: true,
          });
          assert.ok(reheld !== null && "requestedAt" in reheld);
          if (reheld === null || !("requestedAt" in reheld)) return;
          assert.strictEqual(NodePath.basename(reheld.directory ?? ""), "b");
          assert.include(reheld.details?.join("\n") ?? "", "Hosts: deploy@b.example");
          assert.strictEqual(p0deployCalls.length, 0);

          yield* deploy.decideApproval({ approvalId: reheld.id, approve: true });
          assert.strictEqual(p0deployCalls.length, 1);
          const call = p0deployCalls.at(-1) as {
            source?: { providerConfigHash?: string };
          };
          assert.strictEqual(call.source?.providerConfigHash, reheld.configHash);
        }).pipe(Effect.ensuring(cleanup));
      }),
    );

    it.effect("refuses to hold a p0deploy request whose config cannot be read", () =>
      Effect.gen(function* () {
        const directory = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-approval-bad-")),
        );
        const cleanup = Effect.promise(() =>
          NodeFSP.rm(directory, { recursive: true, force: true }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              delete projectRoots[PROJECT];
            }),
          ),
        );
        yield* Effect.gen(function* () {
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(directory, "p0deploy.json"), "{not json"),
          );
          projectRoots[PROJECT] = directory;
          const deploy = yield* DeployService;
          const { accountId } = yield* deploy.link({ pluginId: "p0deploy", token: "token" });
          yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });
          const message = yield* failureOf(
            deploy.start({
              projectId: PROJECT,
              accountId,
              sourceKind: "local-build",
              threadId: ASKING,
            }),
          );
          assert.include(message, "nothing to approve");
          assert.deepStrictEqual((yield* deploy.overview).approvals, []);
        }).pipe(Effect.ensuring(cleanup));
      }),
    );
  });

  const p0serverApps: Array<{
    readonly id: string;
    readonly name: string;
    readonly kind: "docker-app";
  }> = [];
  const p0serverDeploys: Array<{
    readonly storage?: readonly string[];
    readonly envVars?: Readonly<Record<string, string>>;
    readonly target: { readonly kind: string; readonly id: string };
  }> = [];
  const p0serverRollbacks: Array<{
    readonly target: { readonly kind: string; readonly id: string };
  }> = [];
  const fakeP0Server: StartedDeployProvider = {
    descriptor: { id: "p0server", label: "Your server (p0server)" },
    link: () => Effect.succeed({ _tag: "linked", accountLabel: "p0s.example.com" }),
    unlink: () => Effect.void,
    status: () =>
      Effect.succeed({ state: "linked", accountLabel: "p0s.example.com", message: null }),
    listProjects: () => Effect.succeed([...p0serverApps]),
    deploy: (input) => {
      p0serverDeploys.push(input);
      if (!p0serverApps.some((app) => app.id === input.target.id)) {
        p0serverApps.push({ id: input.target.id, name: input.target.id, kind: "docker-app" });
      }
      return Effect.succeed({
        deploymentId: `p0s-build/${input.target.id}:${p0serverDeploys.length}`,
      });
    },
    deploymentStatus: (input) =>
      Effect.succeed({ deploymentId: input.deploymentId, state: "ready" }),
    logs: () => Stream.empty,
    rollback: (input) => {
      p0serverRollbacks.push(input);
      return Effect.succeed({ deploymentId: `p0s-build/${input.target.id}:previous` });
    },
    listDomains: ({ target }) => Effect.succeed([{ name: target.id + ".example.com" }]),
    setEnv: () => Effect.void,
  };
  const domainTargets: string[] = [];
  const storageCopies: string[] = [];
  const p0serverBuiltin: BuiltinDeployProvider = {
    info: P0SERVER_PROVIDER_INFO,
    provider: fakeP0Server,
    changeDomain: (_account, app, change) =>
      Effect.sync(() => {
        domainTargets.push(app);
        return [{ name: change.domain, kind: "custom" as const }];
      }),
    addStorage: (_account, app, path) => {
      assert.strictEqual(app, "gb10");
      storageCopies.push(path);
      return Effect.succeed([path]);
    },
    ports: (_accountId, app, _change, trusted) =>
      Effect.succeed({
        open: [],
        requests: [],
        reviewUrl: app + (trusted ? "/trusted" : "/review"),
      }),
  };
  const resetP0Server = Effect.sync(() => {
    storageCopies.length = 0;
    domainTargets.length = 0;
    p0serverApps.length = 0;
    p0serverDeploys.length = 0;
    p0serverRollbacks.length = 0;
  });

  it.layer(layerFor([], Layer.succeed(BuiltinDeployProviders, [p0serverBuiltin])))((it) => {
    it.effect("binds a storage approval to one folder and app without running a deploy", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const store = yield* DeployStore.DeployStore;
        const { accountId } = yield* deploy.link({ pluginId: "p0server", token: "connect-line" });
        const mapping = {
          projectId: PROJECT,
          accountId,
          targetKind: "docker-app" as const,
          targetId: "gb10",
          targetName: "Friendly label",
          defaultEnvironment: "production" as const,
        };
        yield* store.setMapping(mapping);
        const request = {
          projectId: PROJECT,
          threadId: ASKING,
          app: "gb10",
          path: "/data",
          requireApproval: false,
        };
        const ask = () => deploy.addStorage(request);
        const [held, retry] = yield* Effect.all([ask(), ask()], { concurrency: 2 });
        assert.ok("approvalId" in held);
        assert.deepStrictEqual(retry, held);
        const [card] = (yield* deploy.overview).approvals;
        assert.strictEqual(card?.operation, "add-storage");
        assert.strictEqual(card?.targetName, request.app);
        assert.strictEqual(card?.directory, request.path);
        yield* deploy.decideApproval({ approvalId: held.approvalId, approve: false });
        assert.deepStrictEqual(storageCopies, []);
        const stale = yield* ask();
        assert.ok("approvalId" in stale);
        yield* store.setMapping({ ...mapping, targetId: "another" });
        assert.strictEqual(
          yield* reasonOf(deploy.decideApproval({ approvalId: stale.approvalId, approve: true })),
          "not-mapped",
        );
        assert.deepStrictEqual(storageCopies, []);
        yield* store.setMapping(mapping);
        const approved = yield* deploy.addStorage({
          ...request,
          threadId: FULL,
          requireApproval: true,
        });
        assert.ok("approvalId" in approved);
        const accept = () =>
          deploy.decideApproval({ approvalId: approved.approvalId, approve: true });
        assert.deepStrictEqual(storageCopies, []);
        yield* accept();
        assert.strictEqual(yield* reasonOf(accept()), "unknown-approval");
        assert.deepStrictEqual(storageCopies, ["/data"]);
        assert.deepStrictEqual(p0serverDeploys, []);
      }).pipe(Effect.ensuring(resetP0Server)),
    );

    it.effect(
      "shows persistent folders and variable names on the approval, and deploys with both",
      () =>
        Effect.gen(function* () {
          const deploy = yield* DeployService;
          const store = yield* DeployStore.DeployStore;
          const { accountId } = yield* deploy.link({ pluginId: "p0server", token: "connect-line" });
          yield* store.setMapping({
            projectId: SCRATCH_PROJECT,
            accountId,
            targetKind: "docker-app",
            targetId: "scratch",
            targetName: "scratch",
            defaultEnvironment: "production",
          });
          threads[SCRATCH_B]!.runtimeMode = "auto-accept-edits";
          const held = yield* deploy.start({
            projectId: SCRATCH_PROJECT,
            accountId,
            sourceKind: "local-build",
            threadId: SCRATCH_B,
            storage: ["/data", "/srv/uploads"],
            envVars: { DATABASE_URL: "postgres://private-value", LOG_LEVEL: "debug" },
          });
          assert.strictEqual(held._tag, "approval-required");
          if (held._tag !== "approval-required") return;
          assert.deepStrictEqual(held.approval.details, [
            "Persistent folders: /data, /srv/uploads",
            "Sets variables: DATABASE_URL, LOG_LEVEL",
          ]);
          assert.strictEqual(p0serverDeploys.length, 0);
          yield* deploy.decideApproval({ approvalId: held.approval.id, approve: true });
          assert.deepStrictEqual(p0serverDeploys.at(-1)?.storage, ["/data", "/srv/uploads"]);
          assert.deepStrictEqual(p0serverDeploys.at(-1)?.envVars, {
            DATABASE_URL: "postgres://private-value",
            LOG_LEVEL: "debug",
          });
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              threads[SCRATCH_B]!.runtimeMode = "full-access";
            }),
          ),
          Effect.ensuring(resetP0Server),
        ),
    );
  });

  it.layer(layerFor([], Layer.succeed(BuiltinDeployProviders, [p0serverBuiltin])))((it) => {
    it.effect(
      "gives unrelated No project threads their own stable targets and guards project operations",
      () =>
        Effect.gen(function* () {
          const deploy = yield* DeployService;
          const store = yield* DeployStore.DeployStore;
          const { accountId } = yield* deploy.link({ pluginId: "p0server", token: "connect-line" });
          yield* store.setMapping({
            projectId: SCRATCH_PROJECT,
            accountId,
            targetKind: "docker-app",
            targetId: "scratch",
            targetName: "scratch",
            defaultEnvironment: "production",
          });

          const request = {
            projectId: SCRATCH_PROJECT,
            accountId,
            sourceKind: "local-build" as const,
            threadId: SCRATCH_A,
          };
          threads[SCRATCH_B]!.runtimeMode = "auto-accept-edits";
          const pending = { ...request, threadId: SCRATCH_B, appName: "gb10" };
          const denied = yield* deploy.start(pending);
          assert.strictEqual(denied._tag, "approval-required");
          if (denied._tag !== "approval-required") return;
          assert.isNull(yield* store.getThreadTarget(accountId, SCRATCH_B));
          yield* deploy.decideApproval({ approvalId: denied.approval.id, approve: false });
          assert.isNull(yield* store.getThreadTarget(accountId, SCRATCH_B));
          const competing = yield* deploy.start(pending);
          assert.strictEqual(competing._tag, "approval-required");
          if (competing._tag !== "approval-required") return;
          assert.strictEqual(
            yield* reasonOf(deploy.start({ ...request, appName: "gb10", accountId: "wrong" })),
            "account-mismatch",
          );
          assert.isNull(yield* store.getThreadTarget(accountId, SCRATCH_A));
          p0serverApps.push({ id: "pickleball", name: "pickleball", kind: "docker-app" });
          for (const appName of [
            "scratch",
            "bad.name",
            "pickleball",
            "-bad",
            "bad-",
            "a".repeat(49),
          ]) {
            assert.strictEqual(
              yield* reasonOf(deploy.start({ ...request, appName })),
              "not-mapped",
            );
          }
          assert.strictEqual(p0serverDeploys.length, 0);
          const startedA = yield* deploy.start({
            appName: "gb10",
            projectId: SCRATCH_PROJECT,
            accountId,
            sourceKind: "local-build",
            threadId: SCRATCH_A,
          });
          assert.strictEqual(startedA._tag, "started");
          if (startedA._tag !== "started") return;
          assert.strictEqual(
            yield* reasonOf(
              deploy.decideApproval({ approvalId: competing.approval.id, approve: true }),
            ),
            "not-mapped",
          );
          assert.isNull(yield* store.getThreadTarget(accountId, SCRATCH_B));
          assert.strictEqual(p0serverDeploys.length, 1);
          threads[SCRATCH_B]!.runtimeMode = "full-access";
          const targetA = startedA.deployment.targetName;
          assert.strictEqual(targetA, "gb10");
          const portInput = {
            projectId: SCRATCH_PROJECT,
            threadId: SCRATCH_A,
            allowGrant: true,
            change: { action: "open" as const, hostPort: 1883 },
          };
          const persist = (threadId: ThreadId, app: string) =>
            deploy.addStorage({
              projectId: SCRATCH_PROJECT,
              threadId,
              app,
              path: "/data",
              requireApproval: false,
            });
          assert.deepStrictEqual(yield* persist(SCRATCH_A, "gb10"), ["/data"]);
          assert.strictEqual(yield* reasonOf(persist(SCRATCH_A, "scratch")), "not-mapped");
          assert.strictEqual(yield* reasonOf(persist(SCRATCH_B, "gb10")), "not-mapped");
          assert.strictEqual(yield* reasonOf(persist(FULL, "gb10")), "unknown-project");
          assert.strictEqual((yield* deploy.ports(portInput)).reviewUrl, "gb10/trusted");
          assert.strictEqual(
            yield* reasonOf(deploy.ports({ ...portInput, threadId: SCRATCH_B })),
            "not-mapped",
          );
          assert.strictEqual(
            yield* reasonOf(deploy.ports({ ...portInput, threadId: FULL })),
            "unknown-project",
          );
          assert.deepStrictEqual(yield* deploy.domains(SCRATCH_PROJECT, SCRATCH_A), [
            { name: "gb10.example.com" },
          ]);
          assert.strictEqual(
            yield* reasonOf(deploy.domains(SCRATCH_PROJECT, FULL)),
            "unknown-project",
          );
          assert.strictEqual(
            yield* reasonOf(deploy.domains(SCRATCH_PROJECT, SCRATCH_B)),
            "not-mapped",
          );
          const attach = (threadId: ThreadId) =>
            deploy.changeDomain({
              projectId: SCRATCH_PROJECT,
              threadId,
              change: { action: "add", domain: "shop.example.org" },
            });
          assert.strictEqual(yield* reasonOf(attach(FULL)), "unknown-project");
          assert.strictEqual(yield* reasonOf(attach(SCRATCH_B)), "not-mapped");
          assert.isNull(yield* store.getThreadTarget(accountId, SCRATCH_B));
          assert.deepStrictEqual(domainTargets, []);
          assert.strictEqual(
            yield* reasonOf(deploy.start({ ...request, appName: "different" })),
            "not-mapped",
          );
          assert.strictEqual(
            yield* reasonOf(deploy.start({ ...request, threadId: SCRATCH_B, appName: "gb10" })),
            "not-mapped",
          );
          assert.notStrictEqual(targetA, "scratch");
          assert.strictEqual(p0serverDeploys.at(-1)?.target.id, targetA);
          // The old shared mapping stays untouched instead of being reused or overwritten.
          assert.strictEqual((yield* store.getMapping(SCRATCH_PROJECT))?.targetId, "scratch");

          const startedB = yield* deploy.start({
            projectId: SCRATCH_PROJECT,
            accountId,
            sourceKind: "local-build",
            threadId: SCRATCH_B,
          });
          assert.strictEqual(startedB._tag, "started");
          if (startedB._tag !== "started") return;
          const targetB = startedB.deployment.targetName;
          assert.match(targetB, /^fix-login-bug-[a-z0-9]{1,8}$/);
          assert.notStrictEqual(targetB, targetA);
          assert.strictEqual(p0serverDeploys.at(-1)?.target.id, targetB);

          // Renaming the thread later keeps the same app rather than starting another one.
          // Other scratch deployments can evict this thread from the project history.
          for (let i = 0; i < DeployStore.MAX_RECORDS_PER_PROJECT; i++) {
            yield* store.insertRecord({ ...startedB.deployment, deploymentId: "busy-" + i });
          }
          assert.isFalse(
            (yield* store.listRecords).some((record) => record.threadId === SCRATCH_A),
          );
          threads[SCRATCH_A]!.title = "Renamed login thread";
          const redeployedA = yield* deploy.start({
            projectId: SCRATCH_PROJECT,
            accountId,
            sourceKind: "local-build",
            threadId: SCRATCH_A,
          });
          assert.strictEqual(redeployedA._tag, "started");
          if (redeployedA._tag !== "started") return;
          assert.strictEqual(redeployedA.deployment.targetName, targetA);
          assert.strictEqual(p0serverDeploys.at(-1)?.target.id, targetA);

          assert.strictEqual(
            yield* reasonOf(
              deploy.rollback({
                projectId: SCRATCH_PROJECT,
                threadId: SCRATCH_A,
                deploymentId: "busy-" + (DeployStore.MAX_RECORDS_PER_PROJECT - 1),
              }),
            ),
            "not-mapped",
          );
          const rolled = yield* deploy.rollback({
            projectId: SCRATCH_PROJECT,
            threadId: SCRATCH_A,
          });
          assert.strictEqual(rolled.deploymentId, `p0s-build/${targetA}:previous`);
          assert.strictEqual(p0serverRollbacks.at(-1)?.target.id, targetA);

          // Operations with no thread cannot guess one thread's app from the shared mapping.
          assert.strictEqual(yield* reasonOf(deploy.domains(SCRATCH_PROJECT)), "not-mapped");
          assert.deepStrictEqual(yield* deploy.domains(SCRATCH_PROJECT, SCRATCH_B), [
            { name: targetB + ".example.com" },
          ]);
          yield* attach(SCRATCH_B);
          yield* attach(SCRATCH_A);
          assert.deepStrictEqual(domainTargets, [targetB, targetA]);
          assert.strictEqual(
            yield* reasonOf(
              deploy.setEnv({
                projectId: SCRATCH_PROJECT,
                environment: "production",
                vars: { API_KEY: "value" },
              }),
            ),
            "not-mapped",
          );
          assert.strictEqual(
            yield* reasonOf(deploy.rollback({ projectId: SCRATCH_PROJECT })),
            "not-mapped",
          );
          assert.strictEqual(
            yield* reasonOf(
              deploy.start({
                projectId: SCRATCH_PROJECT,
                accountId,
                sourceKind: "local-build",
              }),
            ),
            "not-mapped",
          );
          assert.strictEqual(
            yield* reasonOf(
              deploy.linkExisting({
                projectId: SCRATCH_PROJECT,
                accountId,
                targetId: "somebody-else-app",
              }),
            ),
            "not-mapped",
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              threads[SCRATCH_A]!.title = "Fix login bug";
              threads[SCRATCH_B]!.runtimeMode = "full-access";
            }),
          ),
          Effect.ensuring(resetP0Server),
        ),
    );

    it.effect("picks another thread target instead of overwriting an existing app", () =>
      Effect.gen(function* () {
        const deploy = yield* DeployService;
        const store = yield* DeployStore.DeployStore;
        const { accountId } = yield* deploy.link({ pluginId: "p0server", token: "connect-line" });
        const taken = threadAppName("Fix login bug", SCRATCH_C);
        p0serverApps.push({ id: taken, name: taken, kind: "docker-app" });
        yield* store.setMapping({
          projectId: SCRATCH_PROJECT,
          accountId,
          targetKind: "docker-app",
          targetId: "scratch",
          targetName: "scratch",
          defaultEnvironment: "production",
        });
        const started = yield* deploy.start({
          projectId: SCRATCH_PROJECT,
          accountId,
          sourceKind: "local-build",
          threadId: SCRATCH_C,
        });
        assert.strictEqual(started._tag, "started");
        if (started._tag !== "started") return;
        assert.notStrictEqual(started.deployment.targetName, taken);
        assert.strictEqual(p0serverDeploys.at(-1)?.target.id, started.deployment.targetName);
        assert.isTrue(p0serverApps.some((app) => app.id === taken));
      }).pipe(Effect.ensuring(resetP0Server)),
    );
  });

  it("redacts only a secret long enough to mean something", () => {
    assert.strictEqual(redact("a abcd b", "abcd"), "a [redacted] b");
    assert.strictEqual(redact("a ab b", "ab"), "a ab b");
    assert.strictEqual(redact("plain", undefined), "plain");
  });

  it("needs read for reads, providers:manage for accounts, settings:write to map, operate to deploy", () => {
    const scopes = (method: string, payload: unknown = {}) =>
      RpcAuthorization.requiredScopesForRpcCall(method, payload);
    for (const method of [
      WS_METHODS.deployOverview,
      WS_METHODS.deployListProjects,
      WS_METHODS.deployStatus,
      WS_METHODS.deployLogs,
      WS_METHODS.deployDomains,
      WS_METHODS.deployServerHosts,
    ]) {
      assert.deepStrictEqual(scopes(method), [AuthOrchestrationReadScope]);
    }
    // Listing other profiles' accounts with live status is account management, not a plain read.
    assert.deepStrictEqual(scopes(WS_METHODS.deployOverview, { includeOtherProfiles: true }), [
      AuthOrchestrationReadScope,
      AuthProvidersManageScope,
    ]);
    assert.deepStrictEqual(scopes(WS_METHODS.deployOverview, { includeOtherProfiles: false }), [
      AuthOrchestrationReadScope,
    ]);
    // Restarting a deploy server on a new release is maintenance, like a p0code server update.
    assert.deepStrictEqual(scopes(WS_METHODS.deployUpdateServerHost), [
      AuthEnvironmentMaintainScope,
    ]);
    for (const method of [
      WS_METHODS.deployLink,
      WS_METHODS.deployUnlink,
      WS_METHODS.deployUpdateAccount,
      WS_METHODS.deployCliLogin,
      WS_METHODS.deployCliInstall,
    ]) {
      assert.deepStrictEqual(scopes(method), [AuthProvidersManageScope]);
    }
    assert.deepStrictEqual(scopes(WS_METHODS.deployMapProject), [AuthSettingsWriteScope]);
    assert.deepStrictEqual(scopes(WS_METHODS.deployLinkExisting), [AuthSettingsWriteScope]);
    assert.deepStrictEqual(scopes(WS_METHODS.deployDiscover, { projectId: PROJECT }), [
      AuthOrchestrationReadScope,
    ]);
    for (const method of [
      WS_METHODS.deployStart,
      WS_METHODS.deployDecideApproval,
      WS_METHODS.deployRollback,
      WS_METHODS.deploySetEnv,
    ]) {
      assert.deepStrictEqual(scopes(method), [AuthOrchestrationOperateScope]);
    }
  });
});

describe("DeployService existing app discovery", () => {
  const vercelDeploys: Array<unknown> = [];
  const vercelProjects = (account: DeployAccountRef) =>
    account.accountId === "vercel-broken"
      ? Effect.fail(new PluginError({ message: "Vercel is down." }))
      : Effect.succeed([
          {
            id: "prj_linked",
            name: `linked-${account.accountId}`,
            kind: "vercel-project" as const,
          },
          {
            id: "prj_repo",
            name: "marketing",
            kind: "vercel-project" as const,
            repository: "acme/site",
          },
          { id: "prj_other", name: "unrelated", kind: "vercel-project" as const },
          { id: "new", name: "site", kind: "vercel-project" as const, createsNew: true },
        ]);
  const fakeVercel: StartedDeployProvider = {
    ...fakeP0Deploy,
    descriptor: { id: "vercel", label: "Vercel" },
    listProjects: vercelProjects,
    deploy: (input) => {
      vercelDeploys.push(input);
      return Effect.succeed({ deploymentId: "dpl_unexpected" });
    },
  };
  const vercelAccount = (id: string, profileIds: ReadonlyArray<AccountProfileId>) => ({
    id,
    pluginId: "vercel",
    label: id,
    teamId: null,
    profileIds,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const DISCOVERED = ProjectId.make("project-discovered");

  it.layer(
    layerFor(
      [],
      Layer.succeed(BuiltinDeployProviders, [{ info: VERCEL_PROVIDER_INFO, provider: fakeVercel }]),
    ),
  )((it) => {
    it.effect(
      "finds existing apps only in the active profile's accounts and links without deploying",
      () =>
        Effect.gen(function* () {
          const deploy = yield* DeployService;
          const store = yield* DeployStore.DeployStore;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "site-" });
          yield* fs.makeDirectory(path.join(root, ".vercel"));
          yield* fs.writeFileString(
            path.join(root, ".vercel", "project.json"),
            JSON.stringify({ projectId: "prj_linked" }),
          );
          yield* fs.makeDirectory(path.join(root, ".git"));
          yield* fs.writeFileString(
            path.join(root, ".git", "config"),
            '[remote "origin"]\n\turl = git@github.com:acme/site.git\n',
          );
          projectRoots[DISCOVERED] = root;
          yield* store.insertAccount(vercelAccount("vercel-work", [WORK]));
          yield* store.insertAccount(vercelAccount("vercel-home", [HOME]));
          yield* store.insertAccount(vercelAccount("vercel-broken", [WORK]));
          yield* setActiveProfile(WORK);

          const found = yield* deploy.discover(DISCOVERED);
          assert.deepStrictEqual(
            found.targets.map((target) => [target.accountId, target.project.id, target.match]),
            [
              ["vercel-work", "prj_linked", "vercel-link"],
              ["vercel-work", "prj_repo", "repository"],
            ],
          );
          assert.deepStrictEqual(found.failures, [
            { accountId: "vercel-broken", message: "Vercel is down." },
          ]);

          // Another profile's account, an app the account does not have, and a create placeholder.
          assert.equal(
            yield* reasonOf(
              deploy.linkExisting({
                projectId: DISCOVERED,
                accountId: "vercel-home",
                targetId: "prj_linked",
              }),
            ),
            "not-in-profile",
          );
          assert.equal(
            yield* reasonOf(
              deploy.linkExisting({
                projectId: DISCOVERED,
                accountId: "vercel-work",
                targetId: "nope",
              }),
            ),
            "account-mismatch",
          );
          assert.equal(
            yield* reasonOf(
              deploy.linkExisting({
                projectId: DISCOVERED,
                accountId: "vercel-work",
                targetId: "new",
              }),
            ),
            "account-mismatch",
          );

          const mapping = yield* deploy.linkExisting({
            projectId: DISCOVERED,
            accountId: "vercel-work",
            targetId: "prj_linked",
          });
          assert.deepStrictEqual(mapping, {
            projectId: DISCOVERED,
            accountId: "vercel-work",
            targetKind: "vercel-project",
            targetId: "prj_linked",
            targetName: "linked-vercel-work",
            defaultEnvironment: "preview",
          });
          assert.deepStrictEqual(yield* store.getMapping(DISCOVERED), mapping);
          // Linking the same app again is a no-op; a different one must be unmapped first.
          assert.deepStrictEqual(
            yield* deploy.linkExisting({
              projectId: DISCOVERED,
              accountId: "vercel-work",
              targetId: "prj_linked",
            }),
            mapping,
          );
          assert.equal(
            yield* reasonOf(
              deploy.linkExisting({
                projectId: DISCOVERED,
                accountId: "vercel-work",
                targetId: "prj_repo",
              }),
            ),
            "account-mismatch",
          );
          assert.deepStrictEqual(vercelDeploys, []);
          assert.deepStrictEqual(yield* store.listRecords, []);
        }).pipe(Effect.scoped),
    );
  });
});

it.layer(
  layerFor([fakeProvider], undefined, {
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto" },
  }),
)((it) => {
  it.effect("holds a deploy from a full-access thread above the managed runtime-mode ceiling", () =>
    Effect.gen(function* () {
      const { accountId } = yield* linkAccount();
      const deploy = yield* DeployService;
      yield* deploy.mapProject({ projectId: PROJECT, mapping: target(accountId) });
      const before = calls.filter((entry) => entry.call === "deploy").length;
      const result = yield* deploy.start({
        projectId: PROJECT,
        accountId,
        sourceKind: "git",
        threadId: FULL,
      });
      assert.strictEqual(result._tag, "approval-required");
      assert.strictEqual(calls.filter((entry) => entry.call === "deploy").length, before);
    }),
  );
});
