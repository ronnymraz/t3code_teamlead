import {
  CommandId,
  ProjectId,
  PositiveInt,
  TrimmedNonEmptyString,
  TeamleadAttemptRef,
  TeamleadLandingTarget,
  TeamleadScope,
  type TeamleadSession,
  TeamleadSha,
  type TeamleadTaskSpec,
  ThreadId,
} from "@t3tools/contracts";
import { accepted, matchesAttempt, userControlled } from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { launchConfirmed } from "./TeamleadProjection.ts";

const Destination = Schema.Struct({
  scope: TeamleadScope,
  projectId: ProjectId,
  repositoryId: TrimmedNonEmptyString,
});

// Record once after the server has finished naming and reserving the isolated worktree.
export const BackupAssignment = Schema.Struct({
  ...Destination.fields,
  attempt: TeamleadAttemptRef,
  childThreadId: ThreadId,
  worktree: Schema.NonEmptyString,
  commonDir: Schema.NonEmptyString,
  branch: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  // Store the confirmed attempt.actualBaseSha. A correction can start at the rejected result.
  baseSha: TeamleadSha,
});
export type BackupAssignment = typeof BackupAssignment.Type;

const BackupClaim = Schema.Struct({
  phase: Schema.Literals(["prepared", "started"]),
  revision: PositiveInt,
  grantId: CommandId,
  assignment: BackupAssignment,
  sha: TeamleadSha,
  expectedTip: Schema.NullOr(TeamleadSha),
  ref: TeamleadLandingTarget.members[1].fields.destinationRef,
});

export const BackupRecord = Schema.Struct({
  assignment: BackupAssignment,
  confirmedSha: Schema.NullOr(TeamleadSha),
  pending: Schema.NullOr(BackupClaim),
});
export type BackupRecord = typeof BackupRecord.Type;

export type BackupInput = {
  readonly session: TeamleadSession;
  readonly spec: Pick<TeamleadTaskSpec, "taskId" | "cancelled"> & {
    readonly worker: Pick<TeamleadTaskSpec["worker"], "role">;
  };
  readonly paused: boolean;
  readonly grant?: typeof Destination.Type & {
    readonly enabled: boolean;
    readonly commandId: CommandId;
  };
  readonly record: BackupRecord;
  readonly checkout: {
    readonly projectId: ProjectId;
    readonly worktree: string;
    readonly commonDir: string;
    readonly clean: boolean;
    readonly isolated: boolean;
    readonly baseBranch: string;
    readonly branch: string;
    readonly exclusive: boolean;
    readonly sha: TeamleadSha;
    // Canonical repository identities of every effective origin URL, including push overrides.
    readonly fetch: readonly string[];
    readonly push: readonly { readonly id: string; readonly url: string }[];
  };
  readonly remote:
    | "offline"
    | "error"
    | {
        readonly repositoryId: string;
        readonly ref: string;
        readonly tip: TeamleadSha | null;
        readonly defaultBranch: string;
        readonly protected: boolean;
      };
  readonly checkedSha: TeamleadSha | null;
  readonly fastForward: { readonly from: TeamleadSha; readonly to: TeamleadSha } | null;
};

const isRef = Schema.is(TeamleadLandingTarget.members[1].fields.destinationRef);
const isSha = Schema.is(TeamleadSha);
const commit = (sha: string) => isSha(sha) && !/^0+$/u.test(sha);

function currentWorker(input: BackupInput) {
  const {
    session,
    spec,
    record: { assignment: a },
    checkout,
  } = input;
  const task = session.tasks.find((t) => t.taskId === a.attempt.taskId);
  const worker = task?.currentAttempt;
  if (
    !task ||
    !worker ||
    !matchesAttempt(worker, a.attempt) ||
    !launchConfirmed(worker) ||
    !Equal.equals(a.scope, session.scope) ||
    !session.startApproval ||
    session.startApproval.planVersion !== session.planVersion ||
    worker.actualBaseSha !== a.baseSha ||
    worker.child?.threadId !== a.childThreadId ||
    worker.child.environmentId !== session.scope.environmentId ||
    worker.supersededBy ||
    spec.taskId !== task.taskId ||
    spec.worker.role !== "implementation" ||
    spec.cancelled ||
    task.inputsChanged ||
    task.inputConflict ||
    worker.pendingApproval ||
    worker.questions.some((q) => q.status === "pending") ||
    userControlled(task) ||
    session.halted ||
    input.paused !== false ||
    (worker.status !== "running" && worker.status !== "waiting" && worker.status !== "completed") ||
    (worker.status === "completed" && worker.resultSha !== checkout.sha)
  )
    return;
  return task;
}

