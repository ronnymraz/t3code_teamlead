import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  ProjectId,
  NodeId,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpDelegatedTaskStatus,
  OrchestratorMcpTaskRole,
} from "./orchestratorMcp.ts";
import {
  TeamleadIndependence,
  TeamleadRetryLimit,
  TeamleadModelId,
} from "./teamleadPreferences.ts";
import { OrchestrationV2Actor } from "./orchestrationV2.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const TeamleadScope = Schema.Struct({
  environmentId: EnvironmentId,
  leadThreadId: ThreadId,
});
export type TeamleadScope = typeof TeamleadScope.Type;

export const TeamleadSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/));
export type TeamleadSha = typeof TeamleadSha.Type;

const Identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
export const TeamleadTaskId = Identifier.pipe(Schema.brand("TeamleadTaskId"));
export type TeamleadTaskId = typeof TeamleadTaskId.Type;
export const TeamleadAttemptId = Identifier.pipe(Schema.brand("TeamleadAttemptId"));
export type TeamleadAttemptId = typeof TeamleadAttemptId.Type;

const Text = TrimmedNonEmptyString.check(Schema.isMaxLength(16_384));
const maxTasks = 100;
const TEAMLEAD_PLAN_MAX_BYTES = 128 * 1024;
export const TEAMLEAD_HISTORY_MAX_ROWS = 50;
export const TEAMLEAD_HISTORY_MAX_BYTES = 256 * 1024;
const encoder = new TextEncoder();
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;

export const TeamleadEffort = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  value: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
}).annotate({ identifier: "TeamleadEffort" });
export type TeamleadEffort = typeof TeamleadEffort.Type;

const selectionFields = {
  manual: Schema.optionalKey(Schema.Boolean),
  why: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
};
export const TeamleadWorker = Schema.Struct({
  ...selectionFields,
  accounts: Schema.optionalKey(
    Schema.Struct({
      projectId: ProjectId,
      driver: ProviderDriverKind,
      instances: Schema.NonEmptyArray(ProviderInstanceId).check(Schema.isMaxLength(16)),
    }),
  ),
  effort: Schema.optionalKey(TeamleadEffort),
  environmentId: EnvironmentId,
  providerInstanceId: ProviderInstanceId,
  model: TeamleadModelId,
  role: OrchestratorMcpTaskRole,
}).annotate({ identifier: "TeamleadWorker" });
export type TeamleadWorker = typeof TeamleadWorker.Type;

export const TeamleadModelChoice = Schema.Struct({
  effort: TeamleadWorker.fields.effort,
  providerInstanceId: ProviderInstanceId,
  model: TeamleadWorker.fields.model,
}).annotate({ identifier: "TeamleadModelChoice" });
export type TeamleadModelChoice = typeof TeamleadModelChoice.Type;

export const TeamleadReviewerPolicy = Schema.Struct({
  ...selectionFields,
  ...TeamleadModelChoice.fields,
  autoAccept: Schema.Boolean,
}).annotate({ identifier: "TeamleadReviewerPolicy" });
export type TeamleadReviewerPolicy = typeof TeamleadReviewerPolicy.Type;

const levels = TeamleadIndependence.literals;

type ModelEvidence = { driver: string; model: string; executedModel?: string | null | undefined };
export function teamleadIndependence(
  work: ModelEvidence,
  review: ModelEvidence,
): TeamleadIndependence {
  const models = [work.model, work.executedModel];
  if (
    models.includes(review.model) ||
    (review.executedModel && models.includes(review.executedModel))
  )
    return "same-model";
  return work.driver === review.driver ? "same-provider" : "cross-provider";
}

export function independenceAllows(minimum: TeamleadIndependence, level: TeamleadIndependence) {
  return levels.indexOf(level) <= levels.indexOf(minimum);
}

const choices = Schema.Array(TeamleadModelChoice).check(Schema.isMaxLength(16));
export const TeamleadLimits = Schema.Struct({
  workers: choices.check(Schema.isMinLength(1)),
  reviewers: choices,
  maxTasks: PositiveInt.check(Schema.isLessThanOrEqualTo(maxTasks)),
  correctionCycles: NonNegativeInt.check(Schema.isLessThanOrEqualTo(5)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(1)),
  ),
  requireReview: Schema.Boolean,
  reviewIndependence: TeamleadIndependence.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("cross-provider" as const)),
  ),
  autoAccept: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});
export type TeamleadLimits = typeof TeamleadLimits.Type;

export function teamleadModelAllowed(
  choices: readonly TeamleadModelChoice[],
  choice: TeamleadModelChoice,
) {
  return choices.some(
    ({ providerInstanceId, model, effort }) =>
      providerInstanceId === choice.providerInstanceId &&
      model === choice.model &&
      effort?.id === choice.effort?.id &&
      effort?.value === choice.effort?.value,
  );
}

