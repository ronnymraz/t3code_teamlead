import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  OrchestratorMcpTerminalDelegatedTaskStatus,
  type TeamleadAttempt,
  type TeamleadAttemptRef,
  type TeamleadInputConflict,
  type TeamleadLimits,
  type TeamleadModelChoice,
  type TeamleadPermissions,
  independenceAllows,
  teamleadModelAllowed,
  type TeamleadResultRef,
  type TeamleadSession,
  type TeamleadStoredPlan,
  type TeamleadTask,
  type TeamleadTaskId,
  type TeamleadTaskSpec,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

// Pure TeamLead progress over a committed session and its plan. The server acts on it and the
// panel shows it, so both read the same answer to "who moves this task next".

/** The id of every message TeamLead queues on a lead's thread to wake it starts with this. */
export const teamleadWakePrefix = "message:teamlead-wake:";

const terminal = Schema.is(OrchestratorMcpTerminalDelegatedTaskStatus);

export function active(attempt: TeamleadAttempt) {
  return (
    !terminal(attempt.status) ||
    attempt.hasPendingChildRuns ||
    attempt.questions.some((q) => q.status === "pending") ||
    attempt.pendingApproval !== null ||
    attempt.workState !== "result_available"
  );
}

export function reviewing(task: TeamleadTask) {
  const reviewer = task.reviewGate?.reviewer;
  return !!reviewer && !task.reviewGate?.stopFailed && active(reviewer);
}

export function occupied(task: TeamleadTask) {
  return reviewing(task) || !!(task.currentAttempt && active(task.currentAttempt));
}

export function userControlled(task: TeamleadTask) {
  return task.currentAttempt?.control === "user" || task.reviewGate?.reviewer?.control === "user";
}

export function matchesAttempt(
  attempt: TeamleadAttempt | null,
  ref: TeamleadAttemptRef,
): attempt is TeamleadAttempt {
  return (
    attempt !== null &&
    attempt.planVersion === ref.planVersion &&
    attempt.taskId === ref.taskId &&
    attempt.attemptId === ref.attemptId
  );
}

// Older free-text reports have no check identity. Even full coverage of the plan cannot
// establish that an unlisted requirement was run.
export function reviewGapsMapped(task: TeamleadTask, ids: readonly string[]) {
  const report = task.reviewGate?.reviewer?.verdict?.checksNotRun;
  return (
    report === null ||
    (report !== undefined &&
      typeof report !== "string" &&
      report.length > 0 &&
      report.every(({ id }) => id !== null && ids.includes(id)))
  );
}

export function currentReviewEvidence(task: TeamleadTask) {
  const evidence = task.verification;
  return (
    evidence?.run.target.reviewRevision === task.review?.revision &&
    !!evidence &&
    evidence.run.target.workerRunId === task.currentAttempt?.resultIdentity?.runId &&
    evidence.run.target.dependencyDigest === (task.currentAttempt?.inputs?.digest ?? null) &&
    evidence.run.target.reviewerRunId === task.reviewGate?.reviewer?.childRunId &&
    evidence.run.target.reviewerDelegationId === task.reviewGate?.reviewer?.delegationId &&
    evidence.run.target.reviewerDelegationId === task.review?.reviewerDelegationId &&
    !!task.review?.requiredChecks?.length &&
    reviewGapsMapped(task, task.review.requiredChecks) &&
    evidence.run.target.required?.length === task.review.requiredChecks.length &&
    task.review.requiredChecks.every((id) =>
      evidence.run.target.required?.some((check) => check.id === id),
    ) &&
    Equal.equals(evidence.run.target.result, task.review?.result)
  );
}
function verifiedReview(task: TeamleadTask) {
  return task.verification?.status === "verified" && currentReviewEvidence(task);
}
export function reviewChecksSatisfied(task: TeamleadTask) {
  const evidence = task.verification;
  if (evidence && Equal.equals(evidence.run.target.result, task.review?.result)) {
    // A replacement reviewer cannot dismiss outstanding server failures or inherit passes.
    if (evidence.run.target.reviewRevision === task.review?.revision) return verifiedReview(task);
    if (evidence.status !== "verified") return false;
  }
  return task.reviewGate?.reviewer?.verdict?.checksNotRun === null;
}
export function accepted(task: TeamleadTask | undefined) {
  const result = task?.acceptedResult;
  const attempt = task?.currentAttempt;
  return !!(
    result &&
    attempt &&
    matchesAttempt(attempt, result) &&
    attempt.status === "completed" &&
    !active(attempt) &&
    attempt.resultSha === result.resultSha &&
    (task.reviewGate?.status === "waived" ||
      (task.review?.verdict === "approved" && Equal.equals(task.review.result, result)))
  );
}

