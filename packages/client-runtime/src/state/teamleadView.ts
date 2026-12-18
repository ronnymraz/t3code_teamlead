import { OrchestratorMcpTerminalDelegatedTaskStatus } from "@t3tools/contracts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  TeamleadAttempt,
  TeamleadCommand,
  TeamleadInputConflict,
  TeamleadLandingTarget,
  TeamleadStoredPlan,
  TeamleadQuestion,
  TeamleadResultRef,
  TeamleadSession,
  TeamleadTask,
  TeamleadTaskId,
} from "@t3tools/contracts";
import {
  type TeamleadProgress,
  teamleadOutcome,
  teamleadProgress,
  teamleadWakePrefix,
} from "@t3tools/shared/teamleadProgress";
import * as Schema from "effect/Schema";

const isTerminal = Schema.is(OrchestratorMcpTerminalDelegatedTaskStatus);

function sameResult(a: TeamleadResultRef, b: TeamleadResultRef) {
  return (
    a.planVersion === b.planVersion &&
    a.taskId === b.taskId &&
    a.attemptId === b.attemptId &&
    a.resultSha === b.resultSha
  );
}

export function sameLandingTarget(a: TeamleadLandingTarget, b: TeamleadLandingTarget) {
  return (
    sameResult(a.result, b.result) &&
    a.operation === b.operation &&
    a.repositoryId === b.repositoryId &&
    a.destinationRef === b.destinationRef &&
    a.destinationTipSha === b.destinationTipSha
  );
}

function taskView(task: TeamleadTask) {
  const {
    currentAttempt: attempt,
    landingCheck: check,
    landingAuthorization: authorization,
  } = task;
  const result =
    attempt?.resultSha && attempt.taskId === task.taskId
      ? {
          planVersion: attempt.planVersion,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          resultSha: attempt.resultSha,
        }
      : null;
  const settled =
    attempt?.status === "completed" &&
    attempt.workState === "result_available" &&
    !attempt.hasPendingChildRuns &&
    !attempt.pendingApproval &&
    !attempt.questions.some((q) => q.status === "pending");
  const review =
    result && task.review && sameResult(result, task.review.result) ? task.review : null;
  const accepted = !!(result && task.acceptedResult && sameResult(result, task.acceptedResult));
  function signoffStatus() {
    if (!check) return authorization ? "stale" : null;
    if (!result || !sameResult(result, check.target.result) || check.status === "stale")
      return "stale";
    if (check.status === "blocked" || !settled || !accepted) return "blocked";
    if (!authorization) return "requested";
    return sameLandingTarget(authorization, check.target) ? "authorized" : "stale";
  }
  const signoff = signoffStatus();
  const revoke = authorization ? ({ _tag: "revokeLanding", target: authorization } as const) : null;
  const authorize =
    check && signoff === "requested"
      ? ({ _tag: "authorizeLanding", target: check.target } as const)
      : null;
  return { task, attempt, result, settled, review, accepted, signoff, revoke, authorize } as const;
}

function ownershipAction(attempt: TeamleadAttempt, question: TeamleadQuestion) {
  const { planVersion, taskId, attemptId } = attempt;
  const { child, runId, requestId } = question;
  return {
    _tag: question.ownership === "human-reserved" ? "releaseQuestion" : "reserveQuestion",
    attempt: { planVersion, taskId, attemptId },
    question: { child, runId, requestId },
  } satisfies TeamleadCommand["action"];
}

type Attention =
  | { kind: "plan"; planVersion: number }
  | {
      kind: "permission";
      attempt: TeamleadAttempt;
      approval: NonNullable<TeamleadAttempt["pendingApproval"]>;
    }
  | {
      kind: "question";
      attempt: TeamleadAttempt;
      question: TeamleadQuestion;
      ownershipAction: ReturnType<typeof ownershipAction>;
    }
  | {
      kind: "failure" | "limit" | "setup" | "review-blocked" | "inputs-changed" | "stopped";
      attempt: TeamleadAttempt;
    }
  | { kind: "conflict"; taskId: TeamleadTaskId; conflict: TeamleadInputConflict }
  | { kind: "review" | "changes-requested" | "accept"; result: TeamleadResultRef }
  | { kind: "stale" | "blocked" | "requested"; target: TeamleadLandingTarget }
  | { kind: "lead"; hold: TeamleadLeadHold };

export type TeamleadAttention = Attention &
  Pick<TeamleadCommand, "scope" | "expectedRevision"> & { readonly key: string };

/** What of the lead's own thread decides whether its decisions reach it. */
export interface TeamleadLeadThread {
  readonly interactionMode: OrchestrationV2AppThread["interactionMode"];
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "status" | "queueHeld" | "userMessageId">>;
}