export const TeamleadCheckId = Schema.Literals([
  "git:diff",
  "node:test",
  "check:changed",
  "model-eval",
]);
export type TeamleadCheckId = typeof TeamleadCheckId.Type;
const RequiredChecks = Schema.Array(TeamleadCheckId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4),
  Schema.makeFilter((ids) => new Set(ids).size === ids.length),
);
const roleFit = Schema.Struct({
  priority: Schema.Literals(["quality", "routine"]),
  requiredCapabilities: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(8)),
  ),
  fits: Schema.Array(
    Schema.Struct({
      ...TeamleadModelChoice.fields,
      quality: Schema.Literals(["strong", "sufficient"]),
      efficient: Schema.optionalKey(Schema.Boolean),
      evidence: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    }),
  ).check(Schema.isMaxLength(16)),
}).annotate({ identifier: "TeamleadRoleFit" });
const taskFit = {
  workerFit: Schema.optionalKey(roleFit),
  reviewerFit: Schema.optionalKey(roleFit),
};
export const TeamleadTaskSpec = Schema.Struct({
  ...taskFit,
  serial: Schema.optionalKey(Schema.Literal(true)),
  requiredChecks: Schema.optionalKey(RequiredChecks),
  delivery: Schema.optionalKey(Schema.Literals(["local", "branch", "pull-request"])),
  taskId: TeamleadTaskId,
  cancelled: Schema.optionalKey(Schema.Literal(true)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  brief: Text,
  worker: TeamleadWorker,
  reviewer: Schema.optionalKey(TeamleadReviewerPolicy),
  dependsOn: Schema.Array(TeamleadTaskId).check(Schema.isMaxLength(maxTasks)),
});
export type TeamleadTaskSpec = typeof TeamleadTaskSpec.Type;

export const TeamleadTaskEdit = Schema.Union([
  Schema.TaggedStruct("add", {
    task: TeamleadTaskSpec,
    before: Schema.optionalKey(TeamleadTaskId),
  }),
  Schema.TaggedStruct("update", {
    ...taskFit,
    taskId: TeamleadTaskId,
    title: Schema.optionalKey(TeamleadTaskSpec.fields.title),
    brief: Schema.optionalKey(Text),
    worker: Schema.optionalKey(TeamleadWorker),
    reviewer: Schema.optionalKey(Schema.NullOr(TeamleadReviewerPolicy)),
    dependsOn: Schema.optionalKey(TeamleadTaskSpec.fields.dependsOn),
    before: Schema.optionalKey(Schema.NullOr(TeamleadTaskId)),
  }),
  Schema.TaggedStruct("cancel", { taskId: TeamleadTaskId }),
  Schema.TaggedStruct("restore", { taskId: TeamleadTaskId }),
]);
export type TeamleadTaskEdit = typeof TeamleadTaskEdit.Type;

const edits = Schema.NonEmptyArray(TeamleadTaskEdit).check(Schema.isMaxLength(maxTasks));

const validDependencies = Schema.makeFilter(
  (tasks: readonly TeamleadTaskSpec[]) => {
    const graph = new Map(tasks.map((task) => [task.taskId, task.dependsOn]));
    if (graph.size !== tasks.length) return false;
    const cancelled = new Set(tasks.filter((t) => t.cancelled).map((t) => t.taskId));
    const visiting = new Set<TeamleadTaskId>();
    const visited = new Set<TeamleadTaskId>();
    function visit(id: TeamleadTaskId): boolean {
      if (visited.has(id)) return true;
      const deps = graph.get(id);
      if (!deps || visiting.has(id) || new Set(deps).size !== deps.length) return false;
      visiting.add(id);
      if (!deps.every(visit)) return false;
      visiting.delete(id);
      visited.add(id);
      return true;
    }
    return tasks.every(
      ({ taskId, worker, reviewer, dependsOn }) =>
        (cancelled.has(taskId) || !dependsOn.some((id) => cancelled.has(id))) &&
        visit(taskId) &&
        (!reviewer || worker.role === "implementation"),
    );
  },
  { expected: "unique tasks with distinct, known, acyclic dependencies" },
);

// The owning thread's plan version identifies the entire immutable proposal, including briefs.
const planFields = {
  version: PositiveInt,
  brief: Text,
  baseSha: TeamleadSha,
  maxParallelism: PositiveInt.check(Schema.isLessThanOrEqualTo(maxTasks)),
  tasks: Schema.Array(TeamleadTaskSpec).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxTasks),
    validDependencies,
  ),
};
const planBudget = Schema.makeFilter(
  (plan: unknown) => jsonBytes(plan) <= TEAMLEAD_PLAN_MAX_BYTES,
  {
    expected: "a plan within the UTF-8 JSON byte budget",
  },
);
export const TeamleadStoredPlan = Schema.Struct({
  ...planFields,
  limits: Schema.optionalKey(TeamleadLimits),
}).check(planBudget);

export type TeamleadStoredPlan = typeof TeamleadStoredPlan.Type;

export function sameScope(a: TeamleadStoredPlan, b: TeamleadStoredPlan) {
  return (
    a.brief === b.brief &&
    a.baseSha === b.baseSha &&
    a.maxParallelism === b.maxParallelism &&
    Equal.equals(a.limits, b.limits)
  );
}

export function reviewMinimum(plan: TeamleadStoredPlan) {
  return plan.limits?.reviewIndependence ?? "cross-provider";
}

// Stored plans remain readable independently of proposal admission rules.
export const TeamleadProposedPlan = Schema.Struct({
  ...planFields,
  maxParallelism: planFields.maxParallelism.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(maxTasks)),
  ),
  limits: TeamleadLimits,
}).check(
  planBudget,
  Schema.makeFilter(
    ({ tasks, limits }) =>
      tasks.length <= limits.maxTasks &&
      (!limits.requireReview || limits.reviewers.length > 0) &&
      tasks.every(
        ({ worker, reviewer }) =>
          teamleadModelAllowed(limits.workers, worker) &&
          (!reviewer ||
            (teamleadModelAllowed(limits.reviewers, reviewer) &&
              reviewer.autoAccept === limits.autoAccept)),
      ),
    { expected: "tasks, models and review policies within the proposed limits" },
  ),
);

