import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  NodeId,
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
import { OrchestrationV2Actor } from "./orchestrationV2.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const TeamleadScope = Schema.Struct({
  environmentId: EnvironmentId,
  leadThreadId: ThreadId,
});
export type TeamleadScope = typeof TeamleadScope.Type;

export const TeamleadSha = Schema.String.check(
  Schema.isPattern(/^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$/),
);
export type TeamleadSha = typeof TeamleadSha.Type;

const Identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
export const TeamleadTaskId = Identifier.pipe(Schema.brand("TeamleadTaskId"));
export type TeamleadTaskId = typeof TeamleadTaskId.Type;
export const TeamleadAttemptId = Identifier.pipe(Schema.brand("TeamleadAttemptId"));
export type TeamleadAttemptId = typeof TeamleadAttemptId.Type;

const Text = TrimmedNonEmptyString.check(Schema.isMaxLength(16_384));
const maxTasks = 100;

export const TeamleadWorker = Schema.Struct({
  environmentId: EnvironmentId,
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  role: OrchestratorMcpTaskRole,
});
export type TeamleadWorker = typeof TeamleadWorker.Type;

export const TeamleadTaskSpec = Schema.Struct({
  taskId: TeamleadTaskId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  brief: Text,
  worker: TeamleadWorker,
  dependsOn: Schema.Array(TeamleadTaskId).check(Schema.isMaxLength(maxTasks)),
});
export type TeamleadTaskSpec = typeof TeamleadTaskSpec.Type;

const validDependencies = Schema.makeFilter(
  (tasks: readonly TeamleadTaskSpec[]) => {
    const graph = new Map(tasks.map((task) => [task.taskId, task.dependsOn]));
    if (graph.size !== tasks.length) return false;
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
    return tasks.every(({ taskId }) => visit(taskId));
  },
  { expected: "unique tasks with distinct, known, acyclic dependencies" },
);

// The owning thread's plan version identifies the entire immutable proposal, including briefs.
export const TeamleadPlan = Schema.Struct({
  version: PositiveInt,
  brief: Text,
  baseSha: TeamleadSha,
  maxParallelism: PositiveInt.check(Schema.isLessThanOrEqualTo(maxTasks)),
  tasks: Schema.Array(TeamleadTaskSpec).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxTasks),
    validDependencies,
  ),
});
export type TeamleadPlan = typeof TeamleadPlan.Type;

export const TeamleadAttemptRef = Schema.Struct({
  planVersion: PositiveInt,
  taskId: TeamleadTaskId,
  attemptId: TeamleadAttemptId,
});
export type TeamleadAttemptRef = typeof TeamleadAttemptRef.Type;

export const TeamleadResultRef = Schema.Struct({
  ...TeamleadAttemptRef.fields,
  resultSha: TeamleadSha,
});
export type TeamleadResultRef = typeof TeamleadResultRef.Type;

const Child = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export const TeamleadQuestionRef = Schema.Struct({
  child: Child,
  requestId: RuntimeRequestId,
  runId: RunId,
});
export type TeamleadQuestionRef = typeof TeamleadQuestionRef.Type;

export const TeamleadQuestion = Schema.Struct({
  ...TeamleadQuestionRef.fields,
  ownership: Schema.Literals(["lead-answerable", "human-reserved"]),
  blocking: Schema.Boolean,
  status: Schema.Literals(["pending", "resolved"]),
});
export type TeamleadQuestion = typeof TeamleadQuestion.Type;

const delegate = OrchestratorMcpDelegateTaskResult.fields;
export const TeamleadAttempt = Schema.Struct({
  ...TeamleadAttemptRef.fields,
  delegationId: NodeId,
  child: Schema.NullOr(Child),
  childRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: delegate.model,
  executedModel: delegate.executedModel,
  branchProvenance: delegate.branchProvenance,
  setup: delegate.setup,
  actualBaseSha: Schema.optionalKey(TeamleadSha),
  resultSha: Schema.optionalKey(TeamleadSha),
  status: OrchestratorMcpDelegatedTaskStatus,
  workState: delegate.workState,
  hasPendingChildRuns: Schema.Boolean,
  pendingApproval: delegate.pendingApproval,
  questions: Schema.Array(TeamleadQuestion).check(Schema.isMaxLength(100)),
});
export type TeamleadAttempt = typeof TeamleadAttempt.Type;

export const TeamleadReview = Schema.Struct({
  result: TeamleadResultRef,
  verdict: Schema.Literals(["pending", "approved", "changes-requested"]),
  summary: Schema.optionalKey(Text),
  reviewerDelegationId: Schema.optionalKey(NodeId),
});
export type TeamleadReview = typeof TeamleadReview.Type;

export const TeamleadLandingTarget = Schema.Struct({
  result: TeamleadResultRef,
  operation: Schema.Literals(["merge", "cherry-pick", "push"]),
  repositoryId: TrimmedNonEmptyString,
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
  destinationTipSha: TeamleadSha,
});
export type TeamleadLandingTarget = typeof TeamleadLandingTarget.Type;

