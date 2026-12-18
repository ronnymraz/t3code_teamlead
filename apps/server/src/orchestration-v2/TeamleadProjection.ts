import {
  OrchestratorMcpTerminalDelegatedTaskStatus,
  TeamleadError,
  teamleadIndependence,
  independenceAllows,
  reviewMinimum,
  type RunId,
  type TeamleadActor,
  type TeamleadAttempt,
  type TeamleadAttemptRef,
  type TeamleadCommand,
  type TeamleadLandingCheck,
  TeamleadPlan,
  teamleadModelAllowed,
  type TeamleadQuestionRef,
  type TeamleadResultRef,
  type TeamleadReviewGate,
  type TeamleadReviewTarget,
  type TeamleadSession,
  type TeamleadTask,
  type TeamleadTaskId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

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

export function reviewing(task: TeamleadTask) {
  const reviewer = task.reviewGate?.reviewer;
  return !!reviewer && !task.reviewGate?.stopFailed && active(reviewer);
}

export function reviewAssignment(gate: TeamleadReviewGate) {
  return Struct.omit(gate, ["status", "independence", "reasonCode", "reason"]);
}

export function occupied(task: TeamleadTask) {
  return reviewing(task) || !!(task.currentAttempt && active(task.currentAttempt));
}

export function userControlled(task: TeamleadTask) {
  return task.currentAttempt?.control === "user" || task.reviewGate?.reviewer?.control === "user";
}

export function reviewTarget(attempt: TeamleadAttempt) {
  const { planVersion, taskId, attemptId, resultSha, resultIdentity } = attempt;
  return attempt.status === "completed" && !active(attempt) && resultIdentity && resultSha
    ? { planVersion, taskId, attemptId, resultSha, ...resultIdentity }
    : undefined;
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

export function permits(
  action: TeamleadCommand["action"],
  actor: TeamleadActor,
  scope: TeamleadSession["scope"],
) {
  const lead = actor.kind === "agent" && actor.id === scope.leadThreadId;
  if (action._tag === "propose") return lead;
  if (actor.kind === "user") return true;
  if (!lead) return false;
  if (action._tag === "review")
    return action.review.verdict !== "approved" && !action.review.reviewerDelegationId;
  return ["accept", "decide", "checkLanding"].includes(action._tag);
}

const isPlan = Schema.is(TeamleadPlan);

function validateRevision(current: TeamleadPlan, next: TeamleadPlan, session: TeamleadSession) {
  if (!isPlan(next)) return invalid("Tasks must fit the proposed limits.");
  const specs = new Map(next.tasks.map((spec) => [spec.taskId, spec]));
  const tasks = new Map(session.tasks.map((task) => [task.taskId, task]));
  for (const spec of current.tasks) {
    const replacement = specs.get(spec.taskId);
    if (!replacement) return invalid("A revision must keep every approved task ID.");
    const task = tasks.get(spec.taskId);
    if (!task) return invalid("Missing approved task.");
    const attempt = task.currentAttempt;
    const editable =
      !occupied(task) &&
      !task.acceptedResult &&
      !userControlled(task) &&
      (!attempt ||
        ["failed", "cancelled", "interrupted"].includes(attempt.status) ||
        (task.review?.verdict === "changes-requested" &&
          matches(attempt, task.review.result) &&
          attempt.resultSha === task.review.result.resultSha));
    if (!editable && !Equal.equals(spec, replacement))
      return invalid("Cannot edit an active, controlled, accepted or unreviewed task.");
  }
}

function tasksForPlan(plan: TeamleadPlan, session: TeamleadSession | null) {
  const tasks = new Map(session?.tasks.map((task) => [task.taskId, task]));
  return plan.tasks.map(({ taskId }) => tasks.get(taskId) ?? emptyTask(taskId));
}

function count(
  task: TeamleadTask,
  attemptId: TeamleadAttempt["attemptId"],
  counter: "rejectionCount",
) {
  if (task.counted === attemptId) return task;
  return { ...task, counted: attemptId, [counter]: (task[counter] ?? 0) + 1 };
}

export const startSha = (attempt: TeamleadAttempt) => attempt.baseSha;

export function controlError(
  session: TeamleadSession | null,
  action: TeamleadCommand["action"],
  actor: TeamleadActor,
) {
  const human = actor.kind === "user";
  if (
    !human &&
    ["takeControl", "releaseControl", "halt", "resume", "declineProposal"].includes(action._tag)
  )
    return new TeamleadError({
      code: "forbidden",
      message: "Only a user can change team control.",
    });
  if (!session) return;
  if (session.halted && (!human || ["retry", "approveAndStart", "propose"].includes(action._tag)))
    return new TeamleadError({ code: "forbidden", message: "Resume the team first." });
  const controlled = session.tasks.some((task) => {
    if (!userControlled(task)) return false;
    switch (action._tag) {
      case "propose":
        return true;
      case "retry":
        return task.taskId === action.attempt.taskId;
      case "attachReviewer":
        return (
          task.reviewGate?.reviewer?.control === "user" && task.taskId === action.result.taskId
        );
      case "review":
        return (
          !human &&
          (task.taskId === action.review.result.taskId ||
            task.currentAttempt?.delegationId === action.review.reviewerDelegationId)
        );
      case "accept":
        return !human && task.taskId === action.result.taskId;
      case "decide":
        return !human && task.taskId === action.decision.taskId;
      case "checkLanding":
        return !human && task.taskId === action.target.result.taskId;
      default:
        return false;
    }
  });
  if (controlled)
    return new TeamleadError({ code: "forbidden", message: "Release worker control first." });
}

export function projectCommand(
  previous: TeamleadSession | null,
  command: TeamleadCommand,
  plan: TeamleadPlan,
  actor: TeamleadActor,
  currentPlan: TeamleadPlan,
): TeamleadSession | TeamleadError {
  const blocked = controlError(previous, command.action, actor);
  if (blocked) return blocked;
  const { action, scope } = command;
  if (action._tag === "propose") {
    if (previous?.startApproval) {
      const error = validateRevision(currentPlan, plan, previous);
      return (
        error ?? { ...previous, revision: previous.revision + 1, proposedPlanVersion: plan.version }
      );
    }
    return {
      scope,
      revision: command.expectedRevision + 1,
      planVersion: plan.version,
      startApproval: null,
      halted: false,
      tasks: tasksForPlan(plan, previous),
    };
  }
  if (!previous) return invalid("Propose a plan first.");
  const session = { ...previous, revision: previous.revision + 1 };
  switch (action._tag) {
    case "halt":
    case "resume": {
      if (!session.startApproval || session.planVersion !== action.planVersion)
        return invalid("Control requires the current approved plan.");
      const halted = action._tag === "halt";
      if (!!session.halted === halted) return invalid("Team already has this state.");
      return { ...session, halted };
    }
    case "declineProposal": {
      if (action.planVersion !== session.proposedPlanVersion)
        return invalid("No matching proposal to decline.");
      const { proposedPlanVersion: _declined, ...rest } = session;
      return rest;
    }
    case "approveAndStart": {
      const { proposedPlanVersion, ...rest } = session;
      if (
        action.planVersion !== plan.version ||
        (session.startApproval
          ? proposedPlanVersion !== plan.version || plan.version <= session.planVersion
          : plan.version !== session.planVersion)
      )
        return invalid("Plan is stale or already approved.");
      if (session.startApproval) {
        const error = validateRevision(currentPlan, plan, session);
        if (error) return error;
      }
      if (action.confirmedBaseSha !== plan.baseSha)
        return new TeamleadError({
          code: "base-mismatch",
          message: "Approval requires the proposed base.",
        });
      if (plan.tasks.some((spec) => spec.reviewer) && !action.confirmReviewers)
        return invalid("Confirm the assigned reviewers before starting.");
      return {
        ...rest,
        planVersion: plan.version,
        tasks: tasksForPlan(plan, session),
        startApproval: {
          planVersion: plan.version,
          confirmedBaseSha: plan.baseSha,
          ...(action.confirmReviewers && { confirmReviewers: true }),
        },
      };
    }
    case "attachReviewer": {
      const task = resultTask(session, action.result);
      if (isTeamleadError(task)) return task;
      const spec = plan.tasks.find((t) => t.taskId === task.taskId);
      if (
        !session.startApproval ||
        spec?.worker.role !== "implementation" ||
        task.acceptedResult ||
        reviewing(task) ||
        (task.reviewGate && !["revoked", "blocked"].includes(task.reviewGate.status)) ||
        (plan.limits &&
          (!teamleadModelAllowed(plan.limits.reviewers, action.policy) ||
            action.policy.autoAccept !== plan.limits.autoAccept))
      )
        return invalid("Attach a separate reviewer to an unaccepted implementation result.");
      return replace(session, {
        ...task,
        review: null,
        reviewGate: { policy: action.policy, status: "pending" },
      });
    }
    case "acceptWithoutReview": {
      const task = resultTask(session, action.result);
      if (isTeamleadError(task)) return task;
      const gate = task.reviewGate;
      if (
        !gate ||
        (gate.status !== "revoked" && gate.status !== "blocked") ||
        task.acceptedResult ||
        reviewing(task)
      )
        return invalid("Only a blocked or revoked review can be waived.");
      return replace(session, {
        ...task,
        review: null,
        reviewGate: { ...gate, status: "waived" },
        acceptedResult: action.result,
      });
    }
    case "revokeReviewer": {
      const task = session.tasks.find((t) => t.taskId === action.attempt.taskId);
      if (
        !task?.reviewGate ||
        task.acceptedResult ||
        !matches(task.currentAttempt, action.attempt) ||
        task.reviewGate.status === "revoked"
      )
        return invalid("No current reviewer to revoke.");
      return replace(session, {
        ...task,
        review: null,
        reviewGate: { ...reviewAssignment(task.reviewGate), status: "revoked" },
      });
    }
    case "decide":
      return action.decision.taskId &&
        !session.tasks.some((t) => t.taskId === action.decision.taskId)
        ? invalid("Decision references an unknown task.")
        : session;
    case "takeControl":
    case "releaseControl": {
      const task = session.tasks.find((t) => t.taskId === action.attempt.taskId);
      if (!task) return invalid("Attempt is no longer current.");
      const gate = task.reviewGate;
      const reviewer = gate?.reviewer && matches(gate.reviewer, action.attempt);
      const attempt = reviewer ? gate.reviewer : task.currentAttempt;
      if (!attempt || !matches(attempt, action.attempt))
        return invalid("Attempt is no longer current.");
      const control = action._tag === "takeControl" ? "user" : "lead";
      if ((attempt.control ?? "lead") === control) return invalid("Worker already has this owner.");
      if (control === "user" && task.acceptedResult) return invalid("Result already accepted.");
      if (reviewer)
        return replace(session, {
          ...task,
          reviewGate: { ...gate, reviewer: { ...attempt, control } },
        });
      return replace(session, { ...task, currentAttempt: { ...attempt, control } });
    }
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
        if (occupied(task) || task.acceptedResult)
          return invalid("Cannot retry an active or accepted attempt.");
        return replace(session, {
          ...emptyTask(task.taskId),
          ...(task.rejectionCount && { rejectionCount: task.rejectionCount }),
          ...(task.counted && { counted: task.counted }),
          ...(task.reviewGate?.status === "revoked" && {
            reviewGate: { policy: task.reviewGate.policy, status: "revoked" },
          }),
        });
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
      if (task.reviewGate) return invalid("Only the assigned reviewer may submit this verdict.");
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
      return replace(session, {
        ...(action.review.verdict === "changes-requested"
          ? count(task, action.review.result.attemptId, "rejectionCount")
          : task),
        review: action.review,
      });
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
    (task.reviewGate?.status === "waived" ||
      (task.review?.verdict === "approved" && Equal.equals(task.review.result, result)))
  );
}

function eligibleTask(session: TeamleadSession) {
  const tasks = new Map(session.tasks.map((task) => [task.taskId, task]));
  return (spec: TeamleadPlan["tasks"][number]) =>
    tasks.get(spec.taskId)?.currentAttempt === null &&
    spec.dependsOn.every((id) => {
      const dependency = tasks.get(id);
      return dependency && !userControlled(dependency) && accepted(dependency);
    });
}

export function launchable(session: TeamleadSession, plan: TeamleadPlan) {
  return (
    !session.halted &&
    session.startApproval !== null &&
    (session.tasks.some(
      (t) =>
        !userControlled(t) &&
        (reviewing(t) ||
          (t.reviewGate &&
            t.currentAttempt?.status === "completed" &&
            t.reviewGate.status === "pending")),
    ) ||
      (!session.tasks.some(occupied) && plan.tasks.some(eligibleTask(session))))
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
    (reserve &&
      (attempt.planVersion !== plan.version ||
        session.startApproval?.planVersion !== plan.version ||
        session.startApproval.confirmedBaseSha !== plan.baseSha ||
        attempt.baseSha !== plan.baseSha ||
        attempt.providerInstanceId !== spec.worker.providerInstanceId ||
        attempt.model !== spec.worker.model))
  ) {
    return invalid("Attempt does not match the approved task.");
  }
  if (attempt.actualBaseSha !== undefined && attempt.actualBaseSha !== startSha(attempt)) {
    return new TeamleadError({
      code: "base-mismatch",
      message: "Attempt base differs from the approved plan.",
    });
  }
  const old = task.currentAttempt;
  if (reserve) {
    if (session.halted || attempt.control === "user") return invalid("Worker launch is suspended.");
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
    if (session.tasks.filter(occupied).length >= plan.maxParallelism)
      return invalid("Parallelism limit reached.");
    if (!eligibleTask(session)(spec)) return invalid("Dependencies have not been accepted.");
  } else if (
    !matches(old, attempt) ||
    old.delegationId !== attempt.delegationId ||
    old.providerInstanceId !== attempt.providerInstanceId ||
    old.model !== attempt.model ||
    old.baseSha !== attempt.baseSha ||
    old.control !== attempt.control ||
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
      (attempt.child.environmentId !== (old?.child?.environmentId ?? spec.worker.environmentId) ||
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
  const changed =
    old?.resultSha !== attempt.resultSha ||
    active(attempt) ||
    attempt.status !== "completed" ||
    (old?.resultIdentity && !Equal.equals(old.resultIdentity, attempt.resultIdentity));
  const gate =
    reserve && task.reviewGate?.status !== "revoked"
      ? spec.reviewer && { policy: spec.reviewer, status: "pending" as const }
      : task.reviewGate;
  return replace(
    { ...session, revision: session.revision + 1 },
    {
      ...(changed ? emptyTask(task.taskId) : task),
      ...(task.rejectionCount && { rejectionCount: task.rejectionCount }),
      ...(task.counted && { counted: task.counted }),
      ...(gate && {
        reviewGate:
          changed && (gate.target || old?.resultSha) && gate.status !== "revoked"
            ? {
                ...reviewAssignment(gate),
                status: "blocked" as const,
                reasonCode: "result-changed" as const,
              }
            : gate,
      }),
      currentAttempt: attempt,
    },
  );
}

export function reviewAssessment(
  plan: TeamleadPlan,
  attempt: TeamleadAttempt,
  target: TeamleadReviewTarget,
  reviewer: TeamleadAttempt,
) {
  const blocked = (reasonCode: NonNullable<TeamleadReviewGate["reasonCode"]>) =>
    ({ status: "blocked", reasonCode }) as const;
  if (active(reviewer)) return blocked("review-input");
  if (reviewer.status !== "completed") return blocked("review-failed");
  if (
    !reviewer.resultIdentity ||
    reviewer.resultSha !== target.resultSha ||
    reviewer.actualBaseSha !== target.resultSha
  )
    return blocked("review-checkout");
  if (!attempt.model || !reviewer.model || reviewer.resultIdentity.runId !== reviewer.childRunId)
    return blocked("identity");
  const independence = teamleadIndependence(
    {
      driver: target.driver,
      model: attempt.model,
      executedModel: target.model ?? attempt.executedModel,
    },
    {
      driver: reviewer.resultIdentity.driver,
      model: reviewer.model,
      executedModel: reviewer.executedModel,
    },
  );
  if (!independenceAllows(reviewMinimum(plan), independence))
    return {
      ...blocked("provider"),
      independence,
      reason: `A ${independence} review does not meet the approved minimum.`,
    };
  if (reviewer.executedModel !== reviewer.model) return blocked("identity");
  if (reviewer.verdict?.resultSha !== target.resultSha) return blocked("missing-verdict");
  return { status: "settled", independence } as const;
}

export function projectGate(
  session: TeamleadSession,
  plan: TeamleadPlan,
  taskId: TeamleadTaskId,
  gate: TeamleadReviewGate,
) {
  const task = session.tasks.find((t) => t.taskId === taskId);
  const attempt = task?.currentAttempt;
  const prior = task?.reviewGate;
  if (Equal.equals(prior, gate)) return session;
  if (
    !task ||
    !attempt ||
    !prior ||
    task.acceptedResult ||
    gate.status === "waived" ||
    (prior.reviewer?.control ?? "lead") !== (gate.reviewer?.control ?? "lead") ||
    ((session.halted || userControlled(task)) &&
      prior.status !== "revoked" &&
      prior.status !== "blocked") ||
    !Equal.equals(prior.policy, gate.policy) ||
    (prior.status === "revoked" && gate.status !== "revoked") ||
    (prior.status === "blocked" && gate.status !== "blocked") ||
    (prior.status === "settled" && gate.status !== "blocked") ||
    (prior.reviewer && prior.reviewer.attemptId !== gate.reviewer?.attemptId)
  )
    return invalid("Reviewer assignment changed.");
  const next = { ...session, revision: session.revision + 1 };
  if (gate.status === "blocked" || gate.status === "revoked")
    return replace(next, {
      ...task,
      reviewGate: gate,
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
    });
  const reviewer = gate.reviewer;
  const target = gate.target;
  if (
    !reviewer ||
    !target ||
    !Equal.equals(target, reviewTarget(attempt)) ||
    reviewer.providerInstanceId !== gate.policy.providerInstanceId ||
    reviewer.model !== gate.policy.model ||
    reviewer.taskId !== taskId ||
    reviewer.planVersion !== (prior.reviewer?.planVersion ?? session.planVersion) ||
    reviewer.delegationId === attempt.delegationId ||
    (prior.reviewer?.childRunId && prior.reviewer.childRunId !== reviewer.childRunId) ||
    (prior.reviewer?.child && !Equal.equals(prior.reviewer.child, reviewer.child))
  )
    return invalid("Reviewer does not match the reserved result.");
  if (gate.status === "running") return replace(next, { ...task, reviewGate: gate });
  const assessment = reviewAssessment(plan, attempt, target, reviewer);
  const verdict = reviewer.verdict;
  if (
    gate.status !== "settled" ||
    prior.status !== "running" ||
    !verdict ||
    !reviewer.child ||
    reviewer.child.environmentId !== session.scope.environmentId ||
    reviewer.child.threadId === session.scope.leadThreadId ||
    reviewer.child.threadId === attempt.child?.threadId ||
    assessment.status !== "settled" ||
    gate.independence !== assessment.independence
  )
    return invalid("Only a settled, verified reviewer may sign off.");
  const { planVersion, attemptId, resultSha } = target;
  const result = { taskId, planVersion, attemptId, resultSha };
  return replace(next, {
    ...(verdict.verdict === "changes-requested" ? count(task, attemptId, "rejectionCount") : task),
    reviewGate: gate,
    review: {
      result,
      reviewerDelegationId: reviewer.delegationId,
      verdict: verdict.verdict,
      summary: verdict.summary,
    },
    acceptedResult: verdict.verdict === "approved" && gate.policy.autoAccept ? result : null,
  });
}
