import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerConfig from "../config.ts";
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
  TeamleadTaskId,
  ThreadId,
  type TeamleadAttempt,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Execution from "./TeamleadExecution.ts";

const scope = { environmentId: EnvironmentId.make("owner"), leadThreadId: ThreadId.make("lead") };
const landingSupport = Layer.mergeAll(
  ProcessRunner.layer,
  GitVcsDriver.layer.pipe(
    Layer.provide([ServerConfig.layerTest("/repo", { prefix: "teamlead-" }), VcsProcess.layer]),
  ),
  Layer.succeed(ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused"),
  }),
).pipe(Layer.provideMerge([NodeServices.layer, NodeCrypto.layer]));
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
          if (calls.length <= 2)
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
      const receipt = yield* execution.command(start, human);
      assert.deepEqual(yield* execution.command(start, human), receipt);
      session = yield* read;
      assert.equal(session.revision, 3);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(calls, 3);
      assert.deepEqual(calls[0], calls[2]);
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
            landingSupport,
            Layer.succeed(Execution.WorkerRuntime, workers),
          ]),
        ),
      ),
    );
  },
);

it.effect(
  "isolates failed signoff reads from sibling settlement, reservations and recovery",
  () => {
    const parallel = TeamleadPlan.make({
      ...plan,
      maxParallelism: 2,
      tasks: [
        ...plan.tasks,
        ...["waiting", "tail"].map((id) => ({
          ...plan.tasks[2]!,
          taskId: TeamleadTaskId.make(id),
        })),
      ],
    });
    let failure: TeamleadError["code"] | undefined;
    let finishOther = false;
    let verification = 0;
    let dispatches = 0;
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      validate: () => Effect.void,
      reconcile: (_, __, task, attempt) =>
        Effect.gen(function* () {
          if (task.taskId === "first" && attempt.resultSha) {
            verification++;
            if (failure && (failure !== "not-found" || verification === 2))
              return yield* new TeamleadError({ code: failure, message: "temporary failure" });
          }
          if (task.taskId === "dependent") dispatches++;
          const complete = task.taskId === "first" || (finishOther && task.taskId === "other");
          return {
            ...attempt,
            child: { environmentId: scope.environmentId, threadId: ThreadId.make(task.taskId) },
            childRunId: RunId.make(task.taskId),
            ...(complete
              ? {
                  status: "completed" as const,
                  workState: "result_available" as const,
                  actualBaseSha: baseSha,
                  resultSha: baseSha,
                }
              : { status: "running" as const }),
          };
        }),
    });
    return Effect.gen(function* () {
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const read = store.getSession(scope).pipe(Effect.map((s) => s!));
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("plan"),
          expectedRevision: 0,
          action: { _tag: "propose", plan: parallel },
        },
        lead,
      );
      yield* execution.command(start, human);
      const first = (yield* read).tasks[0]!.currentAttempt!;
      const result = {
        planVersion: 1,
        taskId: first.taskId,
        attemptId: first.attemptId,
        resultSha: baseSha,
      };
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("review"),
          expectedRevision: (yield* read).revision,
          action: { _tag: "review", review: { result, verdict: "approved" } },
        },
        lead,
      );
      yield* store.commitCommand(
        {
          scope,
          commandId: CommandId.make("accept"),
          expectedRevision: (yield* read).revision,
          action: { _tag: "accept", result },
        },
        lead,
      );
      finishOther = true;
      failure = "stale-revision";
      yield* execution.recover;
      const tasks = (yield* read).tasks;
      assert.equal(tasks[2]?.currentAttempt?.status, "completed");
      assert.equal(tasks[4]?.currentAttempt?.status, "running");
      assert.isNull(tasks[1]?.currentAttempt);
      assert.deepEqual(tasks[0]?.acceptedResult, result);
      const waiting = tasks[3]!.currentAttempt!;
      yield* store.recordAttempt(scope, (yield* read).revision, {
        ...waiting,
        status: "failed",
        workState: "result_available",
      });
      failure = "stale-result";
      yield* execution.recover;
      assert.deepEqual((yield* read).tasks[0]?.acceptedResult, result);
      assert.isNull((yield* read).tasks[1]?.currentAttempt);
      verification = 0;
      failure = "not-found";
      yield* execution.recover;
      const reserved = (yield* read).tasks[1]!.currentAttempt!;
      assert.equal(reserved.status, "queued");
      assert.equal(dispatches, 0);
      failure = undefined;
      yield* TestClock.adjust("1 second");
      assert.equal((yield* read).tasks[1]?.currentAttempt?.attemptId, reserved.attemptId);
      assert.equal((yield* read).tasks[1]?.currentAttempt?.status, "running");
      assert.equal(dispatches, 1);
    }).pipe(
      Effect.provide(
        Execution.layer.pipe(
          Layer.provideMerge([
            Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
            landingSupport,
            Layer.succeed(Execution.WorkerRuntime, workers),
          ]),
        ),
      ),
    );
  },
);

