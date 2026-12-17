import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // M1 delegations have no approved plan or attempt identity. Only new proposals create sessions.
  yield* sql`
    CREATE TABLE teamlead_plans (
      environment_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      plan_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, lead_id, version)
    )
  `;
  yield* sql`
    CREATE TABLE teamlead_sessions (
      environment_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      plan_version INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      launchable INTEGER NOT NULL,
      PRIMARY KEY (environment_id, lead_id),
      FOREIGN KEY (environment_id, lead_id, plan_version)
        REFERENCES teamlead_plans (environment_id, lead_id, version)
    )
  `;
  yield* sql`CREATE INDEX teamlead_launchable ON teamlead_sessions(environment_id, lead_id) WHERE launchable = 1`;
  yield* sql`
    CREATE TABLE teamlead_attempts (
      environment_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      plan_version INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      delegation_id TEXT NOT NULL,
      child_environment_id TEXT,
      child_thread_id TEXT,
      active INTEGER NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 1,
      landing_request_revision INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      attempt_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, lead_id, attempt_id),
      UNIQUE (environment_id, delegation_id),
      UNIQUE (environment_id, child_environment_id, child_thread_id),
      FOREIGN KEY (environment_id, lead_id, plan_version)
        REFERENCES teamlead_plans (environment_id, lead_id, version)
    )
  `;
  yield* sql`CREATE UNIQUE INDEX teamlead_current ON teamlead_attempts(environment_id, lead_id, plan_version, task_id) WHERE is_current = 1`;
  yield* sql`CREATE INDEX teamlead_active ON teamlead_attempts(environment_id, lead_id) WHERE active = 1`;
  yield* sql`
    CREATE TABLE teamlead_history (
      environment_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      command_id TEXT,
      request_json TEXT,
      entry_json TEXT NOT NULL,
      entry_bytes INTEGER GENERATED ALWAYS AS (length(CAST(entry_json AS BLOB))) STORED,
      PRIMARY KEY (environment_id, lead_id, revision),
      FOREIGN KEY (environment_id, lead_id) REFERENCES teamlead_sessions (environment_id, lead_id)
    )
  `;
  yield* sql`CREATE UNIQUE INDEX teamlead_receipt ON teamlead_history(environment_id, lead_id, command_id)
    WHERE command_id IS NOT NULL`;
  yield* sql`CREATE INDEX teamlead_page ON teamlead_history(environment_id, lead_id, revision, entry_bytes)`;
});
