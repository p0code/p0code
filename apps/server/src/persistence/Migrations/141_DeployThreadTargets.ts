import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Scratch threads share a project. Their app names must outlive the capped deployment history.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE deploy_thread_targets (
      account_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      PRIMARY KEY (account_id, thread_id),
      UNIQUE (account_id, target_id)
    )
  `;
});
