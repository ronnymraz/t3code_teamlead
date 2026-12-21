import * as TeamleadAccounts from "./TeamleadAccounts.ts";
import * as Selection from "./TeamleadWorkerAccountSelection.ts";
import { decideTeamleadRetry } from "./TeamleadRetry.ts";
import * as Clock from "effect/Clock";
import { teamleadCapacity } from "@t3tools/shared/teamleadCapacity";
import * as Stream from "effect/Stream";
import * as TeamleadVerifier from "../teamlead/TeamleadVerifier.ts";
import { followUps } from "./TeamleadChatFollowUps.ts";
import * as TeamleadChat from "./TeamleadChat.ts";
import { standingActor, allowsStanding } from "./TeamleadPermissions.ts";
import * as Landing from "./TeamleadLanding.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as NodeUtil from "node:util";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  RuntimeRequestId,
  type RunId,
  type ThreadId,
  type TeamleadFollowUpResolution,
  type TeamleadFollowUpResult,
  type TeamleadActor,
  type TeamleadAttempt,
  TeamleadAttemptId,
  type TeamleadAttemptInputs,
  type TeamleadCommand,
  type TeamleadHistoryEntry,
  type TeamleadInputConflict,
  TeamleadError,
  type TeamleadStoredPlan,
  type TeamleadPreferences,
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
import {
  isTeamleadMilestone,
  type TeamleadLeadDecision,
  type TeamleadLeadMessage,
  type TeamleadMilestone,
  automaticRetry,
  workerLimit,
  reviewChecksSatisfied,
  teamleadWakePrefix,
} from "@t3tools/shared/teamleadProgress";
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
  changesApprovedAssignment,
  authorityError,
  dependencyInputs,
  inputsCurrent,
  launchConfirmed,
  permits,
  requiredBy,
  reviewing,
  reviewAssignment,
  reviewAssessment,
  restartOf,
  reviewTarget,
  userControlled,
} from "./TeamleadProjection.ts";
import {
  type LeadQueue,
  TeamleadProjectionStore,
  projectTeams,
} from "./TeamleadProjectionStore.ts";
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

export type Prepared =
  | {
      readonly _tag: "prepared";
      readonly inputs: TeamleadAttemptInputs;
      readonly candidateSha: TeamleadSha;
    }
  | { readonly _tag: "conflict"; readonly conflict: TeamleadInputConflict };

export interface Workers {
  readonly accountChanges?: Stream.Stream<unknown>;
  readonly accountCatalog?: TeamleadAccounts.Catalog;
  readonly canVerify?: (scope: TeamleadScope, automatic: boolean) => Operation<boolean>;
  readonly strictMerge?: Operation<boolean>;
  readonly retryEvidence?: (
    attempt: TeamleadAttempt,
  ) => Operation<
    Pick<Parameters<typeof decideTeamleadRetry>[0], "failedRunId" | "error" | "authStatus">
  >;
  readonly preferences?: Operation<TeamleadPreferences>;
  readonly preferenceChanges?: Stream.Stream<
    TeamleadPreferences & { readonly confirmAfterRerun: boolean }
  >;
  readonly environmentId: EnvironmentId;
  readonly prepareAssignments?: (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    started: ReadonlySet<string>,
    prior: TeamleadStoredPlan | undefined,
    active: readonly TeamleadAttempt[],
  ) => Operation<TeamleadStoredPlan>;
  readonly answer?: (
    answer: Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>,
  ) => Operation<void>;
  /** A Stop of the lead holds admission until a person messages the lead. */
  readonly leadStopped: (scope: TeamleadScope) => Operation<boolean>;
  readonly resumeQueue: (threadId: ThreadId) => Operation<void>;
  /** Moves every TeamLead queue its control state allows, as a Release would. */
  readonly resumeQueues: Operation<void>;
  /** Builds a dependent's starting commit from its accepted prerequisite results, outside SQL. */
  readonly prepare: (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    task: TeamleadTaskSpec,
    results: readonly TeamleadResultRef[],
  ) => Operation<Prepared>;
  /** Fails with stale-result unless a dependent's result contains its starting commit. */
  readonly verifyResult: (scope: TeamleadScope, attempt: TeamleadAttempt) => Operation<void>;
  /**
   * Queues a wake on the lead's thread, unless the thread was archived or deleted. The turn start
   * decides what it says, or retires it when nothing is owed (`teamleadWakeAtStart`).
   */
  readonly wake: (scope: TeamleadScope, id: string) => Operation<void>;
  /** Starts the lead's next queued run as a run end would. Holds and ordering still apply. */
  readonly moveQueue: (threadId: ThreadId) => Operation<void>;
  /** Cancels a queued wake of the lead that nothing needs any more. */
  readonly retireWake: (threadId: ThreadId, runId: RunId) => Operation<void>;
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
      questions: TeamleadAttempt["questions"];
      requestedModel?: string | null;
      inputs?: readonly TeamleadResultRef[];
    },
    predecessors?: readonly TeamleadAttempt[],
    /** Read again once the checkout and setup are done, just before the agent starts. */
    canRelease?: Operation<boolean>,
    diagnosis?: TeamleadTask["diagnosis"],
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
      "observe" | "inspect" | "prepareLanding" | "resolveLandings" | "preparePublication"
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
    readonly drainVerification: Effect.Effect<void>;
    readonly verifyChecks: (
      scope: TeamleadScope,
      result: TeamleadResultRef,
      expectedRevision: number,
      commandId: CommandId,
    ) => Operation<number>;
    readonly followUps: (
      scope: TeamleadScope,
      resolution?: TeamleadFollowUpResolution,
    ) => Operation<TeamleadFollowUpResult>;
    readonly chat: (
      command: TeamleadCommand,
      messageId?: MessageId,
    ) => Operation<{
      words: string;
      targets?: readonly import("@t3tools/contracts").TeamleadLandingTarget[];
      messageId?: MessageId;
      receipt?: TeamleadReceipt;
      quote?: string;
    }>;
    readonly status: (scope: TeamleadScope) => Operation<TeamleadSession | null>;
    readonly recover: Operation<void>;
    /** Follows a worker's thread, or a lead's while it owes or waits on a decision. */
    readonly observeActivity: (threadId: ThreadId, command: boolean) => Effect.Effect<void>;
    readonly observe: (threadId: ThreadId) => Operation<void> | undefined;
    readonly reconcile: (scope: TeamleadScope) => Operation<void>;
    /** Applies `teamleadWakeDue` after a commit to the lead's session. */
    readonly keepWakeLive: (scope: TeamleadScope) => Operation<void>;
    /** The sessions this service's store commits, as `TeamleadProjectionStore.commits`. */
    readonly commits: TeamleadProjectionStore["Service"]["commits"];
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
const reservedTaskPrefix = IdAllocator.derive.delegatedTaskNode({
  commandId: CommandId.make("teamlead:"),
});
/** A TeamLead worker's or reviewer's delegated task, as a completion message names it. */
export const isReservedTask = (taskId: string) => taskId.startsWith(reservedTaskPrefix);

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

