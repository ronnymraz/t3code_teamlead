import { currentReviewEvidence } from "@t3tools/shared/teamleadProgress";
import { ServerSettingsService } from "../serverSettings.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import {
  mergeEvidenceStillMatches,
  matchesTarget,
  ciState,
  localProof,
  localCheckHold,
  type MergeObservation,
} from "./TeamleadMergeDecision.ts";
import { resolveSshRemoteUrl } from "../project/RepositoryIdentityResolver.ts";
import { ProcessRunner } from "../processRunner.ts";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  CommandId,
  TeamleadError,
  TeamleadSha,
  type ProjectId,
  type TeamleadMergeConsent,
  type GitCommandError,
  type TeamleadActor,
  type TeamleadCommand,
  type TeamleadLandingCheck,
  type TeamleadLandingTarget,
  type TeamleadReceipt,
  type TeamleadResultRef,
  type TeamleadScope,
  type TeamleadSession,
  type TeamleadStoredPlan,
  type TeamleadAttemptId,
  type TeamleadTaskId,
  type ThreadId,
  type RunId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { GitVcsDriver, ObjectsAsStored } from "../vcs/GitVcsDriver.ts";
import {
  accepted as isAccepted,
  userControlled,
  pendingLanding,
  projectLandingClaim,
  requiredBy,
} from "./TeamleadProjection.ts";
import { standingActor, allowsStanding, canPublish } from "./TeamleadPermissions.ts";
import * as Store from "./TeamleadProjectionStore.ts";
import * as DependencyInputs from "./TeamleadDependencyInputs.ts";
import { landingConsent, targetUnchangedSince } from "./TeamleadChat.ts";
import {
  planBackupWrite,
  reconcileBackup,
  verifyBackupCommit,
  type BackupInput,
} from "./TeamleadBranchBackup.ts";
import { checkoutMismatch } from "./TeamleadCheckout.ts";
import type {
  LandingConfirmation,
  LandingConfirmations,
  MergeGuard,
  PushGuard,
} from "./TeamleadLandingHooks.ts";

type Target = TeamleadLandingTarget;
type PublicationIntent = "user-requested-pr" | { readonly grant: CommandId };
/** How a claimed landing ended: landed, submitted to a host that finishes it later, or not. */
type Outcome = {
  readonly state: "landed" | "submitted" | "unchanged";
  readonly reason: string;
};
type Ready = { readonly pushUrl: string | undefined; readonly sourceBranch: string };
export type Observation =
  | { readonly _tag: "shown" }
  | {
      readonly _tag: "unavailable";
      readonly taskId: TeamleadTaskId;
      readonly reason: string;
      /** The reviewer's checkout or run no longer shows the review. */
      readonly reviewer?: true;
    };
/** The run and checkout a review was recorded from. */
export type ReviewEvidence = {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly branch: string;
  readonly providerInstanceId: ProviderInstanceId;
};
type AttemptRow = {
  lead: ThreadId;
  child: ThreadId;
  attempt: TeamleadAttemptId;
  cwd: string | null;
};
export class TeamleadLanding extends Context.Service<
  TeamleadLanding,
  {
    readonly backup: (
      scope: TeamleadScope,
      taskId: TeamleadTaskId,
      check: (cwd: string, base: string, sha: string) => Effect.Effect<boolean>,
      permitted: Effect.Effect<boolean>,
    ) => Effect.Effect<void, TeamleadError>;
    readonly needsConfirmation: (
      session: TeamleadSession,
      target: Target,
    ) => Effect.Effect<boolean>;
    readonly preparePublication: (
      session: TeamleadSession,
      target: Target,
    ) => Effect.Effect<void, TeamleadError>;
    readonly publicationTip: (
      cwd: string,
      repositoryId: string,
      ref: string,
    ) => Effect.Effect<TeamleadSha | null, TeamleadError>;
    readonly confirmMerge: (
      scope: TeamleadScope,
      consent: TeamleadMergeConsent,
    ) => Effect.Effect<void, TeamleadError>;
    readonly request: (
      input: TeamleadCommand,
      actor: TeamleadActor,
      target: Target,
    ) => Effect.Effect<TeamleadReceipt, TeamleadError>;
    readonly verify: (
      scope: TeamleadScope,
      target: Target,
      authorizeAtRevision?: number,
    ) => Effect.Effect<void, TeamleadError>;
    /**
     * Reads the slow part of a check: the target's checkout and its repository. `confirm` is the
     * final observation, which also reads the destination; run it after taking any locks, right
     * before the decision is recorded.
     */
    readonly inspect: (
      scope: TeamleadScope,
      target: Target,
      authorizeAtRevision?: number,
    ) => Effect.Effect<{ readonly confirm: Effect.Effect<void, TeamleadError> }, TeamleadError>;
    /**
     * Prepares an authorized local merge or cherry-pick: the new tip, for a destination no worktree
     * has checked out. `land` then takes the final observation, claims the landing and moves the
     * destination from the authorized tip to the new one; run it under the locks TeamLead's state
     * changes commit under.
     */
    readonly prepareLanding: (
      scope: TeamleadScope,
      target: Target,
    ) => Effect.Effect<{ readonly land: Effect.Effect<TeamleadSha, TeamleadError> }, TeamleadError>;
    /**
     * Records what Git shows for each local landing the team claimed without recording its outcome.
     * A push or pull request merge is claimed while its write runs, so only `restarted`, when no
     * write can still be running, records those, as not known.
     */
    readonly resolveLandings: (
      scope: TeamleadScope,
      restarted?: boolean,
    ) => Effect.Effect<void, TeamleadError>;
    readonly push: (caller?: ThreadId, intent?: PublicationIntent) => PushGuard;
    readonly merge: (caller?: ThreadId) => MergeGuard;
    /**
     * The final observation behind a decision: each required result shown clean on its branch after
     * its recorded run, `result`'s worker settled at its commit, and for a review also its checkout
     * clean on `review.branch` and the reviewer's. Record the decision right after it.
     */
    readonly observe: (
      scope: TeamleadScope,
      plan: TeamleadStoredPlan,
      taskId: TeamleadTaskId,
      result?: TeamleadResultRef,
      review?: { readonly branch: string; readonly reviewer: ReviewEvidence },
    ) => Effect.Effect<Observation, TeamleadError>;
  }
>()("t3/orchestration-v2/TeamleadLanding") {}

const blocked = (message = "Cannot verify TeamLead landing. Stop and refresh.") =>
  new TeamleadError({ code: "landing-blocked", message });
const isSha = Schema.is(TeamleadSha);
const isTeamleadError = Schema.is(TeamleadError);
// Names a case-insensitive filesystem can treat as one, final sigma included.
const fold = (name: string) => name.normalize("NFC").toUpperCase().toLowerCase();
/**
 * A pull request merge: the host merges the reviewed head onto its base branch as the base stands
 * then, with its own out-of-date and conflict checks.
 */
const mergesPullRequest = (target: Target) =>
  target.operation === "merge" && !target.repositoryId.startsWith("local:");
/**
 * The reflog message of TeamLead's own move of a local destination, naming its claim. Only this
 * entry attributes a landing whose outcome was lost to that claim.
 */
const claimTag = (claim: TeamleadLandingCheck) =>
  `TeamLead landing of ${claim.target.result.taskId} as ${claim.landing?.sha} (claim ${claim.checkedAt})`;
const boundary = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((e) => (isTeamleadError(e) ? e : blocked())));
const firstLine = (text: string) =>
  (text.split("\n").find((line) => line.trim()) ?? "unknown error").trim().slice(0, 300);
// Git's own report of why a write failed, without its hints.
const gitFailure = (stderr: string) => {
  const said = stderr.split("\n").filter((line) => line.trim() && !line.startsWith("hint:"));
  return firstLine(said.find((line) => /^(?:fatal|error): /u.test(line)) ?? said[0] ?? "");
};
// The host's or Git's own words: a write error's detail, without the command that failed.
const failureDetail = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  const text = firstLine(
    typeof error === "object" &&
      error !== null &&
      "detail" in error &&
      typeof error.detail === "string"
      ? error.detail
      : error instanceof Error
        ? error.message
        : String(error),
  );
  return /[.!?]$/u.test(text) ? text : text + ".";
};

