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
  // A worker's completion that reached the lead before TeamLead sent its own wakes told the lead
  // about the result it had then, and only that result: a later commit is still sent. The keys are
  // those `teamleadProgress` gives a review, retry or limit of that attempt.
  yield* sql`INSERT OR IGNORE INTO teamlead_wakes(environment_id,lead_id,decision_key,run_attempt_id)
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
      AND (known.kind <> 'review' OR json_extract(a.attempt_json, '$.resultSha') IS NOT NULL)`;
});