type Ready = Extract<Prepared, { _tag: "prepared" }> & { readonly restart: boolean };

function wakeLine(decision: TeamleadLeadDecision) {
  const { taskId } = decision;
  if (decision.kind === "conflict") {
    const { inputTaskId, fileCount } = decision.conflict;
    return `${taskId} is held: the accepted result of ${inputTaskId} conflicts with its other prerequisites in ${fileCount} files. Revise to add a task with a reviewer that merges them and add it to ${taskId}'s dependsOn, or report it to the user.`;
  }
  const { attemptId, status, resultSha } = decision.attempt;
  switch (decision.kind) {
    case "correct":
      if (decision.correction === "reassess")
        return `${taskId} still fails. Read teamlead_status for this task. Use decide with taskId, summary, rationale and reassessment for this reviewRevision. Reconsider architecture, taskSplit, dependencies and eligible modelOrEffort. Give a changed strategy with evidence or null with the precise blocker. Let scheduled retries run. Otherwise retry within limits. Keep details in the panel. Report a blocker once. Otherwise give a short update only when the approach changes.`;
      if (decision.correction === "analyze")
        return `${taskId} needs a causal review. Submit changes-requested for this result with analysis including previous attempts, cause, reproduce steps, failing evidence and strategy. Then retry within limits or let automatic retry proceed.`;
      if (decision.correction === "diagnose")
        return `${taskId} needs independent reproduction and causal analysis. Use attachReviewer within limits on this result with the assigned policy or an eligible reviewer. Report only a concrete blocker.`;
      if (decision.correction === "checks" || decision.correction === "blocked")
        return `${taskId} held. ${clip(decision.blocker ?? "Independent review did not supply causal analysis and a failing reproduction.")} Report the blocker once. Do not retry.`;
      return `${taskId}: changes were requested on attempt ${attemptId}. Retry with notes, or revise. Tell the user what the reviewer found and what the next attempt fixes.`;
    case "retry":
      return `${taskId}: attempt ${attemptId} ${status}. Retry with notes, or revise. Tell the user what failed and what happens next.`;
    case "inputs-changed":
      return `${taskId}: its prerequisite results changed after attempt ${attemptId} started. Retry it, or revise.`;
    case "limit":
      return `${taskId}: attempt ${attemptId} reached the correction limit. Report it to the user and wait.`;
    case "review":
      return `${taskId}: attempt ${attemptId} settled at ${resultSha} without a review gate. Review it.`;
    case "question":
      return `${taskId}: attempt ${attemptId} has a question.`;
  }
}

function milestoneLine(milestone: TeamleadMilestone) {
  if (milestone.kind === "parallelism")
    return `${milestone.slots} free worker or reviewer slots. Inspect blocked tasks ${milestone.blocked.join(", ")} and their actual files, ownership, contracts and prerequisites. Extract all useful independent work in one revise. Keep integration IDs dependent on extracted tasks. Fold any pending capacity increase into this same revision. Respect serial choices, limits and active work. If nothing is safely separable, do nothing. Never repeat an unchanged proposal.`;
  if (milestone.kind === "complete" && milestone.publication)
    return `Plan ${milestone.planVersion} is complete. Check teamlead_status for the live grant. For reviewed results without review.delivery, request checkLanding for outstanding worker branches on ${milestone.publication.repositoryId} and open requested PRs against ${milestone.publication.mergeRef} only within the grant. Respect local-only and branch-only requests. Report server delivery or holds for explicit modes. Never race or repeat delivery. Obtain authorization for any other landing.`;
  if (milestone.kind === "complete")
    return `The team is complete: every task in plan version ${milestone.planVersion} that was not cancelled has an accepted result. Summarize results and any held delivery. Respect local-only or branch-only requests and never repeat a completed landing.`;
  const { taskId, result, review, unchecked } = milestone;
  if (milestone.deliveryOutcome) {
    const detail = {
      "confirmation-required":
        "Checks passed on rerun. Ask the user to confirm publication before pushing.",
      "access-held":
        "Publication held. The lead lacks permission to run project commands. Report the hold and leave delivery to TeamLead.",
      "push-deferred":
        "Branch check blocked before writing. Report the hold. TeamLead will check again on reconciliation.",
      "check-pending": "TeamLead is retrying the project check before publication.",
      "check-held":
        "Project check:changed did not pass. No push attempted. Report the hold. Retry with verifyChecks after resolving it.",
      "already-present":
        "Origin already has the reviewed result. No push recorded. Do not repeat the push.",
      "push-held":
        "Branch push held or failed. Report the hold and check the destination before retrying.",
      "pr-held":
        "Branch pushed. Pull request opening held or failed. Report the hold and check for an existing PR before retrying.",
      pushed: "Branch pushed. Do not repeat the push.",
      "pr-opened": "Branch pushed and pull request opened. Do not repeat delivery.",
    }[milestone.deliveryOutcome.status];
    return taskId + " at " + result.resultSha + ". " + detail;
  }
  const verdict = !review
    ? "accepted without independent review"
    : `review ${review.verdict}${review.summary ? `: ${clip(review.summary)}` : ""}`;
  const checks = !unchecked
    ? ""
    : unchecked.reason === undefined
      ? " The user accepted it although the reviewer did not report whether the required checks ran."
      : ` The user accepted it although the reviewer reported required checks that did not run: "${clip(unchecked.reason)}".`;
  return `${taskId}: attempt ${result.attemptId} was accepted at ${result.resultSha} (${verdict}).${checks} Tell the user what changed, the result commit, the verdict and any gaps the reviewer reported.`;
}

