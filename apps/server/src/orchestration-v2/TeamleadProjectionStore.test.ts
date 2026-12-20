import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  ORCHESTRATION_V2_WS_METHODS as methods,
  type TeamleadUpdate,
  WsRpcGroup,
  CommandId,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  TEAMLEAD_HISTORY_MAX_BYTES,
  TeamleadAttempt,
  TeamleadAttemptId,
  type TeamleadCommand,
  TeamleadHistoryPage,
  TeamleadPlan,
  TeamleadTaskId,
  TeamleadError,
  type TeamleadTaskEdit,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import permissionsMigration from "../persistence/Migrations/157_TeamleadPermissions.ts";
import decisionsMigration from "../persistence/Migrations/158_TeamleadDecisions.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as TeamleadSync from "./TeamleadSync.ts";
import { applyEdits, permits, projectCommand, settleInputs } from "./TeamleadProjection.ts";
import { automaticRetry } from "@t3tools/shared/teamleadProgress";
import * as Store from "./TeamleadProjectionStore.ts";
import { canPublish, allowsStanding, standingActor } from "./TeamleadPermissions.ts";

const actor = { kind: "user", id: "owner" } as const;
const scope = { environmentId: EnvironmentId.make("owner"), leadThreadId: ThreadId.make("lead") };
const other = { ...scope, environmentId: EnvironmentId.make("other") };
const baseSha = "a".repeat(40);
const worker = {
  environmentId: "remote",
  providerInstanceId: "codex",
  model: "model",
  role: "implementation",
};
const plan = Schema.decodeUnknownSync(TeamleadPlan)({
  version: 1,
  brief: "Build",
  baseSha,
  maxParallelism: 1,
  limits: { workers: [worker], reviewers: [], maxTasks: 5, requireReview: false },
  tasks: ["first", "second", "third"].map((taskId) => ({
    taskId,
    title: taskId,
    brief: "Implement",
    worker,
    dependsOn: taskId === "second" ? ["first"] : [],
  })),
});
const command = (expectedRevision: number, action: TeamleadCommand["action"]): TeamleadCommand => ({
  scope,
  commandId: CommandId.make("cmd-" + expectedRevision),
  expectedRevision,
  action,
});
const proposal = command(0, { _tag: "propose", plan });
const approval = command(1, { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: baseSha });
const queued = Schema.decodeSync(TeamleadAttempt)({
  planVersion: 1,
  baseSha,
  taskId: "first",
  attemptId: "one",
  delegationId: "delegate",
  child: null,
  childRunId: null,
  providerInstanceId: "codex",
  model: "model",
  status: "queued",
  workState: "working",
  hasPendingChildRuns: false,
  pendingApproval: null,
  questions: [],
});
const ref = { planVersion: 1, taskId: queued.taskId, attemptId: queued.attemptId };
const child = { environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("child") };
const runId = RunId.make("run");
const running: TeamleadAttempt = {
  ...queued,
  child,
  childRunId: runId,
  status: "running",
  actualBaseSha: baseSha,
  executedModel: "actual",
  branchProvenance: "feature",
};
const result = { ...ref, resultSha: "b".repeat(40) };
const done: TeamleadAttempt = {
  ...running,
  status: "completed",
  workState: "result_available",
  resultSha: result.resultSha,
};
const ready = Effect.gen(function* () {
  const store = yield* Store.TeamleadProjectionStore;
  yield* store.commitCommand(proposal, actor);
  yield* store.commitCommand(approval, actor);
  return store;
});
const memory = Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const validPage = Schema.is(TeamleadHistoryPage);

