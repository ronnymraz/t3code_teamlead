import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
  RunId,
  ServerProviderAuthStatus,
  TeamleadPermissions,
  TeamleadTask,
} from "@t3tools/contracts";
import {
  correctionStep,
  occupied,
  rejected,
  userControlled,
} from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import { reviewTarget } from "./TeamleadProjection.ts";
import { recurringFindings, type TeamleadReviewEvidence } from "./TeamleadReviewEvidence.ts";

type RetryInput = {
  readonly task: TeamleadTask;
  /** Effective standing limit after applicable caps. Omit for legacy scheduling. */
  readonly adaptiveLimit?: TeamleadPermissions["retries"];
  /** Session halt, cancelled task or manual stop, including while a retry was waiting. */
  readonly stopped: boolean;
  /** Persisted terminal outcome time, never the time of reconciliation. */
  readonly outcomeAtMs: number;
  readonly reviewEvidence?: ReadonlyArray<TeamleadReviewEvidence>;
  readonly authStatus?: ServerProviderAuthStatus;
  /** The failed worker or reviewer result run. childRunId stays pinned to the assignment. */
  readonly failedRunId?: RunId;
  readonly error?: Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "runId" | "failure">;
  readonly previousFailure?: Pick<OrchestrationV2ProviderFailure, "class" | "code">;
};

const rootCause = [
  "compare-prior-attempts",
  "failing-reproduction",
  "proposed-causal-fix",
] as const;
const reassess = {
  action: "reassess",
  requires: ["architecture", "task-split", "dependencies", "eligible-model-or-effort"],
} as const;

// The largest finite standing grant also bounds a sequence of ever-changing failures.
const safetyLimit = 100;

/** Only retry and attachReviewer authorize scheduling after rechecking the grant and target.
 * Diagnosis and lead reassessment are prerequisites, never permission to start implementation. */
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
  if (
    (count > safetyLimit && !(correction && task.diagnosis?.occurrences)) ||
    (typeof adaptiveLimit === "number" && count > adaptiveLimit)
  )
    return { action: "hold", reason: "limit" } as const;
  if (input.authStatus === "unauthenticated")
    return { action: "hold", reason: "credentials" } as const;

  const retryAtMs = outcomeAtMs + Math.min(60_000, 1000 * 2 ** (count - 1));
  if (review) {
    if (task.diagnosis?.requested && task.diagnosis.attemptId === worker.attemptId)
      return { action: "hold", reason: "review-blocked" } as const;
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
    const verdict = reviewer?.verdict;
    if (
      gate &&
      (gate.status !== "settled" ||
        !gate.independence ||
        !gate.target ||
        !Equal.equals(gate.target, reviewTarget(worker)) ||
        reviewer?.status !== "completed" ||
        reviewer.delegationId !== task.review?.reviewerDelegationId ||
        verdict?.verdict !== "changes-requested" ||
        verdict.resultSha !== worker.resultSha)
    )
      return { action: "hold", reason: "review-blocked" } as const;
    if (verdict && verdict.checksNotRun !== null)
      return { action: "hold", reason: "checks-not-run" } as const;
    if (!task.review || !(task.review.summary ?? verdict?.summary)?.trim())
      return { action: "hold", reason: "missing-findings" } as const;

    const priorSha = worker.correction?.resultSha;
    if (task.diagnosis && (task.diagnosis.occurrences || !input.reviewEvidence)) {
      switch (correctionStep(task)) {
        case "analyze":
          return {
            action: "analyzeRootCause",
            reason: "repeated-findings",
            requires: rootCause,
            findings: [],
            retryAtMs,
          } as const;
        case "diagnose":
          if (
            gate &&
            (typeof adaptiveLimit !== "number" || (task.reviewRetries ?? 0) < adaptiveLimit)
          )
            return {
              action: "attachReviewer",
              reason: "independent-diagnosis",
              retryAtMs,
            } as const;
          return { action: "hold", reason: "review-blocked" } as const;
        case "reassess":
          return { ...reassess, reason: "repeated-findings", retryAtMs } as const;
        case "retry":
          return {
            action: "retry",
            reason: "correction",
            requires: ["focused-feedback"],
            findings: [],
            retryAtMs,
          } as const;
        default:
          return { action: "hold", reason: "no-progress" } as const;
      }
    }
    const assessment =
      input.reviewEvidence && recurringFindings(input.reviewEvidence, task.review, count, priorSha);
    if (assessment && assessment.occurrences > 1) {
      const { findings, occurrences } = assessment;
      const repeated = { reason: "repeated-findings", findings, retryAtMs } as const;
      if (occurrences === 2)
        return { ...repeated, action: "analyzeRootCause", requires: rootCause } as const;
      if (occurrences === 3)
        return {
          ...repeated,
          action: "diagnoseIndependently",
          requires: [...rootCause, "independent-diagnosis", "materially-different-strategy"],
        } as const;
      return { ...repeated, ...reassess } as const;
    }
    if (priorSha === worker.resultSha || assessment?.previousSha === worker.resultSha)
      return { action: "hold", reason: "no-progress" } as const;
    if (!assessment && (count > 1 || input.reviewEvidence))
      return { ...reassess, reason: "missing-evidence", retryAtMs } as const;
    return {
      action: "retry",
      reason: "correction",
      requires: ["focused-feedback"],
      findings: assessment?.findings ?? [],
      retryAtMs,
    } as const;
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
