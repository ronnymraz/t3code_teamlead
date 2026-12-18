import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("155_TeamleadDeliveryRecords", (it) => {
  it.effect(
    "keeps a 154 database's wakes, adds receipts and the delivery record, and marks only the results a lead was told of",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 154 });
        const x = "a".repeat(40);
        const y = "b".repeat(40);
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
        let revision = 0;
        // What the attempt's history recorded, as its result was observed.
        const recorded = (id: string, status: string, resultSha?: string) =>
          sql`INSERT INTO teamlead_history(environment_id,lead_id,revision,entry_json)
            VALUES ('env','lead',${++revision},${JSON.stringify({
              revision,
              at: "2026-12-16T00:00:00.000Z",
              change: { _tag: "attempt", attempt: { attemptId: id, status, resultSha } },
            })})`;
        // Told: a completed result and a failed attempt whose completions reached the lead.
        yield* attempt("done", "a", 1, { status: "completed", resultSha: x });
        yield* recorded("done", "completed");
        yield* recorded("done", "completed", x);
        yield* completion("done", "delivered");
        yield* attempt("failed", "b", 1, { status: "failed" });
        yield* recorded("failed", "failed");
        yield* completion("failed", "acknowledged");
        // Not told: a completion still pending, and an attempt a retry replaced.
        yield* attempt("pending", "c", 1, { status: "completed", resultSha: x });
        yield* recorded("pending", "completed", x);
        yield* completion("pending", "pending");
        yield* attempt("replaced", "d", 0, { status: "completed", resultSha: x });
        yield* recorded("replaced", "completed", x);
        yield* completion("replaced", "delivered");
        // Not told: a refresh moved the result to y, no recorded commit, and a failure after one.
        yield* attempt("refreshed", "f", 1, { status: "completed", resultSha: y });
        yield* recorded("refreshed", "completed", x);
        yield* recorded("refreshed", "completed", y);
        yield* completion("refreshed", "delivered");
        yield* attempt("unrecorded", "g", 1, { status: "completed", resultSha: x });
        yield* completion("unrecorded", "claimed");
        yield* attempt("lost", "h", 1, { status: "failed" });
        yield* recorded("lost", "completed", x);
        yield* recorded("lost", "failed");
        yield* completion("lost", "delivered");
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
        // Nothing is recorded as owed until startup records it; the sequence starts there.
        assert.deepEqual(yield* sql`SELECT owed_json, delivery_sequence FROM teamlead_sessions`, [
          { owed_json: "[]", delivery_sequence: 0 },
        ]);
        yield* sql`INSERT INTO teamlead_receipts VALUES ('env','lead','dup','{}',4)`;
        assert.isEmpty(
          yield* sql`INSERT OR IGNORE INTO teamlead_receipts VALUES ('env','lead','dup','{}',5)
            RETURNING command_id`,
        );
        assert.deepEqual(yield* runMigrations(), []);
      }),
  );
});
