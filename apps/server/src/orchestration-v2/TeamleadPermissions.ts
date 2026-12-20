import {
  type TeamleadActor,
  type TeamleadCommand,
  type TeamleadPermissions,
  type TeamleadSession,
  type TeamleadStoredPlan,
  type TeamleadLandingTarget,
  independenceAllows,
  teamleadModelAllowed,
} from "@t3tools/contracts";
import {
  accepted,
  reviewChecksSatisfied,
  coversPlan,
  userControlled,
  canRetry,
} from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Struct from "effect/Struct";

export function standingActor(p: TeamleadPermissions) {
  const { commandId, leadThreadId, level, projectId } = p;
  return {
    kind: "system",
    id: "teamlead",
    grant: { commandId, leadThreadId, level, projectId },
  } as const satisfies TeamleadActor;
}

export function canPublish(session: TeamleadSession, target: TeamleadLandingTarget) {
  const task = session.tasks.find((t) => t.taskId === target.result.taskId);
  const p = session.permissions;
  const gate = task?.reviewGate;
  if (
    !task ||
    session.halted ||
    userControlled(task) ||
    task.landingRevoked ||
    task.review?.delivery === "local" ||
    (target.operation === "merge" && task.review?.delivery === "branch") ||
    !p?.publication ||
    p.mode === "supervised" ||
    p.publication.repositoryId !== target.repositoryId ||
    target.repositoryId.startsWith("local:") ||
    !accepted(task) ||
    !Equal.equals(task.acceptedResult, target.result) ||
    gate?.status !== "settled" ||
    !task.currentAttempt?.resultIdentity ||
    !Equal.equals(gate.target, { ...target.result, ...task.currentAttempt.resultIdentity }) ||
    !gate.independence ||
    !independenceAllows(p.limits.reviewIndependence, gate.independence) ||
    !teamleadModelAllowed(p.limits.reviewers, gate.policy) ||
    !gate.reviewer?.verdict ||
    !reviewChecksSatisfied(task) ||
    gate.reviewer.verdict.verdict !== "approved" ||
    gate.reviewer.verdict.resultSha !== target.result.resultSha ||
    gate.reviewer.delegationId !== task.review?.reviewerDelegationId
  )
    return false;
  if (target.operation === "push")
    return (
      target.destinationRef === "refs/heads/" + task.currentAttempt?.resultIdentity?.branch &&
      target.destinationRef !== p.publication.mergeRef
    );
  return (
    p.mode === "full-trust" &&
    target.operation === "merge" &&
    target.destinationRef === p.publication.mergeRef
  );
}

export function allowsStanding(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  actor: TeamleadActor,
  action: TeamleadCommand["action"],
) {
  const p = session.permissions;
  if (!p || !Equal.equals(standingActor(p), actor) || session.halted || !coversPlan(p, plan))
    return false;
  switch (action._tag) {
    case "approveAndStart":
      return (
        (!session.startApproval || p.mode === "full-trust") &&
        !session.tasks.some(userControlled) &&
        plan.tasks.every((t) => t.cancelled || t.worker.role === "review" || !!t.reviewer)
      );
    case "retry":
      return session.tasks.some((t) => t.taskId === action.attempt.taskId && canRetry(t, p));
    case "attachReviewer":
      return session.tasks.some(
        (t) =>
          t.taskId === action.result.taskId &&
          !userControlled(t) &&
          t.reviewGate?.status === "blocked" &&
          (p.retries === "unlimited" || (t.reviewRetries ?? 0) < p.retries),
      );
    case "authorizeLanding":
      return canPublish(session, action.target);
    default:
      return false;
  }
}

export function changePermissions(
  session: TeamleadSession,
  level: TeamleadPermissions["level"],
  grant: TeamleadPermissions | undefined,
  direct: boolean,
): TeamleadSession {
  const previous = session.permissions;
  const project = level === "project" ? grant : session.projectPermissions;
  const permissions =
    level === "project" && previous?.level === "team" ? previous : direct ? grant : undefined;
  const stop = previous && permissions !== previous && !!session.startApproval;
  return {
    ...Struct.omit(session, ["permissions", "projectPermissions"]),
    ...(project && { projectPermissions: project }),
    ...(permissions && { permissions }),
    ...(stop && { halted: true }),
    tasks: session.tasks.map((task) => {
      if (previous === permissions) return task;
      const current = Struct.omit(task, ["retryHeld"]);
      return stop && task.standingLanding
        ? { ...Struct.omit(current, ["standingLanding"]), landingAuthorization: null }
        : current;
    }),
  };
}
