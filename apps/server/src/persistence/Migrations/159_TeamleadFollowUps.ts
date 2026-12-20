import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE teamlead_chat_followups (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, lead_id TEXT NOT NULL, message_id TEXT NOT NULL, superseded INTEGER NOT NULL DEFAULT 0,
    command_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, body TEXT NOT NULL, updated TEXT NOT NULL,
    reply_id TEXT, reply_updated TEXT, candidates TEXT NOT NULL, resolution TEXT)`;
  yield* sql`CREATE INDEX teamlead_followups ON teamlead_chat_followups(lead_id,sequence)`;
});