it.effect("binds standing actions to the reviewed result, scope and human holds", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    const session = (yield* store.getSession(scope))!;
    const policy = {
      providerInstanceId: ProviderInstanceId.make("claude"),
      model: "other",
      autoAccept: true,
    };
    const repositoryId = "github.com/acme/app";
    const publication = { repositoryId, mergeRef: "refs/heads/main" };
    const permissions = {
      level: "team",
      mode: "autonomous",
      projectId: ProjectId.make("one"),
      leadThreadId: scope.leadThreadId,
      commandId: CommandId.make("allow"),
      grantedBy: actor.id,
      retries: 1,
      maxParallelism: 1,
      publication,
      limits: { ...plan.limits, reviewers: [policy] },
    } as const;
    const resultIdentity = { runId, branch: "topic", driver: ProviderDriverKind.make("codex") };
    const verdict = {
      resultSha: result.resultSha,
      verdict: "approved",
      checksNotRun: null,
      summary: "Verified",
    } as const;
    const reviewer = { ...done, delegationId: NodeId.make("independent"), verdict };
    const gate = {
      policy,
      reviewer,
      status: "settled",
      target: { ...result, ...resultIdentity },
      independence: "cross-provider",
    } as const;
    const task = {
      ...session.tasks[0]!,
      currentAttempt: { ...done, resultIdentity },
      reviewGate: gate,
      review: { result, verdict: "approved", reviewerDelegationId: reviewer.delegationId },
      acceptedResult: result,
    } as const;
    const team = { ...session, permissions, tasks: [task] };
    const full = { ...team, permissions: { ...permissions, mode: "full-trust" as const } };
    const push = {
      result,
      operation: "push",
      repositoryId,
      destinationRef: "refs/heads/topic",
      destinationTipSha: null,
    } as const;
    const merge = {
      result,
      operation: "merge",
      repositoryId,
      destinationRef: publication.mergeRef,
      destinationTipSha: baseSha,
    } as const;
    assert.isTrue(canPublish(team, push));
    const explicitReview = {
      ...team,
      tasks: [
        {
          ...task,
          reviewGate: { ...gate, policy: { ...policy, effort: { id: "depth", value: "deep" } } },
        },
      ],
    };
    assert.isTrue(canPublish(explicitReview, push));
    const restricted = {
      ...permissions,
      limits: {
        ...permissions.limits,
        reviewers: [{ ...policy, effort: { id: "depth", value: "light" } }],
      },
    };
    assert.isFalse(canPublish({ ...explicitReview, permissions: restricted }, push));
    assert.isFalse(canPublish(team, merge));
    assert.isTrue(canPublish(full, merge));
    for (const delivery of ["local", "branch", "pull-request"] as const) {
      const scoped = { ...full, tasks: [{ ...task, review: { ...task.review, delivery } }] };
      assert.equal(canPublish(scoped, merge), delivery === "pull-request");
      assert.equal(canPublish(scoped, push), delivery !== "local");
    }
    for (const wrong of [
      { ...merge, repositoryId: "github.com/acme/other" },
      { ...merge, destinationRef: "refs/heads/other" },
      { ...merge, result: { ...result, resultSha: "c".repeat(40) } },
      { ...push, destinationRef: merge.destinationRef },
    ]) {
      assert.isFalse(canPublish(full, wrong));
    }
    const action = { _tag: "authorizeLanding", target: push } as const;
    const grant = standingActor(permissions);
    assert.isTrue(allowsStanding(team, plan, grant, action));
    assert.isFalse(allowsStanding(team, { ...plan, maxParallelism: 2 }, grant, action));
    assert.isFalse(allowsStanding({ ...team, halted: true }, plan, grant, action));
    assert.isFalse(
      allowsStanding(
        team,
        plan,
        standingActor({ ...permissions, commandId: CommandId.make("old") }),
        action,
      ),
    );
    for (const held of [
      { ...task, landingRevoked: true as const },
      { ...task, currentAttempt: { ...task.currentAttempt, control: "user" as const } },
      { ...task, reviewGate: { ...gate, status: "waived" as const } },
      {
        ...task,
        reviewGate: {
          ...gate,
          reviewer: { ...reviewer, verdict: { ...verdict, checksNotRun: "CI unavailable" } },
        },
      },
      { ...task, reviewGate: { ...gate, target: { ...gate.target, resultSha: "c".repeat(40) } } },
    ])
      assert.isFalse(canPublish({ ...team, tasks: [held] }, push));
    const blocked = {
      ...task,
      acceptedResult: null,
      review: null,
      reviewGate: { policy, status: "blocked" as const },
    };
    assert.equal(automaticRetry(team, plan, blocked)?.action._tag, "attachReviewer");
    assert.isUndefined(automaticRetry(team, plan, { ...blocked, reviewRetries: 1 }));
    assert.isUndefined(
      automaticRetry(team, plan, { ...blocked, reviewGate: { policy, status: "revoked" } }),
    );
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "upgrades M1 without inferring supervision, then reopens queued work and receipts after event pruning",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite");
      const question = {
        child,
        runId,
        requestId: RuntimeRequestId.make("persisted"),
        status: "pending",
        ownership: "lead-answerable",
        blocking: true,
      } as const;
      const blocked = { ...scope, leadThreadId: ThreadId.make("blocked") };
      const database = Store.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename })));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 149 });
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json, completion_delivery_state)
        VALUES ('legacy','lead','parent','codex','child','app_owned','completed','2026-12-16T00:00:00Z','{}','delivered')`;
        yield* runMigrations({ toMigrationInclusive: 151 });
        // The current store also keeps the receipts of commands that changed nothing and the tasks
        // owed to each lead (migration 155).
        yield* sql`CREATE TABLE teamlead_receipts (environment_id TEXT NOT NULL, lead_id TEXT NOT NULL,
          command_id TEXT NOT NULL, request_json TEXT NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY (environment_id, lead_id, command_id))`;
        yield* sql`ALTER TABLE teamlead_sessions ADD COLUMN owed_json TEXT NOT NULL DEFAULT '[]'`;
        yield* sql`ALTER TABLE teamlead_sessions ADD COLUMN delivery_sequence INTEGER NOT NULL DEFAULT 0`;
        yield* sql`ALTER TABLE teamlead_sessions ADD COLUMN wake_release TEXT`;
        const store = yield* Store.TeamleadProjectionStore;
        assert.isNull(yield* store.getSession(scope));
        assert.deepStrictEqual(yield* store.listActive(scope.environmentId), []);
        yield* ready;
        yield* store.reserveLaunch(scope, 2, queued);
        yield* store.commitCommand(command(3, { _tag: "cancel", attempt: ref }), actor);
        yield* store.commitCommand({ ...proposal, scope: blocked }, actor);
        yield* store.commitCommand({ ...approval, scope: blocked }, actor);
        yield* store.reserveLaunch(blocked, 2, {
          ...queued,
          delegationId: NodeId.make("blocked-delegation"),
        });
        yield* store.recordAttempt(blocked, 3, {
          ...running,
          delegationId: NodeId.make("blocked-delegation"),
          questions: [question],
        });
        yield* store.commitCommand(
          { ...command(4, { _tag: "reserveQuestion", attempt: ref, question }), scope: blocked },
          actor,
        );
        // Simulate a session committed before the control fields existed.
        yield* sql`UPDATE teamlead_sessions SET state_json=json_remove(state_json,'$.halted')`;
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 152 }), [
          [152, "TeamleadControl"],
        ]);
        assert.deepEqual(
          yield* sql`SELECT DISTINCT halted, user_controlled FROM teamlead_sessions
            JOIN teamlead_attempts USING(environment_id, lead_id, plan_version)`,
          [{ halted: 0, user_controlled: 0 }],
        );
        const decision = { taskId: ref.taskId, summary: "Keep the change", rationale: "Verified" };
        for (const [revision, action] of [
          [5, { _tag: "decide", decision }],
          [6, { _tag: "takeControl", attempt: ref }],
          [7, { _tag: "halt", planVersion: 1 }],
        ] as const) {
          yield* store.commitCommand({ ...command(revision, action), scope: blocked }, actor);
        }
        yield* sql`INSERT INTO orchestration_events
          (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
          VALUES ('event','thread','lead',1,'thread.created','2026-12-16T00:00:00Z','user','{}','{}',2)`;
        assert.lengthOf(
          yield* sql`DELETE FROM orchestration_events WHERE stream_id='lead' RETURNING event_id`,
          1,
        );
      }).pipe(Effect.provide(database));
      yield* Effect.gen(function* () {
        const store = yield* Store.TeamleadProjectionStore;
        const active = yield* store.listActive(scope.environmentId);
        assert.lengthOf(active, 2);
        assert.deepStrictEqual(
          active.find((row) => row.scope.leadThreadId === scope.leadThreadId),
          { scope, attempt: queued, cancelRequested: true },
        );
        // Current snapshots also read the chat decisions added after the control migration.
        yield* permissionsMigration;
        yield* decisionsMigration;
        const handlers = TeamleadSync.handlers(scope.environmentId, store);
        const restored = yield* handlers[methods.subscribeTeamlead](blocked).pipe(
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.deepStrictEqual(
          restored._tag === "snapshot" && restored.session?.tasks[0]?.currentAttempt?.questions,
          [{ ...question, ownership: "human-reserved" }],
        );
        assert.isTrue(restored._tag === "snapshot" && restored.session?.halted);
        assert.equal((yield* store.getAttempt(blocked, ref))?.control, "user");
        const page = yield* store.history({ scope: blocked, limit: 3 });
        assert.deepStrictEqual(
          page.entries.map(({ change }) => change._tag === "command" && change.action._tag),
          ["halt", "takeControl", "decide"],
        );
        const decision = page.entries[2]?.change;
        assert.deepStrictEqual(decision?._tag === "command" && decision.action, {
          _tag: "decide",
          decision: { taskId: ref.taskId, summary: "Keep the change", rationale: "Verified" },
        });
        yield* store.commitCommand(
          { ...command(8, { _tag: "releaseControl", attempt: ref }), scope: blocked },
          actor,
        );
        assert.isTrue((yield* store.getSession(blocked))?.halted);
        assert.equal(
          (yield* store.getAttempt(blocked, ref))?.questions[0]?.ownership,
          "human-reserved",
        );
        assert.deepStrictEqual((yield* store.getSession(scope))?.tasks[0]?.currentAttempt, queued);
        assert.deepStrictEqual(yield* store.getPlan({ scope, planVersion: 1 }), plan);
        assert.strictEqual((yield* store.commitCommand(approval, actor)).revision, 2);
        assert.strictEqual((yield* store.getSession(scope))?.revision, 4);
        assert.isNull(yield* store.getSession(other));
        assert.isNull(yield* store.getAttempt(other, ref));
        assert.isNull(yield* store.getPlan({ scope: other, planVersion: 1 }));
        assert.deepStrictEqual(yield* store.listActive(other.environmentId), []);
        assert.isEmpty((yield* store.history({ scope: other, limit: 1 })).entries);
        yield* store.commitCommand({ ...proposal, scope: other }, actor);
        assert.strictEqual((yield* store.getSession(other))?.revision, 1);
      }).pipe(Effect.provide(database));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rolls back the command, history and reservation with the surrounding transaction and serializes competing writes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* Store.TeamleadProjectionStore;
      const handlers = TeamleadSync.handlers(scope.environmentId, store);
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            keyof typeof handlers
          > => !(tag in handlers),
        ),
      );
      const client = (allowed = true) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              group.toLayer(handlers),
              RpcAuthorization.layer(allowed ? [AuthOrchestrationReadScope] : []),
            ),
          ),
        );
      const outsider = yield* client(false);
      assert.strictEqual(
        (yield* outsider[methods.subscribeTeamlead](scope).pipe(Stream.runHead, Effect.flip))._tag,
        "EnvironmentAuthorizationError",
      );
      const first = yield* client();
      const second = yield* client();
      assert.strictEqual(
        (yield* first[methods.teamleadSnapshot](other).pipe(Effect.flip))._tag,
        "TeamleadError",
      );
      assert.strictEqual(
        (yield* first[methods.teamleadHistory]({ scope: other, limit: 1 }).pipe(Effect.flip))._tag,
        "TeamleadError",
      );
      assert.strictEqual(
        (yield* first[methods.subscribeTeamlead](other).pipe(Stream.runHead, Effect.flip))._tag,
        "TeamleadError",
      );
      const watch = Effect.fnUntraced(function* (rpc: typeof first) {
        const queue = yield* Queue.unbounded<TeamleadUpdate>();
        yield* rpc[methods.subscribeTeamlead](scope).pipe(
          Stream.runForEach((item) => Queue.offer(queue, item)),
          Effect.forkScoped,
        );
        assert.deepStrictEqual(yield* Queue.take(queue), {
          _tag: "snapshot",
          scope,
          session: null,
          owed: [],
          sequence: 0,
        });
        return Queue.take(queue);
      });
      const a = yield* watch(first);
      const b = yield* watch(second);
      const rolledBack = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* ready;
            yield* store.reserveLaunch(scope, 2, queued);
            return yield* Effect.fail("abort");
          }),
        )
        .pipe(Effect.flip);
      assert.strictEqual(rolledBack, "abort");
      assert.isNull(yield* store.getReceipt(proposal, actor));
      assert.isNull(yield* store.getPlan({ scope, planVersion: 1 }));
      assert.isNull(yield* store.getSession(scope));
      assert.isNull(yield* store.getAttempt(scope, ref));
      const attempts = yield* Effect.all(
        [store.commitCommand(proposal, actor), store.commitCommand(proposal, actor)],
        { concurrency: 2 },
      );
      assert.deepStrictEqual(attempts[0], attempts[1]);
      for (const next of [a, b])
        assert.deepStrictEqual(yield* next, { _tag: "changed", scope, revision: 1 });
      assert.deepStrictEqual(
        yield* first[methods.teamleadSnapshot](scope),
        yield* second[methods.teamleadSnapshot](scope),
      );
      assert.deepStrictEqual(yield* first[methods.teamleadPlan]({ scope, planVersion: 1 }), plan);
      assert.strictEqual(
        (yield* first[methods.teamleadPlan]({ scope: other, planVersion: 1 }).pipe(Effect.flip))
          ._tag,
        "TeamleadError",
      );
      assert.lengthOf((yield* second[methods.teamleadHistory]({ scope, limit: 1 })).entries, 1);
      const conflict = yield* Effect.flip(store.commitCommand(proposal, { ...actor, id: "other" }));
      assert.strictEqual(conflict._tag === "TeamleadError" && conflict.code, "command-conflict");
      yield* Effect.flip(
        store.commitCommand(
          { ...proposal, action: { _tag: "propose", plan: { ...plan, brief: "changed" } } },
          actor,
        ),
      );
      yield* Effect.flip(store.commitCommand(command(1, { _tag: "propose", plan }), actor));
      yield* Effect.flip(
        store.commitCommand(
          command(1, { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: "d".repeat(40) }),
          actor,
        ),
      );
      yield* Effect.flip(store.reserveLaunch(scope, 1, queued));
      yield* store.commitCommand(approval, actor);
      yield* Effect.flip(store.reserveLaunch(scope, 1, queued));
      yield* Effect.flip(
        store.reserveLaunch(scope, 2, { ...queued, taskId: TeamleadTaskId.make("second") }),
      );
      yield* store.reserveLaunch(scope, 2, queued);
      yield* Effect.flip(
        store.reserveLaunch(scope, 3, {
          ...queued,
          taskId: TeamleadTaskId.make("third"),
          attemptId: TeamleadAttemptId.make("other"),
          delegationId: NodeId.make("other"),
        }),
      );
      yield* store.recordAttempt(scope, 3, {
        ...running,
        status: "failed",
        workState: "result_available",
      });
      yield* store.commitCommand(command(4, { _tag: "retry", attempt: ref }), actor);
      yield* Effect.flip(store.reserveLaunch(scope, 5, queued));
      yield* store.reserveLaunch(scope, 5, {
        ...queued,
        attemptId: TeamleadAttemptId.make("two"),
        delegationId: NodeId.make("new"),
        correction: { from: ref, by: "user" },
      });
      yield* Effect.flip(store.recordAttempt(scope, 6, done));
      assert.strictEqual((yield* store.getAttempt(scope, ref))?.status, "failed");
      assert.strictEqual(
        (yield* store.getSession(scope))?.tasks[0]?.currentAttempt?.attemptId,
        "two",
      );
      assert.strictEqual((yield* store.history({ scope, limit: 50 })).entries.length, 6);
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "binds question ownership, reviews and revocable authority to the current child and exact result",
  () =>
    Effect.gen(function* () {
      const store = yield* ready;
      yield* store.reserveLaunch(scope, 2, queued);
      const question = { child, runId, requestId: RuntimeRequestId.make("q") };
      const pending = {
        ...question,
        blocking: true,
        ownership: "lead-answerable",
        status: "pending",
      } as const;
      yield* Effect.flip(
        store.recordAttempt(scope, 3, {
          ...running,
          questions: [{ ...pending, runId: RunId.make("other") }],
        }),
      );
      yield* Effect.flip(
        store.recordAttempt(scope, 3, {
          ...running,
          pendingApproval: {
            kind: "command",
            requestId: question.requestId,
            runId: RunId.make("other"),
          },
        }),
      );
      yield* Effect.flip(
        store.recordAttempt(scope, 3, { ...running, actualBaseSha: result.resultSha }),
      );
      yield* Effect.flip(
        store.recordAttempt(scope, 3, {
          ...running,
          child: { ...child, environmentId: scope.environmentId },
        }),
      );
      yield* Effect.flip(
        store.recordAttempt(scope, 3, { ...running, delegationId: NodeId.make("wrong") }),
      );
      yield* store.recordAttempt(scope, 3, { ...running, questions: [pending] });
      const reserve = { _tag: "reserveQuestion", question, attempt: ref } as const;
      yield* Effect.flip(
        store.commitCommand(
          command(4, {
            ...reserve,
            question: { ...question, child: { ...child, environmentId: scope.environmentId } },
          }),
          actor,
        ),
      );
      yield* store.commitCommand(command(4, reserve), actor);
      assert.strictEqual(
        (yield* store.getAttempt(scope, ref))?.questions[0]?.ownership,
        "human-reserved",
      );
      yield* Effect.flip(store.recordAttempt(scope, 5, { ...running, questions: [pending] }));
      yield* Effect.flip(store.recordAttempt(scope, 5, running));
      yield* store.commitCommand(command(5, { ...reserve, _tag: "releaseQuestion" }), actor);
      yield* store.recordAttempt(scope, 6, {
        ...done,
        questions: [{ ...pending, status: "resolved" }],
      });
      yield* Effect.flip(
        store.commitCommand(
          command(7, { _tag: "accept", result: { ...result, resultSha: baseSha } }),
          actor,
        ),
      );
      const review = { result, verdict: "approved" } as const;
      yield* store.commitCommand(command(7, { _tag: "review", review }), actor);
      yield* store.commitCommand(command(8, { _tag: "accept", result }), actor);
      const target = {
        result,
        operation: "merge",
        repositoryId: "repo",
        destinationRef: "refs/heads/main",
        destinationTipSha: baseSha,
      } as const;
      yield* store.commitCommand(command(9, { _tag: "checkLanding", target }), actor);
      yield* Effect.flip(
        store.recordLandingCheck(scope, 10, {
          target: { ...target, repositoryId: "wrong" },
          status: "ready",
          checkedAt: "2026-12-16T00:00:00Z",
        }),
      );
      yield* store.recordLandingCheck(scope, 10, {
        target,
        status: "ready",
        checkedAt: "2026-12-16T00:00:00Z",
      });
      yield* Effect.flip(
        store.commitCommand(
          command(11, {
            _tag: "authorizeLanding",
            target: { ...target, destinationTipSha: result.resultSha },
          }),
          actor,
        ),
      );
      yield* store.commitCommand(command(11, { _tag: "authorizeLanding", target }), actor);
      const task = (yield* store.getSession(scope))?.tasks[0];
      assert.deepStrictEqual(task?.landingAuthorization, target);
      assert.deepStrictEqual(task?.review, { ...review, revision: 8 });
      assert.strictEqual(task?.currentAttempt?.executedModel, "actual");
      yield* store.commitCommand(command(12, { _tag: "revokeLanding", target }), actor);
      assert.isNull((yield* store.getSession(scope))?.tasks[0]?.landingAuthorization);
      const inputs = { results: [result], planBaseSha: baseSha, digest: "d".repeat(64) };
      const dependent = {
        ...queued,
        taskId: TeamleadTaskId.make("second"),
        attemptId: TeamleadAttemptId.make("next"),
        delegationId: NodeId.make("next"),
        baseSha: "c".repeat(40),
        inputs,
      };
      // A dependent starts only from a commit prepared from exactly its accepted dependencies.
      const { inputs: _unpinned, ...unpinned } = dependent;
      for (const wrong of [
        { ...unpinned, baseSha },
        { ...dependent, inputs: { ...inputs, results: [{ ...result, resultSha: baseSha }] } },
        { ...dependent, inputs: { ...inputs, planBaseSha: "c".repeat(40) } },
      ])
        yield* Effect.flip(store.reserveLaunch(scope, 13, wrong));
      yield* store.reserveLaunch(scope, 13, dependent);
      yield* Effect.flip(
        store.recordAttempt(scope, 14, {
          ...dependent,
          child,
          childRunId: runId,
          status: "running",
        }),
      );
      yield* store.recordAttempt(scope, 14, {
        ...dependent,
        status: "cancelled",
        workState: "result_available",
      });
      yield* store.commitCommand(
        command(15, { _tag: "propose", plan: { ...plan, version: 2 } }),
        actor,
      );
      assert.equal((yield* store.getSession(scope))?.startApproval?.planVersion, 1);
      assert.equal((yield* store.getSession(scope))?.proposedPlanVersion, 2);
      assert.deepStrictEqual(yield* store.getPlan({ scope, planVersion: 1 }), plan);
      assert.strictEqual((yield* store.getAttempt(scope, ref))?.resultSha, result.resultSha);
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "pages by UTF-8 entry sizes before decoding bodies, returning one oversized record alone",
  () =>
    Effect.gen(function* () {
      const store = yield* ready;
      const sql = yield* SqlClient.SqlClient;
      yield* store.reserveLaunch(scope, 2, queued);
      yield* store.recordAttempt(scope, 3, {
        ...running,
        branchProvenance: "界".repeat(TEAMLEAD_HISTORY_MAX_BYTES / 2),
      });
      const decision = { taskId: ref.taskId, summary: "Continue", rationale: "界".repeat(16_000) };
      for (let revision = 4; revision < 10; revision++) {
        yield* store.commitCommand(command(revision, { _tag: "decide", decision }), actor);
      }
      const page = yield* store.history({ scope, limit: 50 });
      assert.isTrue(validPage(page));
      assert.deepStrictEqual(
        page.entries.map((e) => e.revision),
        [10, 9, 8, 7, 6],
      );
      assert.strictEqual(page.nextBeforeRevision, 6);
      assert.deepStrictEqual(page.entries[0]?.change, {
        _tag: "command",
        actor,
        commandId: CommandId.make("cmd-9"),
        action: { _tag: "decide", decision },
      });
      const large = yield* store.history({ scope, limit: 50, beforeRevision: 5 });
      assert.isTrue(validPage(large));
      assert.strictEqual(large.nextBeforeRevision, 4);
      assert.lengthOf(large.entries, 1);
      assert.strictEqual(
        (yield* store.history({ scope, limit: 2, beforeRevision: 4 })).nextBeforeRevision,
        2,
      );
      assert.isNull(
        (yield* store.history({ scope, limit: 2, beforeRevision: 2 })).nextBeforeRevision,
      );
      yield* sql`UPDATE teamlead_history SET entry_json = zeroblob(300000) WHERE revision = 4`;
      assert.strictEqual(
        (yield* store.history({ scope, limit: 50, beforeRevision: 6 })).nextBeforeRevision,
        5,
      );
    }).pipe(Effect.provide(memory)),
);

it.effect("does not write an unchanged observation or allow it to bypass the revision guard", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    const sql = yield* SqlClient.SqlClient;
    yield* store.reserveLaunch(scope, 2, queued);
    yield* store.recordAttempt(scope, 3, running);
    const before = yield* sql`SELECT total_changes() AS writes`;
    assert.strictEqual(yield* store.recordAttempt(scope, 4, { ...running }), 4);
    assert.strictEqual(yield* store.recordAttempt(scope, 4, { ...running, setup: undefined }), 4);
    assert.deepStrictEqual(yield* sql`SELECT total_changes() AS writes`, before);
    const stale = yield* Effect.flip(store.recordAttempt(scope, 3, running));
    assert.strictEqual(stale._tag === "TeamleadError" && stale.code, "stale-revision");
    assert.lengthOf((yield* store.history({ scope, limit: 50 })).entries, 4);
  }).pipe(Effect.provide(memory)),
);

it.effect("keeps v1 workers running while v2 waits and after approval changes the base", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    yield* store.reserveLaunch(scope, 2, queued);
    const next = { ...plan, version: 2, baseSha: "d".repeat(40), tasks: plan.tasks.toReversed() };
    yield* store.commitCommand(command(3, { _tag: "propose", plan: next }), actor);
    yield* store.recordAttempt(scope, 4, running);
    const pending = (yield* store.getSession(scope))!;
    assert.equal(pending.planVersion, 1);
    assert.deepEqual(pending.tasks[0]?.currentAttempt, running);
    yield* store.commitCommand(
      command(5, { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: next.baseSha }),
      actor,
    );
    yield* Effect.flip(
      store.recordAttempt(scope, 6, {
        ...done,
        baseSha: next.baseSha,
        actualBaseSha: next.baseSha,
      }),
    );
    yield* store.recordAttempt(scope, 6, done);
    const revised = (yield* store.getSession(scope))!;
    assert.equal(revised.planVersion, 2);
    assert.deepEqual(revised.tasks.at(-1)?.currentAttempt, done);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "refuses dropped or frozen tasks and revalidates changed, stale and declined proposals",
  () =>
    Effect.gen(function* () {
      const store = yield* ready;
      yield* store.reserveLaunch(scope, 2, queued);
      const [first, second, third] = plan.tasks;
      const propose = (revision: number, version: number, tasks = plan.tasks) =>
        store.commitCommand(
          command(revision, { _tag: "propose", plan: { ...plan, version, tasks } }),
          actor,
        );
      const approve = (revision: number, planVersion: number) =>
        store.commitCommand(
          command(revision, { _tag: "approveAndStart", planVersion, confirmedBaseSha: baseSha }),
          actor,
        );
      yield* Effect.flip(propose(3, 2, [third!]));
      yield* Effect.flip(propose(3, 2, [{ ...first!, brief: "Edited" }, second!, third!]));
      yield* propose(3, 2, [first!, second!, { ...third!, title: "Different" }]);
      yield* store.recordAttempt(scope, 4, done);
      yield* store.reserveLaunch(scope, 5, {
        ...queued,
        taskId: third!.taskId,
        attemptId: TeamleadAttemptId.make("third"),
        delegationId: NodeId.make("third"),
      });
      yield* Effect.flip(approve(6, 2));
      yield* propose(6, 3);
      yield* Effect.flip(approve(7, 2));
      const decline = command(7, { _tag: "declineProposal", planVersion: 3 });
      yield* Effect.flip(store.commitCommand(decline, { kind: "agent", id: scope.leadThreadId }));
      yield* store.commitCommand(decline, actor);
      yield* Effect.flip(approve(8, 3));
      yield* Effect.flip(propose(8, 3));
      assert.isUndefined((yield* store.getSession(scope))?.proposedPlanVersion);
      yield* propose(8, 4);
      yield* approve(9, 4);
      assert.deepEqual((yield* store.getSession(scope))?.tasks[0]?.currentAttempt, done);
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "counts rejection once per attempt across review changes, revisions and retries at the same SHA",
  () =>
    Effect.gen(function* () {
      const store = yield* ready;
      yield* store.reserveLaunch(scope, 2, queued);
      yield* store.recordAttempt(scope, 3, done);
      for (const [i, verdict] of (
        ["changes-requested", "pending", "changes-requested"] as const
      ).entries())
        yield* store.commitCommand(
          command(4 + i, { _tag: "review", review: { result, verdict } }),
          actor,
        );
      yield* store.commitCommand(
        command(7, {
          _tag: "propose",
          plan: { ...plan, version: 2, tasks: plan.tasks.map((t) => ({ ...t, brief: "Updated" })) },
        }),
        actor,
      );
      yield* store.commitCommand(
        command(8, { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: baseSha }),
        actor,
      );
      assert.equal((yield* store.getSession(scope))?.tasks[0]?.rejectionCount, 1);
      yield* store.commitCommand(command(9, { _tag: "retry", attempt: ref }), actor);
      const next = {
        planVersion: 2,
        correction: { from: ref, by: "user", resultSha: result.resultSha } as const,
        attemptId: TeamleadAttemptId.make("again"),
        delegationId: NodeId.make("again"),
      };
      yield* store.reserveLaunch(scope, 10, { ...queued, ...next });
      yield* store.recordAttempt(scope, 11, {
        ...done,
        ...next,
        actualBaseSha: result.resultSha,
        child: { ...child, threadId: ThreadId.make("next") },
      });
      yield* store.commitCommand(
        command(12, {
          _tag: "review",
          review: {
            result: { ...result, planVersion: 2, attemptId: next.attemptId },
            verdict: "changes-requested",
          },
        }),
        actor,
      );
      assert.equal((yield* store.getSession(scope))?.tasks[0]?.rejectionCount, 2);
    }).pipe(Effect.provide(memory)),
);

it.effect("consumes only the latest landing request for its task across unrelated commits", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    yield* store.reserveLaunch(scope, 2, queued);
    yield* store.recordAttempt(scope, 3, done);
    const target = {
      result,
      operation: "merge",
      repositoryId: "repo",
      destinationRef: "refs/heads/main",
      destinationTipSha: baseSha,
    } as const;
    const request = { _tag: "checkLanding", target } as const;
    const check = { target, status: "ready", checkedAt: "2026-12-16T00:00:00Z" } as const;
    yield* store.commitCommand(command(4, request), actor);
    yield* store.commitCommand(command(5, request), actor);
    yield* store.commitCommand(
      command(6, { _tag: "decide", decision: { summary: "Go", rationale: "Ready" } }),
      actor,
    );
    yield* Effect.flip(store.recordLandingCheck(scope, 5, check));
    yield* Effect.flip(
      store.recordLandingCheck(scope, 6, {
        ...check,
        target: { ...target, repositoryId: "elsewhere" },
      }),
    );
    assert.strictEqual(yield* store.recordLandingCheck(scope, 6, check), 8);
    yield* Effect.flip(store.recordLandingCheck(scope, 6, check));
    const third = {
      ...queued,
      taskId: TeamleadTaskId.make("third"),
      attemptId: TeamleadAttemptId.make("third"),
      delegationId: NodeId.make("third"),
    };
    yield* store.reserveLaunch(scope, 8, third);
    yield* store.recordAttempt(scope, 9, {
      ...done,
      taskId: third.taskId,
      attemptId: third.attemptId,
      delegationId: third.delegationId,
      child: { ...child, threadId: ThreadId.make("third") },
      childRunId: RunId.make("third"),
    });
    const thirdTarget = {
      ...target,
      result: { ...result, taskId: third.taskId, attemptId: third.attemptId },
    };
    yield* store.commitCommand(command(10, request), actor);
    yield* store.commitCommand(command(11, { ...request, target: thirdTarget }), actor);
    assert.strictEqual(yield* store.recordLandingCheck(scope, 11, check), 13);
    assert.strictEqual(
      yield* store.recordLandingCheck(scope, 12, { ...check, target: thirdTarget }),
      14,
    );
    yield* store.commitCommand(command(14, request), actor);
    yield* store.commitCommand(command(15, { _tag: "retry", attempt: ref }), actor);
    yield* Effect.flip(store.recordLandingCheck(scope, 15, check));
    yield* store.commitCommand(command(16, { ...request, target: thirdTarget }), actor);
    yield* store.commitCommand(
      command(17, { _tag: "propose", plan: { ...plan, version: 2 } }),
      actor,
    );
    yield* store.commitCommand(
      command(18, { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: baseSha }),
      actor,
    );
    assert.strictEqual(
      yield* store.recordLandingCheck(scope, 17, { ...check, target: thirdTarget }),
      20,
    );
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "keeps the delegated run pinned while verifying continuation requests against local projections",
  () =>
    Effect.gen(function* () {
      const store = yield* Store.TeamleadProjectionStore;
      const sql = yield* SqlClient.SqlClient;
      const localPlan = {
        ...plan,
        tasks: plan.tasks.map((task) => ({
          ...task,
          worker: { ...task.worker, environmentId: scope.environmentId },
        })),
      };
      yield* store.commitCommand(command(0, { _tag: "propose", plan: localPlan }), actor);
      yield* store.commitCommand(approval, actor);
      yield* store.reserveLaunch(scope, 2, queued);
      const localChild = { ...child, environmentId: scope.environmentId };
      yield* store.recordAttempt(scope, 3, { ...running, child: localChild });
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,updated_at,payload_json,completion_delivery_state)
      VALUES ('delegate','lead','parent','codex','child','app_owned','running','2026-12-16T00:00:00Z','{}','pending')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES
      ('run','child',1,'codex','completed','2026-12-16T00:00:00Z','{"delegatedTaskId":"delegate"}'),
      ('next','child',2,'codex','waiting','2026-12-16T00:00:00Z','{"delegatedTaskId":"delegate"}'),
      ('unrelated','child',3,'codex','waiting','2026-12-16T00:00:00Z','{"delegatedTaskId":"different"}'),
      ('elsewhere','other-child',1,'codex','waiting','2026-12-16T00:00:00Z','{"delegatedTaskId":"delegate"}')`;
      const next = RunId.make("next");
      const question = {
        child: localChild,
        runId: next,
        requestId: RuntimeRequestId.make("real"),
        ownership: "lead-answerable",
        status: "pending",
        blocking: true,
      } as const;
      const pendingApproval = {
        kind: "command",
        requestId: RuntimeRequestId.make("approval"),
        runId: next,
      } as const;
      const observation = { ...running, child: localChild, questions: [question], pendingApproval };
      yield* Effect.flip(
        store.recordAttempt(scope, 4, {
          ...observation,
          questions: [{ ...question, runId: RunId.make("unrelated") }],
        }),
      );
      yield* Effect.flip(
        store.recordAttempt(scope, 4, {
          ...observation,
          pendingApproval: { ...pendingApproval, runId: RunId.make("elsewhere") },
        }),
      );
      yield* store.recordAttempt(scope, 4, observation);
      yield* store.commitCommand(
        command(5, { _tag: "reserveQuestion", attempt: ref, question }),
        actor,
      );
      const saved = yield* store.getAttempt(scope, ref);
      assert.strictEqual(saved?.childRunId, runId);
      assert.deepStrictEqual(saved?.pendingApproval, pendingApproval);
      assert.deepStrictEqual(saved?.questions, [{ ...question, ownership: "human-reserved" }]);
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "accepts only one concurrent command at a revision and discovers idle eligible sessions",
  () =>
    Effect.gen(function* () {
      const store = yield* Store.TeamleadProjectionStore;
      const tasks = plan.tasks.filter((task) => task.taskId !== "third");
      yield* store.commitCommand(command(0, { _tag: "propose", plan: { ...plan, tasks } }), actor);
      assert.isEmpty(yield* store.listLaunchable(scope.environmentId));
      const results = yield* Effect.forEach(
        ["approve-a", "approve-b"],
        (id) =>
          store.commitCommand({ ...approval, commandId: CommandId.make(id) }, actor).pipe(
            Effect.match({
              onFailure: (error) => (error._tag === "TeamleadError" ? error.code : error._tag),
              onSuccess: (receipt) => receipt.revision,
            }),
          ),
        { concurrency: 2 },
      );
      assert.sameMembers(results, [2, "stale-revision"]);
      assert.deepStrictEqual(yield* store.listLaunchable(scope.environmentId), [
        { scope, reconcile: true },
      ]);
      assert.isEmpty(yield* store.listLaunchable(other.environmentId));
      yield* store.reserveLaunch(scope, 2, queued);
      assert.isEmpty(yield* store.listLaunchable(scope.environmentId));
      yield* Effect.flip(
        store.commitCommand(
          command(3, {
            _tag: "propose",
            plan: { ...plan, version: 2, tasks: [{ ...tasks[0]!, title: "Changed" }, tasks[1]!] },
          }),
          actor,
        ),
      );
      yield* store.recordAttempt(scope, 3, {
        ...queued,
        status: "failed",
        workState: "result_available",
      });
      yield* Effect.flip(store.commitCommand(command(4, { _tag: "cancel", attempt: ref }), actor));
      // The lead decides on a failure, so startup reconciles the session to ask it.
      assert.deepStrictEqual(yield* store.listLaunchable(scope.environmentId), [
        { scope, reconcile: true },
      ]);
      yield* store.commitCommand(command(4, { _tag: "retry", attempt: ref }), actor);
      assert.deepStrictEqual(yield* store.listLaunchable(scope.environmentId), [
        { scope, reconcile: true },
      ]);
      const retry = {
        ...queued,
        correction: { from: ref, by: "user" } as const,
        attemptId: TeamleadAttemptId.make("retry"),
        delegationId: NodeId.make("retry"),
      };
      yield* store.reserveLaunch(scope, 5, retry);
      yield* store.recordAttempt(scope, 6, {
        ...done,
        correction: retry.correction,
        attemptId: retry.attemptId,
        delegationId: retry.delegationId,
      });
      assert.deepStrictEqual(yield* store.listLaunchable(scope.environmentId), [
        { scope, reconcile: true },
      ]);
      const retried = { ...result, attemptId: retry.attemptId };
      yield* store.commitCommand(
        command(7, { _tag: "review", review: { result: retried, verdict: "approved" } }),
        actor,
      );
      yield* store.commitCommand(command(8, { _tag: "accept", result: retried }), actor);
      assert.deepStrictEqual(yield* store.listLaunchable(scope.environmentId), [
        { scope, reconcile: true },
      ]);
    }).pipe(Effect.provide(memory)),
);

