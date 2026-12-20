import {
  PositiveInt,
  type TeamleadAttemptId,
  type TeamleadRecordedReview,
  TeamleadResultRef,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

const identifier = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._:/-]{0,127}$/u));

// Opposite symptoms share a stable area and invariant. A reproduction identifies
// the behavior exercised, independent of test name or implementation.
const Observation = Schema.Struct({
  area: identifier,
  invariant: identifier,
  reproduction: identifier,
  outcome: Schema.Literals(["failed", "passed"]),
});

/** One complete rejection per counted attempt, in revision order. Omit the history if
 * attribution is uncertain. Only report passes actually verified on this exact result. */
const TeamleadReviewEvidence = Schema.Struct({
  revision: PositiveInt,
  result: TeamleadResultRef,
  observations: Schema.Array(Observation),
});
export type TeamleadReviewEvidence = typeof TeamleadReviewEvidence.Type;
const isEvidence = Schema.is(TeamleadReviewEvidence);

type Defect = {
  area: string;
  invariant: string;
  attempts: TeamleadAttemptId[];
  reproductions: Set<string>;
};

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
  const failed = new Map<string, Defect>();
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

    failed.clear();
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
        if (!failed.has(key)) defect.attempts.push(result.attemptId);
        defect.reproductions.add(reproduction);
        defects.set(key, defect);
        failed.set(key, defect);
      }
    }
    if (!failed.size) return;
    // A partial pass can move the failure to the opposite symptom. Require all known
    // reproductions to pass together, without another violation on that result.
    for (const [key, checks] of passed) {
      const defect = defects.get(key);
      if (defect && !failed.has(key) && defect.reproductions.isSubsetOf(checks))
        defects.delete(key);
    }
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
