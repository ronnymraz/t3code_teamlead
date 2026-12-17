import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as NodeUtil from "node:util";
import {
  CommandId,
  type EnvironmentId,
  type ThreadId,
  type TeamleadActor,
  type TeamleadAttempt,
  TeamleadAttemptId,
  type TeamleadCommand,
  TeamleadError,
  type TeamleadPlan,
  type TeamleadReceipt,
  type TeamleadScope,
  type TeamleadTaskSpec,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Schema from "effect/Schema";
import { active } from "./TeamleadProjection.ts";
import { TeamleadProjectionStore } from "./TeamleadProjectionStore.ts";

type Operation<A> = Effect.Effect<A, TeamleadError>;

const boundary = <A>(
  op: Effect.Effect<A, TeamleadError | SqlError.SqlError | Schema.SchemaError>,
): Operation<A> =>
  op.pipe(
    Effect.catchIf(
      (e) => e._tag !== "TeamleadError",
      (e) =>
        Effect.logError(e).pipe(
          Effect.andThen(Effect.fail(invalid("Teamlead storage unavailable."))),
        ),
    ),
  );

export interface Workers {
  readonly environmentId: EnvironmentId;
  readonly validate: (scope: TeamleadScope, plan: TeamleadPlan) => Operation<void>;
  readonly reconcile: (
    scope: TeamleadScope,
    plan: TeamleadPlan,
    task: TeamleadTaskSpec,
    attempt: TeamleadAttempt,
    canLaunch: Operation<boolean>,
  ) => Operation<TeamleadAttempt>;
}

export class WorkerRuntime extends Context.Service<WorkerRuntime, Workers>()(
  "t3/orchestration-v2/TeamleadExecution/WorkerRuntime",
) {}

export class TeamleadExecution extends Context.Service<
  TeamleadExecution,
  {
    readonly command: (
      command: TeamleadCommand,
      actor: TeamleadActor,
    ) => Operation<TeamleadReceipt>;
    readonly recover: Operation<void>;
    readonly observe: (childThreadId: ThreadId) => Operation<void> | undefined;
    readonly reconcile: (scope: TeamleadScope) => Operation<void>;
  }
>()("t3/orchestration-v2/TeamleadExecution") {}

export const denied = (message: string) => new TeamleadError({ code: "forbidden", message });
const invalid = (message: string) => new TeamleadError({ code: "invalid-transition", message });

export const workerCommandId = (attemptId: TeamleadAttemptId) =>
  CommandId.make(`teamlead:${attemptId}`);

const reservedChildPrefix = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make("teamlead:"),
});
export const isReservedChild = (threadId: ThreadId) => threadId.startsWith(reservedChildPrefix);

// Only server-created commands can carry this property. A wire command cannot opt into idle dispatch.
export const reservedWorker = Symbol("reserved Teamlead worker");

