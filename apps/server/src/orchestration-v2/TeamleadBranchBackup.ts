import {
  type CommandId,
  type ProjectId,
  type TeamleadAttemptRef,
  TeamleadLandingTarget,
  type TeamleadScope,
  type TeamleadSession,
  TeamleadSha,
  type TeamleadTaskSpec,
  type ThreadId,
} from "@t3tools/contracts";
import { accepted, matchesAttempt, userControlled } from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { launchConfirmed } from "./TeamleadProjection.ts";

type Destination = {
  readonly scope: TeamleadScope;
  readonly projectId: ProjectId;
  readonly repositoryId: string;
};

// Record once after the server has finished naming and reserving the isolated worktree.
export type BackupAssignment = Destination & {
  readonly attempt: TeamleadAttemptRef;
  readonly childThreadId: ThreadId;
  readonly worktree: string;
  readonly commonDir: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseSha: TeamleadSha;
};

type BackupClaim = {
  readonly phase: "prepared" | "started";
  readonly revision: number;
  readonly grantId: CommandId;
  readonly assignment: BackupAssignment;
  readonly sha: TeamleadSha;
  readonly expectedTip: TeamleadSha | null;
  readonly ref: string;
};

export type BackupRecord = {
  readonly assignment: BackupAssignment;
  readonly confirmedSha: TeamleadSha | null;
  readonly pending: BackupClaim | null;
};

export type BackupInput = {
  readonly session: TeamleadSession;
  readonly spec: Pick<TeamleadTaskSpec, "taskId" | "cancelled"> & {
    readonly worker: Pick<TeamleadTaskSpec["worker"], "role">;
  };
  readonly paused: boolean;
  readonly grant?: Destination & { readonly enabled: boolean; readonly commandId: CommandId };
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
    readonly push: readonly string[];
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
    (worker.status !== "running" && worker.status !== "completed") ||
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
  if (
    typeof remote === "string" ||
    !checkout.isolated ||
    !checkout.exclusive ||
    checkout.projectId !== a.projectId ||
    !a.worktree ||
    checkout.worktree !== a.worktree ||
    !a.commonDir ||
    checkout.commonDir !== a.commonDir ||
    checkout.branch !== a.branch ||
    !isRef(ref) ||
    /^(?:-|refs\/|head$|main$|master$)/u.test(branch) ||
    checkout.baseBranch !== a.baseBranch ||
    ![a.baseBranch, remote.defaultBranch].every(
      (name) => !name.startsWith("refs/") && isRef("refs/heads/" + name),
    ) ||
    branch === a.baseBranch.toLowerCase() ||
    branch === remote.defaultBranch.toLowerCase() ||
    remote.protected !== false ||
    remote.ref !== ref ||
    !a.repositoryId ||
    a.repositoryId.startsWith("local:") ||
    remote.repositoryId !== a.repositoryId ||
    ![checkout.fetch, checkout.push].every(
      (ids) => ids.length === 1 && ids[0] === a.repositoryId,
    ) ||
    !commit(a.baseSha) ||
    !commit(checkout.sha) ||
    (remote.tip !== null && !commit(remote.tip))
  )
    return;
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

export function reconcileBackup(input: BackupInput, writer: "active" | "settled") {
  const { record, grant, checkout, remote } = input;
  const { assignment, confirmedSha, pending } = record;
  const status = (
    state: "disabled" | "paused" | "blocked" | "offline" | "error" | "pending" | "current" | "idle",
    next = record,
  ) => ({ state, localSha: checkout.sha, record: next }) as const;
  if (grant?.enabled !== true || !grant.commandId) return status("disabled");
  if (!currentWorker(input)) return status("paused");
  if (
    !Equal.equals(grant.scope, assignment.scope) ||
    grant.repositoryId !== assignment.repositoryId ||
    grant.projectId !== assignment.projectId
  )
    return status("blocked");
  if (typeof remote === "string") return status(remote);
  const live = destination(input);
  if (!live) return status("blocked");
  if (writer === "active") return status("pending");
  if (pending) {
    if (
      !Equal.equals(pending.assignment, assignment) ||
      pending.ref !== live.ref ||
      pending.expectedTip !== confirmedSha ||
      !commit(pending.sha)
    )
      return status("blocked");
    if (pending.phase === "started" && live.tip === pending.sha) {
      const next = { assignment, confirmedSha: pending.sha, pending: null };
      return status(checkout.sha === pending.sha ? "current" : "pending", next);
    }
    // The old writer stopped without advancing the ref. Retire the claim before a fresh retry.
    if (live.tip === confirmedSha) return status("error", { ...record, pending: null });
    return status("blocked");
  }
  if (live.tip !== confirmedSha) return status("blocked");
  if (checkout.sha === confirmedSha) return status("current");
  if (checkout.sha === assignment.baseSha && confirmedSha === null) return status("idle");
  if (input.checkedSha !== checkout.sha) return status("pending");
  if (
    checkout.sha === assignment.baseSha ||
    input.fastForward?.from !== (confirmedSha ?? assignment.baseSha) ||
    input.fastForward.to !== checkout.sha
  )
    return status("blocked");
  const claim: BackupClaim = {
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
    target.destinationRef === live?.ref &&
    live.tip === input.checkout.sha &&
    live.tip === input.checkedSha &&
    live.tip === input.record.confirmedSha &&
    live.tip === target.result.resultSha &&
    live.tip === target.destinationTipSha
  );
}