// Proposals can omit a reviewer for the server to assign. Persist only admitted plans.
export const TeamleadPlan = TeamleadProposedPlan.check(
  Schema.makeFilter(
    ({ limits, tasks }) =>
      !limits.requireReview ||
      tasks.every((t) => !!t.cancelled || t.worker.role !== "implementation" || !!t.reviewer),
    { expected: "an assigned reviewer on each implementation requiring review" },
  ),
);
export type TeamleadPlan = typeof TeamleadPlan.Type;

export const TeamleadPlanInput = Schema.Struct({ scope: TeamleadScope, planVersion: PositiveInt });
export type TeamleadPlanInput = typeof TeamleadPlanInput.Type;

export const TeamleadAttemptRef = Schema.Struct({
  planVersion: PositiveInt,
  taskId: TeamleadTaskId,
  attemptId: TeamleadAttemptId,
}).annotate({ identifier: "TeamleadAttemptRef" });
export type TeamleadAttemptRef = typeof TeamleadAttemptRef.Type;

export const TeamleadResultRef = Schema.Struct({
  ...TeamleadAttemptRef.fields,
  resultSha: TeamleadSha,
}).annotate({ identifier: "TeamleadResultRef" });
export type TeamleadResultRef = typeof TeamleadResultRef.Type;

const inputResults = Schema.Array(TeamleadResultRef).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(maxTasks),
);

const notes = Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4096)));
// resultSha and branch continue the rejected commit. inputs are the prerequisite results that
// commit was built on; it is continued only while they are still the task's required results.
export const TeamleadCorrection = Schema.Struct({
  from: TeamleadAttemptRef,
  resultSha: Schema.optionalKey(TeamleadSha),
  branch: Schema.optionalKey(GitRefName),
  inputs: Schema.optionalKey(inputResults),
  findings: Schema.optionalKey(Text),
  notes,
  by: Schema.Literals(["lead", "user"]),
});
export type TeamleadCorrection = typeof TeamleadCorrection.Type;

// A dependent's accepted prerequisite results, in dependsOn order. The attempt's baseSha is the
// candidate commit built from them on planBaseSha. The digest also binds the local repository.
export const TeamleadAttemptInputs = Schema.Struct({
  results: inputResults,
  planBaseSha: TeamleadSha,
  digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type TeamleadAttemptInputs = typeof TeamleadAttemptInputs.Type;

export const TEAMLEAD_CONFLICT_MAX_FILES = 20;
// The ordered inputs and plan base a dependent was held at, and the input whose merge failed.
// Incomplete history (a shallow clone) can be rechecked once the history is fetched.
export const TeamleadInputConflict = Schema.Struct({
  inputs: inputResults,
  planBaseSha: TeamleadSha,
  inputTaskId: TeamleadTaskId,
  reason: Schema.Literals(["conflict", "unrelated-history", "incomplete-history"]),
  files: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))).check(
    Schema.isMaxLength(TEAMLEAD_CONFLICT_MAX_FILES),
  ),
  fileCount: NonNegativeInt,
});
export type TeamleadInputConflict = typeof TeamleadInputConflict.Type;

const Child = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export const TeamleadQuestionRef = Schema.Struct({
  child: Child,
  requestId: RuntimeRequestId,
  runId: RunId,
}).annotate({ identifier: "TeamleadQuestionRef" });
export type TeamleadQuestionRef = typeof TeamleadQuestionRef.Type;

export const TeamleadQuestion = Schema.Struct({
  ...TeamleadQuestionRef.fields,
  ownership: Schema.Literals(["lead-answerable", "human-reserved"]),
  blocking: Schema.Boolean,
  status: Schema.Literals(["pending", "resolved"]),
});
export type TeamleadQuestion = typeof TeamleadQuestion.Type;

const TeamleadResultIdentity = Schema.Struct({
  runId: RunId,
  branch: GitRefName,
  driver: ProviderDriverKind,
  model: Schema.optionalKey(TeamleadWorker.fields.model),
});