const make = Effect.gen(function* () {
  const store = yield* TeamleadProjectionStore;
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const workers = yield* WorkerRuntime;
  const lock = yield* KeyedLock.make<ThreadId>();
  const owners = new Map<ThreadId, TeamleadScope>();

  const reserve = Effect.fn("TeamleadExecution.reserve")(function* (
    scope: TeamleadScope,
    plan: TeamleadPlan,
  ) {
    const session = yield* store.getSession(scope);
    if (
      !session ||
      session.planVersion !== plan.version ||
      session.startApproval?.planVersion !== plan.version ||
      session.startApproval.confirmedBaseSha !== plan.baseSha
    )
      return;
    const byId = new Map(session.tasks.map((task) => [task.taskId, task]));
    let slots =
      plan.maxParallelism -
      session.tasks.filter((task) => task.currentAttempt && active(task.currentAttempt)).length;
    let revision = session.revision;
    for (const task of plan.tasks) {
      if (slots <= 0) break;
      if (
        byId.get(task.taskId)?.currentAttempt !== null ||
        !task.dependsOn.every((id) => {
          const dep = byId.get(id);
          const result = dep?.acceptedResult;
          const attempt = dep?.currentAttempt;
          return (
            result &&
            attempt &&
            !active(attempt) &&
            result.planVersion === plan.version &&
            result.taskId === id &&
            result.attemptId === attempt.attemptId &&
            result.resultSha === attempt.resultSha
          );
        })
      )
        continue;
      const key = [scope.environmentId, scope.leadThreadId, plan.version, task.taskId, revision]
        .map((value) => encodeURIComponent(value))
        .join(":");
      const attemptId = TeamleadAttemptId.make(
        Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(key))),
      );
      revision = yield* store.reserveLaunch(scope, revision, {
        taskId: task.taskId,
        planVersion: plan.version,
        attemptId,
        delegationId: IdAllocator.derive.delegatedTaskNode({
          commandId: workerCommandId(attemptId),
        }),
        child: null,
        childRunId: null,
        providerInstanceId: task.worker.providerInstanceId,
        model: task.worker.model,
        status: "queued",
        workState: "working",
        hasPendingChildRuns: false,
        pendingApproval: null,
        questions: [],
      });
      slots--;
    }
  });

  const reconcileUnlocked = Effect.fn("TeamleadExecution.reconcile")(function* (
    scope: TeamleadScope,
    changedChild?: ThreadId,
  ) {
    if (scope.environmentId !== workers.environmentId) return yield* denied("Wrong environment.");
    const session = yield* store.getSession(scope);
    if (!session?.startApproval) return;
    const plan = yield* store.getPlan({ scope, planVersion: session.planVersion });
    if (
      !plan ||
      plan.version !== session.startApproval.planVersion ||
      plan.baseSha !== session.startApproval.confirmedBaseSha
    )
      return;
    if (!changedChild) yield* sql.withTransaction(reserve(scope, plan));
    const seen = new Set<TeamleadAttemptId>();
    let failure: TeamleadError | undefined;
    while (true) {
      const current = yield* store.getSession(scope);
      if (!current || current.planVersion !== plan.version || !current.startApproval) return;
      const attempt = current.tasks
        .map((task) => task.currentAttempt)
        .find(
          (a) =>
            a &&
            active(a) &&
            !seen.has(a.attemptId) &&
            (!changedChild || !a.child || a.child.threadId === changedChild),
        );
      if (!attempt) {
        if (failure) return yield* failure;
        return;
      }
      seen.add(attempt.attemptId);
      const task = plan.tasks.find((t) => t.taskId === attempt.taskId);
      if (!task || task.worker.environmentId !== scope.environmentId)
        return yield* invalid("Unknown reserved worker.");
      const childId = IdAllocator.derive.delegatedTaskThread({
        commandId: workerCommandId(attempt.attemptId),
      });
      owners.set(childId, scope);
      const canLaunch = boundary(
        store
          .listActive(scope.environmentId)
          .pipe(
            Effect.map((rows) =>
              rows.some(
                (row) =>
                  row.scope.leadThreadId === scope.leadThreadId &&
                  row.attempt.attemptId === attempt.attemptId &&
                  !row.cancelRequested,
              ),
            ),
          ),
      );
      const result = yield* workers
        .reconcile(scope, plan, task, attempt, canLaunch)
        .pipe(Effect.result);
      if (result._tag === "Failure") {
        // A missing checkout must not prevent recovery of its siblings.
        failure ??= result.failure;
        continue;
      }
      const next = result.success;
      if (NodeUtil.isDeepStrictEqual(attempt, next)) continue;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          // Cancellation and question ownership can change while Git or a provider is running.
          const latest = yield* store.getSession(scope);
          const prior = latest?.tasks.find((t) => t.taskId === task.taskId)?.currentAttempt;
          if (!latest || !prior || prior.attemptId !== attempt.attemptId || !active(prior)) return;
          yield* store.recordAttempt(scope, latest.revision, {
            ...next,
            questions: prior.questions,
          });
          if (!active(next)) yield* reserve(scope, plan);
        }),
      );
      if (!active(next)) owners.delete(childId);
    }
  });
  const observe = (childThreadId: ThreadId) => {
    const scope = owners.get(childThreadId);
    return (
      scope && lock.withLock(scope.leadThreadId, boundary(reconcileUnlocked(scope, childThreadId)))
    );
  };
  const reconcile = (scope: TeamleadScope) =>
    lock.withLock(scope.leadThreadId, boundary(reconcileUnlocked(scope)));

  const command = Effect.fn("TeamleadExecution.command")(
    function* (input: TeamleadCommand, actor: TeamleadActor) {
      const { scope, action } = input;
      if (
        scope.environmentId !== workers.environmentId ||
        (action._tag === "propose"
          ? actor.kind !== "agent"
          : (action._tag !== "approveAndStart" && action._tag !== "retry") || actor.kind !== "user")
      ) {
        return yield* denied("Only a lead may propose and only a person may start workers.");
      }
      const previous = yield* store.getReceipt(input, actor);
      if (previous) {
        if (action._tag !== "propose") yield* reconcileUnlocked(scope);
        return previous;
      }
      const session = yield* store.getSession(scope);
      if ((session?.revision ?? 0) !== input.expectedRevision) {
        return yield* new TeamleadError({
          code: "stale-revision",
          message: "Refresh the Teamlead plan.",
          currentRevision: session?.revision ?? 0,
        });
      }
      const plan =
        action._tag === "propose"
          ? action.plan
          : session && (yield* store.getPlan({ scope, planVersion: session.planVersion }));
      if (!plan) return yield* invalid("No proposed plan.");
      if (
        action._tag === "approveAndStart" &&
        (session?.startApproval ||
          action.planVersion !== plan.version ||
          action.confirmedBaseSha !== plan.baseSha)
      ) {
        return yield* invalid("Approve the current proposal and its exact base once.");
      }
      if (
        action._tag === "propose" &&
        (plan.version <= (session?.planVersion ?? 0) ||
          session?.tasks.some((t) => t.currentAttempt && active(t.currentAttempt)))
      ) {
        return yield* invalid("Propose a newer plan after active workers settle.");
      }
      if (action._tag === "retry" && !session?.startApproval)
        return yield* invalid("No approved plan.");
      if (
        plan.tasks.some(
          (t) =>
            t.worker.environmentId !== scope.environmentId ||
            (t.worker.role !== "implementation" && t.worker.role !== "review"),
        )
      )
        return yield* denied("Only local implementation and review workers are supported.");
      yield* workers.validate(scope, plan);
      const receipt = yield* sql.withTransaction(
        Effect.gen(function* () {
          const accepted = yield* store.commitCommand(input, actor);
          if (action._tag !== "propose") yield* reserve(scope, plan);
          return accepted;
        }),
      );
      if (action._tag !== "propose") yield* reconcileUnlocked(scope);
      return receipt;
    },
    (effect, input) => lock.withLock(input.scope.leadThreadId, boundary(effect)),
  );

  const recover = Effect.gen(function* () {
    const rows = yield* store.listActive(workers.environmentId);
    const scopes = new Map(rows.map((row) => [row.scope.leadThreadId, row.scope]));
    for (const scope of yield* store.listLaunchable(workers.environmentId))
      scopes.set(scope.leadThreadId, scope);
    yield* Effect.forEach(
      scopes.values(),
      (scope) => reconcile(scope).pipe(Effect.tapError(Effect.logWarning), Effect.ignore),
      { discard: true },
    );
  });
  return TeamleadExecution.of({ command, recover: boundary(recover), reconcile, observe });
});

export const layer = Layer.effect(TeamleadExecution, make);
