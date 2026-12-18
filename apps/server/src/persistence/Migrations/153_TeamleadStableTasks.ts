import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Older plans left unreachable attempts marked current. Do not revive them on upgrade.
  yield* sql`UPDATE teamlead_attempts AS a SET is_current = 0
    WHERE is_current = 1 AND plan_version <> (
      SELECT s.plan_version FROM teamlead_sessions s
      WHERE s.environment_id = a.environment_id AND s.lead_id = a.lead_id
    )`;
  yield* sql`DROP INDEX teamlead_current`;
  yield* sql`CREATE UNIQUE INDEX teamlead_current
    ON teamlead_attempts(environment_id, lead_id, task_id) WHERE is_current = 1`;
  yield* sql`UPDATE teamlead_attempts AS a SET attempt_json = json_set(attempt_json, '$.baseSha', (
      SELECT json_extract(p.plan_json, '$.baseSha') FROM teamlead_plans p
      WHERE p.environment_id = a.environment_id AND p.lead_id = a.lead_id
        AND p.version = a.plan_version
    )) WHERE json_extract(attempt_json, '$.baseSha') IS NULL`;
});