export const TeamleadChecksNotRun = Schema.NullOr(
  Schema.Array(
    Schema.Struct({
      id: Schema.NullOr(TeamleadCheckId),
      reason: Text,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
).annotate({
  description:
    "null if all required checks finished. Otherwise give each missing check ID and reason. Use id null for all unlisted gaps.",
});
// Run output schemas reject JSON Schema patterns. Validate slugs on submission.
const findingId = Schema.String.check(
  Schema.makeFilter((value: string) => /^[a-z0-9][a-z0-9._:/-]{0,127}$/u.test(value), {
    expected: "a lowercase slug up to 128 characters",
  }),
);
const finding = { area: findingId, invariant: findingId };
const detail = TrimmedNonEmptyString.check(Schema.isMaxLength(320));
export const TeamleadObservations = Schema.Array(
  Schema.Struct({
    ...finding,
    reproduction: findingId,
    outcome: Schema.Literals(["failed", "passed"]),
  }),
).check(Schema.isMaxLength(16));

const strategy = Schema.Struct({
  id: findingId,
  change: detail,
  why: detail,
  expected: detail,
});
export const TeamleadAnalysis = Schema.Struct({
  cause: detail,
  reproduce: detail,
  evidence: detail,
  previous: detail,
  strategy: Schema.NullOr(strategy),
});
const assessment = Schema.Struct({
  reviewRevision: PositiveInt,
  architecture: detail,
  taskSplit: detail,
  dependencies: detail,
  modelOrEffort: detail,
  strategy: Schema.NullOr(strategy),
});

// Full verdicts and actions live in paged history. Keep only open invariants and
// a short working set on the task so reconnects do not replay every correction.
const diagnosis = Schema.Struct({
  reviewRevision: PositiveInt,
  attemptId: TeamleadAttemptId,
  occurrences: NonNegativeInt,
  open: Schema.Array(
    Schema.Struct({
      ...finding,
      count: PositiveInt,
      lastFailure: PositiveInt,
      original: detail,
      reproductions: Schema.Array(findingId).check(Schema.isMaxLength(16)),
      tried: Schema.Array(findingId).check(Schema.isMaxLength(32)),
    }),
  ).check(Schema.isMaxLength(32)),
  recent: Schema.Array(
    Schema.Struct({
      reviewRevision: PositiveInt,
      sha: TeamleadSha,
      finding: detail,
      checks: detail,
      cause: Schema.optionalKey(detail),
      reproduce: Schema.optionalKey(detail),
      previous: Schema.optionalKey(detail),
      strategy: Schema.optionalKey(strategy),
    }),
  ).check(Schema.isMaxLength(3)),
  reassessment: Schema.optionalKey(assessment),
  blocker: Schema.optionalKey(Text),
  requested: Schema.optionalKey(Schema.Literal(true)),
});

// A reviewer must report checksNotRun. It is optional here only so verdicts recorded before it
// existed still read; such a verdict, like a reported check that could not run, is not auto-accepted.
export const TeamleadVerdict = Schema.Struct({
  observations: Schema.optionalKey(TeamleadObservations),
  analysis: Schema.optionalKey(Schema.NullOr(TeamleadAnalysis)),
  resultSha: TeamleadSha,
  verdict: Schema.Literals(["approved", "changes-requested"]),
  summary: Text,
  checksNotRun: Schema.optionalKey(Schema.Union([TeamleadChecksNotRun, Text])),
});

const delegate = OrchestratorMcpDelegateTaskResult.fields;
export const TeamleadAttempt = Schema.Struct({
  ...TeamleadAttemptRef.fields,
  delegationId: NodeId,
  correction: Schema.optionalKey(TeamleadCorrection),
  supersededBy: Schema.optionalKey(TeamleadAttemptId),
  control: Schema.optionalKey(Schema.Literals(["lead", "user"])),
  child: Schema.NullOr(Child),
  childRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: delegate.model,
  requestedEffort: Schema.optionalKey(TeamleadEffort),
  dispatchedEffort: Schema.optionalKey(TeamleadEffort),
  executedModel: delegate.executedModel,
  branchProvenance: delegate.branchProvenance,
  setup: delegate.setup,
  baseSha: Schema.optionalKey(TeamleadSha),
  inputs: Schema.optionalKey(TeamleadAttemptInputs),
  actualBaseSha: Schema.optionalKey(TeamleadSha),
  resultSha: Schema.optionalKey(TeamleadSha),
  resultIdentity: Schema.optionalKey(TeamleadResultIdentity),
  verdict: Schema.optionalKey(TeamleadVerdict),
  status: OrchestratorMcpDelegatedTaskStatus,
  workState: delegate.workState,
  hasPendingChildRuns: Schema.Boolean,
  pendingApproval: delegate.pendingApproval,
  questions: Schema.Array(TeamleadQuestion).check(Schema.isMaxLength(100)),
});
export type TeamleadAttempt = typeof TeamleadAttempt.Type;

export const TeamleadReviewTarget = Schema.Struct({
  ...TeamleadResultRef.fields,
  ...TeamleadResultIdentity.fields,
});
export type TeamleadReviewTarget = typeof TeamleadReviewTarget.Type;

const ReviewBlockReason = Schema.Literals([
  "result-changed",
  "prerequisites",
  "unverified-result",
  "provider",
  "lead-unavailable",
  "verification",
  "dispatch",
  "identity",
  "review-failed",
  "review-input",
  "review-checkout",
  "missing-verdict",
]);

export const TeamleadReviewGate = Schema.Struct({
  policy: TeamleadReviewerPolicy,
  independence: Schema.optionalKey(TeamleadIndependence),
  status: Schema.Literals(["pending", "running", "blocked", "revoked", "settled", "waived"]),
  target: Schema.optionalKey(TeamleadReviewTarget),
  reviewer: Schema.optionalKey(TeamleadAttempt),
  reasonCode: Schema.optionalKey(ReviewBlockReason),
  stopFailed: Schema.optionalKey(Schema.Literal(true)),
  reason: Schema.optionalKey(Text),
});
export type TeamleadReviewGate = typeof TeamleadReviewGate.Type;

export const TeamleadReview = Schema.Struct({
  analysis: Schema.optionalKey(TeamleadAnalysis),
  result: TeamleadResultRef,
  verdict: Schema.Literals(["pending", "approved", "changes-requested"]),
  summary: Schema.optionalKey(Text),
  reviewerDelegationId: Schema.optionalKey(NodeId),
});
export type TeamleadReview = typeof TeamleadReview.Type;
/** A verdict as recorded, with the session revision that recorded it. */
export const TeamleadRecordedReview = Schema.Struct({
  delivery: TeamleadTaskSpec.fields.delivery,
  requiredChecks: Schema.optionalKey(RequiredChecks),
  ...TeamleadReview.fields,
  revision: Schema.optionalKey(PositiveInt),
});
export type TeamleadRecordedReview = typeof TeamleadRecordedReview.Type;

const landingFields = {
  repositoryId: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  destinationRef: GitRefName.check(
    Schema.isPattern(/^refs\/heads\/[^\p{Cc} ~^:?*[\\]+$/u),
    Schema.makeFilter(
      (ref) =>
        !ref.includes("..") &&
        !ref.includes("@{") &&
        !ref.endsWith(".") &&
        ref
          .split("/")
          .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")),
    ),
  ),
};
export const TeamleadLandingTarget = Schema.Union([
  Schema.Struct({
    result: TeamleadResultRef,
    operation: Schema.Literals(["merge", "cherry-pick"]),
    pullNumber: Schema.optionalKey(PositiveInt),
    ...landingFields,
    destinationTipSha: TeamleadSha,
  }),
  Schema.Struct({
    result: TeamleadResultRef,
    operation: Schema.Literal("push"),
    ...landingFields,
    destinationTipSha: Schema.NullOr(TeamleadSha),
  }),
]);
export type TeamleadLandingTarget = typeof TeamleadLandingTarget.Type;

const MergeCondition = Schema.Literals(["ci", "local", "checks"]);
export const TeamleadMergeConsent = Schema.Struct({
  exact: Schema.Boolean,
  revision: PositiveInt,
  bindings: Schema.Array(
    Schema.Struct({
      target: TeamleadLandingTarget,
      sourceBranch: Text,
      pullNumber: Schema.NullOr(PositiveInt),
      require: Schema.optionalKey(Schema.Array(MergeCondition)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(maxTasks)),
  condition: Schema.optional(MergeCondition),
  deferCi: Schema.Boolean,
});
export type TeamleadMergeConsent = typeof TeamleadMergeConsent.Type;

export const TeamleadLandingCheck = Schema.Struct({
  mergeCi: Schema.optionalKey(Schema.Literals(["absent", "passing", "blocked", "pending"])),
  consent: Schema.optionalKey(TeamleadMergeConsent),
  chatMessageId: Schema.optionalKey(MessageId),
  target: TeamleadLandingTarget,
  status: Schema.Literals(["ready", "blocked", "stale"]),
  reason: Schema.optionalKey(Text),
  checkedAt: IsoDateTime,
  /**
   * TeamLead's landing of the target: claimed before the destination is written, with the commit
   * it lands (the new local tip, or the pushed or reviewed head), then landed, or submitted to a
   * host that accepted a pull request merge and finishes it later.
   */
  landing: Schema.optionalKey(
    Schema.Struct({
      sha: TeamleadSha,
      state: Schema.Literals(["claimed", "submitted", "landed"]),
    }),
  ),
});
export type TeamleadLandingCheck = typeof TeamleadLandingCheck.Type;

const CheckRequirement = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["check", "model-eval"]),
});
export const TeamleadVerificationRun = Schema.Struct({
  automaticRetryOf: Schema.optionalKey(PositiveInt),
  grantCommandId: Schema.optionalKey(CommandId),
  sequence: PositiveInt,
  status: Schema.Literals(["pending", "running", "failed", "cancelled", "passed", "partial"]),
  requested: Schema.Array(CheckRequirement),
  covered: Schema.Array(
    Schema.Struct({ id: Schema.String, modelSamples: Schema.optionalKey(PositiveInt) }),
  ),
  target: Schema.Struct({
    scope: TeamleadScope,
    repositoryId: Text,
    inputsDigest: Text,
    dependencyDigest: Schema.NullOr(Schema.String),
    required: Schema.NullOr(Schema.Array(CheckRequirement)),
    result: TeamleadResultRef,
    workerRunId: RunId,
    reviewerDelegationId: NodeId,
    reviewerRunId: RunId,
    reviewRevision: PositiveInt,
  }),
});
export type TeamleadVerificationRun = typeof TeamleadVerificationRun.Type;
const DeliveryOutcome = Schema.Struct({
  passedChangedCheck: Schema.optionalKey(TeamleadVerificationRun.fields.target),
  result: TeamleadResultRef,
  grantCommandId: CommandId,
  status: Schema.Literals([
    "confirmation-required",
    "access-held",
    "push-deferred",
    "check-held",
    "check-pending",
    "already-present",
    "push-held",
    "pushed",
    "pr-held",
    "pr-opened",
  ]),
});
// Record once after the server has finished naming and reserving the isolated worktree.
export const TeamleadBackupAssignment = Schema.Struct({
  scope: TeamleadScope,
  projectId: ProjectId,
  repositoryId: TrimmedNonEmptyString,
  attempt: TeamleadAttemptRef,
  childThreadId: ThreadId,
  worktree: Schema.NonEmptyString,
  commonDir: Schema.NonEmptyString,
  branch: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  // Store the confirmed attempt.actualBaseSha. A correction can start at the rejected result.
  baseSha: TeamleadSha,
});
export type TeamleadBackupAssignment = typeof TeamleadBackupAssignment.Type;

const BackupClaim = Schema.Struct({
  phase: Schema.Literals(["prepared", "started"]),
  revision: PositiveInt,
  grantId: CommandId,
  assignment: TeamleadBackupAssignment,
  sha: TeamleadSha,
  expectedTip: Schema.NullOr(TeamleadSha),
  ref: TeamleadLandingTarget.members[1].fields.destinationRef,
});

export const TeamleadBackupRecord = Schema.Struct({
  assignment: TeamleadBackupAssignment,
  confirmedSha: Schema.NullOr(TeamleadSha),
  pending: Schema.NullOr(BackupClaim),
});
export type TeamleadBackupRecord = typeof TeamleadBackupRecord.Type;

const BackupStatus = Schema.Struct({
  state: Schema.Literals([
    "paused",
    "pending",
    "blocked",
    "error",
    "offline",
    "current",
    "idle",
    "disabled",
  ]),
  localSha: TeamleadSha,
  record: TeamleadBackupRecord,
});
export const TeamleadTask = Schema.Struct({
  backup: Schema.optionalKey(BackupStatus),
  diagnosis: Schema.optionalKey(diagnosis),
  deliveryOutcome: Schema.optionalKey(DeliveryOutcome),
  verification: Schema.optionalKey(
    Schema.Struct({
      status: Schema.Literals(["verified", "incomplete", "unresolved", "reported-complete"]),
      outstanding: Schema.Array(Schema.String),
      undispatched: Schema.optionalKey(Schema.Array(TeamleadCheckId)),
      unrunOnly: Schema.optionalKey(Schema.Boolean),
      run: TeamleadVerificationRun,
    }),
  ),
  taskId: TeamleadTaskId,
  currentAttempt: Schema.NullOr(TeamleadAttempt),
  review: Schema.NullOr(TeamleadRecordedReview),
  reviewGate: Schema.optionalKey(TeamleadReviewGate),
  correction: Schema.optionalKey(TeamleadCorrection),
  failureCount: Schema.optionalKey(NonNegativeInt),
  rejectionCount: Schema.optionalKey(NonNegativeInt),
  counted: Schema.optionalKey(TeamleadAttemptId),
  accountHold: Schema.optionalKey(TrimmedNonEmptyString),
  inputConflict: Schema.optionalKey(TeamleadInputConflict),
  inputsChanged: Schema.optionalKey(Schema.Literal(true)),
  acceptedResult: Schema.NullOr(TeamleadResultRef),
  acceptance: Schema.optionalKey(
    Schema.Struct({
      result: TeamleadResultRef,
      source: Schema.Literals(["automatic", "manual", "waived", "lead"]),
    }),
  ),
  landingCheck: Schema.NullOr(TeamleadLandingCheck),
  landingAuthorization: Schema.NullOr(TeamleadLandingTarget),
  standingLanding: Schema.optionalKey(CommandId),
  landingRevoked: Schema.optionalKey(Schema.Literal(true)),
  reviewRetries: Schema.optionalKey(NonNegativeInt),
  retryHeld: Schema.optionalKey(Text),
  retrySince: Schema.optionalKey(NonNegativeInt),
  retryStatus: Schema.optionalKey(Schema.Literal("Retry scheduled")),
});
export type TeamleadTask = typeof TeamleadTask.Type;

export const TeamleadDecision = Schema.Struct({
  reassessment: Schema.optionalKey(assessment),
  taskId: Schema.optionalKey(TeamleadTaskId),
  summary: Text,
  rationale: Text,
});
export type TeamleadDecision = typeof TeamleadDecision.Type;

export const TeamleadStartApproval = Schema.Struct({
  planVersion: PositiveInt,
  confirmedBaseSha: TeamleadSha,
  confirmReviewers: Schema.optionalKey(Schema.Literal(true)),
});
export type TeamleadStartApproval = typeof TeamleadStartApproval.Type;

const permissionFields = {
  level: Schema.Literals(["team", "project"]),
  projectId: ProjectId,
  mode: Schema.Literals(["supervised", "autonomous", "full-trust"]),
  retries: Schema.Union([TeamleadRetryLimit, Schema.Literals(["automatic", "unlimited"])]),
  // Missing on legacy grants whose displayed task budget may have been intentional.
  totalTaskCap: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  workerCeiling: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  backupRepositoryId: Schema.optionalKey(landingFields.repositoryId),
  publication: Schema.optionalKey(
    Schema.Struct({
      repositoryId: landingFields.repositoryId,
      mergeRef: landingFields.destinationRef,
    }),
  ),
};
export const TeamleadPermissions = Schema.Struct({
  ...permissionFields,
  commandId: CommandId,
  grantedBy: TrimmedNonEmptyString,
  leadThreadId: ThreadId,
  limits: TeamleadLimits,
  maxParallelism: PositiveInt,
});
export type TeamleadPermissions = typeof TeamleadPermissions.Type;

export const TeamleadSession = Schema.Struct({
  assignments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        taskId: TeamleadTaskId,
        worker: TeamleadWorker,
        reviewer: Schema.optionalKey(TeamleadReviewerPolicy),
      }),
    ),
  ),
  scope: TeamleadScope,
  revision: PositiveInt,
  planVersion: PositiveInt,
  startApproval: Schema.NullOr(TeamleadStartApproval),
  permissions: Schema.optionalKey(TeamleadPermissions),
  projectPermissions: Schema.optionalKey(TeamleadPermissions),
  proposedPlanVersion: Schema.optionalKey(PositiveInt),
  halted: Schema.optionalKey(Schema.Boolean),
  capacity: Schema.optionalKey(
    Schema.Struct({
      occupied: NonNegativeInt,
      limit: PositiveInt,
      ready: NonNegativeInt,
      limitedBy: TrimmedNonEmptyString,
    }),
  ),
  tasks: Schema.Array(TeamleadTask).check(Schema.isMaxLength(maxTasks)),
});
export type TeamleadSession = typeof TeamleadSession.Type;

