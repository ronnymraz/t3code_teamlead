import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Receipts of lead commands that repeated an action already recorded, which add no history row.
  yield* sql`CREATE TABLE teamlead_receipts (
    environment_id TEXT NOT NULL,
    lead_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    request_json TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (environment_id, lead_id, command_id)
  )`;
});
