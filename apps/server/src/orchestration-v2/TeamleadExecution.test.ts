import * as Store from "./TeamleadProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  RunId,
  TeamleadError,
  TeamleadPlan,
  ThreadId,
  type TeamleadAttempt,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Execution from "./TeamleadExecution.ts";

const scope = { environmentId: EnvironmentId.make("owner"), leadThreadId: ThreadId.make("lead") };
const baseSha = "a".repeat(40);
const plan = Schema.decodeUnknownSync(TeamleadPlan)({
  version: 1,
  brief: "Plan",
  baseSha,
  maxParallelism: 1,
  tasks: ["first", "dependent", "other"].map((taskId) => ({
    taskId,
    title: taskId,
    brief: taskId,
    dependsOn: taskId === "dependent" ? ["first"] : [],
    worker: {
      environmentId: "owner",
      providerInstanceId: "codex",
      model: "model",
      role: "implementation",
    },
  })),
});
const human = { kind: "user", id: "session" } as const;
const lead = { kind: "agent", id: "lead" } as const;
const start = {
  scope,
  commandId: CommandId.make("start"),
  expectedRevision: 1,
  action: { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: baseSha },
} as const;

it.effect(
  "binds approval to the revision, recovers the same reservation and fills only eligible slots",
  () => {
    const calls: TeamleadAttempt[] = [];
    let done = false;
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      validate: () => Effect.void,
      reconcile: (_, __, task, attempt) =>
        Effect.suspend(() => {
          calls.push(attempt);
          if (calls.length === 1)
            return Effect.fail(new TeamleadError({ code: "not-found", message: "lost reply" }));
          return Effect.succeed({
            ...attempt,
            child: {
              environmentId: scope.environmentId,
              threadId: IdAllocator.derive.delegatedTaskThread({
                commandId: Execution.workerCommandId(attempt.attemptId),
              }),
            },
            childRunId: RunId.make(task.taskId),
            ...(done
              ? {
                  status:
                    task.taskId === "dependent" ? ("failed" as const) : ("completed" as const),
                  workState: "result_available" as const,
                  actualBaseSha: baseSha,
                  resultSha: baseSha,
                }
              : { status: "running" as const }),
          });
        }),
    });
    return Effect.gen(function* () {
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const sql = yield* SqlClient.SqlClient;
      const read = store.getSession(scope).pipe(Effect.map((s) => s!));
      const proposal = {
        scope,
        commandId: CommandId.make("propose"),
        expectedRevision: 0,
        action: { _tag: "propose", plan },
      } as const;
      yield* execution.command(proposal, human).pipe(Effect.flip);
      yield* execution.command(proposal, lead);
      let session = yield* read;
      assert.equal(session.revision, 1);
      assert.isNull(session.startApproval);
      for (const actor of [lead, { kind: "system", id: "schedule" } as const]) {
        assert.equal((yield* execution.command(start, actor).pipe(Effect.flip)).code, "forbidden");
      }
      for (const change of [
        { expectedRevision: 0 },
        { action: { ...start.action, planVersion: 2 } },
        { action: { ...start.action, confirmedBaseSha: "b".repeat(40) } },
      ]) {
        yield* execution.command({ ...start, ...change }, human).pipe(Effect.flip);
      }
      assert.isEmpty(calls);
      yield* sql`CREATE TEMP TRIGGER fail_launch BEFORE INSERT ON teamlead_attempts BEGIN SELECT RAISE(ABORT, 'launch fault'); END`;
      yield* execution.command(start, human).pipe(Effect.flip);
      assert.isNull(yield* store.getReceipt(start, human));
      assert.isNull((yield* read).startApproval);
      yield* sql`DROP TRIGGER fail_launch`;
      yield* execution.command(start, human).pipe(Effect.flip);
      session = yield* read;
      assert.equal(session.revision, 3);
      yield* execution.recover;
      assert.deepEqual(calls[0], calls[1]);
      assert.deepEqual(
        yield* execution.command(start, human),
        yield* store.getReceipt(start, human),
      );
      session = yield* read;
      yield* execution
        .command(
          { ...start, expectedRevision: session.revision, commandId: CommandId.make("duplicate") },
          human,
        )
        .pipe(Effect.flip);
      assert.deepEqual([...new Set(calls.map((a) => a.taskId))], ["first"]);
      assert.isUndefined(execution.observe(ThreadId.make("ordinary")));
      const child = session.tasks[0]!.currentAttempt!.child!.threadId;
      done = true;
      yield* execution.observe(child)!;
      assert.isUndefined(execution.observe(child));
      assert.deepEqual([...new Set(calls.map((a) => a.taskId))], ["first", "other"]);
      session = yield* read;
      const first = session.tasks[0]!.currentAttempt!;
      const result = {
        planVersion: 1,
        taskId: first.taskId,
        attemptId: first.attemptId,
        resultSha: baseSha,
      };
      const accept = {
        scope,
        commandId: CommandId.make("accept"),
        expectedRevision: session.revision,
        action: { _tag: "accept", result },
      } as const;
      assert.equal(
        (yield* execution.command(accept, lead).pipe(Effect.flip)).code,
        "invalid-transition",
      );
      for (const verdict of ["changes-requested", "approved"] as const) {
        yield* execution.command(
          {
            ...accept,
            expectedRevision: (yield* read).revision,
            commandId: CommandId.make(verdict),
            action: { _tag: "review", review: { result, verdict } },
          },
          lead,
        );
        if (verdict === "changes-requested")
          yield* execution
            .command({ ...accept, expectedRevision: (yield* read).revision }, lead)
            .pipe(Effect.flip);
      }
      const approved = { ...accept, expectedRevision: (yield* read).revision };
      yield* execution.command(approved, lead);
      assert.equal(calls.at(-1)?.taskId, "dependent");
      yield* execution.command(approved, lead);
      yield* execution.recover;
      assert.lengthOf(
        calls.filter((a) => a.taskId === "dependent"),
        1,
      );
      assert.equal(new Set(calls.map((a) => a.delegationId)).size, 3);
      session = yield* read;
      const failed = session.tasks[1]!.currentAttempt!;
      const retry = {
        scope,
        commandId: CommandId.make("retry"),
        expectedRevision: session.revision,
        action: {
          _tag: "retry",
          attempt: {
            taskId: failed.taskId,
            attemptId: failed.attemptId,
            planVersion: failed.planVersion,
          },
        },
      } as const;
      yield* execution.command(retry, lead).pipe(Effect.flip);
      yield* execution.command(retry, human);
      yield* execution.command(retry, human);
      assert.equal(new Set(calls.map((a) => a.delegationId)).size, 4);
      const replacement = (yield* read).tasks[1]!.currentAttempt!;
      assert.notEqual(replacement.attemptId, failed.attemptId);
      assert.equal(replacement.providerInstanceId, failed.providerInstanceId);
      assert.equal(replacement.model, failed.model);
    }).pipe(
      Effect.provide(
        Execution.layer.pipe(
          Layer.provideMerge([
            Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
            Layer.succeed(Execution.WorkerRuntime, workers),
            NodeCrypto.layer,
          ]),
        ),
      ),
    );
  },
);