const questionTarget = { attempt: TeamleadAttemptRef, question: TeamleadQuestionRef };
const revise = Schema.TaggedStruct("revise", { edits }).check(
  Schema.makeFilter((revision) => jsonBytes(revision) <= TEAMLEAD_PLAN_MAX_BYTES, {
    expected: "a revision within the UTF-8 JSON byte budget",
  }),
);
const chatAndLead = [
  Schema.TaggedStruct("attachReviewer", {
    result: TeamleadResultRef,
    policy: TeamleadReviewerPolicy,
  }),
  Schema.TaggedStruct("retry", { attempt: TeamleadAttemptRef, notes }),
  Schema.TaggedStruct("cancel", { attempt: TeamleadAttemptRef }),
  Schema.TaggedStruct("accept", { result: TeamleadResultRef }),
] as const;
const leadActions = [
  ...chatAndLead,
  Schema.TaggedStruct("review", { review: TeamleadReview }),
  Schema.TaggedStruct("decide", { decision: TeamleadDecision }),
  Schema.TaggedStruct("checkLanding", { target: TeamleadLandingTarget }),
] as const;
export const TeamleadLeadAction = Schema.Union([revise, ...leadActions]);
const personOnly = [
  Schema.TaggedStruct("setPermissions", {
    ...permissionFields,
    retries: permissionFields.retries.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("automatic" as const)),
    ),
    // Legacy supervised commands revoked the active grant and halted the team.
    change: Schema.optionalKey(Schema.Literals(["supervise", "inherit"])),
  }),
  Schema.TaggedStruct("answerQuestion", {
    ...questionTarget,
    answers: Schema.Record(Identifier, Text),
  }),
  Schema.TaggedStruct("approveAndStart", {
    ...TeamleadStartApproval.fields,
    extend: Schema.optionalKey(
      Schema.Struct({
        grant: CommandId,
        totalTaskCap: Schema.NullOr(PositiveInt),
        maxParallelism: PositiveInt,
      }),
    ),
  }),
  Schema.TaggedStruct("declineProposal", { planVersion: PositiveInt }),
  Schema.TaggedStruct("acceptWithoutReview", { result: TeamleadResultRef }),
  Schema.TaggedStruct("revokeReviewer", { attempt: TeamleadAttemptRef }),
  Schema.TaggedStruct("takeControl", { attempt: TeamleadAttemptRef }),
  Schema.TaggedStruct("releaseControl", { attempt: TeamleadAttemptRef }),
  Schema.TaggedStruct("halt", { planVersion: PositiveInt }),
  Schema.TaggedStruct("resume", { planVersion: PositiveInt }),
  Schema.TaggedStruct("reserveQuestion", questionTarget),
  Schema.TaggedStruct("releaseQuestion", questionTarget),
  Schema.TaggedStruct("authorizeLanding", { target: TeamleadLandingTarget }),
  Schema.TaggedStruct("revokeLanding", { target: TeamleadLandingTarget }),
  Schema.TaggedStruct("retryBackup", { attempt: TeamleadAttemptRef }),
  Schema.TaggedStruct("recheckInputs", { taskId: TeamleadTaskId }),
] as const;

