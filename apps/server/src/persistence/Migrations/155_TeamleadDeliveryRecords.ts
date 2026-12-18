import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The receipt of a TeamLead command that changed nothing and so has no history entry. A command
  // id has one receipt: this row or its history entry.
  yield* sql`CREATE TABLE teamlead_receipts (
    environment_id TEXT NOT NULL,
    lead_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    request_json TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (environment_id, lead_id, command_id)
  )`;
  // The session revision when a wake attempt's running write committed. A later resend lists the
  // lead's actions after it; rows recorded before this migration start no list.
  yield* sql`ALTER TABLE teamlead_wakes ADD COLUMN revision INTEGER`;
  // The tasks owed to the lead as last recorded, and a sequence that advances in the transaction
  // of every change to them or to the session. Snapshots carry both; startup records each lead's.
  yield* sql`ALTER TABLE teamlead_sessions ADD COLUMN owed_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE teamlead_sessions ADD COLUMN delivery_sequence INTEGER NOT NULL DEFAULT 0`;
  // A completion sent to the lead before TeamLead wakes names no commit. It counts as telling the
  // lead of the current result only if the attempt's history records that commit and no other (none
  // for a failure), so a commit refreshed in since is still sent. The keys are those
  // `teamleadProgress` gives a review, retry or limit of the attempt.
  yield* sql`WITH results AS (
      SELECT environment_id, lead_id,
        json_extract(entry_json, '$.change.attempt.attemptId') AS attempt_id,
        json_extract(entry_json, '$.change.attempt.resultSha') AS result_sha
      FROM teamlead_history
      WHERE json_extract(entry_json, '$.change._tag') = 'attempt'
        AND json_extract(entry_json, '$.change.attempt.resultSha') IS NOT NULL
    )
    INSERT OR IGNORE INTO teamlead_wakes(environment_id,lead_id,decision_key,run_attempt_id)
    SELECT a.environment_id, a.lead_id,
      a.task_id || ':' || known.kind || ':' || a.plan_version || ':' || a.attempt_id
        || CASE WHEN known.kind = 'review'
             THEN ':' || json_extract(a.attempt_json, '$.resultSha') ELSE '' END,
      ''
    FROM teamlead_attempts a
    JOIN orchestration_v2_projection_subagents s
      ON s.subagent_id = a.delegation_id AND s.thread_id = a.lead_id
    JOIN (
      SELECT 'completed' AS status, 'review' AS kind
      UNION ALL SELECT 'failed', 'retry' UNION ALL SELECT 'failed', 'limit'
      UNION ALL SELECT 'cancelled', 'retry' UNION ALL SELECT 'cancelled', 'limit'
      UNION ALL SELECT 'interrupted', 'retry' UNION ALL SELECT 'interrupted', 'limit'
    ) known ON known.status = json_extract(a.attempt_json, '$.status')
    WHERE a.is_current = 1
      AND s.completion_delivery_state IN ('claimed', 'delivered', 'acknowledged')
      AND (known.kind <> 'review' OR EXISTS (SELECT 1 FROM results r
        WHERE r.environment_id = a.environment_id AND r.lead_id = a.lead_id
          AND r.attempt_id = a.attempt_id
          AND r.result_sha = json_extract(a.attempt_json, '$.resultSha')))
      AND NOT EXISTS (SELECT 1 FROM results r
        WHERE r.environment_id = a.environment_id AND r.lead_id = a.lead_id
          AND r.attempt_id = a.attempt_id
          AND r.result_sha IS NOT json_extract(a.attempt_json, '$.resultSha'))`;
});
