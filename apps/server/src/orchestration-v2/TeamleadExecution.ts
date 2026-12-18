import * as Landing from "./TeamleadLanding.ts";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as NodeUtil from "node:util";
import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type ThreadId,
  type TeamleadActor,
  type TeamleadAttempt,
  TeamleadAttemptId,
  type TeamleadAttemptInputs,
  type TeamleadCommand,
  type TeamleadInputConflict,
  TeamleadError,
  type TeamleadStoredPlan,
  type TeamleadReceipt,
  type TeamleadResultRef,
  type TeamleadReviewGate,
  type TeamleadReviewTarget,
  type TeamleadSha,
  teamleadModelAllowed,
  type TeamleadTask,
  type TeamleadTaskId,
  type TeamleadScope,
  type TeamleadSession,
  type TeamleadTaskSpec,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Schema from "effect/Schema";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  active,
  accepted,
  controlError,
  applyEdits,
  authorityError,
  dependencyInputs,
  eligibleTask,
  inputsCurrent,
  launchConfirmed,
  occupied,
  permits,
  requiredBy,
  reviewing,
  reviewAssignment,
  reviewAssessment,
  restartOf,
  reviewTarget,
  userControlled,
} from "./TeamleadProjection.ts";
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
          Effect.andThen(Effect.fail(invalid("TeamLead storage unavailable."))),
        ),
    ),
  );

export type Prepared =
  | {
      readonly _tag: "prepared";
      readonly inputs: TeamleadAttemptInputs;
      readonly candidateSha: TeamleadSha;
    }
  | { readonly _tag: "conflict"; readonly conflict: TeamleadInputConflict };

export interface Workers {
  readonly environmentId: EnvironmentId;
  /** Builds a dependent's starting commit from its accepted prerequisite results, outside SQL. */
  readonly prepare: (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    task: TeamleadTaskSpec,
    results: readonly TeamleadResultRef[],
  ) => Operation<Prepared>;
  /** Fails with stale-result unless a dependent's result contains its starting commit. */
  readonly verifyResult: (scope: TeamleadScope, attempt: TeamleadAttempt) => Operation<void>;
  readonly resumeQueue: (threadId: ThreadId) => Operation<void>;
  readonly validate: (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    review?:
      | "admit"
      | "accept"
      | {
          task: TeamleadTaskSpec;
          policy: TeamleadReviewGate["policy"];
          attempt: TeamleadAttempt;
        },
    prior?: { plan: TeamleadStoredPlan; started: ReadonlySet<TeamleadTaskId> },
  ) => Operation<void>;
  readonly retire: (
    scope: TeamleadScope,
    previous: TeamleadAttempt,
    successorId: TeamleadAttemptId,
  ) => Operation<void>;
  readonly reconcile: (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    task: TeamleadTaskSpec,
    attempt: TeamleadAttempt,
    canLaunch: Operation<boolean>,
    cancelRequested?: boolean,
    review?: TeamleadReviewTarget & {
      requestedModel?: string | null;
      inputs?: readonly TeamleadResultRef[];
    },
    predecessors?: readonly TeamleadAttempt[],
    /** Read again once the checkout and setup are done, just before the agent starts. */
    canRelease?: Operation<boolean>,
  ) => Operation<TeamleadAttempt>;
}

export class WorkerRuntime extends Context.Service<WorkerRuntime, Workers>()(
  "t3/orchestration-v2/TeamleadExecution/WorkerRuntime",
) {}

export class TeamleadExecution extends Context.Service<
  TeamleadExecution,
  {
    readonly landing: Omit<
      Landing.TeamleadLanding["Service"],
      "observe" | "inspect" | "prepareLanding" | "resolveLandings"
    > & {
      /**
       * Lands an authorized local merge or cherry-pick and returns the destination's new tip. Its
       * final observation, claim and Git write hold the locks a halt, a control change, a
       * revocation and a withdrawal commit under, so each of them comes before or after it whole.
       */
      readonly land: (
        scope: TeamleadScope,
        target: Parameters<Landing.TeamleadLanding["Service"]["prepareLanding"]>[1],
      ) => Operation<TeamleadSha>;
    };
    readonly command: (
      command: TeamleadCommand,
      actor: TeamleadActor,
    ) => Operation<TeamleadReceipt>;
    readonly status: (scope: TeamleadScope) => Operation<TeamleadSession | null>;
    readonly recover: Operation<void>;
    readonly observe: (childThreadId: ThreadId) => Operation<void> | undefined;
    readonly reconcile: (scope: TeamleadScope) => Operation<void>;
  }
>()("t3/orchestration-v2/TeamleadExecution") {}

export const denied = (message: string) => new TeamleadError({ code: "forbidden", message });
const isTeamleadError = Schema.is(TeamleadError);
const invalid = (message: string) => new TeamleadError({ code: "invalid-transition", message });

const unshown = (observation: Extract<Landing.Observation, { _tag: "unavailable" }>) =>
  new TeamleadError({
    code: "invalid-transition",
    message: `${observation.reason} Check its worker and retry.`,
    reviewReason: "verification",
  });
const staleInputs = () =>
  new TeamleadError({
    code: "stale-result",
    message: "Its prerequisite results changed after this attempt started. Retry the task.",
  });

export const workerCommandId = (attemptId: TeamleadAttemptId) =>
  CommandId.make(`teamlead:${attemptId}`);

const reservedChildPrefix = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make("teamlead:"),
});
export const isReservedChild = (threadId: ThreadId) => threadId.startsWith(reservedChildPrefix);

export function teamleadControlTarget(thread: OrchestrationV2AppThread) {
  if (isReservedChild(thread.id) && thread.lineage.parentThreadId)
    return {
      leadId: thread.lineage.parentThreadId,
      workerId: thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined,
    };
  if (thread.teamleadRole === "lead") return { leadId: thread.id };
}

export const answeringLead = Context.Reference<TeamleadScope | undefined>(
  "t3/teamlead/answeringLead",
  {
    defaultValue: () => undefined,
  },
);

// Only server-created commands can carry this property. A wire command cannot opt into idle dispatch.
export const reservedWorker = Symbol("reserved Teamlead worker");

type Ready = Extract<Prepared, { _tag: "prepared" }> & { readonly restart: boolean };