it.effect("replaces only the notes when retrying a launched correction after a failure", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    const session = (yield* store.getSession(scope))!;
    const correction = {
      from: { ...ref, attemptId: TeamleadAttemptId.make("rejected") },
      by: "user" as const,
      resultSha: result.resultSha,
      branch: "work",
      findings: "Missing test.",
      notes: "Initial notes",
    };
    const attempt = {
      ...running,
      status: "failed" as const,
      workState: "result_available" as const,
      actualBaseSha: result.resultSha,
      correction,
    };
    const task = { ...session.tasks[0]!, currentAttempt: attempt, failureCount: 1 };
    const retried = projectCommand(
      { ...session, tasks: [task] },
      command(session.revision, { _tag: "retry", attempt: ref, notes: "New notes" }),
      plan,
      { kind: "agent", id: scope.leadThreadId },
      plan,
    );
    if (isTeamleadError(retried)) return assert.fail(retried.message);
    assert.deepEqual(retried.tasks[0]!.correction, {
      ...correction,
      from: ref,
      by: "lead",
      notes: "New notes",
    });
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "holds a dependent on conflicting inputs and withdraws acceptance built on changed inputs",
  () =>
    Effect.gen(function* () {
      const store = yield* ready;
      const lead = { kind: "agent", id: scope.leadThreadId } as const;
      const taskId = TeamleadTaskId.make("second");
      const task = Effect.map(store.getSession(scope), (s) => s!.tasks[1]!);
      const accept = Effect.fn(function* (revision: number, accepted: typeof result) {
        const review = { result: accepted, verdict: "approved" } as const;
        yield* store.commitCommand(command(revision, { _tag: "review", review }), actor);
        yield* store.commitCommand(
          command(revision + 1, { _tag: "accept", result: accepted }),
          actor,
        );
      });
      yield* store.reserveLaunch(scope, 2, queued);
      yield* store.recordAttempt(scope, 3, done);
      yield* accept(4, result);
      const conflict = {
        inputs: [result],
        planBaseSha: baseSha,
        inputTaskId: result.taskId,
        reason: "conflict",
        files: ["shared.txt"],
        fileCount: 21,
      } as const;
      yield* Effect.flip(
        store.holdTask(scope, taskId, { ...conflict, inputs: [{ ...result, resultSha: baseSha }] }),
      );
      yield* store.holdTask(scope, taskId, conflict);
      assert.deepEqual((yield* task).inputConflict, conflict);
      const entries = (yield* store.history({ scope, limit: 10 })).entries;
      assert.deepEqual(entries.find(({ change }) => change._tag === "inputConflict")?.change, {
        _tag: "inputConflict",
        taskId,
        conflict,
      });
      const inputs = { results: [result], planBaseSha: baseSha, digest: "d".repeat(64) };
      const dependent = {
        ...queued,
        taskId,
        attemptId: TeamleadAttemptId.make("next"),
        delegationId: NodeId.make("next"),
        baseSha: "c".repeat(40),
        inputs,
      };
      yield* Effect.flip(store.reserveLaunch(scope, 7, dependent));
      // A changed prerequisite result releases the hold.
      const moved = { ...result, resultSha: "e".repeat(40) };
      yield* store.recordAttempt(scope, 7, { ...done, resultSha: moved.resultSha });
      assert.isUndefined((yield* task).inputConflict);
      yield* accept(8, moved);
      const pinned = { ...dependent, inputs: { ...inputs, results: [moved] } };
      yield* store.reserveLaunch(scope, 10, pinned);
      const built = { ...ref, taskId, attemptId: pinned.attemptId, resultSha: "f".repeat(40) };
      yield* store.recordAttempt(scope, 11, {
        ...pinned,
        child: { ...child, threadId: ThreadId.make("child-2") },
        childRunId: RunId.make("run-2"),
        status: "completed",
        workState: "result_available",
        actualBaseSha: pinned.baseSha,
        resultSha: built.resultSha,
      });
      yield* accept(12, built);
      assert.deepEqual((yield* task).acceptedResult, built);
      const target = {
        result: built,
        operation: "merge",
        repositoryId: "repo",
        destinationRef: "refs/heads/main",
        destinationTipSha: baseSha,
      } as const;
      yield* store.commitCommand(command(14, { _tag: "checkLanding", target }), actor);
      yield* store.recordLandingCheck(scope, 15, {
        target,
        status: "ready",
        checkedAt: "2026-12-16T00:00:00Z",
      });
      yield* store.commitCommand(command(16, { _tag: "authorizeLanding", target }), actor);
      assert.deepEqual((yield* task).landingAuthorization, target);
      // Acceptance and landing permission built on inputs that are no longer accepted are withdrawn.
      yield* store.recordAttempt(scope, 17, { ...done, resultSha: "1".repeat(40) });
      const stale = yield* task;
      assert.isNull(stale.acceptedResult);
      assert.isNull(stale.landingCheck);
      assert.isNull(stale.landingAuthorization);
      assert.isTrue(stale.inputsChanged);
      assert.isNull(stale.review);
      const refused = yield* Effect.flip(
        store.commitCommand(command(18, { _tag: "accept", result: built }), actor),
      );
      assert.include(refused.message, "prerequisite results changed");
      yield* store.commitCommand(
        command(18, {
          _tag: "retry",
          attempt: { planVersion: 1, taskId, attemptId: pinned.attemptId },
        }),
        lead,
      );
      const retried = yield* task;
      assert.isNull(retried.currentAttempt);
      assert.isUndefined(retried.inputsChanged);
      assert.equal(retried.correction?.from.attemptId, pinned.attemptId);
    }).pipe(Effect.provide(memory)),
);

