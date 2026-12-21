import {
  type TeamleadActor,
  type TeamleadCommand,
  type TeamleadPermissions,
  type TeamleadModelChoice,
  type TeamleadSession,
  type TeamleadStoredPlan,
  type TeamleadLandingTarget,
  independenceAllows,
} from "@t3tools/contracts";
import {
  accepted,
  reviewChecksSatisfied,
  coversPlan,
  grantCoversModel,
  userControlled,
  automaticRetry,
  totalTaskCap,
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
    session.tasks.length > (totalTaskCap(p) ?? Infinity) ||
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
    !grantCoversModel(p.limits.reviewers, gate.policy) ||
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
    case "attachReviewer": {
      const id = action._tag === "retry" ? action.attempt.taskId : action.result.taskId;
      const task = session.tasks.find((t) => t.taskId === id);
      return !!task && Equal.equals(automaticRetry(session, plan, task)?.action, action);
    }
    case "authorizeLanding":
      return canPublish(session, action.target);
    default:
      return false;
  }
}

// A project edit can reduce an existing team's authority. Only the team the
// person is editing can adopt wider permissions.
function restrictProject(previous: TeamleadPermissions, next: TeamleadPermissions) {
  const cap = Math.min(totalTaskCap(previous) ?? Infinity, totalTaskCap(next) ?? Infinity);
  const ceiling = Math.min(previous.workerCeiling ?? Infinity, next.workerCeiling ?? Infinity);
  const old = previous.limits;
  const limits = next.limits;
  const intersect = (
    before: readonly TeamleadModelChoice[],
    after: readonly TeamleadModelChoice[],
  ) => {
    const common = after.filter((c) => grantCoversModel(before, c));
    // A default-only entry in a grant is a wildcard. If the intersection would
    // discard its last explicit effort, omit the model instead of broadening it.
    return common.filter(
      (c) =>
        c.effort ||
        !before
          .concat(after)
          .some(
            (x) => x.effort && x.providerInstanceId === c.providerInstanceId && x.model === c.model,
          ) ||
        common.some(
          (x) => x.effort && x.providerInstanceId === c.providerInstanceId && x.model === c.model,
        ),
    );
  };
  const workers = intersect(old.workers, limits.workers);
  if (!workers.length || previous.projectId !== next.projectId) return;
  const retries =
    previous.retries === next.retries || previous.retries === "unlimited"
      ? next.retries
      : next.retries === "unlimited"
        ? previous.retries
        : typeof previous.retries === "number" && typeof next.retries === "number"
          ? Math.min(previous.retries, next.retries)
          : 0;
  return {
    ...Struct.omit(next, ["publication"]),
    ...(Equal.equals(previous.publication, next.publication) &&
      next.publication && { publication: next.publication }),
    mode:
      previous.mode === "supervised" || next.mode === "supervised"
        ? ("supervised" as const)
        : previous.mode === "autonomous"
          ? previous.mode
          : next.mode,
    maxParallelism: Math.min(previous.maxParallelism, next.maxParallelism),
    totalTaskCap: Number.isFinite(cap) ? cap : null,
    workerCeiling: Number.isFinite(ceiling) ? ceiling : null,
    retries,
    limits: {
      ...limits,
      workers,
      reviewers: intersect(old.reviewers, limits.reviewers),
      correctionCycles: Math.min(old.correctionCycles, limits.correctionCycles),
      requireReview: old.requireReview || limits.requireReview,
      autoAccept: old.autoAccept && limits.autoAccept,
      reviewIndependence: independenceAllows(old.reviewIndependence, limits.reviewIndependence)
        ? limits.reviewIndependence
        : old.reviewIndependence,
    },
  };
}

export function changePermissions(
  session: TeamleadSession,
  level: TeamleadPermissions["level"],
  grant: TeamleadPermissions | undefined,
  direct: boolean,
  revoke = !grant,
): TeamleadSession {
  const previous = session.permissions;
  const project = level === "project" ? grant : session.projectPermissions;
  const permissions =
    level === "project" && previous?.level === "team"
      ? previous
      : direct
        ? grant
        : previous && grant
          ? restrictProject(previous, grant)
          : undefined;
  const stop = revoke && previous && permissions !== previous && !!session.startApproval;
  return {
    ...Struct.omit(session, ["permissions", "projectPermissions"]),
    ...(project && { projectPermissions: project }),
    ...(permissions && { permissions }),
    ...(stop && { halted: true }),
    tasks: session.tasks.map((task) => {
      if (previous === permissions) return task;
      return task.standingLanding
        ? { ...Struct.omit(task, ["standingLanding"]), landingAuthorization: null }
        : task;
    }),
  };
}
