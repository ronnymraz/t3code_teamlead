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
import {
  type TeamleadLeadHold,
  type TeamleadLeadThread,
  accepted as hasAcceptedResult,
  active,
  correctionLimitReached,
  correctionStep,
  currentReviewEvidence,
  reviewChecksSatisfied,
  teamleadLeadHold,
  teamleadOutcome,
  teamleadProgress,
  uncheckedApproval,
  userControlled,
} from "@t3tools/shared/teamleadProgress";

export type { TeamleadLeadThread };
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

/** The worker finished its turn and a question of it still waits for its answer. */
export function teamleadAwaitsAnswer(attempt: TeamleadAttempt) {
  return attempt.status === "completed" && attempt.questions.some((q) => q.status === "pending");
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

/** Current snapshot evidence only. A policy or a matching SHA alone cannot prove acceptance. */
function selectTeamleadVerification(task: TeamleadTask) {
  const { currentAttempt: attempt, reviewGate: gate } = task;
  const result =
    attempt?.resultSha && attempt.taskId === task.taskId
      ? {
          planVersion: attempt.planVersion,
          taskId: task.taskId,
          attemptId: attempt.attemptId,
          resultSha: attempt.resultSha,
        }
      : null;
  const settled = attempt?.status === "completed" && !active(attempt);
  const reviewer = gate?.reviewer;
  const verdict = reviewer?.verdict;
  const target = gate?.target;
  const identity = attempt?.resultIdentity;
  const matches = (ref: TeamleadResultRef) => !!result && sameResult(result, ref);
  function mismatchedEvidence() {
    if (attempt?.supersededBy) return true;
    if (task.acceptedResult && !matches(task.acceptedResult)) return true;
    if (task.review && !matches(task.review.result)) return true;
    if (gate?.status !== "settled") return false;
    if (target && !matches(target)) return true;
    if (
      target &&
      identity &&
      (identity.runId !== target.runId ||
        identity.branch !== target.branch ||
        identity.driver !== target.driver ||
        identity.model !== target.model)
    )
      return true;
    if (
      reviewer &&
      (reviewer.taskId !== task.taskId ||
        reviewer.supersededBy ||
        reviewer.delegationId === attempt?.delegationId ||
        reviewer.status !== "completed" ||
        active(reviewer))
    )
      return true;
    if (
      reviewer &&
      task.review?.reviewerDelegationId &&
      task.review.reviewerDelegationId !== reviewer.delegationId
    )
      return true;
    return (
      !!verdict &&
      (verdict.resultSha !== result?.resultSha || verdict.verdict !== task.review?.verdict)
    );
  }
  const mismatch = mismatchedEvidence();
  const stale = task.inputsChanged || mismatch;
  // Changed prerequisites invalidate approval, but retry still uses this result's findings.
  const review =
    !mismatch &&
    settled &&
    (!gate || gate.status === "settled") &&
    (!task.inputsChanged || task.review?.verdict === "changes-requested")
      ? task.review
      : null;
  const report =
    gate?.status === "settled" && reviewer && review?.reviewerDelegationId === reviewer.delegationId
      ? verdict
      : undefined;
  const accepted = !!result && !stale && hasAcceptedResult(task);
  const check = task.landingCheck;
  const landing = accepted && check && matches(check.target.result) ? check.landing : undefined;
  const unchecked = !accepted && report ? uncheckedApproval(task) : undefined;
  const verification = currentReviewEvidence(task) ? task.verification : undefined;
  const rechecking =
    verification?.run.status === "running" || verification?.run.status === "pending";
  const awaitingAutomatic =
    gate?.policy.autoAccept &&
    target &&
    report?.verdict === "approved" &&
    reviewChecksSatisfied(task);
  function acceptanceStatus() {
    if (stale) return "stale";
    if (accepted) {
      if (gate?.status === "waived") return "waived";
      const record = task.acceptance;
      if (record && matches(record.result)) {
        if (record.source === "automatic" && report?.verdict === "approved") return "automatic";
        if (record.source === "manual") return "manual";
      }
      return "unknown";
    }
    if (!task.acceptedResult && review?.verdict === "approved" && !awaitingAutomatic && !rechecking)
      return "required";
    return "pending";
  }
  return {
    result,
    settled,
    review,
    accepted,
    landing,
    landed: landing?.state === "landed",
    unchecked,
    acceptance: acceptanceStatus(),
    summary: review?.summary ?? report?.summary,
    checksNotRun: report?.checksNotRun,
    verification,
    rechecking,
  } as const;
}

function taskView(task: TeamleadTask) {
  const {
    currentAttempt: attempt,
    landingCheck: check,
    landingAuthorization: authorization,
  } = task;
  const verification = selectTeamleadVerification(task);
  const { result, settled, accepted } = verification;
  function signoffStatus() {
    if (!check) return authorization ? "stale" : null;
    // A claimed write survives a task reset or changed prerequisites until its outcome arrives.
    if (check.landing)
      return ({ claimed: "landing", submitted: "submitted", landed: "landed" } as const)[
        check.landing.state
      ];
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
  return {
    task,
    attempt,
    ...verification,
    signoff,
    revoke,
    authorize,
  } as const;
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
  | { kind: "control"; taskId: TeamleadTaskId; controlled: TeamleadTask }
  | {
      kind: "permission";
      reviewer: boolean;
      attempt: TeamleadAttempt;
      approval: NonNullable<TeamleadAttempt["pendingApproval"]>;
    }
  | {
      kind: "question";
      reviewer: boolean;
      attempt: TeamleadAttempt;
      question: TeamleadQuestion;
      ownershipAction: ReturnType<typeof ownershipAction> | null;
    }
  | {
      kind: "failure" | "limit" | "setup" | "review-blocked" | "inputs-changed" | "stopped";
      attempt: TeamleadAttempt;
    }
  | { kind: "conflict"; taskId: TeamleadTaskId; conflict: TeamleadInputConflict }
  | {
      kind: "review" | "changes-requested" | "accept";
      result: TeamleadResultRef;
      /** The reviewer approved but reported required checks that did not run, or did not say. */
      unchecked?: { readonly reason: string | undefined };
    }
  | { kind: "unimported-setup"; actionName: string; fileName: string }
  | { kind: "stale" | "blocked" | "requested"; target: TeamleadLandingTarget }
  | { kind: "lead"; hold: TeamleadLeadHold };

export type TeamleadAttention = Attention &
  Pick<TeamleadCommand, "scope" | "expectedRevision"> & {
    readonly key: string;
    readonly controlled?: TeamleadTask;
  };

export function attentionTaskId(item: TeamleadAttention) {
  if ("taskId" in item) return item.taskId;
  if ("attempt" in item) return item.attempt.taskId;
  if ("result" in item) return item.result.taskId;
  if ("target" in item) return item.target.result.taskId;
  return undefined;
}

/** A worktree setup action the project's `teamlead.json` declares and its settings lack. */
export interface TeamleadUnimportedSetup {
  readonly actionName: string;
  readonly fileName: string;
}

export function selectTeamlead(
  session: TeamleadSession,
  plan?: TeamleadStoredPlan,
  /** The lead's thread, where the team is shown beside it. */
  lead?: TeamleadLeadThread,
  /** Tasks whose decision the lead has not received yet (`TeamleadSnapshot.owed`). */
  owed: ReadonlyArray<TeamleadTaskId> = [],
  /** Shown while a plan waits for approval, since its workers' worktrees would skip setup. */
  setup?: TeamleadUnimportedSetup,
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
  const hold = lead && teamleadLeadHold(progress, lead, owed);
  const tasks = session.tasks.map((task) => ({
    ...taskView(task),
    independence: task.reviewGate?.independence,
    spec: specs.get(task.taskId),
    state: progress?.tasks.get(task.taskId),
    /** The lead has not received this task's decision, and a person must release it. */
    leadHeld: hold !== undefined && owed.includes(task.taskId),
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
  if (hold) add({ kind: "lead", hold }, hold);
  const unapproved = session.startApproval?.planVersion !== planVersion;
  const proposed = !!proposal && !proposal.stale;
  if (setup && (unapproved || proposed))
    add({ kind: "unimported-setup", ...setup }, setup.actionName);
  if (unapproved) add({ kind: "plan", planVersion });
  if (proposal && proposed)
    add({ kind: "plan", planVersion: proposal.planVersion }, proposal.planVersion);
  for (const { task, attempt, result, acceptance, unchecked, signoff, spec, state } of tasks) {
    // Cancelling a task in the plan does not stop its child or dismiss provider approvals.
    for (const member of [attempt, task.reviewGate?.reviewer]) {
      if (!member || member.taskId !== task.taskId) continue;
      const reviewer = member !== attempt;
      const id = [task.taskId, member.attemptId];
      const approval = member.pendingApproval;
      if (approval)
        add(
          { kind: "permission", attempt: member, approval, reviewer },
          ...id,
          approval.runId,
          approval.requestId,
        );
      if (spec?.cancelled) continue;
      for (const question of member.questions) {
        // Only a worker's questions can be handed to the lead.
        if (
          question.status === "pending" &&
          (reviewer ||
            question.blocking ||
            question.ownership === "human-reserved" ||
            teamleadAwaitsAnswer(member))
        ) {
          add(
            {
              kind: "question",
              reviewer,
              attempt: member,
              question,
              ownershipAction: reviewer ? null : ownershipAction(member, question),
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
      if (!outcome && result && state?.kind === "accepted" && acceptance === "stale")
        add({ kind: "review", result }, ...id, result.resultSha);
      // Until its prerequisites are accepted again, their own items stand for this task.
      const reassessing =
        state?.kind === "lead" &&
        state.decision === "correct" &&
        correctionStep(task) === "reassess";
      if (
        outcome &&
        !reassessing &&
        state?.kind !== "working" &&
        state?.kind !== "blocked" &&
        state?.kind !== "retrying"
      ) {
        const kind =
          typeof session.permissions?.retries === "number" &&
          correctionLimitReached(task, session.permissions.retries)
            ? "limit"
            : outcome.kind;
        if (kind === "accept") {
          if (result && (unchecked || acceptance === "stale"))
            add(
              { kind: "review", result, ...(unchecked && { unchecked }) },
              ...id,
              result.resultSha,
            );
          else if (result && acceptance === "required")
            add({ kind, result }, ...id, result.resultSha);
        } else if (kind === "review" || kind === "changes-requested") {
          if (result) add({ kind, result }, ...id, result.resultSha);
        } else add({ kind, attempt }, ...id, result?.resultSha);
      }
    }
    const target = task.landingCheck?.target ?? task.landingAuthorization;
    if (
      target &&
      signoff &&
      signoff !== "authorized" &&
      signoff !== "landed" &&
      signoff !== "landing" &&
      signoff !== "submitted"
    ) {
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
  // Keep release controls with the first request for their task. Distinct requests stay separate.
  const controlled = new Map(
    tasks
      .filter(({ task, spec }) => !spec?.cancelled && userControlled(task))
      .map(({ task }) => [task.taskId, task]),
  );
  for (const item of items.values()) {
    const id = attentionTaskId(item);
    const task = id && controlled.get(id);
    if (task) {
      items.set(item.key, { ...item, controlled: task });
      controlled.delete(task.taskId);
    }
  }
  for (const [taskId, task] of controlled) {
    add(
      { kind: "control", taskId, controlled: task },
      taskId,
      task.currentAttempt?.attemptId,
      task.reviewGate?.reviewer?.attemptId,
    );
  }
  return {
    session,
    plan: current,
    progress,
    complete:
      progress?.status === "complete" && tasks.every((row) => row.spec?.cancelled || row.accepted),
    hold,
    proposal,
    limits: current?.limits,
    tasks,
    needsYou: [...items.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
}
