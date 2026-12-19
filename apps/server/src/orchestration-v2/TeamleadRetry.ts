import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
  RunId,
  ServerProviderAuthStatus,
  TeamleadPermissions,
  TeamleadTask,
} from "@t3tools/contracts";
import { occupied, rejected, userControlled } from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import { reviewTarget } from "./TeamleadProjection.ts";

type RetryInput = {
  readonly task: TeamleadTask;
  /** Omit for legacy scheduling. Zero explicitly disables automatic retries. */
  readonly adaptiveLimit?: TeamleadPermissions["retries"];
  /** Session halt, cancelled task or manual stop, including while a retry was waiting. */
  readonly stopped: boolean;
  /** Persisted terminal outcome time, never the time of reconciliation. */
  readonly outcomeAtMs: number;
  readonly authStatus?: ServerProviderAuthStatus;
  /** The failed worker or reviewer result run. childRunId stays pinned to the assignment. */
  readonly failedRunId?: RunId;
  readonly error?: Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "runId" | "failure">;
  readonly previousFailure?: Pick<OrchestrationV2ProviderFailure, "class" | "code">;
};

const normalize = (text?: string) => text?.trim().replace(/\s+/gu, " ").toLowerCase();

// The largest finite standing grant also bounds a sequence of ever-changing failures.
const safetyLimit = 100;

/** The caller rechecks the grant and dispatches against the same attempt or reviewer policy. */
export function decideTeamleadRetry(input: RetryInput) {
  const { task, adaptiveLimit, outcomeAtMs, error, previousFailure } = input;
  const worker = task.currentAttempt;
  const gate = task.reviewGate;
  const reviewer = gate?.reviewer;
  if (adaptiveLimit === undefined) return { action: "none", reason: "legacy" } as const;
  if (adaptiveLimit === 0) return { action: "none", reason: "disabled" } as const;
  if (!worker || worker.taskId !== task.taskId || worker.supersededBy || task.acceptedResult)
    return { action: "none", reason: "inactive" } as const;
  // A stopped reviewer blocks review as review-failed. If the gate blocked first,
  // reconciliation cancels a reservation or interrupts a running reviewer.
  const reviewerCleanup =
    gate?.status === "blocked" &&
    gate.reasonCode !== undefined &&
    gate.reasonCode !== "review-failed" &&
    gate.reasonCode !== "missing-verdict";
  if (
    input.stopped ||
    task.retryHeld ||
    gate?.status === "revoked" ||
    gate?.stopFailed ||
    worker.status === "cancelled" ||
    worker.status === "interrupted" ||
    (!reviewerCleanup && (reviewer?.status === "cancelled" || reviewer?.status === "interrupted"))
  )
    return { action: "none", reason: "stopped" } as const;
  if (
    userControlled(task) ||
    task.inputsChanged ||
    task.inputConflict ||
    [worker, reviewer].some(
      (a) => a?.pendingApproval || a?.questions.some((q) => q.status === "pending"),
    )
  )
    return { action: "hold", reason: "human-input" } as const;
  if (occupied(task)) return { action: "none", reason: "active" } as const;

  const review = worker.status === "completed" && gate?.status === "blocked";
  const correction = rejected(task, worker);
  if (!review && !correction && worker.status !== "failed")
    return { action: "none", reason: "no-retry" } as const;
  const count = review
    ? (task.reviewRetries ?? 0) + 1
    : correction
      ? task.rejectionCount
      : task.failureCount;
  if (!count || !Number.isSafeInteger(outcomeAtMs))
    return { action: "hold", reason: "missing-evidence" } as const;
  if (count > safetyLimit || (adaptiveLimit !== "unlimited" && count > adaptiveLimit))
    return { action: "hold", reason: "limit" } as const;
  if (input.authStatus === "unauthenticated")
    return { action: "hold", reason: "credentials" } as const;

  const retryAtMs = outcomeAtMs + Math.min(60_000, 1000 * 2 ** (count - 1));
  if (review) {
    if (
      !gate.target ||
      !Equal.equals(gate.target, reviewTarget(worker)) ||
      !(
        gate.reasonCode === "review-failed" ||
        gate.reasonCode === "missing-verdict" ||
        gate.reasonCode === "dispatch"
      )
    )
      return { action: "hold", reason: "review-blocked" } as const;
  } else if (correction) {
    const findings = normalize(task.review?.summary ?? reviewer?.verdict?.summary);
    const prior = worker.correction;
    if (!findings) return { action: "hold", reason: "missing-findings" } as const;
    const priorFindings = normalize(prior?.findings);
    if (findings === priorFindings) return { action: "hold", reason: "repeated-findings" } as const;
    if (count > 1 && !prior?.resultSha && !priorFindings)
      return { action: "hold", reason: "missing-evidence" } as const;
    if (prior?.resultSha === worker.resultSha)
      return { action: "hold", reason: "no-progress" } as const;
    return { action: "retry", reason: "correction", retryAtMs } as const;
  }

  const action = review ? "attachReviewer" : "retry";
  if (!error && review) {
    if (count > 1) return { action: "hold", reason: "no-progress" } as const;
    return { action, reason: "review-recovery", retryAtMs } as const;
  }
  if (!error?.runId || error.runId !== input.failedRunId)
    return { action: "hold", reason: "missing-evidence" } as const;

  const { failure } = error;
  if (failure.verificationUrl || failure.class === "permission_error")
    return { action: "hold", reason: "human-input" } as const;
  const changed =
    previousFailure &&
    (previousFailure.class !== failure.class || previousFailure.code !== failure.code);
  // A third automatic retry needs a different failure, even if the provider rewrites the message.
  if (count > 2 && !changed) return { action: "hold", reason: "no-progress" } as const;
  if (failure.class === "usage_limit") {
    const reset =
      failure.resetAt && /(?:Z|[+-]\d\d:\d\d)$/u.test(failure.resetAt)
        ? Date.parse(failure.resetAt)
        : NaN;
    if (!(reset > outcomeAtMs)) return { action: "hold", reason: "missing-reset" } as const;
    return { action, reason: "provider-reset", retryAtMs: Math.max(reset, retryAtMs) } as const;
  }
  if (
    failure.retryable === false ||
    (failure.class !== "transport_error" &&
      !(failure.class === "provider_error" && failure.retryable))
  )
    return { action: "hold", reason: "non-transient" } as const;
  return { action, reason: changed ? "changed-failure" : "transient", retryAtMs } as const;
}