it.effect("preserves approval but prevents acceptance of a cancelled task until restore", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    const lead = { kind: "agent", id: scope.leadThreadId } as const;
    yield* store.reserveLaunch(scope, 2, queued);
    yield* store.recordAttempt(scope, 3, done);
    yield* store.commitCommand(
      command(4, { _tag: "review", review: { result, verdict: "approved" } }),
      actor,
    );
    const revise = (revision: number, tag: "cancel" | "restore") =>
      store.commitCommand(
        command(revision, {
          _tag: "revise",
          edits: [
            { _tag: tag, taskId: ref.taskId },
            { _tag: tag, taskId: plan.tasks[1]!.taskId },
          ],
        }),
        lead,
      );
    yield* revise(5, "cancel");
    yield* store.commitCommand(
      command(6, { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: baseSha }),
      actor,
    );
    const accept = (revision: number) =>
      store.commitCommand(command(revision, { _tag: "accept", result }), lead);
    assert.include((yield* accept(7).pipe(Effect.flip)).message, "Restore the task");
    yield* revise(7, "restore");
    yield* store.commitCommand(
      command(8, { _tag: "approveAndStart", planVersion: 3, confirmedBaseSha: baseSha }),
      actor,
    );
    yield* accept(9);
    assert.deepEqual((yield* store.getSession(scope))?.tasks[0]?.acceptedResult, result);
    assert.include((yield* revise(10, "cancel").pipe(Effect.flip)).message, "accepted");
  }).pipe(Effect.provide(memory)),
);