/** The accepted results a dependent starts from, in dependsOn order, once all are accepted. */
export function dependencyInputs(session: TeamleadSession, spec: TeamleadTaskSpec) {
  const results: TeamleadResultRef[] = [];
  for (const id of spec.dependsOn) {
    const dependency = session.tasks.find((t) => t.taskId === id);
    if (!dependency?.acceptedResult || userControlled(dependency) || !accepted(dependency))
      return undefined;
    results.push(dependency.acceptedResult);
  }
  return results;
}

export function eligibleTask(session: TeamleadSession) {
  const tasks = new Map(session.tasks.map((task) => [task.taskId, task]));
  return (spec: TeamleadTaskSpec) => {
    const task = tasks.get(spec.taskId);
    return (
      !spec.cancelled &&
      task?.currentAttempt === null &&
      !task.inputConflict &&
      !!dependencyInputs(session, spec)
    );
  };
}

export const failed = (attempt: TeamleadAttempt) =>
  ["failed", "cancelled", "interrupted"].includes(attempt.status);

export function rejected(task: TeamleadTask, attempt: TeamleadAttempt) {
  const review = task.review;
  return (
    attempt.status === "completed" &&
    review?.verdict === "changes-requested" &&
    matchesAttempt(attempt, review.result) &&
    attempt.resultSha === review.result.resultSha
  );
}

/** A pending verdict on this exact result leaves its approval to a person. */
function pendingVerdict(task: TeamleadTask, attempt: TeamleadAttempt) {
  const review = task.review;
  return (
    review?.verdict === "pending" &&
    matchesAttempt(attempt, review.result) &&
    review.result.resultSha === attempt.resultSha
  );
}

/**
 * The assigned reviewer approved the recorded result but reported required checks that did not
 * run, or did not say (a verdict recorded before reviewers reported it). Only a person accepts
 * such a result; `reason` is the reviewer's report, absent when it did not say.
 */
export function uncheckedApproval(
  task: TeamleadTask,
): { readonly reason: string | undefined } | undefined {
  const gate = task.reviewGate;
  const reviewer = gate?.reviewer;
  const verdict = reviewer?.verdict;
  if (
    gate?.status !== "settled" ||
    verdict?.verdict !== "approved" ||
    reviewChecksSatisfied(task) ||
    task.review?.verdict !== "approved" ||
    task.review.reviewerDelegationId !== reviewer?.delegationId ||
    task.review.result.resultSha !== verdict.resultSha
  )
    return undefined;
  const report = verdict.checksNotRun;
  const reason =
    typeof report === "string"
      ? report
      : report?.map(({ id, reason }) => (id ?? "Unlisted check") + ": " + reason).join(", ");
  return {
    reason:
      (reviewGapsMapped(task, task.review.requiredChecks ?? []) &&
        task.verification?.outstanding.join(", ")) ||
      reason ||
      undefined,
  };
}

// A standing grant can name just the model. Once it lists any effort for that
// model, an omitted entry covers only the default, as it does in a concrete plan.
export function grantCoversModel(
  granted: readonly TeamleadModelChoice[],
  choice: TeamleadModelChoice,
) {
  const matches = granted.filter(
    (entry) =>
      entry.providerInstanceId === choice.providerInstanceId && entry.model === choice.model,
  );
  return matches.some((entry) => entry.effort)
    ? teamleadModelAllowed(matches, choice)
    : matches.length > 0;
}

export function totalTaskCap(grant: TeamleadPermissions) {
  return grant.totalTaskCap === undefined ? grant.limits.maxTasks : grant.totalTaskCap;
}

