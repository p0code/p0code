import {
  type UsageDetails,
  type UsageDetailsInput,
  type UsageDetailsRow,
  UsageReadError,
  type ProjectCost,
  type ProjectCostAmount,
  type ProjectCostInput,
  ProjectCostReadError,
  SCRATCH_PROJECT_TITLE,
  type UsageTokenTotals,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as UsageService from "./UsageService.ts";

/** Reopening the popover, or two clients asking at once, share one aggregate read. */
const CACHE_TTL_MS = 5_000;
const CACHE_MAX_ENTRIES = 64;

const UNKNOWN_MODEL = "unknown";

interface ModelTokenRow {
  readonly model: string | null;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly threadUncachedInputTokens: number;
  readonly threadCachedInputTokens: number;
  readonly threadCacheCreationTokens: number;
  readonly threadOutputTokens: number;
  readonly inheritedUncachedInputTokens: number;
  readonly inheritedCachedInputTokens: number;
  readonly inheritedCacheCreationTokens: number;
  readonly inheritedOutputTokens: number;
}

const projectTotals = (row: ModelTokenRow): UsageTokenTotals => ({
  uncachedInputTokens: row.uncachedInputTokens,
  cachedInputTokens: row.cachedInputTokens,
  cacheCreationTokens: row.cacheCreationTokens,
  outputTokens: row.outputTokens,
  reasoningTokens: 0,
});

const threadTotals = (row: ModelTokenRow): UsageTokenTotals => ({
  uncachedInputTokens: row.threadUncachedInputTokens,
  cachedInputTokens: row.threadCachedInputTokens,
  cacheCreationTokens: row.threadCacheCreationTokens,
  outputTokens: row.threadOutputTokens,
  reasoningTokens: 0,
});

const inheritedTotals = (row: ModelTokenRow): UsageTokenTotals => ({
  uncachedInputTokens: row.inheritedUncachedInputTokens,
  cachedInputTokens: row.inheritedCachedInputTokens,
  cacheCreationTokens: row.inheritedCacheCreationTokens,
  outputTokens: row.inheritedOutputTokens,
  reasoningTokens: 0,
});

const hasTokens = (totals: UsageTokenTotals) =>
  totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens >
  0;

/** A model with no known price adds nothing and marks the sum partial. */
function sumModelCosts(
  models: ReadonlyArray<{ readonly model: string; readonly costUsd: number | null }>,
): ProjectCostAmount {
  const unpricedModels = models.flatMap((entry) => (entry.costUsd === null ? [entry.model] : []));
  return {
    costUsd: models.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0),
    partial: unpricedModels.length > 0,
    unpricedModels,
  };
}

export class CostBreakdownReadError extends Schema.TaggedError<CostBreakdownReadError>()(
  "CostBreakdownReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to read token spend.";
  }
}

/** Which turns to total. Times are ISO; a turn counts by when it completed, else when it started. */
export interface CostBreakdownInput {
  readonly projectId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  /** How many of the costliest threads to list. */
  readonly top: number;
}

export interface CostTokens {
  readonly input: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface CostLine extends CostTokens {
  readonly costUsd: number;
  /** Some models have no known price, so the real cost is higher. */
  readonly partial: boolean;
  readonly unpricedModels: ReadonlyArray<string>;
}

export interface CostBreakdown {
  readonly total: CostLine;
  readonly threadCount: number;
  readonly byModel: ReadonlyArray<{
    readonly model: string;
    readonly costUsd: number | null;
    readonly tokens: CostTokens;
  }>;
  readonly topThreads: ReadonlyArray<
    CostLine & { readonly threadId: string; readonly projectId: string; readonly title: string }
  >;
}

interface ThreadModelRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly model: string | null;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
}

const addTokens = (a: CostTokens, b: CostTokens): CostTokens => ({
  input: a.input + b.input,
  cachedInput: a.cachedInput + b.cachedInput,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
});

const rowTotals = (row: ThreadModelRow): UsageTokenTotals => ({
  uncachedInputTokens: row.uncachedInputTokens,
  cachedInputTokens: row.cachedInputTokens,
  cacheCreationTokens: row.cacheCreationTokens,
  outputTokens: row.outputTokens,
  reasoningTokens: 0,
});