const [first, second, third] = plan.tasks;
const { limits: _limits, ...legacyPlan } = plan;
const part = { ...third!, taskId: TeamleadTaskId.make("part") };
const part2 = { ...third!, taskId: TeamleadTaskId.make("part2") };
const split = [
  { _tag: "cancel", taskId: first!.taskId },
  { _tag: "add", task: part, before: second!.taskId },
  { _tag: "add", task: part2 },
  { _tag: "update", taskId: second!.taskId, dependsOn: [part.taskId, part2.taskId], before: null },
] as const;
const isTeamleadError = Schema.is(TeamleadError);
const editCases: ReadonlyArray<{
  name: string;
  edits: readonly [TeamleadTaskEdit, ...TeamleadTaskEdit[]];
  held?: "halt" | "control" | "legacy" | "scope" | "limit" | "restore-limit";
  expected?: readonly string[];
}> = [
  {
    name: "split, redirect dependents and reorder",
    edits: split,
    expected: ["first", "part", "third", "part2", "second"],
  },
  {
    name: "restore",
    edits: [
      { _tag: "cancel", taskId: third!.taskId },
      { _tag: "restore", taskId: third!.taskId },
    ],
    expected: ["first", "second", "third"],
  },
  {
    name: "move active",
    edits: [{ _tag: "update", taskId: first!.taskId, before: null }],
    expected: ["second", "third", "first"],
  },
  {
    name: "task limit includes cancellations",
    edits: [...split, { _tag: "add", task: { ...part, taskId: TeamleadTaskId.make("extra") } }],
  },
  {
    name: "unapproved pair",
    edits: [
      { _tag: "update", taskId: third!.taskId, worker: { ...third!.worker, model: "other" } },
    ],
  },
  { name: "frozen worker", edits: [{ _tag: "update", taskId: first!.taskId, title: "Changed" }] },
  { name: "cancelled dependency", edits: [{ _tag: "cancel", taskId: first!.taskId }] },
  { name: "cycle", edits: [{ _tag: "update", taskId: third!.taskId, dependsOn: [third!.taskId] }] },
  { name: "rejection limit", edits: split, held: "limit" },
  {
    name: "restore at the limit",
    edits: [{ _tag: "restore", taskId: first!.taskId }],
    held: "restore-limit",
  },
  { name: "scope change", edits: split, held: "scope" },
  { name: "user control", edits: split, held: "control" },
  { name: "halt", edits: split, held: "halt" },
  { name: "M2 approval", edits: split, held: "legacy" },
];
it.effect.each(editCases)(
  "validates revisions against approved limits and control - $name",
  ({ edits, held, expected }) =>
    Effect.gen(function* () {
      const store = yield* ready;
      yield* store.reserveLaunch(scope, 2, queued);
      if (held === "control")
        yield* store.commitCommand(command(3, { _tag: "takeControl", attempt: ref }), actor);
      if (held === "halt")
        yield* store.commitCommand(command(3, { _tag: "halt", planVersion: 1 }), actor);
      const limited = held === "limit" || held === "restore-limit";
      if (limited) {
        yield* store.recordAttempt(scope, 3, done);
        yield* store.commitCommand(
          command(4, { _tag: "review", review: { result, verdict: "changes-requested" } }),
          actor,
        );
      }
      const session = (yield* store.getSession(scope))!;
      const current = limited
        ? {
            ...plan,
            limits: { ...plan.limits, correctionCycles: 0 },
            tasks:
              held === "restore-limit"
                ? plan.tasks.map((task) => ({ ...task, cancelled: true as const }))
                : plan.tasks,
          }
        : plan;
      const next = applyEdits(current, edits, 2);
      const projected = isTeamleadError(next)
        ? next
        : projectCommand(
            session,
            command(session.revision, { _tag: "revise", edits }),
            held === "scope" ? { ...next, maxParallelism: 2 } : next,
            { kind: "agent", id: scope.leadThreadId },
            held === "legacy" ? legacyPlan : current,
          );
      if (!expected) {
        assert.instanceOf(projected, TeamleadError);
        if (limited) assert.include((projected as TeamleadError).message, "limit reached");
        if (held === "control" || held === "halt")
          assert.equal(
            (projected as TeamleadError).message,
            held === "control" ? "Release worker control first." : "Resume the team first.",
          );
      } else {
        if (isTeamleadError(projected) || isTeamleadError(next))
          return assert.fail("Expected a valid proposal.");
        assert.equal(projected.startApproval?.planVersion, 1);
        assert.equal(projected.proposedPlanVersion, 2);
        const approved = projectCommand(
          projected,
          command(projected.revision, {
            _tag: "approveAndStart",
            planVersion: 2,
            confirmedBaseSha: baseSha,
          }),
          next,
          actor,
          current,
        );
        if (isTeamleadError(approved)) return assert.fail(approved.message);
        assert.equal(approved.startApproval?.planVersion, 2);
        assert.deepEqual(
          approved.tasks.map((t) => t.taskId),
          expected,
        );
        assert.deepEqual(
          approved.tasks.find((t) => t.taskId === first!.taskId)?.currentAttempt,
          queued,
        );
      }
    }).pipe(Effect.provide(memory)),
);