export function growthExtension(grant: TeamleadPermissions | undefined, plan: TeamleadStoredPlan) {
  if (!grant || coversPlan(grant, plan)) return;
  const previous = totalTaskCap(grant);
  const total = previous === null ? null : Math.max(plan.tasks.length, previous);
  const parallelism = Math.max(grant.maxParallelism, plan.maxParallelism);
  if (coversPlan({ ...grant, totalTaskCap: total, maxParallelism: parallelism }, plan))
    return { grant: grant.commandId, totalTaskCap: total, maxParallelism: parallelism };
}

export function coversPlan(permissions: TeamleadPermissions, plan: TeamleadStoredPlan) {
  const limits = plan.limits;
  const granted = permissions.limits;
  return (
    !!limits &&
    permissions.mode !== "supervised" &&
    plan.maxParallelism <= permissions.maxParallelism &&
    plan.tasks.length <= (totalTaskCap(permissions) ?? Infinity) &&
    limits.correctionCycles <= granted.correctionCycles &&
    (!granted.requireReview || limits.requireReview) &&
    (granted.autoAccept || !limits.autoAccept) &&
    independenceAllows(granted.reviewIndependence, limits.reviewIndependence) &&
    limits.workers.every((choice) => grantCoversModel(granted.workers, choice)) &&
    limits.reviewers.every((choice) => grantCoversModel(granted.reviewers, choice))
  );
}

// The scheduler, lead wakes, manual commands and panel all use this transition.
// A replacement review may supply missing evidence once per implementation.
export function correctionStep(task: TeamleadTask) {
  const a = task.currentAttempt;
  if (!a || task.acceptedResult || (task.counted !== a.attemptId && !rejected(task, a))) return;
  const d = task.diagnosis;
  const gate = task.reviewGate;
  const verdict = gate?.reviewer?.verdict;
  const current = d && d.attemptId === a.attemptId && d.reviewRevision === task.review?.revision;
  const occurrences = (current && d.occurrences) || task.rejectionCount || 1;
  const repeated = occurrences >= 2;
  if (!rejected(task, a)) {
    if (
      d?.attemptId === a.attemptId &&
      (d.blocker || (d.occurrences || task.rejectionCount || 0) >= 2) &&
      task.review?.verdict !== "approved"
    )
      return "blocked";
    return;
  }
  if (!gate && occurrences === 2 && task.review?.analysis?.strategy) return "retry";
  const independent =
    gate?.status === "settled" &&
    gate.independence &&
    gate.reviewer?.status === "completed" &&
    verdict?.verdict === "changes-requested" &&
    gate.reviewer.delegationId === task.review?.reviewerDelegationId &&
    verdict?.resultSha === a.resultSha;
  if (gate && (!independent || verdict?.checksNotRun !== null)) return "checks";
  if (current && d.blocker) return "blocked";
  if (!repeated) return "retry";
  if (!gate && occurrences === 2) return "analyze";
  if (!current || !independent || !verdict?.analysis || !d.occurrences)
    return current && d.requested ? "blocked" : "diagnose";
  if (d.reassessment?.reviewRevision === d.reviewRevision && d.reassessment.strategy)
    return "retry";
  if (
    occurrences >= 4 ||
    !verdict.analysis.strategy ||
    (occurrences >= 3 && triedStrategy(task, verdict.analysis.strategy))
  )
    return "reassess";
  return "retry";
}

export function triedStrategy(task: TeamleadTask, strategy: { id: string; change: string }) {
  const d = task.diagnosis;
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}]/gu, "");
  return (
    d?.open.some(
      (item) => item.lastFailure === d.reviewRevision && item.tried.includes(strategy.id),
    ) ||
    d?.recent.some((r) => r.strategy && normalize(r.strategy.change) === normalize(strategy.change))
  );
}

function canRetry(task: TeamleadTask, p: TeamleadPermissions) {
  const a = task.currentAttempt;
  if (
    !a ||
    occupied(task) ||
    userControlled(task) ||
    task.acceptedResult ||
    task.reviewGate?.status === "revoked"
  )
    return false;
  const count =
    a.status === "failed" ? task.failureCount : rejected(task, a) ? task.rejectionCount : undefined;
  return count !== undefined && (typeof p.retries !== "number" || count <= p.retries);
}

