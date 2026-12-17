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
  type TeamleadSession,
  type TeamleadReceipt,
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
    let session: TeamleadSession = {
      scope,
      revision: 1,
      planVersion: 1,
      startApproval: null,
      tasks: plan.tasks.map(({ taskId }) => ({
        taskId,
        currentAttempt: null,
        acceptedResult: null,
        review: null,
        landingCheck: null,
        landingAuthorization: null,
      })),
    };
    let proposed = false;
    const receipts = new Map<CommandId, TeamleadReceipt>();
    let inTransaction = false;
    const write: Execution.Store["Service"]["recordAttempt"] = (_, revision, attempt) =>
      Effect.sync(() => {
        assert.isTrue(inTransaction);
        assert.equal(session.revision, revision);
        session = {
          ...session,
          revision: revision + 1,
          tasks: session.tasks.map((t) =>
            t.taskId === attempt.taskId ? { ...t, currentAttempt: attempt } : t,
          ),
        };
        return session.revision;
      });
    const store = Execution.Store.of({
      transaction: (effect) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            inTransaction = true;
          }),
          () => effect,
          () =>
            Effect.sync(() => {
              inTransaction = false;
            }),
        ),
      getSession: () => Effect.sync(() => (proposed ? session : null)),
      getPlan: () => Effect.succeed(plan),
      getReceipt: (input) => Effect.sync(() => receipts.get(input.commandId) ?? null),
      commitCommand: (input) =>
        Effect.sync(() => {
          assert.isTrue(inTransaction);
          const { action } = input;
          if (action._tag === "propose") proposed = true;
          else if (action._tag === "retry")
            session = {
              ...session,
              revision: session.revision + 1,
              tasks: session.tasks.map((t) =>
                t.taskId === action.attempt.taskId ? { ...t, currentAttempt: null } : t,
              ),
            };
          else
            session = { ...session, revision: session.revision + 1, startApproval: start.action };
          const receipt = { scope, revision: session.revision, commandId: input.commandId };
          receipts.set(input.commandId, receipt);
          return receipt;
        }),
      reserveLaunch: write,
      recordAttempt: write,
      listLaunchable: () =>
        Effect.succeed(session.tasks.some((t) => t.acceptedResult) ? [scope] : []),
      listActive: () =>
        Effect.sync(() =>
          session.tasks.flatMap((t) =>
            t.currentAttempt && t.currentAttempt.status !== "completed"
              ? [{ scope, attempt: t.currentAttempt, cancelRequested: false }]
              : [],
          ),
        ),
    });
    const calls: TeamleadAttempt[] = [];
    let done = false;
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      validate: () => Effect.sync(() => assert.isFalse(inTransaction)),
      reconcile: (_, __, task, attempt) =>
        Effect.suspend(() => {
          assert.isFalse(inTransaction);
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
                  status: "completed" as const,
                  workState: "result_available" as const,
                  resultSha: baseSha,
                }
              : { status: "running" as const }),
          });
        }),
    });
    return Effect.gen(function* () {
      const execution = yield* Execution.TeamleadExecution;
      const proposal = {
        scope,
        commandId: CommandId.make("propose"),
        expectedRevision: 0,
        action: { _tag: "propose", plan },
      } as const;
      yield* execution.command(proposal, human).pipe(Effect.flip);
      yield* execution.command(proposal, lead);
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
      yield* execution.command(start, human).pipe(Effect.flip);
      assert.equal(session.revision, 3);
      yield* execution.recover;
      assert.deepEqual(calls[0], calls[1]);
      assert.deepEqual(yield* execution.command(start, human), receipts.get(start.commandId));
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
      const first = session.tasks[0]!.currentAttempt!;
      session = {
        ...session,
        revision: session.revision + 1,
        tasks: session.tasks.map((t) =>
          t.taskId === first.taskId
            ? {
                ...t,
                acceptedResult: {
                  planVersion: 1,
                  taskId: first.taskId,
                  attemptId: first.attemptId,
                  resultSha: baseSha,
                },
              }
            : t,
        ),
      };
      yield* execution.recover;
      assert.equal(calls.at(-1)?.taskId, "dependent");
      assert.equal(new Set(calls.map((a) => a.delegationId)).size, 3);
      const failed = session.tasks[1]!.currentAttempt!;
      session = {
        ...session,
        revision: session.revision + 1,
        tasks: session.tasks.map((t) =>
          t.taskId === failed.taskId
            ? { ...t, currentAttempt: { ...failed, status: "failed" } }
            : t,
        ),
      };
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
      const replacement = session.tasks[1]!.currentAttempt!;
      assert.notEqual(replacement.attemptId, failed.attemptId);
      assert.equal(replacement.providerInstanceId, failed.providerInstanceId);
      assert.equal(replacement.model, failed.model);
    }).pipe(
      Effect.provide(
        Execution.layer.pipe(
          Layer.provide([
            Layer.succeed(Execution.Store, store),
            Layer.succeed(Execution.WorkerRuntime, workers),
            NodeCrypto.layer,
          ]),
        ),
      ),
    );
  },
);
