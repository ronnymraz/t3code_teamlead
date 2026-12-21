import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerConfig from "../config.ts";
import * as Store from "./TeamleadProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import TeamleadWakes from "../persistence/Migrations/154_TeamleadWakes.ts";
import TeamleadDeliveryRecords from "../persistence/Migrations/155_TeamleadDeliveryRecords.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  RunAttemptId,
  RunId,
  TeamleadError,
  TeamleadPlan,
  TeamleadTaskId,
  ThreadId,
  type TeamleadActor,
  type TeamleadAttempt,
  type TeamleadCommand,
  type TeamleadScope,
  type TeamleadUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  teamleadOutcome,
  teamleadProgress,
  uncheckedApproval,
} from "@t3tools/shared/teamleadProgress";
import { decideTeamleadRetry } from "./TeamleadRetry.ts";
import { accepted, requiredBy } from "./TeamleadProjection.ts";
import * as Execution from "./TeamleadExecution.ts";
import * as Landing from "./TeamleadLanding.ts";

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
// Landing reads each accepted prerequisite's worker; here that is the fake worker runtime.
const acceptedEvidence = Layer.effect(
  Landing.TeamleadLanding,
  Effect.gen(function* () {
    const landing = yield* Landing.TeamleadLanding;
    const store = yield* Store.TeamleadProjectionStore;
    const workers = yield* Execution.WorkerRuntime;
    return Landing.TeamleadLanding.of({
      ...landing,
      observe: Effect.fn(function* (owner, plan, taskId) {
        const session = yield* store.getSession(owner).pipe(Effect.orDie);
        for (const id of requiredBy(plan, taskId)) {
          const task = session?.tasks.find((t) => t.taskId === id);
          const spec = plan.tasks.find((t) => t.taskId === id);
          if (!spec || !task?.currentAttempt || !task.acceptedResult || !accepted(task))
            return { _tag: "unavailable", taskId: id, reason: `${id} is not accepted.` } as const;
          yield* workers.reconcile(owner, plan, spec, task.currentAttempt, Effect.succeed(false));
        }
        return { _tag: "shown" } as const;
      }),
    });
  }),
).pipe(Layer.provide(Landing.layer));
const executionLayer = Execution.layerWithoutLanding.pipe(Layer.provide(acceptedEvidence));
const baseSha = "a".repeat(40);
// Dependents start from the plan base here; TeamleadDependencyInputs.test.ts covers real candidates.
const pinnedInputs = {
  prepare: (_, plan, __, results) =>
    Effect.succeed({
      _tag: "prepared",
      inputs: { results: [...results], planBaseSha: plan.baseSha, digest: "0".repeat(64) },
      candidateSha: plan.baseSha,
    } as const),
  verifyResult: () => Effect.void,
} satisfies Pick<Execution.Workers, "prepare" | "verifyResult">;
// Tests that do not count lead wakes queue none.
const quietLead = {
  wake: () => Effect.void,
  moveQueue: () => Effect.void,
  retireWake: () => Effect.void,
} satisfies Pick<Execution.Workers, "wake" | "moveQueue" | "retireWake">;
// Stands in for a lead wake from its dispatch to its acceptance: the turn start names what is owed,
// and the provider takes the prompt at once, recorded as a completed run. `accept` binds it to the
// test's database; the integration tests start real wakes.
const recordingLead = () => {
  const wakes: { id: string; text: string }[] = [];
  const bound: { deliver?: (scope: TeamleadScope, id: string) => Effect.Effect<void> } = {};
  let runs = 0;
  const lead = {
    wake: (owner, id) => Effect.suspend(() => bound.deliver?.(owner, id) ?? Effect.void),
    // Each wake is taken at once, so none waits in a queue.
    moveQueue: () => Effect.void,
    retireWake: () => Effect.void,
  } satisfies Pick<Execution.Workers, "wake" | "moveQueue" | "retireWake">;
  const accept = Effect.gen(function* () {
    const store = yield* Store.TeamleadProjectionStore;
    const sql = yield* SqlClient.SqlClient;
    bound.deliver = (owner, id) =>
      Effect.gen(function* () {
        const decision = Execution.teamleadWakeAtStart({
          ...(yield* store.owedDecisions(owner)),
          planMode: false,
          stopped: false,
          paused: false,
          released: false,
          previous: null,
          resent: [],
        });
        if (decision._tag !== "start") return;
        wakes.push({ id, text: decision.text });
        const attemptId = RunAttemptId.make(`wake-attempt:${id}`);
        yield* store.carryWake(owner, attemptId, decision.keys);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${`wake-run:${id}`}, ${owner.leadThreadId}, ${++runs},
            'codex', 'completed', '2026-12-01T00:00:00.000Z', '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id,
            run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
          VALUES (${attemptId}, ${owner.leadThreadId}, ${`wake-run:${id}`}, 1, 'node', 'codex',
            'provider-thread', 'completed', '{}')`;
      }).pipe(Effect.orDie);
  });
  return { wakes, lead, accept };
};
const decodePlan = Schema.decodeUnknownSync(TeamleadPlan);
const plan = decodePlan({
  version: 1,
  brief: "Plan",
  baseSha,
  maxParallelism: 1,
  limits: {
    workers: [{ providerInstanceId: "codex", model: "model" }],
    reviewers: [],
    requireReview: false,
    maxTasks: 6,
  },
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

it.effect.each(["codex", "claudeAgent", "fixture"])(
  "reserves authorized %s accounts across a parallel plan and skips exhausted models",
  (kind) => {
    const driver = ProviderDriverKind.make(kind);
    const projectId = ProjectId.make("app");
    const ids = [ProviderInstanceId.make("codex"), ProviderInstanceId.make("second")];
    const checkedAt = "1970-01-01T00:00:00.000Z";
    const providers = ids.map((instanceId): ServerProvider => ({
      instanceId,
      driver,
      checkedAt,
      installed: true,
      enabled: true,
      status: "ready",
      version: null,
      skills: [],
      slashCommands: [],
      isolatedWorkerAccount: true,
      auth: { status: "authenticated", email: instanceId + "@example.test" },
      models: ["model", "blocked"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      usageLimits: {
        checkedAt,
        subscriptionOnly: true,
        windows: ["model", "blocked"].map((id) => ({
          id,
          label: id,
          kind: "session",
          modelIds: [id],
          usedPercent: id === "blocked" ? 100 : 10,
        })),
      },
    }));
    const launches = new Set<string>();
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      leadStopped: () => Effect.succeed(false),
      ...pinnedInputs,
      ...quietLead,
      retire: () => Effect.void,
      resumeQueue: () => Effect.void,
      resumeQueues: Effect.void,
      validate: () => Effect.void,
      accountCatalog: () =>
        Effect.succeed({ cwd: "/project", projectId, providers, projectInstances: new Set(ids) }),
      reconcile: Effect.fn(function* (_, __, ___, attempt, canLaunch) {
        if (yield* canLaunch) launches.add(attempt.providerInstanceId);
        return attempt;
      }),
    });
    return Effect.gen(function* () {
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const proposed = decodePlan({
        ...plan,
        maxParallelism: 2,
        limits: {
          ...plan.limits,
          workers: ids.flatMap((providerInstanceId) =>
            ["model", "blocked"].map((model) => ({ providerInstanceId, model })),
          ),
        },
        tasks: plan.tasks.map((t, i) => ({
          ...t,
          dependsOn: [],
          worker: { ...t.worker, model: i === 0 ? "blocked" : "model" },
        })),
      });
      const replacement = decodePlan({
        ...proposed,
        version: 2,
        tasks: proposed.tasks.map((t) => ({
          ...t,
          worker: { ...t.worker, accounts: { projectId, driver, instances: ids } },
        })),
      });
      const propose = (value: typeof plan) => ({
        ...start,
        commandId: CommandId.make("proposal-" + value.version),
        expectedRevision: value.version - 1,
        action: { _tag: "propose" as const, plan: value },
      });
      yield* execution.command(propose(proposed), lead);
      assert.equal(
        (yield* execution.command(propose(replacement), lead).pipe(Effect.flip)).code,
        "forbidden",
      );
      const ambiguous = decodePlan({
        ...replacement,
        tasks: replacement.tasks.map((t) => ({ ...t, worker: { ...t.worker, manual: true } })),
      });
      assert.equal(
        (yield* execution.command(propose(ambiguous), human).pipe(Effect.flip)).code,
        "forbidden",
      );
      yield* execution.command(propose(replacement), human);
      yield* execution.command(
        { ...start, expectedRevision: 2, action: { ...start.action, planVersion: 2 } },
        human,
      );
      yield* execution.reconcile(scope);
      const session = yield* store.getSession(scope);
      assert.match(session!.tasks[0]!.accountHold!, /quota/);
      assert.sameMembers([...launches], ids);
      assert.lengthOf(yield* store.listActive(scope.environmentId), 2);
      assert.notInclude(JSON.stringify(session), "example.test");
    }).pipe(
      Effect.provide(
        executionLayer.pipe(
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
  "binds approval to the revision, recovers the same reservation and fills only eligible slots",
  () => {
    const calls: TeamleadAttempt[] = [];
    const running = new Set(["first", "other"]);
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      leadStopped: () => Effect.succeed(false),
      ...pinnedInputs,
      ...quietLead,
      retire: () => Effect.void,
      resumeQueue: () => Effect.void,
      resumeQueues: Effect.void,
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
            ...(running.has(task.taskId)
              ? { status: "running" as const }
              : {
                  status:
                    task.taskId === "dependent" ? ("failed" as const) : ("completed" as const),
                  workState: "result_available" as const,
                  actualBaseSha: baseSha,
                  resultSha: baseSha,
                }),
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
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("raise-parallelism"),
          expectedRevision: session.revision,
          action: { _tag: "propose", plan: { ...plan, version: 2, maxParallelism: 2 } },
        },
        lead,
      );
      assert.isNull((yield* read).tasks[2]!.currentAttempt);
      running.delete("first");
      const observeFirst = execution.observe(child);
      assert.isDefined(observeFirst);
      yield* observeFirst;
      assert.isUndefined(execution.observe(child));
      assert.deepEqual([...new Set(calls.map((a) => a.taskId))], ["first", "other"]);
      session = yield* read;
      const first = session.tasks[0]!.currentAttempt!;
      assert.equal(first.status, "completed");
      assert.equal(session.proposedPlanVersion, 2);
      const other = session.tasks[2]!.currentAttempt!;
      assert.equal(other.planVersion, 1);
      assert.equal(other.status, "running");
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("decline"),
          expectedRevision: session.revision,
          action: { _tag: "declineProposal", planVersion: 2 },
        },
        human,
      );
      running.delete("other");
      const observeOther = execution.observe(other.child!.threadId);
      assert.isDefined(observeOther);
      yield* observeOther;
      session = yield* read;
      assert.isUndefined(session.proposedPlanVersion);
      assert.equal(session.tasks[2]!.currentAttempt?.status, "completed");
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
          human,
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
      // An upgraded database can still have an approved M2 plan.
      yield* sql`UPDATE teamlead_plans SET plan_json=json_remove(plan_json,'$.limits') WHERE version=1`;
      assert.include(
        (yield* execution.command(retry, lead).pipe(Effect.flip)).message,
        "approved without limits",
      );
      yield* execution.command(retry, human);
      yield* execution.command(retry, human);
      assert.equal(new Set(calls.map((a) => a.delegationId)).size, 4);
      const replacement = (yield* read).tasks[1]!.currentAttempt!;
      assert.notEqual(replacement.attemptId, failed.attemptId);
      assert.equal(replacement.providerInstanceId, failed.providerInstanceId);
      assert.equal(replacement.model, failed.model);
    }).pipe(
      Effect.provide(
        executionLayer.pipe(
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
      leadStopped: () => Effect.succeed(false),
      ...pinnedInputs,
      ...quietLead,
      retire: () => Effect.void,
      resumeQueue: () => Effect.void,
      resumeQueues: Effect.void,
      validate: () => Effect.void,
      reconcile: (_, __, task, attempt) =>
        Effect.gen(function* () {
          if (task.taskId === "first" && attempt.resultSha) {
            verification++;
            // With not-found, only the read before dispatch fails: after the pass's signoff read
            // and the read that reserved the dependent.
            if (failure && (failure !== "not-found" || verification === 3))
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
        human,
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
        executionLayer.pipe(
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
    let verified = 0;
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      leadStopped: () => Effect.succeed(false),
      ...pinnedInputs,
      ...quietLead,
      retire: () => Effect.void,
      resumeQueue: () => Effect.void,
      resumeQueues: Effect.void,
      validate: () => Effect.void,
      reconcile: (_, __, task, attempt, _canLaunch, cancel) =>
        Effect.gen(function* () {
          if (scenario !== "observe" && !failures && !unavailable) {
            unavailable = yield* committed;
            // The pass's signoff read and the read that reserves the dependent succeed.
            if (scenario === "reserved" && unavailable && verified < 2) {
              verified++;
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
        human,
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
        executionLayer.pipe(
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

it.effect("starts a sibling dependent while another cannot be prepared", () => {
  const spec = TeamleadPlan.make({
    ...plan,
    tasks: plan.tasks.map((task) =>
      task.taskId === "other" ? { ...task, dependsOn: plan.tasks[1]!.dependsOn } : task,
    ),
  });
  let failed = 0;
  const workers = Execution.WorkerRuntime.of({
    environmentId: scope.environmentId,
    leadStopped: () => Effect.succeed(false),
    resumeQueues: Effect.void,
    ...quietLead,
    ...pinnedInputs,
    prepare: (...args) =>
      args[2].taskId === "dependent"
        ? Effect.suspend(() => {
            failed++;
            return Effect.fail(
              new TeamleadError({ code: "invalid-transition", message: "Git output too large" }),
            );
          })
        : pinnedInputs.prepare(...args),
    retire: () => Effect.void,
    resumeQueue: () => Effect.void,
    validate: () => Effect.void,
    reconcile: (_, __, task, attempt) =>
      Effect.succeed({
        ...attempt,
        child: {
          environmentId: scope.environmentId,
          threadId: IdAllocator.derive.delegatedTaskThread({
            commandId: Execution.workerCommandId(attempt.attemptId),
          }),
        },
        childRunId: RunId.make(task.taskId),
        actualBaseSha: baseSha,
        ...(task.taskId === "first"
          ? {
              status: "completed" as const,
              workState: "result_available" as const,
              resultSha: baseSha,
            }
          : { status: "running" as const }),
      }),
  });
  return Effect.gen(function* () {
    const execution = yield* Execution.TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const read = store.getSession(scope).pipe(Effect.map((s) => s!));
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
    const ref = {
      planVersion: first.planVersion,
      taskId: first.taskId,
      attemptId: first.attemptId,
      resultSha: baseSha,
    };
    for (const action of [
      { _tag: "review", review: { result: ref, verdict: "approved" } },
      { _tag: "accept", result: ref },
    ] as const)
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make(action._tag),
          expectedRevision: (yield* read).revision,
          action,
        },
        human,
      );
    const [, dependent, other] = (yield* read).tasks;
    assert.isAbove(failed, 0);
    assert.isNull(dependent!.currentAttempt);
    assert.equal(other!.currentAttempt?.status, "running");
  }).pipe(
    Effect.provide(
      executionLayer.pipe(
        Layer.provideMerge([
          Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          landingSupport,
          Layer.succeed(Execution.WorkerRuntime, workers),
        ]),
      ),
    ),
  );
});

it.effect("schedules ready work in a pass where another accepted result cannot be read", () => {
  const spec = decodePlan({
    ...plan,
    tasks: ["first", "unrelated", "busy", "dependent"].map((taskId) => ({
      ...plan.tasks[0]!,
      taskId,
      title: taskId,
      brief: taskId,
      dependsOn: taskId === "dependent" ? ["first"] : [],
    })),
  });
  let busy = true;
  let unreadable = false;
  const workers = Execution.WorkerRuntime.of({
    environmentId: scope.environmentId,
    leadStopped: () => Effect.succeed(false),
    resumeQueues: Effect.void,
    ...quietLead,
    ...pinnedInputs,
    retire: () => Effect.void,
    resumeQueue: () => Effect.void,
    validate: () => Effect.void,
    reconcile: (_, __, task, attempt) =>
      unreadable && task.taskId === "unrelated"
        ? Effect.fail(new TeamleadError({ code: "invalid-transition", message: "Git unavailable" }))
        : Effect.succeed({
            ...attempt,
            child: {
              environmentId: scope.environmentId,
              threadId: IdAllocator.derive.delegatedTaskThread({
                commandId: Execution.workerCommandId(attempt.attemptId),
              }),
            },
            childRunId: RunId.make(task.taskId),
            actualBaseSha: baseSha,
            ...(task.taskId === "dependent" || (task.taskId === "busy" && busy)
              ? { status: "running" as const }
              : {
                  status: "completed" as const,
                  workState: "result_available" as const,
                  resultSha: baseSha,
                }),
          }),
  });
  return Effect.gen(function* () {
    const execution = yield* Execution.TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const read = store.getSession(scope).pipe(Effect.map((s) => s!));
    const task = (taskId: string) =>
      Effect.map(read, (s) => s.tasks.find((t) => t.taskId === taskId)!);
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
    for (const taskId of ["first", "unrelated"]) {
      const { attemptId } = (yield* task(taskId)).currentAttempt!;
      const result = {
        planVersion: 1,
        taskId: TeamleadTaskId.make(taskId),
        attemptId,
        resultSha: baseSha,
      };
      for (const action of [
        { _tag: "review", review: { result, verdict: "approved" } },
        { _tag: "accept", result },
      ] as const)
        yield* execution.command(
          {
            scope,
            commandId: CommandId.make(`${action._tag}-${taskId}`),
            expectedRevision: (yield* read).revision,
            action,
          },
          human,
        );
    }
    // The dependent waits for the busy task's slot.
    assert.isNull((yield* task("dependent")).currentAttempt);
    unreadable = true;
    busy = false;
    yield* execution
      .observe((yield* task("busy")).currentAttempt!.child!.threadId)!
      .pipe(Effect.flip);
    assert.equal((yield* task("dependent")).currentAttempt?.status, "running");
  }).pipe(
    Effect.provide(
      executionLayer.pipe(
        Layer.provideMerge([
          Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          landingSupport,
          Layer.succeed(Execution.WorkerRuntime, workers),
        ]),
      ),
    ),
  );
});

it.effect("does not launch a recovered reviewer for a result whose prerequisite moved", () => {
  const reviewer = { providerInstanceId: "opus", model: "claude-opus-5-5", autoAccept: true };
  const spec = decodePlan({
    ...plan,
    maxParallelism: 2,
    limits: { ...plan.limits, reviewers: [reviewer] },
    tasks: plan.tasks.slice(0, 2).map((t) => (t.taskId === "dependent" ? { ...t, reviewer } : t)),
  });
  let unavailable = true;
  let moved = false;
  const launches: string[] = [];
  const workers = Execution.WorkerRuntime.of({
    environmentId: scope.environmentId,
    leadStopped: () => Effect.succeed(false),
    resumeQueues: Effect.void,
    ...quietLead,
    ...pinnedInputs,
    retire: () => Effect.void,
    resumeQueue: () => Effect.void,
    validate: () => Effect.void,
    reconcile: Effect.fn("fixture.reconcile")(
      function* (
        _,
        __,
        task,
        attempt,
        canLaunch,
        cancel,
        target,
      ): Effect.fn.Return<TeamleadAttempt, TeamleadError> {
        const runId = RunId.make("run:" + attempt.attemptId);
        const current = {
          ...attempt,
          child: {
            environmentId: scope.environmentId,
            threadId: IdAllocator.derive.delegatedTaskThread({
              commandId: Execution.workerCommandId(attempt.attemptId),
            }),
          },
          childRunId: runId,
          actualBaseSha: target?.resultSha ?? baseSha,
        };
        if (cancel) return { ...current, status: "cancelled", workState: "result_available" };
        if (target) {
          // The first dispatch fails after the reservation was saved, as after a crash.
          if (unavailable) {
            unavailable = false;
            return yield* new TeamleadError({ code: "invalid-transition", message: "Busy" });
          }
          if (!attempt.child && (yield* canLaunch)) launches.push(attempt.attemptId);
          return { ...current, status: "running" };
        }
        return {
          ...current,
          status: "completed",
          workState: "result_available",
          resultIdentity: {
            runId,
            branch: "t3/" + task.taskId,
            driver: ProviderDriverKind.make("codex"),
          },
          resultSha: (task.taskId === "first" ? (moved ? "f" : "b") : "c").repeat(40),
        };
      },
    ),
  });
  return Effect.gen(function* () {
    const execution = yield* Execution.TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const read = store.getSession(scope).pipe(Effect.map((s) => s!));
    yield* execution.command(
      {
        scope,
        commandId: CommandId.make("propose"),
        expectedRevision: 0,
        action: { _tag: "propose", plan: spec },
      },
      lead,
    );
    yield* execution.command(
      { ...start, action: { ...start.action, confirmReviewers: true } },
      human,
    );
    const first = (yield* read).tasks[0]!.currentAttempt!;
    const result = {
      planVersion: 1,
      taskId: first.taskId,
      attemptId: first.attemptId,
      resultSha: "b".repeat(40),
    };
    for (const action of [
      { _tag: "review", review: { result, verdict: "approved" } },
      { _tag: "accept", result },
    ] as const)
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make(action._tag),
          expectedRevision: (yield* read).revision,
          action,
        },
        human,
      );
    const reserved = (yield* read).tasks[1]!.reviewGate!;
    assert.equal(reserved.status, "running");
    assert.isNull(reserved.reviewer?.child);
    // The prerequisite's worker commits again before the deferred dispatch.
    moved = true;
    yield* TestClock.adjust("1 second");
    const stale = (yield* read).tasks[1]!;
    assert.deepEqual(launches, []);
    assert.isTrue(stale.inputsChanged);
    assert.deepInclude(stale.reviewGate, { status: "blocked", reasonCode: "prerequisites" });
  }).pipe(
    Effect.provide(
      executionLayer.pipe(
        Layer.provideMerge([
          Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          landingSupport,
          Layer.succeed(Execution.WorkerRuntime, workers),
        ]),
      ),
    ),
  );
});

it.effect.each([
  "restart",
  "revoke accepted",
  "blocked",
  "revoked",
  "verification",
  "dispatch",
  "dispatch exhausted",
  "halt pending",
  "take reviewer",
  "halt running",
  "cancel",
  "changed",
] as const)("preserves independent review identity and recovery across %s", (scenario) => {
  const tasks = ["first", "second", "rejected", "manual", "unavailable"].map((taskId, index) => ({
    ...plan.tasks[0]!,
    taskId: TeamleadTaskId.make(taskId),
    worker: { ...plan.tasks[0]!.worker, providerInstanceId: index % 2 ? "opus" : "astra" },
    reviewer: {
      providerInstanceId: index % 2 ? "astra" : "opus",
      model: index % 2 ? "gpt-6.3-astra" : "claude-opus-5-5",
      autoAccept: taskId !== "manual",
    },
  }));
  const approved = decodePlan({
    ...plan,
    maxParallelism: 5,
    limits: {
      ...plan.limits,
      workers: tasks.slice(0, 2).map((t) => t.worker),
      reviewers: tasks.slice(0, 2).map((t) => t.reviewer),
    },
    tasks: tasks.map((t) => ({ ...t, reviewer: { ...t.reviewer, autoAccept: true } })),
  });
  const launches: string[] = [];
  let checks = 0;
  let failures = 0;
  let moved = false;
  let descendant = false;
  let complete = false;
  const workers = Execution.WorkerRuntime.of({
    environmentId: scope.environmentId,
    leadStopped: () => Effect.succeed(false),
    ...pinnedInputs,
    ...quietLead,
    retire: () => Effect.void,
    resumeQueue: () => Effect.void,
    resumeQueues: Effect.void,
    validate: () => Effect.void,
    reconcile: Effect.fn("fixture.reconcile")(
      function* (
        _,
        __,
        task,
        attempt,
        canLaunch,
        cancel,
        target,
      ): Effect.fn.Return<TeamleadAttempt, TeamleadError> {
        const child = {
          environmentId: scope.environmentId,
          threadId: IdAllocator.derive.delegatedTaskThread({
            commandId: Execution.workerCommandId(attempt.attemptId),
          }),
        };
        const runId = RunId.make("run:" + attempt.attemptId);
        const current = {
          ...attempt,
          child,
          childRunId: runId,
          actualBaseSha: target?.resultSha ?? attempt.correction?.resultSha ?? baseSha,
        };
        checks++;
        if (
          task.taskId === "first" &&
          ((scenario === "cancel" && cancel) ||
            ((scenario === "verification" || scenario === "halt pending") &&
              !target &&
              attempt.status === "completed" &&
              !failures) ||
            (scenario === "dispatch exhausted" && target && !cancel) ||
            ((scenario === "dispatch" || scenario === "take reviewer") && target && !failures))
        ) {
          failures++;
          return yield* new TeamleadError({
            code: "invalid-transition",
            message: "temporarily unavailable",
          });
        }
        if (!attempt.child && (yield* canLaunch)) launches.push(attempt.attemptId);
        if (cancel) return { ...current, status: "cancelled", workState: "result_available" };
        if (target && task.taskId === "unavailable")
          return { ...current, status: "failed", workState: "result_available" };
        if (target && !complete) return { ...current, status: "running" };
        const sha = target?.resultSha ?? (moved && task.taskId === "first" ? "f" : "b").repeat(40);
        return {
          ...current,
          status: "completed",
          workState: "result_available",
          hasPendingChildRuns: descendant && task.taskId === "second" && !target,
          resultIdentity: {
            runId,
            branch: "t3/" + task.taskId,
            driver: ProviderDriverKind.make(
              attempt.providerInstanceId === "astra" ? "codex" : "claudeAgent",
            ),
          },
          resultSha: sha,
          executedModel: task.worker.model,
          ...(target && {
            verdict: {
              resultSha: sha,
              verdict:
                task.taskId === "rejected" ? ("changes-requested" as const) : ("approved" as const),
              summary: "Checked this commit.",
              checksNotRun: null,
            },
          }),
        };
      },
    ),
  });
  return Effect.gen(function* () {
    const execution = yield* Execution.TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const read = store.getSession(scope).pipe(Effect.map((s) => s!));
    yield* execution.command(
      {
        ...start,
        commandId: CommandId.make("propose"),
        expectedRevision: 0,
        action: { _tag: "propose", plan: approved },
      },
      lead,
    );
    // M2 allowed different auto-accept settings on individual tasks.
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE teamlead_plans SET plan_json=json_remove(json_set(plan_json,'$.tasks[3].reviewer.autoAccept',json('false')),'$.limits')`;
    yield* execution.command(start, human).pipe(Effect.flip);
    yield* execution.command(
      { ...start, action: { ...start.action, confirmReviewers: true } },
      human,
    );
    const control = Effect.fn("fixture.control")(function* (action: TeamleadCommand["action"]) {
      return yield* execution.command(
        {
          scope,
          commandId: CommandId.make(action._tag),
          expectedRevision: (yield* read).revision,
          action,
        },
        human,
      );
    });
    if (scenario === "halt pending" || scenario === "take reviewer") {
      const pending = (yield* read).tasks[0]!.reviewGate!;
      const reviewer = pending.reviewer;
      assert.equal(pending.status, scenario === "halt pending" ? "pending" : "running");
      const attempt = reviewer && {
        taskId: reviewer.taskId,
        attemptId: reviewer.attemptId,
        planVersion: reviewer.planVersion,
      };
      yield* control(attempt ? { _tag: "takeControl", attempt } : { _tag: "halt", planVersion: 1 });
      const held = yield* read;
      const before = checks;
      yield* TestClock.adjust("21 seconds");
      yield* execution.recover;
      assert.deepEqual(yield* read, held);
      if (!attempt) assert.equal(checks, before);
      assert.lengthOf(launches, 9);
      yield* control(
        attempt ? { _tag: "releaseControl", attempt } : { _tag: "resume", planVersion: 1 },
      );
      yield* execution.recover;
      const resumed = (yield* read).tasks[0]!.reviewGate!;
      assert.equal(resumed.reviewer?.status, "running");
      if (attempt) assert.equal(resumed.reviewer?.attemptId, attempt.attemptId);
      assert.lengthOf(new Set(launches), 10);
      assert.lengthOf(launches, 10);
      return;
    }
    if (scenario === "dispatch exhausted") {
      const pending = (yield* read).tasks[0]!.reviewGate!;
      assert.equal(pending.status, "running");
      yield* TestClock.adjust("21 seconds");
      const blocked = (yield* read).tasks[0]!.reviewGate!;
      assert.equal(failures, 4);
      assert.equal(blocked.status, "blocked");
      assert.equal(blocked.reasonCode, "dispatch");
      assert.equal(blocked.reviewer!.attemptId, pending.reviewer!.attemptId);
      assert.equal(blocked.reviewer!.status, "cancelled");
      return;
    }
    if (scenario === "verification" || scenario === "dispatch") {
      const pending = (yield* read).tasks[0]!.reviewGate!;
      assert.equal(pending.status, scenario === "verification" ? "pending" : "running");
      assert.equal(failures, 1);
      yield* TestClock.adjust("1 second");
      const running = (yield* read).tasks[0]!.reviewGate!;
      assert.equal(running.reviewer?.status, "running");
      if (pending.reviewer) assert.equal(running.reviewer!.attemptId, pending.reviewer.attemptId);
      assert.lengthOf(launches, 10);
      return;
    }
    const running = yield* read;
    assert.deepEqual(
      running.tasks.map((t) => t.reviewGate?.status),
      ["running", "running", "running", "running", "blocked"],
    );
    assert.lengthOf(launches, 10);
    const first = running.tasks[0]!;
    const ref = (index: number) => {
      const { attemptId, planVersion, taskId } = running.tasks[index]!.currentAttempt!;
      return { attemptId, planVersion, taskId };
    };
    if (scenario === "halt running") {
      yield* control({ _tag: "halt", planVersion: 1 });
      complete = true;
      yield* execution.observe(first.reviewGate!.reviewer!.child!.threadId)!;
      assert.isNull((yield* read).tasks[0]?.acceptedResult);
      yield* control({ _tag: "takeControl", attempt: ref(0) });
      yield* control({ _tag: "resume", planVersion: 1 });
      assert.isNull((yield* read).tasks[0]?.acceptedResult);
      assert.isTrue(accepted((yield* read).tasks[1]));
      yield* control({ _tag: "releaseControl", attempt: ref(0) });
      const done = yield* read;
      assert.isTrue(accepted(done.tasks[0]));
      assert.equal(done.tasks[2]?.rejectionCount, 1);
      yield* execution.recover;
      assert.deepEqual(yield* read, done);
      assert.lengthOf(launches, 10);
      return;
    }
    const target = first.reviewGate!.target!;
    const result = {
      taskId: target.taskId,
      planVersion: target.planVersion,
      attemptId: target.attemptId,
      resultSha: target.resultSha,
    };
    const revoke = (index: number, expectedRevision: number) =>
      execution.command(
        {
          ...start,
          commandId: CommandId.make("revoke"),
          expectedRevision,
          action: { _tag: "revokeReviewer", attempt: ref(index) },
        },
        human,
      );
    if (scenario === "cancel") {
      complete = true;
      yield* revoke(0, running.revision);
      assert.isNotNull((yield* read).tasks[1]!.acceptedResult);
      yield* TestClock.adjust("21 seconds");
      const stopped = (yield* read).tasks[0]!;
      assert.equal(failures, 4);
      assert.isTrue(stopped.reviewGate?.stopFailed);
      assert.equal(stopped.reviewGate?.status, "revoked");
      yield* execution.command(
        {
          ...start,
          commandId: CommandId.make("reattach"),
          expectedRevision: (yield* read).revision,
          action: { _tag: "attachReviewer", result, policy: first.reviewGate!.policy },
        },
        human,
      );
      const replacement = (yield* read).tasks[0]!;
      assert.isTrue(accepted(replacement));
      assert.notEqual(
        replacement.reviewGate!.reviewer!.attemptId,
        first.reviewGate!.reviewer!.attemptId,
      );
      return;
    }
    if (scenario === "blocked" || scenario === "revoked") {
      const index = scenario === "blocked" ? 4 : 0;
      const result = { ...ref(index), resultSha: "b".repeat(40) };
      if (scenario === "revoked") {
        yield* execution
          .command(
            {
              ...start,
              commandId: CommandId.make("waive-active"),
              expectedRevision: running.revision,
              action: { _tag: "acceptWithoutReview", result },
            },
            human,
          )
          .pipe(Effect.flip);
        yield* revoke(index, running.revision);
      } else assert.equal(running.tasks[index]?.reviewGate?.reasonCode, "review-failed");
      const waive = {
        ...start,
        commandId: CommandId.make("waive"),
        expectedRevision: (yield* read).revision,
        action: { _tag: "acceptWithoutReview", result },
      } as const;
      yield* execution.command(waive, lead).pipe(Effect.flip);
      yield* execution
        .command(
          { ...waive, action: { ...waive.action, result: { ...result, resultSha: baseSha } } },
          human,
        )
        .pipe(Effect.flip);
      const receipt = yield* execution.command(waive, human);
      assert.deepEqual(yield* execution.command(waive, human), receipt);
      const waived = (yield* read).tasks[index]!;
      assert.isTrue(accepted(waived));
      assert.isNull(waived.review);
      assert.equal(waived.reviewGate?.status, "waived");
      assert.deepEqual(waived.acceptedResult, result);
      assert.isTrue(
        (yield* store.history({ scope, limit: 50 })).entries.some(
          ({ change }) =>
            change._tag === "command" &&
            change.action._tag === "acceptWithoutReview" &&
            change.actor.kind === "user",
        ),
      );
      return;
    }
    for (const actor of [lead, human])
      yield* execution
        .command(
          {
            ...start,
            commandId: CommandId.make("spoof"),
            expectedRevision: running.revision,
            action: { _tag: "review", review: { result, verdict: "approved" } },
          },
          actor,
        )
        .pipe(Effect.flip);
    yield* execution.recover;
    assert.deepEqual(yield* read, running);
    complete = true;
    const restart = Execution.TeamleadExecution.pipe(
      Effect.flatMap((restarted) => restarted.recover),
      Effect.provide(
        Layer.fresh(executionLayer).pipe(
          Layer.provide(Layer.succeed(Execution.WorkerRuntime, workers)),
        ),
      ),
    );
    yield* restart;
    const done = yield* read;
    assert.deepEqual(
      done.tasks.map((t) => !!t.acceptedResult),
      [true, true, false, false, false],
    );
    assert.deepEqual(
      done.tasks.map((t) => t.review?.verdict),
      ["approved", "approved", "changes-requested", "approved", undefined],
    );
    assert.equal(done.tasks[2]?.rejectionCount, 1);
    if (scenario === "revoke accepted") {
      yield* revoke(0, done.revision).pipe(Effect.flip);
      assert.deepEqual(yield* read, done);
      return;
    }
    if (scenario === "restart") {
      // These workers never deliver a wake, so the lead still owes its acceptances.
      assert.deepEqual(yield* store.listLaunchable(scope.environmentId), [
        { scope, reconcile: false },
      ]);
      const sql = yield* SqlClient.SqlClient;
      for (const { key } of (yield* store.owedDecisions(scope)).owed)
        yield* sql`INSERT INTO teamlead_wakes(environment_id,lead_id,decision_key,run_attempt_id)
          VALUES (${scope.environmentId},${scope.leadThreadId},${key},'')`;
      assert.isEmpty(yield* store.listLaunchable(scope.environmentId));
      const before = checks;
      yield* sql`UPDATE teamlead_sessions SET launchable=1`;
      yield* restart;
      assert.equal(checks, before);
      assert.deepEqual(yield* read, done);
      assert.lengthOf(launches, 10);
      return;
    }
    yield* revoke(3, done.revision);
    assert.isNull((yield* read).tasks[3]!.review);
    moved = true;
    descendant = true;
    yield* execution.reconcile(scope);
    const stale = yield* read;
    assert.isTrue(stale.tasks.every((t) => !t.acceptedResult));
    assert.isNull(stale.tasks[0]!.review);
    assert.equal(stale.tasks[0]!.reviewGate?.reasonCode, "result-changed");
    assert.isUndefined(stale.tasks[0]!.reviewGate?.independence);
    assert.isNull(stale.tasks[1]!.review);
    assert.equal(stale.tasks[3]!.reviewGate?.status, "revoked");
    yield* execution.command(
      {
        ...start,
        commandId: CommandId.make("retry"),
        expectedRevision: stale.revision,
        action: { _tag: "retry", attempt: ref(2) },
      },
      human,
    );
    const retried = (yield* read).tasks[2]!;
    assert.notEqual(retried.currentAttempt!.attemptId, ref(2).attemptId);
    assert.notEqual(
      retried.review?.reviewerDelegationId,
      done.tasks[2]!.review?.reviewerDelegationId,
    );
    assert.notEqual(
      retried.reviewGate?.reviewer?.attemptId,
      done.tasks[2]?.reviewGate?.reviewer?.attemptId,
    );
    assert.equal(retried.rejectionCount, 2);
    yield* store
      .recordGate(scope, (yield* read).revision, ref(2).taskId, done.tasks[2]!.reviewGate!)
      .pipe(Effect.flip);
    assert.lengthOf(launches, 12);
  }).pipe(
    Effect.provide(
      executionLayer.pipe(
        Layer.provideMerge([
          Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          landingSupport,
          Layer.succeed(Execution.WorkerRuntime, workers),
        ]),
      ),
    ),
  );
});

it.effect(
  "serializes takeover with dispatch and resumes eligible work without retrying lost turns",
  () =>
    Effect.gen(function* () {
      const preparing = yield* Deferred.make<TeamleadAttempt>();
      const ready = yield* Deferred.make<void>();
      const launches: string[] = [];
      const resumed: ThreadId[] = [];
      let interrupted = false;
      const workers = Execution.WorkerRuntime.of({
        environmentId: scope.environmentId,
        leadStopped: () => Effect.succeed(false),
        ...pinnedInputs,
        ...quietLead,
        retire: () => Effect.void,
        resumeQueue: (id) =>
          Effect.sync(() => {
            resumed.push(id);
          }),
        resumeQueues: Effect.void,
        validate: () => Effect.void,
        reconcile: (owner, _, task, attempt, canLaunch) =>
          Effect.gen(function* () {
            if (!attempt.child) {
              if (owner.leadThreadId === scope.leadThreadId && task.taskId === "first") {
                yield* Deferred.succeed(preparing, attempt);
                yield* Deferred.await(ready);
              }
              if (!(yield* canLaunch)) return attempt;
              launches.push(`${owner.leadThreadId}:${task.taskId}`);
            }
            const lost =
              interrupted && task.taskId === "first" && owner.leadThreadId === scope.leadThreadId;
            return {
              ...attempt,
              child: {
                environmentId: scope.environmentId,
                threadId: IdAllocator.derive.delegatedTaskThread({
                  commandId: Execution.workerCommandId(attempt.attemptId),
                }),
              },
              childRunId: RunId.make(attempt.attemptId),
              actualBaseSha: baseSha,
              status: lost ? ("interrupted" as const) : ("running" as const),
              workState: lost ? ("result_available" as const) : ("working" as const),
            };
          }),
      });
      const runtime = executionLayer.pipe(
        Layer.provide([landingSupport, Layer.succeed(Execution.WorkerRuntime, workers)]),
      );
      const store = yield* Store.TeamleadProjectionStore;
      const read = store.getSession(scope).pipe(Effect.map((session) => session!));
      const proposal = {
        ...start,
        commandId: CommandId.make("proposal"),
        expectedRevision: 0,
        action: { _tag: "propose", plan },
      } as const;
      const control = (expectedRevision: number, action: TeamleadCommand["action"]) => ({
        scope,
        expectedRevision,
        commandId: CommandId.make(`${action._tag}-${expectedRevision}`),
        action,
      });
      const attempt = yield* Effect.gen(function* () {
        const execution = yield* Execution.TeamleadExecution;
        yield* execution.command(proposal, lead);
        const starting = yield* execution.command(start, human).pipe(Effect.forkChild);
        const { attemptId, taskId, planVersion } = yield* Deferred.await(preparing);
        const ref = { attemptId, taskId, planVersion };
        const take = control(3, { _tag: "takeControl", attempt: ref });
        assert.equal((yield* execution.command(take, lead).pipe(Effect.flip)).code, "forbidden");
        const receipt = yield* execution.command(take, human);
        yield* Deferred.succeed(ready, undefined);
        yield* Fiber.join(starting);
        assert.isEmpty(launches);
        assert.deepEqual(yield* execution.command(take, human), receipt);
        assert.equal((yield* read).tasks[0]?.currentAttempt?.control, "user");
        const halt = control(4, { _tag: "halt", planVersion });
        const release = control(4, { _tag: "releaseControl", attempt: ref });
        yield* execution.command(halt, human);
        assert.equal(
          (yield* execution.command(release, human).pipe(Effect.flip)).code,
          "stale-revision",
        );
        const other = { ...scope, leadThreadId: ThreadId.make("other") };
        yield* execution.command(
          { ...proposal, scope: other },
          { ...lead, id: other.leadThreadId },
        );
        yield* execution.command({ ...start, scope: other }, human);
        assert.deepEqual(launches, ["other:first"]);
        return ref;
      }).pipe(Effect.provide(runtime));
      yield* Effect.gen(function* () {
        const execution = yield* Execution.TeamleadExecution;
        yield* execution.recover;
        yield* execution.command(start, human);
        assert.deepEqual(launches, ["other:first"]);
        const resume = control(5, { _tag: "resume", planVersion: 1 });
        yield* execution.command(resume, human);
        assert.deepEqual(launches, ["other:first"]);
        const release = control(6, { _tag: "releaseControl", attempt });
        const receipts = yield* Effect.all(
          [execution.command(release, human), execution.command(release, human)],
          { concurrency: 2 },
        );
        assert.deepEqual(receipts[0], receipts[1]);
        assert.deepEqual(launches, ["other:first", "lead:first"]);
        const first = (yield* read).tasks[0]!.currentAttempt!;
        assert.equal(first.attemptId, attempt.attemptId);
        yield* execution.command(
          control((yield* read).revision, { _tag: "halt", planVersion: 1 }),
          human,
        );
        interrupted = true;
        yield* execution.observe(first.child!.threadId)!;
        assert.equal((yield* read).tasks[0]?.currentAttempt?.status, "interrupted");
        assert.isEmpty(yield* store.listLaunchable(scope.environmentId));
        yield* execution.command(resume, human);
        assert.isTrue((yield* read).halted);
        resumed.length = 0;
        yield* execution.command(
          control((yield* read).revision, { _tag: "resume", planVersion: 1 }),
          human,
        );
        assert.include(resumed, first.child!.threadId);
        yield* execution.recover;
        assert.deepEqual(launches, ["other:first", "lead:first", "lead:other"]);
        assert.isNull((yield* read).tasks[1]?.currentAttempt);
        assert.equal((yield* read).tasks[0]?.currentAttempt?.status, "interrupted");
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

const settle = (
  outcome: (task: TeamleadTaskId, attempt: TeamleadAttempt) => "completed" | "failed",
) =>
  Execution.WorkerRuntime.of({
    environmentId: scope.environmentId,
    leadStopped: () => Effect.succeed(false),
    resumeQueues: Effect.void,
    ...pinnedInputs,
    ...quietLead,
    retire: () => Effect.void,
    resumeQueue: () => Effect.void,
    validate: () => Effect.void,
    reconcile: (_, __, task, attempt) =>
      Effect.succeed({
        ...attempt,
        child: {
          environmentId: scope.environmentId,
          threadId: IdAllocator.derive.delegatedTaskThread({
            commandId: Execution.workerCommandId(attempt.attemptId),
          }),
        },
        childRunId: RunId.make(attempt.attemptId),
        actualBaseSha: attempt.correction?.resultSha ?? attempt.baseSha!,
        workState: "result_available" as const,
        ...(outcome(task.taskId, attempt) === "completed"
          ? {
              status: "completed" as const,
              resultSha: (task.taskId === "first" ? "b" : "c").repeat(40),
            }
          : { status: "failed" as const }),
      }),
  });
const withExecution = <A, E>(
  workers: Execution.Workers,
  body: Effect.Effect<
    A,
    E,
    Execution.TeamleadExecution | Store.TeamleadProjectionStore | SqlClient.SqlClient
  >,
) =>
  body.pipe(
    Effect.provide(
      executionLayer.pipe(
        Layer.provideMerge([
          Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          landingSupport,
          Layer.succeed(Execution.WorkerRuntime, workers),
        ]),
      ),
    ),
  );
const twoTasks = TeamleadPlan.make({
  ...plan,
  maxParallelism: 2,
  tasks: [plan.tasks[0]!, plan.tasks[2]!],
});
const resultOf = (attempt: TeamleadAttempt) => ({
  planVersion: attempt.planVersion,
  taskId: attempt.taskId,
  attemptId: attempt.attemptId,
  resultSha: attempt.resultSha!,
});
const ref = ({ planVersion, taskId, attemptId }: TeamleadAttempt) => ({
  planVersion,
  taskId,
  attemptId,
});

it.effect.each([0, 1, "unlimited", "automatic"] as const)(
  "delays standing retries, respects %s and fences a pending retry on project revocation",
  (retries) =>
    withExecution(
      {
        ...settle(() => "failed"),
        retryEvidence: (attempt) =>
          Effect.succeed({
            failedRunId: attempt.childRunId!,
            error: {
              runId: attempt.childRunId!,
              failure: {
                class: "transport_error" as const,
                code: "timeout",
                message: "Transport interrupted",
                retryable: null,
              },
            },
          }),
      },
      Effect.gen(function* () {
        const execution = yield* Execution.TeamleadExecution;
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store.TeamleadProjectionStore;
        const projectId = ProjectId.make("project");
        const create = Effect.fn("test.team")(function* (name: string, project: string) {
          const team = { ...scope, leadThreadId: ThreadId.make(name) };
          yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${name},${project},'Lead','codex','full-access','default','2026-01-01','2026-01-01','{"teamleadRole":"lead"}')`;
          yield* execution.command(
            {
              scope: team,
              commandId: CommandId.make("propose-" + name),
              expectedRevision: 0,
              action: { _tag: "propose", plan: { ...plan, tasks: [plan.tasks[0]!] } },
            },
            { kind: "agent", id: name },
          );
          return team;
        });
        yield* create("lead", projectId);
        const earlier = yield* create("earlier", projectId);
        yield* execution.command(start, human);
        const read = store.getSession(scope).pipe(Effect.map((s) => s!));
        const settings = {
          _tag: "setPermissions",
          level: "project",
          projectId,
          mode: "autonomous",
          retries,
        } as const;
        yield* execution.command(
          {
            scope,
            commandId: CommandId.make("grant"),
            expectedRevision: (yield* read).revision,
            action: settings,
          },
          human,
        );
        assert.isUndefined((yield* store.getSession(earlier))?.permissions);
        assert.equal((yield* store.getSession(earlier))?.projectPermissions?.mode, "autonomous");
        const later = yield* create("later", projectId);
        assert.equal((yield* store.getSession(later))?.permissions?.level, "project");
        const foreign = yield* create("foreign", "foreign");
        assert.isUndefined((yield* store.getSession(foreign))?.permissions);
        yield* execution.recover;
        yield* TestClock.adjust("999 millis");
        assert.equal((yield* read).tasks[0]?.failureCount, 1);
        yield* TestClock.adjust("1 milli");
        assert.equal((yield* read).tasks[0]?.failureCount, retries === 0 ? 1 : 2);
        yield* TestClock.adjust("2 seconds");
        const last = yield* read;
        assert.equal(last.tasks[0]?.failureCount, typeof retries !== "number" ? 3 : retries + 1);
        if (retries === "automatic") {
          assert.include(last.tasks[0]?.retryHeld ?? "", "same failure");
          yield* execution.recover;
          yield* TestClock.adjust("1 day");
          assert.equal((yield* read).tasks[0]?.failureCount, 3);
        }
        yield* execution.command(
          {
            scope: later,
            commandId: CommandId.make("remove"),
            expectedRevision: (yield* store.getSession(later))!.revision,
            action: { ...settings, mode: "supervised" },
          },
          human,
        );
        yield* TestClock.adjust("1 minute");
        yield* execution.recover;
        const final = yield* read;
        assert.isTrue(final.halted);
        assert.isUndefined(final.permissions);
        assert.deepEqual(final.tasks, last.tasks);
      }),
    ),
);

it.effect("keeps settled results when the lead revises the plan to add a reviewer", () =>
  withExecution(
    settle(() => "completed"),
    Effect.gen(function* () {
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const read = store.getSession(scope).pipe(Effect.map((s) => s!));
      let step = 0;
      const send = (action: TeamleadCommand["action"], actor: TeamleadActor = lead) =>
        Effect.flatMap(read, (session) =>
          execution.command(
            {
              scope,
              commandId: CommandId.make(`step-${++step}`),
              expectedRevision: session.revision,
              action,
            },
            actor,
          ),
        );
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("propose"),
          expectedRevision: 0,
          action: { _tag: "propose", plan: twoTasks },
        },
        lead,
      );
      yield* execution.command(start, human);
      const [first, other] = (yield* read).tasks.map((task) => task.currentAttempt!);
      assert.equal(first!.status, "completed");
      assert.equal(other!.status, "completed");
      yield* send(
        { _tag: "review", review: { result: resultOf(other!), verdict: "approved" } },
        human,
      );
      yield* send({ _tag: "accept", result: resultOf(other!) }, human);
      yield* send({
        _tag: "review",
        review: {
          result: resultOf(first!),
          verdict: "changes-requested",
          summary: "Defect found.",
        },
      });
      yield* send({
        _tag: "decide",
        decision: {
          taskId: first!.taskId,
          summary: "Review first",
          rationale: "Independent check.",
        },
      });
      const settled = (yield* read).tasks;
      yield* send({
        _tag: "propose",
        plan: TeamleadPlan.make({
          ...twoTasks,
          version: 2,
          tasks: [
            ...twoTasks.tasks,
            {
              ...twoTasks.tasks[0]!,
              taskId: TeamleadTaskId.make("review-first"),
              title: "Review first",
              brief: `Review first at ${first!.resultSha}.`,
              worker: { ...twoTasks.tasks[0]!.worker, role: "review" },
            },
          ],
        }),
      });
      const pending = yield* read;
      assert.equal(pending.proposedPlanVersion, 2);
      assert.equal(pending.startApproval?.planVersion, 1);
      assert.deepEqual(pending.tasks, settled);
      yield* send({ ...start.action, planVersion: 2 }, human);
      const current = yield* read;
      assert.equal(current.startApproval?.planVersion, 2);
      assert.isUndefined(current.proposedPlanVersion);
      const revised = current.tasks;
      assert.equal(revised[2]?.currentAttempt?.planVersion, 2);
      for (const task of settled) {
        assert.deepEqual(
          revised.find((t) => t.taskId === task.taskId),
          task,
          `${task.taskId} lost its attempt, review or acceptance in the revision`,
        );
      }
    }),
  ),
);

it.effect("lets the lead retry a failed attempt and a rejected result", () => {
  let failing: TeamleadAttempt["attemptId"] | undefined;
  return withExecution(
    settle((task, attempt) => {
      if (task === "first") failing ??= attempt.attemptId;
      return failing === attempt.attemptId ? "failed" : "completed";
    }),
    Effect.gen(function* () {
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const read = store.getSession(scope).pipe(Effect.map((s) => s!));
      let step = 0;
      const send = (action: TeamleadCommand["action"]) =>
        Effect.flatMap(read, (session) =>
          execution.command(
            {
              scope,
              commandId: CommandId.make(`step-${++step}`),
              expectedRevision: session.revision,
              action,
            },
            lead,
          ),
        );
      yield* execution.command(
        {
          scope,
          commandId: CommandId.make("propose"),
          expectedRevision: 0,
          action: { _tag: "propose", plan: twoTasks },
        },
        lead,
      );
      yield* execution.command(start, human);
      const [failed, rejected] = (yield* read).tasks.map((task) => task.currentAttempt!);
      assert.equal(failed!.status, "failed");
      assert.equal(rejected!.status, "completed");
      yield* send({
        _tag: "review",
        review: { result: resultOf(rejected!), verdict: "changes-requested", summary: "Defect." },
      });
      for (const attempt of [failed!, rejected!]) {
        yield* send({ _tag: "retry", attempt: ref(attempt) });
        const next = (yield* read).tasks.find((t) => t.taskId === attempt.taskId)!.currentAttempt;
        assert.notEqual(next?.attemptId, attempt.attemptId);
        assert.equal(next?.status, "completed");
        assert.deepEqual(next?.correction?.from, ref(attempt));
        if (attempt === rejected) {
          assert.equal(next?.correction?.resultSha, rejected.resultSha);
          assert.equal(next?.correction?.findings, "Defect.");
          assert.equal(next?.actualBaseSha, rejected.resultSha);
        }
      }
    }),
  );
});

it.effect(
  "counts failures and rejections separately across reassignment and allows human retries past both limits",
  () => {
    const failures = new Set<string>();
    const workers = settle((_task, attempt) => {
      if (failures.size < 2) failures.add(attempt.attemptId);
      return failures.has(attempt.attemptId) ? "failed" : "completed";
    });
    return withExecution(
      workers,
      Effect.gen(function* () {
        const execution = yield* Execution.TeamleadExecution;
        const store = yield* Store.TeamleadProjectionStore;
        const read = store.getSession(scope).pipe(Effect.map((s) => s!.tasks[0]!));
        let step = 0;
        const send = Effect.fn("test.command")(function* (
          action: TeamleadCommand["action"],
          actor: TeamleadActor = lead,
        ) {
          return yield* execution.command(
            {
              scope,
              commandId: CommandId.make("counter-" + ++step),
              expectedRevision: (yield* store.getSession(scope))?.revision ?? 0,
              action,
            },
            actor,
          );
        });
        const spec = plan.tasks[0]!;
        const worker = { ...spec.worker, model: "alternative" };
        yield* send({
          _tag: "propose",
          plan: {
            ...plan,
            tasks: [spec],
            limits: { ...plan.limits, workers: [...plan.limits.workers, worker] },
          },
        });
        yield* send(start.action, human);
        const initial = (yield* read).currentAttempt!;
        yield* send({ _tag: "revise", edits: [{ _tag: "update", taskId: spec.taskId, worker }] });
        yield* send({ ...start.action, planVersion: 2 }, human);
        yield* send({ _tag: "retry", attempt: ref(initial) });
        const failed = yield* read;
        assert.equal(failed.currentAttempt?.model, worker.model);
        assert.equal(failed.failureCount, 2);
        const retry = { _tag: "retry", attempt: ref(failed.currentAttempt!) } as const;
        assert.include((yield* send(retry).pipe(Effect.flip)).message, "limit reached");
        yield* send(retry, human);
        for (const round of [1, 2]) {
          const attempt = (yield* read).currentAttempt!;
          yield* send({
            _tag: "review",
            review: { result: resultOf(attempt), verdict: "changes-requested", summary: "Defect." },
          });
          assert.equal((yield* read).rejectionCount, round);
          const retry = { _tag: "retry", attempt: ref(attempt) } as const;
          if (round === 2)
            assert.include((yield* send(retry).pipe(Effect.flip)).message, "limit reached");
          if (round === 2) {
            assert.include((yield* send(retry, human).pipe(Effect.flip)).message, "reproduction");
            yield* send({
              _tag: "review",
              review: {
                result: resultOf(attempt),
                verdict: "changes-requested",
                summary: "Defect.",
                analysis: {
                  previous: "Changed caller",
                  cause: "Empty value",
                  reproduce: "Run parser test",
                  evidence: "Empty input fails",
                  strategy: {
                    id: "parser",
                    change: "Guard input",
                    why: "Handle empty value",
                    expected: "Test passes",
                  },
                },
              },
            });
          }
          yield* send(retry, round === 1 ? lead : human);
        }
        assert.equal((yield* read).failureCount, 2);
        assert.equal((yield* read).rejectionCount, 2);
        assert.equal((yield* read).currentAttempt?.correction?.by, "user");
      }),
    );
  },
);

it.effect.each(["failed", "user retry"] as const)(
  "cannot bypass the failure limit by cancelling and re-adding a task in one revision - %s",
  (scenario) => {
    const workers = settle(() => "failed");
    return withExecution(
      {
        ...workers,
        reconcile: (...args) =>
          workers
            .reconcile(...args)
            .pipe(
              Effect.map((attempt) =>
                attempt.correction?.by === "user"
                  ? { ...attempt, status: "running" as const, workState: "working" as const }
                  : attempt,
              ),
            ),
      },
      Effect.gen(function* () {
        const execution = yield* Execution.TeamleadExecution;
        const store = yield* Store.TeamleadProjectionStore;
        const spec = plan.tasks[0]!;
        const send = Effect.fn("test.send")(function* (action: TeamleadCommand["action"]) {
          const expectedRevision = (yield* store.getSession(scope))?.revision ?? 0;
          return yield* execution.command(
            {
              scope,
              action,
              expectedRevision,
              commandId: CommandId.make("lead-" + expectedRevision),
            },
            lead,
          );
        });
        yield* send({ _tag: "propose", plan: { ...plan, tasks: [spec] } });
        yield* execution.command(start, human);
        const read = store.getSession(scope).pipe(Effect.map((session) => session!));
        yield* send({ _tag: "retry", attempt: ref((yield* read).tasks[0]!.currentAttempt!) });
        if (scenario === "user retry") {
          const session = yield* read;
          yield* execution.command(
            {
              scope,
              expectedRevision: session.revision,
              commandId: CommandId.make("user-retry"),
              action: { _tag: "retry", attempt: ref(session.tasks[0]!.currentAttempt!) },
            },
            human,
          );
          assert.equal((yield* read).tasks[0]!.currentAttempt?.status, "running");
        }
        const before = yield* read;
        assert.equal(before.tasks[0]!.failureCount, 2);
        const error = yield* send({
          _tag: "revise",
          edits: [
            { _tag: "cancel", taskId: spec.taskId },
            { _tag: "add", task: { ...spec, taskId: TeamleadTaskId.make("first-again") } },
          ],
        }).pipe(Effect.flip);
        assert.include(error.message, "limit reached");
        assert.deepEqual(yield* read, before);
        assert.equal(yield* store.latestVersion(scope), 1);
      }),
    );
  },
);

it.effect(
  "replays a revision once, cancels running work, skips cancelled tasks and restores their priority",
  () => {
    const cancelled: string[] = [];
    const workers: Execution.Workers = {
      ...settle(() => "completed"),
      reconcile: (_, __, task, attempt, ___, cancel) => {
        if (cancel) cancelled.push(task.taskId);
        return Effect.succeed({
          ...attempt,
          child: { environmentId: scope.environmentId, threadId: ThreadId.make(task.taskId) },
          childRunId: RunId.make(task.taskId),
          actualBaseSha: baseSha,
          ...(cancel
            ? { status: "cancelled" as const, workState: "result_available" as const }
            : { status: "running" as const }),
        });
      },
    };
    return withExecution(
      workers,
      Effect.gen(function* () {
        const execution = yield* Execution.TeamleadExecution;
        const store = yield* Store.TeamleadProjectionStore;
        const read = store.getSession(scope).pipe(Effect.map((s) => s!));
        const send = Effect.fn("test.send")(function* (action: TeamleadCommand["action"]) {
          const expectedRevision = (yield* store.getSession(scope))?.revision ?? 0;
          const cmd = {
            scope,
            commandId: CommandId.make("cmd-" + expectedRevision),
            expectedRevision,
            action,
          };
          const receipt = yield* execution.command(cmd, lead);
          assert.deepEqual(yield* execution.command(cmd, lead), receipt);
        });
        const spec = { ...twoTasks, maxParallelism: 1 };
        yield* send({ _tag: "propose", plan: spec });
        yield* execution.command(start, human);
        yield* send({ _tag: "propose", plan: { ...spec, version: 5 } });
        const [first, other] = spec.tasks;
        yield* send({
          _tag: "revise",
          edits: [
            { _tag: "cancel", taskId: first!.taskId },
            { _tag: "cancel", taskId: other!.taskId },
          ],
        });
        const approveRevision = Effect.fn("test.approveRevision")(function* (planVersion: number) {
          const pending = yield* read;
          assert.equal(pending.proposedPlanVersion, planVersion);
          yield* execution.command(
            {
              ...start,
              commandId: CommandId.make("approve-" + planVersion),
              expectedRevision: pending.revision,
              action: { ...start.action, planVersion },
            },
            human,
          );
        });
        assert.deepEqual(cancelled, []);
        yield* approveRevision(6);
        assert.deepEqual(cancelled, ["first"]);
        const session = yield* read;
        assert.equal(session.planVersion, 6);
        assert.isUndefined(session.proposedPlanVersion);
        assert.isNull(session.tasks[1]?.currentAttempt);
        assert.isEmpty(yield* store.listLaunchable(scope.environmentId));
        yield* send({ _tag: "revise", edits: [{ _tag: "restore", taskId: other!.taskId }] });
        yield* approveRevision(7);
        const active = (yield* read).tasks[1]!.currentAttempt!;
        assert.equal(active.status, "running");
        yield* send({ _tag: "cancel", attempt: ref(active) });
        assert.deepEqual(cancelled, ["first", "other"]);
        const entries = (yield* store.history({ scope, limit: 50 })).entries;
        assert.deepEqual(
          entries.flatMap(({ change }) =>
            change._tag === "command" && change.action._tag === "revise"
              ? [change.action.planVersion]
              : [],
          ),
          [7, 6],
        );
      }),
    );
  },
);

const correctionFaults = [
  "before reservation",
  "failed launch",
  "failed preparation",
  "before retirement",
] as const;
it.effect.each(correctionFaults)(
  "recovers exactly one correction and retires the previous worker once after a fault %s",
  (fault) => {
    const failedLaunch = fault === "failed launch" || fault === "failed preparation";
    const launches = new Set<string>();
    const retired: string[] = [];
    let injected = false;
    const runtime = settle(() => "completed");
    const workers: Execution.Workers = {
      ...runtime,
      reconcile: (scope, plan, spec, attempt, canLaunch) => {
        if (attempt.correction) {
          if (!injected && failedLaunch) {
            injected = true;
            return Effect.succeed({
              ...attempt,
              ...(fault === "failed preparation" && {
                child: { environmentId: scope.environmentId, threadId: ThreadId.make("preparing") },
                childRunId: RunId.make("preparing"),
              }),
              status: "failed" as const,
              workState: "result_available" as const,
            });
          }
          launches.add(attempt.attemptId);
        }
        return runtime.reconcile(scope, plan, spec, attempt, canLaunch);
      },
      retire: (_, previous, id) => {
        assert.isTrue(launches.has(id));
        if (!injected && fault === "before retirement") {
          injected = true;
          return Effect.fail(
            new TeamleadError({ code: "invalid-transition", message: "lost launch reply" }),
          );
        }
        retired.push(previous.attemptId);
        return Effect.void;
      },
    };
    return withExecution(
      workers,
      Effect.gen(function* () {
        const execution = yield* Execution.TeamleadExecution;
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store.TeamleadProjectionStore;
        const read = store.getSession(scope).pipe(Effect.map((s) => s!));
        yield* execution.command(
          {
            ...start,
            expectedRevision: 0,
            commandId: CommandId.make("propose"),
            action: { _tag: "propose", plan: { ...plan, tasks: [plan.tasks[0]!] } },
          },
          lead,
        );
        yield* execution.command(start, human);
        const previous = (yield* read).tasks[0]!.currentAttempt!;
        yield* execution.command(
          {
            ...start,
            commandId: CommandId.make("reject"),
            expectedRevision: (yield* read).revision,
            action: {
              _tag: "review",
              review: {
                verdict: "changes-requested",
                result: resultOf(previous),
                summary: "Missing test.",
              },
            },
          },
          lead,
        );
        if (fault === "before reservation")
          yield* sql`CREATE TEMP TRIGGER fail_launch BEFORE INSERT ON teamlead_attempts BEGIN SELECT RAISE(ABORT,'launch fault'); END`;
        const retry = {
          ...start,
          commandId: CommandId.make("correct"),
          expectedRevision: (yield* read).revision,
          action: { _tag: "retry", attempt: ref(previous), notes: "Keep the public API." },
        } as const;
        const receipt = yield* execution.command(retry, lead);
        const pending = (yield* read).tasks[0]!;
        assert.isEmpty(retired);
        assert.isUndefined((yield* store.getAttempt(scope, previous))?.supersededBy);
        if (fault === "before reservation") {
          yield* sql`DROP TRIGGER fail_launch`;
          assert.isNull(pending.currentAttempt);
          assert.equal(pending.correction?.findings, "Missing test.");
        } else if (failedLaunch) {
          assert.equal(pending.failureCount, 1);
          assert.equal(pending.currentAttempt!.correction?.resultSha, previous.resultSha);
          yield* execution.command(
            {
              ...retry,
              commandId: CommandId.make("retry-launch"),
              expectedRevision: (yield* read).revision,
              action: { _tag: "retry", attempt: ref(pending.currentAttempt!) },
            },
            lead,
          );
        } else {
          assert.equal(pending.currentAttempt?.status, "queued");
          assert.equal(launches.size, 1);
        }
        yield* execution.recover;
        yield* execution.recover;
        assert.deepEqual(yield* execution.command(retry, lead), receipt);
        const next = (yield* read).tasks[0]!.currentAttempt!;
        assert.equal(next.status, "completed");
        assert.deepEqual(next.correction?.from, ref(previous));
        assert.equal(next.correction?.notes, "Keep the public API.");
        assert.equal(next.correction?.findings, "Missing test.");
        assert.equal(next.actualBaseSha, previous.resultSha);
        assert.deepEqual([...launches], [next.attemptId]);
        assert.deepEqual(retired, [previous.attemptId]);
        assert.equal((yield* store.getAttempt(scope, previous))?.supersededBy, next.attemptId);
        const history = (yield* store.history({ scope, limit: 50 })).entries;
        assert.lengthOf(
          history.filter((row) => row.change._tag === "attempt" && row.change.attempt.supersededBy),
          1,
        );
      }),
    );
  },
);

const milestoneHeader = "TeamLead progress. Check teamlead_status for details:";
const completeLine =
  "The team is complete: every task in plan version 1 that was not cancelled has an accepted result. Summarize results and any held delivery. Respect local-only or branch-only requests and never repeat a completed landing.";
const wakeScenarios = [
  "recurring defect",
  "missing diagnosis",
  "unverified diagnosis",
  "disabled corrections",
  "missing checks",
  "restart",
  "duplicate observations",
  "occupied reviewer slot",
  "changed dependency",
  "second gated rejection",
  "human-only decisions",
  "conflict hold",
  "unchecked approval",
] as const;
it.effect.each(wakeScenarios)(
  "wakes the lead once per decision, never to poll, and launches each attempt once across %s",
  (scenario) => {
    const recurrence = [
      "recurring defect",
      "missing diagnosis",
      "unverified diagnosis",
      "disabled corrections",
      "missing checks",
    ].includes(scenario);
    const id = (taskId: string) => TeamleadTaskId.make(taskId);
    const worker = { ...plan.tasks[0]!.worker, providerInstanceId: "astra" };
    const reviewer = { providerInstanceId: "opus", model: "claude-opus-5-5" };
    const autoAccept =
      scenario === "changed dependency" ||
      scenario === "conflict hold" ||
      scenario === "unchecked approval";
    const taskIds =
      scenario === "conflict hold"
        ? ["first", "second", "dependent"]
        : scenario === "changed dependency"
          ? ["first", "dependent"]
          : recurrence || scenario === "restart" || scenario === "second gated rejection"
            ? ["first"]
            : ["first", "second"];
    const gated = decodePlan({
      ...plan,
      maxParallelism: scenario === "occupied reviewer slot" ? 1 : 3,
      limits: {
        workers: [{ providerInstanceId: "astra", model: "model" }],
        reviewers: [reviewer],
        requireReview: true,
        maxTasks: 6,
        autoAccept,
      },
      tasks: taskIds.map((taskId) => ({
        taskId,
        title: taskId,
        brief: taskId,
        worker,
        reviewer: { ...reviewer, autoAccept },
        dependsOn:
          taskId !== "dependent"
            ? []
            : scenario === "conflict hold"
              ? ["first", "second"]
              : ["first"],
      })),
    });
    // What each worker and reviewer reports when the server next reads it.
    const work = new Map<string, "running" | "completed" | "failed">();
    const verdicts = new Map<string, "running" | "approved" | "changes-requested">();
    // What each reviewer reports of the required checks: by default, that they all ran.
    const unrun = new Map<string, string | "unreported">(
      scenario === "unchecked approval"
        ? [["first", "vp run check:changed exited 1 before it reached the changed file."]]
        : [],
    );
    const shas = new Map<string, string>([
      ["first", "b".repeat(40)],
      ["second", "c".repeat(40)],
      ["dependent", "d".repeat(40)],
    ]);
    const launches: string[] = [];
    const { wakes, lead: leadThread, accept } = recordingLead();
    let round = 1;
    const changes = [
      "Serialize writes",
      "Fence snapshot imports",
      "Compare server revisions",
      "Keep withdrawal tombstones",
      "Deduplicate event ids",
      "Replay from acknowledged offset",
      "Queue concurrent edits",
      "Persist the high-water mark",
      "Reject stale snapshots",
      "Rehydrate before subscribing",
      "Merge by target",
      "Capture immutable revisions",
      "Apply the batch atomically",
      "Retain unresolved dependencies",
      "Rebuild derived state",
      "Filter old session events",
      "Reset the cursor on rebase",
      "Validate writer ownership",
      "Track pending writes",
      "Invalidate stale caches",
      "Pin server identity",
      "Protect the reducer against rollbacks",
      "Keep the original author",
      "Partition the replay stream",
    ];
    const strategy = (n: number) => ({
      id: "strategy-" + n,
      change: changes[n - 1]!,
      why: "Arrival order changed after reconnect",
      expected: "Replay retains the latest decision",
    });
    const dispatched: string[] = [];
    let diagnoses = 0;
    let checks = 0;
    const workers = Execution.WorkerRuntime.of({
      environmentId: scope.environmentId,
      leadStopped: () => Effect.succeed(false),
      resumeQueues: Effect.void,
      ...pinnedInputs,
      prepare: (owner, stored, spec, results) =>
        scenario === "conflict hold" && spec.taskId === "dependent"
          ? Effect.succeed({
              _tag: "conflict",
              conflict: {
                inputs: [...results],
                planBaseSha: stored.baseSha,
                inputTaskId: id("second"),
                reason: "conflict",
                files: ["shared.ts"],
                fileCount: 1,
              },
            } as const)
          : pinnedInputs.prepare(owner, stored, spec, results),
      retire: () => Effect.void,
      resumeQueue: () => Effect.void,
      validate: () => Effect.void,
      ...leadThread,
      reconcile: (_, __, task, attempt, canLaunch, cancel, target, _history, _release, diagnosis) =>
        Effect.gen(function* () {
          checks++;
          const diagnostic = !!target && diagnosis?.attemptId === target.attemptId;
          if (recurrence && !attempt.child && (yield* canLaunch)) {
            if (diagnostic) diagnoses++;
            if (!target) dispatched.push(diagnosis?.recent.at(-1)?.strategy?.id ?? "initial");
          }
          if (!attempt.child && (yield* canLaunch)) launches.push(attempt.attemptId);
          const runId = RunId.make("run:" + attempt.attemptId);
          const current = {
            ...attempt,
            child: {
              environmentId: scope.environmentId,
              threadId: IdAllocator.derive.delegatedTaskThread({
                commandId: Execution.workerCommandId(attempt.attemptId),
              }),
            },
            childRunId: runId,
            actualBaseSha:
              target?.resultSha ?? attempt.correction?.resultSha ?? attempt.baseSha ?? baseSha,
          };
          if (cancel) return { ...current, status: "cancelled", workState: "result_available" };
          const outcome = target
            ? (verdicts.get(task.taskId) ?? "approved")
            : (work.get(task.taskId) ?? "completed");
          if (outcome === "running") return { ...current, status: "running" };
          if (outcome === "failed")
            return { ...current, status: "failed", workState: "result_available" };
          const sha = target?.resultSha ?? shas.get(task.taskId)!;
          const reviewNumber = Number.parseInt(sha, 16);
          return {
            ...current,
            status: "completed",
            workState: "result_available",
            resultIdentity: {
              runId,
              branch: "t3/" + task.taskId,
              driver: ProviderDriverKind.make(target ? "claudeAgent" : "codex"),
            },
            resultSha: sha,
            executedModel: attempt.model,
            ...(target &&
              outcome !== "completed" && {
                verdict: {
                  resultSha: sha,
                  verdict: outcome,
                  summary: recurrence
                    ? (reviewNumber % 2 ? "Decision lost " : "Withdrawal ignored ") + reviewNumber
                    : "Checked this commit.",
                  ...(recurrence && {
                    analysis:
                      scenario === "missing diagnosis" || (reviewNumber === 3 && !diagnostic)
                        ? null
                        : {
                            cause: "State applied in arrival order",
                            reproduce: "Replay approval and withdrawal after reconnect",
                            previous: "Only changed the writer",
                            evidence: "Replay failed at revision " + reviewNumber,
                            strategy: strategy(reviewNumber === 3 ? 2 : reviewNumber),
                          },
                    observations:
                      outcome === "approved"
                        ? []
                        : [
                            {
                              area: "sync",
                              invariant: reviewNumber === 23 ? "author" : "latest-wins",
                              reproduction: reviewNumber % 2 ? "approve" : "withdraw",
                              outcome: "failed" as const,
                            },
                          ],
                  }),
                  ...(unrun.get(task.taskId) !== "unreported" && {
                    checksNotRun: unrun.get(task.taskId) ?? null,
                  }),
                },
              }),
          } satisfies TeamleadAttempt;
        }),
    });
    const services = Layer.provideMerge(
      executionLayer,
      Layer.mergeAll(
        Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
        landingSupport,
        Layer.succeed(Execution.WorkerRuntime, workers),
      ),
    );
    return Effect.gen(function* () {
      yield* accept;
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const read = store.getSession(scope).pipe(Effect.map((s) => s!));
      const task = (taskId: string) =>
        read.pipe(Effect.map((s) => s.tasks.find((t) => t.taskId === taskId)!));
      let step = 0;
      // The server's TeamLead worker applies the wake rule after each commit, which these steps do.
      const followed = <A, E>(change: Effect.Effect<A, E>) =>
        change.pipe(Effect.ensuring(execution.keepWakeLive(scope).pipe(Effect.ignore)));
      const send = (action: TeamleadCommand["action"], actor: TeamleadActor = human) =>
        followed(
          Effect.flatMap(store.getSession(scope), (session) =>
            execution.command(
              {
                scope,
                commandId: CommandId.make(`wake-${++step}`),
                expectedRevision: session?.revision ?? 0,
                action,
              },
              actor,
            ),
          ),
        );
      const restart = Execution.TeamleadExecution.pipe(
        Effect.flatMap((restarted) => restarted.recover),
        Effect.provide(
          Layer.fresh(executionLayer).pipe(
            Layer.provide(Layer.succeed(Execution.WorkerRuntime, workers)),
          ),
        ),
      );
      // Duplicate events and restarts re-read the same state and must neither launch nor wake.
      const replay = Effect.gen(function* () {
        const before = { wakes: wakes.length, launches: [...launches] };
        for (const t of (yield* read).tasks) {
          for (const attempt of [t.currentAttempt, t.reviewGate?.reviewer]) {
            if (!attempt?.child) continue;
            yield* followed(execution.observe(attempt.child.threadId) ?? Effect.void);
            yield* followed(execution.observe(attempt.child.threadId) ?? Effect.void);
          }
        }
        yield* followed(execution.reconcile(scope));
        yield* execution.recover;
        yield* restart;
        assert.lengthOf(wakes, before.wakes);
        assert.deepEqual(launches, before.launches);
      });
      // A long idle session takes no lead turns and reads no worker.
      const idle = Effect.gen(function* () {
        const before = { wakes: wakes.length, checks };
        yield* TestClock.adjust("1 day");
        assert.lengthOf(wakes, before.wakes);
        assert.equal(checks, before.checks);
      });
      const wakesFor = () => wakes.map((wake) => wake.text.split("\n").slice(1));
      const acceptedLine = (taskId: string, checks = "") =>
        task(taskId).pipe(
          Effect.map(({ acceptedResult: r }) => {
            const at = `attempt ${r!.attemptId} was accepted at ${r!.resultSha}`;
            return `- ${taskId}: ${at} (review approved: Checked this commit.).${checks} Tell the user what changed, the result commit, the verdict and any gaps the reviewer reported.`;
          }),
        );
      if (recurrence) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('lead','project','Lead','codex','full-access','default','2026-01-01','2026-01-01','{"teamleadRole":"lead"}')`;
        shas.set("first", "1".padStart(40, "0"));
        work.set("first", "running");
        verdicts.set("first", "changes-requested");
      }
      yield* send({ _tag: "propose", plan: gated }, lead);
      if (scenario === "restart") work.set("first", "running");
      if (scenario === "duplicate observations") verdicts.set("first", "running");
      if (scenario === "occupied reviewer slot") verdicts.set("first", "running");
      if (scenario === "second gated rejection") verdicts.set("first", "changes-requested");
      if (scenario === "human-only decisions") work.set("second", "running");
      yield* send({ ...start.action, confirmReviewers: true });

      if (recurrence) {
        yield* send({
          _tag: "setPermissions",
          level: "team",
          projectId: ProjectId.make("project"),
          mode: "autonomous",
          retries: scenario === "disabled corrections" ? 0 : "unlimited",
        });
        if (scenario === "missing checks") unrun.set("first", "Runner unavailable");
        work.set("first", "completed");
        yield* followed(execution.reconcile(scope));
        if (scenario === "disabled corrections" || scenario === "missing checks") {
          yield* replay;
          yield* TestClock.adjust("1 day");
          assert.lengthOf(dispatched, 1);
          if (scenario === "missing checks") {
            assert.isEmpty((yield* task("first")).diagnosis!.open);
            assert.include(wakes[0]!.text, "checks");
          }
          return;
        }
        const current = task("first");
        const advance = Effect.gen(function* () {
          const before = launches.length;
          yield* TestClock.adjust(Math.min(60000, 1000 * 2 ** (round - 1)) - 1);
          assert.lengthOf(launches, before);
          yield* TestClock.adjust(1);
          yield* execution.keepWakeLive(scope);
        });
        for (; round <= 24; round++) {
          let row = yield* current;
          assert.equal(row.rejectionCount, round);
          assert.equal(row.diagnosis?.occurrences, round === 23 ? 1 : round === 24 ? 23 : round);
          const adaptive = () =>
            decideTeamleadRetry({
              task: row,
              adaptiveLimit: "unlimited",
              outcomeAtMs: 0,
              stopped: false,
            }).action;
          if (round === 3) {
            assert.equal(adaptive(), "attachReviewer");
            assert.equal(
              (yield* execution.status(scope))?.tasks[0]?.retryStatus,
              "Retry scheduled",
            );
            assert.isEmpty(teamleadProgress(yield* read, gated).decisions);
          }
          if (round === 3 && scenario === "unverified diagnosis") {
            verdicts.set("first", "approved");
            yield* advance;
            yield* replay;
            yield* TestClock.adjust("1 day");
            assert.isNull((yield* current).acceptedResult);
            assert.equal((yield* current).reviewGate?.status, "blocked");
            assert.include(wakes.at(-1)!.text, "every reported reproduction");
            assert.lengthOf(dispatched, 3);
            assert.equal(diagnoses, 1);
            return;
          }
          if (round === 2 && scenario === "missing diagnosis") {
            yield* advance;
            yield* replay;
            yield* TestClock.adjust("1 day");
            assert.lengthOf(dispatched, 2);
            assert.equal(diagnoses, 1);
            assert.lengthOf(wakes, 1);
            return;
          }
          if (round === 3) {
            yield* send({ _tag: "halt", planVersion: 1 });
            yield* TestClock.adjust("1 day");
            assert.lengthOf(dispatched, 3);
            assert.equal(diagnoses, 0);
            yield* send({ _tag: "resume", planVersion: 1 });
            yield* replay;
            const retry = { _tag: "retry", attempt: ref(row.currentAttempt!) } as const;
            assert.include((yield* send(retry).pipe(Effect.flip)).message, "reproduction");
            yield* advance;
            row = yield* current;
            assert.equal(diagnoses, 1);
            assert.lengthOf(dispatched, 3);
            assert.equal(row.diagnosis?.occurrences, 3);
            assert.include((yield* send(retry).pipe(Effect.flip)).message, "reassessment");
            yield* replay;
          }
          if (round >= 3 && round !== 23) {
            assert.equal(adaptive(), "reassess");
            assert.include(wakes.at(-1)!.text, "reassessment");
            const decide = (n: number) =>
              send(
                {
                  _tag: "decide",
                  decision: {
                    taskId: id("first"),
                    summary: "Review replay",
                    rationale:
                      n === 24
                        ? "No further ordering change within scope"
                        : "Replay still loses updates when reconnecting.",
                    reassessment: {
                      reviewRevision: row.diagnosis!.reviewRevision,
                      architecture: "Centralize ordering",
                      taskSplit: "Keep one writer",
                      dependencies: "No new inputs",
                      modelOrEffort: "Keep approved model",
                      strategy: n === 24 ? null : strategy(n),
                    },
                  },
                },
                lead,
              );
            if (round === 3) {
              assert.include((yield* decide(2).pipe(Effect.flip)).message, "different");
              yield* send(
                {
                  _tag: "revise",
                  edits: [
                    { _tag: "update", taskId: id("first"), brief: "Fix replay across reconnect" },
                  ],
                },
                lead,
              );
              assert.deepEqual((yield* current).diagnosis, row.diagnosis);
            }
            yield* decide(round);
            row = yield* current;
            assert.equal(adaptive(), round === 24 ? "hold" : "retry");
          }
          if (round === 24) break;
          shas.set("first", (round + 1).toString(16).padStart(40, "0"));
          yield* advance;
          if (scenario === "recurring defect") assert.equal(dispatched.at(-1), "strategy-" + round);
        }
        yield* replay;
        yield* TestClock.adjust("1 day");
        assert.lengthOf(dispatched, 24);
        assert.lengthOf(launches, 49);
        assert.lengthOf(new Set(launches), 49);
        assert.lengthOf(wakes, 21);
        const last = (yield* current).diagnosis!;
        assert.include(last.blocker!, "No further");
        assert.equal(last.open[0]!.original, "Decision lost 1");
        assert.lengthOf(last.recent, 3);
        assert.include(last.open[0]!.tried, "strategy-2");
      }
      if (scenario === "restart") {
        assert.lengthOf(launches, 1);
        yield* idle;
        work.set("first", "failed");
        // The server stops after the worker's last event and reads it on startup.
        yield* restart;
        assert.deepEqual(wakesFor(), [
          [
            `- first: attempt ${launches[0]} failed. Retry with notes, or revise. Tell the user what failed and what happens next.`,
          ],
        ]);
        yield* replay;
        yield* idle;
      }
      if (scenario === "duplicate observations" || scenario === "occupied reviewer slot") {
        assert.equal((yield* task("first")).reviewGate?.status, "running");
        if (scenario === "occupied reviewer slot") {
          // The second result's reviewer waits for the slot the first reviewer holds.
          assert.equal((yield* task("second")).reviewGate?.status, "pending");
          assert.deepEqual(teamleadProgress(yield* read, gated).tasks.get(id("second")), {
            kind: "queued",
          });
          assert.lengthOf(launches, 3);
        }
        yield* replay;
        yield* idle;
        verdicts.set(
          "first",
          scenario === "duplicate observations" ? "changes-requested" : "approved",
        );
        yield* followed(
          execution.observe((yield* task("first")).reviewGate!.reviewer!.child!.threadId)!,
        );
        yield* replay;
        if (scenario === "duplicate observations") {
          const rejected = (yield* task("first")).currentAttempt!.attemptId;
          assert.deepEqual(wakesFor(), [
            [
              `- first: changes were requested on attempt ${rejected}. Retry with notes, or revise. Tell the user what the reviewer found and what the next attempt fixes.`,
            ],
          ]);
        } else {
          assert.isEmpty(wakes);
          assert.equal((yield* task("second")).reviewGate?.status, "settled");
          assert.lengthOf(launches, 4);
        }
        yield* idle;
      }
      if (scenario === "second gated rejection") {
        const firstAttempt = (yield* task("first")).currentAttempt!;
        assert.lengthOf(wakes, 1);
        yield* replay;
        yield* send(
          { _tag: "retry", attempt: ref(firstAttempt), notes: "Address the review." },
          lead,
        );
        const second = (yield* task("first")).currentAttempt!;
        assert.equal((yield* task("first")).rejectionCount, 2);
        assert.deepEqual(wakesFor(), [
          [
            `- first: changes were requested on attempt ${firstAttempt.attemptId}. Retry with notes, or revise. Tell the user what the reviewer found and what the next attempt fixes.`,
          ],
          [
            `- first: attempt ${second.attemptId} reached the correction limit. Report it to the user and wait.`,
          ],
        ]);
        assert.lengthOf(new Set(launches), 4);
        yield* replay;
        yield* idle;
      }
      if (scenario === "human-only decisions") {
        const first = yield* task("first");
        assert.equal(first.review?.verdict, "approved");
        assert.isNull(first.acceptedResult);
        yield* send({ _tag: "cancel", attempt: ref((yield* task("second")).currentAttempt!) });
        assert.equal((yield* task("second")).currentAttempt?.status, "cancelled");
        yield* replay;
        yield* idle;
        assert.isEmpty(wakes);
        assert.isEmpty(yield* store.listLaunchable(scope.environmentId));
      }
      if (scenario === "unchecked approval") {
        // An approval whose required checks ran is accepted; the other waits for a person.
        assert.isTrue(accepted(yield* task("second")));
        assert.isUndefined(uncheckedApproval(yield* task("second")));
        const first = yield* task("first");
        assert.equal(first.review?.verdict, "approved");
        assert.isNull(first.acceptedResult);
        assert.equal(teamleadOutcome(first, undefined, gated.limits)?.kind, "accept");
        assert.deepEqual(teamleadProgress(yield* read, gated).tasks.get(first.taskId), {
          kind: "user",
        });
        assert.deepEqual(uncheckedApproval(first), {
          reason: "vp run check:changed exited 1 before it reached the changed file.",
        });
        // The held result is no milestone: only the accepted one reaches the lead.
        const secondAccepted = [yield* acceptedLine("second")];
        assert.deepEqual(wakesFor(), [secondAccepted]);
        const refused = yield* send(
          { _tag: "accept", result: resultOf(first.currentAttempt!) },
          lead,
        ).pipe(Effect.flip);
        assert.include(refused.message, "explicit human acceptance");
        assert.isNull((yield* task("first")).acceptedResult);
        yield* send({ _tag: "accept", result: resultOf(first.currentAttempt!) });
        assert.isTrue(accepted(yield* task("first")));
        yield* replay;
        yield* idle;
        // The lead learns which checks the person accepted the result without.
        const unrun =
          ' The user accepted it although the reviewer reported required checks that did not run: "vp run check:changed exited 1 before it reached the changed file.".';
        assert.deepEqual(wakesFor(), [
          secondAccepted,
          [yield* acceptedLine("first", unrun), `- ${completeLine}`],
        ]);
      }
      if (scenario === "changed dependency") {
        assert.isTrue(accepted(yield* task("dependent")));
        // Acceptances that land together, and the completion they make, reach the lead together.
        const completed = [
          yield* acceptedLine("first"),
          yield* acceptedLine("dependent"),
          `- ${completeLine}`,
        ];
        assert.deepEqual(wakesFor(), [completed]);
        shas.set("first", "f".repeat(40));
        yield* followed(execution.reconcile(scope));
        const moved = yield* task("first");
        assert.equal(moved.reviewGate?.reasonCode, "result-changed");
        assert.isTrue((yield* task("dependent")).inputsChanged);
        assert.deepEqual(wakesFor(), [completed]);
        yield* send({
          _tag: "attachReviewer",
          result: resultOf(moved.currentAttempt!),
          policy: moved.reviewGate!.policy,
        });
        assert.isTrue(accepted(yield* task("first")));
        const dependent = (yield* task("dependent")).currentAttempt!;
        // The new acceptance is a milestone of its own; the completion was already reported.
        assert.deepEqual(wakesFor(), [
          completed,
          [
            `- dependent: its prerequisite results changed after attempt ${dependent.attemptId} started. Retry it, or revise.`,
            milestoneHeader,
            yield* acceptedLine("first"),
          ],
        ]);
        yield* replay;
        yield* idle;
      }
      if (scenario === "conflict hold") {
        const held = yield* task("dependent");
        assert.equal(held.inputConflict?.inputTaskId, "second");
        assert.isNull(held.currentAttempt);
        assert.lengthOf(launches, 4);
        assert.deepEqual(wakesFor(), [
          [
            "- dependent is held: the accepted result of second conflicts with its other prerequisites in 1 files. Revise to add a task with a reviewer that merges them and add it to dependent's dependsOn, or report it to the user.",
            milestoneHeader,
            yield* acceptedLine("first"),
            yield* acceptedLine("second"),
          ],
        ]);
        yield* replay;
        yield* idle;
      }
      let page = yield* store.history({ scope, limit: 50 });
      const history = [...page.entries];
      while (page.nextBeforeRevision !== null) {
        page = yield* store.history({ scope, limit: 50, beforeRevision: page.nextBeforeRevision });
        history.push(...page.entries);
      }
      for (const launched of launches)
        assert.isTrue(
          history.some(
            ({ change }) =>
              (change._tag === "attempt" && change.attempt.attemptId === launched) ||
              (change._tag === "reviewGate" && change.gate.reviewer?.attemptId === launched),
          ),
          `${launched} lost its evidence`,
        );
    }).pipe(Effect.provide(services));
  },
);

// A completion a server before TeamLead wakes sent: none, only its delivery flag, or a message the
// lead's provider kept a turn for.
it.effect.each(["unannounced", "flagged", "kept"] as const)(
  "asks the lead about an upgraded session's %s unreviewed result in one startup reconciliation",
  (completion) => {
    const { wakes, lead: leadThread, accept } = recordingLead();
    let checks = 0;
    const runtime = settle(() => "completed");
    const workers: Execution.Workers = {
      ...runtime,
      reconcile: (...args) => {
        checks++;
        return runtime.reconcile(...args);
      },
      ...leadThread,
    };
    const restart = Execution.TeamleadExecution.pipe(
      Effect.flatMap((restarted) => restarted.recover),
      Effect.provide(
        Layer.fresh(Execution.layer).pipe(
          Layer.provide(Layer.succeed(Execution.WorkerRuntime, workers)),
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* accept;
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const sql = yield* SqlClient.SqlClient;
      yield* execution.command(
        {
          ...start,
          expectedRevision: 0,
          commandId: CommandId.make("propose"),
          action: { _tag: "propose", plan: { ...plan, tasks: [plan.tasks[0]!] } },
        },
        lead,
      );
      yield* execution.command(start, human);
      const attempt = (yield* store.getSession(scope))!.tasks[0]!.currentAttempt!;
      assert.equal(attempt.status, "completed");
      // Before this upgrade nothing recorded a wake, and a settled session was not launchable.
      yield* sql`DROP TABLE teamlead_wakes`;
      yield* sql`DROP TABLE teamlead_receipts`;
      yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN owed_json`;
      yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN delivery_sequence`;
      yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN hold`;
      yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN wake_release`;
      yield* sql`UPDATE teamlead_sessions SET launchable = 0`;
      if (completion !== "unannounced")
        yield* sql`INSERT INTO orchestration_v2_projection_subagents (
              subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at,
              payload_json, completion_delivery_state
            ) VALUES (
              ${attempt.delegationId}, ${scope.leadThreadId}, 'node', 'codex', 'delegated',
              'completed', '2026-12-01T00:00:00.000Z', '{}', 'delivered'
            )`;
      if (completion === "kept") {
        yield* sql`INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('legacy-completion', ${scope.leadThreadId}, 'legacy-run', 'user', 0,
            '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ${JSON.stringify({
              text: "Delegated task reached a terminal state.",
              delegatedCompletion: {
                parentRunId: "plan-run",
                generation: 1,
                taskIds: [attempt.delegationId],
              },
            })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('legacy-run', ${scope.leadThreadId}, 1, 'codex', 'completed',
            '2026-12-01T00:00:00.000Z', ${JSON.stringify({ userMessageId: "legacy-completion" })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id,
            run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
          VALUES ('legacy-attempt', ${scope.leadThreadId}, 'legacy-run', 1, 'node', 'codex',
            'provider-thread', 'completed', '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,
            thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
          VALUES ('legacy-turn', ${scope.leadThreadId}, 'provider-thread', 'node',
            'legacy-attempt', 1, 'completed', '{}')`;
      }
      yield* TeamleadWakes;
      yield* TeamleadDeliveryRecords;
      wakes.length = 0;
      const before = checks;
      yield* restart;
      assert.deepEqual(
        wakes.map((wake) => wake.text),
        completion === "kept"
          ? []
          : [
              `TeamLead needs your decision. Check teamlead_status, then act:\n- first: attempt ${attempt.attemptId} settled at ${attempt.resultSha} without a review gate. Review it.`,
            ],
      );
      yield* restart;
      yield* restart;
      assert.lengthOf(wakes, completion === "kept" ? 0 : 1);
      assert.equal(checks, before);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          Execution.layer,
          Layer.mergeAll(
            Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
            landingSupport,
            Layer.succeed(Execution.WorkerRuntime, workers),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "never wakes the lead for its own review, even when the server stops before the pass",
  () => {
    const { wakes, lead: leadThread, accept } = recordingLead();
    const workers: Execution.Workers = { ...settle(() => "completed"), ...leadThread };
    const stopping = Execution.TeamleadExecution.pipe(
      Effect.provide(
        Layer.fresh(Execution.layer).pipe(
          Layer.provide(
            Layer.succeed(Execution.WorkerRuntime, {
              ...workers,
              wake: () => Effect.fail(Execution.denied("The server stopped.")),
            }),
          ),
        ),
      ),
    );
    const restart = Execution.TeamleadExecution.pipe(
      Effect.flatMap((restarted) => restarted.recover),
      Effect.provide(
        Layer.fresh(Execution.layer).pipe(
          Layer.provide(Layer.succeed(Execution.WorkerRuntime, workers)),
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* accept;
      const execution = yield* Execution.TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      yield* execution.command(
        {
          ...start,
          expectedRevision: 0,
          commandId: CommandId.make("propose"),
          action: { _tag: "propose", plan: { ...plan, tasks: [plan.tasks[0]!] } },
        },
        lead,
      );
      yield* execution.command(start, human);
      // As the server's TeamLead worker does after the commit.
      yield* execution.keepWakeLive(scope);
      assert.lengthOf(wakes, 1);
      const session = (yield* store.getSession(scope))!;
      const result = resultOf(session.tasks[0]!.currentAttempt!);
      yield* (yield* stopping)
        .command(
          {
            scope,
            commandId: CommandId.make("lead-review"),
            expectedRevision: session.revision,
            action: { _tag: "review", review: { result, verdict: "changes-requested" } },
          },
          lead,
        )
        .pipe(Effect.ignore);
      assert.equal(
        (yield* store.getSession(scope))!.tasks[0]!.review?.verdict,
        "changes-requested",
      );
      yield* restart;
      yield* restart;
      assert.lengthOf(wakes, 1);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          Execution.layer,
          Layer.mergeAll(
            Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
            landingSupport,
            Layer.succeed(Execution.WorkerRuntime, workers),
          ),
        ),
      ),
    );
  },
);

// t72-4: every change to what the lead is owed takes a later sequence, so no two states share one.
it.effect("sends subscribers each change to what the lead is owed, in order", () => {
  const workers = settle(() => "completed");
  return Effect.gen(function* () {
    const execution = yield* Execution.TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const sql = yield* SqlClient.SqlClient;
    yield* execution.command(
      {
        ...start,
        expectedRevision: 0,
        commandId: CommandId.make("propose"),
        action: { _tag: "propose", plan: { ...plan, tasks: [plan.tasks[0]!] } },
      },
      lead,
    );
    yield* execution.command(start, human);
    const updates = yield* Queue.unbounded<TeamleadUpdate>();
    yield* store.subscribe(scope).pipe(
      Stream.runForEach((update) => Queue.offer(updates, update)),
      Effect.forkScoped,
    );
    const first = yield* Queue.take(updates);
    if (first._tag !== "snapshot") return assert.fail("A subscription starts with a snapshot.");
    const owed = [plan.tasks[0]!.taskId];
    assert.deepEqual(first.owed, owed);
    const keys = (yield* store.owedDecisions(scope)).owed.map((decision) => decision.key);
    // A wake's run that ends as this one does: refused before its prompt, or taken.
    const wakeRun = (attemptId: RunAttemptId, ordinal: number, status: string) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${`run:${attemptId}`}, ${scope.leadThreadId}, ${ordinal}, 'codex', ${status},
            '2026-12-01T00:00:00.000Z', '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id,
            run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
          VALUES (${attemptId}, ${scope.leadThreadId}, ${`run:${attemptId}`}, 1, 'node', 'codex',
            'provider-thread', ${status}, '{}')`;
      });
    const refused = RunAttemptId.make("wake-attempt:refused");
    yield* store.carryWake(scope, refused, keys);
    yield* wakeRun(refused, 1, "running");
    const inFlight = yield* store.snapshot(scope);
    assert.deepEqual(inFlight.owed, []);
    assert.isAbove(inFlight.sequence ?? 0, first.sequence ?? 0);
    assert.deepEqual(yield* Queue.take(updates), inFlight);
    // The provider refused the wake before its prompt, which commits nothing to the session.
    yield* store.uncarryWake(scope, refused);
    const again = yield* store.snapshot(scope);
    assert.deepEqual(again.owed, owed);
    assert.isAbove(again.sequence ?? 0, inFlight.sequence ?? 0);
    assert.deepEqual(yield* Queue.take(updates), again);
    // The next wake reaches the lead.
    const taken = RunAttemptId.make("wake-attempt:taken");
    yield* store.carryWake(scope, taken, keys);
    yield* wakeRun(taken, 2, "completed");
    yield* execution.keepWakeLive(scope);
    const told = yield* store.snapshot(scope);
    assert.deepEqual(told.owed, []);
    assert.deepEqual(yield* Queue.take(updates), told);
    assert.deepEqual(yield* store.owedDecisions(scope), {
      owed: [],
      withheld: [],
      inFlight: false,
      release: null,
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.provideMerge(
        Execution.layer,
        Layer.mergeAll(
          Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          landingSupport,
          Layer.succeed(Execution.WorkerRuntime, workers),
        ),
      ),
    ),
  );
});

const growingWorkers = (ceiling: () => number | null): Execution.Workers => ({
  ...settle(() => "completed"),
  preferences: Effect.sync(() => ({
    ...DEFAULT_SERVER_SETTINGS.teamlead,
    maxWorkers: ceiling(),
  })),
  reconcile: (_, __, task, attempt) =>
    Effect.succeed({
      ...attempt,
      status: "running" as const,
      childRunId: RunId.make(task.taskId),
      child: {
        environmentId: scope.environmentId,
        threadId: IdAllocator.derive.delegatedTaskThread({
          commandId: Execution.workerCommandId(attempt.attemptId),
        }),
      },
    }),
});
const growingTeam = Effect.gen(function* () {
  const execution = yield* Execution.TeamleadExecution;
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Store.TeamleadProjectionStore;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('lead','project','Lead','codex','full-access','default','2026-01-01','2026-01-01','{"teamleadRole":"lead"}')`;
  const read = store.getSession(scope).pipe(Effect.map((s) => s!));
  let step = 0;
  const send = (action: TeamleadCommand["action"], actor: TeamleadActor = lead) =>
    Effect.flatMap(read, (session) =>
      execution.command(
        {
          scope,
          commandId: CommandId.make("growth-" + ++step),
          expectedRevision: session?.revision ?? 0,
          action,
        },
        actor,
      ),
    );
  const reviewer = { providerInstanceId: "opus", model: "reviewer" };
  const proposal = (version: number, size: number) =>
    decodePlan({
      ...plan,
      version,
      maxParallelism: 8,
      limits: { ...plan.limits, maxTasks: size, reviewers: [reviewer], requireReview: true },
      tasks: Array.from({ length: size }, (_, i) => ({
        ...plan.tasks[0]!,
        taskId: "task-" + i,
        reviewer: { ...reviewer, autoAccept: true },
      })),
    });
  const grant = {
    _tag: "setPermissions",
    projectId: ProjectId.make("project"),
    level: "team",
    mode: "full-trust",
    retries: 1,
  } as const;
  return { execution, read, store, send, proposal, grant };
});
it.effect(
  "narrows inherited permissions without transferring wider rights or stopping overrides",
  () =>
    withExecution(
      growingWorkers(() => null),
      Effect.gen(function* () {
        const { execution, store, read, send, proposal, grant } = yield* growingTeam;
        const sql = yield* SqlClient.SqlClient;
        const other = { ...scope, leadThreadId: ThreadId.make("second-team") };
        yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('second-team','project','Second','codex','full-access','default','2026-01-01','2026-01-01','{"teamleadRole":"lead"}')`;
        const project = { ...grant, level: "project", retries: 2, workerCeiling: 3 } as const;
        const first = { _tag: "propose", plan: proposal(1, 8) } as const;
        yield* send(first);
        yield* send(project, human);
        const second = store.getSession(other).pipe(Effect.map((s) => s!));
        const update = (action: TeamleadCommand["action"]) =>
          Effect.flatMap(second, (session) =>
            execution.command(
              {
                scope: other,
                commandId: CommandId.make("second-" + (session?.revision ?? 0)),
                expectedRevision: session?.revision ?? 0,
                action,
              },
              action._tag === "propose" ? { kind: "agent", id: other.leadThreadId } : human,
            ),
          );
        yield* update(first);
        assert.equal((yield* second).permissions?.level, "project");
        assert.lengthOf(
          (yield* second).tasks.filter((t) => t.currentAttempt),
          3,
        );
        yield* send({ ...project, retries: 4, workerCeiling: 5 }, human);
        assert.equal((yield* second).permissions?.retries, 2);
        assert.equal((yield* second).permissions?.workerCeiling, 3);
        yield* send({ ...project, retries: 1, workerCeiling: 1 }, human);
        assert.equal((yield* second).permissions?.workerCeiling, 1);
        assert.equal((yield* second).permissions?.retries, 1);
        assert.isFalse(!!(yield* second).halted);
        assert.lengthOf(
          (yield* second).tasks.filter((t) => t.currentAttempt),
          3,
        );
        yield* update({ ...grant, mode: "autonomous", workerCeiling: 2 });
        yield* send({ ...project, mode: "supervised", retries: 0 }, human);
        assert.isTrue((yield* read).halted);
        assert.isFalse(!!(yield* second).halted);
        assert.equal((yield* second).permissions?.mode, "autonomous");
        yield* send(project, human);
        yield* update({ ...grant, mode: "supervised", change: "inherit" });
        assert.equal((yield* second).permissions?.level, "project");
        yield* send({ ...project, mode: "supervised", change: "supervise" }, human);
        assert.isFalse(!!(yield* second).halted);
        assert.equal((yield* second).permissions?.mode, "supervised");
        yield* send({ ...project, mode: "supervised" }, human);
        assert.isTrue((yield* second).halted);
        assert.isUndefined((yield* second).permissions);
      }),
    ),
);

it.effect("does not reuse the pre-pause retry timer after a human resumes", () =>
  withExecution(
    settle(() => "failed"),
    Effect.gen(function* () {
      const { execution, read, send, proposal, grant } = yield* growingTeam;
      yield* send({ _tag: "propose", plan: proposal(1, 1) });
      yield* send(grant, human);
      yield* TestClock.adjust(900);
      yield* send({ _tag: "halt", planVersion: 1 }, human);
      yield* send({ _tag: "resume", planVersion: 1 }, human);
      yield* execution.recover;
      yield* TestClock.adjust(999);
      assert.equal((yield* read).tasks[0]?.failureCount, 1);
      yield* TestClock.adjust(1);
      assert.equal((yield* read).tasks[0]?.failureCount, 2);
      yield* TestClock.adjust("1 day");
      assert.equal((yield* read).tasks[0]?.failureCount, 2);
    }),
  ),
);

it.effect("combines a pending capacity proposal and a split without replacing active work", () =>
  withExecution(
    growingWorkers(() => null),
    Effect.gen(function* () {
      const { read, store, send, proposal, grant } = yield* growingTeam;
      const initial = proposal(1, 3);
      const [first, broad, serial] = initial.tasks;
      const tasks = [
        first!,
        { ...broad!, dependsOn: [first!.taskId] },
        { ...serial!, dependsOn: [first!.taskId], serial: true as const },
      ];
      yield* send({ _tag: "propose", plan: { ...initial, tasks } });
      yield* send({ ...grant, totalTaskCap: 3 }, human);
      const attempt = (yield* read).tasks[0]?.currentAttempt;
      yield* send({ _tag: "propose", plan: { ...initial, tasks, version: 2, maxParallelism: 9 } });
      const messages = (yield* store.recordOwed(scope)).owed;
      assert.deepEqual(
        messages.flatMap((m) => (m.kind === "parallelism" ? m.blocked : [])),
        [broad!.taskId],
      );
      const part = proposal(3, 4).tasks[3]!;
      yield* send({
        _tag: "revise",
        edits: [
          { _tag: "add", task: part },
          { _tag: "update", taskId: broad!.taskId, dependsOn: [first!.taskId, part.taskId] },
        ],
      });
      assert.equal((yield* read).proposedPlanVersion, 3);
      assert.lengthOf((yield* read).tasks, 3);
      assert.isEmpty((yield* store.recordOwed(scope)).owed);
      const pending = yield* store.getPlan({ scope, planVersion: 3 });
      assert.equal(pending?.maxParallelism, 9);
      assert.deepEqual(pending?.tasks[1]?.dependsOn, [first!.taskId, part.taskId]);
      const approve = {
        _tag: "approveAndStart",
        planVersion: 2,
        confirmedBaseSha: baseSha,
        confirmReviewers: true,
      } as const;
      yield* send(approve, human).pipe(Effect.flip);
      yield* send(
        {
          ...approve,
          planVersion: 3,
          extend: {
            grant: (yield* read).permissions!.commandId,
            maxParallelism: 9,
            totalTaskCap: 4,
          },
        },
        human,
      );
      assert.deepEqual((yield* read).tasks[0]?.currentAttempt, attempt);
      assert.equal((yield* read).tasks[3]?.currentAttempt?.status, "running");
    }),
  ),
);

it.effect("keeps eight active slots across Full trust growth and permission edits", () => {
  let ceiling: number | null = 3;
  return withExecution(
    growingWorkers(() => ceiling),
    Effect.gen(function* () {
      const { execution, read, send, proposal, grant } = yield* growingTeam;
      yield* send({ _tag: "propose", plan: proposal(1, 20) });
      yield* send(grant, human);
      const activeIds = () =>
        read.pipe(
          Effect.map((s) =>
            s.tasks.flatMap((t) => (t.currentAttempt ? [t.currentAttempt.attemptId] : [])),
          ),
        );
      assert.lengthOf(yield* activeIds(), 3);
      ceiling = null;
      yield* Effect.all([execution.reconcile(scope), execution.reconcile(scope)], {
        concurrency: "unbounded",
      });
      const ids = yield* activeIds();
      assert.lengthOf(ids, 8);
      yield* send({ _tag: "propose", plan: proposal(2, 22) });
      assert.equal((yield* read).tasks.length, 22);
      yield* send({ ...grant, retries: 3, workerCeiling: 2 }, human);
      assert.equal((yield* execution.status(scope))?.capacity?.limit, 2);
      assert.isFalse(!!(yield* read).halted);
      yield* execution.recover;
      assert.deepEqual(yield* activeIds(), ids);
      yield* send({ ...grant, totalTaskCap: 23 }, human);
      const add = (n: number) =>
        send({ _tag: "revise", edits: [{ _tag: "add", task: proposal(1, n).tasks[n - 1]! }] });
      yield* add(23);
      assert.equal((yield* read).tasks.length, 23);
      yield* add(24);
      assert.equal((yield* read).proposedPlanVersion, 4);
      yield* send({ _tag: "declineProposal", planVersion: 4 }, human);
      yield* send({ ...grant, totalTaskCap: null }, human);
      yield* add(24);
      assert.equal((yield* read).tasks.length, 24);
      yield* send({ ...grant, totalTaskCap: 24 }, human);
      yield* add(25);
      const cap = (yield* read).permissions!;
      yield* send(
        {
          _tag: "approveAndStart",
          planVersion: 6,
          confirmedBaseSha: baseSha,
          confirmReviewers: true,
          extend: { grant: cap.commandId, totalTaskCap: 25, maxParallelism: 8 },
        },
        human,
      );
      assert.equal((yield* read).permissions?.totalTaskCap, 25);
      yield* send({ _tag: "halt", planVersion: 6 }, human);
      yield* send({ ...grant, retries: 4 }, human);
      assert.isTrue((yield* read).halted);
      assert.deepEqual(yield* activeIds(), ids);
    }),
  );
});

it.effect(
  "reassesses blocked integrations after dispatch and starts five extracted prerequisites",
  () => {
    return withExecution(
      growingWorkers(() => null),
      Effect.gen(function* () {
        const { execution, read, store, send, proposal, grant } = yield* growingTeam;
        const initial = proposal(1, 14);
        const tasks = initial.tasks.map((task, i) => ({
          ...task,
          ...(i >= 6 && { cancelled: true as const }),
          ...(i >= 2 &&
            i < 6 && {
              brief: "Extract independent deliverables and integrate both worker results.",
              dependsOn: initial.tasks.slice(0, 2).map((t) => t.taskId),
            }),
        }));
        yield* send({ _tag: "propose", plan: { ...initial, tasks } });
        yield* send(grant, human);
        const active = read.pipe(
          Effect.map((s) => s.tasks.filter((t) => t.currentAttempt).map((t) => t.taskId)),
        );
        assert.lengthOf(yield* active, 2);
        const owed = yield* store.recordOwed(scope);
        assert.deepEqual(
          owed.owed.map((m) => m.kind),
          ["parallelism"],
        );
        yield* execution.recover;
        assert.deepEqual((yield* store.recordOwed(scope)).owed, owed.owed);
        const parts = proposal(2, 19).tasks.slice(14);
        yield* send({
          _tag: "revise",
          edits: [
            { _tag: "add", task: parts[0]! },
            ...parts.slice(1).map((task) => ({ _tag: "add" as const, task })),
            ...tasks.slice(2, 6).map((task, i) => ({
              _tag: "update" as const,
              taskId: task.taskId,
              brief: "Integrate the extracted results.",
              dependsOn: [
                ...task.dependsOn,
                ...parts.filter((_, j) => j % 4 === i).map((t) => t.taskId),
              ],
            })),
          ],
        });
        assert.deepEqual(
          yield* active,
          [...tasks.slice(0, 2), ...parts].map((t) => t.taskId),
        );
        const revised = yield* store.getPlan(yield* read);
        assert.deepEqual(revised?.tasks[2]?.dependsOn.map(String), [
          "task-0",
          "task-1",
          "task-14",
          "task-18",
        ]);
        assert.isUndefined((yield* read).proposedPlanVersion);
        yield* send({ _tag: "halt", planVersion: 2 }, human);
        assert.isEmpty((yield* store.recordOwed(scope)).owed);
      }),
    );
  },
);
