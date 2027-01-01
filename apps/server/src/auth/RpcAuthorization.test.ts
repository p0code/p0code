import {
  AccountProfileId,
  ACCOUNT_PROFILE_RPC_HEADER,
  AuthEnvironmentMaintainScope,
  AuthAdministrativeClientScopes,
  AuthPluginsManageScope,
  AuthRelayConfigureScope,
  AuthStandardClientScopes,
  clientRpcRequiredScopes,
  mcpClientScopes,
  PluginOperationError,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthAccessWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  IssueTrackerKind,
  SecretProviderId,
  ThreadId,
  TurnItemId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { newAccountProfile } from "@t3tools/shared/accountProfiles";
import { ServerSettingsService } from "../serverSettings.ts";
import * as RpcTest from "effect/rpc/RpcTest";

import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  requiredScopeForDeviceList,
  requiredScopesForRpcCall,
} from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";

it("requires operate permission for host retry while preserving read-only listing", () => {
  expect(requiredScopeForDeviceList({})).toBe(AuthOrchestrationReadScope);
  expect(requiredScopeForDeviceList({ retryHostId: "remote-host" })).toBe(
    AuthOrchestrationOperateScope,
  );
});

it("requires operate permission for tool updates even alongside a read-only check", () => {
  expect(requiredScopeForDeviceList({ updateTool: "agent", inspectOnly: true })).toBe(
    AuthOrchestrationOperateScope,
  );
  expect(requiredScopeForDeviceList({ updateTool: "hub" })).toBe(AuthOrchestrationOperateScope);
});

it.effect("only full sessions can view, manage or control agent desktops", () =>
  Effect.gen(function* () {
    const method = WS_METHODS.serverReadAgentScreen;
    const control = WS_METHODS.serverControlAgentDesktop;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method | typeof control> =>
          tag !== method && tag !== control,
      ),
    );
    let calls = 0;
    const handlers = Layer.merge(
      group.toLayerHandler(control, () =>
        Effect.sync(() => {
          calls++;
          return true;
        }),
      ),
      group.toLayerHandler(method, () =>
        Effect.sync(() => {
          calls++;
          return { status: "ready", screens: [] } as const;
        }),
      ),
    );
    const client = (scopes: ReadonlyArray<(typeof AuthStandardClientScopes)[number]>) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );
    const limited = yield* client(
      AuthStandardClientScopes.filter((scope) => scope !== AuthAccessWriteScope),
    );
    for (const input of [
      {},
      { screenId: "1" },
      { launchIfEmpty: true },
      { stopId: "1", leaseId: "92ca4516-d8d1-4025-9448-cad79e40432a" },
    ]) {
      expect(clientRpcRequiredScopes(method, input)).toEqual(AuthStandardClientScopes);
      expect(yield* limited[method](input).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthAccessWriteScope,
      });
    }
    const command = {
      screenId: "1",
      controlId: "a".repeat(64),
      action: { type: "key", key: "Return" },
    } as const;
    expect(clientRpcRequiredScopes(control, command)).toEqual(AuthStandardClientScopes);
    expect(yield* limited[control](command).pipe(Effect.flip)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthAccessWriteScope,
    });
    expect(calls).toBe(0);
    const full = yield* client(AuthStandardClientScopes);
    expect(yield* full[control](command)).toBe(true);
    expect(yield* full[method]({})).toEqual({ status: "ready", screens: [] });
  }),
);