export function automaticRetry(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  task: TeamleadTask,
) {
  const p = session.permissions;
  const attempt = task.currentAttempt;
  if (
    !p ||
    !attempt ||
    task.retryHeld ||
    !session.startApproval ||
    session.halted ||
    task.inputsChanged ||
    task.inputConflict ||
    userControlled(task) ||
    occupied(task) ||
    task.acceptedResult ||
    !plan.tasks.some((spec) => spec.taskId === task.taskId && !spec.cancelled) ||
    !coversPlan(p, plan)
  )
    return;
  const { taskId, attemptId, planVersion } = attempt;
  const ref = { taskId, attemptId, planVersion };
  const step = correctionStep(task);
  if (canRetry(task, p) && (!step || step === "retry"))
    return {
      action: { _tag: "retry", attempt: ref } as const,
      count: attempt.status === "failed" ? (task.failureCount ?? 1) : (task.rejectionCount ?? 1),
    };
  const gate = task.reviewGate;
  if (
    (gate?.status !== "blocked" &&
      !(gate?.status === "settled" && step === "diagnose" && canRetry(task, p))) ||
    gate.stopFailed ||
    (gate.status === "blocked" &&
      task.diagnosis?.requested &&
      task.diagnosis.attemptId === attemptId) ||
    (gate.reasonCode === "review-failed" &&
      (gate.reviewer?.status === "cancelled" || gate.reviewer?.status === "interrupted")) ||
    !attempt.resultSha ||
    attempt.status !== "completed" ||
    (typeof p.retries === "number" && (task.reviewRetries ?? 0) >= p.retries)
  )
    return;
  return {
    action: {
      _tag: "attachReviewer",
      policy: gate.policy,
      result: { ...ref, resultSha: attempt.resultSha },
    } as const,
    count: step === "diagnose" ? (task.rejectionCount ?? 1) : (task.reviewRetries ?? 0) + 1,
  };
}

export function correctionLimitReached(task: TeamleadTask, cycles: number) {
  const attempt = task.currentAttempt;
  if (!attempt) return false;
  return (
    (failed(attempt) && (task.failureCount ?? 0) > cycles) ||
    (rejected(task, attempt) && (task.rejectionCount ?? 0) > cycles)
  );
}

/**
 * What a stopped or settled attempt needs next, by the one precedence the server and the panel
 * share. A reached limit is a person's and outranks changed prerequisites, which in turn
 * outrank a rejection: the task row still shows the changed prerequisites. Nothing is owed
 * while the attempt runs, a review gate is working or the result is accepted.
 */
export type TeamleadOutcome = {
  readonly kind:
    | "limit"
    | "failure"
    | "stopped"
    | "inputs-changed"
    | "review-blocked"
    | "changes-requested"
    | "accept"
    | "review";
  readonly attempt: TeamleadAttempt;
};

export function teamleadOutcome(
  task: TeamleadTask,
  spec: TeamleadTaskSpec | undefined,
  limits: TeamleadLimits | undefined,
): TeamleadOutcome | undefined {
  const attempt = task.currentAttempt;
  if (!attempt || attempt.taskId !== task.taskId || active(attempt)) return undefined;
  const outcome = (kind: TeamleadOutcome["kind"]) => ({ kind, attempt });
  if (limits && correctionLimitReached(task, limits.correctionCycles)) return outcome("limit");
  if (attempt.status === "failed" || attempt.status === "interrupted") return outcome("failure");
  if (attempt.status === "cancelled") return outcome("stopped");
  if (task.inputsChanged) return outcome("inputs-changed");
  if (accepted(task)) return undefined;
  const gate = task.reviewGate;
  if (gate?.status === "blocked" || gate?.status === "revoked") return outcome("review-blocked");
  if (gate && gate.status !== "settled") return undefined;
  if (rejected(task, attempt)) return outcome("changes-requested");
  const review = task.review;
  if (
    review &&
    matchesAttempt(attempt, review.result) &&
    review.result.resultSha === attempt.resultSha
  )
    // A pending verdict leaves the review to a person (`pendingVerdict`).
    return outcome(review.verdict === "approved" ? "accept" : "review");
  if (gate) return undefined;
  // An implementation that left its starting commit unchanged has nothing to review.
  const base = attempt.actualBaseSha ?? attempt.baseSha;
  if (
    !attempt.resultSha ||
    (spec?.worker.role === "implementation" && base !== undefined && attempt.resultSha === base)
  )
    return outcome("stopped");
  return outcome("review");
}