it.effect("names in its snapshot the tasks whose decision the lead has not received", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    yield* store.reserveLaunch(scope, 2, queued);
    yield* store.recordAttempt(scope, 3, running);
    yield* store.recordAttempt(scope, 4, done);
    assert.deepEqual((yield* store.snapshot(scope)).owed, [TeamleadTaskId.make("first")]);
    // The lead's own verdict needs no message, and the same verdict again records nothing.
    const lead = { kind: "agent", id: scope.leadThreadId } as const;
    const rejection = { _tag: "review", review: { result, verdict: "changes-requested" } } as const;
    yield* store.commitCommand(command(5, rejection), lead);
    assert.deepEqual((yield* store.snapshot(scope)).owed, []);
    const again = { ...command(6, rejection), commandId: CommandId.make("again") };
    assert.equal((yield* store.commitCommand(again, lead)).revision, 6);
    assert.lengthOf((yield* store.history({ scope, limit: 50 })).entries, 6);
    // A person's rejection of the same commit after an approval is a new decision.
    const approval = { _tag: "review", review: { result, verdict: "approved" } } as const;
    yield* store.commitCommand(command(6, approval), actor);
    yield* store.commitCommand(command(7, rejection), actor);
    assert.deepEqual((yield* store.snapshot(scope)).owed, [TeamleadTaskId.make("first")]);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "holds every started attempt to the prerequisites its task requires now, across dependency edits and corrections",
  () =>
    Effect.gen(function* () {
      const store = yield* ready;
      const lead = { kind: "agent", id: scope.leadThreadId } as const;
      const task = (taskId: string) =>
        Effect.map(store.getSession(scope), (s) => s!.tasks.find((t) => t.taskId === taskId)!);
      const review = (
        revision: number,
        reviewed: typeof result,
        verdict: "approved" | "changes-requested",
      ) =>
        store.commitCommand(
          command(revision, {
            _tag: "review",
            review: {
              result: reviewed,
              verdict,
              ...(verdict !== "approved" && { summary: "Fix it." }),
            },
          }),
          actor,
        );
      const dependsOn = (revision: number, taskId: string, ids: string[]) =>
        store.commitCommand(
          command(revision, {
            _tag: "revise",
            edits: [
              {
                _tag: "update",
                taskId: TeamleadTaskId.make(taskId),
                dependsOn: ids.map((id) => TeamleadTaskId.make(id)),
              },
            ],
          }),
          lead,
        );
      const finish = (revision: number, attempt: TeamleadAttempt, sha: string) =>
        store.recordAttempt(scope, revision, {
          ...attempt,
          child: { ...child, threadId: ThreadId.make(`child-${attempt.attemptId}`) },
          childRunId: RunId.make(`run-${attempt.attemptId}`),
          status: "completed",
          workState: "result_available",
          actualBaseSha: attempt.baseSha!,
          resultSha: sha,
        });
      const start = (taskId: string, attemptId: string, planVersion: number) => ({
        ...queued,
        planVersion,
        taskId: TeamleadTaskId.make(taskId),
        attemptId: TeamleadAttemptId.make(attemptId),
        delegationId: NodeId.make(attemptId),
      });
      yield* store.reserveLaunch(scope, 2, queued);
      yield* store.recordAttempt(scope, 3, done);
      yield* review(4, result, "approved");
      yield* store.commitCommand(command(5, { _tag: "accept", result }), actor);

      // Adding the first dependency makes a result built without it stale.
      const independent = start("third", "third-1", 1);
      yield* store.reserveLaunch(scope, 6, independent);
      yield* finish(7, independent, "3".repeat(40));
      const thirdResult = {
        ...ref,
        taskId: independent.taskId,
        attemptId: independent.attemptId,
        resultSha: "3".repeat(40),
      };
      yield* review(8, thirdResult, "changes-requested");
      yield* dependsOn(9, "third", ["first"]);
      yield* store.commitCommand(
        command(10, { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: baseSha }),
        actor,
      );
      assert.isTrue((yield* task("third")).inputsChanged);
      assert.deepInclude(yield* review(11, thirdResult, "approved").pipe(Effect.flip), {
        code: "stale-result",
      });
      yield* store.commitCommand(
        command(11, {
          _tag: "retry",
          attempt: { planVersion: 1, taskId: independent.taskId, attemptId: independent.attemptId },
        }),
        lead,
      );
      const restarted = (yield* task("third")).correction;
      assert.equal(restarted?.findings, "Fix it.");
      assert.notProperty(restarted, "resultSha");
      assert.notProperty(restarted, "branch");

      // A correction recorded while its prerequisites were current cannot continue from the
      // rejected commit once its dependencies are removed.
      const inputs = { results: [result], planBaseSha: baseSha, digest: "d".repeat(64) };
      const dependent = { ...start("second", "second-1", 2), baseSha: "c".repeat(40), inputs };
      yield* store.reserveLaunch(scope, 12, dependent);
      yield* finish(13, dependent, "4".repeat(40));
      const secondResult = {
        planVersion: 2,
        taskId: dependent.taskId,
        attemptId: dependent.attemptId,
        resultSha: "4".repeat(40),
      };
      yield* review(14, secondResult, "changes-requested");
      yield* store.commitCommand(
        command(15, {
          _tag: "retry",
          attempt: { planVersion: 2, taskId: dependent.taskId, attemptId: dependent.attemptId },
        }),
        lead,
      );
      const continued = (yield* task("second")).correction!;
      assert.deepInclude(continued, { resultSha: "4".repeat(40), inputs: [result] });
      yield* dependsOn(16, "second", []);
      yield* store.commitCommand(
        command(17, { _tag: "approveAndStart", planVersion: 3, confirmedBaseSha: baseSha }),
        actor,
      );
      const retried = start("second", "second-2", 3);
      const refused = yield* store
        .reserveLaunch(scope, 18, { ...retried, correction: continued })
        .pipe(Effect.flip);
      assert.include(refused.message, "does not match the approved task");
      const { resultSha: _sha, inputs: _inputs, ...fresh } = continued;
      yield* store.reserveLaunch(scope, 18, { ...retried, correction: fresh });
      assert.deepEqual((yield* task("second")).currentAttempt?.correction, fresh);
    }).pipe(Effect.provide(memory)),
);