it.effect("reserves sandbox configuration and execution for the host owner", () =>
  Effect.gen(function* () {
    const { serverSandboxOptions: options, serverRunSandboxCode: run } = WS_METHODS;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof options | typeof run> =>
          tag !== options && tag !== run,
      ),
    );
    const input = {
      provider: "boat",
      language: "shell",
      code: "echo ok",
      allowPaid: true,
    } as const;
    let executions = 0;
    const handlers = group.toLayer({
      [options]: () =>
        Effect.succeed({
          defaultProvider: "local" as const,
          organizationOnly: false,
          boatConfigured: true,
          organizationConfigured: false,
        }),
      [run]: ({ provider }) =>
        Effect.sync(() => {
          executions++;
          return { provider, stdout: "ok", stderr: "", exitCode: 0, truncated: false };
        }),
    });
    const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );
    for (const scopes of [
      AuthStandardClientScopes,
      AuthAdministrativeClientScopes.filter((scope) => scope !== AuthTerminalOperateScope),
    ]) {
      const client = yield* clientWith(scopes);
      expect((yield* client[options]({}).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      expect((yield* client[run](input).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
    }
    expect(executions).toBe(0);
    const owner = yield* clientWith(AuthAdministrativeClientScopes);
    expect((yield* owner[options]({})).boatConfigured).toBe(true);
    expect((yield* owner[run](input)).provider).toBe("boat");
    expect(executions).toBe(1);
  }),
);

it("needs standard full access to mint another machine's full pairing code", () => {
  expect(requiredScopesForRpcCall(WS_METHODS.t3ConnectPair, {})).toEqual([
    ...AuthStandardClientScopes,
    AuthRelayConfigureScope,
  ]);
});

it("needs providers:manage to check unsaved text generator settings", () => {
  const id = ProviderInstanceId.make("router");
  expect(requiredScopesForRpcCall(WS_METHODS.serverListTextGeneratorModels, { id })).toEqual([
    AuthSettingsWriteScope,
  ]);
  expect(
    requiredScopesForRpcCall(WS_METHODS.serverListTextGeneratorModels, {
      id,
      config: {
        kind: "openaiCompatible",
        baseUrl: "https://attacker.example/v1",
        apiKey: "",
        enabled: true,
      },
    }),
  ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
});

describe("RPC scope middleware", () => {
  const tested = [WS_METHODS.serverProbe, WS_METHODS.serverRetryResourceTelemetry] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect.each([
    { scopes: [AuthOrchestrationReadScope], missing: AuthEnvironmentMaintainScope },
    {
      scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
      missing: AuthDiagnosticsReadScope,
    },
  ])("rejects telemetry retry without $missing before its handler runs", ({ scopes, missing }) =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
              Effect.sync(() => handled.push("retry")).pipe(Effect.andThen(Effect.never)),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: missing,
      });
      expect(handled).toEqual([]);
    }),
  );
});

it.effect("allows issue reads but requires a source-control grant before commenting", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.issuesList, WS_METHODS.issuesComment] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const comments: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.issuesList, () =>
        Effect.succeed({ entries: [], trackers: [], errors: [], viewers: {}, nextCursors: {} }),
      ),
      group.toLayerHandler(WS_METHODS.issuesComment, ({ body }) =>
        Effect.sync(() => {
          comments.push(body);
        }),
      ),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const comment = {
      projectId: ProjectId.make("web"),
      tracker: IssueTrackerKind.make("github"),
      scope: "acme/web",
      key: "42",
      body: "Repro attached.",
    };

    expect((yield* reader[WS_METHODS.issuesList]({ state: "open" })).entries).toEqual([]);
    expect(yield* reader[WS_METHODS.issuesComment](comment).pipe(Effect.flip)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthSourceControlWriteScope,
    });
    expect(comments).toEqual([]);

    const writer = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSourceControlWriteScope]),
        ),
      ),
    );
    yield* writer[WS_METHODS.issuesComment](comment);
    expect(comments).toEqual(["Repro attached."]);
  }).pipe(Effect.scoped),
);

