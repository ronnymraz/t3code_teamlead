import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Derive the dispatch guards from the same projections clients read, including pre-control rows.
  yield* sql`ALTER TABLE teamlead_sessions ADD COLUMN halted INTEGER
    GENERATED ALWAYS AS (json_extract(state_json, '$.halted') IS 1) VIRTUAL`;
  yield* sql`ALTER TABLE teamlead_attempts ADD COLUMN user_controlled INTEGER
    GENERATED ALWAYS AS (json_extract(attempt_json, '$.control') IS 'user') VIRTUAL`;
  yield* sql`CREATE INDEX teamlead_by_thread ON teamlead_sessions(lead_id)`;
});
