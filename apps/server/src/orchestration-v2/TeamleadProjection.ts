import type { Binding } from "./TeamleadWorkerAccountSelection.ts";
import { createModelSelection, modelSelectionsEqual } from "@t3tools/shared/model";
import { recordRejection, recordCorrection } from "./TeamleadReviewEvidence.ts";
import { allowsStanding, changePermissions, canPublish } from "./TeamleadPermissions.ts";
import {
  TeamleadError,
  teamleadIndependence,
  sameScope,
  type TeamleadCorrection,
  type TeamleadInputConflict,
  type TeamleadTaskEdit,
  type TeamleadTaskSpec,
  independenceAllows,
  reviewMinimum,
  type RunId,
  type TeamleadActor,
  type TeamleadAttempt,
  type TeamleadCommand,
  type TeamleadLandingCheck,
  TeamleadPlan,
  TeamleadProposedPlan,
  type TeamleadStoredPlan,
  teamleadModelAllowed,
  type TeamleadQuestionRef,
  type TeamleadResultRef,
  type TeamleadReviewGate,
  type TeamleadReviewTarget,
  type TeamleadSession,
  type TeamleadTask,
  type TeamleadTaskId,
} from "@t3tools/contracts";
import {
  accepted,
  active,
  coversPlan,
  totalTaskCap,
  growthExtension,
  correctionLimitReached,
  correctionStep,
  automaticRetry,
  triedStrategy,
  dependencyInputs,
  eligibleTask,
  failed,
  matchesAttempt as matches,
  occupied,
  rejected,
  reviewing,
  reviewChecksSatisfied,
  userControlled,
} from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

export {
  accepted,
  active,
  dependencyInputs,
  reviewing,
  userControlled,
} from "@t3tools/shared/teamleadProgress";

const isTeamleadError = Schema.is(TeamleadError);

export function reviewAssignment(gate: TeamleadReviewGate) {
  return Struct.omit(gate, ["status", "independence", "reasonCode", "reason"]);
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

const inputsChanged = () =>
  new TeamleadError({
    code: "stale-result",
    message: "Its prerequisite results changed after this attempt started. Retry the task.",
  });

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
  if (actor.kind === "system" && actor.grant && actor.id === "teamlead")
    return ["approveAndStart", "retry", "attachReviewer", "authorizeLanding"].includes(action._tag);
  const lead = actor.kind === "agent" && actor.id === scope.leadThreadId;
  if (action._tag === "propose") return lead || (actor.kind === "user" && !actor.citation);
  if (action._tag === "revise") return lead;
  if (actor.kind === "user") return true;
  if (!lead) return false;
  if (action._tag === "review")
    return action.review.verdict !== "approved" && !action.review.reviewerDelegationId;
  return ["accept", "decide", "checkLanding", "retry", "cancel", "attachReviewer"].includes(
    action._tag,
  );
}

export function authorityError(
  action: TeamleadCommand["action"],
  actor: TeamleadActor,
  session: TeamleadSession | null,
  plan: TeamleadStoredPlan,
) {
  if (
    action._tag === "review" ||
    action._tag === "accept" ||
    action._tag === "acceptWithoutReview" ||
    action._tag === "attachReviewer"
  ) {
    const result = action._tag === "review" ? action.review.result : action.result;
    if (plan.tasks.some((spec) => spec.taskId === result.taskId && spec.cancelled))
      return invalid("Restore the task before reviewing or accepting its result.");
  }
  if (!["revise", "retry", "cancel", "attachReviewer"].includes(action._tag)) return;
  if (!session?.startApproval || session.startApproval.planVersion !== plan.version)
    return invalid("No approved plan.");
  if (!permits(action, actor, session.scope))
    return new TeamleadError({
      code: "forbidden",
      message: "This actor cannot perform that TeamLead action.",
    });
  if (actor.kind === "agent" && !plan.limits)
    return new TeamleadError({
      code: "forbidden",
      message:
        "This team was approved without limits. Ask the user to approve a proposal with limits.",
    });
  if (action._tag === "revise" && plan.limits) {
    for (const edit of action.edits) {
      if (edit._tag !== "cancel" && edit._tag !== "restore") continue;
      const task = session.tasks.find((t) => t.taskId === edit.taskId);
      const cycles = plan.limits.correctionCycles;
      if ((task?.failureCount ?? 0) > cycles || (task?.rejectionCount ?? 0) > cycles)
        return invalid("Correction limit reached. Ask the user to retry or approve a new plan.");
    }
  }
}

const isPlan = Schema.is(TeamleadPlan);
const isProposal = Schema.is(TeamleadProposedPlan);

