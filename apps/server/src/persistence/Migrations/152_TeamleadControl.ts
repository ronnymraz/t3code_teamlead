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
  // A hold or Stop raises a thread's counter in its own commit. A TeamLead delivery reaches its
  // provider only while the counters it was decided under are unchanged.
  yield* sql`CREATE TABLE teamlead_delivery_fences (
    thread_id TEXT PRIMARY KEY,
    hold_epoch INTEGER NOT NULL DEFAULT 0,
    stop_epoch INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID`;
  // A person's or agent's message inside a TeamLead run that its provider confirmed. Rebuilt
  // history on a TeamLead thread keeps only these and each run's own accepted prompt.
  yield* sql`CREATE TABLE teamlead_accepted_inputs (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, message_id, run_id)
  ) WITHOUT ROWID`;
});