/**
 * A decision only the lead can take next. The key names one durable occurrence, so a session
 * that keeps needing the same decision never asks for it twice.
 */
export type TeamleadLeadDecision = {
  readonly key: string;
  readonly taskId: TeamleadTaskId;
} & (
  | {
      // A worker's own question reaches the lead through its delegated-task question wake.
      readonly correction?: ReturnType<typeof correctionStep>;
      readonly blocker?: string;
      readonly kind: "correct" | "retry" | "inputs-changed" | "limit" | "review" | "question";
      readonly attempt: TeamleadAttempt;
    }
  | { readonly kind: "conflict"; readonly conflict: TeamleadInputConflict }
);

/**
 * Progress the lead reports to the person without deciding anything: a task's accepted result, or
 * the whole team accepted. It reaches the lead the way a decision does, once per key.
 */
export type TeamleadMilestone = { readonly key: string } & (
  | {
      readonly kind: "parallelism";
      readonly slots: number;
      readonly blocked: readonly TeamleadTaskId[];
    }
  | {
      readonly kind: "accepted";
      readonly deliveryOutcome?: NonNullable<TeamleadTask["deliveryOutcome"]>;
      readonly taskId: TeamleadTaskId;
      readonly result: TeamleadResultRef;
      /** The approval this result was accepted on, unless its review gate was waived. */
      readonly review: TeamleadTask["review"];
      /** A person accepted it although its reviewer reported unrun checks, or did not say. */
      readonly unchecked?: { readonly reason: string | undefined };
    }
  | {
      readonly kind: "complete";
      readonly planVersion: number;
      readonly accepted: readonly TeamleadResultRef[];
      readonly publication?: TeamleadPermissions["publication"];
    }
);

/** What TeamLead tells a lead: a decision only it can take, or a milestone it reports. */
export type TeamleadLeadMessage = TeamleadLeadDecision | TeamleadMilestone;

export const isTeamleadMilestone = (message: TeamleadLeadMessage): message is TeamleadMilestone =>
  message.kind === "accepted" || message.kind === "complete" || message.kind === "parallelism";

/**
 * Who moves a task next. `starting` and `queued` are the server's own steps: a reservation,
 * a dependent's preparation or a reviewer dispatch, now or once a worker slot frees up.
 */
export type TeamleadTaskState =
  | {
      readonly kind:
        | "accepted"
        | "cancelled"
        | "working"
        | "starting"
        | "queued"
        | "user"
        | "retrying";
    }
  | { readonly kind: "blocked"; readonly on: readonly TeamleadTaskId[] }
  | { readonly kind: "lead"; readonly decision: TeamleadLeadDecision["kind"] };

export interface TeamleadProgress {
  readonly status: "unapproved" | "halted" | "working" | "lead" | "user" | "complete" | "stranded";
  readonly tasks: ReadonlyMap<TeamleadTaskId, TeamleadTaskState>;
  readonly outcomes: ReadonlyMap<TeamleadTaskId, TeamleadOutcome>;
  readonly decisions: readonly TeamleadLeadDecision[];
  /** Milestones of an approved team that is not halted, with their tasks not held by a person. */
  readonly milestones: readonly TeamleadMilestone[];
  /**
   * The server has a step to take or a reviewer to follow. No active attempt row surfaces
   * either, so startup recovery must reconcile the session.
   */
  readonly serverStep: boolean;
}

function attemptKey(kind: string, attempt: TeamleadAttempt) {
  return [attempt.taskId, kind, attempt.planVersion, attempt.attemptId].join(":");
}

export function workerLimit(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  ceiling?: number | null,
) {
  return Math.min(
    plan.maxParallelism,
    session.permissions?.workerCeiling ?? Infinity,
    ceiling ?? Infinity,
  );
}

