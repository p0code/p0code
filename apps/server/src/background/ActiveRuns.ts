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

/**
 * Whether a provider CLI may be in use: any unfinished run, including one waiting on a person, or
 * background work `backgroundWorkHoldsCompletion` holds a thread for.
 */
export const hasProviderWork = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The JSON filter matches its partial index; json_each throws on a payload that is not JSON.
  const rows = yield* sql<{ readonly active: number }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      )
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider_thread
          INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
        WHERE (CASE WHEN json_valid(provider_thread.payload_json)
               THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
               ELSE 0 END)
          -- Recovery skips deleted threads, so their pending tasks are never cleared.
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS owner
            WHERE owner.thread_id = provider_thread.thread_id AND owner.deleted_at IS NOT NULL
          )
          AND EXISTS (
            SELECT 1 FROM json_each(
              CASE WHEN json_valid(provider_thread.payload_json)
              THEN provider_thread.payload_json ELSE '{}' END,
              '$.pendingBackgroundTasks'
            ) AS task
            WHERE json_extract(task.value, '$.awaited') = 1
              OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
          )
      )
    ) AS active
  `;
  return rows[0]?.active === 1;
});
