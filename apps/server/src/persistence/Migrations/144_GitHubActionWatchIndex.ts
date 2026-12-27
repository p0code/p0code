import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Watches with no conclusion come first. Match the reactor's query to skip every idle thread.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_github_action_watches
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.githubActionRuns[0].conclusion') END) = 'null'
  `;
});