// A lead can determine file ownership and genuine integration boundaries. The scheduler can
// only prove that ready work has drained and some unstarted deliverables still wait on inputs.
export function parallelismOpportunity(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  progress: TeamleadProgress,
  ceiling?: number | null,
): TeamleadMilestone | undefined {
  if (
    progress.status !== "working" ||
    progress.serverStep ||
    progress.decisions.length ||
    session.halted ||
    !session.permissions ||
    !coversPlan(session.permissions, plan) ||
    session.tasks.some(userControlled)
  )
    return;
  const used = session.tasks.filter(occupied).length;
  const slots = workerLimit(session, plan, ceiling) - used;
  if (!used || slots <= 0) return;
  const unstarted = new Set(
    session.tasks.filter((t) => !t.currentAttempt && !t.correction).map((t) => t.taskId),
  );
  const candidates = plan.tasks.filter(
    (t) => !t.serial && unstarted.has(t.taskId) && progress.tasks.get(t.taskId)?.kind === "blocked",
  );
  if (!candidates.length) return;
  const blocked = candidates.map((t) => t.taskId);
  return {
    kind: "parallelism",
    slots,
    blocked,
    key: JSON.stringify(["parallelism", slots, candidates.map((t) => [t.taskId, t.dependsOn])]),
  };
}