const make = Effect.gen(function* () {
  const landing = yield* Landing.TeamleadLanding;
  const store = yield* TeamleadProjectionStore;
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const workers = yield* WorkerRuntime;
  const dispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const lock = yield* KeyedLock.make<ThreadId>();
  const owners = new Map<ThreadId, TeamleadScope>();
  const serverScope = yield* Effect.scope;
  const retrying = new Set<ThreadId>();

  const reserve = Effect.fn("TeamleadExecution.reserve")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    prepared?: ReadonlyMap<TeamleadTaskId, Ready | null>,
  ) {
    const session = yield* store.getSession(scope);
    if (
      !session ||
      session.halted ||
      session.planVersion !== plan.version ||
      session.startApproval?.planVersion !== plan.version ||
      session.startApproval.confirmedBaseSha !== plan.baseSha
    )
      return;
    const byId = new Map(session.tasks.map((task) => [task.taskId, task]));
    const eligible = eligibleTask(session);
    let slots = plan.maxParallelism - session.tasks.filter(occupied).length;
    let revision = session.revision;
    for (const task of plan.tasks) {
      if (slots <= 0) break;
      if (!eligible(task)) continue;
      let inputs: Ready | null | undefined;
      if (task.dependsOn.length) {
        const results = dependencyInputs(session, task);
        inputs = prepared?.get(task.taskId);
        // A dependent not considered for this pass keeps its place in plan order. Only one prepared
        // for these inputs takes a slot; a held one, or one that could not be prepared, waits
        // without it.
        if (inputs === undefined) break;
        if (!results || !inputs || !NodeUtil.isDeepStrictEqual(inputs.inputs.results, results))
          continue;
      }
      const key = [scope.environmentId, scope.leadThreadId, plan.version, task.taskId, revision]
        .map((value) => encodeURIComponent(value))
        .join(":");
      const attemptId = TeamleadAttemptId.make(
        Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(key))),
      );
      const pending = byId.get(task.taskId)?.correction;
      // Without dependencies, a rejected commit built on prerequisites is not continued.
      const restart = inputs ? inputs.restart : !!pending?.inputs;
      const correction = restart && pending ? restartOf(pending) : pending;
      revision = yield* store.reserveLaunch(scope, revision, {
        taskId: task.taskId,
        planVersion: plan.version,
        baseSha: inputs?.candidateSha ?? plan.baseSha,
        ...(inputs && { inputs: inputs.inputs }),
        ...(correction && { correction }),
        attemptId,
        delegationId: IdAllocator.derive.delegatedTaskNode({
          commandId: workerCommandId(attemptId),
        }),
        child: null,
        childRunId: null,
        providerInstanceId: task.worker.providerInstanceId,
        model: task.worker.model,
        control: "lead",
        status: "queued",
        workState: "working",
        hasPendingChildRuns: false,
        pendingApproval: null,
        questions: [],
      });
      slots--;
    }
  });

  // Preparation runs Git outside SQL. A conflict holds the dependent without taking a slot.
  const readyInputs = Effect.fn("TeamleadExecution.readyInputs")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    spec: TeamleadTaskSpec,
    results: readonly TeamleadResultRef[],
    correction: TeamleadTask["correction"],
  ) {
    // A correction continues on its rejected commit only while that commit's prerequisite
    // results are still the required ones and the commit still contains them.
    if (correction?.resultSha && NodeUtil.isDeepStrictEqual(correction.inputs, results)) {
      const prior = yield* store.getAttempt(scope, correction.from);
      if (
        prior?.inputs &&
        prior.baseSha &&
        prior.inputs.planBaseSha === plan.baseSha &&
        NodeUtil.isDeepStrictEqual(prior.inputs.results, results)
      ) {
        const kept = yield* workers
          .verifyResult(scope, { ...prior, resultSha: correction.resultSha })
          .pipe(Effect.result);
        if (kept._tag === "Success")
          return {
            _tag: "prepared",
            inputs: prior.inputs,
            candidateSha: prior.baseSha,
            restart: false,
          } as const;
        if (kept.failure.code !== "stale-result") return yield* kept.failure;
      }
    }
    const prepared = yield* workers.prepare(scope, plan, spec, results);
    return prepared._tag === "conflict"
      ? prepared
      : { ...prepared, restart: !!correction?.resultSha };
  });

  const schedule = Effect.fn("TeamleadExecution.schedule")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    unreadable: ReadonlySet<TeamleadTaskId> = new Set(),
  ) {
    let failure: TeamleadError | undefined;
    const prepared = new Map<TeamleadTaskId, Ready | null>();
    const session = yield* store.getSession(scope);
    if (session && !session.halted && session.planVersion === plan.version) {
      const eligible = eligibleTask(session);
      let slots = plan.maxParallelism - session.tasks.filter(occupied).length;
      for (const spec of plan.tasks) {
        if (slots <= 0) break;
        const results = dependencyInputs(session, spec);
        if (!eligible(spec) || !results) continue;
        // Other ready work proceeds without a dependent that cannot start now; it is retried with
        // the deferred pass.
        const skip = (error?: TeamleadError) => {
          if (error) failure ??= error;
          if (results.length) prepared.set(spec.taskId, null);
        };
        if (requiredBy(plan, spec.taskId).some((id) => unreadable.has(id))) {
          skip();
          continue;
        }
        if (results.length) {
          // A dependent is admitted only while its prerequisites are shown by their workers.
          const shown = yield* boundary(landing.observe(scope, plan, spec.taskId)).pipe(
            Effect.result,
          );
          if (shown._tag === "Failure") {
            skip(shown.failure);
            continue;
          }
          if (shown.success._tag === "unavailable") {
            skip(unshown(shown.success));
            continue;
          }
          const task = session.tasks.find((t) => t.taskId === spec.taskId);
          const ready = yield* boundary(
            readyInputs(scope, plan, spec, results, task?.correction),
          ).pipe(Effect.result);
          if (ready._tag === "Failure") {
            skip(ready.failure);
            continue;
          }
          if (ready.success._tag === "conflict") {
            const held = yield* boundary(
              store.holdTask(scope, spec.taskId, ready.success.conflict),
            ).pipe(Effect.result);
            if (held._tag === "Failure") failure ??= held.failure;
            prepared.set(spec.taskId, null);
            continue;
          }
          prepared.set(spec.taskId, ready.success);
        }
        slots--;
      }
    }
    yield* sql.withTransaction(reserve(scope, plan, prepared));
    return failure;
  });

  const refreshResult = Effect.fn("TeamleadExecution.refreshResult")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    task: TeamleadTaskSpec,
    attempt: TeamleadAttempt,
    attaching = false,
  ) {
    if (active(attempt) || attempt.status !== "completed") return;
    const observed = yield* workers
      .reconcile(scope, plan, task, attempt, Effect.succeed(false))
      .pipe(Effect.result);
    if (observed._tag === "Failure") {
      // A removed worktree cannot prove a dependency, but does not undo an acceptance.
      if (
        observed.failure.code === "not-found" &&
        observed.failure.reviewReason === "unverified-result"
      )
        return;
      return yield* observed.failure;
    }
    const next = observed.success;
    // A pre-policy result has no branch or driver in storage. Persist that enrichment in
    // reconciliation after the human command, without consuming its expected revision.
    if (
      attaching &&
      !attempt.resultIdentity &&
      next.resultIdentity &&
      NodeUtil.isDeepStrictEqual({ ...attempt, resultIdentity: next.resultIdentity }, next)
    )
      return next;
    if (NodeUtil.isDeepStrictEqual(next, attempt)) return next;
    const latest = yield* store.getSession(scope);
    const prior = latest?.tasks.find((t) => t.taskId === task.taskId)?.currentAttempt;
    if (
      !latest ||
      latest.planVersion !== plan.version ||
      prior?.attemptId !== attempt.attemptId ||
      prior.control !== attempt.control
    )
      return;
    yield* store.recordAttempt(scope, latest.revision, next);
    if (active(next) && next.child) owners.set(next.child.threadId, scope);
    return next;
  });

  // Records what the workers of the results a task requires now, and theirs in turn, show. A moved
  // result withdraws whatever was built on it. Deciding needs `evidence`, which also refuses a
  // result its worker cannot show.
  const refreshPrerequisites = Effect.fn("TeamleadExecution.refreshPrerequisites")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    taskId: TeamleadTaskId,
  ) {
    for (const id of requiredBy(plan, taskId)) {
      const spec = plan.tasks.find((t) => t.taskId === id);
      const task = (yield* store.getSession(scope))?.tasks.find((t) => t.taskId === id);
      // A task built on a result that is not accepted is already withdrawn.
      if (!spec || !task?.currentAttempt || userControlled(task) || !accepted(task)) continue;
      yield* refreshResult(scope, plan, spec, task.currentAttempt);
    }
    return (yield* store.getSession(scope))?.tasks.find((t) => t.taskId === taskId);
  });

  // The final observation behind a decision about a result. A refusal records what moved, which
  // withdraws whatever was built on it.
  const observed = Effect.fn("TeamleadExecution.observed")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    taskId: TeamleadTaskId,
    result?: TeamleadResultRef,
  ) {
    const shown = yield* landing.observe(scope, plan, taskId, result);
    if (shown._tag === "shown") return;
    const task = yield* refreshPrerequisites(scope, plan, taskId);
    return yield* task?.inputsChanged ? staleInputs() : unshown(shown);
  });

  // Landing re-observes the prerequisites first; it reports whether that changed TeamLead.
  const landingPrerequisites = Effect.fn("TeamleadExecution.landingPrerequisites")(
    function* (scope: TeamleadScope, taskId: TeamleadTaskId) {
      const session = yield* store.getSession(scope);
      const plan = session && (yield* store.getPlan({ scope, planVersion: session.planVersion }));
      if (!session || !plan) return false;
      yield* lock.withLock(scope.leadThreadId, refreshPrerequisites(scope, plan, taskId));
      return (yield* store.getSession(scope))?.revision !== session.revision;
    },
    (effect) =>
      boundary(effect).pipe(
        Effect.tapError(Effect.logWarning),
        Effect.mapError(
          () =>
            new TeamleadError({
              code: "landing-blocked",
              message: "Cannot verify the prerequisite results. Check their workers and retry.",
            }),
        ),
      ),
  );

  // The locks every TeamLead state change for the lead commits under: the lead's own and its
  // thread's dispatch lock, which halts, control changes and revocations take.
  const exclusive = <A, E>(scope: TeamleadScope, effect: Effect.Effect<A, E>) =>
    lock.withLock(scope.leadThreadId, dispatch.withLock(scope.leadThreadId, effect));
  // A local landing claimed without a recorded outcome is read from Git, never while one runs.
  // After a restart no push or pull request merge can still run, so those are recorded too.
  const resolveLandings = (scope: TeamleadScope, restarted?: boolean) =>
    exclusive(scope, landing.resolveLandings(scope, restarted));

  // A worker's provider has not started while its first run is missing, preparing, or queued by a
  // hold at release. TeamLead's record of the checkout can lag behind that run.
  const firstRun = (threadId: ThreadId | undefined) =>
    threadId === undefined
      ? Effect.undefined
      : sql<{ status: string }>`SELECT status FROM orchestration_v2_projection_runs
          WHERE thread_id=${threadId} AND ordinal=1`.pipe(Effect.map(([row]) => row?.status));

  const reconcileReviews = Effect.fn("TeamleadExecution.reconcileReviews")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    deferred: Map<TeamleadTaskId, TeamleadError>,
    exhausted: boolean,
    changedChild?: ThreadId,
  ) {
    const initial = yield* store.getSession(scope);
    if (!initial || initial.planVersion !== plan.version) return false;
    let advanced = false;
    for (const row of initial.tasks) {
      const gate = row.reviewGate;
      const implementation = row.currentAttempt;
      const spec = plan.tasks.find((t) => t.taskId === row.taskId);
      if (!gate || !implementation || spec?.worker.role !== "implementation") continue;
      if (deferred.has(row.taskId)) continue;
      const stopping = gate.status === "revoked" || gate.status === "blocked";
      if (!stopping && (spec.cancelled || initial.halted || userControlled(row))) continue;
      if (gate.status === "settled" || gate.status === "waived") {
        if (changedChild && implementation.child?.threadId === changedChild)
          yield* refreshResult(scope, plan, spec, implementation);
        continue;
      }
      if (
        gate.status === "running" &&
        changedChild &&
        gate.reviewer?.child &&
        gate.reviewer.child.threadId !== changedChild &&
        implementation.child?.threadId !== changedChild
      )
        continue;
      if (stopping && !reviewing(row)) continue;
      if (!stopping && (active(implementation) || implementation.status !== "completed")) continue;
      const save = Effect.fn("TeamleadExecution.saveReview")(function* (next: TeamleadReviewGate) {
        const current = yield* store.getSession(scope);
        const task = current?.tasks.find((t) => t.taskId === row.taskId);
        if (!current || task?.currentAttempt?.attemptId !== implementation.attemptId) return;
        if (!stopping && (current.halted || userControlled(task))) return;
        if (stopping && task.reviewGate?.reviewer?.control && next.reviewer)
          next = {
            ...next,
            reviewer: { ...next.reviewer, control: task.reviewGate.reviewer.control },
          };
        const revision = yield* store.recordGate(scope, current.revision, row.taskId, next);
        if (revision !== current.revision) advanced = true;
        return true;
      });
      const retry = (error: TeamleadError) => {
        if (exhausted || (error.code === "forbidden" && error.reviewReason !== "provider"))
          return false;
        deferred.set(row.taskId, error);
        return true;
      };
      const checked = stopping
        ? undefined
        : yield* boundary(refreshResult(scope, plan, spec, implementation)).pipe(Effect.result);
      const current = yield* store.getSession(scope);
      const latest = current?.tasks.find((t) => t.taskId === row.taskId);
      const attempt = latest?.currentAttempt;
      if (!current || attempt?.attemptId !== implementation.attemptId || !latest?.reviewGate)
        continue;
      if (!stopping && (current.halted || userControlled(latest))) continue;
      if (attempt.child && !stopping) owners.set(attempt.child.threadId, scope);
      if (!NodeUtil.isDeepStrictEqual(gate, latest.reviewGate)) {
        advanced = true;
        continue;
      }
      const target = stopping ? gate.target : reviewTarget(attempt);
      const allowed =
        stopping ||
        !plan.limits ||
        (teamleadModelAllowed(plan.limits.reviewers, gate.policy) &&
          gate.policy.autoAccept === plan.limits.autoAccept);
      if (checked?._tag === "Failure") {
        if (!retry(checked.failure))
          yield* save({ ...reviewAssignment(gate), status: "blocked", reasonCode: "verification" });
        continue;
      }
      if (
        !target ||
        (checked && checked.success?.resultSha !== target.resultSha) ||
        !allowed ||
        (!stopping && gate.target && !NodeUtil.isDeepStrictEqual(target, gate.target))
      ) {
        if (stopping) yield* save({ ...gate, stopFailed: true });
        else
          yield* save({
            ...reviewAssignment(gate),
            status: "blocked",
            reasonCode:
              !target || checked?.success?.resultSha !== target.resultSha
                ? "unverified-result"
                : !allowed
                  ? "provider"
                  : "result-changed",
          });
        continue;
      }
      // A reviewer that has not started never starts on a result whose prerequisites changed. One
      // that started finishes; its verdict stays as history and approves nothing.
      const first = stopping ? undefined : yield* firstRun(gate.reviewer?.child?.threadId);
      if (first === "queued" && latest.inputsChanged) {
        yield* save({ ...reviewAssignment(gate), status: "blocked", reasonCode: "prerequisites" });
        continue;
      }
      if (!gate.reviewer && current.tasks.filter(occupied).length >= plan.maxParallelism) continue;
      // A reviewer is admitted only for a result built on the current accepted prerequisites,
      // shown by their workers, and again on recovery until its checkout is done.
      if (!stopping && (first === undefined || first === "preparing")) {
        const refreshed = yield* boundary(
          Effect.zipWith(
            refreshPrerequisites(scope, plan, row.taskId),
            landing.observe(scope, plan, row.taskId),
            (task, prerequisites) => ({ task, prerequisites }),
          ),
        ).pipe(Effect.result);
        const unavailable =
          refreshed._tag === "Failure"
            ? refreshed.failure
            : refreshed.success.task?.inputsChanged ||
                refreshed.success.prerequisites._tag === "shown"
              ? undefined
              : unshown(refreshed.success.prerequisites);
        if (unavailable) {
          if (!retry(unavailable))
            yield* save({
              ...reviewAssignment(gate),
              status: "blocked",
              reasonCode: "verification",
            });
          continue;
        }
        if (refreshed._tag === "Failure") continue;
        if (refreshed.success.task?.inputsChanged) {
          yield* save({
            ...reviewAssignment(gate),
            status: "blocked",
            reasonCode: "prerequisites",
          });
          continue;
        }
        const contained = attempt.inputs
          ? yield* workers.verifyResult(scope, attempt).pipe(Effect.result)
          : undefined;
        if (contained?._tag === "Failure") {
          if (contained.failure.code === "stale-result" || !retry(contained.failure))
            yield* save({
              ...reviewAssignment(gate),
              status: "blocked",
              reasonCode: "prerequisites",
            });
          continue;
        }
      }
      const id =
        gate.reviewer?.attemptId ??
        TeamleadAttemptId.make(`review:${attempt.attemptId}:${current.revision}`);
      const commandId = workerCommandId(id);
      const reviewer: TeamleadAttempt = gate.reviewer ?? {
        taskId: row.taskId,
        planVersion: plan.version,
        baseSha: attempt.baseSha ?? plan.baseSha,
        attemptId: id,
        delegationId: IdAllocator.derive.delegatedTaskNode({ commandId }),
        child: null,
        childRunId: null,
        providerInstanceId: gate.policy.providerInstanceId,
        model: gate.policy.model,
        control: "lead",
        status: "queued",
        workState: "working",
        hasPendingChildRuns: false,
        pendingApproval: null,
        questions: [],
      };
      const running = { policy: gate.policy, target, reviewer, status: "running" as const };
      if (!gate.reviewer && !(yield* save(running))) continue;
      const child = IdAllocator.derive.delegatedTaskThread({ commandId });
      owners.set(child, scope);
      // Starting depends only on TeamLead's records. A hold queues a released run by itself.
      const assigned = (launching: boolean) =>
        boundary(
          store.getSession(scope).pipe(
            Effect.map((session) => {
              const task = session?.tasks.find((t) => t.taskId === row.taskId);
              return (
                !!task &&
                (!launching || (!session?.halted && !userControlled(task))) &&
                task.reviewGate?.status === "running" &&
                !task.inputsChanged &&
                task.reviewGate.reviewer?.attemptId === id &&
                !!task.currentAttempt &&
                NodeUtil.isDeepStrictEqual(reviewTarget(task.currentAttempt), target)
              );
            }),
          ),
        );
      const reviewSpec: TeamleadTaskSpec = {
        taskId: row.taskId,
        title: `Review ${row.taskId}`,
        brief: spec.brief,
        dependsOn: [],
        worker: {
          environmentId: scope.environmentId,
          role: "review",
          providerInstanceId: reviewer.providerInstanceId,
          model: gate.policy.model,
        },
      };
      const observed = yield* workers
        .reconcile(
          scope,
          plan,
          reviewSpec,
          reviewer,
          assigned(true),
          stopping,
          {
            ...target,
            requestedModel: attempt.model,
            ...(attempt.inputs && { inputs: attempt.inputs.results }),
          },
          undefined,
          assigned(false),
        )
        .pipe(Effect.result);
      if (observed._tag === "Failure") {
        if (retry(observed.failure)) continue;
        if (stopping) {
          yield* save({ ...gate, stopFailed: true });
          owners.delete(child);
        } else {
          yield* save({
            ...running,
            status: "blocked",
            reasonCode:
              observed.failure.reviewReason ??
              (observed.failure.code === "not-found" ? "identity" : "dispatch"),
          });
        }
        continue;
      }
      const next = observed.success;
      if (stopping) {
        if (active(next)) {
          if (retry(invalid("Reviewer stop is still pending."))) continue;
          yield* save({ ...gate, reviewer: next, stopFailed: true });
          owners.delete(child);
        } else yield* save({ ...gate, reviewer: next });
      } else if (
        active(next) &&
        !next.hasPendingChildRuns &&
        !next.pendingApproval &&
        !next.questions.some((q) => q.status === "pending")
      ) {
        yield* save({ ...running, reviewer: next });
      } else {
        const verified = yield* boundary(
          refreshResult(scope, plan, spec, attempt).pipe(
            Effect.tap(() => refreshPrerequisites(scope, plan, row.taskId)),
          ),
        ).pipe(Effect.result);
        if (verified._tag === "Failure" && retry(verified.failure)) continue;
        if (verified._tag === "Success" && verified.success?.resultSha !== target.resultSha) {
          const latest = (yield* store.getSession(scope))?.tasks.find(
            (task) => task.taskId === row.taskId,
          );
          if (latest?.reviewGate?.status === "running")
            yield* save({
              ...running,
              reviewer: next,
              status: "blocked",
              reasonCode: "unverified-result",
            });
          advanced = true;
          continue;
        }
        const stale = (yield* store.getSession(scope))?.tasks.find(
          (task) => task.taskId === row.taskId,
        )?.inputsChanged;
        let assessment =
          verified._tag === "Failure"
            ? ({ status: "blocked", reasonCode: "verification" } as const)
            : stale
              ? ({ status: "blocked", reasonCode: "prerequisites" } as const)
              : reviewAssessment(plan, attempt, target, next);
        if (assessment.status === "settled" && next.verdict?.verdict === "approved") {
          if (gate.policy.autoAccept) {
            const valid = yield* workers.validate(scope, plan, "accept").pipe(Effect.result);
            if (valid._tag === "Failure") {
              if (!retry(valid.failure))
                yield* save({
                  ...running,
                  reviewer: next,
                  status: "blocked",
                  reasonCode: "lead-unavailable",
                });
              continue;
            }
          }
          // The final observation: the result, every result it was built on and the reviewer's
          // run and checkout, read right before the approval, and with auto-accept the
          // acceptance, is recorded.
          const evidence = next.resultIdentity &&
            next.child && {
              threadId: next.child.threadId,
              runId: next.resultIdentity.runId,
              branch: next.resultIdentity.branch,
              providerInstanceId: next.providerInstanceId,
            };
          const shown = yield* boundary(
            landing.observe(
              scope,
              plan,
              row.taskId,
              target,
              evidence ? { branch: target.branch, reviewer: evidence } : undefined,
            ),
          ).pipe(Effect.result);
          const missing =
            shown._tag === "Failure"
              ? shown.failure
              : shown.success._tag === "unavailable"
                ? unshown(shown.success)
                : undefined;
          if (
            !evidence ||
            (shown._tag === "Success" &&
              shown.success._tag === "unavailable" &&
              shown.success.reviewer)
          )
            assessment = { status: "blocked", reasonCode: "review-checkout" } as const;
          else if (missing) {
            // Record a move first; it withdraws whatever was built on the moved result.
            const latest = yield* boundary(refreshPrerequisites(scope, plan, row.taskId)).pipe(
              Effect.result,
            );
            if (latest._tag === "Success" && latest.success?.inputsChanged)
              assessment = { status: "blocked", reasonCode: "prerequisites" } as const;
            else if (retry(missing)) continue;
            else assessment = { status: "blocked", reasonCode: "verification" } as const;
          }
        }
        yield* save({ ...running, reviewer: next, ...assessment });
      }
      if (!active(next)) owners.delete(child);
    }
    return advanced;
  });

  const predecessors = Effect.fn("TeamleadExecution.predecessors")(function* (
    scope: TeamleadScope,
    attempt: TeamleadAttempt,
  ) {
    const history: TeamleadAttempt[] = [];
    let from = attempt.correction?.from;
    while (from && history.length < 3) {
      const prior = yield* store.getAttempt(scope, from);
      if (!prior) return yield* invalid("Missing retry context.");
      history.push(prior);
      if (attempt.child || !attempt.correction?.resultSha) break;
      from = prior.correction?.from;
    }
    return history;
  });

  const reconcileUnlocked = Effect.fn("TeamleadExecution.reconcile")(function* (
    scope: TeamleadScope,
    changedChild?: ThreadId,
    exhausted = false,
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
    let failure: TeamleadError | undefined;
    // A takeover lets the user send follow-ups after the original delegation settled.
    // Recheck on release too, in case it reached us before the follow-up event.
    for (const { currentAttempt: attempt, reviewGate } of session.tasks) {
      if (!attempt?.child || attempt.status !== "completed" || active(attempt)) continue;
      const id = attempt.child.threadId;
      if (changedChild && id !== changedChild) continue;
      // After release a gate owns the implementation check, including when to defer it.
      if (attempt.control !== "user" && (reviewGate || !owners.has(id))) continue;
      const spec = plan.tasks.find((task) => task.taskId === attempt.taskId);
      if (!spec) continue;
      if (attempt.control === "user") owners.set(id, scope);
      const checked = yield* boundary(refreshResult(scope, plan, spec, attempt)).pipe(
        Effect.result,
      );
      if (checked._tag === "Failure") failure ??= checked.failure;
      else if (attempt.control === "lead" && checked.success) owners.delete(id);
    }
    // Records what the workers of signed-off results show, which withdraws whatever a move affects.
    // Work that requires a result whose worker could not be read waits for a later pass.
    const unreadable = new Set<TeamleadTaskId>();
    const refreshSignoffs = Effect.fn("TeamleadExecution.refreshSignoffs")(function* () {
      unreadable.clear();
      const current = yield* store.getSession(scope);
      if (current?.halted) return;
      for (const task of current?.tasks ?? []) {
        if (!task.currentAttempt || userControlled(task) || (!task.review && !task.acceptedResult))
          continue;
        const spec = plan.tasks.find((t) => t.taskId === task.taskId);
        if (!spec) continue;
        const checked = yield* boundary(refreshResult(scope, plan, spec, task.currentAttempt)).pipe(
          Effect.result,
        );
        if (checked._tag === "Failure") {
          unreadable.add(task.taskId);
          failure ??= checked.failure;
        }
      }
    });
    // Each pass schedules whatever is ready, whatever failed before it.
    const scheduleReady = Effect.gen(function* () {
      const scheduled = yield* schedule(scope, plan, unreadable);
      failure ??= scheduled;
    });
    if (!changedChild) {
      yield* refreshSignoffs();
      yield* scheduleReady;
    }
    const deferred = new Map<TeamleadTaskId, TeamleadError>();
    const seen = new Set<TeamleadAttemptId>();
    let reviewsChecked = false;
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
        if (!reviewsChecked && current.tasks.some((t) => t.reviewGate)) {
          reviewsChecked = true;
          if (yield* reconcileReviews(scope, plan, deferred, exhausted, changedChild)) {
            const after = yield* store.getSession(scope);
            reviewsChecked = !after?.tasks.some(
              (t) =>
                (t.reviewGate?.status === "pending" && t.currentAttempt?.status === "completed") ||
                (t.reviewGate?.status === "blocked" && reviewing(t)),
            );
            yield* refreshSignoffs();
            yield* scheduleReady;
            continue;
          }
        }
        failure ??= deferred.values().next().value;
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
      const permission = sql<{ cancel_requested: number; held: number }>`
        SELECT a.cancel_requested, s.halted OR a.user_controlled AS held
        FROM teamlead_attempts a JOIN teamlead_sessions s USING(environment_id, lead_id)
        WHERE a.environment_id=${scope.environmentId} AND a.lead_id=${scope.leadThreadId}
          AND a.attempt_id=${attempt.attemptId}
          AND a.active=1 AND a.is_current=1`.pipe(Effect.map((rows) => rows[0]));
      const pinnedCurrent = Effect.map(
        store.getSession(scope),
        (latest) => !!latest && inputsCurrent(latest, task, attempt),
      );
      const state = yield* permission;
      if (!state) continue;
      let cancelled = !!state.cancel_requested;
      if (!cancelled && state.held && !attempt.child) {
        // Dispatch can commit before the worker's identity reaches the TeamLead projection.
        const child = yield* sql`SELECT 1 FROM orchestration_v2_projection_subagents
          WHERE thread_id=${scope.leadThreadId} AND subagent_id=${attempt.delegationId}
            AND child_thread_id=${childId} AND origin='app_owned'`;
        if (!child.length) continue;
      }
      const pinned = !!task.dependsOn.length || !!attempt.inputs;
      const first =
        !cancelled && !state.held && pinned
          ? yield* firstRun(attempt.child ? childId : undefined)
          : "unchecked";
      if (first === "queued") {
        // Once TeamLead has recorded that its prerequisites changed, a run a hold queued at release
        // never starts.
        cancelled = !inputsCurrent(current, task, attempt);
      } else if (first === undefined || first === "preparing") {
        // A dependent is admitted to launch only while its prerequisites are shown by their
        // workers, and again on recovery until its checkout is done.
        if (requiredBy(plan, task.taskId).some((id) => unreadable.has(id))) continue;
        const shown = yield* boundary(landing.observe(scope, plan, task.taskId)).pipe(
          Effect.result,
        );
        if (shown._tag === "Failure") {
          failure ??= shown.failure;
          continue;
        }
        // Record what the workers show, which withdraws a result that moved.
        if (shown.success._tag === "unavailable") {
          const refreshed = yield* boundary(refreshPrerequisites(scope, plan, task.taskId)).pipe(
            Effect.result,
          );
          if (refreshed._tag === "Failure") {
            failure ??= refreshed.failure;
            continue;
          }
        }
        const latest = yield* store.getSession(scope);
        if (!latest) return;
        // A crash can leave a dispatched, preparing child behind a reservation with no child id.
        // A reservation pinned to anything but the required inputs must not start.
        cancelled = !inputsCurrent(latest, task, attempt);
        if (!cancelled && shown.success._tag === "unavailable") {
          failure ??= unshown(shown.success);
          continue;
        }
      }
      // Starting depends only on TeamLead's records. A hold queues a released run by itself.
      const canLaunch = boundary(
        permission.pipe(
          Effect.flatMap((row) =>
            !!row && !row.cancel_requested && !row.held ? pinnedCurrent : Effect.succeed(false),
          ),
        ),
      );
      const canRelease = boundary(
        permission.pipe(
          Effect.flatMap((row) =>
            !!row && !row.cancel_requested ? pinnedCurrent : Effect.succeed(false),
          ),
        ),
      );
      const history =
        attempt.correction && !launchConfirmed(attempt) ? yield* predecessors(scope, attempt) : [];
      const result = yield* workers
        .reconcile(
          scope,
          plan,
          task,
          attempt,
          canLaunch,
          cancelled,
          undefined,
          history,
          pinned ? canRelease : undefined,
        )
        .pipe(Effect.result);
      if (result._tag === "Failure") {
        // A missing checkout must not prevent recovery of its siblings.
        failure ??= result.failure;
        continue;
      }
      const next = result.success;
      // Until retirement is durable the reservation must stay active, even for an immediately settled run.
      const previous = history[0];
      if (previous?.child && !previous.supersededBy && launchConfirmed(next)) {
        const retired = yield* workers.retire(scope, previous, next.attemptId).pipe(Effect.result);
        if (retired._tag === "Failure") {
          failure ??= retired.failure;
          continue;
        }
        yield* store.supersede(scope, next);
      }
      if (NodeUtil.isDeepStrictEqual(attempt, next)) continue;
      if (!active(next) && changedChild) yield* refreshSignoffs();
      const keepWatching = yield* sql.withTransaction(
        Effect.gen(function* () {
          // Cancellation and question ownership can change while Git or a provider is running.
          const latest = yield* store.getSession(scope);
          const prior = latest?.tasks.find((t) => t.taskId === task.taskId)?.currentAttempt;
          if (!latest || !prior || prior.attemptId !== attempt.attemptId || !active(prior)) return;
          if (!cancelled && !active(next)) {
            const latestPermission = yield* permission;
            if (latestPermission?.cancel_requested) {
              seen.delete(attempt.attemptId);
              return;
            }
            if (!next.child && latestPermission?.held) return;
          }
          yield* store.recordAttempt(scope, latest.revision, {
            ...next,
            ...(prior.control && { control: prior.control }),
            questions: next.questions.map((q) => ({
              ...q,
              ownership:
                prior.questions.find((old) => old.requestId === q.requestId)?.ownership ??
                q.ownership,
            })),
          });
          return prior.control === "user" && next.status === "completed";
        }),
      );
      if (!active(next)) yield* scheduleReady;
      if (!active(next) && seen.has(attempt.attemptId)) {
        if (!keepWatching) owners.delete(childId);
        reviewsChecked = false;
      }
    }
  });
  const runPass = (scope: TeamleadScope, changedChild?: ThreadId, exhausted = false) =>
    lock.withLock(scope.leadThreadId, boundary(reconcileUnlocked(scope, changedChild, exhausted)));

  // A deferred dependency may be the last event for this lead. Re-read durable state on
  // each retry, never replay the command or hold the lead lock across the delay.
  const defer = Effect.fn("TeamleadExecution.defer")(function* (
    scope: TeamleadScope,
    error: TeamleadError,
  ) {
    const { leadThreadId } = scope;
    if (scope.environmentId !== workers.environmentId || retrying.has(leadThreadId)) return;
    retrying.add(leadThreadId);
    yield* Effect.gen(function* () {
      yield* Effect.logWarning("Teamlead reconciliation deferred", { leadThreadId, error });
      const delays = ["1 second", "4 seconds", "16 seconds"] as const;
      for (const [index, delay] of delays.entries()) {
        yield* Effect.sleep(delay);
        const result = yield* runPass(scope, undefined, index === delays.length - 1).pipe(
          Effect.result,
        );
        if (result._tag === "Success") return;
        error = result.failure;
      }
      yield* Effect.logError("Teamlead reconciliation retries exhausted", { leadThreadId, error });
    }).pipe(
      Effect.ensuring(Effect.sync(() => retrying.delete(leadThreadId))),
      Effect.forkIn(serverScope, { startImmediately: true }),
    );
  }, Effect.uninterruptible);

  const reconcile = (scope: TeamleadScope, changedChild?: ThreadId) =>
    runPass(scope, changedChild).pipe(Effect.tapError((error) => defer(scope, error)));
  const observe = (childThreadId: ThreadId) => {
    const scope = owners.get(childThreadId);
    return scope && reconcile(scope, childThreadId);
  };

  const command = Effect.fn("TeamleadExecution.command")(
    function* (input: TeamleadCommand, actor: TeamleadActor) {
      const { scope, action } = input;
      const lead = actor.kind === "agent" && actor.id === scope.leadThreadId;
      if (scope.environmentId !== workers.environmentId || !permits(action, actor, scope))
        return yield* denied("This actor cannot perform that TeamLead action.");
      const releases =
        action._tag === "resume" ||
        action._tag === "releaseControl" ||
        action._tag === "releaseQuestion";
      const schedules =
        action._tag === "approveAndStart" ||
        action._tag === "revise" ||
        action._tag === "retry" ||
        action._tag === "accept" ||
        action._tag === "acceptWithoutReview" ||
        action._tag === "cancel" ||
        action._tag === "attachReviewer" ||
        action._tag === "revokeReviewer" ||
        action._tag === "recheckInputs";
      const previous = yield* store.getReceipt(input, actor);
      if (previous) {
        if (schedules) yield* reconcile(scope).pipe(Effect.ignore);
        return previous;
      }
      const session = yield* store.getSession(scope);
      if ((session?.revision ?? 0) !== input.expectedRevision) {
        const raced = yield* store.getReceipt(input, actor);
        if (raced) return raced;
        return yield* new TeamleadError({
          code: "stale-revision",
          message: "Refresh the TeamLead plan.",
          currentRevision: session?.revision ?? 0,
        });
      }
      const blocked = controlError(session, action, actor);
      if (blocked) return yield* blocked;
      if (action._tag === "checkLanding") {
        yield* landingPrerequisites(scope, action.target.result.taskId);
        // An unreadable destination keeps its claim; the check refuses only for that task.
        yield* resolveLandings(scope).pipe(Effect.tapError(Effect.logWarning), Effect.ignore);
        return yield* landing.request(input, actor, action.target);
      }
      // The final observation behind a decision. It runs after the decision's locks are taken and
      // its slow work is done, and the decision is recorded right after it.
      let final: Effect.Effect<void, TeamleadError> | undefined;
      if (action._tag === "authorizeLanding") {
        if (yield* landingPrerequisites(scope, action.target.result.taskId))
          return yield* new TeamleadError({
            code: "stale-revision",
            message: "Its prerequisite results changed. Refresh the TeamLead plan.",
            currentRevision: (yield* store.getSession(scope))?.revision ?? 0,
          });
        final = (yield* landing.inspect(scope, action.target, input.expectedRevision)).confirm;
      }
      const target =
        action._tag === "propose"
          ? action.plan
          : session &&
            (yield* store.getPlan({
              scope,
              planVersion:
                action._tag === "approveAndStart"
                  ? (session.proposedPlanVersion ?? session.planVersion)
                  : session.planVersion,
            }));
      if (!target) return yield* invalid("No proposed plan.");
      const deniedAction = authorityError(action, actor, session, target);
      if (deniedAction) return yield* deniedAction;
      const plan =
        action._tag === "revise"
          ? applyEdits(target, action.edits, (yield* store.latestVersion(scope)) + 1)
          : target;
      if (isTeamleadError(plan)) return yield* plan;
      if (
        action._tag === "approveAndStart" &&
        ((session?.startApproval && plan.version <= session.planVersion) ||
          action.planVersion !== plan.version ||
          action.confirmedBaseSha !== plan.baseSha)
      ) {
        return yield* invalid("Approve the current proposal and its exact base once.");
      }
      if (
        plan.tasks.some(
          (t) =>
            t.worker.environmentId !== scope.environmentId ||
            (t.worker.role !== "implementation" && t.worker.role !== "review"),
        )
      )
        return yield* denied("Only local implementation and review workers are supported.");
      if (
        action._tag === "accept" &&
        lead &&
        session?.tasks.find((t) => t.taskId === action.result.taskId)?.reviewGate
      )
        return yield* denied("Reviewer policy requires explicit human acceptance.");
      if (
        action._tag === "review" ||
        action._tag === "accept" ||
        action._tag === "acceptWithoutReview" ||
        action._tag === "attachReviewer"
      ) {
        const ref = action._tag === "review" ? action.review.result : action.result;
        const spec = plan.tasks.find((t) => t.taskId === ref.taskId);
        const attempt = session?.tasks.find((t) => t.taskId === ref.taskId)?.currentAttempt;
        if (spec && attempt && attempt.attemptId === ref.attemptId) {
          const signoff = action._tag !== "review" || action.review.verdict === "approved";
          const [verified, task] = yield* lock.withLock(
            scope.leadThreadId,
            Effect.all([
              refreshResult(scope, plan, spec, attempt, action._tag === "attachReviewer"),
              signoff ? refreshPrerequisites(scope, plan, spec.taskId) : Effect.undefined,
            ]),
          );
          // A success receipt is never committed for a result built on superseded prerequisites.
          if (signoff && task?.inputsChanged) return yield* staleInputs();
          const latest = (yield* store.getSession(scope))?.tasks.find(
            (t) => t.taskId === ref.taskId,
          )?.currentAttempt;
          if (
            verified?.resultSha !== ref.resultSha ||
            !latest ||
            active(latest) ||
            latest.resultSha !== ref.resultSha
          )
            return yield* new TeamleadError({
              code: "stale-result",
              message: "Refresh the worker result and review the current commit.",
            });
          // Approving or accepting a dependent's result requires it to contain its prerequisites.
          if (latest.inputs && signoff) yield* workers.verifyResult(scope, latest);
          if (action._tag === "attachReviewer")
            yield* workers.validate(scope, plan, {
              task: spec,
              policy: action.policy,
              attempt: verified,
            });
          if (signoff) final = boundary(observed(scope, plan, spec.taskId, ref));
        }
      }
      if (
        action._tag === "propose" ||
        action._tag === "approveAndStart" ||
        action._tag === "revise"
      ) {
        const prior = session?.startApproval
          ? action._tag === "revise"
            ? target
            : yield* store.getPlan(session)
          : undefined;
        yield* workers.validate(
          scope,
          plan,
          "admit",
          prior && session
            ? {
                plan: prior,
                started: new Set(
                  session.tasks.filter((t) => t.currentAttempt).map((t) => t.taskId),
                ),
              }
            : undefined,
        );
      }
      if (action._tag === "accept")
        yield* workers.validate(
          scope,
          plan,
          session?.tasks.find((t) => t.taskId === action.result.taskId)?.reviewGate
            ? "accept"
            : undefined,
        );
      let commit = sql.withTransaction(
        Effect.gen(function* () {
          if (action._tag === "reserveQuestion" || action._tag === "releaseQuestion") {
            const q = action.question;
            const rows = yield* sql`SELECT 1 FROM orchestration_v2_projection_runtime_requests r
              JOIN orchestration_v2_projection_nodes n ON n.node_id=r.node_id AND n.thread_id=r.thread_id
              WHERE r.thread_id=${q.child.threadId} AND r.runtime_request_id=${q.requestId} AND n.run_id=${q.runId}
              AND r.status='pending' AND r.kind='user_input'`;
            if (!rows.length) return yield* invalid("Question is no longer pending.");
          }
          const accepted = yield* store.commitCommand(input, actor);
          if (action._tag === "approveAndStart") yield* reserve(scope, plan);
          return accepted;
        }),
      );
      if (final) commit = Effect.andThen(final, commit);
      // The orchestrator takes the parent before the child. Control changes use the
      // same locks so a wake or a prepared run cannot pass a check and then race a hold.
      if (
        action._tag === "halt" ||
        action._tag === "resume" ||
        action._tag === "takeControl" ||
        action._tag === "releaseControl"
      ) {
        for (const task of session?.tasks ?? []) {
          if ("attempt" in action && action.attempt.taskId !== task.taskId) continue;
          for (const attempt of [task.currentAttempt, task.reviewGate?.reviewer]) {
            if (!attempt) continue;
            const id = IdAllocator.derive.delegatedTaskThread({
              commandId: workerCommandId(attempt.attemptId),
            });
            commit = dispatch.withLock(id, commit);
          }
        }
      }
      commit = dispatch.withLock(scope.leadThreadId, commit);
      const changesAssignment =
        action._tag === "acceptWithoutReview" ||
        action._tag === "revokeReviewer" ||
        action._tag === "attachReviewer" ||
        action._tag === "retry" ||
        action._tag === "revise" ||
        action._tag === "propose";
      // A decision waits for every lock before its final observation, never after it.
      const receipt = yield* changesAssignment || final
        ? lock.withLock(scope.leadThreadId, commit)
        : commit;
      if (action._tag === "takeControl" || action._tag === "retry") {
        const attempt = session?.tasks.find(
          (t) => t.taskId === action.attempt.taskId,
        )?.currentAttempt;
        if (attempt?.child && attempt.attemptId === action.attempt.attemptId) {
          if (action._tag === "retry") owners.delete(attempt.child.threadId);
          else if (attempt.status === "completed") owners.set(attempt.child.threadId, scope);
        }
      }
      if (schedules || action._tag === "resume" || action._tag === "releaseControl")
        yield* reconcile(scope).pipe(Effect.ignore);
      if (releases) {
        const latest = yield* store.getSession(scope);
        if (latest && !latest.halted) {
          for (const task of latest.tasks) {
            if (
              action._tag === "releaseQuestion" ||
              (action._tag === "releaseControl" && action.attempt.taskId !== task.taskId)
            )
              continue;
            const reviewer =
              task.reviewGate?.status === "running" ? task.reviewGate.reviewer : undefined;
            for (const attempt of [task.currentAttempt, reviewer]) {
              if (attempt?.child && attempt.control !== "user")
                yield* workers
                  .resumeQueue(attempt.child.threadId)
                  .pipe(Effect.tapError(Effect.logWarning), Effect.ignore);
            }
          }
          yield* workers
            .resumeQueue(scope.leadThreadId)
            .pipe(Effect.tapError(Effect.logWarning), Effect.ignore);
        }
      }
      return receipt;
    },
    (effect) => boundary(effect),
  );

  const recover = Effect.gen(function* () {
    yield* store.settle(workers.environmentId);
    const claimed = new Map(
      (yield* store.listPendingLandings(workers.environmentId)).map(({ scope }) => [
        scope.leadThreadId,
        scope,
      ]),
    );
    yield* Effect.forEach(
      claimed.values(),
      (scope) =>
        resolveLandings(scope, true).pipe(Effect.tapError(Effect.logWarning), Effect.ignore),
      { discard: true },
    );
    const rows = yield* store.listActive(workers.environmentId);
    const scopes = new Map(rows.map((row) => [row.scope.leadThreadId, row.scope]));
    const controlled = yield* sql<{
      lead_id: ThreadId;
    }>`SELECT DISTINCT lead_id FROM teamlead_attempts
      WHERE environment_id=${workers.environmentId} AND is_current=1 AND active=0 AND user_controlled=1`;
    for (const { lead_id: leadThreadId } of controlled)
      scopes.set(leadThreadId, { environmentId: workers.environmentId, leadThreadId });
    for (const scope of yield* store.listLaunchable(workers.environmentId))
      scopes.set(scope.leadThreadId, scope);
    yield* Effect.forEach(scopes.values(), (scope) => reconcile(scope).pipe(Effect.ignore), {
      discard: true,
    });
  });
  const status = Effect.fn("TeamleadExecution.status")(function* (scope: TeamleadScope) {
    if (scope.environmentId !== workers.environmentId) return yield* denied("Wrong environment.");
    return yield* boundary(store.getSession(scope));
  });
  return TeamleadExecution.of({
    landing: {
      ...landing,
      verify: (scope, target, authorizeAtRevision) =>
        landingPrerequisites(scope, target.result.taskId).pipe(
          Effect.andThen(landing.verify(scope, target, authorizeAtRevision)),
        ),
      land: (scope, target) =>
        landingPrerequisites(scope, target.result.taskId).pipe(
          Effect.andThen(landing.prepareLanding(scope, target)),
          Effect.flatMap(({ land }) =>
            exclusive(
              scope,
              landing
                .resolveLandings(scope)
                .pipe(Effect.tapError(Effect.logWarning), Effect.ignore, Effect.andThen(land)),
            ),
          ),
        ),
    },
    status,
    command,
    recover: boundary(recover),
    reconcile,
    observe,
  });
});

/** Execution over a provided landing service, which reads the prerequisite evidence. */
export const layerWithoutLanding = Layer.effect(TeamleadExecution, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layer = layerWithoutLanding.pipe(Layer.provide(Landing.layer));
