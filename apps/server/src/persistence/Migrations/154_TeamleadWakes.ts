import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per lead decision, so a decision wakes the lead at most once across restarts.
  // A wake is pending until dispatched and done once dispatched for nothing still undecided.
  yield* sql`CREATE TABLE teamlead_wakes (
    environment_id TEXT NOT NULL,
    lead_id TEXT NOT NULL,
    decision_key TEXT NOT NULL,
    wake_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','dispatched','done')),
    PRIMARY KEY (environment_id, lead_id, decision_key)
  )`;
  yield* sql`CREATE INDEX teamlead_wakes_open ON teamlead_wakes(environment_id, lead_id, state)
    WHERE state <> 'done'`;
  // Startup recovery now also evaluates sessions whose lead has a decision. The first startup
  // reconciles every approved session once and stores the narrower flag.
  yield* sql`UPDATE teamlead_sessions SET launchable = 1
    WHERE json_extract(state_json, '$.startApproval') IS NOT NULL AND halted = 0`;
});
