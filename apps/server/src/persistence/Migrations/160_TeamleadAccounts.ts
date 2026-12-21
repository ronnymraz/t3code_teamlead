import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Login bindings stay out of plan history and session snapshots.
  yield* sql`ALTER TABLE teamlead_attempts ADD COLUMN account_binding TEXT`;
  yield* sql`CREATE TABLE teamlead_account_consent (
    environment_id TEXT NOT NULL, lead_id TEXT NOT NULL, plan_version INTEGER NOT NULL,
    project_id TEXT NOT NULL, instance_id TEXT NOT NULL, account_key TEXT NOT NULL,
    PRIMARY KEY(environment_id,lead_id,plan_version,project_id,instance_id),
    FOREIGN KEY(environment_id,lead_id,plan_version) REFERENCES teamlead_plans(environment_id,lead_id,version)
  )`;
});