export function teamleadProgress(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  /** Derives what the lead would decide if the team were not halted and no person held a task. */
  options?: { readonly ignoreHolds?: boolean },
): TeamleadProgress {
  const tasks = new Map<TeamleadTaskId, TeamleadTaskState>();
  const decisions: TeamleadLeadDecision[] = [];
  const approved =
    session.planVersion === plan.version &&
    session.startApproval?.planVersion === plan.version &&
    session.startApproval.confirmedBaseSha === plan.baseSha;
  const ignoreHolds = options?.ignoreHolds === true;
  const halted = !!session.halted && !ignoreHolds;
  const limits = plan.limits;
  const rows = new Map(session.tasks.map((task) => [task.taskId, task]));
  const eligible = eligibleTask(session);
  let slots = workerLimit(session, plan) - session.tasks.filter(occupied).length;
  let serverStep = false;
  const step = (state: TeamleadTaskState): TeamleadTaskState => {
    serverStep = true;
    return state;
  };
  const start = (): TeamleadTaskState => {
    if (halted || slots <= 0) return { kind: halted ? "user" : "queued" };
    slots--;
    return step({ kind: "starting" });
  };
  const decide = (decision: TeamleadLeadDecision): TeamleadTaskState => {
    if (halted) return { kind: "user" };
    decisions.push(decision);
    return { kind: "lead", decision: decision.kind };
  };
  const outcomes = new Map<TeamleadTaskId, TeamleadOutcome>();

  for (const spec of plan.tasks) {
    const { taskId } = spec;
    const task = rows.get(taskId);
    const attempt = task?.currentAttempt ?? null;
    // A live reviewer is the server's to follow or retire, whatever its task shows.
    if (task && !userControlled(task) && (reviewing(task) || task.reviewGate?.status === "running"))
      serverStep = true;
    const outcome = task && !spec.cancelled ? teamleadOutcome(task, spec, limits) : undefined;
    if (outcome) outcomes.set(taskId, outcome);
    const classify = (): TeamleadTaskState => {
      if (spec.cancelled) return { kind: "cancelled" };
      if (!task || (!ignoreHolds && userControlled(task))) return { kind: "user" };
      if (accepted(task)) return { kind: "accepted" };
      if (task.inputConflict)
        return decide({
          key: [
            taskId,
            "conflict",
            task.inputConflict.inputTaskId,
            ...task.inputConflict.inputs.map((input) => input.resultSha),
          ].join(":"),
          taskId,
          kind: "conflict",
          conflict: task.inputConflict,
        });
      const blocked = (): TeamleadTaskState => {
        const on = spec.dependsOn.filter((id) => !accepted(rows.get(id)));
        // Accepted prerequisites under user control hold their dependents too.
        return { kind: "blocked", on: on.length ? on : spec.dependsOn };
      };
      if (!attempt) return eligible(spec) ? start() : blocked();
      if (active(attempt)) {
        const pending = attempt.questions.filter((q) => q.status === "pending");
        if (attempt.pendingApproval || pending.some((q) => q.ownership === "human-reserved"))
          return { kind: "user" };
        if (pending.some((q) => q.blocking))
          return decide({
            key: attemptKey("question", attempt),
            taskId,
            kind: "question",
            attempt,
          });
        return { kind: "working" };
      }
      if (
        task.verification &&
        task.verification.run.target.reviewRevision === task.review?.revision &&
        (task.verification.run.status === "running" || task.verification.run.status === "pending")
      )
        return { kind: "working" };
      if (task.retryHeld) return { kind: "user" };
      if (
        task.reviewGate?.status === "blocked" &&
        task.diagnosis?.requested &&
        task.diagnosis.attemptId === attempt.attemptId &&
        task.diagnosis.blocker &&
        !task.reviewGate.stopFailed &&
        !reviewing(task)
      ) {
        return decide({
          kind: "correct",
          attempt,
          taskId,
          correction: "blocked",
          blocker: task.diagnosis.blocker,
          key: attemptKey("diagnosis", attempt),
        });
      }
      if (!halted && approved && automaticRetry(session, plan, task))
        return step({ kind: "retrying" });
      if (
        typeof session.permissions?.retries === "number" &&
        correctionLimitReached(task, session.permissions.retries)
      )
        return { kind: "user" };
      const lead = (kind: "correct" | "retry" | "limit" | "inputs-changed" | "review") =>
        decide({
          // A correction answers one recorded rejection of one commit, so a later rejection,
          // of another commit or after an approval, is a new decision; so is the limit it reaches.
          key:
            kind === "review"
              ? [attemptKey(kind, attempt), attempt.resultSha].join(":")
              : kind === "correct" || (kind === "limit" && !failed(attempt))
                ? [attemptKey(kind, attempt), attempt.resultSha, task.review?.revision ?? ""].join(
                    ":",
                  )
                : attemptKey(kind === "inputs-changed" ? "inputs" : kind, attempt),
          taskId,
          kind,
          ...(kind === "correct" && {
            correction: correctionStep(task),
            ...(task.diagnosis?.blocker && { blocker: task.diagnosis.blocker }),
          }),
          attempt,
        });
      if (
        rejected(task, attempt) &&
        limits &&
        (outcome?.kind !== "limit" ||
          (session.permissions &&
            coversPlan(session.permissions, plan) &&
            canRetry(task, session.permissions)))
      ) {
        const step = correctionStep(task);
        if (step && step !== "retry") return lead("correct");
      }
      switch (outcome?.kind) {
        case "limit":
          // A cancelled attempt was stopped by a person or by the lead itself.
          return attempt.status === "cancelled" ? { kind: "user" } : lead("limit");
        case "failure":
          return limits ? lead("retry") : { kind: "user" };
        case "inputs-changed":
          // Until every prerequisite has an accepted result again, the prerequisites move first.
          if (!dependencyInputs(session, spec)) return blocked();
          return limits ? lead("inputs-changed") : { kind: "user" };
        case "changes-requested":
          return limits ? lead("correct") : { kind: "user" };
        case "review":
          return pendingVerdict(task, attempt) ? { kind: "user" } : lead("review");
        case undefined:
          break;
        default:
          return { kind: "user" };
      }
      const gate = task.reviewGate;
      if (gate?.status === "pending") return start();
      if (reviewing(task)) {
        const reviewer = gate?.reviewer;
        return reviewer?.pendingApproval || reviewer?.questions.some((q) => q.status === "pending")
          ? { kind: "user" }
          : { kind: "working" };
      }
      // A running gate whose reviewer stopped settles on the server's next pass.
      if (gate?.status === "running") return { kind: "starting" };
      return { kind: "user" };
    };
    tasks.set(taskId, classify());
  }

  const states = [...tasks.values()];
  const any = (...kinds: TeamleadTaskState["kind"][]) =>
    states.some((state) => kinds.includes(state.kind));
  const status = !approved
    ? "unapproved"
    : halted
      ? "halted"
      : any("working", "starting", "queued", "retrying")
        ? "working"
        : any("lead")
          ? "lead"
          : any("user")
            ? "user"
            : states.every((state) => state.kind === "accepted" || state.kind === "cancelled")
              ? "complete"
              : "stranded";
  const milestones: TeamleadMilestone[] = [];
  const results: TeamleadResultRef[] = [];
  for (const spec of plan.tasks) {
    const task = rows.get(spec.taskId);
    const result = task?.acceptedResult;
    if (tasks.get(spec.taskId)?.kind !== "accepted" || !task || !result) continue;
    results.push(result);
    const unchecked = uncheckedApproval(task);
    milestones.push({
      key: [
        spec.taskId,
        "accepted",
        result.planVersion,
        result.attemptId,
        result.resultSha,
        ...(verifiedReview(task) ? ["verified"] : []),
        ...(task.deliveryOutcome
          ? [task.deliveryOutcome.status, task.deliveryOutcome.grantCommandId]
          : []),
      ].join(":"),
      kind: "accepted",
      ...(task.deliveryOutcome && { deliveryOutcome: task.deliveryOutcome }),
      taskId: spec.taskId,
      result,
      review: task.reviewGate?.status === "waived" ? null : task.review,
      ...(unchecked && { unchecked }),
    });
  }
  // A team whose every task was cancelled has nothing to report or deliver.
  if (status === "complete" && results.length)
    milestones.push({
      // The accepted results name the completion, so a revision that keeps them is not a new one.
      key: `complete:${results
        .map((r) => `${r.taskId}@${r.resultSha}`)
        .sort()
        .join(",")}`,
      kind: "complete",
      planVersion: plan.version,
      accepted: results,
      ...(session.permissions?.publication &&
        coversPlan(session.permissions, plan) && { publication: session.permissions.publication }),
    });
  const live = approved && !halted;
  return {
    status,
    tasks,
    outcomes,
    decisions: approved ? decisions : [],
    milestones: live ? milestones : [],
    serverStep: live && serverStep,
  };
}