export function applyEdits(
  current: TeamleadStoredPlan,
  edits: readonly TeamleadTaskEdit[],
  version: number,
  grow = false,
) {
  const tasks = [...current.tasks];
  for (const edit of edits) {
    const id = edit._tag === "add" ? edit.task.taskId : edit.taskId;
    const index = tasks.findIndex((task) => task.taskId === id);
    const existing = tasks[index];
    if (edit._tag === "add" ? existing : !existing)
      return invalid("Expected a new ID for add and an existing task for every other edit.");
    if (edit._tag === "cancel" || edit._tag === "restore") {
      if (!!existing!.cancelled === (edit._tag === "cancel"))
        return invalid("Task already has this cancellation state.");
      tasks[index] =
        edit._tag === "cancel"
          ? { ...existing!, cancelled: true }
          : Struct.omit(existing!, ["cancelled"]);
      continue;
    }
    let next;
    if (edit._tag === "update") {
      const { _tag, before, reviewer, ...fields } = edit;
      next = { ...existing!, ...fields };
      if (reviewer === null) next = Struct.omit(next, ["reviewer"]);
      else if (reviewer) next = { ...next, reviewer };
      if (before === undefined) {
        tasks[index] = next;
        continue;
      }
      tasks.splice(index, 1);
    } else next = edit.task;
    const target =
      edit.before == null ? tasks.length : tasks.findIndex((task) => task.taskId === edit.before);
    if (target < 0) return invalid("Move before another task in this plan.");
    tasks.splice(target, 0, next);
  }
  const plan = {
    ...current,
    tasks,
    version,
    ...(grow &&
      current.limits && {
        limits: { ...current.limits, maxTasks: Math.max(current.limits.maxTasks, tasks.length) },
      }),
  };
  return isProposal(plan)
    ? plan
    : invalid("Tasks must fit the approved limits and have valid dependencies.");
}

export function changesApprovedAssignment(current: TeamleadStoredPlan, next: TeamleadStoredPlan) {
  const tasks = new Map(next.tasks.map((t) => [t.taskId, t]));
  return current.tasks.some(({ taskId, worker, reviewer }) => {
    const task = tasks.get(taskId);
    return (
      !task ||
      !teamleadModelAllowed([worker], task.worker) ||
      !Equal.equals(worker.accounts, task.worker.accounts) ||
      !!reviewer !== !!task.reviewer ||
      (reviewer && task.reviewer && !teamleadModelAllowed([reviewer], task.reviewer))
    );
  });
}

function validateRevision(
  current: TeamleadStoredPlan,
  next: TeamleadStoredPlan,
  session: TeamleadSession,
) {
  if (!isPlan(next)) return invalid("Tasks must fit the proposed limits.");
  const specs = new Map(next.tasks.map((spec) => [spec.taskId, spec]));
  const tasks = new Map(session.tasks.map((task) => [task.taskId, task]));
  for (const spec of current.tasks) {
    const replacement = specs.get(spec.taskId);
    if (!replacement) return invalid("A revision must keep every approved task ID.");
    const task = tasks.get(spec.taskId);
    if (!task) return invalid("Missing approved task.");
    if (
      spec.cancelled !== replacement.cancelled &&
      (task.acceptedResult || reviewing(task) || userControlled(task))
    )
      return invalid("Cannot change cancellation for an accepted, controlled or reviewing task.");
    const attempt = task.currentAttempt;
    const editable =
      !occupied(task) &&
      !task.acceptedResult &&
      !userControlled(task) &&
      (!attempt || failed(attempt) || rejected(task, attempt));
    if (
      !editable &&
      !Equal.equals(Struct.omit(spec, ["cancelled"]), Struct.omit(replacement, ["cancelled"]))
    )
      return invalid("Cannot edit an active, controlled, accepted or unreviewed task.");
  }
}

function tasksForPlan(plan: TeamleadStoredPlan, session: TeamleadSession | null) {
  const tasks = new Map(session?.tasks.map((task) => [task.taskId, task]));
  return plan.tasks.map(({ taskId }) => tasks.get(taskId) ?? emptyTask(taskId));
}

function count(
  task: TeamleadTask,
  attemptId: TeamleadAttempt["attemptId"],
  counter: "rejectionCount" | "failureCount",
) {
  if (task.counted === attemptId) return task;
  return { ...task, counted: attemptId, [counter]: (task[counter] ?? 0) + 1 };
}

export const startSha = (attempt: TeamleadAttempt) =>
  attempt.correction?.resultSha ?? attempt.baseSha;

// A preparing run already has an ID, but the runtime cannot confirm its checkout yet.
export function launchConfirmed(attempt: TeamleadAttempt) {
  return (
    !!attempt.childRunId && !!attempt.actualBaseSha && attempt.actualBaseSha === startSha(attempt)
  );
}

function resetTask(task: TeamleadTask): TeamleadTask {
  return {
    ...emptyTask(task.taskId),
    ...(task.diagnosis && { diagnosis: task.diagnosis }),
    ...(task.rejectionCount && { rejectionCount: task.rejectionCount }),
    ...(task.failureCount && { failureCount: task.failureCount }),
    ...(task.landingRevoked && { landingRevoked: true }),
    ...(task.counted && { counted: task.counted }),
    ...(pendingLanding(task) && { landingCheck: task.landingCheck }),
  };
}

/**
 * A landing TeamLead claimed and has not recorded the outcome of. Only that outcome replaces it:
 * what the destination shows for a local landing, or how the push or merge ended.
 */