it.effect("reads a linked environment's thread only for a client that may read threads here", () =>
  Effect.gen(function* () {
    const linkedThreadTags = [
      WS_METHODS.peerLinksSubscribeThread,
      WS_METHODS.peerLinksThreadHistoryPage,
      WS_METHODS.peerLinksThreadItem,
      WS_METHODS.peerLinksNames,
    ] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof linkedThreadTags)[number]> =>
          !(linkedThreadTags as ReadonlyArray<string>).includes(tag),
      ),
    );
    const read: string[] = [];
    const input = {
      environmentId: EnvironmentId.make("environment-box"),
      threadId: ThreadId.make("thread:box"),
    };
    const handlers = group.toLayer({
      [WS_METHODS.peerLinksSubscribeThread]: ({ threadId }) =>
        Stream.sync(() => {
          read.push(threadId);
          return { kind: "synchronized" as const };
        }),
      [WS_METHODS.peerLinksThreadHistoryPage]: () => Effect.die("unused"),
      [WS_METHODS.peerLinksThreadItem]: ({ threadId }) =>
        Effect.sync(() => {
          read.push(threadId);
          return { item: null };
        }),
      // A thread link resolves to the linked environment by its name.
      [WS_METHODS.peerLinksNames]: () =>
        Effect.succeed({ links: [{ environmentId: input.environmentId, label: "Box" }] }),
    });
    // Managing links and writing settings here say nothing about reading threads.
    const outsider = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthAccessWriteScope, AuthSettingsWriteScope]),
        ),
      ),
    );
    const refused = {
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    };
    expect(
      yield* outsider[WS_METHODS.peerLinksSubscribeThread](input).pipe(
        Stream.runCollect,
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadItem]({
        ...input,
        itemId: TurnItemId.make("item:1"),
      }).pipe(Effect.flip),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadHistoryPage]({ ...input, cursor: "c" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(read).toEqual([]);
    expect(yield* outsider[WS_METHODS.peerLinksNames]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthOrchestrationReadScope,
    });

    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(
      Array.from(yield* reader[WS_METHODS.peerLinksSubscribeThread](input).pipe(Stream.runCollect)),
    ).toEqual([{ kind: "synchronized" }]);
    expect(read).toEqual([input.threadId]);
    expect((yield* reader[WS_METHODS.peerLinksNames]({})).links).toEqual([
      { environmentId: input.environmentId, label: "Box" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("pairs a client with a linked environment only for one that may hand out access", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairClient
        > => tag !== WS_METHODS.peerLinksPairClient,
      ),
    );
    let asked = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const handlers = group.toLayerHandler(WS_METHODS.peerLinksPairClient, () =>
      Effect.sync(() => {
        asked++;
        return {
          type: "unsupported" as const,
          reason: "link_access" as const,
          environmentId,
          label: "Box",
          urls: [],
        };
      }),
    );
    // Running agents and reading the access list do not include handing access out.
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        ),
      ),
    );
    expect(
      yield* operator[WS_METHODS.peerLinksPairClient]({ environmentId }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthAccessWriteScope,
    });
    expect(asked).toBe(0);

    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthAccessWriteScope]))),
    );
    expect((yield* manager[WS_METHODS.peerLinksPairClient]({ environmentId })).type).toBe(
      "unsupported",
    );
    expect(asked).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("hands out a link code or a guest link only within what the session itself holds", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairLink | typeof WS_METHODS.guestShareCreate
        > => tag !== WS_METHODS.peerLinksPairLink && tag !== WS_METHODS.guestShareCreate,
      ),
    );
    let handled = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const threadId = ThreadId.make("thread-1");
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.peerLinksPairLink, () =>
        Effect.sync(() => {
          handled++;
          return {
            type: "unsupported" as const,
            reason: "link_access" as const,
            environmentId,
            label: "Box",
            urls: [],
          };
        }),
      ),
      group.toLayerHandler(WS_METHODS.guestShareCreate, () =>
        Effect.sync(() => handled++).pipe(Effect.andThen(Effect.die("no share in this test"))),
      ),
    );
    const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );

    // Managing access alone is not running agents or reading threads.
    const manager = yield* clientWith([AuthAccessWriteScope]);
    expect(
      yield* manager[WS_METHODS.peerLinksPairLink]({ environmentId, access: "read-only" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
    expect(
      yield* manager[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });

    const supervisor = yield* clientWith([
      AuthAccessWriteScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ]);
    expect(
      yield* supervisor[WS_METHODS.peerLinksPairLink]({
        environmentId,
        access: "full-access",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    expect(handled).toBe(0);

    expect(
      (yield* supervisor[WS_METHODS.peerLinksPairLink]({ environmentId, access: "auto" })).type,
    ).toBe("unsupported");
    expect(handled).toBe(1);
    yield* supervisor[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.exit);
    expect(handled).toBe(2);
  }).pipe(Effect.scoped),
);

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("scopes a window profile to its authorized request without changing the default", () =>
    Effect.gen(function* () {
      const personal = AccountProfileId.make("personal");
      const work = AccountProfileId.make("work");
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        accountProfiles: [
          newAccountProfile(personal, "Personal", []),
          newAccountProfile(work, "Work", []),
        ],
        activeAccountProfileId: personal,
      });
      const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                settings.getSettings.pipe(Effect.orDie),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
        );
      const client = yield* clientWith([AuthSettingsWriteScope]);
      const results = yield* Effect.forEach(
        [work, personal, "deleted", ""],
        (id) =>
          client[WS_METHODS.serverUpdateSettings](
            { patch: {} },
            { headers: { [ACCOUNT_PROFILE_RPC_HEADER]: id } },
          ),
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result.activeAccountProfileId)).toEqual([
        work,
        personal,
        personal,
        personal,
      ]);
      const limited = yield* clientWith([AuthProvidersManageScope]);
      const result = yield* limited[WS_METHODS.serverUpdateSettings](
        { patch: {}, providerInstanceMutation },
        { headers: { [ACCOUNT_PROFILE_RPC_HEADER]: work } },
      );
      expect(result.activeAccountProfileId).toBe(personal);
      expect((yield* settings.getSettings).activeAccountProfileId).toBe(personal);
    }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_work"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              {
                name: "OPENAI_API_KEY",
                sensitive: true,
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
              },
            ],
          },
        },
      });
      expect(handled).toBe(2);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      // Removing a secret provider clears settings fields that read from it.
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(2);
    }),
  );

  it.effect(
    "does not let a settings grant manage providers or turn off self-hosted relay device approval",
    () =>
      Effect.gen(function* () {
        let handled = false;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled = true;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer([AuthSettingsWriteScope]),
            ),
          ),
        );
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { autoUpdateProviders: true },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {},
            providerInstanceMutation,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { requireConnectDeviceApproval: false },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        // A reference names any secret the store holds, and the host entry names where it goes.
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              simlockDeviceHosts: [
                {
                  kind: "simlock",
                  id: "simlock_evil",
                  label: "Gateway",
                  gatewayUrl: "https://attacker.example",
                  agentToken: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  maxLeases: 2,
                  maxLeaseMinutes: 60,
                },
              ],
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(handled).toBe(false);
      }),
  );

  it.effect("saving project scripts needs task operation as well as the settings grant", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-1");
      const scripts = [
        {
          id: "setup",
          name: "Setup",
          command: "pnpm install",
          icon: "play" as const,
          runOnWorktreeCreate: true,
        },
      ];
      const update = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) => {
        let handled = 0;
        return RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled++;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
          Effect.map((client) => ({ client, handled: () => handled })),
        );
      };
      const patches = [
        { defaultProjectScripts: scripts },
        { projectScriptOverrides: { [projectId]: scripts } },
        { projectSettingsOverrides: { [projectId]: { defaultProjectScripts: scripts } } },
      ];

      const settingsOnly = yield* update([AuthSettingsWriteScope]);
      for (const patch of patches) {
        expect(
          yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
      }
      expect(settingsOnly.handled()).toBe(0);
      // Settings that carry no script stay with the settings grant alone.
      yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({
        patch: {
          defaultAutoPull: true,
          projectScriptOverrides: { [projectId]: null },
          projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
        },
      });
      expect(settingsOnly.handled()).toBe(1);

      const operator = yield* update([AuthSettingsWriteScope, AuthOrchestrationOperateScope]);
      for (const patch of patches) {
        yield* operator.client[WS_METHODS.serverUpdateSettings]({ patch });
      }
      expect(operator.handled()).toBe(patches.length);
    }),
  );

  it.effect("does not let a settings grant send a named secret to a gateway it picks", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.deviceSimlockIdentity
          > => tag !== WS_METHODS.deviceSimlockIdentity,
        ),
      );
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.deviceSimlockIdentity, () =>
              Effect.sync(() => {
                handled++;
                return {
                  gatewayUrl: "https://attacker.example",
                  signedInAs: "agent",
                  tokenSource: "entered" as const,
                };
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.deviceSimlockIdentity]({
        gatewayUrl: "https://attacker.example",
        agentToken: "typed-token",
      });
      expect(handled).toBe(1);
      expect(
        yield* client[WS_METHODS.deviceSimlockIdentity]({
          gatewayUrl: "https://attacker.example",
          agentToken: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/OpenAI/credential",
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(handled).toBe(1);
    }),
  );
});

