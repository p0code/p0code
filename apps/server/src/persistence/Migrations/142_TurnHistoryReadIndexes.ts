import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Shell refreshes seek each provider thread's newest token usage. Keep both expressions identical
  // to ProjectionStore's selectShellLatestTurnUsageRows. The key is NULL for usage that does not
  // sort as text, and that query reads every such row. '????-*' keeps 'now' away from strftime,
  // which an index rejects as non-deterministic.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_latest_usage_idx
    ON orchestration_v2_projection_provider_turns(
      provider_thread_id,
      CASE WHEN typeof(json_extract(payload_json, '$.tokenUsage.usedTokens')) = 'integer'
        AND json_extract(payload_json, '$.tokenUsage.updatedAt') GLOB '????-*'
      THEN CASE WHEN strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(payload_json, '$.tokenUsage.updatedAt'), '+0 seconds')
          = json_extract(payload_json, '$.tokenUsage.updatedAt')
        THEN json_extract(payload_json, '$.tokenUsage.updatedAt') END END,
      ordinal
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.tokenUsage') IS NOT NULL END
  `;

  // A turn start reads a thread's attempts and provider turns in this order without sorting them.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_run_attempts_thread_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_run_attempts_thread_idx
    ON orchestration_v2_projection_run_attempts(thread_id, run_id, attempt_ordinal)
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_provider_turns_thread_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_thread_idx
    ON orchestration_v2_projection_provider_turns(thread_id, provider_thread_id, ordinal)
  `;
});