function destination(input: BackupInput) {
  const {
    checkout,
    remote,
    record: { assignment: a },
  } = input;
  const ref = "refs/heads/" + a.branch;
  const branch = a.branch.toLowerCase();
  if (typeof remote === "string") return remote;
  if (
    !checkout.isolated ||
    !checkout.exclusive ||
    checkout.projectId !== a.projectId ||
    !a.worktree ||
    checkout.worktree !== a.worktree ||
    !a.commonDir ||
    checkout.commonDir !== a.commonDir ||
    checkout.branch !== a.branch ||
    checkout.baseBranch !== a.baseBranch
  )
    return "checkout-changed";
  if (
    !isRef(ref) ||
    /^(?:-|refs\/|head$|main$|master$)/u.test(branch) ||
    ![a.baseBranch, remote.defaultBranch].every(
      (name) => !name.startsWith("refs/") && isRef("refs/heads/" + name),
    ) ||
    branch === a.baseBranch.toLowerCase() ||
    branch === remote.defaultBranch.toLowerCase() ||
    remote.ref !== ref
  )
    return "unsafe-ref";
  if (remote.protected !== false) return "protected";
  if (
    !a.repositoryId ||
    a.repositoryId.startsWith("local:") ||
    remote.repositoryId !== a.repositoryId ||
    checkout.fetch.length !== 1 ||
    checkout.fetch[0] !== a.repositoryId ||
    checkout.push.length !== 1 ||
    checkout.push[0]?.id !== a.repositoryId ||
    !checkout.push[0].url ||
    /[\r\n]/u.test(checkout.push[0].url)
  )
    return "origin-changed";
  if (!commit(a.baseSha) || !commit(checkout.sha) || (remote.tip !== null && !commit(remote.tip)))
    return "invalid-commit";
  return { ref, tip: remote.tip };
}

// Persist each transition with a compare-and-set on the previous record. Only the
// winner of this transition can write, with an atomic lease on the exact expected tip.
export function beginBackup(input: BackupInput) {
  const { pending } = input.record;
  if (pending?.phase !== "prepared") return;
  const fresh = reconcileBackup(
    { ...input, record: { ...input.record, pending: null } },
    "settled",
  );
  if (fresh.state !== "ready" || !Equal.equals(fresh.record.pending, pending)) return;
  return { ...input.record, pending: { ...pending, phase: "started" } } as const;
}

// Supply the single effective push URL and its canonical ID from the same origin read.
// The lease is only issued after proving fast-forward ancestry from that exact old tip.
export function planBackupWrite(input: BackupInput) {
  const record = beginBackup(input);
  if (!record) return;
  const origin = input.checkout.push[0]!;
  const { ref, sha, expectedTip } = record.pending;
  return {
    record,
    args: [
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--force-with-lease=" + ref + ":" + (expectedTip ?? ""),
      "--",
      origin.url,
      sha + ":" + ref,
    ],
  } as const;
}

type BlockReason =
  | Exclude<Extract<ReturnType<typeof destination>, string>, "offline" | "error">
  | "grant-mismatch"
  | "claim-mismatch"
  | "tip-changed"
  | "not-fast-forward";

