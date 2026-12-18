import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("155_TeamleadDeliveryRecords", (it) => {
  it.effect(
    "keeps a 154 database's wakes, adds command receipts and marks only the results a lead was told",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 154 });
        const x = "a".repeat(40);
        yield* sql`INSERT INTO teamlead_plans VALUES ('env','lead',1,'{}')`;
        yield* sql`INSERT INTO teamlead_sessions VALUES ('env','lead',4,1,'{}',0)`;
        const attempt = (id: string, task: string, current: number, json: object) =>
          sql`INSERT INTO teamlead_attempts
            (environment_id,lead_id,attempt_id,plan_version,task_id,delegation_id,active,is_current,attempt_json)
            VALUES ('env','lead',${id},1,${task},${`delegation-${id}`},0,${current},${JSON.stringify(json)})`;
        const completion = (id: string, state: string) =>
          sql`INSERT INTO orchestration_v2_projection_subagents
            (subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,updated_at,payload_json,completion_delivery_state)
            VALUES (${`delegation-${id}`},'lead','parent','codex',${`child-${id}`},'app_owned','completed',
              '2026-12-16T00:00:00Z','{}',${state})`;
        // Told: a completed result and a failed attempt whose completions reached the lead.
        yield* attempt("done", "a", 1, { status: "completed", resultSha: x });
        yield* completion("done", "delivered");
        yield* attempt("failed", "b", 1, { status: "failed" });
        yield* completion("failed", "acknowledged");
        // Not told: a completion still pending, and an attempt a retry replaced.
        yield* attempt("pending", "c", 1, { status: "completed", resultSha: x });
        yield* completion("pending", "pending");
        yield* attempt("replaced", "d", 0, { status: "completed", resultSha: x });
        yield* completion("replaced", "delivered");
        yield* sql`INSERT INTO teamlead_wakes VALUES ('env','lead',${`e:review:1:e-1:${x}`},'attempt-1')`;
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 155 }), [
          [155, "TeamleadDeliveryRecords"],
        ]);
        assert.deepEqual(
          yield* sql`SELECT decision_key, run_attempt_id, revision FROM teamlead_wakes
            ORDER BY decision_key`,
          [
            { decision_key: `a:review:1:done:${x}`, run_attempt_id: "", revision: null },
            { decision_key: "b:limit:1:failed", run_attempt_id: "", revision: null },
            { decision_key: "b:retry:1:failed", run_attempt_id: "", revision: null },
            { decision_key: `e:review:1:e-1:${x}`, run_attempt_id: "attempt-1", revision: null },
          ],
        );
        yield* sql`INSERT INTO teamlead_receipts VALUES ('env','lead','dup','{}',4)`;
        assert.isEmpty(
          yield* sql`INSERT OR IGNORE INTO teamlead_receipts VALUES ('env','lead','dup','{}',5)
            RETURNING command_id`,
        );
        assert.deepEqual(yield* runMigrations(), []);
      }),
  );
});