it.effect("withdraws a settled approval once the result's prerequisites change", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    const policy = {
      providerInstanceId: ProviderInstanceId.make("claude"),
      model: "model",
      autoAccept: true,
    };
    const inputs = { results: [result], planBaseSha: baseSha, digest: "d".repeat(64) };
    const built = {
      ...ref,
      taskId: TeamleadTaskId.make("second"),
      attemptId: TeamleadAttemptId.make("next"),
      resultSha: "f".repeat(40),
    };
    const reviewer = {
      ...done,
      taskId: built.taskId,
      attemptId: TeamleadAttemptId.make("review"),
      verdict: { verdict: "approved", resultSha: built.resultSha, summary: "Good." },
    };
    const session = (yield* store.getSession(scope))!;
    const second: (typeof session.tasks)[number] = {
      ...session.tasks[1]!,
      currentAttempt: { ...done, ...built, inputs, baseSha: "c".repeat(40) },
      review: { result: built, verdict: "approved" },
      reviewGate: {
        policy,
        status: "settled",
        independence: "cross-provider",
        reviewer: reviewer as TeamleadAttempt,
      },
      acceptedResult: built,
    };
    const settled = settleInputs(
      { ...session, tasks: [session.tasks[0]!, second, session.tasks[2]!] },
      plan,
    );
    const task = settled.tasks[1]!;
    assert.isTrue(task.inputsChanged);
    assert.isNull(task.acceptedResult);
    assert.isNull(task.review);
    assert.deepInclude(task.reviewGate, { status: "blocked", reasonCode: "prerequisites" });
    assert.equal(task.reviewGate?.reviewer?.verdict?.summary, "Good.");
  }).pipe(Effect.provide(memory)),
);

