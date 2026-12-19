import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Leads are now told of accepted results and of a completed team. Those reached before this
  // migration count as told, so an older team does not report its past on its next change. The
  // keys are those of `teamleadProgress` milestones; a recorded acceptance stands for its own.
  yield* sql`INSERT OR IGNORE INTO teamlead_wakes(environment_id,lead_id,decision_key,run_attempt_id)
    SELECT s.environment_id, s.lead_id,
      json_extract(t.value,'$.taskId') || ':accepted:'
        || json_extract(t.value,'$.acceptedResult.planVersion') || ':'
        || json_extract(t.value,'$.acceptedResult.attemptId') || ':'
        || json_extract(t.value,'$.acceptedResult.resultSha'),
      ''
    FROM teamlead_sessions s, json_each(s.state_json,'$.tasks') t
    WHERE json_type(t.value,'$.acceptedResult') = 'object'`;
  // Only a team with every task it keeps accepted has a completion.
  yield* sql`INSERT OR IGNORE INTO teamlead_wakes(environment_id,lead_id,decision_key,run_attempt_id)
    SELECT environment_id, lead_id, 'complete:' || group_concat(result, ',' ORDER BY result), ''
    FROM (
      SELECT s.environment_id, s.lead_id,
        json_extract(t.value,'$.taskId') || '@'
          || json_extract(t.value,'$.acceptedResult.resultSha') AS result
      FROM teamlead_sessions s
      JOIN teamlead_plans p ON p.environment_id = s.environment_id AND p.lead_id = s.lead_id
        AND p.version = s.plan_version
      JOIN json_each(p.plan_json,'$.tasks') spec
      LEFT JOIN json_each(s.state_json,'$.tasks') t
        ON json_extract(t.value,'$.taskId') = json_extract(spec.value,'$.taskId')
          AND json_type(t.value,'$.acceptedResult') = 'object'
      WHERE json_extract(spec.value,'$.cancelled') IS NOT 1
    )
    GROUP BY environment_id, lead_id
    HAVING count(*) = count(result)`;
});