it.effect.each(["accept", "startup", "reserved", "observe", "sibling", "exhaust"] as const)(
  "retries deferred Teamlead work without new worker events after %s",
  (scenario) => {
    const spec = TeamleadPlan.make({
      ...plan,
      maxParallelism: 2,
      tasks: scenario === "sibling" ? plan.tasks : plan.tasks.slice(0, 2),
    });
    let completed = scenario !== "observe";
    let unavailable = false;
    let failures = 0;
    let launches = 0;
    let committed: Effect.Effect<boolean> = Effect.succeed(false);
    let verified = false;
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      validate: () => Effect.void,
      reconcile: (_, __, task, attempt, _canLaunch, cancel) =>
        Effect.gen(function* () {
          if (scenario !== "observe" && !failures && !unavailable) {
            unavailable = yield* committed;
            if (scenario === "reserved" && unavailable && !verified) {
              verified = true;
              unavailable = false;
            }
          }
          if (unavailable && task.taskId === (scenario === "sibling" ? "other" : "first")) {
            failures++;
            return yield* new TeamleadError({
              code: "invalid-transition",
              message: "Git unavailable",
            });
          }
          if (cancel)
            return {
              ...attempt,
              status: "cancelled" as const,
              workState: "result_available" as const,
            };
          if (task.taskId === "dependent" && !attempt.child) launches++;
          const child = {
            environmentId: scope.environmentId,
            threadId: IdAllocator.derive.delegatedTaskThread({
              commandId: Execution.workerCommandId(attempt.attemptId),
            }),
          };
          return {
            ...attempt,
            child,
            childRunId: RunId.make(task.taskId),
            actualBaseSha: baseSha,
            ...(task.taskId === "first" && completed
              ? {
                  status: "completed" as const,
                  workState: "result_available" as const,
                  resultSha: baseSha,
                }
              : { status: "running" as const }),
          };
        }),
    });
    return Effect.gen(function* () {
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const read = store.getSession(scope).pipe(Effect.map((s) => s!));
      committed = read.pipe(
        Effect.map((s) => !!s.tasks[0]?.acceptedResult),
        Effect.orDie,
      );
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("propose"),
          expectedRevision: 0,
          action: { _tag: "propose", plan: spec },
        },
        lead,
      );
      yield* execution.command(start, human);
      const first = (yield* read).tasks[0]!.currentAttempt!;
      if (scenario === "observe") {
        completed = true;
        unavailable = true;
        yield* execution.observe(first.child!.threadId)!.pipe(Effect.ignore);
        unavailable = false;
        yield* TestClock.adjust("1 second");
        assert.equal((yield* read).tasks[0]!.currentAttempt!.resultSha, baseSha);
        return;
      }
      const result = {
        planVersion: 1,
        taskId: first.taskId,
        attemptId: first.attemptId,
        resultSha: baseSha,
      };
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("review"),
          expectedRevision: (yield* read).revision,
          action: { _tag: "review", review: { result, verdict: "approved" } },
        },
        lead,
      );
      const accept = {
        scope,
        commandId: CommandId.make("accept"),
        expectedRevision: (yield* read).revision,
        action: { _tag: "accept", result },
      } as const;
      if (scenario === "startup") {
        yield* store.commitCommand(accept, lead);
        unavailable = true;
        yield* execution.recover;
      } else {
        const receipt = yield* execution.command(accept, lead);
        assert.deepEqual(receipt, yield* store.getReceipt(accept, lead));
        if (scenario === "sibling") {
          assert.deepEqual(yield* execution.command(accept, lead), receipt);
          const dependent = (yield* read).tasks[1]!.currentAttempt!;
          const attempt = {
            taskId: dependent.taskId,
            planVersion: 1,
            attemptId: dependent.attemptId,
          };
          for (const tag of ["cancel", "retry"] as const) {
            const command = {
              scope,
              commandId: CommandId.make(tag),
              expectedRevision: (yield* read).revision,
              action: { _tag: tag, attempt },
            } as const;
            const saved = yield* execution.command(command, human);
            assert.deepEqual(saved, yield* store.getReceipt(command, human));
            assert.deepEqual(yield* execution.command(command, human), saved);
          }
          assert.equal(failures, 6);
          assert.notEqual((yield* read).tasks[1]!.currentAttempt!.attemptId, dependent.attemptId);
        }
      }
      assert.deepEqual((yield* read).tasks[0]!.acceptedResult, result);
      assert.equal(launches, scenario === "sibling" ? 2 : 0);
      const reserved = (yield* read).tasks[1]!.currentAttempt;
      if (scenario === "reserved") assert.equal(reserved?.status, "queued");
      if (scenario === "exhaust") {
        yield* TestClock.adjust("1 second");
        assert.equal(failures, 2);
        yield* TestClock.adjust("4 seconds");
        assert.equal(failures, 3);
        yield* TestClock.adjust("16 seconds");
        assert.equal(failures, 4);
        yield* TestClock.adjust("1 hour");
        assert.equal(failures, 4);
        assert.equal(launches, 0);
        unavailable = false;
        yield* execution.reconcile(scope);
      } else {
        unavailable = false;
        yield* TestClock.adjust("1 second");
      }
      assert.equal(launches, scenario === "sibling" ? 2 : 1);
      if (reserved)
        assert.equal((yield* read).tasks[1]!.currentAttempt?.attemptId, reserved.attemptId);
      assert.equal((yield* read).tasks[1]!.currentAttempt?.status, "running");
    }).pipe(
      Effect.provide(
        Execution.layer.pipe(
          Layer.provideMerge([
            Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
            landingSupport,
            Layer.succeed(Execution.WorkerRuntime, workers),
          ]),
        ),
      ),
    );
  },
);
