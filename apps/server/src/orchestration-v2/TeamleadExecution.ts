import * as Landing from "./TeamleadLanding.ts";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as NodeUtil from "node:util";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  RuntimeRequestId,
  type RunId,
  type ThreadId,
  type TeamleadActor,
  type TeamleadAttempt,
  TeamleadAttemptId,
  type TeamleadCommand,
  TeamleadError,
  type TeamleadStoredPlan,
  type TeamleadReceipt,
  type TeamleadResultRef,
  type TeamleadReviewGate,
  type TeamleadReviewTarget,
  teamleadModelAllowed,
  type TeamleadTaskId,
  type TeamleadScope,
  type TeamleadSession,
  type TeamleadTaskSpec,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Schema from "effect/Schema";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { dropHeldAnswers } from "./TeamleadAnswers.ts";
import { liftStop, raiseEpochs } from "./TeamleadDeliveryFence.ts";
import {
  active,
  accepted,
  controlError,
  applyEdits,
  authorityError,
  eligibleTask,
  launchConfirmed,
  occupied,
  permits,
  reviewing,
  reviewAssignment,
  reviewAssessment,
  reviewTarget,
  userControlled,
} from "./TeamleadProjection.ts";
import { TeamleadProjectionStore } from "./TeamleadProjectionStore.ts";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";
import { cancelledBeforeStart, supersedesRestartSource } from "./RestartBackgroundNote.ts";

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

export interface Workers {
  readonly environmentId: EnvironmentId;
  /** A Stop of the lead holds admission until a person messages the lead. */
  readonly leadStopped: (scope: TeamleadScope) => Operation<boolean>;
  readonly resumeQueue: (threadId: ThreadId) => Operation<void>;
  /** Moves every TeamLead queue its control state allows, as a Release would. */
  readonly resumeQueues: Operation<void>;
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
    review?: TeamleadReviewTarget & { requestedModel?: string | null },
    predecessors?: readonly TeamleadAttempt[],
  ) => Operation<TeamleadAttempt>;
}

export class WorkerRuntime extends Context.Service<WorkerRuntime, Workers>()(
  "t3/orchestration-v2/TeamleadExecution/WorkerRuntime",
) {}

export class TeamleadExecution extends Context.Service<
  TeamleadExecution,
  {
    readonly landing: Landing.TeamleadLanding["Service"];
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

export const workerCommandId = (attemptId: TeamleadAttemptId) =>
  CommandId.make(`teamlead:${attemptId}`);

const reservedChildPrefix = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make("teamlead:"),
});
export const isReservedChild = (threadId: ThreadId) => threadId.startsWith(reservedChildPrefix);

type TeamleadThread = Pick<
  OrchestrationV2AppThread,
  "id" | "lineage" | "forkedFrom" | "teamleadRole"
>;

export function teamleadControlTarget(thread: TeamleadThread) {
  if (isReservedChild(thread.id) && thread.lineage.parentThreadId)
    return {
      leadId: thread.lineage.parentThreadId,
      workerId: thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined,
    };
  if (thread.teamleadRole === "lead") return { leadId: thread.id };
}

/**
 * The continuation of a cut turn, or a send a hold put back before the provider accepted it,
 * queued on a TeamLead thread. Once released, the queue decides it before the work queued with it.
 */
export const isTeamleadRestartWork = (thread: TeamleadThread, run: OrchestrationV2Run) =>
  run.status === "queued" &&
  teamleadControlTarget(thread) !== undefined &&
  (run.restartContinuationOfRunId !== undefined || run.heldBackAt !== undefined);

/**
 * Work that ran after a cut turn supersedes its continuation. A put-back send is superseded only
 * by work requested once it was put back: a person's message queued before it runs first without
 * replacing it.
 */
