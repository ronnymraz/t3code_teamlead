import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per lead decision. An open row is owed to the lead, and names the wake message that
  // carries it once one is sent. A done row reached the lead and is never sent again.
  yield* sql`CREATE TABLE teamlead_wakes (
    environment_id TEXT NOT NULL,
    lead_id TEXT NOT NULL,
    decision_key TEXT NOT NULL,
    wake_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('open','done')),
    PRIMARY KEY (environment_id, lead_id, decision_key)
  )`;
  yield* sql`CREATE INDEX teamlead_wakes_open ON teamlead_wakes(environment_id, lead_id, wake_id)
    WHERE state = 'open'`;
  // Startup recovery now also evaluates sessions whose lead has a decision. The first startup
  // reconciles every approved session once and stores the narrower flag.
  yield* sql`UPDATE teamlead_sessions SET launchable = 1
    WHERE json_extract(state_json, '$.startApproval') IS NOT NULL AND halted = 0`;
});
