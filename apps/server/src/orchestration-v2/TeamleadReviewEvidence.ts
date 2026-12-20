import {
  PositiveInt,
  type TeamleadAttemptId,
  type TeamleadRecordedReview,
  TeamleadResultRef,
  TeamleadObservations,
  type TeamleadTask,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

/** One complete rejection per counted attempt, in revision order. Omit the history if
 * attribution is uncertain. Only report passes actually verified on this exact result. */
const TeamleadReviewEvidence = Schema.Struct({
  revision: PositiveInt,
  result: TeamleadResultRef,
  observations: TeamleadObservations,
});
export type TeamleadReviewEvidence = typeof TeamleadReviewEvidence.Type;
const isEvidence = Schema.is(TeamleadReviewEvidence);

type Defect = {
  area: string;
  invariant: string;
  attempts: TeamleadAttemptId[];
  reproductions: Set<string>;
};

function observe(
  defects: Map<string, Defect>,
  attemptId: TeamleadAttemptId,
  observations: TeamleadReviewEvidence["observations"],
) {
  const failed = new Map<string, Defect>();

  const passed = new Map<string, Set<string>>();
  for (const { area, invariant, reproduction, outcome } of observations) {
    const key = `${area}#${invariant}`;
    if (outcome === "passed") {
      const checks = passed.get(key) ?? new Set<string>();
      checks.add(reproduction);
      passed.set(key, checks);
    } else {
      const defect: Defect = defects.get(key) ?? {
        area,
        invariant,
        attempts: [],
        reproductions: new Set<string>(),
      };
      if (!failed.has(key)) defect.attempts.push(attemptId);
      defect.reproductions.add(reproduction);
      defects.set(key, defect);
      failed.set(key, defect);
    }
  }
  // A partial pass can move the failure to the opposite symptom. Require all known
  // reproductions to pass together, without another violation on that result.
  for (const [key, checks] of passed) {
    const defect = defects.get(key);
    if (defect && !failed.has(key) && defect.reproductions.isSubsetOf(checks)) defects.delete(key);
  }
  return failed;
}

/** Count one occurrence per rejected attempt, even if several reproductions fail. */
export function recurringFindings(
  history: ReadonlyArray<TeamleadReviewEvidence>,
  review: TeamleadRecordedReview,
  count: number,
  priorSha: string | undefined,
) {
  const latest = history.at(-1);
  const previousSha = history.at(-2)?.result?.resultSha;
  if (
    history.length !== count ||
    !latest ||
    latest.revision !== review.revision ||
    !Equal.equals(latest.result, review.result) ||
    (priorSha !== undefined && previousSha !== priorSha)
  )
    return;

  const attempts = new Set<TeamleadAttemptId>();
  const defects = new Map<string, Defect>();
  let failed = new Map<string, Defect>();
  let revision = 0;
  for (const entry of history) {
    if (entry?.observations?.length > 16 || !isEvidence(entry)) return;
    const { result, observations } = entry;
    if (
      result.taskId !== review.result.taskId ||
      attempts.has(result.attemptId) ||
      entry.revision <= revision
    )
      return;
    revision = entry.revision;
    attempts.add(result.attemptId);

    failed = observe(defects, result.attemptId, observations);
    if (!failed.size) return;
  }
  const findings = Array.from(failed.values(), ({ area, invariant, attempts, reproductions }) => ({
    area,
    invariant,
    attempts,
    reproductions: [...reproductions],
  }));
  return {
    findings,
    previousSha,
    occurrences: Math.max(...findings.map((finding) => finding.attempts.length)),
  };
}

type Diagnosis = NonNullable<TeamleadTask["diagnosis"]>;

const clip = (text: string) => text.slice(0, 320).trim() || "Unreported";

export function recordRejection(
  task: TeamleadTask,
  reviewRevision: number,
  summary: string,
  gate?: TeamleadTask["reviewGate"],
): Diagnosis {
  const attemptId = task.currentAttempt!.attemptId;
  const last = task.diagnosis;
  const same = last?.attemptId === attemptId;
  const verdict = gate?.reviewer?.verdict;
  const prior = new Map(last?.open.map((d) => [d.area + "#" + d.invariant, d]));
  const defects = new Map<string, Defect>();
  for (const [key, d] of prior)
    defects.set(key, {
      area: d.area,
      invariant: d.invariant,
      attempts: [],
      reproductions: new Set(d.reproductions),
    });
  const missing = gate && verdict?.checksNotRun !== null;
  const failed = observe(defects, attemptId, missing ? [] : (verdict?.observations ?? []));
  // A replacement review can identify a legacy failure, but cannot prove that
  // earlier unstructured rejections were unrelated.
  const legacy =
    same && !last.occurrences && !last.blocker && !!gate && (task.rejectionCount ?? 0) > 1;
  const open = [...defects].map(([key, d]) => {
    const old = prior.get(key);
    return {
      area: d.area,
      invariant: d.invariant,
      count:
        (old?.count ?? (legacy ? task.rejectionCount! - 1 : 0)) +
        (failed.has(key) && !(same && old?.lastFailure === last.reviewRevision) ? 1 : 0),
      lastFailure: failed.has(key) ? reviewRevision : old!.lastFailure,
      original: old?.original ?? clip(summary),
      reproductions: [...d.reproductions].slice(0, 16),
      tried: old?.tried ?? [],
    };
  });
  const overflow = open.length > 32 || [...defects.values()].some((d) => d.reproductions.size > 16);
  const occurrences = failed.size
    ? Math.max(...open.filter((d) => failed.has(d.area + "#" + d.invariant)).map((d) => d.count))
    : 0;
  const unresolved =
    same &&
    last.requested &&
    last.open.some(
      (item) =>
        item.lastFailure === last.reviewRevision &&
        !failed.has(item.area + "#" + item.invariant) &&
        defects.has(item.area + "#" + item.invariant),
    );
  const blocker = missing
    ? "Required checks are missing or unreported. Restore check coverage and review this commit again."
    : unresolved
      ? "The diagnostic review did not reproduce or verify every prior failure on this commit."
      : same && last.requested && !verdict?.analysis
        ? "Independent review did not supply a cause and a failing reproduction. Recheck this commit with a qualified reviewer."
        : overflow
          ? "Too many unresolved findings for one correction. Split this task and review the smaller scope."
          : undefined;
  return {
    reviewRevision,
    attemptId,
    occurrences: same
      ? Math.max(last.occurrences, occurrences, legacy ? task.rejectionCount! : 0)
      : occurrences,
    open: open.slice(0, 32),
    recent: last?.recent ?? [],
    ...(same && last.requested && { requested: true }),
    ...(blocker && { blocker }),
  };
}

export function recordCorrection(task: TeamleadTask): Diagnosis | undefined {
  const d = task.diagnosis;
  const review = task.review;
  if (!d || !review || d.reviewRevision !== review.revision) return d;
  const verdict = task.reviewGate?.reviewer?.verdict;
  const analysis = verdict?.analysis ?? review.analysis;
  const strategy = d.reassessment?.strategy ?? analysis?.strategy;
  return {
    ...d,
    open: d.open.map((item) =>
      strategy && item.lastFailure === review.revision
        ? { ...item, tried: [...item.tried, strategy.id].slice(-32) }
        : item,
    ),
    recent: [
      ...d.recent.slice(-2),
      {
        reviewRevision: d.reviewRevision,
        sha: review.result.resultSha,
        finding: clip(review.summary ?? "Unreported"),
        checks: clip(
          analysis?.evidence ??
            (verdict?.checksNotRun === null ? "Required checks ran" : "Unreported"),
        ),
        ...(analysis && {
          cause: analysis.cause,
          reproduce: analysis.reproduce,
          previous: analysis.previous,
        }),
        ...(strategy && { strategy }),
      },
    ],
  };
}
