import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// `deploy:operate` is new, not split from an existing scope. A credential holding
// `terminal:operate` can already run `docker` as this OS user, so granting it there adds no
// authority; narrower credentials stay without it.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE auth_sessions
    SET scopes = json_insert(scopes, '$[#]', 'deploy:operate')
    WHERE revoked_at IS NULL
      AND json_valid(scopes)
      AND EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = 'terminal:operate')
      AND NOT EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = 'deploy:operate')
  `;
  yield* sql`
    UPDATE auth_pairing_links
    SET scopes = json_insert(scopes, '$[#]', 'deploy:operate')
    WHERE revoked_at IS NULL
      AND consumed_at IS NULL
      AND json_valid(scopes)
      AND EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = 'terminal:operate')
      AND NOT EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = 'deploy:operate')
  `;
});