it.effect("rechecks a dependent held on incomplete history once the user asks", () =>
  Effect.gen(function* () {
    const store = yield* ready;
    const lead = { kind: "agent", id: scope.leadThreadId } as const;
    yield* store.reserveLaunch(scope, 2, queued);
    yield* store.recordAttempt(scope, 3, done);
    yield* store.commitCommand(
      command(4, { _tag: "review", review: { result, verdict: "approved" } }),
      actor,
    );
    yield* store.commitCommand(command(5, { _tag: "accept", result }), actor);
    const taskId = TeamleadTaskId.make("second");
    const held = {
      inputs: [result],
      planBaseSha: baseSha,
      inputTaskId: result.taskId,
      files: [],
      fileCount: 0,
    };
    yield* store.holdTask(scope, taskId, { ...held, reason: "conflict" });
    const recheck = (revision: number) => command(revision, { _tag: "recheckInputs", taskId });
    assert.include(
      (yield* store.commitCommand(recheck(7), actor).pipe(Effect.flip)).message,
      "incomplete history",
    );
    yield* store.holdTask(scope, taskId, { ...held, reason: "incomplete-history" });
    const session = (yield* store.getSession(scope))!;
    assert.isFalse(permits(recheck(session.revision).action, lead, scope));
    yield* store.commitCommand(recheck(session.revision), actor);
    assert.notProperty((yield* store.getSession(scope))!.tasks[1], "inputConflict");
  }).pipe(Effect.provide(memory)),
);
