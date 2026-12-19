import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("155_TeamleadDeliveryRecords", (it) => {
  it.effect(
    "keeps a 154 database's wakes, adds receipts and the delivery record, and records the runs that carried a completion",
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
        // The delivery flag a server before TeamLead wakes set on the worker's completion.
        const flagged = (id: string, state: string) =>
          sql`INSERT INTO orchestration_v2_projection_subagents
            (subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,updated_at,payload_json,completion_delivery_state)
            VALUES (${`delegation-${id}`},'lead','parent','codex',${`child-${id}`},'app_owned','completed',
              '2026-12-16T00:00:00Z','{}',${state})`;
        // The completion it queued on the lead naming these delegations, and the run that carried it,
        // or that still waits to.
        let runs = 0;
        const sentAs = (status: string, ...ids: readonly string[]) =>
          Effect.gen(function* () {
            const run = ++runs;
            yield* sql`INSERT INTO orchestration_v2_projection_messages
              (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
              VALUES (${`completion-${run}`},'lead',${`run-${run}`},'user',0,
                '2026-12-16T00:00:00Z','2026-12-16T00:00:00Z',${JSON.stringify({
                  text: "Delegated tasks reached terminal states.",
                  delegatedCompletion: {
                    parentRunId: "run-0",
                    generation: run,
                    taskIds: ids.map((id) => `delegation-${id}`),
                  },
                })})`;
            yield* sql`INSERT INTO orchestration_v2_projection_runs
              (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
              VALUES (${`run-${run}`},'lead',${run},'codex',${status},'2026-12-16T00:00:00Z',
                ${JSON.stringify({ userMessageId: `completion-${run}` })})`;
            yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id,thread_id,
                run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
              VALUES (${`carried-${run}`},'lead',${`run-${run}`},1,'node','codex','provider-thread',
                ${status === "queued" ? "pending" : status},'{}')`;
          });
        const sent = (...ids: readonly string[]) => sentAs("completed", ...ids);
        let revision = 0;
        // What the attempt's history recorded, as its result was observed.
        const recorded = (id: string, status: string, resultSha?: string) =>
          sql`INSERT INTO teamlead_history(environment_id,lead_id,revision,entry_json)
            VALUES ('env','lead',${++revision},${JSON.stringify({
              revision,
              at: "2026-12-16T00:00:00.000Z",
              change: { _tag: "attempt", attempt: { attemptId: id, status, resultSha } },
            })})`;
        // Recorded as carried by each run that sent them: a completed result sent twice, and a
        // failed attempt sent with it once. Whether the lead's provider kept them is the store's to
        // judge, as for a wake.
        yield* attempt("done", "a", 1, { status: "completed", resultSha: x });
        yield* recorded("done", "completed");
        yield* recorded("done", "completed", x);
        yield* flagged("done", "delivered");
        yield* attempt("failed", "b", 1, { status: "failed" });
        yield* recorded("failed", "failed");
        yield* flagged("failed", "acknowledged");
        yield* sent("done");
        yield* sent("done", "failed");
        // Not recorded: delivery flags with no message sent, and an attempt a retry replaced.
        yield* attempt("unsent", "c", 1, { status: "completed", resultSha: x });
        yield* recorded("unsent", "completed", x);
        yield* flagged("unsent", "delivered");
        yield* attempt("replaced", "d", 0, { status: "completed", resultSha: x });
        yield* recorded("replaced", "completed", x);
        yield* flagged("replaced", "delivered");
        // Not recorded: a refresh moved the result to y, no recorded commit, and a failure after one.
        yield* attempt("refreshed", "f", 1, { status: "completed", resultSha: y });
        yield* recorded("refreshed", "completed", x);
        yield* recorded("refreshed", "completed", y);
        yield* attempt("unrecorded", "g", 1, { status: "completed", resultSha: x });
        yield* attempt("lost", "h", 1, { status: "failed" });
        yield* recorded("lost", "completed", x);
        yield* recorded("lost", "failed");
        yield* sent("replaced", "refreshed", "unrecorded", "lost");
        // Not recorded: a completion still queued, which startup withdraws before it can start.
        yield* attempt("queued", "q", 1, { status: "completed", resultSha: x });
        yield* recorded("queued", "completed", x);
        yield* flagged("queued", "claimed");
        yield* sentAs("queued", "queued");
        yield* sql`INSERT INTO teamlead_wakes VALUES ('env','lead',${`e:review:1:e-1:${x}`},'attempt-1')`;
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 155 }), [
          [155, "TeamleadDeliveryRecords"],
        ]);
        assert.deepEqual(
          yield* sql`SELECT decision_key, run_attempt_id, revision FROM teamlead_wakes
            ORDER BY decision_key, run_attempt_id`,
          [
            { decision_key: `a:review:1:done:${x}`, run_attempt_id: "carried-1", revision: null },
            { decision_key: `a:review:1:done:${x}`, run_attempt_id: "carried-2", revision: null },
            { decision_key: "b:limit:1:failed", run_attempt_id: "carried-2", revision: null },
            { decision_key: "b:retry:1:failed", run_attempt_id: "carried-2", revision: null },
            { decision_key: `e:review:1:e-1:${x}`, run_attempt_id: "attempt-1", revision: null },
          ],
        );
        // Nothing is recorded as owed or holding until the server records it; the sequence starts there.
        assert.deepEqual(
          yield* sql`SELECT owed_json, delivery_sequence, hold, wake_release FROM teamlead_sessions`,
          [{ owed_json: "[]", delivery_sequence: 0, hold: null, wake_release: null }],
        );
        yield* sql`INSERT INTO teamlead_receipts VALUES ('env','lead','dup','{}',4)`;
        assert.isEmpty(
          yield* sql`INSERT OR IGNORE INTO teamlead_receipts VALUES ('env','lead','dup','{}',5)
            RETURNING command_id`,
        );
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 155 }), []);
      }),
  );
});
