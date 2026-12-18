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
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { GitVcsDriver, ObjectsAsStored } from "../vcs/GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "../vcs/VcsProcess.ts";
import { accepted as isAccepted, requiredBy } from "./TeamleadProjection.ts";
import * as Store from "./TeamleadProjectionStore.ts";
import * as DependencyInputs from "./TeamleadDependencyInputs.ts";
import { checkoutMismatch } from "./TeamleadCheckout.ts";
import type { MergeGuard, PushGuard } from "./TeamleadLandingHooks.ts";

type Target = TeamleadLandingTarget;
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
     * Lands an authorized local merge or cherry-pick itself and returns the destination's new tip.
     * It builds the new tip, takes the final observation, then moves the destination from the
     * authorized tip to it, or fails with nothing changed. A clean checkout that has the destination
     * checked out moves with it; local changes there are never overwritten.
     */
    readonly land: (
      scope: TeamleadScope,
      target: Target,
    ) => Effect.Effect<TeamleadSha, TeamleadError>;
    readonly push: (caller?: ThreadId) => PushGuard;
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
const boundary = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((e) => (isTeamleadError(e) ? e : blocked())));

const make = Effect.gen(function* () {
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
  // A worker shows a result while its latest run completed and nothing else runs or waits there.
  const lastRun = sql`JOIN orchestration_v2_projection_runs last ON last.thread_id=t.thread_id
        AND last.ordinal=(SELECT max(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id=t.thread_id)`;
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
          JOIN orchestration_v2_projection_runs last ON last.thread_id=t.thread_id
            AND last.ordinal=(SELECT max(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id=t.thread_id)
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
      destination = Effect.gen(function* () {
        const advertised = yield* git.execute({
          operation: "TeamleadLanding.destination",
          cwd,
          args: ["ls-remote", "--exit-code", "--refs", "--", url, target.destinationRef],
          allowNonZeroExit: true,
        });
        if (advertised.stdoutTruncated || (advertised.exitCode !== 0 && advertised.exitCode !== 2))
          return yield* blocked("Cannot read the destination. Check access to origin and retry.");
        if ((yield* readUrl) !== url) return changedRepository;
        if (advertised.exitCode === 2 && advertised.stdout === "") return tipIssue(null);
        const [sha, ref, ...extra] = advertised.stdout.replace(/\r?\n$/u, "").split("\t");
        if (
          advertised.exitCode !== 0 ||
          !isSha(sha) ||
          ref !== target.destinationRef ||
          extra.length
        )
          return yield* blocked("Cannot verify the advertised destination ref. Retry the check.");
        return tipIssue(sha);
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

  const record = Effect.fn("TeamleadLanding.record")(function* (
    input: TeamleadCommand,
    actor: TeamleadActor,
    target: Target,
    reason: string | null,
  ) {
    const previous = yield* store.getReceipt(input, actor);
    if (previous) return previous;
    const receipt = yield* store.commitCommand(input, actor);
    const check: TeamleadLandingCheck = {
      target,
      status: reason ? "stale" : "ready",
      ...(reason ? { reason } : {}),
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* store.recordLandingCheck(input.scope, receipt.revision, check);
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
    const outcome = yield* final;
    return yield* record(input, actor, target, typeof outcome === "string" ? outcome : null);
  }, boundary);

  const inspect = Effect.fn("TeamleadLanding.inspect")(function* (
    scope: TeamleadScope,
    target: Target,
    authorizeAtRevision?: number,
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
    const final = yield* inspectTarget(scope, yield* plan(scope, session), target);
    const confirm = Effect.gen(function* () {
      const outcome = yield* final;
      if (typeof outcome === "string") return yield* invalidate(session, target, outcome);
      if ((yield* current(scope, target)).session.revision !== session.revision)
        return yield* blocked("TeamLead changed during verification. Check again.");
      return outcome;
    }).pipe(boundary);
    return { confirm };
  }, boundary);
  const verify = (scope: TeamleadScope, target: Target, authorizeAtRevision?: number) =>
    inspect(scope, target, authorizeAtRevision).pipe(Effect.flatMap(({ confirm }) => confirm));
  const land = Effect.fn("TeamleadLanding.land")(function* (scope: TeamleadScope, target: Target) {
    if (target.operation === "push" || !target.repositoryId.startsWith("local:"))
      return yield* blocked(
        "TeamLead lands only a local merge or cherry-pick itself. Use the push or pull request tool.",
      );
    const tip = target.destinationTipSha;
    const repository = target.repositoryId.slice("local:".length);
    const { session } = yield* current(scope, target);
    const attempt = yield* store.getAttempt(scope, target.result);
    const { confirm } = yield* inspect(scope, target);
    const landed = yield* dependencyInputs
      .landing({
        cwd: repository,
        taskId: target.result.taskId,
        operation: target.operation,
        tipSha: tip,
        resultSha: target.result.resultSha,
        baseSha: attempt?.baseSha ?? (yield* plan(scope, session)).baseSha,
      })
      .pipe(
        Effect.mapError((error) =>
          blocked(
            error._tag === "TeamleadDependencyInputRejected" && error.files?.length
              ? `${error.message} Conflicting files: ${error.files.join(", ")}.`
              : error.message,
          ),
        ),
      );
    yield* confirm;
    // A checkout that has the destination checked out moves with it, so it must be clean.
    const holder = (yield* run(repository, "worktree", "list", "--porcelain"))
      .split("\n\n")
      .map((entry) => entry.split("\n"))
      .find((lines) => lines.includes("branch " + target.destinationRef))
      ?.find((line) => line.startsWith("worktree "))
      ?.slice("worktree ".length);
    if (holder !== undefined) {
      const status = (yield* run(
        holder,
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=no",
        "--ignore-submodules=none",
      )).split("\n");
      if (!status.includes("# branch.oid " + tip) || status.some((line) => !line.startsWith("# ")))
        return yield* blocked(
          `The checkout at ${holder} has uncommitted changes to tracked files, so nothing was landed. Commit or stash them, then land again.`,
        );
    }
    const update = (cwd: string, args: ReadonlyArray<string>) =>
      git.execute({ operation: "TeamleadLanding.land", cwd, args, allowNonZeroExit: true });
    const moved = yield* update(repository, [
      "update-ref",
      "-m",
      `TeamLead landing of ${target.result.taskId}`,
      target.destinationRef,
      landed,
      tip,
    ]);
    if (moved.exitCode !== 0)
      return yield* invalidate(session, target, "Destination tip changed or disappeared.");
    if (holder !== undefined) {
      // A two-way read-tree refuses to overwrite a changed or untracked file. The ref then goes back.
      const checkedOut = yield* update(holder, [
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "read-tree",
        "-m",
        "-u",
        tip,
        landed,
      ]);
      if (checkedOut.exitCode !== 0) {
        yield* update(repository, [
          "update-ref",
          "-m",
          "TeamLead landing undone",
          target.destinationRef,
          tip,
          landed,
        ]);
        return yield* blocked(
          `The checkout at ${holder} has files the landing would overwrite, so nothing was landed. Commit or move them, then land again.`,
        );
      }
    }
    yield* markStale(session, target, `Landed as ${landed}.`);
    return landed;
  }, boundary);
  const authorized = Effect.fn("TeamleadLanding.authorized")(function* (row: AttemptRow) {
    const scope = { environmentId, leadThreadId: row.lead };
    const session = yield* store.getSession(scope);
    const task = session?.tasks.find((t) => t.currentAttempt?.attemptId === row.attempt);
    const target = task?.landingAuthorization;
    if (!session || !target || task?.currentAttempt?.child?.threadId !== row.child)
      return yield* blocked("No human landing authorization for this attempt.");
    return { session, target };
  });
  const push = (caller?: ThreadId): PushGuard =>
    Effect.fn("TeamleadLanding.push")(function* (cwd, remote, ref) {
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
      const { session, target } = yield* authorized(row);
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
      // Absence can recur after deletion. Claim the single creation attempt before handing Git its lease.
      if (target.destinationTipSha === null)
        yield* markStale(
          session,
          target,
          "First-push approval used. Check the branch before requesting another push.",
        );
      // A check or a consumed first-push approval alone does not prove that Git succeeded.
      const sha = target.result.resultSha;
      const onPushed = sql`INSERT INTO teamlead_publications
        (environment_id,lead_id,attempt_id,result_sha,repository_id,published_branch)
        VALUES (${environmentId},${row.lead},${row.attempt},${sha},${target.repositoryId},${ref.slice("refs/heads/".length)})
        ON CONFLICT DO UPDATE SET published_branch=excluded.published_branch`.pipe(
        Effect.asVoid,
        Effect.mapError(() =>
          blocked(
            "Push succeeded but TeamLead could not record the published branch. Check the remote ref before retrying.",
          ),
        ),
      );
      return { url, sha, tip: target.destinationTipSha, onPushed };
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
        if (pr.layers?.some((layer) => layer.number === row.created))
          return yield* blocked("A supervised PR cannot land in a stack.");
        // A lead can link several tasks' PRs. Identify each current source independently of its changing head.
        const carriesResult = (sha: string | null | undefined) =>
          row.result !== null && row.result === sha?.toLowerCase();
        const supervisedBranch = (branch: string) =>
          branch === row.branch || branch === row.published;
        const candidate = bound || supervisedBranch(pr.headBranch) || carriesResult(pr.headSha);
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
      const { session, target } = yield* authorized(match);
      if (target.operation !== "merge")
        return yield* blocked("A separate merge authorization is required.");
      if (
        target.repositoryId !== base ||
        target.destinationRef !== "refs/heads/" + pr.baseBranch ||
        target.result.resultSha !== pr.headSha
      )
        return yield* invalidate(session, target, "Pull request target or head changed.");
      const { sourceBranch } = yield* verify(session.scope, target);
      if (sourceBranch !== pr.headBranch)
        return yield* invalidate(
          session,
          target,
          "Merge a pull request from branch " + sourceBranch + ".",
        );
      return target.result.resultSha;
    }, boundary);
  return TeamleadLanding.of({
    request,
    land,
    verify: Effect.fn("TeamleadLanding.verify")((...args) => verify(...args).pipe(Effect.asVoid)),
    inspect: Effect.fn("TeamleadLanding.inspectForDecision")((...args) =>
      inspect(...args).pipe(Effect.map(({ confirm }) => ({ confirm: Effect.asVoid(confirm) }))),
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