export type TeamleadLeadHold = "held" | "plan";

/**
 * Why the lead's decisions wait for a person: its wake is held after a Stop, a cut or failed
 * turn or a paused queue until a person messages the lead or resumes it, or it waits while the
 * lead is in plan mode. Decisions withheld by a halt or a person's control are no hold here.
 */
export function teamleadLeadHold(
  progress: TeamleadProgress | undefined,
  lead: TeamleadLeadThread,
): TeamleadLeadHold | undefined {
  if (!progress?.decisions.some((decision) => decision.kind !== "question")) return undefined;
  const wakes = lead.runs.filter(
    (run) => run.status === "queued" && run.userMessageId.startsWith(teamleadWakePrefix),
  );
  if (wakes.some((run) => run.queueHeld === true)) return "held";
  return wakes.length > 0 && lead.interactionMode === "plan" ? "plan" : undefined;
}

export function selectTeamlead(
  session: TeamleadSession,
  plan?: TeamleadStoredPlan,
  /** The lead's thread, where the team is shown beside it. */
  lead?: TeamleadLeadThread,
) {
  const { scope, revision, planVersion } = session;
  const current = plan?.version === planVersion ? plan : undefined;
  const proposal =
    session.proposedPlanVersion === undefined
      ? undefined
      : {
          planVersion: session.proposedPlanVersion,
          stale: session.proposedPlanVersion <= planVersion,
        };
  const specs = new Map(current?.tasks.map((spec) => [spec.taskId, spec]));
  const progress = current && teamleadProgress(session, current);
  const tasks = session.tasks.map((task) => ({
    ...taskView(task),
    independence: task.reviewGate?.independence,
    spec: specs.get(task.taskId),
    state: progress?.tasks.get(task.taskId),
  }));
  const items = new Map<string, TeamleadAttention>();
  function add(item: Attention, ...identity: unknown[]) {
    const key = JSON.stringify([
      scope.environmentId,
      scope.leadThreadId,
      planVersion,
      item.kind,
      ...identity,
    ]);
    items.set(key, { ...item, key, scope, expectedRevision: revision });
  }
  const hold = lead && teamleadLeadHold(progress, lead);
  if (hold) add({ kind: "lead", hold }, hold);
  if (session.startApproval?.planVersion !== planVersion) add({ kind: "plan", planVersion });
  if (proposal && !proposal.stale)
    add({ kind: "plan", planVersion: proposal.planVersion }, proposal.planVersion);
  for (const { task, attempt, result, signoff, spec, state } of tasks) {
    if (spec?.cancelled) continue;
    const conflict = task.inputConflict;
    if (conflict)
      add(
        { kind: "conflict", taskId: task.taskId, conflict },
        task.taskId,
        conflict.inputs.map((input) => input.resultSha),
      );
    if (attempt && attempt.taskId === task.taskId) {
      const id = [task.taskId, attempt.attemptId];
      if (attempt.setup && !isTerminal(attempt.status)) add({ kind: "setup", attempt }, ...id);
      const outcome = teamleadOutcome(task, spec, current?.limits);
      // Until its prerequisites are accepted again, their own items stand for this task.
      if (outcome && state?.kind !== "blocked") {
        const { kind } = outcome;
        if (kind === "review" || kind === "changes-requested" || kind === "accept") {
          if (result) add({ kind, result }, ...id, result.resultSha);
        } else add({ kind, attempt }, ...id, result?.resultSha);
      }
      const approval = attempt.pendingApproval;
      if (approval)
        add({ kind: "permission", attempt, approval }, ...id, approval.runId, approval.requestId);
      for (const question of attempt.questions) {
        if (
          question.status === "pending" &&
          (question.blocking || question.ownership === "human-reserved")
        ) {
          add(
            {
              kind: "question",
              attempt,
              question,
              ownershipAction: ownershipAction(attempt, question),
            },
            ...id,
            question.child.environmentId,
            question.child.threadId,
            question.runId,
            question.requestId,
          );
        }
      }
    }
    const target = task.landingCheck?.target ?? task.landingAuthorization;
    if (target && signoff && signoff !== "authorized") {
      const { result: r, operation, repositoryId, destinationRef, destinationTipSha } = target;
      add(
        { kind: signoff, target },
        r.planVersion,
        r.taskId,
        r.attemptId,
        r.resultSha,
        operation,
        repositoryId,
        destinationRef,
        destinationTipSha,
      );
    }
  }
  return {
    session,
    plan: current,
    progress,
    hold,
    proposal,
    limits: current?.limits,
    tasks,
    needsYou: [...items.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
}