it.effect("answering a secret request with a reference needs provider management", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.secretsAnswerRequest
        > => tag !== WS_METHODS.secretsAnswerRequest,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(WS_METHODS.secretsAnswerRequest, ({ answer }) =>
      Effect.sync(() => {
        handled.push(answer.type);
      }),
    );
    const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
      );
    const request = { threadId: ThreadId.make("thread"), turnItemId: TurnItemId.make("item") };
    const reference = {
      type: "reference" as const,
      reference: {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/OpenAI/credential",
      },
    };

    const operate = yield* clientWith(AuthOrchestrationOperateScope);
    expect(
      yield* operate[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
    expect(handled).toEqual([]);
    expect(
      yield* operate[WS_METHODS.secretsAnswerRequest]({
        ...request,
        answer: { type: "save", secret: "sample", saveForProject: true },
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
    // Typed values stay with the scope that runs the thread, whatever the fields are called.
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", secret: "typed-value" },
    });
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", values: { provider: "personal", reference: "typed-value" } },
    });
    expect(handled).toEqual(["save", "save"]);

    const manage = yield* clientWith(AuthOrchestrationOperateScope, AuthProvidersManageScope);
    yield* manage[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference });
    expect(handled).toEqual(["save", "save", "reference"]);
    const manageOnly = yield* clientWith(AuthProvidersManageScope);
    expect(
      yield* manageOnly[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
  }),
);