type StopRequest = Pick<
  Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_request" }>,
  "type" | "status" | "startedAt" | "updatedAt"
>;

/** What of the lead's own thread decides whether its decisions reach it. */
export interface TeamleadLeadThread {
  readonly interactionMode: OrchestrationV2AppThread["interactionMode"];
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "status" | "queueHeld" | "userMessageId" | "requestedAt" | "startedAt">
  >;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "scheduledTaskId">
  >;
  readonly turnItems: ReadonlyArray<
    StopRequest | { readonly type: Exclude<OrchestrationV2TurnItem["type"], StopRequest["type"]> }
  >;
}

export type TeamleadLeadHold = "stopped" | "held" | "plan";

/**
 * Why a decision the lead has not received waits for a person. Its wake is held after a Stop until
 * a person's message, or after a cut or failed turn or a paused queue until a message or Resume, or
 * waits in plan mode. A queued wake alone is no hold: it can stand for a decision the lead already
 * received, or for one a person's own hold withholds.
 */
export function teamleadLeadHold(
  progress: TeamleadProgress | undefined,
  lead: TeamleadLeadThread,
  /** Tasks whose decision the lead has not received yet, as the server reports them. */
  owed: ReadonlyArray<TeamleadTaskId>,
): TeamleadLeadHold | undefined {
  if (!progress?.decisions.some((d) => d.kind !== "question" && owed.includes(d.taskId)))
    return undefined;
  return teamleadThreadHold(lead);
}

/** What of the lead's own thread holds a decision it has not received (`teamleadLeadHold`). */
export function teamleadThreadHold(lead: TeamleadLeadThread): TeamleadLeadHold | undefined {
  const wakes = lead.runs.filter(
    (run) => run.status === "queued" && run.userMessageId.startsWith(teamleadWakePrefix),
  );
  if (!wakes.length) return undefined;
  // A Stop holds a queued wake until a person's message, also one Resume let go.
  if (stopHolds(lead)) return "stopped";
  if (wakes.some((run) => run.queueHeld === true)) return "held";
  return lead.interactionMode === "plan" ? "plan" : undefined;
}

// As at turn start: a Stop holds until a person's message is sent after the last Stop.
function stopHolds(lead: TeamleadLeadThread) {
  let last: DateTime.Utc | undefined;
  for (const item of lead.turnItems) {
    if (item.type !== "run_interrupt_request" || item.status === "cancelled") continue;
    const at = item.startedAt ?? item.updatedAt;
    last = last === undefined ? at : DateTime.max(last, at);
  }
  if (last === undefined) return false;
  const since = last;
  const byPerson = new Set(
    lead.messages.flatMap((message) =>
      message.createdBy === "user" && message.scheduledTaskId === undefined ? [message.id] : [],
    ),
  );
  return !lead.runs.some(
    (run) =>
      !(run.status === "cancelled" && run.startedAt === null) &&
      !DateTime.isLessThan(run.requestedAt, since) &&
      byPerson.has(run.userMessageId),
  );
}
