import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Decisions a lead wake named, by the run attempt whose prompt named them. One counts as told
  // once that attempt's provider turn exists or its run completed. An empty attempt marks a
  // decision the lead learned another way. What the lead still owes is derived from its session.
  yield* sql`CREATE TABLE teamlead_wakes (
    environment_id TEXT NOT NULL,
    lead_id TEXT NOT NULL,
    decision_key TEXT NOT NULL,
    run_attempt_id TEXT NOT NULL,
    PRIMARY KEY (environment_id, lead_id, decision_key, run_attempt_id)
  )`;
  // Startup recovery now also evaluates sessions whose lead has a decision. The first startup
  // reconciles every approved session once and stores the narrower flag.
  yield* sql`UPDATE teamlead_sessions SET launchable = 1
    WHERE json_extract(state_json, '$.startApproval') IS NOT NULL AND halted = 0`;
});