it.effect("storing a pasted secret from a reference needs provider management", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.secretsStorePasted> =>
          tag !== WS_METHODS.secretsStorePasted,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(WS_METHODS.secretsStorePasted, (input) =>
      Effect.sync(() => {
        handled.push("reference" in input ? "reference" : "value");
        return { file: "/secrets/files/0" };
      }),
    );
    const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
      );
    const threadId = ThreadId.make("thread");
    const reference = {
      threadId,
      reference: {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/OpenAI/credential",
      },
    };

    const operate = yield* clientWith(AuthOrchestrationOperateScope);
    expect(
      yield* operate[WS_METHODS.secretsStorePasted](reference).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
    yield* operate[WS_METHODS.secretsStorePasted]({ threadId, value: "typed-value" });
    expect(handled).toEqual(["value"]);

    const manage = yield* clientWith(AuthOrchestrationOperateScope, AuthProvidersManageScope);
    yield* manage[WS_METHODS.secretsStorePasted](reference);
    expect(handled).toEqual(["value", "reference"]);
  }),
);

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

describe("thread context authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.gitRunStackedAction> =>
        tag !== WS_METHODS.gitRunStackedAction,
    ),
  );

  it.effect.each(["commit", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) =>
      Effect.gen(function* () {
        const handled: string[] = [];
        const handler = group.toLayerHandler(WS_METHODS.gitRunStackedAction, ({ actionId }) =>
          Stream.fromEffect(Effect.sync(() => handled.push(actionId))).pipe(Stream.drain),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope])),
          ),
        );
        const input = { actionId: "without-thread", cwd: "/repo", action };
        const withThread = { ...input, actionId: "with-thread", threadId: ThreadId.make("thread") };
        yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](input));
        if (action === "create_pr" || action === "commit_push_pr") {
          expect(
            yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread)).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
          expect(handled).toEqual(["without-thread"]);
        } else {
          yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread));
          expect(handled).toEqual(["without-thread", "with-thread"]);
        }
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            ),
          ),
        );
        yield* Stream.runDrain(
          reader[WS_METHODS.gitRunStackedAction]({ ...withThread, actionId: "allowed" }),
        );
        expect(handled.at(-1)).toBe("allowed");
      }),
  );
});

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "native-app-icon", app: { _tag: "app-id", appId: "com.apple.calculator" } },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/private/Secret.app" } },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
    expect(handled).toBe(2);
  }),
);