const sharedActions = [...leadActions, ...personOnly] as const;

// Authentication and eligibility checks belong to the owner. No command supplies its actor.
export const TeamleadCommand = Schema.Struct({
  scope: TeamleadScope,
  commandId: CommandId,
  expectedRevision: NonNegativeInt,
  action: Schema.Union([
    Schema.TaggedStruct("propose", { plan: TeamleadProposedPlan }),
    revise,
    ...sharedActions,
  ]),
});
export type TeamleadCommand = typeof TeamleadCommand.Type;

export const TeamleadPersonAction = Schema.Union([...chatAndLead, ...personOnly]);
const targetIndices = Schema.Array(PositiveInt);
function followUpResolution(targets: typeof targetIndices) {
  const ref = { messageId: MessageId, sequence: PositiveInt, targets };
  return Schema.Struct({
    ...ref,
    replyTo: Schema.NullOr(MessageId),
    kind: Schema.Literals(["unrelated", "withdraw", "replace", "ambiguous", "condition", "narrow"]),
    require: Schema.optionalKey(MergeCondition),
    clarifies: Schema.optionalKey(Schema.Struct(ref)),
  });
}
// A task can have several pending actions. Server-generated stops must still cover
// every candidate, and persisted decisions must remain readable across upgrades.
export const TeamleadStoredFollowUpResolution = followUpResolution(targetIndices);
export const TeamleadFollowUpResolution = followUpResolution(
  targetIndices.check(Schema.isMaxLength(1024)),
);
export type TeamleadFollowUpResolution = typeof TeamleadFollowUpResolution.Type;
export const TeamleadFollowUpResult = Schema.Struct({
  pending: Schema.Array(
    Schema.Struct({
      messageId: MessageId,
      sequence: PositiveInt,
      replyTo: Schema.NullOr(MessageId),
      text: Schema.String,
      ambiguous: Schema.optionalKey(Schema.Array(PositiveInt)),
      candidates: Schema.Array(
        Schema.Struct({
          index: PositiveInt,
          approvalId: MessageId,
          quote: Schema.String,
          replyTo: Schema.NullOr(MessageId),
          planVersion: PositiveInt,
          landing: Schema.optionalKey(TeamleadLandingTarget),
        }),
      ),
    }),
  ),
});
export type TeamleadFollowUpResult = typeof TeamleadFollowUpResult.Type;

