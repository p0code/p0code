import {
  isProviderDriverKind,
  type ProviderDriverKind,
  SCRATCH_PROJECT_TITLE,
  WrappedReadError,
  type WrappedYear,
  type WrappedYearInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ProcessRunner from "../processRunner.ts";

/** Reopening the story, or two clients at once, share one read. Git makes a read take seconds. */
const CACHE_TTL_MS = 10 * 60_000;
const TOP_MODELS = 5;
const TOP_PROJECTS = 3;
const GIT_CONCURRENCY = 4;
/** Past this, the story shows without the git slide rather than keep the dialog loading. */
const GIT_DEADLINE = "90 seconds";
const QUARTER_HOUR_MS = 900_000;
const DAY_MS = 86_400_000;

// Git output stays parseable in any locale, and a read never waits on a prompt or takes a lock.
const GIT_ENV = { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };

/** Converts instants to wall-clock time in one IANA zone. Throws RangeError for an unknown zone. */
function makeZone(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const offsets = new Map<number, number>();
  const offsetAt = (ms: number) => {
    // Every zone changes offset on a quarter hour (Lord Howe shifts at :30), so one lookup serves
    // every instant in that UTC quarter hour.
    const slot = Math.floor(ms / QUARTER_HOUR_MS);
    const known = offsets.get(slot);
    if (known !== undefined) return known;
    const parts = Object.fromEntries(
      format.formatToParts(slot * QUARTER_HOUR_MS).map((part) => [part.type, part.value]),
    );
    const wall = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const offset = wall - slot * QUARTER_HOUR_MS;
    offsets.set(slot, offset);
    return offset;
  };
  return {
    /** The instant a wall-clock midnight starts, given as UTC fields. */
    startOf: (year: number, month = 0, day = 1) => {
      const wall = Date.UTC(year, month, day);
      return wall - offsetAt(wall - offsetAt(wall));
    },
    /** A DateTime whose UTC fields read as the wall clock in the zone. */
    wallClock: (ms: number) => DateTime.makeUnsafe(ms + offsetAt(ms)),
  };
}

function longestStreak(days: ReadonlyArray<string>): number {
  const sorted = [...new Set(days)].toSorted();
  let best = 0;
  let run = 0;
  let previous = Number.NaN;
  for (const day of sorted) {
    const at = Date.parse(`${day}T00:00:00Z`);
    run = at - previous === DAY_MS ? run + 1 : 1;
    best = Math.max(best, run);
    previous = at;
  }
  return best;
}

/** Most intervals open at one instant; an interval ending as another starts does not overlap it. */
function peakOverlap(intervals: ReadonlyArray<{ start: number; end: number }>): number {
  const edges = intervals
    .filter(({ start, end }) => end > start)
    .flatMap(({ start, end }) => [
      { at: start, delta: 1 },
      { at: end, delta: -1 },
    ])
    .toSorted((a, b) => a.at - b.at || a.delta - b.delta);
  let open = 0;
  let peak = 0;
  for (const edge of edges) {
    open += edge.delta;
    peak = Math.max(peak, open);
  }
  return peak;
}

function platformOf(os: string | null, deviceType: string | null): string | null {
  const value = (os ?? "").toLowerCase();
  if (value.includes("android")) return "android";
  if (/ios|iphone|ipad/.test(value)) return "ios";
  if (/mac|darwin/.test(value)) return "macos";
  if (value.includes("win")) return "windows";
  if (value.includes("linux")) return deviceType === "mobile" ? "android" : "linux";
  return null;
}

export interface GitCommit {
  readonly hash: string;
  readonly authoredAt: number;
  readonly additions: number;
  readonly deletions: number;
}

/** Parses `git log --format=%x1e%H%x09%aI%x09%ae [--shortstat]`, keeping commits by `email`. */
function parseGitLog(output: string, email: string): ReadonlyArray<GitCommit> {
  return output.split("\x1e").flatMap((record) => {
    const [header = "", ...rest] = record.trim().split("\n");
    const [hash, authoredAt, authorEmail] = header.split("\t");
    if (!hash || !authoredAt || authorEmail?.trim().toLowerCase() !== email) return [];
    const stat = rest.join(" ");
    return [
      {
        hash,
        authoredAt: Date.parse(authoredAt),
        additions: Number(/(\d+) insertions?\(\+\)/.exec(stat)?.[1] ?? 0),
        deletions: Number(/(\d+) deletions?\(-\)/.exec(stat)?.[1] ?? 0),
      },
    ];
  });
}

export class WrappedService extends Context.Service<
  WrappedService,
  {
    readonly readYear: (input: WrappedYearInput) => Effect.Effect<WrappedYear, WrappedReadError>;
  }
>()("p0/usage/WrappedService") {}

interface Window {
  readonly start: number;
  readonly end: number;
  readonly startIso: string;
  readonly endIso: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const cache = new Map<
    string,
    { readonly atMs: number; readonly result: Deferred.Deferred<WrappedYear, WrappedReadError> }
  >();
  // Reads run here rather than in the request, so closing the dialog does not cancel a read the
  // next open (or another client) is waiting on.
  const readScope = yield* Scope.make();
  // Each read walks the whole database and every repository, so different years or zones queue.
  const readPermit = yield* Semaphore.make(1);
  yield* Effect.addFinalizer(() => Scope.close(readScope, Exit.void));

  const git = (cwd: string, args: ReadonlyArray<string>, timeout: Duration.Input) =>
    processRunner.run({ command: "git", args: ["-C", cwd, ...args], env: GIT_ENV, timeout }).pipe(
      Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)),
      Effect.orElseSucceed(() => null),
    );

  // One repository per git common dir, so worktrees and nested projects count once. The author
  // is the repository's own `user.email`; it is matched here and never leaves the server.
  const readRepository = Effect.fn("WrappedService.readRepository")(function* (
    root: string,
    window: Window,
  ) {
    const email = (yield* git(root, ["config", "user.email"], "5 seconds"))?.trim().toLowerCase();
    if (!email) return null;
    const log = (shortstat: boolean, timeout: Duration.Input) =>
      git(
        root,
        [
          "log",
          "--branches",
          "--remotes",
          "--tags",
          "--no-merges",
          "--fixed-strings",
          "--regexp-ignore-case",
          `--author=${email}`,
          `--since=${DateTime.formatIso(DateTime.makeUnsafe(window.start - DAY_MS))}`,
          "--format=%x1e%H%x09%aI%x09%ae",
          ...(shortstat ? ["--shortstat"] : []),
        ],
        timeout,
      );
    const withLines = yield* log(true, "20 seconds");
    const output = withLines ?? (yield* log(false, "30 seconds"));
    if (output === null) return null;
    return {
      lines: withLines !== null,
      commits: parseGitLog(output, email).filter(
        (commit) => commit.authoredAt >= window.start && commit.authoredAt < window.end,
      ),
    };
  });

  const readGit = Effect.fn("WrappedService.readGit")(function* (window: Window) {
    const roots = yield* sql<{ readonly root: string }>`
      SELECT DISTINCT workspace_root AS root FROM projection_projects WHERE deleted_at IS NULL
    `;
    const commonDirs = yield* Effect.forEach(
      roots,
      ({ root }) =>
        git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], "5 seconds").pipe(
          Effect.map((dir) => (dir?.trim() ? { root, dir: dir.trim() } : null)),
        ),
      { concurrency: GIT_CONCURRENCY },
    );
    const repositories = [
      ...new Map(commonDirs.flatMap((entry) => (entry ? [[entry.dir, entry.root]] : []))).values(),
    ];
    const results = yield* Effect.forEach(repositories, (root) => readRepository(root, window), {
      concurrency: GIT_CONCURRENCY,
    });
    const commits = new Map<string, GitCommit>();
    let linesKnown = true;
    let activeRepositories = 0;
    for (const result of results) {
      if (result === null || result.commits.length === 0) continue;
      activeRepositories += 1;
      linesKnown &&= result.lines;
      for (const commit of result.commits) commits.set(commit.hash, commit);
    }
    if (commits.size === 0) return null;
    const all = [...commits.values()];
    return {
      commits: commits.size,
      repositories: activeRepositories,
      additions: linesKnown ? all.reduce((sum, commit) => sum + commit.additions, 0) : null,
      deletions: linesKnown ? all.reduce((sum, commit) => sum + commit.deletions, 0) : null,
    };
  });

  const readDatabase = Effect.fn("WrappedService.readDatabase")(function* (
    window: Window,
    zone: ReturnType<typeof makeZone>,
  ) {
    const { startIso: s, endIso: e } = window;
    const runStartedAt = sql`json_extract(r.payload_json, '$.startedAt')`;

    const prompts = yield* sql<{
      readonly minute: string;
      readonly prompts: number;
      readonly mobile: number;
    }>`
      SELECT substr(created_at, 1, 16) AS minute, COUNT(*) AS prompts,
        SUM(CASE WHEN json_extract(payload_json, '$.creationSource') = 'mobile' THEN 1 ELSE 0 END) AS mobile
      FROM orchestration_v2_projection_messages
      WHERE role = 'user' AND created_at >= ${s} AND created_at < ${e}
        AND COALESCE(json_extract(payload_json, '$.createdBy'), 'user') = 'user'
      GROUP BY minute
    `;

    const [counts] = yield* sql<{
      readonly messages: number;
      readonly threads: number;
      readonly worktrees: number;
      readonly judgesPanels: number;
      readonly crossMachineTasks: number;
      readonly delegated: number;
      readonly nativeSubagents: number;
      readonly linkedEnvironments: number;
    }>`
      WITH year_threads AS (
        SELECT title, payload_json FROM orchestration_v2_projection_threads
        WHERE created_at >= ${s} AND created_at < ${e}
      ),
      year_subagents AS (
        SELECT origin FROM orchestration_v2_projection_subagents
        WHERE COALESCE(started_at, updated_at) >= ${s} AND COALESCE(started_at, updated_at) < ${e}
      )
      SELECT
        (SELECT COUNT(*) FROM orchestration_v2_projection_messages
          WHERE role IN ('user', 'assistant') AND streaming = 0
            AND created_at >= ${s} AND created_at < ${e}) AS messages,
        (SELECT COUNT(*) FROM year_threads
          WHERE COALESCE(json_extract(payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
            AND COALESCE(json_extract(payload_json, '$.lineage.sideChat'), 0) <> 1
            AND COALESCE(json_extract(payload_json, '$.lineage.workflowStep'), 0) <> 1) AS threads,
        (SELECT COUNT(DISTINCT json_extract(payload_json, '$.worktreePath')) FROM year_threads) AS worktrees,
        -- The panel coordinator is the only thread the server gives this title.
        (SELECT COUNT(*) FROM year_threads
          WHERE title = 'Judges panel'
            AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent') AS judgesPanels,
        (SELECT COUNT(*) FROM year_threads
          WHERE json_type(payload_json, '$.delegatedFrom') = 'object') AS crossMachineTasks,
        (SELECT COUNT(*) FROM year_subagents WHERE origin = 'app_owned') AS delegated,
        (SELECT COUNT(*) FROM year_subagents WHERE origin = 'provider_native') AS nativeSubagents,
        (SELECT COUNT(*) FROM peer_environment_links WHERE linked_at < ${e}) AS linkedEnvironments
    `;

    const runs = yield* sql<{
      readonly startedAt: string;
      readonly completedAt: string | null;
      readonly status: string;
    }>`
      SELECT ${runStartedAt} AS startedAt, r.completed_at AS completedAt, r.status AS status
      FROM orchestration_v2_projection_runs r
      WHERE ${runStartedAt} >= ${s} AND ${runStartedAt} < ${e}
    `;

    const modelRows = yield* sql<{
      readonly model: string | null;
      readonly driver: string | null;
      readonly turns: number;
    }>`
      SELECT
        COALESCE(
          json_extract(r.payload_json, '$.modelSelection.model'),
          json_extract(th.payload_json, '$.modelSelection.model')
        ) AS model,
        pth.driver AS driver,
        COUNT(*) AS turns
      FROM orchestration_v2_projection_runs r
      LEFT JOIN orchestration_v2_projection_threads th ON th.thread_id = r.thread_id
      LEFT JOIN orchestration_v2_projection_provider_threads pth
        ON pth.provider_thread_id = r.provider_thread_id
      WHERE ${runStartedAt} >= ${s} AND ${runStartedAt} < ${e}
      GROUP BY model, driver
    `;

    const projectRows = yield* sql<{ readonly title: string; readonly turns: number }>`
      SELECT p.title AS title, COUNT(*) AS turns
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads th ON th.thread_id = r.thread_id
      JOIN projection_projects p ON p.project_id = th.project_id
      WHERE ${runStartedAt} >= ${s} AND ${runStartedAt} < ${e}
        AND p.title <> ${SCRATCH_PROJECT_TITLE}
      GROUP BY th.project_id
      ORDER BY turns DESC, p.title
    `;

    // The same turns the Usage page totals: main-agent usage, local commands skipped.
    const [tokens] = yield* sql<{
      readonly turns: number;
      readonly input: number | null;
      readonly cached: number | null;
      readonly output: number | null;
    }>`
      SELECT COUNT(*) AS turns,
        SUM(COALESCE(json_extract(payload_json, '$.turnTokenUsage.inputTokens'), 0)) AS input,
        SUM(COALESCE(json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens'), 0)) AS cached,
        SUM(COALESCE(json_extract(payload_json, '$.turnTokenUsage.outputTokens'), 0)) AS output
      FROM orchestration_v2_projection_provider_turns
      WHERE json_extract(payload_json, '$.turnTokenUsage.usageStatus') IN ('complete', 'partial')
        AND COALESCE(json_extract(payload_json, '$.turnTokenUsage.localCommand'), 0) = 0
        AND COALESCE(completed_at, started_at) >= ${s} AND COALESCE(completed_at, started_at) < ${e}
    `;

    const sessions = yield* sql<{ readonly os: string | null; readonly deviceType: string | null }>`
      SELECT DISTINCT client_os AS os, client_device_type AS deviceType FROM auth_sessions
      WHERE client_device_type <> 'bot'
        AND issued_at < ${e} AND COALESCE(last_connected_at, issued_at) >= ${s}
    `;

    // Distinct by URL across the thread payloads and the pre-v2 table; source 'created' means a
    // p0code thread opened it, any other source means one linked it.
    const pullRequests = yield* sql<{
      readonly url: string | null;
      readonly source: string | null;
      readonly linkedAt: string | null;
      readonly mergedAt: string | null;
    }>`
      SELECT json_extract(j.value, '$.url') AS url, json_extract(j.value, '$.source') AS source,
        json_extract(j.value, '$.linkedAt') AS linkedAt,
        json_extract(j.value, '$.snapshot.mergedAt') AS mergedAt
      FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.pullRequests') j
      WHERE json_type(t.payload_json, '$.pullRequests[0]') IS NOT NULL
      UNION ALL
      SELECT url, source, linked_at, json_extract(snapshot_json, '$.mergedAt')
      FROM projection_thread_pull_requests
    `;

    const byMonth = Array.from({ length: 12 }, () => 0);
    const byWeekday = Array.from({ length: 7 }, () => 0);
    const byHour = Array.from({ length: 24 }, () => 0);
    const byDay = new Map<string, number>();
    let promptTotal = 0;
    let mobilePrompts = 0;
    for (const row of prompts) {
      const at = Date.parse(`${row.minute}:00Z`);
      if (!Number.isFinite(at)) continue;
      const wall = zone.wallClock(at);
      const parts = DateTime.toPartsUtc(wall);
      byMonth[parts.month - 1]! += row.prompts;
      byWeekday[parts.weekDay]! += row.prompts;
      byHour[parts.hour]! += row.prompts;
      const day = DateTime.formatIsoDate(wall);
      byDay.set(day, (byDay.get(day) ?? 0) + row.prompts);
      promptTotal += row.prompts;
      mobilePrompts += row.mobile;
    }
    let busiestDay: { date: string; prompts: number } | null = null;
    for (const [date, count] of byDay) {
      if (busiestDay === null || count > busiestDay.prompts) busiestDay = { date, prompts: count };
    }

    const now = yield* Clock.currentTimeMillis;
    const peakParallel = peakOverlap(
      runs.flatMap((run) => {
        const start = Date.parse(run.startedAt);
        const end =
          run.completedAt !== null
            ? Date.parse(run.completedAt)
            : run.status === "running" || run.status === "waiting"
              ? now
              : Number.NaN;
        return Number.isFinite(start) && Number.isFinite(end) ? [{ start, end }] : [];
      }),
    );

    const models = new Map<string, { turns: number; drivers: Map<ProviderDriverKind, number> }>();
    const providers = new Map<ProviderDriverKind, number>();
    for (const row of modelRows) {
      const driver = row.driver !== null && isProviderDriverKind(row.driver) ? row.driver : null;
      if (driver !== null) providers.set(driver, (providers.get(driver) ?? 0) + row.turns);
      if (row.model === null) continue;
      const entry = models.get(row.model) ?? { turns: 0, drivers: new Map() };
      entry.turns += row.turns;
      if (driver !== null) entry.drivers.set(driver, (entry.drivers.get(driver) ?? 0) + row.turns);
      models.set(row.model, entry);
    }
    const busiest = <T>(entries: Iterable<[T, number]>) =>
      [...entries].toSorted((a, b) => b[1] - a[1])[0]?.[0] ?? null;

    const inWindow = (iso: string | null) => iso !== null && iso >= s && iso < e;
    const opened = new Set<string>();
    const merged = new Set<string>();
    for (const pr of pullRequests) {
      if (pr.url === null) continue;
      if (pr.source === "created" && inWindow(pr.linkedAt)) opened.add(pr.url);
      if (inWindow(pr.mergedAt)) merged.add(pr.url);
    }

    const platforms = new Set(
      sessions.flatMap(({ os, deviceType }) => platformOf(os, deviceType) ?? []),
    );

    return {
      rhythm: {
        threads: counts?.threads ?? 0,
        prompts: promptTotal,
        turns: runs.length,
        messages: counts?.messages ?? 0,
        activeDays: byDay.size,
        longestStreak: longestStreak([...byDay.keys()]),
        promptsByMonth: byMonth,
        promptsByWeekday: byWeekday,
        promptsByHour: byHour,
        busiestDay,
      },
      models: {
        top: [...models]
          .toSorted((a, b) => b[1].turns - a[1].turns || a[0].localeCompare(b[0]))
          .slice(0, TOP_MODELS)
          .map(([model, entry]) => ({ model, driver: busiest(entry.drivers), turns: entry.turns })),
        providers: [...providers]
          .toSorted((a, b) => b[1] - a[1])
          .map(([driver, turns]) => ({ driver, turns })),
        distinctModels: models.size,
        tokens:
          tokens === undefined || tokens.turns === 0
            ? null
            : {
                input: tokens.input ?? 0,
                cachedInput: tokens.cached ?? 0,
                output: tokens.output ?? 0,
              },
      },
      projects: {
        active: projectRows.length,
        top: projectRows.slice(0, TOP_PROJECTS).map(({ title, turns }) => ({ title, turns })),
      },
      agents: {
        delegated: counts?.delegated ?? 0,
        nativeSubagents: counts?.nativeSubagents ?? 0,
        peakParallel,
        judgesPanels: counts?.judgesPanels ?? 0,
        worktrees: counts?.worktrees ?? 0,
        crossMachineTasks: counts?.crossMachineTasks ?? 0,
      },
      devices: {
        platforms: [...platforms].toSorted(),
        linkedEnvironments: counts?.linkedEnvironments ?? 0,
        mobilePrompts,
      },
      shipping: { pullRequestsOpened: opened.size, pullRequestsMerged: merged.size },
    };
  });

  const readYear = Effect.fn("WrappedService.readYear")(function* (input: WrappedYearInput) {
    const zone = yield* Effect.try({
      try: () => makeZone(input.timeZone),
      catch: (cause) => new WrappedReadError({ reason: "invalidTimeZone", cause }),
    });
    const now = yield* Clock.currentTimeMillis;
    const key = `${input.year}\0${input.timeZone}`;
    const cached = cache.get(key);
    if (cached !== undefined && now - cached.atMs < CACHE_TTL_MS) {
      return yield* Deferred.await(cached.result);
    }

    const start = zone.startOf(input.year);
    const end = zone.startOf(input.year + 1);
    const window: Window = {
      start,
      end,
      startIso: DateTime.formatIso(DateTime.makeUnsafe(start)),
      endIso: DateTime.formatIso(DateTime.makeUnsafe(end)),
    };
    const read = Effect.all(
      [
        readDatabase(window, zone).pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => new WrappedReadError({ reason: "readFailed", cause })),
        ),
        readGit(window).pipe(
          Effect.timeout(GIT_DEADLINE),
          Effect.orElseSucceed(() => null),
        ),
      ],
      { concurrency: 2 },
    ).pipe(Effect.map(([database, git]): WrappedYear => ({ year: input.year, ...database, git })));

    const entry = { atMs: now, result: yield* Deferred.make<WrappedYear, WrappedReadError>() };
    // Dropping the oldest key can only cost a repeat read, which the permit still serializes.
    const oldest = cache.size >= 8 ? cache.keys().next().value : undefined;
    if (oldest !== undefined) cache.delete(oldest);
    cache.set(key, entry);
    yield* read.pipe(
      readPermit.withPermits(1),
      Effect.exit,
      Effect.flatMap((exit) => {
        if (Exit.isFailure(exit) && cache.get(key) === entry) cache.delete(key);
        return Deferred.done(entry.result, exit);
      }),
      Effect.forkIn(readScope),
    );
    return yield* Deferred.await(entry.result);
  });

  return WrappedService.of({ readYear });
});

export const layer = Layer.effect(WrappedService, make);