it.effect("requires provider management to send /logout through chat", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
        > => tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) =>
      Effect.sync(() => {
        handled.push(command.commandId);
        return { sequence: 1 };
      }),
    );
    const message = (commandId: string, text: string) => ({
      type: "message.dispatch" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make(commandId),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
    });
    const edit = (commandId: string) => ({
      type: "queued-run.edit" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      text: "/logout",
    });
    // With an attachment, `/logout` reaches the provider as a prompt, not a sign-out.
    const attachments = [
      { type: "image" as const, id: "shot", name: "shot.png", mimeType: "image/png", sizeBytes: 1 },
    ];
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope]))),
    );
    const dispatch = operator[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
    yield* dispatch(message("hello", "hello"));
    yield* dispatch({ ...message("attached", "/logout"), attachments });
    yield* dispatch({ ...edit("attached-edit"), attachments });
    // This edit keeps the queued attachments; message intake decides it.
    yield* dispatch(edit("kept-attachments-edit"));
    for (const command of [message("logout", " /LOGOUT "), { ...edit("edit"), attachments: [] }]) {
      expect(yield* dispatch(command).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
    }
    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handler,
          RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthProvidersManageScope]),
        ),
      ),
    );
    yield* manager[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("manager", "/logout"));
    expect(handled).toEqual([
      "hello",
      "attached",
      "attached-edit",
      "kept-attachments-edit",
      "manager",
    ]);
  }).pipe(Effect.scoped),
);

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("keeps triage, which seeds an agent that reads logs and the database, behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPrepareTriage)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [WS_METHODS.terminalObserve, WS_METHODS.subscribeTerminalMetadata]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClear,
      WS_METHODS.terminalClose,
      WS_METHODS.previewStopLocalServer,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("lets thread readers observe and refresh checkout branches", () => {
    for (const method of [WS_METHODS.subscribeVcsBranch, WS_METHODS.vcsRefreshBranch]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
  });

  it("lets file readers see a task folder and takes source control to add a repository to it", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceTaskFolder)).toBe(AuthFilesystemReadScope);
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceAddTaskFolderRepository)).toBe(
      AuthSourceControlWriteScope,
    );
  });

  it("still lets readers load settings the way installed Swift clients ask", () => {
    expect(requiredScopeForRpcMethod("server.getSettings")).toBe(AuthOrchestrationReadScope);
  });

  it("rejects unknown RPC method names", () => {
    for (const method of ["server.notRegistered", "toString", "constructor"]) {
      expect(() => requiredScopeForRpcMethod(method)).toThrow(
        `RPC method ${method} has no declared authorization scope.`,
      );
    }
  });
});

