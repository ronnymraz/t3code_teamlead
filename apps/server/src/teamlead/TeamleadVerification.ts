import {
  TeamleadSha,
  type TeamleadCheckId,
  type TeamleadScope,
  type TeamleadTask,
} from "@t3tools/contracts";
import { active, matchesAttempt, reviewGapsMapped } from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

interface Requirement {
  readonly id: string;
  readonly kind: "check" | "model-eval";
}

export function verificationRequirements(ids: readonly TeamleadCheckId[]): Requirement[] {
  return ids.map((id) => ({ id, kind: id === "model-eval" ? "model-eval" : "check" }));
}

export interface VerificationContext {
  readonly scope: TeamleadScope;
  readonly repositoryId: string;
  /** Digest of check definitions and execution inputs, stable as the required set is resolved. */
  readonly inputsDigest: string;
  /** Server digest captured for this review revision, or null if unavailable. */
  readonly reviewInputsDigest: string | null;
  /** Complete server selection. Pass null unless it is known to cover all reported gaps. */
  readonly required: readonly Requirement[] | null;
}

const isSha = Schema.is(TeamleadSha);

/** Capture at dispatch and derive again from the current task before using any results. */
export function verificationTarget(task: TeamleadTask, context: VerificationContext) {
  const { currentAttempt: worker, review, reviewGate: gate } = task;
  const reviewer = gate?.reviewer;
  if (
    task.inputsChanged ||
    task.inputConflict ||
    !context.repositoryId.trim() ||
    !/^[0-9a-f]{64}$/.test(context.inputsDigest) ||
    gate?.status !== "settled" ||
    review?.verdict !== "approved" ||
    !review.revision ||
    review.result.taskId !== task.taskId ||
    !isSha(review.result.resultSha) ||
    !matchesAttempt(worker, review.result) ||
    worker.status !== "completed" ||
    active(worker) ||
    worker.resultSha !== review.result.resultSha ||
    !worker.resultIdentity ||
    !Equal.equals(gate.target, { ...review.result, ...worker.resultIdentity }) ||
    reviewer?.status !== "completed" ||
    active(reviewer) ||
    reviewer.taskId !== task.taskId ||
    reviewer.delegationId !== review.reviewerDelegationId ||
    !reviewer.childRunId ||
    reviewer.resultIdentity?.runId !== reviewer.childRunId ||
    reviewer.actualBaseSha !== review.result.resultSha ||
    reviewer.resultSha !== review.result.resultSha ||
    reviewer.verdict?.verdict !== "approved" ||
    reviewer.verdict.resultSha !== review.result.resultSha ||
    reviewer.verdict.checksNotRun === undefined ||
    (reviewer.verdict.checksNotRun !== null && !context.required?.length)
  )
    return undefined;

  const required: VerificationContext["required"] =
    context.required?.toSorted((a, b) => Order.String(a.id, b.id)) ?? null;
  return {
    scope: context.scope,
    repositoryId: context.repositoryId,
    inputsDigest: context.inputsDigest,
    required,
    dependencyDigest: worker.inputs?.digest ?? null,
    result: review.result,
    workerRunId: worker.resultIdentity.runId,
    reviewerDelegationId: reviewer.delegationId,
    reviewerRunId: reviewer.childRunId,
    reviewRevision: review.revision,
  } as const;
}

type Target = NonNullable<ReturnType<typeof verificationTarget>>;

// A JSON message cannot carry this marker. Only attach it when reading authorized executor records.
export const serverCheckSource = Symbol("Teamlead.serverCheckSource");

export interface TeamleadCheckRun {
  readonly target: Target;
  /** One snapshot per run. Sequence spans selections for this review and counts dispatches. */
  readonly sequence: number;
  readonly source: typeof serverCheckSource;
  readonly mode: "execute" | "dry-run";
  readonly status: "pending" | "running" | "passed" | "failed" | "partial" | "cancelled";
  /** Expand aggregates to concrete members with their server-defined kinds at dispatch. */
  readonly requested: readonly Requirement[];
  /** Only checks actually completed successfully, including concrete members of an aggregate. */
  readonly covered: ReadonlyArray<{ readonly id: string; readonly modelSamples?: number }>;
}

function hasCoverage(
  kind: Requirement["kind"],
  entry: TeamleadCheckRun["covered"][number] | undefined,
) {
  if (!entry) return false;
  if (kind === "check") return true;
  const { modelSamples } = entry;
  return (
    kind === "model-eval" &&
    modelSamples !== undefined &&
    Number.isSafeInteger(modelSamples) &&
    modelSamples > 0
  );
}

