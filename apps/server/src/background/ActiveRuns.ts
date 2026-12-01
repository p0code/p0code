import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Whether any agent turn or command run is underway; runs waiting on the user do not count. */
export const hasActiveRun = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly active: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE status IN ('preparing', 'starting', 'running')
    ) AS active
  `;
  return rows[0]?.active === 1;
});
