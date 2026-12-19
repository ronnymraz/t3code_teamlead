import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("156_TeamleadMilestones", (it) => {
  it.effect(
    "records the acceptances and completions of existing teams as told, under the keys teamleadProgress derives",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 155 });
        const x = "a".repeat(40);
        const y = "b".repeat(40);
        const accepted = (taskId: string, resultSha: string) => ({
          taskId,
          acceptedResult: { planVersion: 1, taskId, attemptId: `${taskId}-1`, resultSha },
        });
        const team = (lead: string, specs: object[], tasks: object[]) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO teamlead_plans VALUES ('env',${lead},1,${JSON.stringify({ tasks: specs })})`;
            yield* sql`INSERT INTO teamlead_sessions (environment_id,lead_id,revision,plan_version,state_json,launchable)
              VALUES ('env',${lead},4,1,${JSON.stringify({ tasks })},0)`;
          });
        // Every task it keeps is accepted; a cancelled task with an accepted result does not count.
        yield* team(
          "done",
          [{ taskId: "b" }, { taskId: "a" }, { taskId: "c", cancelled: true }],
          [accepted("b", y), accepted("a", x), accepted("c", x)],
        );
        // One task is still open, so the team has no completion.
        yield* team(
          "open",
          [{ taskId: "a" }, { taskId: "b" }],
          [accepted("a", x), { taskId: "b", acceptedResult: null }],
        );
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 156 }), [
          [156, "TeamleadMilestones"],
        ]);
        assert.deepEqual(
          yield* sql`SELECT lead_id, decision_key, run_attempt_id FROM teamlead_wakes
            ORDER BY lead_id, decision_key`,
          [
            { lead_id: "done", decision_key: `a:accepted:1:a-1:${x}`, run_attempt_id: "" },
            { lead_id: "done", decision_key: `b:accepted:1:b-1:${y}`, run_attempt_id: "" },
            { lead_id: "done", decision_key: `c:accepted:1:c-1:${x}`, run_attempt_id: "" },
            { lead_id: "done", decision_key: `complete:a@${x},b@${y}`, run_attempt_id: "" },
            { lead_id: "open", decision_key: `a:accepted:1:a-1:${x}`, run_attempt_id: "" },
          ],
        );
      }),
  );
});