export function pendingLanding(task: TeamleadTask | undefined) {
  return task?.landingCheck?.landing?.state === "claimed" ? task.landingCheck : undefined;
}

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
      case "revise":
        return action.edits.some((edit) => edit._tag !== "add" && edit.taskId === task.taskId);
      case "cancel":
        return !human && task.taskId === action.attempt.taskId;
      case "retry":
        return task.taskId === action.attempt.taskId;
      case "attachReviewer":
        return (
          (!human || task.reviewGate?.reviewer?.control === "user") &&
          task.taskId === action.result.taskId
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
  plan: TeamleadStoredPlan,
  actor: TeamleadActor,
  currentPlan: TeamleadStoredPlan,
): TeamleadSession | TeamleadError {
  const blocked = controlError(previous, command.action, actor);
  if (blocked) return blocked;
  const { action, scope } = command;
  if (actor.grant && (!previous || !allowsStanding(previous, plan, actor, action)))
    return new TeamleadError({
      code: "forbidden",
      message: "The standing permission no longer covers this action.",
    });
  const denied = authorityError(action, actor, previous, currentPlan);
  if (denied) return denied;
  if (action._tag === "propose") {
    if (!isPlan(plan)) return invalid("A proposal must include valid limits.");
    if (previous?.startApproval) {
      const error = validateRevision(currentPlan, plan, previous);
      return (
        error ?? { ...previous, revision: previous.revision + 1, proposedPlanVersion: plan.version }
      );
    }
    return {
      ...(previous && { ...previous }),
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
    case "setPermissions": {
      if (actor.kind !== "user") return invalid("Only a person can set permissions.");
      if (!plan.limits && (action.mode !== "supervised" || action.change === "supervise"))
        return invalid("Approve limits before granting standing permissions.");
      const { _tag, change, ...settings } = action;
      if (
        change &&
        (action.mode !== "supervised" || (change === "inherit" && action.level !== "team"))
      )
        return invalid("Choose a valid supervision change.");
      if (action.backupRepositoryId && (action.mode === "supervised" || action.level !== "team"))
        return invalid("Worker backups require a separate team grant.");
      if (change === "inherit") {
        if (session.projectPermissions && session.projectPermissions.projectId !== action.projectId)
          return invalid("TeamLead project changed.");
        return changePermissions(session, "team", session.projectPermissions, true, false);
      }
      const prior = action.level === "project" ? session.projectPermissions : session.permissions;
      return changePermissions(
        session,
        action.level,
        action.mode === "supervised" && !change
          ? undefined
          : {
              ...settings,
              totalTaskCap:
                settings.totalTaskCap !== undefined
                  ? settings.totalTaskCap
                  : prior
                    ? totalTaskCap(prior)
                    : null,
              workerCeiling:
                settings.workerCeiling === undefined
                  ? (prior?.workerCeiling ?? null)
                  : settings.workerCeiling,
              limits: plan.limits!,
              maxParallelism: plan.maxParallelism,
              commandId: command.commandId,
              grantedBy: actor.id,
              leadThreadId: scope.leadThreadId,
            },
        true,
      );
    }
    case "halt":
    case "resume": {
      if (!session.startApproval || session.planVersion !== action.planVersion)
        return invalid("Control requires the current approved plan.");
      const halted = action._tag === "halt";
      if (!!session.halted === halted) return invalid("Team already has this state.");
      return {
        ...session,
        halted,
        ...(halted && { tasks: session.tasks.map((t) => Struct.omit(t, ["retrySince"])) }),
      };
    }
    case "revise": {
      const scope = currentPlan.limits
        ? {
            ...currentPlan,
            limits: {
              ...currentPlan.limits,
              maxTasks: Math.max(currentPlan.limits.maxTasks, plan.tasks.length),
            },
          }
        : currentPlan;
      if (
        (!session.proposedPlanVersion && !sameScope(scope, plan)) ||
        plan.version <= currentPlan.version
      )
        return invalid("A revision must keep the approved scope.");
      const error = validateRevision(currentPlan, plan, session);
      if (error) return error;
      if (
        session.proposedPlanVersion ||
        !session.permissions ||
        changesApprovedAssignment(currentPlan, plan) ||
        !coversPlan(session.permissions, plan)
      )
        return { ...session, proposedPlanVersion: plan.version };
      return {
        ...Struct.omit(session, ["proposedPlanVersion"]),
        planVersion: plan.version,
        startApproval: { ...session.startApproval!, planVersion: plan.version },
        tasks: tasksForPlan(plan, session),
      };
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
      let approved = rest;
      if (action.extend) {
        const grant = session.permissions;
        if (
          !grant ||
          actor.kind !== "user" ||
          !Equal.equals(action.extend, growthExtension(grant, plan))
        )
          return invalid("Refresh the requested task and worker limits.");
        approved = changePermissions(
          rest,
          "team",
          {
            ...grant,
            level: "team",
            maxParallelism: action.extend.maxParallelism,
            totalTaskCap: action.extend.totalTaskCap,
            commandId: command.commandId,
            leadThreadId: scope.leadThreadId,
            grantedBy: actor.id,
          },
          true,
        );
      }
      return {
        ...approved,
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
      if (task.inputsChanged) return inputsChanged();
      const spec = plan.tasks.find((t) => t.taskId === task.taskId);
      const step = correctionStep(task);
      const diagnosis =
        task.reviewGate?.status === "settled" &&
        (step === "diagnose" ||
          (actor.kind === "user" && (step === "checks" || step === "blocked")));
      if (
        !session.startApproval ||
        spec?.worker.role !== "implementation" ||
        (actor.kind === "agent" &&
          task.reviewGate &&
          (!diagnosis ||
            !Equal.equals(action.policy, task.reviewGate.policy) ||
            correctionLimitReached(task, plan.limits!.correctionCycles) ||
            !!session.permissions ||
            task.retryHeld)) ||
        task.acceptedResult ||
        reviewing(task) ||
        (task.reviewGate &&
          !diagnosis &&
          !["revoked", "blocked"].includes(task.reviewGate.status)) ||
        (plan.limits &&
          (!teamleadModelAllowed(plan.limits.reviewers, action.policy) ||
            action.policy.autoAccept !== plan.limits.autoAccept))
      )
        return invalid("Attach a separate reviewer to an unaccepted implementation result.");
      const previous =
        task.diagnosis ??
        (task.review?.verdict === "changes-requested"
          ? recordRejection(
              task,
              task.review.revision ?? session.revision,
              task.review.summary ?? "Unreported",
              task.reviewGate,
            )
          : undefined);
      return replace(session, {
        ...Struct.omit(task, ["retryHeld", "retrySince"]),
        review: null,
        ...((diagnosis || step === "diagnose") &&
          previous && { diagnosis: { ...previous, requested: true } }),
        ...(actor.grant && { reviewRetries: (task.reviewRetries ?? 0) + 1 }),
        reviewGate: { policy: action.policy, status: "pending" },
      });
    }
    case "acceptWithoutReview": {
      const task = resultTask(session, action.result);
      if (isTeamleadError(task)) return task;
      if (task.inputsChanged) return inputsChanged();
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
        acceptance: { result: action.result, source: "waived" },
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
    case "retryBackup": {
      const task = session.tasks.find((t) => t.taskId === action.attempt.taskId);
      if (
        !task?.backup ||
        task.review ||
        session.halted ||
        userControlled(task) ||
        !matches(task.currentAttempt, action.attempt) ||
        session.permissions?.backupRepositoryId !== task.backup.record.assignment.repositoryId ||
        !["blocked", "error", "offline"].includes(task.backup.state)
      )
        return invalid("Check the current worker and backup permission.");
      return replace(session, { ...task, backup: { ...task.backup, state: "pending" } });
    }
    case "recheckInputs": {
      const task = session.tasks.find((t) => t.taskId === action.taskId);
      if (task?.inputConflict?.reason !== "incomplete-history")
        return invalid("Only a task held on incomplete history can be rechecked.");
      return replace(session, Struct.omit(task, ["inputConflict"]));
    }
    case "decide": {
      const { reassessment, taskId, rationale } = action.decision;
      if (reassessment) {
        const row = session.tasks.find((t) => t.taskId === taskId);
        const d = row?.diagnosis;
        if (
          !row ||
          !d ||
          actor.kind !== "agent" ||
          actor.id !== scope.leadThreadId ||
          session.halted ||
          row.retryHeld ||
          occupied(row) ||
          !plan.tasks.some((t) => t.taskId === taskId && !t.cancelled) ||
          correctionStep(row) !== "reassess" ||
          reassessment.reviewRevision !== d.reviewRevision
        )
          return invalid("Reassess the current independently diagnosed rejection.");
        if (reassessment.strategy && triedStrategy(row, reassessment.strategy))
          return invalid("Choose a different causal strategy or report why none is available.");
        return replace(session, {
          ...row,
          diagnosis: { ...d, reassessment, ...(!reassessment.strategy && { blocker: rationale }) },
        });
      }
      return action.decision.taskId &&
        !session.tasks.some((t) => t.taskId === action.decision.taskId)
        ? invalid("Decision references an unknown task.")
        : session;
    }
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
    case "answerQuestion":
    case "reserveQuestion":
    case "releaseQuestion": {
      const task = session.tasks.find((t) => t.taskId === action.attempt.taskId);
      if (!task || !matches(task.currentAttempt, action.attempt))
        return invalid("Attempt is no longer current.");
      const attempt = task.currentAttempt;
      if (action._tag === "cancel")
        return active(attempt) ? session : invalid("Attempt has finished.");
      if (action._tag === "retry") {
        if (
          occupied(task) ||
          task.acceptedResult ||
          plan.tasks.find((t) => t.taskId === task.taskId)?.cancelled
        )
          return invalid("Cannot retry an active, accepted or cancelled task.");
        const correction = rejected(task, attempt);
        const by = actor.kind === "user" ? "user" : "lead";
        if (by === "lead") {
          if (!actor.grant && automaticRetry(session, plan, task))
            return invalid("A standing retry is already scheduled. Wait for it.");
          if (task.retryHeld) return invalid("Automatic retry is held. Wait for the user.");
          if (!correction && !failed(attempt) && !task.inputsChanged)
            return invalid("Retry requires a failure, a rejected result or changed prerequisites.");
          if (
            !actor.grant &&
            (correctionLimitReached(task, plan.limits!.correctionCycles) ||
              (typeof session.permissions?.retries === "number" &&
                correctionLimitReached(task, session.permissions.retries)))
          )
            return invalid("Correction limit reached. Ask the user to retry.");
        }
        const step = correctionStep(task);
        if (step && step !== "retry")
          return invalid(
            task.diagnosis?.blocker ??
              (step === "analyze"
                ? "Update the review with causal analysis and a failing reproduction before retry."
                : step === "reassess"
                  ? "Record the lead reassessment and a new strategy first."
                  : "Obtain independent cause, failing reproduction and changed strategy before retry."),
          );
        const diagnosis = correction ? recordCorrection(task) : task.diagnosis;
        const findings = task.review?.summary ?? task.reviewGate?.reviewer?.verdict?.summary;
        const notes = action.notes ? { notes: action.notes } : {};
        const prior = failed(attempt) ? attempt.correction : undefined;
        // A failed correction is retried with its findings and notes, and with its rejected
        // commit while it still continues from it.
        const recorded: TeamleadCorrection =
          prior && !launchConfirmed(attempt)
            ? { ...prior, ...notes }
            : {
                ...(prior && Struct.omit(prior, ["from", "by"])),
                from: action.attempt,
                by,
                ...notes,
                ...(correction && {
                  resultSha: task.review!.result.resultSha,
                  ...(attempt.resultIdentity && { branch: attempt.resultIdentity.branch }),
                  ...(attempt.inputs && { inputs: attempt.inputs.results }),
                  ...(findings && { findings }),
                }),
              };
        // Work built on prerequisites the task no longer requires restarts from the current ones.
        const context: TeamleadCorrection = task.inputsChanged ? restartOf(recorded) : recorded;
        return replace(session, {
          ...resetTask(task),
          correction: context,
          ...(diagnosis && { diagnosis }),
          ...(task.reviewGate?.status === "revoked"
            ? {
                reviewGate: { policy: task.reviewGate.policy, status: "revoked" },
              }
            : task.reviewGate && !plan.tasks.find((spec) => spec.taskId === task.taskId)?.reviewer
              ? {
                  // A reviewer attached to a rejected result is absent from the task spec. It stays
                  // assigned to every later correction until it is revoked.
                  reviewGate: { policy: task.reviewGate.policy, status: "pending" },
                }
              : {}),
        });
      }
      const question = attempt.questions.find((q) => sameQuestion(q, action.question));
      if (!question || question.status !== "pending")
        return invalid("Question is no longer pending.");
      if (action._tag === "answerQuestion") {
        if (!actor.citation || session.halted || userControlled(task))
          return invalid("Release the worker before answering in lead chat.");
      }
      const ownership = action._tag === "reserveQuestion" ? "human-reserved" : "lead-answerable";
      if (action._tag !== "answerQuestion" && question.ownership === ownership)
        return invalid("Question already has this owner.");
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
      // The same verdict on the same commit with the same summary is already recorded, also once
      // the result was accepted.
      if (task.review && Equal.equals(Struct.omit(task.review, ["revision"]), action.review))
        return previous;
      if (task.acceptedResult) return invalid("Result already accepted.");
      if (task.inputsChanged && action.review.verdict === "approved") return inputsChanged();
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
          ? {
              ...count(task, action.review.result.attemptId, "rejectionCount"),
              diagnosis: recordRejection(
                task,
                session.revision,
                action.review.summary ?? "Unreported",
              ),
            }
          : task),
        review: { ...action.review, revision: session.revision },
      });
    }
    case "accept": {
      const task = resultTask(session, action.result);
      if (isTeamleadError(task)) return task;
      if (task.inputsChanged) return inputsChanged();
      if (
        task.acceptedResult ||
        task.review?.verdict !== "approved" ||
        !Equal.equals(task.review.result, action.result)
      )
        return invalid("Approve a review of this exact result before accepting it once.");
      return replace(session, {
        ...task,
        acceptedResult: action.result,
        acceptance: { result: action.result, source: actor.kind === "user" ? "manual" : "lead" },
      });
    }
    case "checkLanding":
    case "authorizeLanding":
    case "revokeLanding": {
      const task = resultTask(session, action.target.result);
      if (isTeamleadError(task)) return task;
      if (pendingLanding(task))
        return new TeamleadError({
          code: "landing-blocked",
          message: "TeamLead has not recorded the outcome of its landing of this result yet.",
        });
      if (action._tag === "checkLanding")
        return Equal.equals(task.landingAuthorization, action.target)
          ? session
          : replace(session, { ...task, landingCheck: null, landingAuthorization: null });
      if (action._tag === "revokeLanding") {
        if (!Equal.equals(task.landingAuthorization, action.target))
          return invalid("Authorization does not match this target.");
        return replace(session, {
          ...Struct.omit(task, ["standingLanding"]),
          landingAuthorization: null,
          landingRevoked: true,
          landingCheck:
            task.landingCheck && Struct.omit(task.landingCheck, ["consent", "chatMessageId"]),
        });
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
      const consent = actor.citation?.merge;
      if (consent) {
        let next = session;
        for (const binding of consent.bindings) {
          const member = resultTask(next, binding.target.result);
          if (isTeamleadError(member)) return member;
          if (
            !member.landingCheck ||
            !Equal.equals(member.landingCheck.target, binding.target) ||
            member.landingCheck.status !== "ready" ||
            pendingLanding(member)
          )
            return invalid("Merge target changed.");
          next = replace(next, {
            ...Struct.omit(member, ["standingLanding", "landingRevoked"]),
            landingAuthorization: binding.target,
            landingCheck: {
              ...member.landingCheck,
              chatMessageId: actor.citation!.messageId,
              consent: { ...consent, bindings: [binding] },
            },
          });
        }
        return next;
      }
      return replace(session, {
        ...Struct.omit(task, ["standingLanding", "landingRevoked"]),
        ...(actor.grant && { standingLanding: actor.grant.commandId }),
        landingCheck: {
          ...Struct.omit(task.landingCheck, ["consent", "chatMessageId"]),
          ...(actor.citation && { chatMessageId: actor.citation.messageId }),
        },
        landingAuthorization: action.target,
      });
    }
  }
}

export function projectCheck(session: TeamleadSession, check: TeamleadLandingCheck) {
  const task = resultTask(session, check.target.result);
  if (isTeamleadError(task)) return task;
  return replace(
    { ...session, revision: session.revision + 1 },
    {
      ...(check.status === "ready" && Equal.equals(task.landingAuthorization, check.target)
        ? task
        : Struct.omit(task, ["standingLanding"])),
      landingCheck:
        check.status === "ready" &&
        Equal.equals(task.landingAuthorization, check.target) &&
        task.landingCheck?.chatMessageId
          ? {
              ...check,
              chatMessageId: task.landingCheck.chatMessageId,
              ...(task.landingCheck.consent && { consent: task.landingCheck.consent }),
            }
          : check,
      landingAuthorization:
        check.status === "ready" && Equal.equals(task.landingAuthorization, check.target)
          ? task.landingAuthorization
          : null,
    },
  );
}

/**
 * Claims an authorized landing right before its write: the team runs, the lead controls the task,
 * its result is accepted on current prerequisites and the human authorization matches the ready
 * check. The claim uses the authorization and records the commit it lands.
 */
export function projectLandingClaim(session: TeamleadSession, claim: TeamleadLandingCheck) {
  const { target } = claim;
  if (session.halted)
    return new TeamleadError({ code: "forbidden", message: "Resume the team first." });
  const task = resultTask(session, target.result);
  if (isTeamleadError(task)) return task;
  if (userControlled(task))
    return new TeamleadError({ code: "forbidden", message: "Release worker control first." });
  if (!accepted(task) || task.inputsChanged || !Equal.equals(task.acceptedResult, target.result))
    return new TeamleadError({
      code: "landing-blocked",
      message: "Review and accept the current completed attempt first.",
    });
  if (
    task.landingCheck?.status !== "ready" ||
    !Equal.equals(task.landingCheck.target, target) ||
    !Equal.equals(task.landingAuthorization, target) ||
    (task.standingLanding &&
      (task.standingLanding !== session.permissions?.commandId || !canPublish(session, target)))
  )
    return new TeamleadError({
      code: "landing-blocked",
      message: "A matching ready check and separate human authorization are required.",
    });
  return replace(
    { ...session, revision: session.revision + 1 },
    { ...Struct.omit(task, ["standingLanding"]), landingCheck: claim, landingAuthorization: null },
  );
}

/**
 * Replaces a landing claim with what its write did, or an outcome just recorded with the same
 * outcome in more detail. Anything else recorded in between stays.
 */
export function projectLandingOutcome(
  session: TeamleadSession,
  previous: TeamleadLandingCheck,
  outcome: TeamleadLandingCheck,
) {
  const task = session.tasks.find((t) => t.taskId === previous.target.result.taskId);
  if (!task || !Equal.equals(task.landingCheck, previous))
    return new TeamleadError({
      code: "invalid-transition",
      message: "The landing claim is no longer recorded.",
    });
  return replace(
    { ...session, revision: session.revision + 1 },
    { ...task, landingCheck: outcome },
  );
}

/** The tasks whose accepted results a task requires now, and theirs in turn. */
export function requiredBy(plan: TeamleadStoredPlan, taskId: TeamleadTaskId) {
  const specs = new Map(plan.tasks.map((spec) => [spec.taskId, spec]));
  const required = new Set<TeamleadTaskId>();
  const queue = [...(specs.get(taskId)?.dependsOn ?? [])];
  for (let id = queue.shift(); id; id = queue.shift()) {
    if (required.has(id)) continue;
    required.add(id);
    queue.push(...(specs.get(id)?.dependsOn ?? []));
  }
  return [...required];
}

/**
 * Whether an attempt was built on exactly the accepted results its task requires now, in order.
 * An attempt without pinned results matches only a task without dependencies.
 */
export function inputsCurrent(
  session: TeamleadSession,
  spec: TeamleadTaskSpec,
  attempt: TeamleadAttempt,
) {
  return Equal.equals(attempt.inputs?.results ?? [], dependencyInputs(session, spec));
}

/** A correction that starts again from current inputs keeps its findings and notes only. */
export function restartOf(correction: TeamleadCorrection) {
  return Struct.omit(correction, ["resultSha", "branch", "inputs"]);
}

/**
 * Keeps derived input state true after every change. A result not built on exactly the
 * accepted results its task requires now loses its approval, acceptance and landing permission,
 * which in turn invalidates its own dependents. The reviewer's verdict stays as evidence. A
 * conflict hold lasts only while the dependent would be prepared from the same inputs and base.
 */
export function settleInputs(session: TeamleadSession, plan: TeamleadStoredPlan) {
  const specs = new Map(plan.tasks.map((spec) => [spec.taskId, spec]));
  let current = session;
  for (let changed = true; changed;) {
    changed = false;
    const before = current;
    const tasks = before.tasks.map((task) => {
      const spec = specs.get(task.taskId);
      const inputs = spec && dependencyInputs(before, spec);
      const attempt = task.currentAttempt;
      const stale = !!attempt && !!spec && !inputsCurrent(before, spec, attempt);
      const gate = task.reviewGate;
      const approved =
        task.review?.verdict === "approved" ||
        gate?.status === "waived" ||
        (gate?.status === "settled" && gate.reviewer?.verdict?.verdict === "approved");
      let next = task;
      // Clearing an acceptance can make another task's inputs stale, so repeat until stable.
      if (
        stale &&
        (approved ||
          task.acceptedResult ||
          (task.landingCheck && !pendingLanding(task)) ||
          task.landingAuthorization)
      ) {
        changed = true;
        next = {
          ...next,
          acceptedResult: null,
          landingCheck: pendingLanding(task) ?? null,
          landingAuthorization: null,
          ...(task.review?.verdict === "approved" && { review: null }),
          ...(gate &&
            (gate.status === "settled" || gate.status === "waived") &&
            approved && {
              reviewGate: {
                ...reviewAssignment(gate),
                status: "blocked" as const,
                reasonCode: "prerequisites" as const,
              },
            }),
        };
      }
      if (stale !== !!task.inputsChanged)
        next = stale ? { ...next, inputsChanged: true } : Struct.omit(next, ["inputsChanged"]);
      const conflict = task.inputConflict;
      if (
        conflict &&
        (task.currentAttempt ||
          conflict.planBaseSha !== plan.baseSha ||
          !Equal.equals(conflict.inputs, inputs))
      )
        next = Struct.omit(next, ["inputConflict"]);
      return next;
    });
    if (tasks.some((task, index) => task !== before.tasks[index])) current = { ...before, tasks };
  }
  return current;
}

/** Holds a dependent whose prerequisites cannot be combined. It takes no slot and never launches. */
export function projectHold(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  taskId: TeamleadTaskId,
  conflict: TeamleadInputConflict,
) {
  const spec = plan.tasks.find((t) => t.taskId === taskId);
  const task = session.tasks.find((t) => t.taskId === taskId);
  if (
    !spec ||
    spec.cancelled ||
    task?.currentAttempt !== null ||
    session.halted ||
    session.startApproval?.planVersion !== plan.version ||
    conflict.planBaseSha !== plan.baseSha ||
    !conflict.inputs.some((input) => input.taskId === conflict.inputTaskId) ||
    !Equal.equals(conflict.inputs, dependencyInputs(session, spec))
  )
    return invalid("Task is not waiting to start from these inputs.");
  if (Equal.equals(task.inputConflict, conflict)) return session;
  return replace(
    { ...session, revision: session.revision + 1 },
    { ...task, inputConflict: conflict },
  );
}

// A dependent starts from the commit prepared from exactly its accepted dependencies. A correction
// continues from its rejected commit only while that commit's prerequisite results are still the
// required ones. Otherwise it starts like a fresh attempt, keeping its findings and notes.
function reservedInputs(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  spec: TeamleadTaskSpec,
  task: TeamleadTask,
  attempt: TeamleadAttempt,
) {
  const required = dependencyInputs(session, spec);
  if (!required) return false;
  const pinned = attempt.inputs;
  const pending = task.correction;
  const correction = attempt.correction?.resultSha
    ? Equal.equals(pending, attempt.correction) && Equal.equals(pending?.inputs ?? [], required)
    : Equal.equals(attempt.correction, pending && restartOf(pending));
  if (!required.length) return !pinned && attempt.baseSha === plan.baseSha && correction;
  return (
    !!pinned &&
    !!attempt.baseSha &&
    pinned.planBaseSha === plan.baseSha &&
    Equal.equals(pinned.results, required) &&
    correction
  );
}

export function projectAttempt(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  attempt: TeamleadAttempt,
  reserve: boolean,
  continuationRuns: ReadonlySet<RunId>,
  binding?: Binding,
) {
  const spec = plan.tasks.find((t) => t.taskId === attempt.taskId);
  const task = session.tasks.find((t) => t.taskId === attempt.taskId);
  if (
    !spec ||
    !task ||
    attempt.supersededBy ||
    (reserve &&
      (attempt.planVersion !== plan.version ||
        session.startApproval?.planVersion !== plan.version ||
        session.startApproval.confirmedBaseSha !== plan.baseSha ||
        !reservedInputs(session, plan, spec, task, attempt) ||
        (spec.worker.accounts
          ? spec.worker.manual ||
            !binding ||
            binding.driver !== spec.worker.accounts.driver ||
            binding.projectId !== spec.worker.accounts.projectId ||
            !spec.worker.accounts.instances.includes(attempt.providerInstanceId) ||
            !plan.limits ||
            !teamleadModelAllowed(plan.limits.workers, {
              ...spec.worker,
              providerInstanceId: attempt.providerInstanceId,
            }) ||
            !modelSelectionsEqual(
              binding.selection,
              createModelSelection(
                attempt.providerInstanceId,
                spec.worker.model,
                spec.worker.effort ? [spec.worker.effort] : [],
              ),
            )
          : !!binding || attempt.providerInstanceId !== spec.worker.providerInstanceId) ||
        attempt.model !== spec.worker.model ||
        !Equal.equals(attempt.requestedEffort, spec.worker.effort)))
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
    !Equal.equals(old.requestedEffort, attempt.requestedEffort) ||
    (attempt.child && !Equal.equals(attempt.requestedEffort, attempt.dispatchedEffort)) ||
    old.baseSha !== attempt.baseSha ||
    !Equal.equals(old.inputs, attempt.inputs) ||
    !Equal.equals(old.correction, attempt.correction) ||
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
    reserve && task.reviewGate?.status !== "revoked" && spec.reviewer
      ? { policy: spec.reviewer, status: "pending" as const }
      : task.reviewGate;
  const updated = changed ? Struct.omit(resetTask(task), ["accountHold"]) : task;
  return replace(
    { ...session, revision: session.revision + 1 },
    {
      ...(!active(attempt) && failed(attempt)
        ? count(updated, attempt.attemptId, "failureCount")
        : updated),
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
  plan: TeamleadStoredPlan,
  attempt: TeamleadAttempt,
  target: TeamleadReviewTarget,
  reviewer: TeamleadAttempt,
  diagnosis?: TeamleadTask["diagnosis"],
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
  if (
    diagnosis?.requested &&
    diagnosis.attemptId === target.attemptId &&
    reviewer.verdict.verdict === "approved"
  ) {
    const observations = reviewer.verdict.observations ?? [];
    if (
      diagnosis.open.some(
        (item) =>
          item.lastFailure === diagnosis.reviewRevision &&
          item.reproductions.some(
            (repro) =>
              !observations.some(
                (o) =>
                  o.area === item.area &&
                  o.invariant === item.invariant &&
                  o.reproduction === repro &&
                  o.outcome === "passed",
              ),
          ),
      )
    )
      return {
        ...blocked("missing-verdict"),
        reason:
          "The diagnostic reviewer did not verify every reported reproduction on this result.",
      };
  }
  return { status: "settled", independence } as const;
}

export function projectGate(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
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
      ...(task.diagnosis?.requested &&
        task.diagnosis.attemptId === attempt.attemptId &&
        gate.status === "blocked" && {
          diagnosis: {
            ...task.diagnosis,
            blocker:
              gate.reason ??
              "Independent diagnosis did not complete. Check the reviewer and reassign the review.",
          },
        }),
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
    !Equal.equals(reviewer.requestedEffort, gate.policy.effort) ||
    (reviewer.child && !Equal.equals(reviewer.requestedEffort, reviewer.dispatchedEffort)) ||
    reviewer.taskId !== taskId ||
    reviewer.planVersion !== (prior.reviewer?.planVersion ?? session.planVersion) ||
    reviewer.delegationId === attempt.delegationId ||
    (prior.reviewer?.childRunId && prior.reviewer.childRunId !== reviewer.childRunId) ||
    (prior.reviewer?.child && !Equal.equals(prior.reviewer.child, reviewer.child))
  )
    return invalid("Reviewer does not match the reserved result.");
  if (gate.status === "running") return replace(next, { ...task, reviewGate: gate });
  const assessment = reviewAssessment(plan, attempt, target, reviewer, task.diagnosis);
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
  const { requiredChecks, delivery } = plan.tasks.find((t) => t.taskId === taskId) ?? {};
  const reviewed = {
    ...(verdict.verdict === "changes-requested"
      ? {
          ...count(task, attemptId, "rejectionCount"),
          diagnosis: recordRejection(task, next.revision, verdict.summary, gate),
        }
      : task.diagnosis?.blocker
        ? { ...task, diagnosis: Struct.omit(task.diagnosis, ["blocker"]) }
        : task),
    reviewGate: gate,
    review: {
      result,
      ...(requiredChecks && { requiredChecks }),
      ...(delivery && { delivery }),
      reviewerDelegationId: reviewer.delegationId,
      verdict: verdict.verdict,
      summary: verdict.summary,
      revision: next.revision,
    },
  };
  const automatic =
    verdict.verdict === "approved" && gate.policy.autoAccept && reviewChecksSatisfied(reviewed);
  return replace(next, {
    ...Struct.omit(reviewed, ["acceptance"]),
    acceptedResult: automatic ? result : null,
    ...(automatic && { acceptance: { result, source: "automatic" as const } }),
  });
}
