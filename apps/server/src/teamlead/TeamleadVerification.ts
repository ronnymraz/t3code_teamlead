import { TeamleadSha, type TeamleadScope, type TeamleadTask } from "@t3tools/contracts";
import { active, matchesAttempt } from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

interface Requirement {
  readonly id: string;
  readonly kind: "check" | "model-eval";
}

interface VerificationContext {
  readonly scope: TeamleadScope;
  readonly repositoryId: string;
  /** Recomputed by the server from the check definitions, selection and relevant execution inputs. */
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

  return {
    scope: context.scope,
    repositoryId: context.repositoryId,
    inputsDigest: context.inputsDigest,
    required: context.required,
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
  /** One snapshot per run, ordered by server dispatch sequence, not completion time. */
  readonly sequence: number;
  readonly source: typeof serverCheckSource;
  readonly mode: "execute" | "dry-run";
  readonly status: "pending" | "running" | "passed" | "failed" | "partial" | "cancelled";
  /** Expand aggregates to concrete members with their server-defined kinds at dispatch. */
  readonly requested: readonly Requirement[];
  /** Only checks actually completed successfully, including concrete members of an aggregate. */
  readonly covered: ReadonlyArray<{ readonly id: string; readonly modelSamples?: number }>;
}

function coveredBy(run: TeamleadCheckRun, check: Requirement) {
  if (run.status !== "passed") return false;
  return run.covered.some(
    ({ id, modelSamples }) =>
      id === check.id &&
      (check.kind === "check" ||
        (check.kind === "model-eval" &&
          modelSamples !== undefined &&
          Number.isSafeInteger(modelSamples) &&
          modelSamples > 0)),
  );
}

/** Verification never changes the verdict, accepts a result or grants publication. */
export function effectiveChecks(
  task: TeamleadTask,
  context: VerificationContext,
  runs: readonly TeamleadCheckRun[],
) {
  const target = verificationTarget(task, context);
  if (!target) return { status: "unresolved" } as const;

  // Changed or unrecorded inputs require fresh coverage of the full selection.
  const reportedComplete =
    task.reviewGate?.reviewer?.verdict?.checksNotRun === null &&
    context.reviewInputsDigest === target.inputsDigest;
  const checks = new Map(target.required?.map((check) => [check.id, check]));
  if (target.required && checks.size !== target.required.length)
    return { status: "unresolved" } as const;
  const knownSelection = checks.size > 0;
  if (!knownSelection && !reportedComplete) return { status: "unresolved" } as const;

  const latest = new Map<string, TeamleadCheckRun>();
  const pending = new Set<string>();
  const seen = new Set<number>();
  for (const run of runs) {
    if (
      run.mode !== "execute" ||
      run.source !== serverCheckSource ||
      !Equal.equals(run.target, target)
    )
      continue;
    if (
      !Number.isSafeInteger(run.sequence) ||
      run.sequence < 1 ||
      seen.has(run.sequence) ||
      !run.requested.length
    )
      return { status: "unresolved" } as const;
    seen.add(run.sequence);
    for (const check of run.requested) {
      const { id } = check;
      const expected = checks.get(id);
      if (!id.trim() || id.startsWith("aggregate:") || (expected && expected.kind !== check.kind))
        return { status: "unresolved" } as const;
      if (!knownSelection) checks.set(id, check);
      if (run.status === "pending" || run.status === "running") pending.add(id);
      const previous = latest.get(id);
      if (!previous || previous.sequence < run.sequence) latest.set(id, run);
    }
  }

  let reliesOnReport = !knownSelection;
  const outstanding: string[] = [];
  for (const check of checks.values()) {
    const run = latest.get(check.id);
    if (!run && reportedComplete) reliesOnReport = true;
    else if (!run || pending.has(check.id) || !coveredBy(run, check)) outstanding.push(check.id);
  }
  if (outstanding.length) return { status: "incomplete", outstanding } as const;
  if (reliesOnReport) return { status: "reported-complete" } as const;
  return { status: "verified" } as const;
}