const clip = (text: string) => {
  const line = text.replace(/\s+/g, " ");
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

function actionLine({ change }: TeamleadHistoryEntry) {
  if (change._tag !== "command") return change._tag;
  const { action } = change;
  const result = (ref: TeamleadResultRef) =>
    `${ref.taskId} attempt ${ref.attemptId} at ${ref.resultSha}`;
  switch (action._tag) {
    case "review": {
      const { verdict, summary } = action.review;
      return `review ${result(action.review.result)}: ${verdict}${summary ? `. ${clip(summary)}` : ""}`;
    }
    case "revise": {
      const edits = action.edits.map(
        (edit) => `${edit._tag} ${edit._tag === "add" ? edit.task.taskId : edit.taskId}`,
      );
      return `revise to plan version ${action.planVersion}: ${edits.join(", ")}`;
    }
    case "retry":
    case "cancel": {
      const { taskId, attemptId } = action.attempt;
      const notes = action._tag === "retry" && action.notes ? `. Notes: ${clip(action.notes)}` : "";
      return `${action._tag} ${taskId} attempt ${attemptId}${notes}`;
    }
    case "accept":
    case "attachReviewer":
      return `${action._tag} ${result(action.result)}`;
    case "checkLanding":
      return `checkLanding ${result(action.target.result)}`;
    case "decide": {
      const { taskId, summary } = action.decision;
      return `decide${taskId ? ` ${taskId}` : ""}: ${clip(summary)}`;
    }
    case "propose":
      return `propose plan version ${action.planVersion}`;
    default:
      return action._tag;
  }
}

const wakeHeader = "TeamLead needs your decision. Check teamlead_status, then act:";
const milestoneHeader = "TeamLead progress. Check teamlead_status for details:";
const resentHeader =
  "This repeats a message that may not have reached you. Since it was first sent, you recorded:";
const listedActions = 20;
const wakeText = (
  messages: readonly TeamleadLeadMessage[],
  resent: readonly TeamleadHistoryEntry[],
) => {
  const decisions = messages.filter((m): m is TeamleadLeadDecision => !isTeamleadMilestone(m));
  const milestones = messages.filter(isTeamleadMilestone);
  return [
    ...(decisions.length ? [wakeHeader] : []),
    ...decisions.map((decision) => `- ${wakeLine(decision)}`),
    ...(milestones.length ? [milestoneHeader] : []),
    ...milestones.map((milestone) => `- ${milestoneLine(milestone)}`),
    ...(resent.length ? [resentHeader] : []),
    ...(resent.length > listedActions
      ? [`- ${resent.length - listedActions} earlier actions, not listed`]
      : []),
    ...resent.slice(-listedActions).map((entry) => `- ${actionLine(entry)}`),
  ].join("\n");
};

/** TeamLead's own wake message on a lead thread. A client cannot send one: it stamps `user`. */
export const isLeadWake = (
  message: Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "creationSource">,
) =>
  message.id.startsWith(teamleadWakePrefix) &&
  message.createdBy === "agent" &&
  message.creationSource === "server";

/** A lead's wake stays queued while its lead is in plan mode or a hold withholds its decisions. */
export const wakeWaits = (
  thread: Pick<OrchestrationV2AppThread, "interactionMode">,
  message: Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "creationSource">,
  withheld: boolean,
) => (thread.interactionMode === "plan" || withheld) && isLeadWake(message);

/**
 * Re-evaluated after every change: with something owed, queue a wake or start one the queue passed
 * over while the lead idled (a held one waits for a person). With nothing owed or withheld,
 * retire queued wakes; one a temporary hold withholds keeps its hold or release.
 */
function teamleadWakeDue(owed: boolean, withheld: boolean, queue: LeadQueue) {
  if (!owed) return withheld ? undefined : queue.queued;
  if (queue.wake === undefined) return "dispatch";
  return queue.wake === "queued" && queue.idle ? "move" : undefined;
}

export type WakeAtStart =
  | { readonly _tag: "retire" | "wait" | "hold" }
  | { readonly _tag: "start"; readonly keys: readonly string[]; readonly text: string };

/**
 * What a lead's wake does at turn start, from what the lead owes then: retired once nothing is owed
 * or withheld, held while a person's pause of the lead's wake stands, waiting while plan mode or a
 * hold withholds it, held after a Stop until a person's message, held after a cut or failed run
 * until a release, and otherwise naming what is owed.
 */
export function teamleadWakeAtStart(input: {
  readonly owed: readonly TeamleadLeadMessage[];
  /** Not owed now only because the team is halted or a person holds the task. */
  readonly withheld: readonly TeamleadLeadMessage[];
  readonly planMode: boolean;
  /** A person stopped the lead, and no person's message reached it since. */
  readonly stopped: boolean;
  /** The lead's pending wake was paused, as by a restart, and no person released it since. */
  readonly paused: boolean;
  /** Resume or a person's message released this wake, or the wake it replaced, from a pause. */
  readonly released: boolean;
  readonly previous: {
    readonly status: OrchestrationV2Run["status"];
    /** A restart cancelled the run and queued its continuation. */
    readonly continued: boolean;
  } | null;
  /** The lead's own actions recorded since an earlier wake carried one of the owed decisions. */
  readonly resent: readonly TeamleadHistoryEntry[];
}): WakeAtStart {
  if (!input.owed.length) return { _tag: input.withheld.length ? "wait" : "retire" };
  // Held in plan mode too, so its release stays in view.
  if (input.paused && !input.released) return { _tag: "hold" };
  if (input.planMode) return { _tag: "wait" };
  const { previous } = input;
  if (
    input.stopped ||
    (!input.released &&
      previous !== null &&
      (previous.status === "interrupted" ||
        previous.status === "failed" ||
        (previous.status === "cancelled" && !previous.continued)))
  )
    return { _tag: "hold" };
  return {
    _tag: "start",
    keys: input.owed.map((d) => d.key),
    text: wakeText(input.owed, input.resent),
  };
}

const make = Effect.gen(function* () {
  const verifier = yield* TeamleadVerifier.make;
  const landing = yield* Landing.TeamleadLanding;
  const store = yield* TeamleadProjectionStore;
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const workers = yield* WorkerRuntime;
  const accounts = yield* TeamleadAccounts.make(workers.accountCatalog);
  const dispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const lock = yield* KeyedLock.make<ThreadId>();
  // Wake passes for one lead run one at a time, apart from the reconciliation lock.
  const wakeLock = yield* KeyedLock.make<ThreadId>();
  // Leads with a decision owed, withheld or in flight, whose own thread events can change its wake.
  const waking = new Set<ThreadId>();
  const owners = new Map<ThreadId, TeamleadScope>();
  const serverScope = yield* Effect.scope;
  const retrying = new Set<ThreadId>();

  const preferences = workers.preferences ?? Effect.undefined;
  const capacity = Effect.fn("TeamleadExecution.capacity")(function* (
    session: TeamleadSession,
    plan: TeamleadStoredPlan,
    unavailable?: ReadonlySet<TeamleadTaskId>,
  ) {
    const hardCeiling = (yield* preferences)?.maxWorkers ?? null;
    const limit = workerLimit(session, plan, hardCeiling);
    const result = teamleadCapacity(session, plan, {
      hardCeiling,
      ...(unavailable && { unavailable }),
    });
    return { ...result, limit };
  });
  const reserve = Effect.fn("TeamleadExecution.reserve")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    prepared?: ReadonlyMap<TeamleadTaskId, Ready | null>,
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
    const unavailable = new Set<TeamleadTaskId>();
    for (const [id, value] of prepared ?? []) if (!value) unavailable.add(id);
    const { ready, limit, occupied } = yield* capacity(session, plan, unavailable);
    const workersReady = new Set(ready.filter((s) => s.kind === "worker").map((s) => s.taskId));
    let revision = session.revision;
    let slots = limit - occupied;
    for (const task of plan.tasks) {
      if (slots <= 0) break;
      if (!workersReady.has(task.taskId)) continue;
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
      const attempt: TeamleadAttempt = {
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
        ...(task.worker.effort && { requestedEffort: task.worker.effort }),
        control: "lead",
        status: "queued",
        workState: "working",
        hasPendingChildRuns: false,
        pendingApproval: null,
        questions: [],
      };
      if (task.worker.accounts) {
        const outcome = yield* accounts.reserve(scope, plan, attempt, revision);
        if (outcome._tag === "hold") {
          revision = yield* store.holdAccount(scope, revision, task.taskId, outcome.message);
          continue;
        }
        revision++;
      } else revision = yield* store.reserveLaunch(scope, revision, attempt);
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
      const { ready, limit, occupied } = yield* capacity(session, plan);
      const eligible = new Set(ready.filter((s) => s.kind === "worker").map((s) => s.taskId));
      let slots = limit - occupied;
      for (const spec of plan.tasks) {
        if (slots <= 0) break;
        const results = dependencyInputs(session, spec);
        if (!eligible.has(spec.taskId) || !results) continue;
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
        if (!spec.worker.accounts) slots--;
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
        if (!task.reviewGate?.reviewer && next.status === "running") {
          const available = yield* capacity(current, plan);
          if (current.planVersion !== plan.version || available.occupied >= available.limit) return;
        }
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
      if (!gate.reviewer) {
        const available = yield* capacity(current, plan);
        if (available.occupied >= available.limit) continue;
      }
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
        ...(gate.policy.effort && { requestedEffort: gate.policy.effort }),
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
        ...(spec.reviewerFit && { workerFit: spec.reviewerFit }),
        ...(spec.requiredChecks && { requiredChecks: spec.requiredChecks }),
        dependsOn: [],
        worker: {
          environmentId: scope.environmentId,
          role: "review",
          providerInstanceId: reviewer.providerInstanceId,
          model: gate.policy.model,
          ...(gate.policy.manual !== undefined && { manual: gate.policy.manual }),
          ...(gate.policy.effort && { effort: gate.policy.effort }),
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
            questions: attempt.questions,
            requestedModel: attempt.model,
            ...(attempt.inputs && { inputs: attempt.inputs.results }),
          },
          undefined,
          assigned(false),
          row.diagnosis,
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
              : reviewAssessment(plan, attempt, target, next, row.diagnosis);
        if (assessment.status === "settled" && next.verdict?.verdict === "approved") {
          if (gate.policy.autoAccept && next.verdict.checksNotRun === null) {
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
            !!row && !row.cancel_requested && !row.held
              ? pinnedCurrent.pipe(
                  Effect.filterOrElse(
                    (ok) => !ok || !task.worker.accounts || !!attempt.child,
                    () => accounts.confirm(scope, attempt),
                  ),
                )
              : Effect.succeed(false),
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
          current.tasks.find((t) => t.taskId === task.taskId)?.diagnosis,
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
  // What a wake says is decided when it starts, so nothing here cancels, rebuilds or resends one.
  // Questions wake the lead on their own.
  const wakePass = (scope: TeamleadScope) =>
    wakeLock.withLock(
      scope.leadThreadId,
      Effect.gen(function* () {
        const { owed, withheld, inFlight } = yield* store.recordOwed(scope);
        const due = teamleadWakeDue(
          owed.length > 0,
          withheld.length > 0,
          yield* store.leadQueue(scope),
        );
        if (typeof due === "object")
          for (const runId of due) yield* workers.retireWake(scope.leadThreadId, runId);
        if (!owed.length && !withheld.length && !inFlight) {
          waking.delete(scope.leadThreadId);
          return;
        }
        waking.add(scope.leadThreadId);
        if (due === "dispatch")
          yield* workers.wake(scope, yield* Effect.sync(() => SecureRandom.uuidV4Unsafe()));
        else if (due === "move") yield* workers.moveQueue(scope.leadThreadId);
      }).pipe(boundary),
    );

  const retryDecision = Effect.fn("TeamleadExecution.retryDecision")(function* (
    session: TeamleadSession,
    task: TeamleadTask,
    count: number,
  ) {
    const grant = session.permissions!;
    const attempt = task.currentAttempt!;
    const limit = grant.retries;
    const outcomeAtMs = task.retrySince ?? (yield* Clock.currentTimeMillis);
    if (limit !== "automatic")
      return { retryAtMs: outcomeAtMs + Math.min(60_000, 1000 * 2 ** Math.min(6, count - 1)) };
    const failed = task.reviewGate?.status === "blocked" ? task.reviewGate.reviewer : attempt;
    const evidence = failed && workers.retryEvidence ? yield* workers.retryEvidence(failed) : {};
    const prior =
      attempt.status === "failed" && attempt.correction && workers.retryEvidence
        ? yield* store.getAttempt(session.scope, attempt.correction.from)
        : undefined;
    const priorFailure =
      prior && workers.retryEvidence
        ? (yield* workers.retryEvidence(prior)).error?.failure
        : undefined;
    const decision = decideTeamleadRetry({
      task,
      adaptiveLimit: (yield* preferences)?.retries ?? limit,
      stopped: !!session.halted,
      outcomeAtMs,
      ...evidence,
      ...(priorFailure && { previousFailure: priorFailure }),
    });
    if (decision.action === "retry" || decision.action === "attachReviewer")
      return { retryAtMs: decision.retryAtMs };
    const message = {
      credentials: "Sign in to the assigned account, then retry.",
      "missing-reset":
        "The provider did not report a reset time. Check your usage before retrying.",
      "no-progress": "The same failure recurred. Change the approach before retrying.",
      limit: "The automatic retry limit was reached. Review the failure before retrying.",
      disabled: "Automatic retries are disabled. Retry manually.",
      "human-input": "Resolve the pending authorization before retrying.",
      "non-transient": "Resolve the provider error before retrying.",
    };
    return {
      hold: Object.hasOwn(message, decision.reason)
        ? message[decision.reason as keyof typeof message]
        : "Review the failure evidence before retrying.",
    };
  });
  const waiting = new Set<string>();
  const scheduleRetries = Effect.fn("TeamleadExecution.scheduleRetries")(
    function* (scope: TeamleadScope) {
      const session = yield* store.getSession(scope);
      if (!session?.permissions || session.halted || !session.startApproval) return;
      const plan = yield* store.getPlan(session);
      if (!plan) return;
      const actor = standingActor(session.permissions);
      for (const task of session.tasks) {
        const retry = automaticRetry(session, plan, task);
        if (!retry) continue;
        const key = [
          scope.leadThreadId,
          session.permissions.commandId,
          task.currentAttempt?.attemptId,
          retry.action._tag,
          retry.count,
          task.retrySince,
          task.review?.revision,
          session.planVersion,
        ]
          .map((value) => encodeURIComponent(String(value)))
          .join(":");
        if (waiting.has(key)) continue;
        const decision = yield* retryDecision(session, task, retry.count);
        if ("hold" in decision) {
          const latest = yield* store.getSession(scope);
          const row = latest?.tasks.find((t) => t.taskId === task.taskId);
          if (
            latest?.planVersion === plan.version &&
            row &&
            row.retrySince === task.retrySince &&
            allowsStanding(latest, plan, actor, retry.action)
          )
            yield* store.holdRetry(scope, latest.revision, task.taskId, decision.hold);
          continue;
        }
        if (waiting.has(key)) continue;
        waiting.add(key);
        // A new attempt gets its own delay. Unrelated team changes cannot reset this one's timer.
        yield* Effect.gen(function* () {
          const remaining = decision.retryAtMs - (yield* Clock.currentTimeMillis);
          if (remaining > 0) yield* Effect.sleep(remaining);
          const latest = yield* store.getSession(scope);
          const row = latest?.tasks.find((t) => t.taskId === task.taskId);
          if (
            !latest ||
            latest.planVersion !== plan.version ||
            !row ||
            row.retrySince !== task.retrySince ||
            !NodeUtil.isDeepStrictEqual(retry, automaticRetry(latest, plan, row)) ||
            row.review?.revision !== task.review?.revision ||
            !allowsStanding(latest, plan, actor, retry.action)
          )
            return;
          const current = yield* retryDecision(latest, row, retry.count);
          if ("hold" in current)
            return yield* store
              .holdRetry(scope, latest.revision, row.taskId, current.hold)
              .pipe(Effect.asVoid);
          if (yield* workers.leadStopped(scope)) return;
          const available = yield* capacity(latest, plan);
          if (available.occupied >= available.limit) return;
          yield* command(
            {
              scope,
              commandId: CommandId.make("auto-" + latest.revision + "-" + retry.action._tag),
              expectedRevision: latest.revision,
              action: retry.action,
            },
            actor,
          ).pipe(
            Effect.catchTags({
              TeamleadError: (error) =>
                error.code === "stale-revision"
                  ? Effect.fail(error)
                  : store.holdRetry(scope, latest.revision, task.taskId, error.message),
            }),
          );
        }).pipe(
          Effect.ensuring(Effect.sync(() => waiting.delete(key))),
          boundary,
          Effect.catchTags({
            TeamleadError: (error) =>
              error.code === "stale-revision"
                ? reconcile(scope)
                : Effect.logWarning("Standing TeamLead action held", error),
          }),
          Effect.ignore,
          Effect.forkIn(serverScope, { startImmediately: true }),
        );
      }
    },
    (effect) => boundary(effect),
  );

  const afterVerification = (scope: TeamleadScope) =>
    lock
      .withLock(scope.leadThreadId, boundary(reconcileUnlocked(scope)))
      .pipe(Effect.andThen(scheduleRetries(scope)));
  const backupLeads = new Set<ThreadId>();
  const verifyOutstanding = Effect.fn("TeamleadExecution.verifyOutstanding")(function* (
    scope: TeamleadScope,
  ) {
    const current = yield* store.getSession(scope);
    if (current?.permissions?.backupRepositoryId && !current.halted)
      backupLeads.add(scope.leadThreadId);
    else backupLeads.delete(scope.leadThreadId);
    for (const task of current?.tasks ?? []) {
      const { review } = task;
      if (
        current?.permissions?.backupRepositoryId &&
        !current.halted &&
        !review &&
        task.currentAttempt?.child &&
        !userControlled(task)
      )
        yield* verifier.backup(scope, task.taskId);
      if (review?.verdict !== "approved" || current?.halted || userControlled(task)) continue;
      if (reviewChecksSatisfied(task)) {
        if (
          !task.acceptedResult ||
          !current?.permissions?.publication ||
          !review.delivery ||
          review.delivery === "local" ||
          TeamleadVerifier.deliverySettled(task, current)
        )
          continue;
      } else if (!TeamleadVerifier.needsCheckReconciliation(task)) continue;
      yield* verifier.schedule(scope, task.taskId, afterVerification(scope));
    }
  }, boundary);
  const runPass = (scope: TeamleadScope, changedChild?: ThreadId, exhausted = false) =>
    lock
      .withLock(scope.leadThreadId, boundary(reconcileUnlocked(scope, changedChild, exhausted)))
      .pipe(Effect.andThen(verifyOutstanding(scope)), Effect.andThen(scheduleRetries(scope)));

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
          Effect.andThen(wakePass(scope)),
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

  const reconcile = (scope: TeamleadScope, changedChild?: ThreadId): Operation<void> =>
    runPass(scope, changedChild).pipe(Effect.tapError((error) => defer(scope, error)));
  const keepWakeLive = (scope: TeamleadScope) =>
    wakePass(scope).pipe(Effect.tapError((error) => defer(scope, error)));
  const observe = (threadId: ThreadId) => {
    const scope = owners.get(threadId);
    if (scope) return reconcile(scope, threadId);
    // The lead's queue, turn or mode changed, it left the archive, or a wake's delivery settled.
    if (waking.has(threadId))
      return keepWakeLive({ environmentId: workers.environmentId, leadThreadId: threadId });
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

  const command: (
    input: TeamleadCommand,
    actor: TeamleadActor,
    chatRevision?: number,
  ) => Operation<TeamleadReceipt> = Effect.fn("TeamleadExecution.command")(
    function* (input: TeamleadCommand, actor: TeamleadActor, chatRevision?: number) {
      const { scope, action } = input;
      const lead = actor.kind === "agent" && actor.id === scope.leadThreadId;
      if (scope.environmentId !== workers.environmentId || !permits(action, actor, scope))
        return yield* denied("This actor cannot perform that TeamLead action.");
      if (action._tag === "answerQuestion")
        return yield* denied("Use the worker thread or a cited chat answer.");
      const changesPermissions = action._tag === "setPermissions";
      const releases =
        action._tag === "resume" ||
        action._tag === "releaseControl" ||
        action._tag === "releaseQuestion";
      const schedules =
        changesPermissions ||
        (action._tag === "decide" && !!action.decision.reassessment) ||
        (action._tag === "review" && action.review.verdict === "changes-requested") ||
        action._tag === "propose" ||
        action._tag === "approveAndStart" ||
        action._tag === "revise" ||
        action._tag === "retry" ||
        action._tag === "accept" ||
        action._tag === "acceptWithoutReview" ||
        action._tag === "cancel" ||
        action._tag === "attachReviewer" ||
        action._tag === "revokeReviewer" ||
        action._tag === "retryBackup" ||
        action._tag === "recheckInputs";
      const settles = schedules || action._tag === "resume" || action._tag === "releaseControl";
      const previous = yield* store.getReceipt(input, actor);
      // A retried command finishes what a restart cut short after its commit.
      if (previous) {
        if (settles) yield* reconcile(scope).pipe(Effect.ignore);
        if (releases) yield* promote(scope, action);
        return previous;
      }
      const session = yield* store.getSession(scope);
      const expectedRevision =
        actor.citation && TeamleadChat.revalidates(action)
          ? (chatRevision ?? input.expectedRevision)
          : input.expectedRevision;
      if ((session?.revision ?? 0) !== expectedRevision) {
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
        const checks = yield* Effect.forEach(
          actor.citation?.merge?.bindings ?? [action],
          ({ target }) => landing.inspect(scope, target, expectedRevision),
        );
        final = Effect.forEach(checks, (check) => check.confirm, { discard: true });
        if (actor.citation?.merge)
          final = Effect.andThen(landing.confirmMerge(scope, actor.citation.merge), final);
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
      const pending =
        action._tag === "revise" && session?.proposedPlanVersion
          ? yield* store.getPlan({ scope, planVersion: session.proposedPlanVersion })
          : undefined;
      if (action._tag === "revise" && session?.proposedPlanVersion && !pending)
        return yield* invalid("Refresh the pending proposal.");
      const candidate =
        action._tag === "revise"
          ? applyEdits(
              pending ?? target,
              action.edits,
              (yield* store.latestVersion(scope)) + 1,
              !!session?.permissions,
            )
          : target;
      if (isTeamleadError(candidate)) return yield* candidate;
      const prior = session?.startApproval
        ? action._tag === "propose" || action._tag === "approveAndStart"
          ? ((yield* store.getPlan(session)) ?? undefined)
          : target
        : undefined;
      const editing = action._tag === "propose" && actor.kind === "user";
      const source =
        action._tag === "propose" && session
          ? yield* store.getPlan({
              scope,
              planVersion: session.proposedPlanVersion ?? session.planVersion,
            })
          : undefined;
      if (editing) {
        if (
          !source ||
          !session ||
          !source.limits ||
          (session.startApproval && !session.proposedPlanVersion)
        )
          return yield* denied("Edit the pending proposal before approval.");
        const structure = (p: TeamleadStoredPlan) => ({
          ...p,
          version: 0,
          limits: { ...p.limits, workers: [], reviewers: [] },
          tasks: p.tasks.map(({ worker, reviewer: _reviewer, ...task }) => ({
            ...task,
            role: worker.role,
          })),
        });
        if (!NodeUtil.isDeepStrictEqual(structure(source), structure(candidate)))
          return yield* denied("Only model assignments can change here.");
      }
      const plan =
        workers.prepareAssignments && (action._tag === "propose" || action._tag === "revise")
          ? yield* workers.prepareAssignments(
              scope,
              candidate,
              new Set(session?.tasks.filter((t) => t.currentAttempt).map((t) => t.taskId)),
              source ?? pending ?? prior,
              (yield* store.listActive(scope.environmentId)).map((row) => row.attempt),
            )
          : candidate;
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
        (changesPermissions && action.mode !== "supervised" && !session?.startApproval) ||
        action._tag === "propose" ||
        action._tag === "approveAndStart" ||
        action._tag === "revise" ||
        action._tag === "retry"
      ) {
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
          : [
              action._tag === "revokeReviewer" ? undefined : task.currentAttempt,
              task.reviewGate?.reviewer,
            ].flatMap((attempt) =>
              attempt
                ? [
                    IdAllocator.derive.delegatedTaskThread({
                      commandId: workerCommandId(attempt.attemptId),
                    }),
                  ]
                : [],
            ),
      );
      const affected =
        changesPermissions && action.level === "project"
          ? yield* projectTeams(sql, scope, action.projectId)
          : [];
      const revoking =
        changesPermissions &&
        action.mode === "supervised" &&
        !action.change &&
        session?.permissions &&
        session.startApproval &&
        (action.level === "team" || session.permissions.level === "project");
      const heldThreads =
        action._tag === "halt" || revoking
          ? [scope.leadThreadId, ...workerThreads]
          : action._tag === "takeControl" || action._tag === "revokeReviewer"
            ? workerThreads
            : [];
      const inherited: ThreadId[] = [];
      let commit = sql.withTransaction(
        Effect.gen(function* () {
          const raced = yield* store.getReceipt(input, actor);
          if (raced) return { accepted: raced, droppedAnswers: [] };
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
          if (
            actor.citation?.merge &&
            !actor.citation.merge.exact &&
            workers.strictMerge &&
            (yield* workers.strictMerge)
          )
            return yield* TeamleadChat.invalidCitation();
          if (changesPermissions && action.level === "project") {
            const locked = new Set(affected.map((a) => a.lead_id));
            for (const row of yield* projectTeams(sql, scope, action.projectId)) {
              if (!locked.has(row.lead_id))
                return yield* invalid("Project teams changed. Refresh and try again.");
              if (row.inherited) inherited.push(row.lead_id);
            }
          }
          const accepted = yield* store.commitCommand(
            input,
            actor,
            action._tag === "propose" || action._tag === "revise" ? plan : undefined,
            chatRevision,
          );
          if (action._tag === "propose" || action._tag === "revise")
            yield* accounts.authorize(scope, plan, source ?? pending ?? prior, editing);
          if (changesPermissions && action.mode === "supervised" && !action.change) {
            for (const lead_id of inherited) {
              const other = yield* store.getSession({ ...scope, leadThreadId: lead_id });
              if (!other?.halted || other.permissions) continue;
              heldThreads.push(lead_id);
              for (const task of other.tasks)
                for (const attempt of [task.currentAttempt, task.reviewGate?.reviewer])
                  if (attempt)
                    heldThreads.push(
                      IdAllocator.derive.delegatedTaskThread({
                        commandId: workerCommandId(attempt.attemptId),
                      }),
                    );
            }
          }
          yield* raiseEpochs(sql, heldThreads, "hold");
          // The lead's answers not yet handed to a held worker are dropped; the questions stay open.
          const droppedAnswers = yield* dropHeldAnswers(sql, heldThreads);
          // Resume also lifts a Stop of the lead, as a person's message to it does.
          if (action._tag === "resume") yield* liftStop(sql, scope.leadThreadId);
          if (action._tag === "approveAndStart") yield* reserve(scope, plan);
          if ((action._tag === "propose" && !editing) || changesPermissions) {
            const live = yield* store.getSession(scope);
            if (
              live?.permissions &&
              (!live.startApproval ||
                (action._tag === "propose" && prior && !changesApprovedAssignment(prior, plan)))
            ) {
              const start = {
                _tag: "approveAndStart",
                planVersion: plan.version,
                confirmedBaseSha: plan.baseSha,
                confirmReviewers: true,
              } as const;
              const by = standingActor(live.permissions);
              if (allowsStanding(live, plan, by, start) && !(yield* workers.leadStopped(scope))) {
                yield* store.commitCommand(
                  {
                    scope,
                    commandId: CommandId.make("auto-start-" + live.revision),
                    expectedRevision: live.revision,
                    action: start,
                  },
                  by,
                );
                yield* reserve(scope, plan);
              }
            }
          }
          return { accepted, droppedAnswers };
        }),
      );
      if (final) commit = Effect.andThen(final, commit);
      // The orchestrator takes the parent before the child. Control changes use the
      // same locks so a wake or a prepared run cannot pass a check and then race a hold.
      if (
        changesPermissions ||
        action._tag === "revokeReviewer" ||
        action._tag === "halt" ||
        action._tag === "resume" ||
        action._tag === "takeControl" ||
        action._tag === "releaseControl"
      ) {
        for (const id of workerThreads) commit = dispatch.withLock(id, commit);
      }
      for (const id of [scope.leadThreadId, ...affected.map((a) => a.lead_id)].sort().reverse())
        commit = dispatch.withLock(id, commit);
      const changesAssignment =
        changesPermissions ||
        action._tag === "acceptWithoutReview" ||
        action._tag === "revokeReviewer" ||
        action._tag === "attachReviewer" ||
        action._tag === "retry" ||
        action._tag === "revise" ||
        action._tag === "propose";
      // A decision waits for every lock before its final observation, never after it.
      const { accepted: receipt, droppedAnswers } = yield* changesAssignment || final
        ? lock.withLock(scope.leadThreadId, commit)
        : commit;
      // The lead hears once: its call still waiting on the answer returns, or else a notice.
      const reason = leadAnswerRefusal(
        { halted: action._tag === "halt" || !!revoking, heldWorker: action._tag === "takeControl" },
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
      // Inherited grants get a new identity. Re-arm eligible retries under that identity.
      for (const leadThreadId of inherited)
        yield* reconcile({ ...scope, leadThreadId }).pipe(Effect.ignore);
      if (releases) yield* promote(scope, action);
      return receipt;
    },
    (effect) => boundary(effect),
  );

  const chat = Effect.fn("TeamleadExecution.chat")(
    function* (input: TeamleadCommand, messageId?: MessageId) {
      const { scope, action } = input;
      if (scope.environmentId !== workers.environmentId) return yield* denied("Wrong environment.");
      const words = TeamleadChat.decisionWords(action);
      if (!words) return yield* denied("This decision cannot be recorded in chat.");
      const evidence = yield* TeamleadChat.latestMessage(sql, input);
      const approval = action._tag === "approveAndStart";
      const merge = evidence?.merge;
      const matches = merge
        ? merge.bindings.some(
            (b) =>
              action._tag === "authorizeLanding" &&
              NodeUtil.isDeepStrictEqual(action.target, b.target),
          )
        : evidence && TeamleadChat.confirmsExact(evidence.body.trim(), words);
      let eligible = evidence?.usedBy === null && (approval || !!matches);
      let chatRevision: number | undefined;
      if (evidence && eligible && TeamleadChat.revalidates(action)) {
        const session = yield* store.getSession(scope);
        eligible = yield* TeamleadChat.unchangedDecision(sql, input, evidence, session);
        if (eligible && approval) {
          const currentPlan = session?.startApproval ? yield* store.getPlan(session) : null;
          const proposed = yield* store.getPlan({ scope, planVersion: action.planVersion });
          eligible =
            proposed?.baseSha === action.confirmedBaseSha &&
            (!!action.confirmReviewers || !proposed.tasks.some((t) => t.reviewer)) &&
            (yield* TeamleadChat.confirmsPlan(sql, input, evidence, session, currentPlan));
        }
        if (merge && !merge.exact && workers.strictMerge && (yield* workers.strictMerge))
          eligible = false;
        if (eligible && merge && !messageId && session)
          eligible = yield* Effect.isSuccess(
            Effect.gen(function* () {
              for (const { target } of merge.bindings) {
                const read = yield* landing.inspect(scope, target, session.revision);
                yield* read.confirm;
              }
              yield* landing.confirmMerge(scope, merge);
              if (
                !NodeUtil.isDeepStrictEqual(
                  evidence,
                  yield* TeamleadChat.latestMessage(sql, input),
                ) ||
                !(yield* TeamleadChat.unchangedDecision(
                  sql,
                  input,
                  evidence,
                  yield* store.getSession(scope),
                ))
              )
                return yield* TeamleadChat.invalidCitation();
            }),
          );
        if (eligible) chatRevision = session?.revision;
      }
      if (!messageId)
        return {
          words,
          ...(merge && eligible && { targets: merge.bindings.map((b) => b.target) }),
          ...(evidence && eligible && { messageId: evidence.messageId }),
        };
      if (!evidence || messageId !== evidence.messageId)
        return yield* TeamleadChat.invalidCitation();
      const quote = approval || merge ? evidence.body : evidence.body.trim();
      if (!approval && !matches) return yield* TeamleadChat.invalidCitation();
      const actor: TeamleadActor = {
        kind: "user",
        id: evidence.sessionId,
        citation: { messageId, quote, ...(merge && { merge }) },
      };
      const previous = yield* store.getReceipt(input, actor);
      if (previous) return { words, messageId, receipt: previous, quote };
      if (!eligible) return yield* TeamleadChat.invalidCitation();
      if (action._tag !== "answerQuestion" && chatRevision !== undefined) {
        let revision = chatRevision;
        for (;;) {
          const recorded = yield* command(input, actor, revision).pipe(Effect.result);
          if (recorded._tag === "Success")
            return { words, messageId, quote, receipt: recorded.success };
          // Another task can advance during verification. Keep the original receipt key and
          // repeat admission once, only after proving the target is unchanged.
          const raced = yield* store.getReceipt(input, actor);
          if (raced) return { words, messageId, quote, receipt: raced };
          const error = recorded.failure;
          if (
            revision !== chatRevision ||
            (error.code !== "stale-revision" && error.code !== "landing-blocked")
          )
            return yield* error;
          const live = yield* store.getSession(scope);
          if (
            !live ||
            live.revision <= revision ||
            !(yield* TeamleadChat.unchangedDecision(sql, input, evidence, live)) ||
            !NodeUtil.isDeepStrictEqual(evidence, yield* TeamleadChat.latestMessage(sql, input))
          )
            return yield* error;
          revision = live.revision;
        }
      }
      if (action._tag !== "answerQuestion")
        return { words, messageId, quote, receipt: yield* command(input, actor) };
      if (!workers.answer || !Object.keys(action.answers).length)
        return yield* invalid("Supply the worker's answers.");
      const { question } = action;
      const threadId = question.child.threadId;
      const commandId = CommandId.make(
        "chat-answer-" + (yield* Effect.sync(() => SecureRandom.uuidV4Unsafe())),
      );
      const record = Effect.gen(function* () {
        if (yield* workers.leadStopped(scope)) return yield* denied("The lead was stopped.");
        yield* store.commitCommand(input, actor, undefined, chatRevision);
      }).pipe(boundary);
      yield* workers
        .answer({
          type: "runtime-request.respond",
          commandId,
          threadId,
          requestId: question.requestId,
          answers: action.answers,
          creationSource: "web",
          createdBy: "agent",
        })
        .pipe(
          Effect.provideService(answeringLead, scope),
          Effect.provideService(TeamleadChat.answerCommit, {
            commandId,
            threadId,
            requestId: question.requestId,
            record,
          }),
        );
      const receipt = yield* store.getReceipt(input, actor);
      if (!receipt) return yield* invalid("The question changed.");
      return { words, messageId, quote, receipt };
    },
    (effect) => boundary(effect),
  );

  const recover = Effect.gen(function* () {
    yield* store.settle(workers.environmentId);
    const checks = yield* verifier.recover();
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
    for (const scope of checks) yield* verifyOutstanding(scope);
    const rows = yield* store.listActive(workers.environmentId);
    const scopes = new Map(rows.map((row) => [row.scope.leadThreadId, row.scope]));
    const controlled = yield* sql<{
      lead_id: ThreadId;
    }>`SELECT DISTINCT lead_id FROM teamlead_attempts
      WHERE environment_id=${workers.environmentId} AND is_current=1 AND active=0 AND user_controlled=1`;
    for (const { lead_id: leadThreadId } of controlled)
      scopes.set(leadThreadId, { environmentId: workers.environmentId, leadThreadId });
    const launchable = yield* store.listLaunchable(workers.environmentId);
    for (const { scope } of launchable.filter((entry) => entry.reconcile))
      scopes.set(scope.leadThreadId, scope);
    yield* Effect.forEach(scopes.values(), (scope) => reconcile(scope).pipe(Effect.ignore), {
      discard: true,
    });
    // A lead owed only a milestone needs its wake, not a reconciliation.
    for (const { scope } of launchable) scopes.set(scope.leadThreadId, scope);
    // Completes a Resume or Release whose commit a restart cut off from its queue promotion.
    yield* workers.resumeQueues.pipe(Effect.tapError(Effect.logWarning), Effect.ignore);
    // Commits before this start were never followed. Commits from here on are.
    for (const scope of yield* store.leadsWithQueuedWakes(workers.environmentId))
      scopes.set(scope.leadThreadId, scope);
    yield* Effect.forEach(scopes.values(), (scope) => keepWakeLive(scope).pipe(Effect.ignore), {
      discard: true,
    });
  });
  if (workers.accountChanges) {
    yield* workers.accountChanges.pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const held = yield* sql<{
            lead_id: ThreadId;
          }>`SELECT lead_id FROM teamlead_sessions WHERE environment_id=${workers.environmentId} AND launchable=1 AND halted=0 AND EXISTS (SELECT 1 FROM json_each(state_json,'$.tasks') WHERE json_extract(value,'$.accountHold') IS NOT NULL)`;
          for (const row of held)
            yield* reconcile({
              environmentId: workers.environmentId,
              leadThreadId: row.lead_id,
            }).pipe(Effect.ignore);
        }).pipe(Effect.tapError(Effect.logWarning), Effect.ignore),
      ),
      Effect.forkScoped,
    );
  }
  if (workers.preferenceChanges) {
    yield* workers.preferenceChanges.pipe(
      Stream.changesWith(
        (a, b) =>
          a.maxWorkers === b.maxWorkers &&
          a.retries === b.retries &&
          a.confirmAfterRerun === b.confirmAfterRerun,
      ),
      Stream.runForEach(() =>
        boundary(
          Effect.gen(function* () {
            const leads = new Map<ThreadId, TeamleadScope>();
            for (const { scope } of yield* store.listActive(workers.environmentId))
              leads.set(scope.leadThreadId, scope);
            for (const { scope, reconcile: needed } of yield* store.listLaunchable(
              workers.environmentId,
            ))
              if (needed) leads.set(scope.leadThreadId, scope);
            for (const scope of leads.values()) yield* reconcile(scope).pipe(Effect.ignore);
          }),
        ).pipe(Effect.tapError(Effect.logWarning), Effect.ignore),
      ),
      Effect.forkScoped,
    );
  }
  const status = Effect.fn("TeamleadExecution.status")(function* (scope: TeamleadScope) {
    if (scope.environmentId !== workers.environmentId) return yield* denied("Wrong environment.");
    const session = yield* boundary(store.getSession(scope));
    if (!session) return null;
    const plan = yield* boundary(store.getPlan(session));
    if (!plan) return session;
    const { occupied, limit, ready, limitedBy } = yield* capacity(session, plan);
    const proposal = session.proposedPlanVersion
      ? yield* boundary(store.getPlan({ scope, planVersion: session.proposedPlanVersion }))
      : plan;
    return {
      ...session,
      ...(proposal && {
        assignments: proposal.tasks.map(({ taskId, worker, reviewer }) => ({
          taskId,
          worker,
          ...(reviewer && { reviewer }),
        })),
      }),
      capacity: { occupied, limit, ready: ready.length, limitedBy },
      tasks: session.tasks.map((task) =>
        automaticRetry(session, plan, task)
          ? { ...task, retryStatus: "Retry scheduled" as const }
          : task,
      ),
    };
  });
  return TeamleadExecution.of({
    drainVerification: verifier.drain,
    verifyChecks: Effect.fn("TeamleadExecution.verifyChecks")(
      function* (scope, result, expectedRevision, commandId) {
        if (scope.environmentId !== workers.environmentId)
          return yield* denied("Wrong environment.");
        const revision = yield* verifier.schedule(scope, result.taskId, afterVerification(scope), {
          result,
          expectedRevision,
          commandId,
        });
        if (!revision)
          return yield* denied("No matching approved check selection or execution authority.");
        return revision;
      },
    ),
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
    followUps: Effect.fn("TeamleadExecution.followUps")(
      (scope: TeamleadScope, resolution?: TeamleadFollowUpResolution) =>
        scope.environmentId === workers.environmentId
          ? boundary(
              sql.withTransaction(
                followUps(sql, scope, resolution).pipe(
                  Effect.tap(() =>
                    resolution
                      ? sql`UPDATE teamlead_sessions SET delivery_sequence=delivery_sequence+1 WHERE lead_id=${scope.leadThreadId}`
                      : Effect.void,
                  ),
                ),
              ),
            ).pipe(Effect.tap(() => Effect.sync(() => store.notifyChat(scope))))
          : Effect.fail(denied("Wrong environment.")),
    ),
    chat,
    recover: boundary(recover),
    reconcile,
    observe,
    observeActivity: Effect.fn("TeamleadExecution.observeActivity")(function* (threadId, command) {
      if (!command) {
        store.notifyChat({ environmentId: workers.environmentId, leadThreadId: threadId });
        return;
      }
      const scope = owners.get(threadId);
      if (!scope || !backupLeads.has(scope.leadThreadId)) return;
      const current = yield* store.getSession(scope).pipe(Effect.orElseSucceed(() => null));
      if (!current?.permissions?.backupRepositoryId || current.halted) return;
      const task = current.tasks.find((t) => t.currentAttempt?.child?.threadId === threadId);
      if (task && !task.review && !userControlled(task)) yield* verifier.backup(scope, task.taskId);
    }),
    keepWakeLive,
    commits: store.commits,
  });
});

/** Execution over a provided landing service, which reads the prerequisite evidence. */
export const layerWithExecutor = Layer.effect(TeamleadExecution, make).pipe(
  Layer.provide(Selection.layer),
);
export const layerWithoutLanding = layerWithExecutor.pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layer = layerWithoutLanding.pipe(Layer.provide(Landing.layer));