export const TeamleadReceipt = Schema.Struct({
  scope: TeamleadScope,
  commandId: CommandId,
  revision: PositiveInt,
});
export type TeamleadReceipt = typeof TeamleadReceipt.Type;

export const TeamleadHistoryInput = Schema.Struct({
  scope: TeamleadScope,
  beforeRevision: Schema.optionalKey(PositiveInt),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(TEAMLEAD_HISTORY_MAX_ROWS)),
});
export type TeamleadHistoryInput = typeof TeamleadHistoryInput.Type;

export const TeamleadActor = Schema.Struct({
  kind: OrchestrationV2Actor,
  citation: Schema.optionalKey(
    Schema.Struct({
      messageId: MessageId,
      merge: Schema.optionalKey(TeamleadMergeConsent),
      quote: NonBlankString.check(Schema.isMaxLength(16_384)),
    }),
  ),
  grant: Schema.optionalKey(
    Schema.Struct({
      commandId: CommandId,
      leadThreadId: ThreadId,
      level: permissionFields.level,
      projectId: ProjectId,
    }),
  ),
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type TeamleadActor = typeof TeamleadActor.Type;

export const TeamleadHistoryEntry = Schema.Struct({
  revision: PositiveInt,
  at: IsoDateTime,
  change: Schema.Union([
    Schema.TaggedStruct("command", {
      commandId: CommandId,
      actor: TeamleadActor,
      action: Schema.Union([
        Schema.TaggedStruct("propose", { planVersion: PositiveInt }),
        Schema.TaggedStruct("revise", { planVersion: PositiveInt, edits }),
        ...sharedActions,
      ]),
    }),
    Schema.TaggedStruct("projectPermissions", {
      actor: TeamleadActor,
      source: ThreadId,
      grant: Schema.optionalKey(TeamleadPermissions),
    }),
    Schema.TaggedStruct("attempt", { attempt: TeamleadAttempt }),
    Schema.TaggedStruct("retryHeld", {
      attempt: TeamleadAttemptRef,
      actor: TeamleadActor,
      reason: Text,
    }),
    Schema.TaggedStruct("backup", {
      taskId: TeamleadTaskId,
      state: BackupStatus.fields.state,
      sha: TeamleadSha,
    }),
    Schema.TaggedStruct("delivery", { taskId: TeamleadTaskId, outcome: DeliveryOutcome }),
    Schema.TaggedStruct("verification", {
      taskId: TeamleadTaskId,
      run: TeamleadVerificationRun,
      accepted: Schema.Boolean,
    }),
    Schema.TaggedStruct("reviewGate", { taskId: TeamleadTaskId, gate: TeamleadReviewGate }),
    Schema.TaggedStruct("accountHold", { taskId: TeamleadTaskId, message: TrimmedNonEmptyString }),
    Schema.TaggedStruct("inputConflict", {
      taskId: TeamleadTaskId,
      conflict: TeamleadInputConflict,
    }),
    Schema.TaggedStruct("landingCheck", { check: TeamleadLandingCheck }),
    // Results not built on the accepted results their tasks require, recorded on startup.
    Schema.TaggedStruct("inputsChanged", {
      taskIds: Schema.Array(TeamleadTaskId).check(Schema.isMinLength(1)),
    }),
  ]),
});
export type TeamleadHistoryEntry = typeof TeamleadHistoryEntry.Type;

export const TeamleadHistoryPage = Schema.Struct({
  scope: TeamleadScope,
  entries: Schema.Array(TeamleadHistoryEntry).check(
    Schema.isMaxLength(TEAMLEAD_HISTORY_MAX_ROWS),
    // Page by stored JSON byte lengths before loading rows. A large delegate record must still be reachable alone.
    Schema.makeFilter(
      (entries) => entries.length <= 1 || jsonBytes(entries) <= TEAMLEAD_HISTORY_MAX_BYTES,
      { expected: "history within the UTF-8 JSON byte budget or one oversized entry" },
    ),
  ),
  nextBeforeRevision: Schema.NullOr(PositiveInt),
});
export type TeamleadHistoryPage = typeof TeamleadHistoryPage.Type;

// A subscription starts with a snapshot. Later revisions invalidate only this lead's snapshot.
export const TeamleadSnapshot = Schema.TaggedStruct("snapshot", {
  scope: TeamleadScope,
  session: Schema.NullOr(TeamleadSession),
  /** Tasks whose decision the lead has not received yet, as the server last recorded them. */
  owed: Schema.optionalKey(Schema.Array(TeamleadTaskId)),
  decisions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        messageId: MessageId,
        taskId: TeamleadTaskId,
        status: Schema.Literals(["pending", "applied", "stale", "failed"]),
        operation: Schema.Literals([
          "merge",
          "push",
          "accept",
          "retry",
          "cancel",
          "takeControl",
          "releaseControl",
          "acceptWithoutReview",
        ]),
        destination: Schema.optionalKey(Schema.String),
        pullNumber: Schema.optionalKey(PositiveInt),
        sha: Schema.optionalKey(TeamleadSha),
      }),
    ),
  ),
  /**
   * Advances in the transaction of every change to the session, to `owed`, or to what of the lead's
   * own thread holds its decisions (a held queue, plan mode, a Stop), so of two snapshots the newer
   * has the larger one. Older servers send none; their snapshots order by revision.
   */
  sequence: Schema.optionalKey(NonNegativeInt),
}).check(
  Schema.makeFilter(
    ({ scope, session }) =>
      session === null ||
      (scope.environmentId === session.scope.environmentId &&
        scope.leadThreadId === session.scope.leadThreadId),
    { expected: "session owned by the requested environment and lead" },
  ),
);
export type TeamleadSnapshot = typeof TeamleadSnapshot.Type;
export const TeamleadUpdate = Schema.Union([
  TeamleadSnapshot,
  Schema.TaggedStruct("changed", { scope: TeamleadScope, revision: PositiveInt }),
]);
export type TeamleadUpdate = typeof TeamleadUpdate.Type;

export class TeamleadError extends Schema.TaggedError<TeamleadError>()("TeamleadError", {
  code: Schema.Literals([
    "not-found",
    "forbidden",
    "stale-revision",
    "command-conflict",
    "invalid-transition",
    "base-mismatch",
    "stale-result",
    "landing-blocked",
  ]),
  message: Schema.String,
  reviewReason: Schema.optionalKey(ReviewBlockReason),
  currentRevision: Schema.optionalKey(NonNegativeInt),
}) {}
