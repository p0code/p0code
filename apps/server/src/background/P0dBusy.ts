import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SessionStore from "../auth/SessionStore.ts";
import * as SelfRelay from "../selfRelay/SelfRelay.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ActiveRuns from "./ActiveRuns.ts";

// A stopped server starts again only for a request, so a later scheduled run counts as well.
const hasScheduledRun = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly scheduled: number }>`
    SELECT EXISTS (
      SELECT 1 FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL
    ) AS scheduled
  `;
  return rows[0]?.scheduled === 1;
});

/** Whether stopping this server would end or miss something that p0d cannot see itself. */
export const isBusy = Effect.gen(function* () {
  const relay = yield* SelfRelay.SelfRelay;
  if ((yield* relay.status).linked) return true;
  const terminals = yield* TerminalManager.TerminalManager;
  const open = yield* terminals.listMetadata;
  if (open.some(({ status }) => status === "starting" || status === "running")) return true;
  const sessions = yield* SessionStore.SessionStore;
  if ((yield* sessions.listActive()).some(({ connected }) => connected)) return true;
  return (yield* ActiveRuns.hasActiveRun) || (yield* hasScheduledRun);
});
