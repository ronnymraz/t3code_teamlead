import {
  OrchestratorMcpTerminalDelegatedTaskStatus,
  type TeamleadAttempt,
  type TeamleadAttemptRef,
  type TeamleadInputConflict,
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

export function correctionLimitReached(task: TeamleadTask, cycles: number) {
  const attempt = task.currentAttempt;
  if (!attempt) return false;
  return (
    (failed(attempt) && (task.failureCount ?? 0) > cycles) ||
    (rejected(task, attempt) && (task.rejectionCount ?? 0) > cycles)
  );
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
): TeamleadProgress {
  const tasks = new Map<TeamleadTaskId, TeamleadTaskState>();
  const decisions: TeamleadLeadDecision[] = [];
  const approved =
    session.planVersion === plan.version &&
    session.startApproval?.planVersion === plan.version &&
    session.startApproval.confirmedBaseSha === plan.baseSha;
  const halted = !!session.halted;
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
  // A stopped attempt or a rejected result: the lead corrects it within its limits.
  const recover = (
    taskId: TeamleadTaskId,
    task: TeamleadTask,
    attempt: TeamleadAttempt,
    kind: "correct" | "retry",
  ): TeamleadTaskState => {
    // A cancelled attempt was stopped by a person or by the lead itself; neither needs a wake.
    if (!limits || attempt.status === "cancelled") return { kind: "user" };
    if (correctionLimitReached(task, limits.correctionCycles))
      return decide({ key: attemptKey("limit", attempt), taskId, kind: "limit", attempt });
    return decide({ key: attemptKey(kind, attempt), taskId, kind, attempt });
  };

  for (const spec of plan.tasks) {
    const { taskId } = spec;
    const task = rows.get(taskId);
    const attempt = task?.currentAttempt ?? null;
    const classify = (): TeamleadTaskState => {
      if (spec.cancelled) return { kind: "cancelled" };
      if (!task || userControlled(task)) return { kind: "user" };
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
      if (failed(attempt)) return recover(taskId, task, attempt, "retry");
      if (task.inputsChanged) {
        // Until every prerequisite has an accepted result again, the prerequisites move first.
        if (!dependencyInputs(session, spec)) return blocked();
        return limits
          ? decide({ key: attemptKey("inputs", attempt), taskId, kind: "inputs-changed", attempt })
          : { kind: "user" };
      }
      const gate = task.reviewGate;
      if (gate?.status === "pending") return start();
      if (reviewing(task)) {
        const reviewer = gate?.reviewer;
        return step(
          reviewer?.pendingApproval || reviewer?.questions.some((q) => q.status === "pending")
            ? { kind: "user" }
            : { kind: "working" },
        );
      }
      // A running gate whose reviewer stopped settles on the server's next pass.
      if (gate?.status === "running") return step({ kind: "starting" });
      if (rejected(task, attempt)) return recover(taskId, task, attempt, "correct");
      if (gate || task.review?.result.attemptId === attempt.attemptId || !attempt.resultSha)
        return { kind: "user" };
      return decide({
        key: [attemptKey("review", attempt), attempt.resultSha].join(":"),
        taskId,
        kind: "review",
        attempt,
      });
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
    decisions: approved ? decisions : [],
    serverStep: approved && !halted && serverStep,
  };
}