function checkState(kind: Requirement["kind"], required: boolean) {
  return { kind, required, pending: false, lastFailure: 0, lastPass: 0, lastSelectionPass: 0 };
}

/**
 * Only verified establishes execution of every required check. Reported completion can rely
 * entirely on this reviewer's statement. Neither status accepts or publishes a result.
 */
export function effectiveChecks(
  task: TeamleadTask,
  context: VerificationContext,
  runs: readonly TeamleadCheckRun[],
) {
  const target = verificationTarget(task, context);
  if (!target || !reviewGapsMapped(task, target.required?.map((check) => check.id) ?? []))
    return { status: "unresolved" } as const;

  // Changed or unrecorded inputs require fresh coverage of the full selection.
  const reportedComplete =
    task.reviewGate?.reviewer?.verdict?.checksNotRun === null &&
    context.reviewInputsDigest === target.inputsDigest;
  const { required, ...identity } = target;
  const checks = new Map(required?.map(({ id, kind }) => [id, checkState(kind, true)]));
  if (required && checks.size !== required.length) return { status: "unresolved" } as const;
  const knownSelection = checks.size > 0;
  if (!knownSelection && !reportedComplete) return { status: "unresolved" } as const;

  const seen = new Set<number>();
  for (const run of runs) {
    if (run.mode !== "execute" || run.source !== serverCheckSource) continue;
    const { required: selection, ...dispatched } = run.target;
    const { reviewerDelegationId, reviewerRunId, reviewRevision, ...inputs } = dispatched;
    const sameReview =
      reviewerDelegationId === identity.reviewerDelegationId &&
      reviewerRunId === identity.reviewerRunId &&
      reviewRevision === identity.reviewRevision;
    if (
      !Equal.equals(
        {
          ...inputs,
          reviewerDelegationId: identity.reviewerDelegationId,
          reviewerRunId: identity.reviewerRunId,
          reviewRevision: identity.reviewRevision,
        },
        identity,
      )
    )
      continue;
    // A replacement starts with no coverage. Outstanding failures belong to the worker inputs.
    if (!sameReview && (run.status === "passed" || reviewRevision >= identity.reviewRevision))
      continue;
    if (
      !Number.isSafeInteger(run.sequence) ||
      run.sequence < 1 ||
      seen.has(run.sequence) ||
      !run.requested.length
    )
      return { status: "unresolved" } as const;
    seen.add(run.sequence);
    // A different selection cannot prove current coverage, but its failures still count.
    const sameSelection = Equal.equals(selection, required);
    const covered = new Map(run.covered.map((entry) => [entry.id, entry]));
    for (const { id, kind } of run.requested) {
      const state = checks.get(id) ?? checkState(kind, false);
      if (!id.trim() || id.startsWith("aggregate:") || state.kind !== kind)
        return { status: "unresolved" } as const;
      checks.set(id, state);
      // An unfinished dispatch for a revoked reviewer can no longer settle on this review.
      if (sameReview && (run.status === "pending" || run.status === "running"))
        state.pending = true;
      else if (run.status === "passed" && hasCoverage(kind, covered.get(id))) {
        state.lastPass = Math.max(state.lastPass, run.sequence);
        if (sameSelection)
          state.lastSelectionPass = Math.max(state.lastSelectionPass, run.sequence);
      } else state.lastFailure = Math.max(state.lastFailure, run.sequence);
    }
  }

  let reliesOnReport = !knownSelection;
  const outstanding: string[] = [];
  for (const [id, state] of checks) {
    if (state.pending || state.lastFailure > state.lastPass) outstanding.push(id);
    else if (state.required && state.lastSelectionPass <= state.lastFailure) {
      if (reportedComplete) reliesOnReport = true;
      else outstanding.push(id);
    }
  }
  if (outstanding.length) {
    // A later passing member can hide an earlier failure in the latest run. Only the full
    // dispatch history distinguishes a never-run evaluation from a failed or partial run.
    const unrunOnly = outstanding.every((id) => {
      const state = checks.get(id)!;
      return (
        state.required &&
        state.kind === "model-eval" &&
        !state.pending &&
        state.lastFailure === 0 &&
        state.lastPass === 0
      );
    });
    return { status: "incomplete", outstanding, ...(unrunOnly && { unrunOnly: true }) } as const;
  }
  if (reliesOnReport) return { status: "reported-complete" } as const;
  return { status: "verified" } as const;
}
