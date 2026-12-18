import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("153_TeamleadStableTasks", (it) => {
  it.effect(
    "retires hidden M2 attempts, backfills each base and enforces one current attempt per task",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 152 });
        const first = "a".repeat(40);
        const second = "b".repeat(40);
        yield* sql`INSERT INTO teamlead_plans VALUES
        ('env','lead',1,json_object('baseSha',${first})),
        ('env','lead',2,json_object('baseSha',${second}))`;
        yield* sql`INSERT INTO teamlead_sessions VALUES ('env','lead',6,2,'{}',0)`;
        yield* sql`INSERT INTO teamlead_attempts
        (environment_id,lead_id,attempt_id,plan_version,task_id,delegation_id,active,attempt_json)
        VALUES ('env','lead','old',1,'task','old',0,'{}'), ('env','lead','new',2,'task','new',0,'{}')`;
        yield* runMigrations({ toMigrationInclusive: 153 });
        assert.deepEqual(
          yield* sql`SELECT is_current, json_extract(attempt_json,'$.baseSha') AS base
        FROM teamlead_attempts ORDER BY plan_version`,
          [
            { is_current: 0, base: first },
            { is_current: 1, base: second },
          ],
        );
        assert.isEmpty(
          yield* sql`UPDATE OR IGNORE teamlead_attempts SET is_current=1 WHERE attempt_id='old' RETURNING attempt_id`,
        );
      }),
  );
});
