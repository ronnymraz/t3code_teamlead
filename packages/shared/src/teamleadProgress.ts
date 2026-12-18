import {
  OrchestratorMcpTerminalDelegatedTaskStatus,
  type TeamleadAttempt,
  type TeamleadAttemptRef,
  type TeamleadInputConflict,
  type TeamleadLimits,
  type TeamleadResultRef,
  type TeamleadSession,
  type TeamleadStoredPlan,
  type TeamleadTask,
  type TeamleadTaskId,
  type TeamleadTaskSpec,
} from "@t3tools/contracts";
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
      readonly kind: "correct" | "retry" | "inputs-changed" | "limit" | "review" | "question";
      readonly attempt: TeamleadAttempt;
    }
  | { readonly kind: "conflict"; readonly conflict: TeamleadInputConflict }
);

/**
 * Who moves a task next. `starting` and `queued` are the server's own steps: a reservation,
 * a dependent's preparation or a reviewer dispatch, now or once a worker slot frees up.
 */
export type TeamleadTaskState =
  | { readonly kind: "accepted" | "cancelled" | "working" | "starting" | "queued" | "user" }
  | { readonly kind: "blocked"; readonly on: readonly TeamleadTaskId[] }
  | { readonly kind: "lead"; readonly decision: TeamleadLeadDecision["kind"] };

export interface TeamleadProgress {
  readonly status: "unapproved" | "halted" | "working" | "lead" | "user" | "complete" | "stranded";
  readonly tasks: ReadonlyMap<TeamleadTaskId, TeamleadTaskState>;
  readonly outcomes: ReadonlyMap<TeamleadTaskId, TeamleadOutcome>;
  readonly decisions: readonly TeamleadLeadDecision[];
  /**
   * The server has a step to take or a reviewer to follow. No active attempt row surfaces
   * either, so startup recovery must reconcile the session.
   */
  readonly serverStep: boolean;
}

function attemptKey(kind: string, attempt: TeamleadAttempt) {
  return [attempt.taskId, kind, attempt.planVersion, attempt.attemptId].join(":");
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
  let slots = plan.maxParallelism - session.tasks.filter(occupied).length;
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
      const lead = (kind: "correct" | "retry" | "limit" | "inputs-changed" | "review") =>
        decide({
          key:
            kind === "review"
              ? [attemptKey(kind, attempt), attempt.resultSha].join(":")
              : attemptKey(kind === "inputs-changed" ? "inputs" : kind, attempt),
          taskId,
          kind,
          attempt,
        });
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
      : any("working", "starting", "queued")
        ? "working"
        : any("lead")
          ? "lead"
          : any("user")
            ? "user"
            : states.every((state) => state.kind === "accepted" || state.kind === "cancelled")
              ? "complete"
              : "stranded";
  return {
    status,
    tasks,
    outcomes,
    decisions: approved ? decisions : [],
    serverStep: approved && !halted && serverStep,
  };
}