export const TeamleadLandingCheck = Schema.Struct({
  target: TeamleadLandingTarget,
  status: Schema.Literals(["ready", "blocked", "stale"]),
  reason: Schema.optionalKey(Text),
  checkedAt: IsoDateTime,
});
export type TeamleadLandingCheck = typeof TeamleadLandingCheck.Type;

export const TeamleadTask = Schema.Struct({
  taskId: TeamleadTaskId,
  currentAttempt: Schema.NullOr(TeamleadAttempt),
  review: Schema.NullOr(TeamleadReview),
  acceptedResult: Schema.NullOr(TeamleadResultRef),
  landingCheck: Schema.NullOr(TeamleadLandingCheck),
  landingAuthorization: Schema.NullOr(TeamleadLandingTarget),
});
export type TeamleadTask = typeof TeamleadTask.Type;

export const TeamleadDecision = Schema.Struct({
  taskId: Schema.optionalKey(TeamleadTaskId),
  summary: Text,
  rationale: Text,
});
export type TeamleadDecision = typeof TeamleadDecision.Type;

export const TeamleadStartApproval = Schema.Struct({
  planVersion: PositiveInt,
  confirmedBaseSha: TeamleadSha,
});
export type TeamleadStartApproval = typeof TeamleadStartApproval.Type;

export const TeamleadSession = Schema.Struct({
  scope: TeamleadScope,
  revision: PositiveInt,
  plan: TeamleadPlan,
  startApproval: Schema.NullOr(TeamleadStartApproval),
  tasks: Schema.Array(TeamleadTask).check(Schema.isMaxLength(maxTasks)),
});
export type TeamleadSession = typeof TeamleadSession.Type;

// Authentication and eligibility checks belong to the owner. No command supplies its actor.
export const TeamleadCommand = Schema.Struct({
  scope: TeamleadScope,
  commandId: CommandId,
  expectedRevision: NonNegativeInt,
  action: Schema.Union([
    Schema.TaggedStruct("propose", { plan: TeamleadPlan }),
    Schema.TaggedStruct("approveAndStart", TeamleadStartApproval.fields),
    Schema.TaggedStruct("retry", { attempt: TeamleadAttemptRef }),
    Schema.TaggedStruct("cancel", { attempt: TeamleadAttemptRef }),
    Schema.TaggedStruct("reserveQuestion", {
      attempt: TeamleadAttemptRef,
      question: TeamleadQuestionRef,
    }),
    Schema.TaggedStruct("review", { review: TeamleadReview }),
    Schema.TaggedStruct("accept", { result: TeamleadResultRef }),
    Schema.TaggedStruct("decide", { decision: TeamleadDecision }),
    Schema.TaggedStruct("checkLanding", { target: TeamleadLandingTarget }),
    Schema.TaggedStruct("authorizeLanding", { target: TeamleadLandingTarget }),
  ]),
});
export type TeamleadCommand = typeof TeamleadCommand.Type;

export const TeamleadReceipt = Schema.Struct({
  scope: TeamleadScope,
  commandId: CommandId,
  revision: PositiveInt,
});
export type TeamleadReceipt = typeof TeamleadReceipt.Type;

export const TeamleadHistoryInput = Schema.Struct({
  scope: TeamleadScope,
  beforeRevision: Schema.optionalKey(PositiveInt),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(50)),
});
export type TeamleadHistoryInput = typeof TeamleadHistoryInput.Type;

export const TeamleadActor = Schema.Struct({
  kind: OrchestrationV2Actor,
  id: TrimmedNonEmptyString,
});
export type TeamleadActor = typeof TeamleadActor.Type;

export const TeamleadHistoryEntry = Schema.Struct({
  revision: PositiveInt,
  at: IsoDateTime,
  change: Schema.Union([
    Schema.TaggedStruct("command", {
      commandId: CommandId,
      actor: TeamleadActor,
      action: TeamleadCommand.fields.action,
    }),
    Schema.TaggedStruct("attempt", { attempt: TeamleadAttempt }),
    Schema.TaggedStruct("landingCheck", { check: TeamleadLandingCheck }),
  ]),
});
export type TeamleadHistoryEntry = typeof TeamleadHistoryEntry.Type;

export const TeamleadHistoryPage = Schema.Struct({
  scope: TeamleadScope,
  entries: Schema.Array(TeamleadHistoryEntry).check(Schema.isMaxLength(50)),
  nextBeforeRevision: Schema.NullOr(PositiveInt),
});
export type TeamleadHistoryPage = typeof TeamleadHistoryPage.Type;

// A subscription starts with a snapshot. Later revisions invalidate only this lead's snapshot.
export const TeamleadSnapshot = Schema.TaggedStruct("snapshot", {
  scope: TeamleadScope,
  session: Schema.NullOr(TeamleadSession),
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
  currentRevision: Schema.optionalKey(NonNegativeInt),
}) {}
