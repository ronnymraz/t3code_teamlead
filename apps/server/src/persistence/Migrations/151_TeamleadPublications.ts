import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE teamlead_publications (
      environment_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      result_sha TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      published_branch TEXT NOT NULL,
      PRIMARY KEY (environment_id, lead_id, attempt_id, result_sha, repository_id),
      FOREIGN KEY (environment_id, lead_id, attempt_id)
        REFERENCES teamlead_attempts (environment_id, lead_id, attempt_id)
    )
  `;
});