export function reconcileBackup(input: BackupInput, writer: "active" | "settled") {
  const { grant, checkout, remote } = input;
  const { assignment, confirmedSha, pending } = input.record;
  // A prepared claim never reached Git. Re-evaluate it against the current revision.
  const record =
    writer === "settled" && pending?.phase === "prepared"
      ? { ...input.record, pending: null }
      : input.record;
  const status = (
    state: "disabled" | "paused" | "offline" | "error" | "pending" | "current" | "idle",
    next = record,
  ) => ({ state, localSha: checkout.sha, record: next }) as const;
  const blocked = (reason: BlockReason) =>
    ({ state: "blocked", reason, localSha: checkout.sha, record }) as const;
  if (writer === "active") return status("pending");
  if (
    pending &&
    (!Equal.equals(pending.assignment, assignment) ||
      pending.ref !== "refs/heads/" + assignment.branch ||
      !isRef(pending.ref) ||
      pending.expectedTip !== confirmedSha ||
      !commit(pending.sha))
  )
    return blocked("claim-mismatch");
  // Confirmation concerns the original destination, even if its worker is no longer current.
  if (pending?.phase === "started") {
    if (typeof remote === "string") return status(remote);
    if (remote.repositoryId !== assignment.repositoryId) return blocked("origin-changed");
    if (remote.ref !== pending.ref) return blocked("unsafe-ref");
    if (remote.tip === pending.sha) {
      const next = { assignment, confirmedSha: pending.sha, pending: null };
      if (!grant?.enabled) return status("disabled", next);
      if (!currentWorker(input)) return status("paused", next);
      return status(checkout.sha === pending.sha ? "current" : "pending", next);
    }
    if (remote.tip === confirmedSha) return status("error", { ...record, pending: null });
    return blocked("tip-changed");
  }
  if (grant?.enabled !== true || !grant.commandId) return status("disabled");
  if (!currentWorker(input)) return status("paused");
  if (
    !Equal.equals(grant.scope, assignment.scope) ||
    grant.repositoryId !== assignment.repositoryId ||
    grant.projectId !== assignment.projectId
  )
    return blocked("grant-mismatch");
  const live = destination(input);
  if (live === "offline" || live === "error") return status(live);
  if (typeof live === "string") return blocked(live);
  if (live.tip !== confirmedSha) return blocked("tip-changed");
  if (checkout.sha === confirmedSha) return status("current");
  if (checkout.sha === assignment.baseSha && confirmedSha === null) return status("idle");
  if (input.checkedSha !== checkout.sha) return status("pending");
  if (
    checkout.sha === assignment.baseSha ||
    input.fastForward?.from !== (confirmedSha ?? assignment.baseSha) ||
    input.fastForward.to !== checkout.sha
  )
    return blocked("not-fast-forward");
  const claim: typeof BackupClaim.Type = {
    phase: "prepared",
    revision: input.session.revision,
    grantId: grant.commandId,
    assignment,
    ref: live.ref,
    sha: checkout.sha,
    expectedTip: confirmedSha,
  };
  return { state: "ready", localSha: checkout.sha, record: { ...record, pending: claim } } as const;
}

// Read-only evidence for the ordinary reviewed delivery path. A backup never issues a landing.
export function reviewedBackupPresent(input: BackupInput) {
  const task = currentWorker(input);
  const live = destination(input);
  const target = task?.landingAuthorization;
  return !!(
    task &&
    input.checkout.clean &&
    accepted(task) &&
    task.review?.verdict === "approved" &&
    Equal.equals(task.review.result, task.acceptedResult) &&
    (!task.reviewGate || task.reviewGate.status === "settled") &&
    task.currentAttempt?.resultIdentity?.branch === input.checkout.branch &&
    target?.operation === "push" &&
    Equal.equals(task.acceptedResult, target.result) &&
    task.landingCheck?.status === "ready" &&
    !task.landingCheck.landing &&
    Equal.equals(task.landingCheck.target, target) &&
    !input.record.pending &&
    target.repositoryId === input.record.assignment.repositoryId &&
    typeof live !== "string" &&
    target.destinationRef === live.ref &&
    live.tip === input.checkout.sha &&
    live.tip === input.checkedSha &&
    live.tip === input.record.confirmedSha &&
    live.tip === target.result.resultSha &&
    live.tip === target.destinationTipSha
  );
}