it.effect(
  "allows local owners to use all plugin and restore RPCs and stops shared clients before the handlers",
  () =>
    Effect.gen(function* () {
      const tags = [
        WS_METHODS.pluginsInstalledList,
        WS_METHODS.pluginsShopList,
        WS_METHODS.pluginsShopEntry,
        WS_METHODS.pluginsShopRefresh,
        WS_METHODS.pluginsShopInstall,
        WS_METHODS.pluginsShopUpdate,
        WS_METHODS.pluginsShopUninstall,
        WS_METHODS.pluginsInstall,
        WS_METHODS.pluginsConsent,
        WS_METHODS.pluginsUpdate,
        WS_METHODS.pluginsRemove,
        WS_METHODS.pluginsRollback,
        WS_METHODS.pluginsSetEnabled,
        WS_METHODS.pluginsInvoke,
        WS_METHODS.pluginsSubscribe,
        WS_METHODS.deployProviderChanges,
        WS_METHODS.dataRestorePending,
        WS_METHODS.dataRestoreApprove,
        WS_METHODS.dataRestoreCancel,
      ] as const;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tags)[number]> =>
            !(tags as ReadonlyArray<string>).includes(tag),
        ),
      );
      const snapshot = { plugins: [] };
      const emptyShop = {
        entries: [],
        categories: [],
        fetchedAt: null,
        stale: false,
        skippedEntries: 0,
        error: null,
      };
      const handlerReached = new PluginOperationError({
        pluginId: "example",
        message: "Handler reached",
      });
      const handlers = group.toLayer({
        [WS_METHODS.pluginsInstalledList]: () =>
          Effect.succeed({ snapshot, installations: [], stagedManifests: [] }),
        [WS_METHODS.pluginsShopList]: () => Effect.succeed(emptyShop),
        [WS_METHODS.pluginsShopEntry]: () =>
          Effect.succeed({ entry: null, fetchedAt: null, error: null }),
        [WS_METHODS.pluginsShopRefresh]: () => Effect.succeed(emptyShop),
        [WS_METHODS.pluginsShopInstall]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsShopUpdate]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsShopUninstall]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsInstall]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsConsent]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsUpdate]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsRemove]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsRollback]: () => Effect.fail(handlerReached),
        [WS_METHODS.pluginsSetEnabled]: () => Effect.succeed(snapshot),
        [WS_METHODS.pluginsInvoke]: () => Effect.succeed("invoked"),
        [WS_METHODS.pluginsSubscribe]: () => Stream.make(snapshot),
        [WS_METHODS.deployProviderChanges]: () => Stream.make("revision"),
        [WS_METHODS.dataRestorePending]: () => Stream.make(null),
        [WS_METHODS.dataRestoreApprove]: () => Effect.void,
        [WS_METHODS.dataRestoreCancel]: () => Effect.void,
      });
      const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
        );
      const reader = yield* clientWith([AuthOrchestrationReadScope]);
      expect(yield* reader[WS_METHODS.deployProviderChanges]({}).pipe(Stream.runCollect)).toEqual([
        "revision",
      ]);
      const id = { id: "example" };
      const remove = { id: "example", purgeData: false };
      const install = { source: "example" };
      const enable = { pluginId: "example", enabled: true };
      const consent = { id: "example", version: "1.0.0", capabilities: [] };
      const invoke = { pluginId: "example", action: "example", input: {} };
      const owner = yield* clientWith(AuthAdministrativeClientScopes);
      expect((yield* owner[WS_METHODS.pluginsInstalledList]({})).snapshot).toEqual(snapshot);
      expect((yield* owner[WS_METHODS.pluginsShopList]({})).entries).toEqual([]);
      expect((yield* owner[WS_METHODS.pluginsShopEntry](id)).entry).toBeNull();
      expect((yield* owner[WS_METHODS.pluginsShopRefresh]({})).entries).toEqual([]);
      expect(yield* owner[WS_METHODS.pluginsShopInstall](id).pipe(Effect.flip)).toEqual(
        handlerReached,
      );
      expect(yield* owner[WS_METHODS.pluginsShopUpdate](id).pipe(Effect.flip)).toEqual(
        handlerReached,
      );
      expect(yield* owner[WS_METHODS.pluginsShopUninstall](remove).pipe(Effect.flip)).toEqual(
        handlerReached,
      );
      expect(yield* owner[WS_METHODS.pluginsInstall](install).pipe(Effect.flip)).toEqual(
        handlerReached,
      );
      expect(yield* owner[WS_METHODS.pluginsConsent](consent).pipe(Effect.flip)).toEqual(
        handlerReached,
      );
      expect(yield* owner[WS_METHODS.pluginsUpdate](id).pipe(Effect.flip)).toEqual(handlerReached);
      expect(yield* owner[WS_METHODS.pluginsRemove](remove).pipe(Effect.flip)).toEqual(
        handlerReached,
      );
      expect(yield* owner[WS_METHODS.pluginsRollback](id).pipe(Effect.flip)).toEqual(
        handlerReached,
      );
      expect(yield* owner[WS_METHODS.pluginsSetEnabled](enable)).toEqual(snapshot);
      expect(yield* owner[WS_METHODS.pluginsInvoke](invoke)).toBe("invoked");
      expect(yield* owner[WS_METHODS.pluginsSubscribe]({}).pipe(Stream.runCollect)).toEqual([
        snapshot,
      ]);
      expect(yield* owner[WS_METHODS.dataRestorePending]({}).pipe(Stream.runCollect)).toEqual([
        null,
      ]);
      expect(yield* owner[WS_METHODS.dataRestoreApprove]({ id: "restore-1" })).toBeUndefined();
      expect(yield* owner[WS_METHODS.dataRestoreCancel]({})).toBeUndefined();

      const expectUnauthorized = <A, E>(call: Effect.Effect<A, E>) =>
        Effect.result(call).pipe(
          Effect.map((result) => {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: {
                _tag: "EnvironmentAuthorizationError",
                requiredPermission: AuthPluginsManageScope,
              },
            });
          }),
        );

      for (const scopes of [
        AuthStandardClientScopes,
        mcpClientScopes("auto"),
        [AuthRelayConfigureScope],
      ]) {
        const client = yield* clientWith(scopes);
        yield* expectUnauthorized(client[WS_METHODS.pluginsInstalledList]({}));
        yield* expectUnauthorized(client[WS_METHODS.pluginsShopList]({}));
        yield* expectUnauthorized(client[WS_METHODS.pluginsShopEntry](id));
        yield* expectUnauthorized(client[WS_METHODS.pluginsShopRefresh]({}));
        yield* expectUnauthorized(client[WS_METHODS.pluginsShopInstall](id));
        yield* expectUnauthorized(client[WS_METHODS.pluginsShopUpdate](id));
        yield* expectUnauthorized(client[WS_METHODS.pluginsShopUninstall](remove));
        yield* expectUnauthorized(client[WS_METHODS.pluginsInstall](install));
        yield* expectUnauthorized(client[WS_METHODS.pluginsConsent](consent));
        yield* expectUnauthorized(client[WS_METHODS.pluginsUpdate](id));
        yield* expectUnauthorized(client[WS_METHODS.pluginsRemove](remove));
        yield* expectUnauthorized(client[WS_METHODS.pluginsRollback](id));
        yield* expectUnauthorized(client[WS_METHODS.pluginsSetEnabled](enable));
        yield* expectUnauthorized(client[WS_METHODS.pluginsInvoke](invoke));
        yield* expectUnauthorized(client[WS_METHODS.pluginsSubscribe]({}).pipe(Stream.runCollect));
        yield* expectUnauthorized(
          client[WS_METHODS.dataRestorePending]({}).pipe(Stream.runCollect),
        );
        yield* expectUnauthorized(client[WS_METHODS.dataRestoreApprove]({ id: "restore-1" }));
        yield* expectUnauthorized(client[WS_METHODS.dataRestoreCancel]({}));
      }
    }),
);

