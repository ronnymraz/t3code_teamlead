import {
  type ProviderInstanceId,
  type TeamleadAttemptRef,
  teamleadModelAllowed,
  type TeamleadSession,
  type TeamleadStoredPlan,
  type TeamleadTaskId,
} from "@t3tools/contracts";

import { active, dependencyInputs, reviewing, teamleadProgress } from "./teamleadProgress.ts";

type Launch = TeamleadAttemptRef & { readonly providerInstanceId: ProviderInstanceId };

/**
 * The ceiling counts occupied tasks. Resource and provider limits count individual attempts.
 * All limits include existing reservations.
 * Omit unknown limits. A known zero prevents new starts.
 */
export interface TeamleadCapacityOptions {
  readonly hardCeiling?: number | null;
  readonly resourceLimit?: number;
  readonly providerLimits?: ReadonlyMap<ProviderInstanceId, number>;
  readonly outstandingLaunches?: readonly Launch[];
  /** For example, dependents whose inputs could not be prepared on this pass. */
  readonly unavailable?: ReadonlySet<TeamleadTaskId>;
}

export interface TeamleadStart {
  readonly taskId: TeamleadTaskId;
  readonly kind: "worker" | "review";
  readonly providerInstanceId: ProviderInstanceId;
}

export interface TeamleadCapacity {
  readonly occupied: number;
  /** Refresh pending review results independently. Only verified results can be ready. */
  readonly ready: readonly TeamleadStart[];
  readonly starts: readonly TeamleadStart[];
  readonly limitedBy:
    | "unapproved"
    | "halted"
    | "ready"
    | "authorization"
    | "ceiling"
    | "resources"
    | "provider";
}

export function teamleadCapacity(
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  options: TeamleadCapacityOptions = {},
): TeamleadCapacity {
  const attempts = new Set<string>();
  const busy = new Set<TeamleadTaskId>();
  const usage = new Map<ProviderInstanceId, number>();
  const use = (id: ProviderInstanceId) => usage.set(id, (usage.get(id) ?? 0) + 1);
  const count = (launch: Launch) => {
    const key = JSON.stringify([launch.planVersion, launch.taskId, launch.attemptId]);
    if (attempts.has(key)) return false;
    attempts.add(key);
    busy.add(launch.taskId);
    use(launch.providerInstanceId);
    return true;
  };
  for (const task of session.tasks) {
    if (task.currentAttempt && active(task.currentAttempt)) count(task.currentAttempt);
    if (task.reviewGate?.reviewer && reviewing(task)) count(task.reviewGate.reviewer);
  }
  // Progress counts a worker and reviewer on the same task as one occupied task.
  let occupied = busy.size;
  for (const launch of options.outstandingLaunches ?? []) {
    if (count(launch)) occupied++;
  }

  const progress = teamleadProgress(session, plan);
  if (progress.status === "unapproved" || progress.status === "halted")
    return { occupied, ready: [], starts: [], limitedBy: progress.status };

  const rows = new Map(session.tasks.map((task) => [task.taskId, task]));
  const ready: TeamleadStart[] = [];
  for (const spec of plan.tasks) {
    const { taskId } = spec;
    const state = progress.tasks.get(taskId)?.kind;
    if (state !== "starting" && state !== "queued") continue;
    if (busy.has(taskId) || options.unavailable?.has(taskId)) continue;
    const task = rows.get(taskId);
    if (!task) continue;
    const attempt = task.currentAttempt;
    const gate = task.reviewGate;
    if (!attempt) {
      ready.push({ taskId, kind: "worker", providerInstanceId: spec.worker.providerInstanceId });
    } else if (
      // A running gate awaiting settlement also shows as starting.
      gate?.status === "pending" &&
      !gate.reviewer &&
      spec.worker.role === "implementation" &&
      (!plan.limits ||
        (teamleadModelAllowed(plan.limits.reviewers, gate.policy) &&
          gate.policy.autoAccept === plan.limits.autoAccept)) &&
      attempt.status === "completed" &&
      attempt.resultSha &&
      attempt.resultIdentity &&
      dependencyInputs(session, spec)
    ) {
      ready.push({ taskId, kind: "review", providerInstanceId: gate.policy.providerInstanceId });
    }
  }

  const available: TeamleadStart[] = [];
  for (const candidate of ready) {
    const id = candidate.providerInstanceId;
    const providerLimit = options.providerLimits?.get(id) ?? Infinity;
    if ((usage.get(id) ?? 0) + 1 <= providerLimit) {
      available.push(candidate);
      use(id);
    }
  }

  const authorization = plan.maxParallelism - occupied;
  const ceiling = (options.hardCeiling ?? Infinity) - occupied;
  const resources = (options.resourceLimit ?? Infinity) - attempts.size;
  const limit = Math.min(authorization, ceiling, resources);
  const starts = available.slice(0, Math.max(0, limit));
  let limitedBy: TeamleadCapacity["limitedBy"] = "ready";
  if (starts.length < available.length) {
    limitedBy = limit === ceiling ? "ceiling" : limit === resources ? "resources" : "authorization";
  } else if (available.length < ready.length) {
    limitedBy = "provider";
  }
  return { occupied, ready, starts, limitedBy };
}