export function restartWorkSuperseded(
  runs: ReadonlyArray<OrchestrationV2Run>,
  work: OrchestrationV2Run,
): boolean {
  if (work.restartContinuationOfRunId !== undefined) {
    const source = runs.find((run) => run.id === work.restartContinuationOfRunId);
    return source === undefined || supersedesRestartSource(runs, source);
  }
  const heldBackAt = work.heldBackAt;
  return (
    heldBackAt !== undefined &&
    runs.some(
      (run) =>
        run.id !== work.id &&
        run.status !== "queued" &&
        !cancelledBeforeStart(run) &&
        !DateTime.isLessThan(run.requestedAt, heldBackAt),
    )
  );
}

type QueueMessage = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "notification" | "delegatedCompletion" | "scheduledTaskId"
>;

export const sentByPerson = (message: QueueMessage | undefined) =>
  message?.createdBy === "user" && message.scheduledTaskId === undefined;

/**
 * On a TeamLead thread, work a person did not send waits while a person's message is queued,
 * held or not. A buffered provider wake does not: it carries output the provider already produced.
 * The continuation of a cut turn waits only for a person's message sent after the cut.
 * `queuedBefore` counts only the person's messages queued before that time.
 */
export function waitsForPerson(
  projection: { readonly thread: TeamleadThread } & Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "messages"
  >,
  queuedBefore?: DateTime.Utc,
): (message: QueueMessage | undefined, restartContinuationOfRunId?: RunId) => boolean {
  const queuedByPerson =
    teamleadControlTarget(projection.thread) === undefined
      ? []
      : projection.runs.filter(
          (run) =>
            run.status === "queued" &&
            (queuedBefore === undefined || DateTime.isLessThan(run.requestedAt, queuedBefore)) &&
            sentByPerson(projection.messages.find((message) => message.id === run.userMessageId)),
        );
  return (message, restartContinuationOfRunId) => {
    if (
      queuedByPerson.length === 0 ||
      sentByPerson(message) ||
      (message !== undefined && isBufferedProviderNotification(message))
    )
      return false;
    if (restartContinuationOfRunId === undefined) return true;
    const cutAt = projection.runs.find((run) => run.id === restartContinuationOfRunId)?.completedAt;
    return (
      cutAt != null && queuedByPerson.some((run) => DateTime.isGreaterThan(run.requestedAt, cutAt))
    );
  };
}

/** Commands of the run updates that put a TeamLead turn start back behind a person's message. */
export const personFirstPutBack = "command:teamlead-person-first:";

/** Commands of the run updates that put back a TeamLead turn start a hold came after. */
export const fencedPutBack = "command:teamlead-fenced:";

/**
 * Whether TeamLead content may reach its provider now (`undefined` delivers). Every start, steer
 * and answer asks under the thread's dispatch lock just before the provider call; the points that
 * choose work ask too. Omit `order` where it is settled: an accepted steer or answer, a restart.
 */
export function teamleadDelivery(input: {
  readonly control: {
    readonly holds: (messageId: MessageId, message: QueueMessage) => boolean;
  };
  readonly thread: TeamleadThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: OrchestrationV2ThreadProjection["messages"];
  readonly message: QueueMessage & { readonly id: MessageId };
  /** Other content this delivery sends with `message`; each must pass the hold too. */
  readonly also?: ReadonlyArray<QueueMessage & { readonly id: MessageId }>;
  /** The run being started or taken from the queue. */
  readonly run?: OrchestrationV2Run;
  /** The cut run a send without a run yet continues. */
  readonly continues?: RunId;
  readonly order?: {
    /** A person's pick, or the resend of a start the provider never accepted. */
    readonly aheadOfQueue: boolean;
    /** When it was chosen; only a person's message queued before then goes first. */
    readonly chosenAt?: DateTime.Utc;
  };
}): "hold" | "retire" | "wait" | undefined {
  const { run, control } = input;
  if ([input.message, ...(input.also ?? [])].some((part) => control.holds(part.id, part)))
    return "hold";
  const others = run ? input.runs.filter((candidate) => candidate.id !== run.id) : input.runs;
  if (
    run &&
    (run.restartContinuationOfRunId !== undefined || run.heldBackAt !== undefined) &&
    restartWorkSuperseded(others, run)
  )
    return "retire";
  if (input.order === undefined || input.order.aheadOfQueue) return undefined;
  return waitsForPerson(
    { thread: input.thread, runs: others, messages: input.messages },
    input.order.chosenAt,
  )(input.message, run?.restartContinuationOfRunId ?? input.continues)
    ? "wait"
    : undefined;
}