const make = Effect.gen(function* () {
  const pulls = Option.getOrUndefined(yield* Effect.serviceOption(PullRequestService));
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const needsConfirmation = Effect.fn("TeamleadLanding.needsConfirmation")(function* (
    session: TeamleadSession,
    target: Target,
  ) {
    const task = session.tasks.find((t) => t.taskId === target.result.taskId);
    if (
      !settings ||
      !task ||
      !currentReviewEvidence(task) ||
      task.reviewGate?.reviewer?.verdict?.checksNotRun === null
    )
      return false;
    return yield* settings.getSettings.pipe(
      Effect.map((s) => s.teamleadConfirmAfterRerun),
      Effect.orElseSucceed(() => true),
    );
  });
  const checkPolicy = Effect.fn("TeamleadLanding.checkPolicy")(function* (
    consent?: TeamleadMergeConsent,
  ) {
    if (
      consent &&
      !consent.exact &&
      settings &&
      (yield* settings.getSettings.pipe(
        Effect.map((s) => s.teamleadStrictMerge),
        Effect.orElseSucceed(() => true),
      ))
    )
      return yield* blocked("Strict mode requires exact merge authorization.");
  });
  const store = yield* Store.TeamleadProjectionStore;
  const dependencyInputs = yield* DependencyInputs.TeamleadDependencyInputs;
  const driver = yield* GitVcsDriver;
  const git: typeof driver = {
    ...driver,
    execute: (input) => driver.execute(input).pipe(Effect.provideService(ObjectsAsStored, true)),
  };
  const runner = yield* ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
  // A launch can have a durable delegation before reconciliation records its child on the attempt.
  const attempts = sql`FROM teamlead_attempts a
    LEFT JOIN orchestration_v2_projection_subagents d ON d.thread_id=a.lead_id
      AND d.subagent_id=a.delegation_id AND d.origin='app_owned' AND a.child_thread_id IS NULL
    JOIN orchestration_v2_projection_threads t ON t.thread_id=coalesce(a.child_thread_id,d.child_thread_id)`;
  const owned = sql`a.environment_id=${environmentId} AND (a.child_environment_id=${environmentId} OR a.child_thread_id IS NULL)`;
  const columns = sql`a.lead_id AS lead, t.thread_id AS child, a.attempt_id AS attempt,
    json_extract(t.payload_json,'$.worktreePath') AS cwd`;
  const rows = sql`SELECT ${columns} ${attempts} WHERE ${owned}`;
  // As in cancelledBeforeStart, a retired run that never started supersedes no result.
  const lastRun = sql`JOIN orchestration_v2_projection_runs last ON last.thread_id=t.thread_id
        AND last.ordinal=(SELECT max(r.ordinal) FROM orchestration_v2_projection_runs r
          WHERE r.thread_id=t.thread_id AND NOT (r.status='cancelled'
            AND json_type(r.payload_json,'$.startedAt') IS 'null'
            AND json_type(r.payload_json,'$.restartContinuationOfRunId') IS NULL))`;
  const settled = sql`a.is_current=1 AND a.active=0 AND last.status='completed' AND t.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id=t.thread_id AND r.status IN ('queued','preparing','starting','running','waiting'))
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests q
          WHERE q.thread_id=t.thread_id AND q.status='pending')`;
  const publication = (repositoryId: string) => sql`LEFT JOIN teamlead_publications pub
    ON pub.environment_id=a.environment_id AND pub.lead_id=a.lead_id AND pub.attempt_id=a.attempt_id
    AND pub.result_sha=json_extract(a.attempt_json,'$.resultSha') AND pub.repository_id=${repositoryId}`;
  const run = (cwd: string, ...args: string[]) =>
    git
      .execute({ operation: "TeamleadLanding", cwd, args })
      .pipe(
        Effect.flatMap((r) =>
          r.stdoutTruncated
            ? Effect.fail(blocked())
            : Effect.succeed(r.stdout.replace(/\r?\n$/u, "")),
        ),
      );
  const current = Effect.fn("TeamleadLanding.current")(function* (
    scope: TeamleadScope,
    target: Target,
  ) {
    if (scope.environmentId !== environmentId) return yield* blocked();
    const session = yield* store.getSession(scope);
    const task = session?.tasks.find((t) => t.taskId === target.result.taskId);
    if (
      !session ||
      !task ||
      !isAccepted(task) ||
      !Equal.equals(task.acceptedResult, target.result) ||
      !task.currentAttempt?.child
    )
      return yield* blocked("Review and accept the current completed attempt first.");
    return { session, task };
  });
  const origin = Effect.fn("TeamleadLanding.origin")(
    function* (cwd: string, push: boolean) {
      const readUrl = run(cwd, "remote", "get-url", ...(push ? ["--push"] : []), "--all", "origin");
      const url = yield* readUrl;
      if (!url || url.includes("\n")) return yield* blocked();
      if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(url)) {
        const parsed = URL.parse(url);
        if (!parsed || parsed.port || parsed.search || parsed.hash) return yield* blocked();
      }
      const keyUrl = yield* resolveSshRemoteUrl(url).pipe(
        Effect.provideService(ProcessRunner, runner),
      );
      if (!keyUrl) return yield* blocked();
      const remote = parseGitRemoteRepository(keyUrl);
      const id = path.isAbsolute(url)
        ? "file:" + (yield* fs.realPath(url))
        : remote
          ? sourceControlDefinitions.canonicalRepositoryKey(
              sourceControlDefinitions.repositoryKeyFromRemote(keyUrl),
            )
          : null;
      if (!id) return yield* blocked();
      return { id, url, readUrl };
    },
    Effect.mapError(() =>
      blocked("TeamLead needs a single verifiable origin URL. Check the worker remote and retry."),
    ),
  );
  const advertisedTip = Effect.fn("TeamleadLanding.advertisedTip")(function* (
    cwd: string,
    url: string,
    refName: string,
  ) {
    const advertised = yield* git.execute({
      operation: "TeamleadLanding.destination",
      cwd,
      args: ["ls-remote", "--exit-code", "--refs", "--", url, refName],
      allowNonZeroExit: true,
    });
    if (advertised.stdoutTruncated || (advertised.exitCode !== 0 && advertised.exitCode !== 2))
      return yield* blocked("Cannot read the destination. Check access to origin and retry.");
    if (advertised.exitCode === 2 && advertised.stdout === "") return null;
    const [sha, ref, ...extra] = advertised.stdout.replace(/\r?\n$/u, "").split("\t");
    if (advertised.exitCode !== 0 || !isSha(sha) || ref !== refName || extra.length)
      return yield* blocked("Cannot verify the advertised destination ref. Retry the check.");
    return sha;
  }, boundary);
  const publicationTip = Effect.fn("TeamleadLanding.publicationTip")(function* (
    cwd: string,
    repositoryId: string,
    refName: string,
  ) {
    const { id, url } = yield* origin(cwd, true);
    if (id !== repositoryId)
      return yield* blocked("Worker origin does not match the publication grant.");
    return yield* advertisedTip(cwd, url, refName);
  });
  const backup = Effect.fn("TeamleadLanding.backup")(function* (
    scope: TeamleadScope,
    taskId: TeamleadTaskId,
    check: (cwd: string, base: string, sha: string) => Effect.Effect<boolean>,
    permitted: Effect.Effect<boolean>,
  ) {
    const session = yield* store.getSession(scope);
    const task = session?.tasks.find((t) => t.taskId === taskId);
    const worker = task?.currentAttempt;
    const grant = session?.permissions;
    const repositoryId = grant?.backupRepositoryId;
    if (
      !session ||
      !worker?.child ||
      !worker.actualBaseSha ||
      !grant ||
      grant.level !== "team" ||
      !repositoryId ||
      session.halted ||
      !task ||
      task.review ||
      worker.control !== "lead" ||
      !(yield* permitted)
    )
      return;
    const spec = (yield* store.getPlan(session))?.tasks.find((t) => t.taskId === taskId);
    if (!spec || spec.worker.role !== "implementation" || spec.cancelled) return;
    const childThreadId = worker.child.threadId;
    const [row] = yield* sql<{ cwd: string; root: string; branch: string; baseBranch: string }>`
      SELECT json_extract(t.payload_json,'$.worktreePath') AS cwd,p.workspace_root AS root,
        json_extract(t.payload_json,'$.branch') AS branch,json_extract(l.payload_json,'$.branch') AS baseBranch
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
      JOIN orchestration_v2_projection_threads l ON l.thread_id=${scope.leadThreadId} AND l.project_id=t.project_id
      JOIN teamlead_attempts a ON a.child_thread_id=t.thread_id AND a.lead_id=l.thread_id
      WHERE t.thread_id=${childThreadId} AND t.project_id=${grant.projectId} AND t.deleted_at IS NULL
      AND l.deleted_at IS NULL AND p.deleted_at IS NULL AND a.environment_id=${scope.environmentId}
      AND a.is_current=1 AND a.attempt_id=${worker.attemptId}
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads o WHERE o.thread_id<>t.thread_id
        AND o.deleted_at IS NULL AND o.project_id=t.project_id AND
        (json_extract(o.payload_json,'$.branch')=json_extract(t.payload_json,'$.branch') OR
         json_extract(o.payload_json,'$.worktreePath')=json_extract(t.payload_json,'$.worktreePath')))`;
    if (!row?.cwd || !row.branch || !row.baseBranch) return;
    const { cwd, branch, baseBranch } = row;
    const sha = yield* run(cwd, "rev-parse", "HEAD^{commit}");
    if (!isSha(sha)) return;
    const common = (dir: string) =>
      run(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const commonDir = yield* common(cwd);
    const assignment = {
      scope,
      projectId: grant.projectId,
      repositoryId,
      attempt: { planVersion: worker.planVersion, attemptId: worker.attemptId, taskId },
      childThreadId,
      branch,
      baseBranch,
      baseSha: worker.actualBaseSha,
      worktree: cwd,
      commonDir,
    };
    const record = task.backup?.record ?? { assignment, confirmedSha: null, pending: null };
    const save = (
      revision: number,
      state: NonNullable<typeof task.backup>["state"],
      next = record,
    ) => store.recordBackup(scope, revision, taskId, { state, localSha: sha, record: next });
    if (!Equal.equals(record.assignment, assignment)) return;
    if (task.backup?.state === "current" && record.confirmedSha === sha && !record.pending) return;
    const ref = "refs/heads/" + branch;
    const inspect = Effect.fn("TeamleadLanding.inspectBackup")(function* () {
      const commit = yield* run(cwd, "rev-parse", "HEAD^{commit}");
      const fetch = yield* origin(cwd, false);
      const push = yield* origin(cwd, true);
      if (
        !isSha(commit) ||
        fetch.id !== repositoryId ||
        push.id !== repositoryId ||
        fetch.url !== push.url ||
        (yield* run(cwd, "ls-remote", "--get-url", "--", push.url)) !== push.url ||
        (yield* common(row.root)) !== commonDir ||
        (yield* common(cwd)) !== commonDir ||
        (yield* fs.realPath(yield* run(cwd, "rev-parse", "--show-toplevel"))) !==
          (yield* fs.realPath(cwd)) ||
        (yield* fs.realPath(cwd)) === (yield* fs.realPath(row.root)) ||
        (yield* run(cwd, "branch", "--show-current")) !== branch ||
        (yield* git.pushHooks(cwd))
      )
        return yield* blocked();
      // A Git advertisement alone does not establish hosted branch protection.
      if (!repositoryId.startsWith("file:") || !path.isAbsolute(push.url)) return yield* blocked();
      if (
        (yield* run(cwd, "--git-dir=" + push.url, "rev-parse", "--is-bare-repository")) !== "true"
      )
        return yield* blocked();
      const defaultBranch = yield* run(
        cwd,
        "--git-dir=" + push.url,
        "symbolic-ref",
        "--short",
        "HEAD",
      );
      const tip = yield* advertisedTip(cwd, push.url, ref);
      return {
        checkout: {
          projectId: grant.projectId,
          worktree: cwd,
          commonDir,
          clean: false,
          isolated: true,
          exclusive: true,
          baseBranch,
          branch,
          sha: commit,
          fetch: [fetch.id],
          push: [{ id: push.id, url: push.url }],
        },
        remote: { repositoryId, ref, defaultBranch, tip, protected: false },
      };
    });
    if (repositoryId.startsWith("file:") && !(yield* fs.exists(repositoryId.slice(5)))) {
      yield* save(session.revision, "offline");
      return;
    }
    const observed = yield* inspect().pipe(Effect.option);
    if (Option.isNone(observed)) {
      yield* save(session.revision, "blocked");
      return;
    }
    const input: BackupInput = {
      session,
      spec,
      paused: false,
      grant: {
        scope,
        projectId: grant.projectId,
        repositoryId,
        enabled: true,
        commandId: grant.commandId,
      },
      record,
      ...observed.value,
      checkedSha: null,
      fastForward: null,
    };
    const first = reconcileBackup(input, "settled");
    if (first.state !== "pending" || record.pending?.phase === "started") {
      if (first.state !== "ready") yield* save(session.revision, first.state, first.record);
      return;
    }
    const from = record.confirmedSha ?? assignment.baseSha;
    const proof = yield* verifyBackupCommit(git, cwd, from, sha);
    if (!proof.checkedSha || !(yield* check(cwd, assignment.baseSha, sha))) {
      yield* save(session.revision, "error");
      return;
    }
    const ready = reconcileBackup(
      { ...input, ...proof, session: { ...session, revision: session.revision + 1 } },
      "settled",
    );
    if (ready.state !== "ready") return;
    const revision = yield* save(session.revision, "pending", ready.record);
    const fresh = yield* inspect();
    const live = yield* store.getSession(scope);
    if (!live || live.revision !== revision || !(yield* permitted)) return;
    const write = planBackupWrite({
      ...input,
      ...fresh,
      ...proof,
      session: live,
      record: ready.record,
    });
    if (!write) return;
    const started = yield* save(revision, "pending", write.record);
    if (!(yield* permitted) || (yield* store.getSession(scope))?.revision !== started) return;
    yield* git
      .execute({
        operation: "TeamleadLanding.backup",
        cwd,
        args: ["--no-replace-objects", ...write.args],
        allowNonZeroExit: true,
      })
      .pipe(Effect.ignore);
    const after = yield* inspect().pipe(Effect.option);
    if (Option.isNone(after)) {
      yield* save(started, "offline", write.record);
      return;
    }
    const done = reconcileBackup({ ...input, ...after.value, record: write.record }, "settled");
    if (done.state !== "ready") yield* save(started, done.state, done.record);
  }, boundary);
  // A worker shows a result only from a full, clean checkout of it on its branch.
  const workerStatus = Effect.fn("TeamleadLanding.workerStatus")(function* (
    cwd: string,
    branch: string,
    sha: string,
  ) {
    const mismatch = yield* checkoutMismatch(git, cwd, { sha, branch, untracked: "refused" });
    switch (mismatch?._tag) {
      case undefined:
        return null;
      case "head":
        return "Worker commit changed.";
      case "branch":
        return "Worker branch changed.";
      case "hidden":
        return "Worker hides tracked files with a sparse checkout, skip-worktree or assume-unchanged.";
      default:
        return "Worker has uncommitted changes.";
    }
  });
  const observe = Effect.fn("TeamleadLanding.observe")(
    function* (
      scope: TeamleadScope,
      plan: TeamleadStoredPlan,
      taskId: TeamleadTaskId,
      result?: TeamleadResultRef,
      review?: { readonly branch: string; readonly reviewer: ReviewEvidence },
    ) {
      const session = yield* store.getSession(scope);
      const reads: Effect.Effect<Observation | null>[] = [];
      const unavailable = (id: TeamleadTaskId, reason: string): Observation => ({
        _tag: "unavailable",
        taskId: id,
        reason,
      });
      for (const id of requiredBy(plan, taskId)) {
        const task = session?.tasks.find((t) => t.taskId === id);
        const accepted = task?.acceptedResult;
        const identity = task?.currentAttempt?.resultIdentity;
        if (!task || !accepted || !isAccepted(task))
          return unavailable(
            id,
            `Prerequisite ${id} is no longer accepted with the result this task was built on.`,
          );
        if (!identity)
          return unavailable(
            id,
            `The worker of prerequisite ${id} has not shown its accepted result without uncommitted changes.`,
          );
        const [row] = yield* sql<{ cwd: string | null; branch: string | null }>`
          SELECT json_extract(t.payload_json,'$.worktreePath') AS cwd,
            json_extract(t.payload_json,'$.branch') AS branch
          FROM teamlead_attempts a
          JOIN orchestration_v2_projection_threads t ON t.thread_id=a.child_thread_id
          ${lastRun}
          WHERE a.environment_id=${environmentId} AND a.child_environment_id=${environmentId}
            AND a.lead_id=${scope.leadThreadId} AND a.attempt_id=${accepted.attemptId}
            AND last.run_id=${identity.runId} AND ${settled}`;
        const moved = unavailable(
          id,
          `The worker of prerequisite ${id} is missing or no longer at its accepted commit.`,
        );
        if (!row?.cwd || row.branch !== identity.branch) return moved;
        reads.push(
          workerStatus(row.cwd, identity.branch, accepted.resultSha).pipe(
            Effect.map((issue) => (issue ? moved : null)),
            Effect.orElseSucceed(() => moved),
          ),
        );
      }
      if (result) {
        const [row] = yield* sql<{ cwd: string | null; branch: string | null }>`
          SELECT json_extract(t.payload_json,'$.worktreePath') AS cwd,
            json_extract(t.payload_json,'$.branch') AS branch
          FROM teamlead_attempts a
          JOIN orchestration_v2_projection_threads t ON t.thread_id=a.child_thread_id
          ${lastRun}
          WHERE a.environment_id=${environmentId} AND a.child_environment_id=${environmentId}
            AND a.lead_id=${scope.leadThreadId} AND a.attempt_id=${result.attemptId} AND ${settled}`;
        const moved = unavailable(
          result.taskId,
          `The worker of ${result.taskId} is missing, working again or no longer at this result.`,
        );
        if (!row?.cwd || (review && row.branch !== review.branch)) return moved;
        // A review signs off on the clean checkout it was given; a person decides from the commit.
        reads.push(
          (review
            ? workerStatus(row.cwd, review.branch, result.resultSha).pipe(
                Effect.map((issue) => (issue ? moved : null)),
              )
            : run(row.cwd, "rev-parse", "--verify", "HEAD").pipe(
                Effect.map((head) => (head.toLowerCase() === result.resultSha ? null : moved)),
              )
          ).pipe(Effect.orElseSucceed(() => moved)),
        );
      }
      // A signoff from a review reads the reviewer again: the run that gave the verdict is still its
      // last, settled, and its checkout is clean at the reviewed commit on its branch.
      const reviewer = review?.reviewer;
      if (result && reviewer) {
        const [row] = yield* sql<{ cwd: string | null; branch: string | null }>`
          SELECT json_extract(t.payload_json,'$.worktreePath') AS cwd,
            json_extract(t.payload_json,'$.branch') AS branch
          FROM orchestration_v2_projection_threads t
          ${lastRun}
          WHERE t.thread_id=${reviewer.threadId} AND t.deleted_at IS NULL
            AND last.run_id=${reviewer.runId} AND last.status='completed'
            AND json_extract(last.payload_json,'$.providerInstanceId')=${reviewer.providerInstanceId}
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id=t.thread_id AND r.status IN ('queued','preparing','starting','running','waiting'))
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests q
              WHERE q.thread_id=t.thread_id AND q.status='pending')`;
        const changed: Observation = {
          _tag: "unavailable",
          taskId: result.taskId,
          reason: `The reviewer of ${result.taskId} ran again or its checkout is not clean at the reviewed commit.`,
          reviewer: true,
        };
        if (!row?.cwd || row.branch !== reviewer.branch) return changed;
        reads.push(
          workerStatus(row.cwd, reviewer.branch, result.resultSha).pipe(
            Effect.map((issue) => (issue ? changed : null)),
            Effect.orElseSucceed(() => changed),
          ),
        );
      }
      const issues = yield* Effect.all(reads, { concurrency: 8 });
      return issues.find((issue) => issue !== null) ?? ({ _tag: "shown" } satisfies Observation);
    },
    (effect) => boundary(effect.pipe(Effect.tapError(Effect.logWarning))),
  );
  // The slow part of a check: the target's checkout and repository. It returns the final
  // observation: the destination tip, local or advertised by origin, then the target's worker, the
  // checkout and every prerequisite at once, right before the decision.
  const inspectTarget = Effect.fn("TeamleadLanding.inspectTarget")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    target: Target,
    destinationTip: "read" | "ignored" = "read",
  ) {
    const issue = (reason: string) => Effect.succeed<string | Ready>(reason);
    // Child activity and checkout changes can commit before the next TeamLead reconciliation.
    const checkout = sql<{
      cwd: string | null;
      branch: string | null;
      published: string | null;
      parent: string;
      lastRun: string;
    }>`SELECT json_extract(t.payload_json,'$.worktreePath') AS cwd,
        json_extract(t.payload_json,'$.branch') AS branch,
        pub.published_branch AS published,
        last.run_id AS lastRun,
        coalesce(json_extract(lead.payload_json,'$.worktreePath'), p.workspace_root) AS parent
      FROM teamlead_attempts a
      ${publication(target.repositoryId)}
      JOIN orchestration_v2_projection_threads t ON t.thread_id=a.child_thread_id
      JOIN orchestration_v2_projection_threads lead ON lead.thread_id=a.lead_id AND lead.project_id=t.project_id
      JOIN projection_projects p ON p.project_id=lead.project_id
      ${lastRun}
      WHERE a.environment_id=${environmentId} AND a.child_environment_id=${environmentId}
        AND a.lead_id=${scope.leadThreadId} AND a.attempt_id=${target.result.attemptId}
        AND ${settled} AND lead.deleted_at IS NULL AND p.deleted_at IS NULL`;
    const [row] = yield* checkout;
    if (!row?.cwd || !row.branch)
      return issue("Worker checkout is missing or work has not completed.");
    const cwd = row.cwd;
    const branch = row.branch;
    const [root, dir, ...extraPaths] = (yield* run(
      cwd,
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    )).split("\n");
    if (
      !root ||
      !dir ||
      extraPaths.length ||
      (yield* fs.realPath(root)) !== (yield* fs.realPath(cwd))
    )
      return yield* blocked();
    const common = yield* fs.realPath(dir);
    const parentDir = yield* run(
      row.parent,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ).pipe(
      Effect.flatMap((dir) => fs.realPath(dir)),
      Effect.mapError(() =>
        blocked("Cannot read the lead checkout. Check its Git repository and retry."),
      ),
    );
    if (common !== parentDir) return issue("Worker repository changed.");
    const status = workerStatus(cwd, branch, target.result.resultSha);
    const tipIssue = (tip: string | null) =>
      tip === target.destinationTipSha
        ? null
        : target.destinationTipSha === null
          ? "Destination already exists. Request approval for its current tip."
          : target.operation === "merge" && target.repositoryId.startsWith("local:")
            ? "Destination tip changed. Check " +
              target.result.taskId +
              " again and obtain fresh merge consent."
            : "Destination tip changed or disappeared.";
    const local = target.operation !== "push" && target.repositoryId.startsWith("local:");
    const changedRepository =
      "Destination repository changed. TeamLead requires the worker origin.";
    let pushUrl: string | undefined;
    let destination: Effect.Effect<string | null, TeamleadError | GitCommandError>;
    if (local) {
      if (target.repositoryId !== "local:" + common) return issue("Local repository changed.");
      destination = run(
        cwd,
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        target.destinationRef,
      ).pipe(
        Effect.map((s) =>
          tipIssue(
            s
              .split("\n")
              .find((line) => line.endsWith(" " + target.destinationRef))
              ?.split(" ")[0] ?? "",
          ),
        ),
      );
    } else {
      const localIssue = yield* status;
      if (localIssue) return issue(localIssue);
      const { id, url, readUrl } = yield* origin(cwd, target.operation === "push");
      if (id !== target.repositoryId) return issue(changedRepository);
      if (target.operation === "merge" && (yield* origin(cwd, true)).id !== id)
        return issue("TeamLead cannot merge with different fetch and push repositories.");
      if (target.operation === "push") pushUrl = url;
      // Origin's tip is read in the final observation, after any locks, from the URL read here.
      // Using an authorized pull request merge does not need the tip: the host merges the
      // reviewed head onto its base branch as it stands then.
      destination =
        destinationTip === "ignored"
          ? readUrl.pipe(Effect.map((now) => (now === url ? null : changedRepository)))
          : Effect.gen(function* () {
              const tip = yield* advertisedTip(cwd, url, target.destinationRef);
              if ((yield* readUrl) !== url) return changedRepository;
              return tipIssue(tip);
            });
      const tip = target.destinationTipSha;
      if (target.operation === "push" && tip !== null) {
        const ancestry = yield* git
          .execute({
            operation: "TeamleadLanding.ancestry",
            cwd,
            allowNonZeroExit: true,
            args: [
              "--no-replace-objects",
              "merge-base",
              "--is-ancestor",
              tip,
              target.result.resultSha,
            ],
          })
          .pipe(
            Effect.mapError(() =>
              blocked("Cannot verify push ancestry. Fetch the destination and retry."),
            ),
          );
        if (ancestry.exitCode === 1)
          return issue(
            "Push is not a fast-forward. Integrate the destination and review the new result.",
          );
        if (ancestry.exitCode !== 0)
          return yield* blocked("Cannot verify push ancestry. Fetch the destination and retry.");
      }
    }
    return Effect.gen(function* () {
      // Local state is read after origin answers, so a change during that wait is seen.
      const moved = yield* destination;
      const [prerequisites, changed, [latest]] = yield* Effect.all(
        [observe(scope, plan, target.result.taskId), status, checkout],
        { concurrency: "unbounded" },
      );
      if (prerequisites._tag === "unavailable") return prerequisites.reason;
      if (changed) return changed;
      if (moved) return moved;
      if (!Equal.equals(row, latest)) return "Worker changed during verification. Check again.";
      return { pushUrl, sourceBranch: row.published ?? branch } satisfies Ready;
    });
  });

  const mergeObservation = Effect.fn("TeamleadLanding.mergeObservation")(function* (
    scope: TeamleadScope,
    target: Target,
  ) {
    if (target.operation !== "merge") return yield* blocked();
    const { task } = yield* current(scope, target);
    const sourceBranch = task.currentAttempt?.resultIdentity?.branch;
    if (!sourceBranch) return yield* blocked();
    const base = {
      target,
      sourceBranch,
      destinationTipSha: target.destinationTipSha,
      ...localProof(task),
    };
    if (target.repositoryId.startsWith("local:")) return { ...base, pull: null };
    const [host, ...pathParts] = target.repositoryId.split("/");
    if (!target.pullNumber || !pulls?.readForLanding || !host || !pathParts.length)
      return yield* blocked("Check a specific pull request number first.");
    const [lead] = yield* sql<{
      projectId: ProjectId;
    }>`SELECT project_id AS projectId FROM orchestration_v2_projection_threads WHERE thread_id=${scope.leadThreadId}`;
    if (!lead) return yield* blocked();
    const repository = pathParts.join("/");
    const pr = yield* pulls
      .readForLanding({ projectId: lead.projectId, host, repository, number: target.pullNumber })
      .pipe(Effect.mapError(() => blocked("Cannot read the current pull request.")));
    const source = pr.headRepositoryNameWithOwner ?? (pr.sourceIsRepository ? repository : null);
    if (!source || pr.number !== target.pullNumber) return yield* blocked();
    const observation: MergeObservation = {
      ...base,
      pull: {
        ...pr,
        sourceRepositoryId: sourceControlDefinitions.canonicalRepositoryKey(
          (host + "/" + source).toLowerCase(),
        ),
      },
    };
    if (!matchesTarget(observation, "authorize"))
      return yield* blocked("Pull request no longer matches the reviewed result.");
    return observation;
  }, boundary);
  const confirmMerge = Effect.fn("TeamleadLanding.confirmMerge")(function* (
    scope: TeamleadScope,
    consent: TeamleadMergeConsent,
  ) {
    for (const { target } of consent.bindings) {
      if (!mergeEvidenceStillMatches(consent, yield* mergeObservation(scope, target)))
        return yield* blocked("Merge conditions changed. Check the reviewed result again.");
    }
  });
  const record = Effect.fn("TeamleadLanding.record")(function* (
    input: TeamleadCommand,
    actor: TeamleadActor,
    target: Target,
    reason: string | null,
    pull?: MergeObservation["pull"],
  ) {
    const previous = yield* store.getReceipt(input, actor);
    if (previous) return previous;
    const receipt = yield* store.commitCommand(input, actor);
    const check: TeamleadLandingCheck = {
      ...(pull && {
        mergeCi:
          pull.mergeability === "conflicting" ||
          (pull.reviewDecision && pull.reviewDecision !== "approved")
            ? "blocked"
            : ciState(pull),
      }),
      target,
      status: reason ? "stale" : "ready",
      ...(reason ? { reason } : {}),
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* store.recordLandingCheck(input.scope, receipt.revision, check);
    if (!reason && actor.kind === "agent") {
      const live = yield* store.getSession(input.scope);
      if (
        live?.permissions &&
        !live.tasks.find((t) => t.taskId === target.result.taskId)?.landingAuthorization
      ) {
        const action = { _tag: "authorizeLanding", target } as const;
        const by = standingActor(live.permissions);
        if (
          !(yield* needsConfirmation(live, target)) &&
          allowsStanding(live, yield* plan(input.scope, live), by, action)
        ) {
          yield* store.commitCommand(
            {
              scope: input.scope,
              commandId: CommandId.make("auto-land-" + live.revision),
              expectedRevision: live.revision,
              action,
            },
            by,
          );
        }
      }
    }
    return receipt;
  }, sql.withTransaction);
  const markStale = Effect.fn("TeamleadLanding.markStale")(function* (
    session: TeamleadSession,
    target: Target,
    reason: string,
  ) {
    yield* record(
      {
        scope: session.scope,
        commandId: CommandId.make("landing-stale-" + (yield* random.uuidV4().pipe(Effect.orDie))),
        expectedRevision: session.revision,
        action: { _tag: "checkLanding", target },
      },
      { kind: "system", id: "landing" },
      target,
      reason,
    );
  });
  const invalidate = Effect.fn("TeamleadLanding.invalidate")(function* (
    session: TeamleadSession,
    target: Target,
    reason: string,
  ) {
    yield* markStale(session, target, reason);
    return yield* blocked(reason);
  });
  const plan = (scope: TeamleadScope, session: TeamleadSession) =>
    store.getPlan({ scope, planVersion: session.planVersion }).pipe(
      Effect.filterOrFail(
        (plan) => plan !== null,
        () => blocked(),
      ),
    );
  const request = Effect.fn("TeamleadLanding.request")(function* (
    input: TeamleadCommand,
    actor: TeamleadActor,
    target: Target,
  ) {
    const { session } = yield* current(input.scope, target);
    const final = yield* inspectTarget(input.scope, yield* plan(input.scope, session), target);
    const pull =
      target.operation === "merge" && target.pullNumber
        ? (yield* mergeObservation(input.scope, target)).pull
        : null;
    const outcome = yield* final;
    return yield* record(
      input,
      actor,
      target,
      typeof outcome === "string" ? outcome : null,
      typeof outcome === "string" ? null : pull,
    );
  }, boundary);

  // Observe Git outside the transaction. Rebase only the server's own check over a
  // complete history of unrelated changes. Client commands keep their supplied revision.
  const preparePublication = Effect.fn("TeamleadLanding.preparePublication")(function* (
    session: TeamleadSession,
    target: Target,
  ) {
    const { scope } = session;
    if (target.operation !== "push" || !canPublish(session, target)) return yield* blocked();
    const final = yield* inspectTarget(scope, yield* plan(scope, session), target);
    const outcome = yield* final;
    if (typeof outcome === "string") return yield* blocked(outcome);
    const commandId = CommandId.make("verify-push-" + (yield* random.uuidV4().pipe(Effect.orDie)));
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const { session: live, task } = yield* current(scope, target);
        if (
          task.landingCheck ||
          !canPublish(live, target) ||
          !(yield* targetUnchangedSince(sql, live, task.taskId, session.revision))
        )
          return yield* blocked("Publication changed during verification.");
        yield* record(
          {
            scope,
            commandId,
            expectedRevision: live.revision,
            action: { _tag: "checkLanding", target },
          },
          { kind: "agent", id: scope.leadThreadId },
          target,
          null,
        );
      }),
    );
  }, boundary);
  const publicationCurrent = Effect.fn("TeamleadLanding.publicationCurrent")(function* (
    session: TeamleadSession,
    live: TeamleadSession,
    target: Target,
  ) {
    if (yield* needsConfirmation(live, target)) return false;
    if (live.revision === session.revision) return true;
    const taskId = target.result.taskId;
    return (
      target.operation === "push" &&
      !!session.tasks.find((task) => task.taskId === taskId)?.standingLanding &&
      canPublish(live, target) &&
      (yield* targetUnchangedSince(sql, live, taskId, session.revision))
    );
  }, boundary);
  const inspect = Effect.fn("TeamleadLanding.inspect")(function* (
    scope: TeamleadScope,
    target: Target,
    authorizeAtRevision?: number,
    destinationTip: "read" | "ignored" = "read",
  ) {
    const { session, task } = yield* current(scope, target);
    if (
      task.landingCheck?.status !== "ready" ||
      !Equal.equals(task.landingCheck.target, target) ||
      (authorizeAtRevision === undefined
        ? !Equal.equals(task.landingAuthorization, target)
        : session.revision !== authorizeAtRevision)
    )
      return yield* blocked(
        "A matching ready check and separate human authorization are required.",
      );
    const final = yield* inspectTarget(scope, yield* plan(scope, session), target, destinationTip);
    const confirm = Effect.gen(function* () {
      const outcome = yield* final;
      if (typeof outcome === "string") return yield* invalidate(session, target, outcome);
      if (!(yield* publicationCurrent(session, (yield* current(scope, target)).session, target)))
        return yield* blocked("TeamLead changed during verification. Check again.");
      if (authorizeAtRevision === undefined && task.landingCheck?.chatMessageId) {
        const consent = yield* landingConsent(sql, session, task);
        yield* checkPolicy(consent);
        if (consent) yield* confirmMerge(scope, consent);
      }
      return outcome;
    }).pipe(boundary);
    return { confirm };
  }, boundary);
  // Using an authorized target: a pull request merge does not need the authorized tip (the user's
  // decision e-9), whether the lead checks it before the merge or the merge guard checks it.
  const verify = (scope: TeamleadScope, target: Target) =>
    inspect(scope, target, undefined, mergesPullRequest(target) ? "ignored" : "read").pipe(
      Effect.flatMap(({ confirm }) => confirm),
    );
  // A worktree that has the destination checked out, or is rebasing it, as Git's own branch
  // commands count it. TeamLead never moves a branch one of them holds.
  const destinationHolder = Effect.fn("TeamleadLanding.destinationHolder")(function* (
    repository: string,
    ref: string,
  ) {
    for (const entry of (yield* run(repository, "worktree", "list", "--porcelain")).split("\n\n")) {
      const lines = entry.split("\n");
      const cwd = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      if (!cwd) continue;
      const missing = lines.some((line) => line.split(" ")[0] === "prunable");
      // A loose ref resolves under another spelling on a case-insensitive filesystem.
      const named = (name: string) => fold(name) === fold(ref);
      if (lines.some((line) => line.startsWith("branch ") && named(line.slice("branch ".length))))
        return { cwd, holds: missing ? "missing" : "checked-out" } as const;
      if (missing || !lines.includes("detached")) continue;
      // A rebase detaches HEAD until it moves the branch it rebases.
      const names = yield* run(
        cwd,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "rebase-merge/head-name",
        "--git-path",
        "rebase-apply/head-name",
      );
      for (const file of names.split("\n")) {
        const name = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
        if (named(name.trim())) return { cwd, holds: "rebasing" } as const;
      }
    }
    return undefined;
  });
  const unheld = Effect.fn("TeamleadLanding.unheld")(function* (repository: string, ref: string) {
    const branch = ref.slice("refs/heads/".length);
    const otherwise = "or land the result by push or pull request.";
    const alias = yield* git.execute({
      operation: "TeamleadLanding.destination",
      cwd: repository,
      args: ["symbolic-ref", "-q", ref],
      allowNonZeroExit: true,
    });
    if (alias.exitCode === 0)
      return yield* blocked(
        `TeamLead did not land this result because ${branch} is a symbolic ref to ${alias.stdout.trim()}, so the write would move that branch. Land onto that branch itself, ${otherwise}`,
      );
    if (alias.exitCode !== 1)
      return yield* blocked(
        `TeamLead cannot tell whether ${branch} is a symbolic ref, so nothing was landed.`,
      );
    const holder = yield* destinationHolder(repository, ref);
    if (!holder) return;
    return yield* blocked(
      holder.holds === "missing"
        ? `TeamLead did not land this result because ${branch} is checked out in a worktree at ${holder.cwd} that no longer exists. Run git worktree prune and land again, ${otherwise}`
        : holder.holds === "rebasing"
          ? `TeamLead did not land this result because ${branch} is being rebased in the worktree at ${holder.cwd}. Finish or abort the rebase there and land again, ${otherwise}`
          : `TeamLead did not land this result because ${branch} is checked out in the worktree at ${holder.cwd}. Check out another branch there and land again, ${otherwise}`,
    );
  });
  const contains = (repository: string, sha: TeamleadSha, tip: string) =>
    tip === sha
      ? Effect.succeed(true)
      : git
          .execute({
            operation: "TeamleadLanding.ancestry",
            cwd: repository,
            args: ["merge-base", "--is-ancestor", sha, tip],
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((result) => result.exitCode === 0));
  // Whether the destination's reflog has the entry TeamLead's own move for this claim wrote.
  const movedByClaim = Effect.fn("TeamleadLanding.movedByClaim")(function* (
    repository: string,
    claim: TeamleadLandingCheck,
  ) {
    const entries = yield* git.execute({
      operation: "TeamleadLanding.reflog",
      cwd: repository,
      args: ["log", "-g", "-n", "1000", "--format=%H%x00%gs", claim.target.destinationRef, "--"],
      allowNonZeroExit: true,
      maxOutputBytes: 1024 * 1024,
    });
    return (
      entries.exitCode === 0 &&
      entries.stdout.split("\n").includes(`${claim.landing?.sha}\0${claimTag(claim)}`)
    );
  });
  // What a local landing whose outcome was lost did. Only the reflog entry its own move wrote shows
  // that it landed; a destination that contains the result without it is not attributed to it.
  const recovered = Effect.fn("TeamleadLanding.recovered")(function* (
    repository: string,
    target: Target & { readonly destinationTipSha: TeamleadSha },
    claim: TeamleadLandingCheck,
    landed: TeamleadSha,
  ) {
    const ref = target.destinationRef;
    const tip = target.destinationTipSha;
    if (yield* movedByClaim(repository, claim))
      return { state: "landed", reason: `Landed as ${landed}.` } satisfies Outcome;
    const now = yield* refTip(repository, ref);
    if (now === tip)
      return {
        state: "unchanged",
        reason: `${ref} was not moved. Nothing was landed. Check the target again.`,
      } satisfies Outcome;
    if (now !== null && (yield* contains(repository, landed, now)))
      return {
        state: "unchanged",
        reason: `${ref} is at ${now}, which contains ${landed}, but its history does not show TeamLead's own move, so TeamLead records no landing. Check the target again.`,
      } satisfies Outcome;
    return {
      state: "unchanged",
      reason: `${ref} is now at ${now ?? "nothing"}, not ${tip}. Nothing was landed. Check the target again.`,
    } satisfies Outcome;
  });
  // Git refused TeamLead's own move of the destination, so TeamLead landed nothing, whatever the
  // branch holds now. Where the branch is says what to check.
  const refused = Effect.fn("TeamleadLanding.refused")(function* (
    repository: string,
    target: Target & { readonly destinationTipSha: TeamleadSha },
    landed: TeamleadSha,
    failure: string,
  ) {
    const ref = target.destinationRef;
    const tip = target.destinationTipSha;
    const now = yield* refTip(repository, ref);
    const already = now !== null && now !== tip && (yield* contains(repository, landed, now));
    const where =
      now === tip
        ? `Git did not move ${ref} from ${tip}.`
        : `Git did not move ${ref}: it is at ${now ?? "nothing"}, not ${tip}${already ? `, and ${landed} is already in its history` : ""}.`;
    return {
      state: "unchanged",
      reason: `${where} TeamLead landed nothing. Git stopped: ${failure} Check the target again.`,
    } satisfies Outcome;
  });
  const refTip = (repository: string, ref: string) =>
    run(repository, "for-each-ref", "--format=%(objectname) %(refname)", ref).pipe(
      Effect.map(
        (s) =>
          s
            .split("\n")
            .find((line) => line.endsWith(" " + ref))
            ?.split(" ")[0] ?? null,
      ),
    );
  const outcomeCheck = (
    claim: TeamleadLandingCheck,
    result: Outcome,
    checkedAt: string,
  ): TeamleadLandingCheck => ({
    target: claim.target,
    status: "stale",
    reason: result.reason,
    checkedAt,
    ...(result.state !== "unchanged" &&
      claim.landing && { landing: { sha: claim.landing.sha, state: result.state } }),
  });
  // One revision-checked step at the revision the final observation was taken at. It uses the
  // authorization, and refuses a stopped team, a worker the user controls, a revoked authorization
  // and a result that is no longer accepted on current prerequisites.
  const claimAt = (
    scope: TeamleadScope,
    revision: number,
    claim: TeamleadLandingCheck,
    consent?: TeamleadMergeConsent,
  ) =>
    Effect.andThen(checkPolicy(consent), store.claimLanding(scope, revision, claim, consent)).pipe(
      Effect.mapError((error) =>
        !isTeamleadError(error)
          ? blocked("TeamLead could not record its claim on this landing, so nothing was landed.")
          : error.code === "stale-revision"
            ? blocked(
                "TeamLead changed while it checked this landing, so nothing was landed. Land again.",
              )
            : error,
      ),
    );
  // Checks a claim against the session as it stands, before any write is attempted.
  const claimable = Effect.fn("TeamleadLanding.claimable")(function* (
    scope: TeamleadScope,
    claim: TeamleadLandingCheck,
  ) {
    const latest = yield* store.getSession(scope);
    const ready = latest && projectLandingClaim(latest, claim);
    if (!latest || !ready) return yield* blocked();
    if (isTeamleadError(ready)) return yield* ready;
    return latest;
  });
  // A push or a pull request merge is claimed right before its write, and its outcome is recorded
  // from how the write ended. A halt or revocation committed after the claim does not stop it.
  const remoteLanding = Effect.fn("TeamleadLanding.remoteLanding")(function* (
    session: TeamleadSession,
    target: Target,
    words: {
      readonly claimed: string;
      readonly landed: string;
      readonly failed: (detail: string) => string;
      readonly stopped: string;
      /** For a host that can accept a merge and finish it after it replies. */
      readonly submitted?: string;
      /** For a write that succeeded without the host showing the landing. */
      readonly unconfirmed?: (detail: string) => string;
    },
    landed: Effect.Effect<void, TeamleadError> = Effect.void,
    confirmPassing?: Effect.Effect<boolean, TeamleadError>,
    consent?: TeamleadMergeConsent,
  ) {
    const { scope } = session;
    const claim: TeamleadLandingCheck = {
      target,
      status: "stale",
      reason: words.claimed,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      landing: { sha: target.result.resultSha, state: "claimed" },
    };
    const latest = yield* claimable(scope, claim);
    if (!(yield* publicationCurrent(session, latest, target)))
      return yield* blocked("TeamLead changed while checking the landing.");
    const unshown = words.unconfirmed ?? words.failed;
    const settled = (confirmed: LandingConfirmation): Outcome =>
      confirmed.state === "landed"
        ? { state: "landed", reason: words.landed }
        : confirmed.state === "submitted" && words.submitted !== undefined
          ? { state: "submitted", reason: words.submitted }
          : {
              state: "unchanged",
              reason: unshown(
                confirmed.state === "unconfirmed"
                  ? confirmed.detail
                  : "it finishes after replying.",
              ),
            };
    return <A, E, R>(
      write: Effect.Effect<A, E, R>,
      confirmation?: LandingConfirmations<A, E, R>,
    ): Effect.Effect<A, E | TeamleadError, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (confirmPassing && !(yield* restore(confirmPassing)))
            return yield* blocked(
              "The pull request or its checks changed. Check the current head again.",
            );
          if (
            target.operation === "push" &&
            session.tasks.some((t) => t.taskId === target.result.taskId && t.standingLanding)
          ) {
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const live = yield* claimable(scope, claim);
                  if (!(yield* publicationCurrent(session, live, target))) return yield* blocked();
                  yield* claimAt(scope, live.revision, claim);
                }),
              )
              .pipe(boundary);
          } else {
            if (
              latest.tasks.some((t) => t.taskId === target.result.taskId && t.standingLanding) &&
              (yield* needsConfirmation(latest, target))
            )
              return yield* blocked("Confirm publication after verification.");
            yield* claimAt(scope, latest.revision, claim, consent);
          }
          const exit = yield* Effect.exit(restore(write));
          const result: Outcome = Exit.isSuccess(exit)
            ? settled(confirmation?.replied(exit.value) ?? { state: "landed" })
            : {
                state: "unchanged",
                reason: Cause.hasInterruptsOnly(exit.cause)
                  ? words.stopped
                  : words.failed(failureDetail(exit.cause)),
              };
          // What the reply shows is recorded as soon as the write returns.
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          const first = outcomeCheck(claim, result, checkedAt);
          const recorded = yield* Effect.exit(
            (result.state === "landed" ? landed : Effect.void).pipe(
              Effect.andThen(store.recordLandingOutcome(scope, claim, first)),
              sql.withTransaction,
            ),
          );
          if (Exit.isSuccess(exit) && Exit.isFailure(recorded))
            return yield* blocked(
              `${result.reason} TeamLead could not record this, so the landing stays claimed until the server restarts. Do not land it again.`,
            );
          const refresh = confirmation?.refresh;
          if (Exit.isFailure(exit) || refresh === undefined) return yield* exit;
          // A read after the reply can show more. Cancelling it or a failed read keeps that record.
          const refreshed = yield* Effect.exit(restore(refresh(exit.value)));
          if (Exit.isFailure(refreshed) && Cause.hasInterruptsOnly(refreshed.cause))
            return yield* Effect.failCause(refreshed.cause);
          const next: Outcome = Exit.isSuccess(refreshed)
            ? settled(refreshed.value)
            : { state: "unchanged", reason: words.failed(failureDetail(refreshed.cause)) };
          if (next.state !== result.state || next.reason !== result.reason)
            yield* (next.state === "landed" ? landed : Effect.void).pipe(
              Effect.andThen(
                store.recordLandingOutcome(scope, first, outcomeCheck(claim, next, checkedAt)),
              ),
              sql.withTransaction,
              Effect.ignore,
            );
          if (Exit.isFailure(refreshed)) return yield* Effect.failCause(refreshed.cause);
          return yield* exit;
        }),
      );
  });
  const prepareLanding = Effect.fn("TeamleadLanding.prepareLanding")(function* (
    scope: TeamleadScope,
    target: Target,
  ) {
    if (target.operation === "push" || !target.repositoryId.startsWith("local:"))
      return yield* blocked(
        "TeamLead lands only a local merge or cherry-pick itself. Use the push or pull request tool.",
      );
    const local = { ...target, destinationTipSha: target.destinationTipSha };
    const tip = local.destinationTipSha;
    const repository = target.repositoryId.slice("local:".length);
    const { session, task } = yield* current(scope, target);
    const landing = task.landingCheck?.landing;
    if (landing?.state === "landed" && Equal.equals(task.landingCheck?.target, target))
      return yield* blocked(`TeamLead already landed this result as ${landing.sha}.`);
    if (
      task.landingCheck?.status !== "ready" ||
      !Equal.equals(task.landingCheck.target, target) ||
      !Equal.equals(task.landingAuthorization, target)
    )
      return yield* blocked(
        "A matching ready check and separate human authorization are required.",
      );
    yield* unheld(repository, target.destinationRef);
    // The slow part comes first: the target's checkout and the new tip.
    const final = yield* inspectTarget(scope, yield* plan(scope, session), target);
    const attempt = yield* store.getAttempt(scope, target.result);
    // A destination that already contains the result needs no write; one whose replay of the
    // result is empty, or whose ancestry Git cannot confirm, is refused. Both are decided in the
    // locked step, from its current read of the destination.
    if (target.operation === "cherry-pick") {
      const shallow = yield* git.execute({
        operation: "TeamleadLanding.ancestry",
        cwd: repository,
        args: ["rev-parse", "--is-shallow-repository"],
        allowNonZeroExit: true,
      });
      if (shallow.exitCode !== 0 || shallow.stdout.trim() !== "false")
        return yield* blocked(
          "The repository is a shallow clone, so TeamLead cannot confirm what the destination already has and did not cherry-pick the result. Fetch the full history, for example with git fetch --unshallow, then land again.",
        );
    }
    const ancestry = yield* git.execute({
      operation: "TeamleadLanding.ancestry",
      cwd: repository,
      args: ["merge-base", "--is-ancestor", target.result.resultSha, tip],
      allowNonZeroExit: true,
    });
    if (ancestry.exitCode !== 0 && ancestry.exitCode !== 1)
      return yield* blocked(
        `TeamLead cannot tell whether ${target.destinationRef} already contains the result, so nothing was landed. Check the target again.`,
      );
    let empty = false;
    const landed: TeamleadSha =
      ancestry.exitCode === 0
        ? tip
        : yield* dependencyInputs
            .landing({
              cwd: repository,
              taskId: target.result.taskId,
              operation: target.operation,
              tipSha: tip,
              resultSha: target.result.resultSha,
              baseSha: attempt?.baseSha ?? (yield* plan(scope, session)).baseSha,
            })
            .pipe(
              Effect.catchIf(
                (error) =>
                  error._tag === "TeamleadDependencyInputRejected" &&
                  error.reason === "landing-empty",
                () =>
                  Effect.sync(() => {
                    empty = true;
                    return tip;
                  }),
              ),
              Effect.mapError((error) =>
                blocked(
                  error._tag === "TeamleadDependencyInputRejected" && error.files?.length
                    ? `${error.message} Conflicting files: ${error.files.join(", ")}.`
                    : error.message,
                ),
              ),
            );
    const land = Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const claim: TeamleadLandingCheck = {
        target,
        status: "stale",
        reason: `TeamLead is landing this result as ${landed}.`,
        checkedAt,
        landing: { sha: landed, state: "claimed" },
      };
      // Everything a claim needs is checked before Git is read again: a stopped team, a worker the
      // user controls, a revoked authorization or a withdrawn result refuses here.
      const latest = yield* claimable(scope, claim);
      const observed = yield* final;
      if (typeof observed === "string") return yield* invalidate(latest, target, observed);
      yield* unheld(repository, target.destinationRef);
      const member = latest.tasks.find((t) => t.taskId === target.result.taskId)!;
      const consent = yield* landingConsent(sql, latest, member).pipe(boundary);
      const proof = localProof(member);
      if (
        target.operation === "merge" &&
        !mergeEvidenceStillMatches(
          consent ?? {
            exact: true,
            revision: latest.revision,
            deferCi: false,
            bindings: [{ target, sourceBranch: observed.sourceBranch, pullNumber: null }],
          },
          {
            target,
            pull: null,
            destinationTipSha: tip,
            sourceBranch: observed.sourceBranch,
            ...proof,
          },
        )
      )
        return yield* blocked(
          localCheckHold(target, proof.localChecks) ??
            "Check the remaining local merges again and obtain fresh consent.",
        );
      // The final observation read the destination at the authorized tip. An empty replay onto it
      // is refused; a tip that already contains the result is already landed. Neither is claimed.
      if (empty)
        return yield* blocked(
          `Replaying the result onto ${tip} changes nothing, so TeamLead did not land it. Check what ${target.destinationRef} already has, or land the result another way.`,
        );
      if (landed === tip)
        return yield* blocked(
          `${target.destinationRef} is already at ${landed}, so this result is already landed. TeamLead wrote nothing.`,
        );
      yield* claimAt(scope, latest.revision, claim, consent);
      // From here on Git may change, so a failure is never reported as a refusal.
      const unread = blocked(
        `TeamLead claimed this landing as ${landed} but could not read what Git did. Check ${target.destinationRef} before you continue; TeamLead reads it again when this landing is checked again or the server restarts.`,
      );
      // Git's compare-and-swap moves the destination only while it is at the authorized tip, and its
      // reflog entry names this claim.
      const ref = target.destinationRef;
      const written = yield* git
        .execute({
          operation: "TeamleadLanding.land",
          cwd: repository,
          allowNonZeroExit: true,
          args: [
            "update-ref",
            "--no-deref",
            "--create-reflog",
            "-m",
            claimTag(claim),
            ref,
            landed,
            tip,
          ],
        })
        .pipe(Effect.mapError(() => unread));
      if (written.exitCode === 0) {
        yield* store
          .recordLandingOutcome(
            scope,
            claim,
            outcomeCheck(claim, { state: "landed", reason: `Landed as ${landed}.` }, checkedAt),
          )
          .pipe(
            Effect.mapError(() =>
              blocked(
                `Landed as ${landed}, but TeamLead could not record the landing. Do not land it again; TeamLead records it when this landing is checked again or the server restarts.`,
              ),
            ),
          );
        return landed;
      }
      // Git refused the move. That is recorded before the branch is read again, so a failed read
      // loses only where the branch is.
      const failure = gitFailure(written.stderr);
      const refusal: Outcome = {
        state: "unchanged",
        reason: `Git did not move ${ref} from ${tip}, so TeamLead landed nothing. Git stopped: ${failure} Check the target again.`,
      };
      const recorded = outcomeCheck(claim, refusal, checkedAt);
      yield* store
        .recordLandingOutcome(scope, claim, recorded)
        .pipe(
          Effect.mapError(() =>
            blocked(
              `${refusal.reason} TeamLead could not record this outcome; it records it when this landing is checked again or the server restarts.`,
            ),
          ),
        );
      const detailed = yield* refused(repository, local, landed, failure).pipe(Effect.option);
      if (Option.isNone(detailed)) return yield* blocked(refusal.reason);
      yield* store
        .recordLandingOutcome(scope, recorded, outcomeCheck(claim, detailed.value, checkedAt))
        .pipe(Effect.ignore);
      return yield* blocked(detailed.value.reason);
    }).pipe(boundary);
    return { land };
  }, boundary);
  const resolveLandings = Effect.fn("TeamleadLanding.resolveLandings")(function* (
    scope: TeamleadScope,
    restarted = false,
  ) {
    for (const task of (yield* store.getSession(scope))?.tasks ?? []) {
      const claim = pendingLanding(task);
      const sha = claim?.landing?.sha;
      if (!claim || !sha) continue;
      const { target } = claim;
      let result: Outcome;
      if (target.operation === "push" || !target.repositoryId.startsWith("local:")) {
        // The write may still run until the server restarts; after that, its outcome is unknown.
        if (!restarted) continue;
        result = {
          state: "unchanged",
          reason:
            target.operation === "push"
              ? `TeamLead stopped before it recorded the push to ${target.destinationRef}, so it does not know whether origin has the result. Check ${target.destinationRef} on origin, then check the target again.`
              : "TeamLead stopped before it recorded the pull request merge, so it does not know whether the host merged it. Check the pull request, then check the target again.",
        };
      } else {
        const read = yield* recovered(
          target.repositoryId.slice("local:".length),
          target,
          claim,
          sha,
        );
        result =
          read.state === "landed"
            ? read
            : {
                ...read,
                reason: `TeamLead stopped before it recorded this landing. ${read.reason}`,
              };
      }
      yield* store.recordLandingOutcome(
        scope,
        claim,
        outcomeCheck(claim, result, DateTime.formatIso(yield* DateTime.now)),
      );
    }
  }, boundary);
  const authorized = Effect.fn("TeamleadLanding.authorized")(function* (row: AttemptRow) {
    const scope = { environmentId, leadThreadId: row.lead };
    const session = yield* store.getSession(scope);
    const task = session?.tasks.find((t) => t.currentAttempt?.attemptId === row.attempt);
    const target = task?.landingAuthorization;
    if (!session || !target || task?.currentAttempt?.child?.threadId !== row.child)
      return yield* blocked("No human landing authorization for this attempt.");
    return { session, target, standing: task.standingLanding };
  });
  const push = (caller?: ThreadId, intent?: PublicationIntent): PushGuard =>
    Effect.fn("TeamleadLanding.push")(function* (cwd, remote, ref, opening) {
      const candidates = yield* sql<AttemptRow>`${rows}`;
      if (!candidates.length) return;
      const root = yield* fs.realPath(yield* run(cwd, "rev-parse", "--show-toplevel"));
      const matches = yield* Effect.filter(candidates, (row) => {
        if (row.child === caller || row.cwd === cwd || row.cwd === root)
          return Effect.succeed(true);
        if (!row.cwd || path.basename(row.cwd) !== path.basename(root))
          return Effect.succeed(false);
        return fs.realPath(row.cwd).pipe(
          Effect.map((real) => real === root),
          Effect.catchIf(
            (e) => e.reason._tag === "NotFound",
            () => Effect.succeed(false),
          ),
        );
      });
      if (!matches.length) return;
      const row = matches[0]!;
      if (
        matches.length !== 1 ||
        !row.cwd ||
        (yield* fs.realPath(row.cwd)) !== root ||
        !ref ||
        !remote
      )
        return yield* blocked();
      if (opening) {
        const scope = { environmentId, leadThreadId: row.lead };
        const live = yield* store.getSession(scope);
        const task = live?.tasks.find((t) => t.currentAttempt?.attemptId === row.attempt);
        if (
          !live ||
          !task?.acceptedResult ||
          !isAccepted(task) ||
          userControlled(task) ||
          live.halted ||
          task.landingRevoked ||
          opening.crossRepository
        )
          return yield* blocked(
            "Opening a pull request requires the current accepted result and a released worker.",
          );
        const { id } = yield* origin(cwd, false);
        const target: Target = {
          operation: "push",
          repositoryId: id,
          destinationRef: ref,
          result: task.acceptedResult,
          destinationTipSha: task.acceptedResult.resultSha,
        };
        const [published] = yield* sql<{
          standing_grant: string | null;
        }>`SELECT standing_grant FROM teamlead_publications
          WHERE environment_id=${environmentId} AND lead_id=${row.lead} AND attempt_id=${row.attempt}
          AND result_sha=${target.result.resultSha} AND repository_id=${id} AND published_branch=${ref.slice("refs/heads/".length)}`;
        // A matching head can already exist without a TeamLead push receipt. Only the
        // server delivering an approved PR can rely on the live grant and exact head alone.
        const deliveryGrant = typeof intent === "object" ? intent.grant : undefined;
        const standing =
          published?.standing_grant ??
          (task.review?.delivery === "pull-request" ? deliveryGrant : undefined);
        if (!published && !standing)
          return yield* blocked("Push the accepted branch with TeamLead authorization first.");
        if (
          standing &&
          // Only a direct client action can extend branch-only delivery to a PR.
          ((task.review?.delivery === "branch" && intent !== "user-requested-pr") ||
            task.review?.delivery === "local" ||
            standing !== live.permissions?.commandId ||
            (deliveryGrant && deliveryGrant !== standing) ||
            (yield* needsConfirmation(live, target)) ||
            (caller && caller !== row.lead) ||
            live.permissions.publication?.mergeRef !== "refs/heads/" + opening.base ||
            !canPublish(live, target))
        )
          return yield* blocked("The grant no longer covers this pull request.");
        const final = yield* inspectTarget(scope, yield* plan(scope, live), target);
        const outcome = yield* final;
        if (typeof outcome === "string") return yield* blocked(outcome);
        const latest = yield* store.getSession(scope);
        if (
          !latest ||
          (latest.revision !== live.revision &&
            (!standing ||
              !canPublish(latest, target) ||
              !(yield* targetUnchangedSince(sql, latest, task.taskId, live.revision))))
        )
          return yield* blocked("TeamLead changed during the pull request check.");
        const [ready] = yield* sql`SELECT 1 FROM teamlead_sessions s
            JOIN orchestration_v2_projection_threads t ON t.thread_id=s.lead_id
            LEFT JOIN teamlead_delivery_fences f ON f.thread_id=s.lead_id
            WHERE s.environment_id=${environmentId} AND s.lead_id=${row.lead} AND s.revision=${latest.revision}
            AND (f.stop_epoch IS NULL OR f.stop_epoch=f.lifted_epoch) AND t.archived_at IS NULL
            AND (${standing ?? null} IS NULL OR t.project_id=${live.permissions?.projectId ?? null})`;
        if (!ready) return yield* blocked("TeamLead changed during the pull request check.");
        return;
      }
      const { session, target, standing } = yield* authorized(row);
      if (typeof intent === "object" && standing !== intent.grant)
        return yield* blocked("The publication grant changed.");
      if (standing && caller && caller !== row.lead)
        return yield* blocked("Only the owning lead can publish under this grant.");
      if (target.operation !== "push")
        return yield* blocked("A separate push authorization is required.");
      if (remote !== "origin" || target.destinationRef !== ref)
        return yield* invalidate(
          session,
          target,
          "Push destination changed. Use origin and the authorized full ref.",
        );
      const { pushUrl: url } = yield* verify(session.scope, target);
      if (!url) return yield* blocked();
      const sha = target.result.resultSha;
      // Only a push Git completed publishes the branch.
      const published = sql`INSERT INTO teamlead_publications
        (environment_id,lead_id,attempt_id,result_sha,repository_id,published_branch,standing_grant)
        VALUES (${environmentId},${row.lead},${row.attempt},${sha},${target.repositoryId},${ref.slice("refs/heads/".length)},${standing ?? null})
        ON CONFLICT DO UPDATE SET published_branch=excluded.published_branch, standing_grant=excluded.standing_grant`.pipe(
        Effect.asVoid,
        Effect.mapError(() => blocked()),
      );
      const land = yield* remoteLanding(
        session,
        target,
        {
          claimed: `TeamLead is pushing this result to ${ref}.`,
          landed: `Pushed ${sha} to ${ref} on origin.`,
          failed: (detail) =>
            `The push to ${ref} failed: ${detail} Check ${ref} on origin, then check the target again.`,
          stopped: `TeamLead stopped while it pushed to ${ref}, so it does not know whether origin has the result. Check ${ref} on origin, then check the target again.`,
        },
        published,
      );
      return { url, sha, tip: target.destinationTipSha, land };
    }, boundary);

  const merge = (caller?: ThreadId): MergeGuard =>
    Effect.fn("TeamleadLanding.merge")(function* (input) {
      const key = (repository: string) =>
        sourceControlDefinitions.canonicalRepositoryKey(
          (input.host + "/" + repository).toLowerCase(),
        );
      const base = key(input.repository);
      const live = sql`a.is_current=1 AND t.deleted_at IS NULL`;
      const candidates = yield* sql<
        AttemptRow & {
          branch: string | null;
          published: string | null;
          created: number | null;
          result: string | null;
        }
      >`
      SELECT ${columns},
        CASE WHEN ${live} THEN pub.published_branch END AS published,
        CASE WHEN ${live}
          THEN json_extract(t.payload_json,'$.branch') END AS branch,
        CASE WHEN ${live} AND json_extract(a.attempt_json,'$.resultSha') <> json_extract(a.attempt_json,'$.actualBaseSha')
          THEN json_extract(a.attempt_json,'$.resultSha') END AS result,
        json_extract(link.value,'$.number') AS created
      ${attempts}
      ${publication(base)}
      JOIN teamlead_sessions s ON s.environment_id=a.environment_id AND s.lead_id=a.lead_id
      LEFT JOIN json_each(t.payload_json,'$.pullRequests') link
        ON lower(json_extract(link.value,'$.host'))=lower(${input.host})
        AND lower(json_extract(link.value,'$.repository'))=lower(${input.repository})
        AND json_extract(link.value,'$.source')='created'
        AND (${Number(input.unattended)} OR json_extract(link.value,'$.number')=${input.number})
      WHERE ${owned}
        AND (branch IS NOT NULL OR published IS NOT NULL OR result IS NOT NULL OR created IS NOT NULL OR t.thread_id=${caller ?? null})
        AND (t.thread_id=${caller ?? null} OR json_extract(t.payload_json,'$.projectId')=${input.projectId} OR created IS NOT NULL
          OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads owner, json_each(owner.payload_json,'$.pullRequests') pr
            WHERE owner.thread_id IN (a.lead_id,t.thread_id)
            AND lower(json_extract(pr.value,'$.host'))=lower(${input.host})
            AND lower(json_extract(pr.value,'$.repository'))=lower(${input.repository})
            AND json_extract(pr.value,'$.number')=${input.number} AND json_extract(pr.value,'$.source')!='stack-dismissed'))`;
      if (!candidates.length) return;
      const pr = yield* input.read;
      let match: AttemptRow | undefined;
      for (const row of candidates) {
        const bound = row.child === caller || row.created === input.number;
        // A lead can link several tasks' PRs. Identify each current source independently of its changing head.
        const carriesResult = (sha: string | null | undefined) =>
          row.result !== null && row.result === sha?.toLowerCase();
        const supervisedBranch = (branch: string) =>
          branch === row.branch || branch === row.published;
        const candidate = bound || supervisedBranch(pr.headBranch) || carriesResult(pr.headSha);
        if (pr.layers?.some((layer) => layer.number === row.created))
          return yield* blocked("A supervised PR cannot land in a stack.");
        const layers =
          pr.layers?.filter(
            (layer) =>
              (supervisedBranch(layer.headBranch) || carriesResult(layer.headSha)) &&
              layer.number !== input.number,
          ) ?? [];
        if (!candidate && !layers.length) continue;
        if (!row.cwd) return yield* blocked();
        // A changed origin cannot turn an already identified worker PR into an ordinary PR.
        const sourceOrigin = origin(row.cwd, true);
        const supervisedSource = (source: string, sha: string | null | undefined) =>
          key(source) === base || carriesResult(sha)
            ? Effect.succeed(true)
            : sourceOrigin.pipe(Effect.map(({ id }) => id === key(source)));
        for (const layer of layers) {
          if (!pr.layerSource) return yield* blocked();
          const source = yield* pr.layerSource(layer.number);
          if (!source || (yield* supervisedSource(source, layer.headSha)))
            return yield* blocked("A supervised PR cannot land in a stack.");
        }
        if (!candidate) continue;
        const source = pr.headRepositoryNameWithOwner;
        if (!source) return yield* blocked("The host did not identify the pull request source.");
        if (key(source) !== base) {
          if (bound || (yield* supervisedSource(source, pr.headSha)))
            return yield* blocked(
              "TeamLead cannot merge a fork PR or use split remotes. Use one worker origin for source and destination.",
            );
          continue;
        }
        if (match && match.child !== row.child)
          return yield* blocked("Ambiguous TeamLead attempts.");
        match = row;
      }
      if (!match) return;
      if (input.unattended || !pr.headSha)
        return yield* blocked(
          "TeamLead requires an immediate single-PR merge with a verifiable head.",
        );
      // A host that cannot tie this merge to the reviewed head never merges a TeamLead result.
      if (input.unpinned) return yield* blocked(input.unpinned);
      const { session, target, standing } = yield* authorized(match);
      if (standing && (!pr.passing || !pr.confirmPassing || (caller && caller !== match.lead)))
        return yield* blocked(
          "All pull request checks must be present and passing before a standing merge.",
        );
      if (target.operation !== "merge")
        return yield* blocked("A separate merge authorization is required.");
      if (
        target.repositoryId !== base ||
        target.destinationRef !== "refs/heads/" + pr.baseBranch ||
        target.result.resultSha !== pr.headSha
      )
        return yield* invalidate(session, target, "Pull request target or head changed.");
      const { sourceBranch } = yield* standing
        ? inspect(session.scope, target).pipe(Effect.flatMap(({ confirm }) => confirm))
        : verify(session.scope, target);
      if (sourceBranch !== pr.headBranch)
        return yield* invalidate(
          session,
          target,
          "Merge a pull request from branch " + sourceBranch + ".",
        );
      const member = session.tasks.find((t) => t.taskId === target.result.taskId)!;
      const consent = yield* landingConsent(sql, session, member).pipe(boundary);
      const proof = localProof(member);
      const hold = localCheckHold(target, proof.localChecks);
      if (hold) return yield* blocked(hold);
      if (target.pullNumber && target.pullNumber !== input.number)
        return yield* blocked("Pull request number changed.");
      const sha = target.result.resultSha;
      const pull = `pull request #${input.number}`;
      // A direct approval also needs a fresh host read. Older approvals pin the source and base
      // but have no PR number until the host resolves the operation.
      const confirmExplicit = pr.recheck?.pipe(
        Effect.map((now) => {
          const source =
            now.headRepositoryNameWithOwner ?? (now.sourceIsRepository ? input.repository : null);
          if (!source || now.number !== input.number) return false;
          return mergeEvidenceStillMatches(
            consent ?? {
              exact: true,
              revision: session.revision,
              deferCi: false,
              bindings: [{ target, sourceBranch, pullNumber: input.number }],
            },
            {
              target,
              sourceBranch,
              destinationTipSha: target.destinationTipSha,
              pull: { ...now, sourceRepositoryId: key(source) },
              ...proof,
            },
          );
        }),
      );
      // A landing only when the host shows the pull request merged with the reviewed head.
      const land = yield* remoteLanding(
        session,
        target,
        {
          claimed: `TeamLead is merging ${pull}.`,
          landed: `The host merged ${pull} with head ${sha}.`,
          submitted: `The host accepted the merge of ${pull} with head ${sha} and finishes it later, so TeamLead records it as submitted, not landed. Check the pull request before you continue.`,
          unconfirmed: (detail) =>
            `The host replied to the merge of ${pull} but did not show it merged with head ${sha}: ${detail} Check the pull request, then check the target again.`,
          failed: (detail) =>
            `The host did not merge ${pull}: ${detail} Check the pull request, then check the target again.`,
          stopped: `TeamLead stopped while it merged ${pull}, so it does not know whether the host merged it. Check the pull request, then check the target again.`,
        },
        Effect.void,
        standing
          ? pr.confirmPassing
          : (confirmExplicit ??
              (consent ? confirmMerge(session.scope, consent).pipe(Effect.as(true)) : undefined)),
        consent,
      );
      return { sha, land };
    }, boundary);
  return TeamleadLanding.of({
    publicationTip,
    backup,
    needsConfirmation,
    preparePublication,
    confirmMerge,
    request,
    prepareLanding,
    resolveLandings,
    verify: Effect.fn("TeamleadLanding.verify")((scope, target, authorizeAtRevision) =>
      (authorizeAtRevision === undefined
        ? verify(scope, target)
        : inspect(scope, target, authorizeAtRevision).pipe(Effect.flatMap(({ confirm }) => confirm))
      ).pipe(Effect.asVoid),
    ),
    inspect: Effect.fn("TeamleadLanding.inspectForDecision")((scope, target, authorizeAtRevision) =>
      inspect(scope, target, authorizeAtRevision).pipe(
        Effect.map(({ confirm }) => ({ confirm: Effect.asVoid(confirm) })),
      ),
    ),
    push,
    merge,
    observe,
  });
});
export const layer = Layer.effect(TeamleadLanding, make).pipe(
  Layer.provide(Store.layer),
  Layer.provide(DependencyInputs.layer),
);
