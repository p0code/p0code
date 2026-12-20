import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CloudAgentId,
  CloudAgentOperationError,
  CloudAgentRunId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import type { ProviderCloudAgents } from "@t3tools/provider-core/server/cloudAgents";
import { defaultProviderContinuationIdentity } from "@t3tools/provider-core/server/driver";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as CloudAgentService from "./CloudAgentService.ts";

const AGENT_ID = CloudAgentId.make("bc-00000000-0000-0000-0000-000000000001");
const INSTANCE_A = ProviderInstanceId.make("cursor-work");
const INSTANCE_B = ProviderInstanceId.make("cursor-personal");
const CODEX_INSTANCE = ProviderInstanceId.make("codex-main");

interface FakeAccount {
  readonly accountKey: string;
  readonly accountLabel: string;
}

const ACCOUNT_A: FakeAccount = { accountKey: "account-a", accountLabel: "a@example.com" };
const ACCOUNT_B: FakeAccount = { accountKey: "account-b", accountLabel: "b@example.com" };

interface FakeCloudState {
  account: FakeAccount;
  readonly calls: Array<string>;
  providerAgents: Array<{ readonly id: CloudAgentId; readonly status: string }>;
}

const makeFakeCloudAgents = (state: FakeCloudState): ProviderCloudAgents => ({
  resolveAccount: () => Effect.sync(() => state.account),
  launch: () =>
    Effect.sync(() => {
      state.calls.push("launch");
      state.providerAgents = [...state.providerAgents, { id: AGENT_ID, status: "ACTIVE" }];
      return {
        id: AGENT_ID,
        name: "Fix the thing",
        status: "ACTIVE",
        latestRunId: CloudAgentRunId.make("run-1"),
        runStatus: "CREATING",
        url: "https://cursor.com/agents/bc-1",
      };
    }),
  list: () =>
    Effect.sync(() => {
      state.calls.push("list");
      return {
        agents: state.providerAgents.map((agent) => ({
          id: agent.id,
          status: agent.status,
        })),
      };
    }),
  get: (agentId) =>
    Effect.sync(() => {
      state.calls.push("get");
      return {
        id: agentId,
        name: "Fix the thing",
        status: "IDLE",
        latestRunId: CloudAgentRunId.make("run-1"),
        runStatus: "FINISHED",
        result: "Done.",
        branches: [{ repoUrl: "github.com/org/repo", branch: "cursor/fix" }],
      };
    }),
  followUp: () =>
    Effect.sync(() => {
      state.calls.push("followUp");
      return { runId: CloudAgentRunId.make("run-2"), runStatus: "CREATING" };
    }),
});

const makeInstance = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: string;
  readonly cloudAgents?: ProviderCloudAgents;
}): ProviderInstance =>
  ({
    instanceId: input.instanceId,
    driverKind: ProviderDriverKind.make(input.driverKind),
    continuationIdentity: defaultProviderContinuationIdentity({
      driverKind: ProviderDriverKind.make(input.driverKind),
      instanceId: input.instanceId,
    }),
    displayName: "Work instance",
    enabled: true,
    snapshot: {} as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
    ...(input.cloudAgents ? { cloudAgents: Effect.succeed(input.cloudAgents) } : {}),
  }) satisfies ProviderInstance;

const makeLayer = (state: FakeCloudState) => {
  const caps = makeFakeCloudAgents(state);
  const byId = new Map<ProviderInstanceId, ProviderInstance>([
    [INSTANCE_A, makeInstance({ instanceId: INSTANCE_A, driverKind: "cursor", cloudAgents: caps })],
    [INSTANCE_B, makeInstance({ instanceId: INSTANCE_B, driverKind: "cursor", cloudAgents: caps })],
    [CODEX_INSTANCE, makeInstance({ instanceId: CODEX_INSTANCE, driverKind: "codex" })],
  ]);
  const registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"] = {
    getInstance: (instanceId) => Effect.succeed(byId.get(instanceId)),
    listInstances: Effect.succeed([...byId.values()]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.die("unused"),
  };
  const deps = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "cloud-agent-service-test" }),
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, registry),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  return CloudAgentService.layer.pipe(Layer.provideMerge(deps));
};

const launchInput = {
  accountKey: ACCOUNT_A.accountKey,
  instanceId: INSTANCE_A,
  prompt: "Fix the thing",
};