const NO_TOKENS: CostTokens = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 };

const tokensOf = (totals: UsageTokenTotals): CostTokens => ({
  input: totals.uncachedInputTokens,
  cachedInput: totals.cachedInputTokens,
  cacheWrite: totals.cacheCreationTokens,
  output: totals.outputTokens,
});

export class ProjectCostService extends Context.Service<
  ProjectCostService,
  {
    readonly readDetails: (input: UsageDetailsInput) => Effect.Effect<UsageDetails, UsageReadError>;
    readonly readProjectCost: (
      input: ProjectCostInput,
    ) => Effect.Effect<ProjectCost, ProjectCostReadError>;
    /** Spend over any mix of project, thread, and time range, with the costliest threads. */
    readonly readCostBreakdown: (
      input: CostBreakdownInput,
    ) => Effect.Effect<CostBreakdown, CostBreakdownReadError>;
  }
>()("p0/usage/ProjectCostService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const usage = yield* UsageService.UsageService;
  interface CachedRead<A, E> {
    readonly getOrCompute: (key: string, compute: () => Effect.Effect<A, E>) => Effect.Effect<A, E>;
  }
  const makeTtlCache = <A, E>(): CachedRead<A, E> => {
    const entries = new Map<string, { readonly atMs: number; readonly value: A }>();
    const inFlight = new Map<string, Deferred.Deferred<A, E>>();
    return {
      getOrCompute: Effect.fn("ProjectCostService.cachedRead")(function* (
        key: string,
        compute: () => Effect.Effect<A, E>,
      ) {
        const now = yield* Clock.currentTimeMillis;
        const cached = entries.get(key);
        if (cached !== undefined && now - cached.atMs < CACHE_TTL_MS) return cached.value;
        const pending =
          inFlight.get(key) ??
          (yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const deferred = yield* Deferred.make<A, E>();
              inFlight.set(key, deferred);
              // The read gets its own lifetime: one caller giving up must not fail the others.
              yield* compute().pipe(
                Effect.exit,
                Effect.flatMap((exit) =>
                  Effect.gen(function* () {
                    inFlight.delete(key);
                    if (Exit.isSuccess(exit)) {
                      if (entries.size >= CACHE_MAX_ENTRIES) entries.clear();
                      entries.set(key, {
                        atMs: yield* Clock.currentTimeMillis,
                        value: exit.value,
                      });
                    }
                    yield* Deferred.done(deferred, exit);
                  }),
                ),
                Effect.forkDetach,
              );
              return deferred;
            }),
          ));
        return yield* Deferred.await(pending);
      }),
    };
  };
  const cache = makeTtlCache<ProjectCost, ProjectCostReadError>();
  const breakdownCache = makeTtlCache<CostBreakdown, CostBreakdownReadError>();
  // Only the scan is cached; rows are priced on every read so a rate refresh shows at once.
  const detailsCache = makeTtlCache<
    ReadonlyArray<Omit<UsageDetailsRow, "costUsd" | "unpricedRecords">>,
    UsageReadError
  >();

  // `family` is the thread, its subagents and side chats, plus each fork source's family with a
  // `cutoff` (forked-from run's end, else fork time; earliest wins) so only earlier turns count.
  // `project_family` adds subagents wherever they ran; a thread filed under two projects counts
  // toward both, so project totals must not be summed. An empty id matches none.
  const lineage = (projectId: string, threadId: string) => sql`
      WITH RECURSIVE parents(thread_id, parent_id) AS MATERIALIZED (
        -- Read each parent link once; walking the JSON on every step took a second on a big history.
        SELECT thread_id, json_extract(payload_json, '$.lineage.parentThreadId')
        FROM orchestration_v2_projection_threads
        WHERE json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND (
            COALESCE(json_extract(payload_json, '$.lineage.relationshipToParent'), '') <> 'fork'
            OR json_extract(payload_json, '$.lineage.sideChat') = 1
          )
      ),
      forks(thread_id, parent_id, cutoff) AS MATERIALIZED (
        SELECT
          th.thread_id,
          json_extract(th.payload_json, '$.lineage.parentThreadId'),
          -- Capped at the fork's creation, so a run finishing later can't move the cut.
          MIN(
            COALESCE(
              (
                SELECT run.completed_at FROM orchestration_v2_projection_runs run
                WHERE json_extract(th.payload_json, '$.forkedFrom.type') = 'run'
                  AND run.run_id = json_extract(th.payload_json, '$.forkedFrom.runId')
              ),
              th.created_at
            ),
            th.created_at
          )
        FROM orchestration_v2_projection_threads th
        WHERE json_extract(th.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND json_extract(th.payload_json, '$.lineage.relationshipToParent') = 'fork'
          AND COALESCE(json_extract(th.payload_json, '$.lineage.sideChat'), 0) <> 1
      ),
      sources(thread_id, cutoff) AS (
        SELECT ${threadId}, NULL
        UNION
        SELECT forks.parent_id, MIN(forks.cutoff, COALESCE(sources.cutoff, forks.cutoff))
        FROM forks JOIN sources ON forks.thread_id = sources.thread_id
      ),
      family(thread_id, cutoff) AS (
        SELECT thread_id, cutoff FROM sources
        UNION
        SELECT parents.thread_id, family.cutoff FROM parents JOIN family ON parents.parent_id = family.thread_id
      ),
      own(thread_id) AS MATERIALIZED (SELECT thread_id FROM family WHERE cutoff IS NULL),
      inherited(thread_id, cutoff) AS MATERIALIZED (
        SELECT thread_id, MAX(cutoff) FROM family WHERE cutoff IS NOT NULL GROUP BY thread_id
      ),
      project_family(thread_id) AS (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = ${projectId}
        UNION
        SELECT parents.thread_id FROM parents JOIN project_family ON parents.parent_id = project_family.thread_id
      )
  `;

  // Turn `pt` of the thread's own family, or of a source's family finished by the fork.
  const ownTurn = sql`pt.thread_id IN (SELECT thread_id FROM own)`;
  const inheritedTurn = sql`pt.thread_id IN (SELECT thread_id FROM inherited) AND COALESCE(pt.completed_at, pt.started_at) <= (
    SELECT cutoff FROM inherited WHERE inherited.thread_id = pt.thread_id
  )`;

  // Uncached input is the remainder after cache reads and writes; local commands are skipped.
  const readModelTokens = (input: ProjectCostInput) =>
    sql<ModelTokenRow>`
      ${lineage(input.projectId, input.threadId ?? "")}
      SELECT
        model,
        SUM(CASE WHEN in_project THEN MAX(0, input - cached - created) ELSE 0 END) AS uncachedInputTokens,
        SUM(CASE WHEN in_project THEN cached ELSE 0 END) AS cachedInputTokens,
        SUM(CASE WHEN in_project THEN created ELSE 0 END) AS cacheCreationTokens,
        SUM(CASE WHEN in_project THEN output ELSE 0 END) AS outputTokens,
        SUM(CASE WHEN is_family THEN MAX(0, input - cached - created) ELSE 0 END) AS threadUncachedInputTokens,
        SUM(CASE WHEN is_family THEN cached ELSE 0 END) AS threadCachedInputTokens,
        SUM(CASE WHEN is_family THEN created ELSE 0 END) AS threadCacheCreationTokens,
        SUM(CASE WHEN is_family THEN output ELSE 0 END) AS threadOutputTokens,
        SUM(CASE WHEN is_inherited THEN MAX(0, input - cached - created) ELSE 0 END) AS inheritedUncachedInputTokens,
        SUM(CASE WHEN is_inherited THEN cached ELSE 0 END) AS inheritedCachedInputTokens,
        SUM(CASE WHEN is_inherited THEN created ELSE 0 END) AS inheritedCacheCreationTokens,
        SUM(CASE WHEN is_inherited THEN output ELSE 0 END) AS inheritedOutputTokens
      FROM (
        SELECT
          pt.thread_id IN (SELECT thread_id FROM project_family) AS in_project,
          (${ownTurn}) OR (${inheritedTurn}) AS is_family,
          NOT (${ownTurn}) AND (${inheritedTurn}) AS is_inherited,
          COALESCE(
            json_extract(pt.payload_json, '$.model'),
            json_extract(pt.payload_json, '$.turnTokenUsage.models[0]'),
            json_extract(th.payload_json, '$.modelSelection.model')
          ) AS model,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) AS input,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS cached,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cacheCreationTokens'), 0) AS created,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS output
        FROM orchestration_v2_projection_threads th
        JOIN orchestration_v2_projection_provider_turns pt ON pt.thread_id = th.thread_id
        WHERE (pt.thread_id IN (SELECT thread_id FROM project_family) OR pt.thread_id IN (SELECT thread_id FROM family))
          AND json_extract(pt.payload_json, '$.turnTokenUsage.usageStatus') IN ('complete', 'partial')
          AND COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.localCommand'), 0) = 0
      )
      GROUP BY model
    `;

  const readProjectCost = Effect.fn("ProjectCostService.readProjectCost")(function* (
    input: ProjectCostInput,
  ) {
    yield* Effect.annotateCurrentSpan({ projectId: input.projectId });
    const key = `${input.projectId}\0${input.threadId ?? ""}`;
    return yield* cache.getOrCompute(key, () =>
      Effect.gen(function* () {
        const rows = yield* readModelTokens(input).pipe(
          Effect.mapError(
            (cause) => new ProjectCostReadError({ projectId: input.projectId, cause }),
          ),
        );
        const named = rows.map((row) => ({ row, model: row.model ?? UNKNOWN_MODEL }));
        const projectEntries = named.flatMap(({ row, model }) =>
          hasTokens(projectTotals(row)) ? [{ model, totals: projectTotals(row) }] : [],
        );
        const entriesOf = (totalsOf: (row: ModelTokenRow) => UsageTokenTotals) =>
          input.threadId === undefined
            ? []
            : named.flatMap(({ row, model }) =>
                hasTokens(totalsOf(row)) ? [{ model, totals: totalsOf(row) }] : [],
              );
        const threadEntries = entriesOf(threadTotals);
        const inheritedEntries = entriesOf(inheritedTotals);
        const costs = yield* usage.priceModelTotals([
          ...projectEntries,
          ...threadEntries,
          ...inheritedEntries,
        ]);
        const priced = (entries: typeof projectEntries, offset: number) =>
          sumModelCosts(
            entries.map((entry, index) => ({
              model: entry.model,
              costUsd: costs[offset + index] ?? null,
            })),
          );
        const inheritedCostUsd = priced(
          inheritedEntries,
          projectEntries.length + threadEntries.length,
        ).costUsd;
        return {
          project: priced(projectEntries, 0),
          ...(input.threadId === undefined
            ? {}
            : {
                thread: {
                  ...priced(threadEntries, projectEntries.length),
                  ...(inheritedCostUsd > 0 ? { inheritedCostUsd } : {}),
                },
              }),
        } satisfies ProjectCost;
      }),
    );
  });

  // The same turn and lineage rules as above, grouped per thread and model so one pass serves
  // any filter. Null filters match everything; turns with no timestamp fall out of a ranged read.
  const readThreadModelTokens = (input: CostBreakdownInput) =>
    sql<ThreadModelRow>`
      ${lineage(input.projectId ?? "", input.threadId ?? "")}
      SELECT
        thread_id AS threadId,
        project_id AS projectId,
        title,
        model,
        SUM(MAX(0, input - cached - created)) AS uncachedInputTokens,
        SUM(cached) AS cachedInputTokens,
        SUM(created) AS cacheCreationTokens,
        SUM(output) AS outputTokens
      FROM (
        SELECT
          th.thread_id AS thread_id,
          th.project_id AS project_id,
          th.title AS title,
          COALESCE(
            json_extract(pt.payload_json, '$.model'),
            json_extract(pt.payload_json, '$.turnTokenUsage.models[0]'),
            json_extract(th.payload_json, '$.modelSelection.model')
          ) AS model,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) AS input,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS cached,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cacheCreationTokens'), 0) AS created,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS output
        FROM orchestration_v2_projection_threads th
        JOIN orchestration_v2_projection_provider_turns pt ON pt.thread_id = th.thread_id
        WHERE json_extract(pt.payload_json, '$.turnTokenUsage.usageStatus') IN ('complete', 'partial')
          AND COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.localCommand'), 0) = 0
          AND (${input.projectId ?? null} IS NULL OR th.thread_id IN (SELECT thread_id FROM project_family))
          AND (${input.threadId ?? null} IS NULL OR (${ownTurn}) OR (${inheritedTurn}))
          AND (${input.since ?? null} IS NULL OR COALESCE(pt.completed_at, pt.started_at) >= ${input.since ?? null})
          AND (${input.until ?? null} IS NULL OR COALESCE(pt.completed_at, pt.started_at) < ${input.until ?? null})
      )
      GROUP BY thread_id, model
    `;

  const readCostBreakdown = Effect.fn("ProjectCostService.readCostBreakdown")(function* (
    input: CostBreakdownInput,
  ) {
    const key = [input.projectId, input.threadId, input.since, input.until, input.top].join(
      "\u0000",
    );
    return yield* breakdownCache.getOrCompute(key, () =>
      Effect.gen(function* () {
        const rows = yield* readThreadModelTokens(input).pipe(
          Effect.mapError((cause) => new CostBreakdownReadError({ cause })),
        );
        const entries = rows.flatMap((row) => {
          const totals = rowTotals(row);
          return hasTokens(totals)
            ? [{ row, model: row.model ?? UNKNOWN_MODEL, totals, tokens: tokensOf(totals) }]
            : [];
        });
        const costs = yield* usage.priceModelTotals(
          entries.map(({ model, totals }) => ({ model, totals })),
        );
        const priced = entries.map((entry, index) => ({ ...entry, costUsd: costs[index] ?? null }));

        const line = (items: ReadonlyArray<(typeof priced)[number]>): CostLine => ({
          ...sumModelCosts(items),
          ...items.reduce((sum, item) => addTokens(sum, item.tokens), NO_TOKENS),
        });
        const byThread = Map.groupBy(priced, ({ row }) => row.threadId);
        const topThreads = [...byThread.values()]
          .map((items) => ({
            threadId: items[0]!.row.threadId,
            projectId: items[0]!.row.projectId,
            title: items[0]!.row.title,
            ...line(items),
          }))
          .sort((a, b) => b.costUsd - a.costUsd)
          .slice(0, input.top);
        const byModel = [...Map.groupBy(priced, ({ model }) => model)].map(([model, items]) => ({
          model,
          costUsd: items.some((item) => item.costUsd === null)
            ? null
            : items.reduce((sum, item) => sum + (item.costUsd ?? 0), 0),
          tokens: items.reduce((sum, item) => addTokens(sum, item.tokens), NO_TOKENS),
        }));
        return {
          total: line(priced),
          threadCount: byThread.size,
          byModel: byModel.sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0)),
          topThreads,
        } satisfies CostBreakdown;
      }),
    );
  });

  // Rows stay per thread, so scratch chats are never one synthetic project. A legacy scratch
  // project id with no project row takes the same "No project" label as the live scratch
  // project, which keeps its spend listed and findable when the project filter asks for it.
  const readDetails = Effect.fn("ProjectCostService.readDetails")(function* (
    input: UsageDetailsInput,
  ) {
    const since = Date.parse(input.sinceDay + "T00:00:00Z");
    const until = Date.parse(input.untilDay + "T00:00:00Z");
    if (
      !Number.isFinite(since) ||
      !Number.isFinite(until) ||
      until < since ||
      until - since > 366 * 86400000
    ) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "Choose a date range of at most 367 days.",
      });
    }
    const detailsKey = [
      input.sinceDay,
      input.untilDay,
      input.threadId ?? "",
      input.project ?? "",
      input.provider ?? "",
      input.model ?? "",
    ].join("\u0000");
    const rows = yield* detailsCache.getOrCompute(detailsKey, () =>
      sql<Omit<UsageDetailsRow, "costUsd" | "unpricedRecords">>`
      SELECT day, threadId, title, projectId, project, provider, account, model,
        SUM(MAX(0, input - cached - created)) AS uncachedInputTokens,
        SUM(cached) AS cachedInputTokens, SUM(created) AS cacheCreationTokens,
        SUM(output) AS outputTokens, SUM(reasoning) AS reasoningTokens, COUNT(*) AS records
      FROM (
        SELECT substr(COALESCE(pt.completed_at, pt.started_at), 1, 10) AS day,
          th.thread_id AS threadId, th.title AS title, th.project_id AS projectId,
          COALESCE(pr.title, ${SCRATCH_PROJECT_TITLE}) AS project,
          CASE WHEN pr.project_id IS NULL THEN 1 ELSE 0 END AS legacyScratch,
          COALESCE(pth.provider, th.default_provider) AS provider,
          COALESCE(pth.provider_instance_id, th.provider_instance_id, th.default_provider) AS account,
          COALESCE(json_extract(pt.payload_json, '$.model'), json_extract(pt.payload_json, '$.turnTokenUsage.models[0]'), json_extract(th.payload_json, '$.modelSelection.model'), 'unknown') AS model,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) AS input,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS cached,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cacheCreationTokens'), 0) AS created,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS output,
          COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.reasoningTokens'), 0) AS reasoning
        FROM orchestration_v2_projection_provider_turns pt
        JOIN orchestration_v2_projection_threads th ON th.thread_id = pt.thread_id
        LEFT JOIN orchestration_v2_projection_provider_threads pth ON pth.provider_thread_id = pt.provider_thread_id
        LEFT JOIN projection_projects pr ON pr.project_id = th.project_id
        WHERE json_extract(pt.payload_json, '$.turnTokenUsage.usageStatus') IN ('complete', 'partial')
          AND COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.localCommand'), 0) = 0
          AND substr(COALESCE(pt.completed_at, pt.started_at), 1, 10) BETWEEN ${input.sinceDay} AND ${input.untilDay}
          AND (${input.threadId ?? null} IS NULL OR th.thread_id = ${input.threadId ?? null})
      )
      WHERE (instr(lower(project), lower(${input.project ?? ""})) > 0
        OR (legacyScratch = 1 AND instr(lower(projectId), lower(${input.project ?? ""})) > 0))
        AND (instr(lower(provider), lower(${input.provider ?? ""})) > 0 OR instr(lower(account), lower(${input.provider ?? ""})) > 0)
        AND instr(lower(model), lower(${input.model ?? ""})) > 0
        AND input + output + cached + created > 0
      GROUP BY day, threadId, projectId, provider, account, model
    `.pipe(
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Recorded usage could not be read.",
              cause,
            }),
        ),
      ),
    );
    const costs = yield* usage.priceModelTotals(
      rows.map((row) => ({ model: row.model, totals: row })),
    );
    const pricedRows = rows.map((row, i) => ({
      ...row,
      costUsd: costs[i] ?? 0,
      unpricedRecords: costs[i] == null ? row.records : 0,
    }));
    const totals: UsageDetails["totals"] = pricedRows.reduce(
      (sum, row) => ({
        uncachedInputTokens: sum.uncachedInputTokens + row.uncachedInputTokens,
        cachedInputTokens: sum.cachedInputTokens + row.cachedInputTokens,
        cacheCreationTokens: sum.cacheCreationTokens + row.cacheCreationTokens,
        outputTokens: sum.outputTokens + row.outputTokens,
        reasoningTokens: sum.reasoningTokens + row.reasoningTokens,
        records: sum.records + row.records,
        costUsd: sum.costUsd + row.costUsd,
        unpricedRecords: sum.unpricedRecords + row.unpricedRecords,
      }),
      {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        records: 0,
        costUsd: 0,
        unpricedRecords: 0,
      },
    );
    const priced = [...pricedRows];
    const keys = {
      day: "day",
      title: "title",
      project: "project",
      provider: "provider",
      model: "model",
      input: "uncachedInputTokens",
      output: "outputTokens",
      cacheRead: "cachedInputTokens",
      cacheWrite: "cacheCreationTokens",
      reasoning: "reasoningTokens",
      records: "records",
      cost: "costUsd",
    } as const;
    const key = keys[input.sort];
    priced.sort((a, b) => {
      const av = a[key];
      const bv = b[key];
      const primary =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv));
      return (
        (input.descending ? -primary : primary) ||
        a.day.localeCompare(b.day) ||
        a.threadId.localeCompare(b.threadId) ||
        a.provider.localeCompare(b.provider) ||
        a.account.localeCompare(b.account) ||
        a.model.localeCompare(b.model)
      );
    });
    return {
      rows: priced.slice(input.offset, input.offset + Math.min(input.limit, 100)),
      totalRows: priced.length,
      totals,
    };
  });

  return ProjectCostService.of({ readProjectCost, readCostBreakdown, readDetails });
});

export const layer = Layer.effect(ProjectCostService, make);
