import {
  CloudAgentAccountInput,
  CloudAgentAccountResult,
  CloudAgentDetail,
  CloudAgentFollowUpInput,
  CloudAgentFollowUpResult,
  CloudAgentGetInput,
  CloudAgentId,
  CloudAgentLaunchInput,
  CloudAgentListInput,
  CloudAgentListResult,
  CloudAgentOperationError,
  CloudAgentOrigin,
  CloudAgentRunId,
  CloudAgentSummary,
  ProviderInstanceId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type {
  ProviderCloudAgentSummary,
  ProviderCloudAgents,
} from "@t3tools/provider-core/server/cloudAgents";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerConfig from "../config.ts";

const REGISTRY_FILE_NAME = "cloud-agents.json";

const StoredRegistry = Schema.Struct({
  version: Schema.Literal(1),
  agents: Schema.Array(CloudAgentSummary),
});

const decodeRegistry = Schema.decodeEffect(Schema.fromJsonString(StoredRegistry));
const encodeRegistry = Schema.encodeEffect(Schema.fromJsonString(StoredRegistry));

export class CloudAgentService extends Context.Service<
  CloudAgentService,
  {
    readonly account: (
      input: CloudAgentAccountInput,
    ) => Effect.Effect<CloudAgentAccountResult, CloudAgentOperationError>;
    readonly list: (
      input: CloudAgentListInput,
    ) => Effect.Effect<CloudAgentListResult, CloudAgentOperationError>;
    readonly launch: (
      input: CloudAgentLaunchInput,
    ) => Effect.Effect<CloudAgentSummary, CloudAgentOperationError>;
    readonly get: (
      input: CloudAgentGetInput,
    ) => Effect.Effect<CloudAgentDetail, CloudAgentOperationError>;
    readonly followUp: (
      input: CloudAgentFollowUpInput,
    ) => Effect.Effect<CloudAgentFollowUpResult, CloudAgentOperationError>;
  }
>()("p0/cloudAgents/CloudAgentService") {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registryPath = path.join(config.stateDir, REGISTRY_FILE_NAME);
  let agents = new Map<string, CloudAgentSummary>();
  let loadFailed = false;
  const lock = yield* Semaphore.make(1);

  const ensureLoaded = yield* Effect.cached(
    fileSystem.readFileString(registryPath).pipe(
      Effect.flatMap((raw) =>
        decodeRegistry(raw).pipe(
          Effect.tap((registry) =>
            Effect.sync(() => {
              for (const agent of registry.agents) agents.set(String(agent.id), agent);
            }),
          ),
          Effect.asVoid,
        ),
      ),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          loadFailed = true;
        }).pipe(
          Effect.tap(() =>
            Effect.logError(
              "Cloud agent registry could not be read; cloud agent operations are refused",
              cause,
            ),
          ),
        ),
      ),
    ),
  );

  // Publish the new ownership map only after its atomic write succeeds.
  const persistLocked = (next: Map<string, CloudAgentSummary>) =>
    encodeRegistry({ version: 1, agents: [...next.values()] }).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: registryPath, contents })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        () =>
          new CloudAgentOperationError({
            operation: "save",
            reason: "provider-error",
            detail:
              "Could not save the cloud agent registry. A remote action may have succeeded. Refresh before retrying.",
          }),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          agents = next;
        }),
      ),
      Effect.uninterruptible,
    );

  const withContext =
    (operation: string, instanceId?: ProviderInstanceId, agentId?: CloudAgentId) =>
    (error: CloudAgentOperationError): CloudAgentOperationError =>
      error.instanceId !== undefined || error.agentId !== undefined
        ? error
        : new CloudAgentOperationError({
            operation: error.operation,
            reason: error.reason,
            detail: error.detail,
            ...(instanceId ? { instanceId } : {}),
            ...(agentId ? { agentId } : {}),
            ...(error.status !== undefined ? { status: error.status } : {}),
            cause: error,
          });

  const resolveInstance = (operation: string, instanceId: ProviderInstanceId) =>
    instances.getInstance(instanceId).pipe(
      Effect.filterOrFail(
        (instance): instance is ProviderInstance => instance !== undefined,
        () =>
          new CloudAgentOperationError({
            operation,
            reason: "instance-not-found",
            detail: "No provider instance exists with that id on this device.",
            instanceId,
          }),
      ),
    );

  const requireCloudAgents = (
    operation: string,
    instance: ProviderInstance,
  ): Effect.Effect<ProviderCloudAgents, CloudAgentOperationError> =>
    instance.cloudAgents
      ? instance.cloudAgents
      : Effect.fail(
          new CloudAgentOperationError({
            operation,
            reason: "unsupported-provider",
            detail: `${instance.driverKind} instances do not offer provider-hosted cloud agents.`,
            instanceId: instance.instanceId,
          }),
        );

  const currentOrigin = (
    operation: string,
    instance: ProviderInstance,
    cloudAgents: ProviderCloudAgents,
  ): Effect.Effect<CloudAgentOrigin, CloudAgentOperationError> =>
    cloudAgents.resolveAccount().pipe(
      Effect.map((account): CloudAgentOrigin => ({
        driver: instance.driverKind,
        instanceId: instance.instanceId,
        ...(instance.displayName ? { instanceDisplayName: instance.displayName } : {}),
        accountKey: account.accountKey,
        accountLabel: account.accountLabel,
      })),
      Effect.mapError(withContext(operation, instance.instanceId)),
    );

  const originLabel = (origin: CloudAgentOrigin): string =>
    origin.instanceDisplayName
      ? `${origin.instanceDisplayName} (${origin.driver}) · ${origin.accountLabel}`
      : `${origin.driver} · ${origin.accountLabel}`;

  const toSummary = (
    summary: ProviderCloudAgentSummary,
    origin: CloudAgentOrigin,
  ): CloudAgentSummary => ({
    id: summary.id,
    ...(summary.name ? { name: summary.name } : {}),
    status: summary.status,
    ...(summary.latestRunId ? { latestRunId: summary.latestRunId } : {}),
    ...(summary.runStatus ? { runStatus: summary.runStatus } : {}),
    ...(summary.url ? { url: summary.url } : {}),
    ...(summary.createdAt ? { createdAt: summary.createdAt } : {}),
    ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
    origin,
  });

  const registryUnavailable = (operation: string, instanceId: ProviderInstanceId) =>
    new CloudAgentOperationError({
      operation,
      reason: "provider-error",
      detail:
        "The cloud agent registry on this device could not be read, so cloud agent operations are refused.",
      instanceId,
    });

  /**
   * The account lock: an agent may be operated on only by an instance of its
   * originating driver whose current account fingerprint matches the stamp
   * taken at launch. Checked before any provider call is made.
   */
  const verifyRegistered = Effect.fn("CloudAgentService.verifyRegistered")(function* (
    operation: string,
    instance: ProviderInstance,
    origin: CloudAgentOrigin,
    agentId: CloudAgentId,
  ) {
    yield* ensureLoaded;
    if (loadFailed) return yield* registryUnavailable(operation, instance.instanceId);
    const stored = agents.get(String(agentId));
    if (stored === undefined) {
      return yield* new CloudAgentOperationError({
        operation,
        reason: "not-registered",
        detail:
          "This cloud agent was not launched through p0code on this device, so p0code will not operate on it.",
        instanceId: instance.instanceId,
        agentId,
      });
    }
    if (stored.origin.driver !== origin.driver || stored.origin.accountKey !== origin.accountKey) {
      return yield* new CloudAgentOperationError({
        operation,
        reason: "account-mismatch",
        detail:
          stored.origin.accountKey === origin.accountKey
            ? `This cloud agent belongs to ${originLabel(stored.origin)}; it cannot be operated on through ${instance.driverKind}.`
            : `This cloud agent was launched on ${originLabel(stored.origin)}. This instance is now signed in as ${origin.accountLabel}. Sign this instance back in as ${stored.origin.accountLabel} to operate on it, or launch a new cloud agent.`,
        instanceId: instance.instanceId,
        agentId,
      });
    }
    return stored;
  });

  const remember = (agent: CloudAgentSummary) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const existing = agents.get(agent.id);
        if (
          existing &&
          (existing.origin.driver !== agent.origin.driver ||
            existing.origin.accountKey !== agent.origin.accountKey)
        ) {
          return yield* new CloudAgentOperationError({
            operation: "save",
            reason: "account-mismatch",
            detail: "This agent already belongs to another provider account.",
            instanceId: agent.origin.instanceId,
            agentId: agent.id,
          });
        }
        const updated = existing ? { ...agent, origin: existing.origin } : agent;
        yield* persistLocked(new Map(agents).set(agent.id, updated));
        return updated;
      }),
    );

  const account = Effect.fn("CloudAgentService.account")(function* (input: CloudAgentAccountInput) {
    const instance = yield* resolveInstance("account", input.instanceId);
    const base: CloudAgentAccountResult = {
      instanceId: instance.instanceId,
      driver: instance.driverKind,
      ...(instance.displayName ? { instanceDisplayName: instance.displayName } : {}),
      supported: instance.cloudAgents !== undefined,
    };
    if (instance.cloudAgents === undefined) return base;
    const origin = yield* currentOrigin("account", instance, yield* instance.cloudAgents);
    return {
      ...base,
      accountKey: origin.accountKey,
      accountLabel: origin.accountLabel,
    };
  });

  const launch = Effect.fn("CloudAgentService.launch")(function* (input: CloudAgentLaunchInput) {
    const operation = "launch";
    const instance = yield* resolveInstance(operation, input.instanceId);
    const cloudAgents = yield* requireCloudAgents(operation, instance);
    const origin = yield* currentOrigin(operation, instance, cloudAgents);
    yield* ensureLoaded;
    if (loadFailed) return yield* registryUnavailable(operation, instance.instanceId);
    if (input.accountKey !== origin.accountKey) {
      return yield* new CloudAgentOperationError({
        operation,
        reason: "account-mismatch",
        detail: "The provider account changed. Refresh the account before launching.",
        instanceId: instance.instanceId,
      });
    }
    const summary = yield* cloudAgents
      .launch({
        prompt: input.prompt,
        ...(input.name ? { name: input.name } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.autoCreatePR !== undefined ? { autoCreatePR: input.autoCreatePR } : {}),
        ...(input.workOnCurrentBranch !== undefined
          ? { workOnCurrentBranch: input.workOnCurrentBranch }
          : {}),
        ...(input.repositories ? { repositories: input.repositories } : {}),
      })
      .pipe(Effect.mapError(withContext(operation, instance.instanceId)));
    return yield* remember(toSummary(summary, origin));
  });

  const list = Effect.fn("CloudAgentService.list")(function* (input: CloudAgentListInput) {
    const operation = "list";
    const instance = yield* resolveInstance(operation, input.instanceId);
    const cloudAgents = yield* requireCloudAgents(operation, instance);
    const origin = yield* currentOrigin(operation, instance, cloudAgents);
    const result = yield* cloudAgents
      .list({
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      })
      .pipe(Effect.mapError(withContext(operation, instance.instanceId)));
    yield* ensureLoaded;
    if (loadFailed) return yield* registryUnavailable(operation, instance.instanceId);
    const listed: CloudAgentSummary[] = [];
    yield* lock.withPermits(1)(
      Effect.suspend(() => {
        const next = new Map(agents);
        let changed = false;
        for (const summary of result.agents) {
          const existing = next.get(String(summary.id));
          // Never re-home or surface an agent stamped to another driver or account.
          if (
            existing !== undefined &&
            (existing.origin.driver !== origin.driver ||
              existing.origin.accountKey !== origin.accountKey)
          ) {
            continue;
          }
          const agent = toSummary(summary, existing?.origin ?? origin);
          if (existing === undefined || !Equal.equals(existing, agent)) {
            next.set(String(agent.id), agent);
            changed = true;
          }
          listed.push(agent);
        }
        return changed ? persistLocked(next) : Effect.void;
      }),
    );
    return {
      origin,
      agents: listed,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    } satisfies CloudAgentListResult;
  });

  const get = Effect.fn("CloudAgentService.get")(function* (input: CloudAgentGetInput) {
    const operation = "get";
    const instance = yield* resolveInstance(operation, input.instanceId);
    const cloudAgents = yield* requireCloudAgents(operation, instance);
    const origin = yield* currentOrigin(operation, instance, cloudAgents);
    const stored = yield* verifyRegistered(operation, instance, origin, input.agentId);
    const detail = yield* cloudAgents
      .get(input.agentId)
      .pipe(Effect.mapError(withContext(operation, instance.instanceId, input.agentId)));
    if (detail.id !== input.agentId) {
      return yield* new CloudAgentOperationError({
        operation,
        reason: "provider-error",
        detail: "The provider returned a different cloud agent.",
      });
    }
    const refreshed: CloudAgentSummary = {
      id: detail.id,
      ...(detail.name ? { name: detail.name } : {}),
      status: detail.status,
      ...(detail.latestRunId ? { latestRunId: CloudAgentRunId.make(detail.latestRunId) } : {}),
      ...(detail.runStatus ? { runStatus: detail.runStatus } : {}),
      ...(detail.url ? { url: detail.url } : {}),
      ...(detail.createdAt ? { createdAt: detail.createdAt } : {}),
      ...(detail.updatedAt ? { updatedAt: detail.updatedAt } : {}),
      origin: stored.origin,
    };
    yield* remember(refreshed);
    return {
      ...refreshed,
      ...(detail.result !== undefined ? { result: detail.result } : {}),
      ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
      ...(detail.branches !== undefined ? { branches: detail.branches } : {}),
      ...(detail.repositories !== undefined ? { repositories: detail.repositories } : {}),
      ...(detail.autoCreatePR !== undefined ? { autoCreatePR: detail.autoCreatePR } : {}),
    } satisfies CloudAgentDetail;
  });

  const followUp = Effect.fn("CloudAgentService.followUp")(function* (
    input: CloudAgentFollowUpInput,
  ) {
    const operation = "followUp";
    const instance = yield* resolveInstance(operation, input.instanceId);
    const cloudAgents = yield* requireCloudAgents(operation, instance);
    const origin = yield* currentOrigin(operation, instance, cloudAgents);
    const stored = yield* verifyRegistered(operation, instance, origin, input.agentId);
    const result = yield* cloudAgents
      .followUp({
        agentId: input.agentId,
        prompt: input.prompt,
        ...(input.mode ? { mode: input.mode } : {}),
      })
      .pipe(Effect.mapError(withContext(operation, instance.instanceId, input.agentId)));
    const refreshed: CloudAgentSummary = {
      ...stored,
      ...(result.runId ? { latestRunId: CloudAgentRunId.make(result.runId) } : {}),
      ...(result.runStatus ? { runStatus: result.runStatus } : {}),
    };
    yield* remember(refreshed);
    return {
      agent: refreshed,
      ...(result.runId ? { runId: CloudAgentRunId.make(result.runId) } : {}),
      ...(result.runStatus ? { runStatus: result.runStatus } : {}),
    } satisfies CloudAgentFollowUpResult;
  });

  return CloudAgentService.of({ account, list, launch, get, followUp });
});

export const layer = Layer.effect(CloudAgentService, make);