describe("CloudAgentService", () => {
  it.effect("does not start remote work with an unreadable registry", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(config.stateDir, "cloud-agents.json"), "{");
        const failed = yield* service.launch(launchInput).pipe(Effect.flip);
        assert.strictEqual(failed.reason, "provider-error");
        assert.deepStrictEqual(state.calls, []);
      }).pipe(Effect.provide(makeLayer(state)));
    }),
  );

  it.effect("stamps launch origin and operates only for the originating account", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;

        const launched = yield* service.launch(launchInput);
        assert.strictEqual(launched.origin.driver, ProviderDriverKind.make("cursor"));
        assert.strictEqual(launched.origin.instanceId, INSTANCE_A);
        assert.strictEqual(launched.origin.accountKey, ACCOUNT_A.accountKey);
        assert.strictEqual(launched.origin.accountLabel, ACCOUNT_A.accountLabel);

        const detail = yield* service.get({ instanceId: INSTANCE_A, agentId: AGENT_ID });
        assert.strictEqual(detail.result, "Done.");
        assert.strictEqual(detail.origin.accountLabel, ACCOUNT_A.accountLabel);

        const followed = yield* service.followUp({
          instanceId: INSTANCE_A,
          agentId: AGENT_ID,
          prompt: "Also add tests",
        });
        assert.strictEqual(followed.runId, CloudAgentRunId.make("run-2"));
        assert.strictEqual(followed.agent.latestRunId, CloudAgentRunId.make("run-2"));

        // The registry on disk carries the origin stamp, not just memory.
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const stored = yield* fileSystem.readFileString(
          path.join(config.stateDir, "cloud-agents.json"),
        );
        assert.include(stored, ACCOUNT_A.accountKey);
        assert.include(stored, ACCOUNT_A.accountLabel);
        assert.deepStrictEqual(state.calls, ["launch", "get", "followUp"]);
      }).pipe(Effect.provide(makeLayer(state)));
    }),
  );

  it.effect("refuses get and follow-up after the instance account changes", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      const layer = makeLayer(state);
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;
        yield* service.launch(launchInput);
        state.account = ACCOUNT_B;
        const callsBefore = [...state.calls];
        const stale = yield* service.launch(launchInput).pipe(Effect.flip);
        assert.strictEqual(stale.reason, "account-mismatch");

        const getResult = yield* service
          .get({ instanceId: INSTANCE_A, agentId: AGENT_ID })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(getResult));
        if (Exit.isFailure(getResult)) {
          expect(Cause.squash(getResult.cause)).toMatchObject({ reason: "account-mismatch" });
        }

        const followResult = yield* service
          .followUp({ instanceId: INSTANCE_A, agentId: AGENT_ID, prompt: "More" })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(followResult));
        if (Exit.isFailure(followResult)) {
          expect(Cause.squash(followResult.cause)).toMatchObject({
            reason: "account-mismatch",
          });
        }

        // No provider call was made with the new account's credential.
        assert.deepStrictEqual(state.calls, callsBefore);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("allows the same account through another instance of the same driver", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;
        yield* service.launch(launchInput);
        const listed = yield* service.list({ instanceId: INSTANCE_B });
        assert.strictEqual(listed.agents[0]?.origin.instanceId, INSTANCE_A);
        const detail = yield* service.get({ instanceId: INSTANCE_B, agentId: AGENT_ID });
        assert.strictEqual(detail.origin.instanceId, INSTANCE_A);
        assert.strictEqual(detail.origin.accountKey, ACCOUNT_A.accountKey);
      }).pipe(Effect.provide(makeLayer(state)));
    }),
  );

  it.effect("excludes agents stamped to another account from list under a changed account", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;
        yield* service.launch(launchInput);

        state.account = ACCOUNT_B;
        // Even if the new account's provider list somehow returns the same id,
        // the stamp keeps it out and the registry is not re-homed.
        const listed = yield* service.list({ instanceId: INSTANCE_A });
        assert.deepStrictEqual(listed.agents, []);
        assert.strictEqual(listed.origin.accountKey, ACCOUNT_B.accountKey);

        state.account = ACCOUNT_A;
        const relisted = yield* service.list({ instanceId: INSTANCE_A });
        assert.lengthOf(relisted.agents, 1);
        assert.strictEqual(relisted.agents[0]?.origin.accountKey, ACCOUNT_A.accountKey);
      }).pipe(Effect.provide(makeLayer(state)));
    }),
  );

  it.effect("refuses agents that were not launched through p0code", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;
        const result = yield* service
          .get({ instanceId: INSTANCE_A, agentId: AGENT_ID })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          expect(Cause.squash(result.cause)).toMatchObject({ reason: "not-registered" });
        }
        assert.notInclude(state.calls, "get");
      }).pipe(Effect.provide(makeLayer(state)));
    }),
  );

  it.effect("reports unsupported providers and refuses their operations", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;

        const account = yield* service.account({ instanceId: CODEX_INSTANCE });
        assert.isFalse(account.supported);
        assert.strictEqual(account.driver, ProviderDriverKind.make("codex"));

        const operations: ReadonlyArray<Effect.Effect<unknown, CloudAgentOperationError>> = [
          service.launch({
            accountKey: ACCOUNT_A.accountKey,
            instanceId: CODEX_INSTANCE,
            prompt: "Fix",
          }),
          service.list({ instanceId: CODEX_INSTANCE }),
          service.get({ instanceId: CODEX_INSTANCE, agentId: AGENT_ID }),
          service.followUp({
            instanceId: CODEX_INSTANCE,
            agentId: AGENT_ID,
            prompt: "More",
          }),
        ];
        for (const operation of operations) {
          const result = yield* operation.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(result));
          if (Exit.isFailure(result)) {
            expect(Cause.squash(result.cause)).toMatchObject({
              reason: "unsupported-provider",
            });
          }
        }
        assert.deepStrictEqual(state.calls, []);
      }).pipe(Effect.provide(makeLayer(state)));
    }),
  );

  it.effect("fails unknown instances", () =>
    Effect.gen(function* () {
      const state: FakeCloudState = { account: ACCOUNT_A, calls: [], providerAgents: [] };
      yield* Effect.gen(function* () {
        const service = yield* CloudAgentService.CloudAgentService;
        const result = yield* service
          .account({ instanceId: ProviderInstanceId.make("missing") })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          expect(Cause.squash(result.cause)).toMatchObject({ reason: "instance-not-found" });
        }
      }).pipe(Effect.provide(makeLayer(state)));
    }),
  );
});