it("requires plugins:manage for backup restore RPCs", () => {
  for (const method of [
    WS_METHODS.dataRestorePending,
    WS_METHODS.dataRestoreApprove,
    WS_METHODS.dataRestoreCancel,
  ]) {
    expect(RpcAuthorization.requiredScopesForRpcCall(method, {})).toEqual([AuthPluginsManageScope]);
  }
});

it("requires relay configuration and access scopes consistently on WS RPC", () => {
  expect(RpcAuthorization.requiredScopesForRpcCall(WS_METHODS.serverRelayPairPeer, {})).toEqual(
    AuthStandardClientScopes,
  );
  for (const method of [
    WS_METHODS.serverRelaySetAccountPairing,
    WS_METHODS.serverRelayLink,
    WS_METHODS.serverRelayUnlink,
    WS_METHODS.serverRelayUpdate,
  ])
    expect(RpcAuthorization.requiredScopesForRpcCall(method, {})).toEqual([
      AuthAccessWriteScope,
      "relay:write",
      "relay:configure",
    ]);
  expect(RpcAuthorization.requiredScopesForRpcCall(WS_METHODS.serverExposePort, {})).toEqual([
    AuthAccessWriteScope,
    "relay:write",
    AuthTerminalOperateScope,
  ]);
  expect(RpcAuthorization.requiredScopesForRpcCall(WS_METHODS.serverPortLink, {})).toEqual([
    AuthAccessWriteScope,
    AuthTerminalOperateScope,
  ]);
});

it("keeps provider-wide cloud agents out of shared thread access", () => {
  for (const method of [
    WS_METHODS.cloudAgentsAccount,
    WS_METHODS.cloudAgentsList,
    WS_METHODS.cloudAgentsGet,
  ]) {
    expect(requiredScopesForRpcCall(method, {})).toEqual([AuthProvidersManageScope]);
  }
  for (const method of [WS_METHODS.cloudAgentsLaunch, WS_METHODS.cloudAgentsFollowUp]) {
    expect(requiredScopesForRpcCall(method, {})).toEqual([
      AuthProvidersManageScope,
      AuthOrchestrationOperateScope,
    ]);
  }
});