/** The question an answer sent as `message` resolves on a TeamLead thread, when it is one. */
export const answerRequestId = (message: Pick<OrchestrationV2ConversationMessage, "id">) =>
  message.id.startsWith("async-answer:")
    ? RuntimeRequestId.make(message.id.slice("async-answer:".length))
    : undefined;

/** The question a lead's answer sent as `message` resolves, when it is one. */
export const leadAnswerRequestId = (
  threadId: ThreadId,
  message: Pick<OrchestrationV2ConversationMessage, "id" | "createdBy">,
) =>
  isReservedChild(threadId) && message.createdBy === "agent" ? answerRequestId(message) : undefined;

/** The worker's question a notice to its lead is about, when it is one. */
export const questionNotice = (
  leadId: ThreadId,
  message: Pick<OrchestrationV2ConversationMessage, "id" | "notification">,
) => {
  const prefix = `message:delegated-task-question:${leadId}:`;
  const source = message.notification?.source;
  return message.id.startsWith(prefix) &&
    source?.kind === "delegated_task" &&
    source.childThreadId !== undefined
    ? {
        threadId: source.childThreadId,
        requestId: RuntimeRequestId.make(message.id.slice(prefix.length)),
      }
    : undefined;
};

/** Why a lead's answer did not reach its worker, and when the lead may answer again. */
export const leadAnswerRefusal = (
  control:
    | {
        readonly halted: boolean;
        readonly heldWorker: boolean;
        readonly leadStopped?: boolean;
      }
    | undefined,
  verdict: "hold" | "retire" | "wait",
) =>
  verdict === "wait"
    ? "A person's message to this worker is queued and goes first, so the answer was not sent. Answer again when the worker is idle."
    : control?.halted
      ? "The team is halted, so the question stays open for the person in control. Answer again after Resume."
      : control?.heldWorker
        ? "A person took control of this worker, so the question stays open for them. Answer again after Release."
        : control?.leadStopped === true
          ? "The lead was stopped, so its answer was not sent. A person must message the lead first."
          : "A retry replaced this worker, so its question no longer takes the lead's answer.";

/** Why a lead's answer is refused while another answer to the same question is in flight. */
export const answerInFlightRefusal = (answer: { readonly author: "lead" | "person" }) =>
  answer.author === "person"
    ? "A person answered this question, so your answer was not sent."
    : "Another answer to this question is on its way to the worker.";

/** Why Send now or Steer refuses held work. */
export const heldRefusal = (control: {
  readonly halted: boolean;
  readonly heldWorker: boolean;
  readonly leadStopped?: boolean;
}) =>
  control.halted
    ? "Resume the team first."
    : control.heldWorker
      ? "Release worker control first."
      : control.leadStopped === true
        ? "The lead was stopped. Message the lead first."
        : "A retry replaced this worker, so its queued messages do not start.";

export const supersededRefusal = "Newer work replaced this message, so it does not start.";

/** Set while an agent's tool call dispatches a queue command, which is no person's choice. */
export const agentQueueRequest = Context.Reference<boolean>("t3/teamlead/agentQueueRequest", {
  defaultValue: () => false,
});

export const answeringLead = Context.Reference<TeamleadScope | undefined>(
  "t3/teamlead/answeringLead",
  {
    defaultValue: () => undefined,
  },
);

