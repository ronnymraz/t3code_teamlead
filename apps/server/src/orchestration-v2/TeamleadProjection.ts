import {
  OrchestratorMcpTerminalDelegatedTaskStatus,
  TeamleadError,
  type RunId,
  type TeamleadAttempt,
  type TeamleadAttemptRef,
  type TeamleadCommand,
  type TeamleadLandingCheck,
  type TeamleadPlan,
  type TeamleadQuestionRef,
  type TeamleadResultRef,
  type TeamleadSession,
  type TeamleadTask,
  type TeamleadTaskId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

const isTeamleadError = Schema.is(TeamleadError);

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

function emptyTask(taskId: TeamleadTaskId): TeamleadTask {
  return {
    taskId,
    currentAttempt: null,
    review: null,
    acceptedResult: null,
    landingCheck: null,
    landingAuthorization: null,
  };
}

function invalid(message: string) {
  return new TeamleadError({ code: "invalid-transition", message });
}

function matches(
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

function sameQuestion(a: TeamleadQuestionRef, b: TeamleadQuestionRef) {
  return a.requestId === b.requestId && a.runId === b.runId && Equal.equals(a.child, b.child);
}

function replace(session: TeamleadSession, task: TeamleadTask): TeamleadSession {
  return {
    ...session,
    tasks: session.tasks.map((old) => (old.taskId === task.taskId ? task : old)),
  };
}

function resultTask(session: TeamleadSession, ref: TeamleadResultRef) {
  const task = session.tasks.find((t) => t.taskId === ref.taskId);
  const attempt = task?.currentAttempt;
  if (
    !task ||
    !attempt ||
    !matches(attempt, ref) ||
    attempt.resultSha !== ref.resultSha ||
    attempt.status !== "completed" ||
    active(attempt)
  ) {
    return new TeamleadError({
      code: "stale-result",
      message: "Result does not match the current completed attempt.",
    });
  }
  return task;
}

export function projectCommand(
  previous: TeamleadSession | null,
  command: TeamleadCommand,
  plan: TeamleadPlan,
): TeamleadSession | TeamleadError {
  const { action, scope } = command;
  if (action._tag === "propose") {
    if (
      plan.version <= (previous?.planVersion ?? 0) ||
      previous?.tasks.some((t) => t.currentAttempt && active(t.currentAttempt))
    ) {
      return invalid("A new plan requires a higher version and no active attempts.");
    }
    return {
      scope,
      revision: command.expectedRevision + 1,
      planVersion: plan.version,
      startApproval: null,
      tasks: plan.tasks.map((t) => emptyTask(t.taskId)),
    };
  }
  if (!previous) return invalid("Propose a plan first.");
  const session = { ...previous, revision: previous.revision + 1 };
  switch (action._tag) {
    case "approveAndStart":
      if (action.planVersion !== plan.version || session.startApproval)
        return invalid("Plan is stale or already approved.");
      if (action.confirmedBaseSha !== plan.baseSha)
        return new TeamleadError({
          code: "base-mismatch",
          message: "Approval requires the proposed base.",
        });
      return {
        ...session,
        startApproval: { planVersion: plan.version, confirmedBaseSha: plan.baseSha },
      };
    case "decide":
      return action.decision.taskId &&
        !session.tasks.some((t) => t.taskId === action.decision.taskId)
        ? invalid("Decision references an unknown task.")
        : session;
    case "cancel":
    case "retry":
    case "reserveQuestion":
    case "releaseQuestion": {
      const task = session.tasks.find((t) => t.taskId === action.attempt.taskId);
      if (!task || !matches(task.currentAttempt, action.attempt))
        return invalid("Attempt is no longer current.");
      const attempt = task.currentAttempt;
      if (action._tag === "cancel")
        return active(attempt) ? session : invalid("Attempt has finished.");
      if (action._tag === "retry") {
        if (active(attempt) || task.acceptedResult)
          return invalid("Cannot retry an active or accepted attempt.");
        return replace(session, emptyTask(task.taskId));
      }
      const question = attempt.questions.find((q) => sameQuestion(q, action.question));
      if (!question || question.status !== "pending")
        return invalid("Question is no longer pending.");
      const ownership = action._tag === "reserveQuestion" ? "human-reserved" : "lead-answerable";
      if (question.ownership === ownership) return invalid("Question already has this owner.");
      return replace(session, {
        ...task,
        currentAttempt: {
          ...attempt,
          questions: attempt.questions.map((q) => (q === question ? { ...q, ownership } : q)),
        },
      });
    }
    case "review": {
      const task = resultTask(session, action.review.result);
      if (isTeamleadError(task)) return task;
      if (task.acceptedResult) return invalid("Result already accepted.");
      const reviewer = action.review.reviewerDelegationId;
      if (reviewer !== undefined) {
        const source = session.tasks.find(
          (t) => t.currentAttempt?.delegationId === reviewer,
        )?.currentAttempt;
        if (
          !source ||
          source.taskId === task.taskId ||
          source.status !== "completed" ||
          active(source) ||
          !plan.tasks.some((t) => t.taskId === source.taskId && t.worker.role === "review")
        )
          return invalid("Reviewer must identify a completed review worker in this plan.");
      }
      return replace(session, { ...task, review: action.review });
    }
    case "accept": {
      const task = resultTask(session, action.result);
      if (isTeamleadError(task)) return task;
      if (
        task.acceptedResult ||
        task.review?.verdict !== "approved" ||
        !Equal.equals(task.review.result, action.result)
      )
        return invalid("Approve a review of this exact result before accepting it once.");
      return replace(session, { ...task, acceptedResult: action.result });
    }
    case "checkLanding":
    case "authorizeLanding":
    case "revokeLanding": {
      const task = resultTask(session, action.target.result);
      if (isTeamleadError(task)) return task;
      if (action._tag === "checkLanding")
        return Equal.equals(task.landingAuthorization, action.target)
          ? session
          : replace(session, { ...task, landingCheck: null, landingAuthorization: null });
      if (action._tag === "revokeLanding") {
        if (!Equal.equals(task.landingAuthorization, action.target))
          return invalid("Authorization does not match this target.");
        return replace(session, { ...task, landingAuthorization: null });
      }
      if (
        !Equal.equals(task.acceptedResult, action.target.result) ||
        task.landingCheck?.status !== "ready" ||
        !Equal.equals(task.landingCheck.target, action.target)
      ) {
        return new TeamleadError({
          code: "landing-blocked",
          message: "Authorization requires the accepted result and matching ready check.",
        });
      }
      return replace(session, { ...task, landingAuthorization: action.target });
    }
  }
}

export function projectCheck(session: TeamleadSession, check: TeamleadLandingCheck) {
  const task = resultTask(session, check.target.result);
  if (isTeamleadError(task)) return task;
  return replace(
    { ...session, revision: session.revision + 1 },
    {
      ...task,
      landingCheck: check,
      landingAuthorization:
        check.status === "ready" && Equal.equals(task.landingAuthorization, check.target)
          ? task.landingAuthorization
          : null,
    },
  );
}

export function accepted(task: TeamleadTask | undefined) {
  const result = task?.acceptedResult;
  const attempt = task?.currentAttempt;
  return !!(
    result &&
    attempt &&
    matches(attempt, result) &&
    attempt.status === "completed" &&
    !active(attempt) &&
    attempt.resultSha === result.resultSha &&
    task.review?.verdict === "approved" &&
    Equal.equals(task.review.result, result)
  );
}

function eligibleTask(session: TeamleadSession) {
  const tasks = new Map(session.tasks.map((task) => [task.taskId, task]));
  return (spec: TeamleadPlan["tasks"][number]) =>
    tasks.get(spec.taskId)?.currentAttempt === null &&
    spec.dependsOn.every((id) => accepted(tasks.get(id)));
}

export function launchable(session: TeamleadSession, plan: TeamleadPlan) {
  return (
    session.startApproval !== null &&
    !session.tasks.some((t) => t.currentAttempt && active(t.currentAttempt)) &&
    plan.tasks.some(eligibleTask(session))
  );
}

export function projectAttempt(
  session: TeamleadSession,
  plan: TeamleadPlan,
  attempt: TeamleadAttempt,
  reserve: boolean,
  continuationRuns: ReadonlySet<RunId>,
) {
  const spec = plan.tasks.find((t) => t.taskId === attempt.taskId);
  const task = session.tasks.find((t) => t.taskId === attempt.taskId);
  if (
    !spec ||
    !task ||
    attempt.planVersion !== plan.version ||
    session.startApproval?.planVersion !== plan.version ||
    session.startApproval.confirmedBaseSha !== plan.baseSha ||
    attempt.providerInstanceId !== spec.worker.providerInstanceId ||
    attempt.model !== spec.worker.model
  ) {
    return invalid("Attempt does not match the approved task.");
  }
  if (attempt.actualBaseSha !== undefined && attempt.actualBaseSha !== plan.baseSha) {
    return new TeamleadError({
      code: "base-mismatch",
      message: "Attempt base differs from the approved plan.",
    });
  }
  const old = task.currentAttempt;
  if (reserve) {
    if (
      old ||
      attempt.status !== "queued" ||
      attempt.child ||
      attempt.childRunId ||
      attempt.resultSha ||
      attempt.actualBaseSha ||
      attempt.hasPendingChildRuns ||
      attempt.questions.some((q) => q.status === "pending") ||
      attempt.pendingApproval !== null ||
      attempt.workState !== "working"
    )
      return invalid("Expected a fresh queued reservation.");
    if (
      session.tasks.filter((t) => t.currentAttempt && active(t.currentAttempt)).length >=
      plan.maxParallelism
    )
      return invalid("Parallelism limit reached.");
    if (!eligibleTask(session)(spec)) return invalid("Dependencies have not been accepted.");
  } else if (
    !matches(old, attempt) ||
    old.delegationId !== attempt.delegationId ||
    (old.child && !Equal.equals(old.child, attempt.child)) ||
    (old.childRunId && old.childRunId !== attempt.childRunId) ||
    (old.actualBaseSha && old.actualBaseSha !== attempt.actualBaseSha) ||
    (!active(old) &&
      old.status !== "completed" &&
      (old.status !== attempt.status || active(attempt))) ||
    (old.status !== "queued" && attempt.status === "queued")
  ) {
    return invalid("Attempt identity or terminal state changed.");
  }
  const ownsRun = (id: RunId) => id === attempt.childRunId || continuationRuns.has(id);
  if (
    (attempt.child &&
      (attempt.child.environmentId !== spec.worker.environmentId ||
        (attempt.child.environmentId === session.scope.environmentId &&
          attempt.child.threadId === session.scope.leadThreadId))) ||
    (!attempt.child && attempt.childRunId) ||
    ((attempt.status === "running" ||
      attempt.status === "waiting" ||
      attempt.status === "completed") &&
      !attempt.childRunId) ||
    (attempt.resultSha && (!attempt.childRunId || !attempt.actualBaseSha)) ||
    (attempt.pendingApproval && !ownsRun(attempt.pendingApproval.runId))
  ) {
    return invalid("Attempt child, result or approval does not match its run.");
  }
  const seen = new Set<string>();
  for (const q of attempt.questions) {
    if (
      !Equal.equals(q.child, attempt.child) ||
      !ownsRun(q.runId) ||
      seen.has(q.requestId) ||
      q.requestId === attempt.pendingApproval?.requestId
    )
      return invalid("Question does not identify a distinct request on the child run.");
    seen.add(q.requestId);
    const prior = old?.questions.find((p) => p.requestId === q.requestId);
    if (
      prior &&
      (!sameQuestion(prior, q) ||
        q.ownership !== prior.ownership ||
        (prior.status === "resolved" && q.status !== "resolved"))
    ) {
      return invalid("Question ownership or resolution changed outside its transition.");
    }
  }
  if (old?.questions.some((q) => q.status === "pending" && !seen.has(q.requestId))) {
    return invalid("Resolve pending questions before removing them.");
  }
  // SQLite JSON omits optional fields explicitly set to undefined by the delegate adapter.
  const observation = Object.fromEntries(
    Object.entries(attempt).filter(([, value]) => value !== undefined),
  );
  if (Equal.equals(old, observation)) return session;
  return replace(
    { ...session, revision: session.revision + 1 },
    {
      ...(old?.resultSha !== attempt.resultSha || active(attempt) || attempt.status !== "completed"
        ? emptyTask(task.taskId)
        : task),
      currentAttempt: attempt,
    },
  );
}
