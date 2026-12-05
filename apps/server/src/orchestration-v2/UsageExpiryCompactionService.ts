import { resolveIdleCompaction, resolveProjectProviderInstanceEnabled } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { expiringUsageLeft, idleCompactionCandidate } from "./IdleCompaction.ts";
import { dispatchIdleCompaction, readIdleCompactionRecords } from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const SWEEP_EVERY = Duration.minutes(5);
// Compaction is lossy, so leave threads nobody has touched in a week alone.
const RECENT_MS = 7 * 24 * 60 * 60_000;

/**
 * Spends quota that would otherwise lapse: while a Claude account's weekly or
 * monthly window is about to reset with usage left, compacts its large idle
 * threads, so returning to them costs less of the next window. At most one per
 * instance per sweep, so the next sweep sees what the last one used.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;

  const sweep = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const accounts = new Map(
      (yield* registry.getProviders).flatMap((provider) =>
        provider.driver === "claudeAgent" &&
        provider.enabled &&
        provider.usageLimits !== undefined &&
        resolveIdleCompaction(current, provider.instanceId) !== "off" &&
        // A model-scoped window can be the one expiring, so each thread is checked with its model.
        provider.usageLimits.windows.some(
          (window) => window.resetsAt !== undefined && Date.parse(window.resetsAt) > nowMs,
        )
          ? [[provider.instanceId, provider.usageLimits] as const]
          : [],
      ),
    );
    if (accounts.size === 0) return;
    const threads = (yield* projections.listActiveThreads())
      .filter(
        (thread) =>
          thread.settledAt === null && nowMs - DateTime.toEpochMillis(thread.updatedAt) < RECENT_MS,
      )
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      );
    for (const { id } of threads) {
      if (accounts.size === 0) return;
      const thread = yield* projections.getThread(id);
      const limits = accounts.get(thread.providerInstanceId);
      if (
        limits === undefined ||
        !expiringUsageLeft(limits, thread.modelSelection.model, nowMs) ||
        !resolveProjectProviderInstanceEnabled(current, thread.projectId, thread.providerInstanceId)
      )
        continue;
      const records = yield* readIdleCompactionRecords(projections, thread);
      const candidate = records === null ? null : idleCompactionCandidate(records, nowMs);
      if (candidate === null) continue;
      yield* dispatchIdleCompaction(orchestrator, id, candidate.runId);
      accounts.delete(thread.providerInstanceId);
    }
  }).pipe(Effect.catch((cause) => Effect.logWarning("usage expiry compaction skipped", { cause })));

  const start = Effect.fn("UsageExpiryCompactionService.start")(function* () {
    yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_EVERY))));
  });
  return { start };
});
