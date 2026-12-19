import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE teamlead_publications ADD COLUMN standing_grant TEXT`;
  yield* sql`CREATE TABLE teamlead_project_permissions (
    environment_id TEXT NOT NULL, project_id TEXT NOT NULL, grant_json TEXT NOT NULL,
    PRIMARY KEY(environment_id,project_id))`;
  yield* sql`CREATE TABLE teamlead_human_messages (
    message_id TEXT PRIMARY KEY, lead_id TEXT NOT NULL, session_id TEXT NOT NULL, project_id TEXT NOT NULL,
    revision INTEGER NOT NULL, body TEXT NOT NULL, used_by TEXT)`;
  yield* sql`CREATE INDEX teamlead_latest_message ON teamlead_human_messages(lead_id,revision)`;
  yield* sql`CREATE INDEX teamlead_project ON teamlead_sessions(environment_id,json_extract(state_json,'$.projectPermissions.projectId'))`;
});