// Only server-created commands can carry this property. A wire command cannot opt into idle dispatch.
export const reservedWorker = Symbol("reserved Teamlead worker");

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
    verified?: ReadonlyMap<TeamleadTaskId, TeamleadResultRef>,
  ) {
    const session = yield* store.getSession(scope);
    if (
      !session ||
      session.halted ||
      (yield* workers.leadStopped(scope)) ||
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
      if (
        !eligible(task) ||
        !task.dependsOn.every((id) =>
          NodeUtil.isDeepStrictEqual(byId.get(id)?.acceptedResult, verified?.get(id)),
        )
      )
        continue;
      const key = [scope.environmentId, scope.leadThreadId, plan.version, task.taskId, revision]
        .map((value) => encodeURIComponent(value))
        .join(":");
      const attemptId = TeamleadAttemptId.make(
        Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(key))),
      );
      const correction = byId.get(task.taskId)?.correction;
      revision = yield* store.reserveLaunch(scope, revision, {
        taskId: task.taskId,
        planVersion: plan.version,
        baseSha: plan.baseSha,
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
      if (!gate.reviewer && current.tasks.filter(occupied).length >= plan.maxParallelism) continue;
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
      const canLaunch = boundary(
        store.getSession(scope).pipe(
          Effect.map((session) => {
            const task = session?.tasks.find((t) => t.taskId === row.taskId);
            return (
              !session?.halted &&
              task?.reviewGate?.status === "running" &&
              !userControlled(task) &&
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
        .reconcile(scope, plan, reviewSpec, reviewer, canLaunch, stopping, {
          ...target,
          requestedModel: attempt.model,
        })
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
        const verified = yield* boundary(refreshResult(scope, plan, spec, attempt)).pipe(
          Effect.result,
        );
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
        const assessment =
          verified._tag === "Failure"
            ? ({ status: "blocked", reasonCode: "verification" } as const)
            : reviewAssessment(plan, attempt, target, next);
        if (
          assessment.status === "settled" &&
          gate.policy.autoAccept &&
          next.verdict?.verdict === "approved"
        ) {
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
    // A stored acceptance is not proof that Git was readable during this pass.
    const verified = new Map<TeamleadTaskId, TeamleadResultRef>();
    const unavailable = new Set<TeamleadTaskId>();
    const refreshSignoffs = Effect.fn("TeamleadExecution.refreshSignoffs")(function* (
      dependencies?: TeamleadTaskSpec["dependsOn"],
    ) {
      const current = yield* store.getSession(scope);
      if (current?.halted) return;
      for (const task of current?.tasks ?? []) {
        if (
          !task.currentAttempt ||
          userControlled(task) ||
          unavailable.has(task.taskId) ||
          (dependencies
            ? !dependencies.includes(task.taskId)
            : !task.review && !task.acceptedResult)
        )
          continue;
        const spec = plan.tasks.find((t) => t.taskId === task.taskId);
        if (!spec) continue;
        const checked = yield* boundary(refreshResult(scope, plan, spec, task.currentAttempt)).pipe(
          Effect.result,
        );
        if (checked._tag === "Failure") {
          verified.delete(task.taskId);
          unavailable.add(task.taskId);
          failure ??= checked.failure;
        } else if (
          task.acceptedResult &&
          accepted(task) &&
          checked.success?.resultSha === task.acceptedResult.resultSha
        ) {
          verified.set(task.taskId, task.acceptedResult);
        } else verified.delete(task.taskId);
      }
    });
    if (!changedChild) {
      yield* refreshSignoffs();
      yield* sql.withTransaction(reserve(scope, plan, verified));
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
            yield* sql.withTransaction(reserve(scope, plan, verified));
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
      const canLaunch = boundary(
        permission.pipe(Effect.map((row) => !!row && !row.cancel_requested && !row.held)),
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
      if (!cancelled && !state.held && !attempt.actualBaseSha && task.dependsOn.length) {
        yield* refreshSignoffs(task.dependsOn);
        if (task.dependsOn.some((id) => unavailable.has(id))) continue;
        const latest = yield* store.getSession(scope);
        if (!latest) return;
        // A crash can leave a dispatched, preparing child behind a reservation with no child id.
        cancelled = !task.dependsOn.every((id) =>
          accepted(latest.tasks.find((t) => t.taskId === id)),
        );
        if (
          !cancelled &&
          !task.dependsOn.every((id) =>
            NodeUtil.isDeepStrictEqual(
              verified.get(id),
              latest.tasks.find((t) => t.taskId === id)?.acceptedResult,
            ),
          )
        ) {
          failure ??= invalid("Dependency acceptance changed during verification.");
          continue;
        }
      }
      const history =
        attempt.correction && !launchConfirmed(attempt) ? yield* predecessors(scope, attempt) : [];
      const result = yield* workers
        .reconcile(scope, plan, task, attempt, canLaunch, cancelled, undefined, history)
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
          if (!active(next)) yield* reserve(scope, plan, verified);
          return prior.control === "user" && next.status === "completed";
        }),
      );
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

  // Each released queue decides its held work under the control state it has now.
  const promote = Effect.fn("TeamleadExecution.promote")(function* (
    scope: TeamleadScope,
    action: TeamleadCommand["action"],
  ) {
    const latest = yield* store.getSession(scope);
    if (!latest || latest.halted) return;
    for (const task of latest.tasks) {
      if (
        action._tag === "releaseQuestion" ||
        (action._tag === "releaseControl" && action.attempt.taskId !== task.taskId)
      )
        continue;
      const reviewer = task.reviewGate?.status === "running" ? task.reviewGate.reviewer : undefined;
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
  });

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
        action._tag === "revokeReviewer";
      const settles = schedules || action._tag === "resume" || action._tag === "releaseControl";
      const previous = yield* store.getReceipt(input, actor);
      // A retried command finishes what a restart cut short after its commit.
      if (previous) {
        if (settles) yield* reconcile(scope).pipe(Effect.ignore);
        if (releases) yield* promote(scope, action);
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
      if (action._tag === "checkLanding")
        return yield* landing.request(input, actor, action.target);
      if (action._tag === "authorizeLanding")
        yield* landing.verify(scope, action.target, input.expectedRevision);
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
          const verified = yield* lock.withLock(
            scope.leadThreadId,
            refreshResult(scope, plan, spec, attempt, action._tag === "attachReviewer"),
          );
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
          if (action._tag === "attachReviewer")
            yield* workers.validate(scope, plan, {
              task: spec,
              policy: action.policy,
              attempt: verified,
            });
        }
      }
      if (
        action._tag === "propose" ||
        action._tag === "approveAndStart" ||
        action._tag === "revise" ||
        action._tag === "retry"
      ) {
        const prior = session?.startApproval
          ? action._tag === "revise" || action._tag === "retry"
            ? target
            : yield* store.getPlan(session)
          : undefined;
        yield* workers.validate(
          scope,
          plan,
          action._tag === "retry" ? undefined : "admit",
          prior && session
            ? {
                plan: prior,
                started: new Set(
                  session.tasks
                    .filter(
                      (t) =>
                        t.currentAttempt &&
                        (action._tag !== "retry" || t.taskId !== action.attempt.taskId),
                    )
                    .map((t) => t.taskId),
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
      // Halt holds the lead and every worker, Take control that task's workers. Their counters
      // rise in the commit, so a delivery decided before it finds them changed at its handoff.
      const workerThreads = (session?.tasks ?? []).flatMap((task) =>
        "attempt" in action && action.attempt.taskId !== task.taskId
          ? []
          : [task.currentAttempt, task.reviewGate?.reviewer].flatMap((attempt) =>
              attempt
                ? [
                    IdAllocator.derive.delegatedTaskThread({
                      commandId: workerCommandId(attempt.attemptId),
                    }),
                  ]
                : [],
            ),
      );
      const heldThreads =
        action._tag === "halt"
          ? [scope.leadThreadId, ...workerThreads]
          : action._tag === "takeControl"
            ? workerThreads
            : [];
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
          // Admission checked Stop before its slow checks; under the lead's lock it holds now.
          if (
            (action._tag === "propose" ||
              action._tag === "approveAndStart" ||
              action._tag === "revise" ||
              action._tag === "retry" ||
              action._tag === "attachReviewer") &&
            (yield* workers.leadStopped(scope))
          )
            return yield* denied("The lead was stopped. Message the lead first.");
          const accepted = yield* store.commitCommand(input, actor);
          yield* raiseEpochs(sql, heldThreads, "hold");
          // The lead's answers not yet handed to a held worker are dropped; the questions stay open.
          const droppedAnswers = yield* dropHeldAnswers(sql, heldThreads);
          // Resume also lifts a Stop of the lead, as a person's message to it does.
          if (action._tag === "resume") yield* liftStop(sql, scope.leadThreadId);
          if (action._tag === "approveAndStart") yield* reserve(scope, plan);
          return { accepted, droppedAnswers };
        }),
      );
      // The orchestrator takes the parent before the child. Control changes use the
      // same locks so a wake or a prepared run cannot pass a check and then race a hold.
      if (
        action._tag === "halt" ||
        action._tag === "resume" ||
        action._tag === "takeControl" ||
        action._tag === "releaseControl"
      ) {
        for (const id of workerThreads) commit = dispatch.withLock(id, commit);
      }
      commit = dispatch.withLock(scope.leadThreadId, commit);
      const changesAssignment =
        action._tag === "acceptWithoutReview" ||
        action._tag === "revokeReviewer" ||
        action._tag === "attachReviewer" ||
        action._tag === "retry" ||
        action._tag === "revise" ||
        action._tag === "propose";
      const { accepted: receipt, droppedAnswers } = yield* changesAssignment
        ? lock.withLock(scope.leadThreadId, commit)
        : commit;
      // The lead hears once: its call still waiting on the answer returns, or else a notice.
      const reason = leadAnswerRefusal(
        { halted: action._tag === "halt", heldWorker: action._tag === "takeControl" },
        "hold",
      );
      for (const answer of droppedAnswers)
        if (
          !(yield* dispatch.settleAnswer(answer.commandId, { _tag: "refused", reason })) &&
          answer.leadId !== undefined
        )
          yield* dispatch.tellLeadLater({
            threadId: answer.threadId,
            requestId: answer.requestId,
            leadId: answer.leadId,
            commandId: answer.commandId,
            reason,
          });
      if (action._tag === "takeControl" || action._tag === "retry") {
        const attempt = session?.tasks.find(
          (t) => t.taskId === action.attempt.taskId,
        )?.currentAttempt;
        if (attempt?.child && attempt.attemptId === action.attempt.attemptId) {
          if (action._tag === "retry") owners.delete(attempt.child.threadId);
          else if (attempt.status === "completed") owners.set(attempt.child.threadId, scope);
        }
      }
      if (settles) yield* reconcile(scope).pipe(Effect.ignore);
      if (releases) yield* promote(scope, action);
      return receipt;
    },
    (effect) => boundary(effect),
  );

  const recover = Effect.gen(function* () {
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
    // Completes a Resume or Release whose commit a restart cut off from its queue promotion.
    yield* workers.resumeQueues.pipe(Effect.tapError(Effect.logWarning), Effect.ignore);
  });
  const status = Effect.fn("TeamleadExecution.status")(function* (scope: TeamleadScope) {
    if (scope.environmentId !== workers.environmentId) return yield* denied("Wrong environment.");
    return yield* boundary(store.getSession(scope));
  });
  return TeamleadExecution.of({
    landing,
    status,
    command,
    recover: boundary(recover),
    reconcile,
    observe,
  });
});

export const layer = Layer.effect(TeamleadExecution, make).pipe(
  Layer.provide([Landing.layer, ThreadCommandExecutor.layer]),
);
