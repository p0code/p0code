import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as WrappedService from "./WrappedService.ts";

const layer = WrappedService.layer.pipe(
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);

const git = Effect.fn("WrappedServiceTest.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  date?: string,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  return yield* runner.run({
    command: "git",
    args: ["-C", cwd, ...args],
    ...(date ? { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } } : {}),
  });
});

const seed = Effect.fn("WrappedServiceTest.seed")(function* (repo: string) {
  const sql = yield* SqlClient.SqlClient;
  const thread = (id: string, project: string, title: string, at: string, payload: object) => sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${id}, ${project}, ${title}, 'codex', 'full-access', 'default', ${at}, ${at},
      ${JSON.stringify(payload)})
  `;
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES ('p1', 'Alpha', ${repo}, '[]', '2026-01-01', '2026-01-01')
  `;
  yield* thread("t1", "p1", "Plan", "2026-03-01T00:00:00Z", {
    pullRequests: [
      {
        url: "https://example.com/pr/1",
        source: "created",
        linkedAt: "2026-04-01T00:00:00Z",
        snapshot: { mergedAt: "2026-04-02T00:00:00Z" },
      },
    ],
  });
  // Already 2027 in Taipei.
  yield* thread("late", "p1", "Late", "2026-12-31T20:00:00Z", {});
  yield* thread("sub", "p1", "Judges panel", "2026-05-01T00:00:00Z", {
    lineage: { parentThreadId: "t1", relationshipToParent: "subagent" },
    worktreePath: "/w/1",
  });

  const prompt = (id: string, at: string, payload: object = {}) => sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (${id}, 't1', 'user', 0, ${at}, ${at}, ${JSON.stringify({ createdBy: "user", ...payload })})
  `;
  yield* prompt("m1", "2025-12-31T17:00:00Z"); // 2026-01-01 01:00 in Taipei
  yield* prompt("m2", "2026-03-01T18:30:00Z", { creationSource: "mobile" }); // 03-02 02:30
  yield* prompt("m3", "2026-03-02T18:00:00Z"); // 03-03 02:00
  yield* prompt("m4", "2026-03-04T01:00:00Z"); // 03-04 09:00
  yield* prompt("m5", "2026-03-04T02:00:00Z"); // 03-04 10:00
  yield* prompt("agent", "2026-03-04T03:00:00Z", { createdBy: "agent" });
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES ('reply', 't1', 'assistant', 0, '2026-03-04T01:01:00Z', '2026-03-04T01:01:00Z', '{}')
  `;

  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver
    ) VALUES ('pt1', 't1', 'codex', 'idle', '2026-03-01', '{}', 'codex'),
      ('pt3', 'sub', 'claudeAgent', 'idle', '2026-03-01', '{}', 'claudeAgent')
  `;
  const run = (
    id: string,
    threadId: string,
    pt: string,
    model: string,
    start: string,
    end: string,
  ) =>
    sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
        completed_at, payload_json
      ) VALUES (${id}, ${threadId}, ${Number(id.slice(1))}, 'codex', ${pt},
        'completed', ${start}, ${end},
        ${JSON.stringify({ startedAt: start, modelSelection: { model } })})
    `;
  yield* run("r1", "t1", "pt1", "model-a", "2026-03-01T00:00:00Z", "2026-03-01T01:00:00Z");
  yield* run("r2", "t1", "pt1", "model-a", "2026-03-01T00:30:00Z", "2026-03-01T00:45:00Z");
  yield* run("r3", "sub", "pt3", "model-b", "2026-03-01T00:40:00Z", "2026-03-01T02:00:00Z");

  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, completed_at,
      payload_json
    ) VALUES ('turn-1', 't1', 'pt1', 'n', 1, 'completed', '2026-03-01T01:00:00Z', ${JSON.stringify({
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        cachedInputTokens: 60,
        outputTokens: 10,
      },
    })})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, started_at, updated_at,
      payload_json
    ) VALUES ('s1', 't1', 'n', 'codex', 'app_owned', 'completed', '2026-05-01', '2026-05-01', '{}'),
      ('s2', 't1', 'n', 'codex', 'provider_native', 'completed', '2026-05-01', '2026-05-01', '{}')
  `;
  // The same pull request in the pre-v2 table counts once.
  yield* sql`
    INSERT INTO projection_thread_pull_requests (
      thread_id, host, repository, number, url, source, linked_at, snapshot_json
    ) VALUES ('t1', 'example.com', 'a/b', 1, 'https://example.com/pr/1', 'created',
      '2026-04-01T00:00:00Z', '{"mergedAt":"2026-04-02T00:00:00Z"}')
  `;
  yield* sql`
    INSERT INTO auth_sessions (
      session_id, subject, scopes, method, client_os, client_device_type, issued_at, expires_at
    ) VALUES
      ('a', 's', '', 'm', 'iOS', 'mobile', '2026-02-01', '2099-01-01'),
      ('b', 's', '', 'm', 'MacIntel', 'desktop', '2026-02-01', '2099-01-01'),
      ('c', 's', '', 'm', 'Linux', 'bot', '2026-02-01', '2099-01-01'),
      ('d', 's', '', 'm', 'Windows', 'desktop', '2024-02-01', '2099-01-01')
  `;
});

it.layer(layer)("WrappedService", (it) => {
  it.effect("reads the year in the viewer's time zone, from the database and local git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wrapped-test-" });
      yield* git(repo, ["init", "-b", "main"]);
      yield* git(repo, ["config", "user.email", "Me@Example.com"]);
      yield* git(repo, ["config", "user.name", "Me"]);
      const commit = Effect.fn(function* (file: string, body: string, date: string, as?: string) {
        yield* fileSystem.writeFileString(path.join(repo, file), body);
        yield* git(repo, ["add", file]);
        yield* git(repo, [...(as ? ["-c", `user.email=${as}`] : []), "commit", "-m", file], date);
      });
      yield* commit("old.txt", "x\n", "2025-06-01T12:00:00Z");
      yield* commit("mine.txt", "a\nb\n", "2026-06-01T12:00:00Z");
      yield* commit("theirs.txt", "c\n", "2026-06-02T12:00:00Z", "someone@example.com");
      yield* seed(repo);

      const service = yield* WrappedService.WrappedService;
      const input = { year: 2026, timeZone: "Asia/Taipei" };
      // Two opens at once share one read instead of each walking the database and git.
      const [year, again] = yield* Effect.all([service.readYear(input), service.readYear(input)], {
        concurrency: 2,
      });
      assert.strictEqual(again, year);

      assert.deepStrictEqual(
        { ...year.rhythm, promptsByHour: undefined, promptsByMonth: undefined },
        {
          threads: 1,
          prompts: 5,
          turns: 3,
          messages: 7,
          activeDays: 4,
          longestStreak: 3,
          promptsByWeekday: [0, 1, 1, 2, 1, 0, 0],
          busiestDay: { date: "2026-03-04", prompts: 2 },
          promptsByHour: undefined,
          promptsByMonth: undefined,
        },
      );
      assert.deepStrictEqual(
        year.rhythm.promptsByHour.flatMap((count, hour) => (count > 0 ? [[hour, count]] : [])),
        [
          [1, 1],
          [2, 2],
          [9, 1],
          [10, 1],
        ],
      );
      assert.deepStrictEqual(year.rhythm.promptsByMonth.slice(0, 3), [1, 0, 4]);
      assert.deepStrictEqual(year.models, {
        top: [
          { model: "model-a", driver: ProviderDriverKind.make("codex"), turns: 2 },
          { model: "model-b", driver: ProviderDriverKind.make("claudeAgent"), turns: 1 },
        ],
        providers: [
          { driver: ProviderDriverKind.make("codex"), turns: 2 },
          { driver: ProviderDriverKind.make("claudeAgent"), turns: 1 },
        ],
        distinctModels: 2,
        tokens: { input: 100, cachedInput: 60, output: 10 },
      });
      assert.deepStrictEqual(year.projects, { active: 1, top: [{ title: "Alpha", turns: 3 }] });
      assert.deepStrictEqual(year.agents, {
        delegated: 1,
        nativeSubagents: 1,
        peakParallel: 3,
        judgesPanels: 1,
        worktrees: 1,
        crossMachineTasks: 0,
      });
      assert.deepStrictEqual(year.devices, {
        platforms: ["ios", "macos"],
        linkedEnvironments: 0,
        mobilePrompts: 1,
      });
      assert.deepStrictEqual(year.shipping, { pullRequestsOpened: 1, pullRequestsMerged: 1 });
      assert.deepStrictEqual(year.git, {
        commits: 1,
        repositories: 1,
        additions: 2,
        deletions: 0,
      });
    }),
  );

  it.effect("rejects an unknown time zone", () =>
    Effect.gen(function* () {
      const service = yield* WrappedService.WrappedService;
      const error = yield* Effect.flip(service.readYear({ year: 2026, timeZone: "Mars/Olympus" }));
      assert.strictEqual(error.reason, "invalidTimeZone");
    }),
  );
});
