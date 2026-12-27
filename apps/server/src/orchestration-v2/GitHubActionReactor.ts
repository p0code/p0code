import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import {
  SourceControlProviderKind,
  CommandId,
  type GitHubActionWatch,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { forkParked } from "../serverActivation.ts";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import { parseRunUrl } from "./githubActionWatch.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";

const lifetime = 24 * 60 * 60 * 1000;

export const makeSweep = Effect.fn("GitHubActionReactor.makeSweep")(function* (
  read: NonNullable<SourceControlDriverInstance["readActionRun"]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStoreV2;
  const engine = yield* OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;

  // Only conditional-read and retry hints are transient. Watch ownership lives on the thread.
  const hints = new Map<string, { etag?: string; retryAt?: number; failures?: number }>();

  const sync = Effect.fn("GitHubActionReactor.sync")(function* (
    threadId: ThreadId,
    watch: GitHubActionWatch,
  ) {
    yield* engine.dispatch({
      type: "thread.github-action.sync",
      commandId: CommandId.make("server:github-action:" + (yield* random.uuidV4())),
      threadId,
      watch,
    });
  });

  const check = Effect.fn("GitHubActionReactor.check")(function* (
    threadId: ThreadId,
    watch: GitHubActionWatch,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const end = (conclusion: string) =>
      sync(threadId, { ...watch, status: "completed", conclusion });
    if (!(Date.parse(watch.startedAt) + lifetime > now)) return yield* end("expired");
    const prior = hints.get(watch.id);
    if ((prior?.retryAt ?? 0) > now) return;
    const target = parseRunUrl(watch.url);
    if (!target) return yield* end("unavailable");
    const result = yield* read({
      owner: target.owner,
      repo: target.repo,
      runId: target.runId,
      ...(prior?.etag ? { etag: prior.etag } : {}),
    }).pipe(Effect.result);
    if (result._tag === "Failure") {
      const error = result.failure;
      const failures = (prior?.failures ?? 0) + 1;
      if (failures >= 6 || !["rate-limited", "unavailable", "not-found"].includes(error.reason))
        return yield* end("unavailable");
      hints.set(watch.id, {
        failures,
        retryAt: Math.max(error.retryAt ?? 0, now + 15000 * 2 ** (failures - 1)),
      });
      return;
    }
    const run = result.success;
    if (run === null) return;
    // A rerun keeps its URL. GitHub can still return the previous attempt after a restart.
    if (run.runAttempt < (watch.runAttempt ?? 1)) {
      hints.set(watch.id, run.etag ? { etag: run.etag } : {});
      return;
    }
    const name = run.name.replace(/\s+/g, " ").trim().slice(0, 160) || watch.name;
    if (
      run.runAttempt !== watch.runAttempt ||
      run.status !== watch.status ||
      name !== watch.name ||
      run.headSha !== watch.headSha ||
      run.conclusion !== null
    ) {
      yield* sync(threadId, {
        ...watch,
        name,
        runAttempt: run.runAttempt,
        headSha: run.headSha,
        status: run.status,
        conclusion: run.conclusion,
      });
    }
    // Don't cache a response until its projection (and possible wake) committed.
    hints.set(watch.id, run.etag ? { etag: run.etag } : {});
  });

  return Effect.fn("GitHubActionReactor.sweep")(function* () {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.githubActionRuns[0].conclusion') END) = 'null'
    `;
    const active = new Set<string>();
    yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          const thread = yield* projections.getThread(ThreadId.make(row.thread_id));
          if (thread.handoff?.state === "departing" || thread.handoff?.state === "departed") return;
          for (const watch of thread.githubActionRuns ?? []) {
            if (watch.conclusion !== null) continue;
            active.add(watch.id);
            yield* check(thread.id, watch);
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not sync GitHub Actions watch", row.thread_id, error._tag),
          ),
        ),
      { concurrency: 4, discard: true },
    );
    for (const key of hints.keys()) if (!active.has(key)) hints.delete(key);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const drivers = yield* SourceControlDrivers;
    const sweep = yield* makeSweep((input) =>
      Effect.gen(function* () {
        const driver = yield* drivers.get(SourceControlProviderKind.make("github"));
        if (!driver?.readActionRun) return yield* Effect.fail({ reason: "access" });
        return yield* driver.readActionRun(input);
      }),
    );
    yield* forkParked(
      sweep().pipe(
        Effect.catch(() => Effect.logWarning("Failed to read GitHub Actions watches")),
        Effect.repeat(Schedule.spaced("15 seconds")),
      ),
    );
  }),
);
