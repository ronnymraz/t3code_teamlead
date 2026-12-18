import { OrchestratorMcpTerminalDelegatedTaskStatus } from "@t3tools/contracts";
import type {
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
import { teamleadProgress } from "@t3tools/shared/teamleadProgress";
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
  | { kind: "stale" | "blocked" | "requested"; target: TeamleadLandingTarget };

export type TeamleadAttention = Attention &
  Pick<TeamleadCommand, "scope" | "expectedRevision"> & { readonly key: string };

export function selectTeamlead(session: TeamleadSession, plan?: TeamleadStoredPlan) {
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
  if (session.startApproval?.planVersion !== planVersion) add({ kind: "plan", planVersion });
  if (proposal && !proposal.stale)
    add({ kind: "plan", planVersion: proposal.planVersion }, proposal.planVersion);
  const limit = current?.limits?.correctionCycles;
  for (const { task, attempt, settled, result, review, accepted, signoff, spec } of tasks) {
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
      const failed = attempt.status === "failed" || attempt.status === "interrupted";
      if (
        limit !== undefined &&
        (task.failureCount ?? 0) > limit &&
        (failed || attempt.status === "cancelled")
      )
        add({ kind: "limit", attempt }, ...id);
      else if (failed) add({ kind: "failure", attempt }, ...id);
      // Nobody moves a stopped attempt or one that finished without a commit until a person does.
      else if (!task.inputsChanged && (attempt.status === "cancelled" || (settled && !result)))
        add({ kind: "stopped", attempt }, ...id);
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
      const status = task.reviewGate?.status;
      // Its result cannot be accepted until a retry starts from the current prerequisites.
      if (task.inputsChanged) {
        if (isTerminal(attempt.status)) add({ kind: "inputs-changed", attempt }, ...id);
      } else if (status === "blocked" || (status === "revoked" && settled)) {
        add({ kind: "review-blocked", attempt }, ...id, result?.resultSha);
      } else if (settled && result && !accepted && (!status || status === "settled")) {
        const kind =
          review?.verdict === "approved"
            ? "accept"
            : review?.verdict === "changes-requested"
              ? "changes-requested"
              : "review";
        if (
          kind === "changes-requested" &&
          limit !== undefined &&
          (task.rejectionCount ?? 0) > limit
        )
          add({ kind: "limit", attempt }, ...id, result.resultSha);
        else add({ kind, result }, ...id, result.resultSha);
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
    proposal,
    limits: current?.limits,
    tasks,
    needsYou: [...items.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
}
