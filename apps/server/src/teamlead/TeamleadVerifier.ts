import {
  type CommandId,
  TeamleadError,
  type TeamleadTaskId,
  type TeamleadTask,
  type TeamleadScope,
  type TeamleadVerificationRun,
  TeamleadResultRef,
  type TeamleadLandingTarget,
  type TeamleadSession,
  type ProjectId,
} from "@t3tools/contracts";
import {
  userControlled,
  reviewChecksSatisfied,
  reviewGapsMapped,
} from "@t3tools/shared/teamleadProgress";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FiberSet from "effect/FiberSet";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SqlClient from "effect/sql/SqlClient";
import { ProcessRunner } from "../processRunner.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { GitManager } from "../git/GitManager.ts";
import { TeamleadLanding } from "../orchestration-v2/TeamleadLanding.ts";
import { beforePush } from "../orchestration-v2/TeamleadLandingHooks.ts";
import { TeamleadProjectionStore } from "../orchestration-v2/TeamleadProjectionStore.ts";
import { readEpochs } from "../orchestration-v2/TeamleadDeliveryFence.ts";
import { WorkerRuntime } from "../orchestration-v2/TeamleadExecution.ts";
import { canPublish } from "../orchestration-v2/TeamleadPermissions.ts";
import { verificationRequirements, verificationTarget } from "./TeamleadVerification.ts";

const hold = (message: string) => new TeamleadError({ code: "landing-blocked", message });

const busy = () => hold("Verification is already running for this task. Check teamlead_status.");

const encodeVerification = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ result: TeamleadResultRef, expectedRevision: Schema.Number }),
  ),
);

// Persist the retry link on dispatch so even a restart during recovery spends the one retry.
// A fresh explicit check request starts a new selection.
export function needsCheckReconciliation(task: TeamleadTask) {
  const last = task.verification?.run;
  return (
    !!task.review?.requiredChecks?.length &&
    (!last ||
      last.target.reviewRevision !== task.review.revision ||
      (last.status === "cancelled" && last.automaticRetryOf === undefined) ||
      last.status === "running" ||
      last.status === "pending" ||
      !!task.verification?.undispatched?.length)
  );
}

// A held write may have reached the host. Reconciliation cannot safely repeat it.
export function deliverySettled(task: TeamleadTask, session: TeamleadSession) {
  const outcome = task.deliveryOutcome;
  return (
    !!outcome &&
    Equal.equals(outcome.result, task.acceptedResult) &&
    (outcome.status === "pushed" ||
      outcome.status === "pr-opened" ||
      outcome.status === "already-present" ||
      (outcome.status !== "confirmation-required" &&
        outcome.status !== "access-held" &&
        outcome.status !== "push-deferred" &&
        outcome.status !== "check-pending" &&
        outcome.grantCommandId === session.permissions?.commandId))
  );
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* TeamleadProjectionStore;
  const landing = yield* TeamleadLanding;
  const workers = yield* WorkerRuntime;
  const runner = yield* ProcessRunner;
  const slots = yield* Semaphore.make(2);
  const checkEnv = Object.fromEntries(
    Object.entries(yield* HostProcess.Environment).filter(([key]) =>
      /^(?:PATH|HOME|USERPROFILE|SYSTEMROOT|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LOCALAPPDATA|APPDATA|LANG|LC_ALL)$/iu.test(
        key,
      ),
    ),
  );
  const git = yield* GitVcsDriver;
  const manager = Option.getOrUndefined(yield* Effect.serviceOption(GitManager));
  const digest = yield* Digest.Digest;
  const permitted = Effect.fn("TeamleadVerifier.permitted")(function* (
    scope: TeamleadScope,
    operation: "automatic-check" | "requested-check" | "delivery",
  ) {
    return (
      !!workers.canVerify &&
      !(yield* workers.leadStopped(scope)) &&
      (yield* workers.canVerify(scope, operation === "automatic-check"))
    );
  });
  const execute = Effect.fn("TeamleadVerifier.execute")(function* (
    id: string,
    cwd: string,
    base: string,
    sha: string,
  ) {
    const command =
      id === "git:diff"
        ? {
            command: "git",
            args: [
              "--no-replace-objects",
              "diff",
              "--no-ext-diff",
              "--no-textconv",
              "--check",
              base,
              sha,
            ],
          }
        : id === "node:test"
          ? { command: "node", args: ["--test", "--test-reporter=tap"] }
          : id === "check:changed"
            ? {
                command: "vp",
                args: ["run", "check:changed", base],
              }
            : undefined;
    if (!command) return "cancelled" as const;
    const output = yield* runner
      .run({
        ...command,
        cwd,
        timeout: "15 minutes",
        extendEnv: false,
        env: id === "check:changed" ? { ...checkEnv, CHECK_CHANGED_NO_CACHE: "1" } : checkEnv,
      })
      .pipe(Effect.option);
    if (Option.isNone(output) || output.value.timedOut || output.value.code === null)
      return "cancelled" as const;
    const { code, stdout, stdoutTruncated, stderrTruncated } = output.value;
    if (code !== 0 || stdoutTruncated || stderrTruncated) return "failed" as const;
    // Older project scripts can ignore CHECK_CHANGED_NO_CACHE.
    if (id === "check:changed" && /^\s*cache: hit\s*$/mu.test(stdout)) return "cancelled" as const;
    if (
      id === "node:test" &&
      !(
        /^# pass [1-9][0-9]*$/mu.test(stdout) &&
        /^# skipped 0$/mu.test(stdout) &&
        /^# todo 0$/mu.test(stdout)
      )
    )
      return "failed" as const;
    return "passed" as const;
  });
  const dependencies = Schema.Struct({ "vite-plus": Schema.optionalKey(Schema.String) });
  const manifest = Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        dependencies: Schema.optionalKey(dependencies),
        devDependencies: Schema.optionalKey(dependencies),
        scripts: Schema.optionalKey(
          Schema.Struct({ "check:changed": Schema.optionalKey(Schema.String) }),
        ),
      }),
    ),
  );
  const hasVitePlusCheck = Effect.fn("TeamleadVerifier.hasVitePlusCheck")(function* (
    cwd: string,
    sha: string,
  ) {
    const read = (args: string[]) =>
      git
        .execute({
          operation: "TeamleadVerifier.hasVitePlusCheck",
          cwd,
          args: ["--no-replace-objects", ...args],
        })
        .pipe(
          Effect.flatMap((r) =>
            r.stdoutTruncated
              ? Effect.fail(hold("Cannot inspect project checks."))
              : Effect.succeed(r.stdout),
          ),
        );
    if (!(yield* read(["ls-tree", "--name-only", sha, "--", "package.json"]))) return false;
    const pkg = yield* manifest(yield* read(["show", sha + ":package.json"]));
    return (
      pkg.scripts?.["check:changed"] !== undefined &&
      (pkg.devDependencies?.["vite-plus"] !== undefined ||
        pkg.dependencies?.["vite-plus"] !== undefined)
    );
  });
  const deliver = Effect.fn("TeamleadVerifier.deliver")(function* (
    session: TeamleadSession,
    taskId: TeamleadTaskId,
    cwd: string,
    projectId: ProjectId,
    observe: ReturnType<TeamleadLanding["Service"]["observe"]>,
    base: string,
    checkTarget: TeamleadVerificationRun["target"],
  ) {
    const { scope, permissions } = session;
    const task = session.tasks.find((t) => t.taskId === taskId);
    const grant = permissions?.publication;
    const result = task?.acceptedResult;
    const branch = task?.currentAttempt?.resultIdentity?.branch;
    if (
      !grant ||
      !result ||
      !branch ||
      !reviewChecksSatisfied(task) ||
      deliverySettled(task, session)
    )
      return;
    const spec = (yield* store.getPlan(session))?.tasks.find((t) => t.taskId === taskId);
    if (!spec?.delivery || spec.delivery === "local" || spec.cancelled) return;
    // A pre-write failure can be retried. Reuse only the delivery check for this exact
    // review and grant, and still repeat the live destination and checkout checks.
    const prior = task.deliveryOutcome;
    let passedChanged =
      prior?.status === "push-deferred" &&
      prior.grantCommandId === permissions.commandId &&
      Equal.equals(prior.passedChangedCheck, checkTarget);
    const record = (status: NonNullable<TeamleadTask["deliveryOutcome"]>["status"]) =>
      store.recordDelivery(scope, {
        result,
        status,
        grantCommandId: permissions.commandId,
        ...(passedChanged && status === "push-deferred" && { passedChangedCheck: checkTarget }),
      });
    const ref = "refs/heads/" + branch;
    const target: TeamleadLandingTarget = {
      result,
      operation: "push",
      repositoryId: grant.repositoryId,
      destinationRef: ref,
      destinationTipSha: null,
    };
    if (!canPublish(session, target)) return;
    if (!(yield* permitted(scope, "delivery"))) return yield* record("access-held");
    if (yield* landing.needsConfirmation(session, target))
      return yield* record("confirmation-required");
    const published =
      yield* sql`SELECT 1 FROM teamlead_publications WHERE environment_id=${scope.environmentId} AND lead_id=${scope.leadThreadId} AND attempt_id=${result.attemptId} AND result_sha=${result.resultSha} AND repository_id=${grant.repositoryId} AND published_branch=${branch} AND standing_grant=${permissions.commandId}`;
    let writing = false;
    const guard = landing.push(scope.leadThreadId, { grant: permissions.commandId });
    const guarded: typeof guard = Effect.fn("TeamleadVerifier.guard")(
      function* (dir, remote, destination, opening) {
        const current = yield* store
          .getSession(scope)
          .pipe(Effect.mapError(() => hold("Cannot read the current grant.")));
        if (
          !current ||
          current.permissions?.commandId !== permissions.commandId ||
          !canPublish(current, target) ||
          !(yield* permitted(scope, "delivery")) ||
          dir !== cwd ||
          destination !== ref ||
          remote !== "origin"
        )
          return yield* hold("Publication no longer authorized.");
        const pin = yield* guard(dir, remote, destination, opening);
        if (!opening && (!pin?.land || pin.sha !== result.resultSha))
          return yield* hold("No authorized branch write.");
        if (!pin?.land) return pin;
        const land = pin.land;
        return {
          ...pin,
          land: (write, confirmation) =>
            land(
              Effect.andThen(
                Effect.sync(() => {
                  writing = true;
                }),
                write,
              ),
              confirmation,
            ),
        } satisfies typeof pin;
      },
    );
    let alreadyPresent = false;
    if (!published.length) {
      const pushed = yield* Effect.gen(function* () {
        const tip = yield* landing.publicationTip(cwd, grant.repositoryId, ref);
        if (tip === result.resultSha) return "already-present" as const;
        const checked = { ...target, destinationTipSha: tip };
        if (
          task.landingCheck &&
          (task.standingLanding !== permissions.commandId ||
            task.landingCheck.landing ||
            task.landingCheck.status !== "ready" ||
            !Equal.equals(checked, task.landingAuthorization))
        )
          return yield* hold("Check the current branch and authorization.");
        if ((yield* observe)._tag !== "shown") return yield* hold("Reviewed result changed.");
        const evidence = task.verification;
        const ranChanged =
          evidence?.status === "verified" &&
          evidence.run.target.reviewRevision === task.review?.revision &&
          evidence.run.target.required?.some((check) => check.id === "check:changed");
        if (
          !passedChanged &&
          !ranChanged &&
          (spec.requiredChecks?.includes("check:changed") ||
            (yield* hasVitePlusCheck(cwd, result.resultSha)))
        ) {
          if (!(yield* permitted(scope, "delivery"))) return yield* hold("Publication stopped.");
          if ((yield* execute("check:changed", cwd, base, result.resultSha)) !== "passed")
            return "check-held" as const;
          if (!(yield* permitted(scope, "delivery")) || (yield* observe)._tag !== "shown")
            return yield* hold("Reviewed result changed during the project check.");
          passedChanged = true;
        }
        if (!task.landingCheck) yield* landing.preparePublication(session, checked);
        yield* git
          .pushCurrentBranch(cwd, branch, { remoteName: "origin", expectedBranch: branch })
          .pipe(Effect.provideService(beforePush, guarded));
        return "pushed" as const;
      }).pipe(Effect.result);
      if (pushed._tag === "Failure") {
        const tip = yield* landing.publicationTip(cwd, grant.repositoryId, ref).pipe(Effect.option);
        if (Option.isNone(tip) || tip.value !== result.resultSha)
          return yield* record(writing ? "push-held" : "push-deferred");
        alreadyPresent = true;
      } else if (pushed.success === "check-held") return yield* record("check-held");
      else alreadyPresent = pushed.success === "already-present";
    }
    if (spec.delivery === "branch")
      return yield* record(alreadyPresent ? "already-present" : "pushed");
    if (!manager) return yield* record("pr-held");
    const baseBranch = grant.mergeRef.slice(11);
    const opened = yield* guarded(cwd, "origin", ref, {
      base: baseBranch,
      crossRepository: false,
    }).pipe(
      Effect.andThen(
        manager.createPullRequest({
          cwd,
          projectId,
          headBranch: branch,
          baseBranch,
          title: spec.title,
          body: "Reviewed result " + result.resultSha,
        }),
      ),
      Effect.provideService(beforePush, guarded),
      Effect.result,
    );
    yield* record(
      opened._tag === "Success" &&
        opened.success.baseBranch === baseBranch &&
        opened.success.headBranch === branch
        ? "pr-opened"
        : "pr-held",
    );
  });
  const jobs = yield* FiberSet.make();
  type Request = { result: TeamleadResultRef; expectedRevision: number; commandId: CommandId };
  type Receipt = Deferred.Deferred<number | undefined, TeamleadError>;
  const active = new Map<
    string,
    { request: Request | undefined; receipt: Receipt; rerun: boolean }
  >();
  const key = (scope: TeamleadScope, taskId: TeamleadTaskId) =>
    JSON.stringify([scope.leadThreadId, taskId]);
  const cancel = Effect.fn("TeamleadVerifier.cancel")(
    function* (run: TeamleadVerificationRun) {
      const { scope, result } = run.target;
      const current = yield* store.getSession(scope);
      const live = current?.tasks.find((t) => t.taskId === result.taskId)?.verification?.run;
      if (
        current &&
        live?.sequence === run.sequence &&
        (live.status === "running" || live.status === "pending")
      )
        yield* store.recordVerification(
          { ...run, status: "cancelled", covered: [] },
          current.revision,
        );
    },
    sql.withTransaction,
    Effect.tapError(Effect.logWarning),
    (effect) => Effect.ignore(effect),
  );
  const run = Effect.fn("TeamleadVerifier.run")(
    function* (
      scope: TeamleadScope,
      taskId: TeamleadTaskId,
      receiptReady: Receipt,
      request?: Request,
    ) {
      const encoded = request ? yield* encodeVerification(request) : null;
      if (request) {
        const [receipt] = yield* sql<{
          revision: number;
          request_json: string;
        }>`SELECT revision,request_json FROM teamlead_receipts WHERE environment_id=${scope.environmentId} AND lead_id=${scope.leadThreadId} AND command_id=${request.commandId}
          UNION ALL SELECT revision,request_json FROM teamlead_history WHERE environment_id=${scope.environmentId} AND lead_id=${scope.leadThreadId} AND command_id=${request.commandId}`;
        if (receipt) {
          if (receipt.request_json !== encoded)
            return yield* new TeamleadError({
              code: "command-conflict",
              message: "Command id already belongs to another request.",
            });
          return receipt.revision;
        }
      }
      const session = yield* store.getSession(scope);
      if (request && session && session.revision !== request.expectedRevision)
        return yield* new TeamleadError({
          code: "stale-revision",
          message: "Refresh the TeamLead plan.",
          currentRevision: session.revision,
        });
      const task = session?.tasks.find((t) => t.taskId === taskId);
      const review = task?.review;
      const ids = review?.requiredChecks ?? [];
      const held = task?.deliveryOutcome;
      const retryCheck =
        request &&
        held?.status === "check-held" &&
        session?.permissions?.commandId === held.grantCommandId &&
        Equal.equals(held.result, request.result) &&
        Equal.equals(held.result, task?.acceptedResult);
      const worker = task?.currentAttempt;
      const reviewer = task?.reviewGate?.reviewer;
      if (
        !session?.startApproval ||
        session.halted ||
        !task ||
        !reviewGapsMapped(task, ids) ||
        userControlled(task) ||
        (!ids.length && ((request && !retryCheck) || !reviewChecksSatisfied(task))) ||
        !worker?.child ||
        !reviewer?.child ||
        !reviewer.resultIdentity ||
        !worker.resultIdentity ||
        !review ||
        review.verdict !== "approved"
      )
        return;
      const last = task.verification?.run;
      const same = last?.target.reviewRevision === review.revision && !!last;
      if (request && !Equal.equals(request.result, review.result))
        return yield* hold("The reviewed result changed. Check teamlead_status.");
      if (same && (last.status === "running" || last.status === "pending")) {
        if (request) return yield* busy();
        return;
      }
      const resume = (!request || retryCheck) && reviewChecksSatisfied(task);
      if (!request && !resume && !needsCheckReconciliation(task)) return;
      const permission = permitted(
        scope,
        resume ? "delivery" : request ? "requested-check" : "automatic-check",
      );
      // Automatic delivery reports missing execution authority after checking the
      // grant in deliver. Explicit retries still require permission before a receipt.
      if ((!resume || request) && !(yield* permission)) return;
      const plan = yield* store.getPlan(session);
      const spec = plan?.tasks.find((t) => t.taskId === taskId);
      if (!plan || !spec || spec.cancelled || !Equal.equals(ids, spec.requiredChecks ?? [])) return;
      const [row] = yield* sql<{ cwd: string; projectId: ProjectId; root: string }>`
     SELECT json_extract(t.payload_json,'$.worktreePath') AS cwd,t.project_id AS projectId,p.workspace_root AS root
     FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
     JOIN orchestration_v2_projection_threads l ON l.thread_id=${scope.leadThreadId} AND l.project_id=t.project_id
     WHERE t.thread_id=${worker.child.threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL`;
      if (!row?.cwd) return;
      const base = worker.actualBaseSha ?? plan.baseSha;
      const required = verificationRequirements(ids);
      const inputsDigest = Hex.encode(
        yield* digest.digest(
          Digest.sha256,
          new TextEncoder().encode(["v1", base, ...ids.toSorted()].join(":")),
        ),
      );
      const target = verificationTarget(task, {
        scope,
        repositoryId: row.projectId + ":" + row.root,
        required,
        inputsDigest,
        reviewInputsDigest: null,
      });
      if (!target) return;
      const observe = landing.observe(scope, plan, taskId, review.result, {
        branch: worker.resultIdentity.branch,
        reviewer: {
          threadId: reviewer.child.threadId,
          branch: reviewer.resultIdentity.branch,
          runId: reviewer.resultIdentity.runId,
          providerInstanceId: reviewer.providerInstanceId,
        },
      });
      const saveReceipt = (commandId: CommandId, revision: number) =>
        sql`INSERT INTO teamlead_receipts(environment_id,lead_id,command_id,request_json,revision)
            VALUES(${scope.environmentId},${scope.leadThreadId},${commandId},${encoded},${revision})`;
      if (resume) {
        if (same && !Equal.equals(target, last.target)) return;
        let current = session;
        if (retryCheck) {
          // This check belongs to delivery. Do not change the review's required set or its evidence.
          current = yield* sql.withTransaction(
            Effect.gen(function* () {
              const live = yield* store.getSession(scope);
              if (live?.revision !== request.expectedRevision)
                return yield* hold("Publication changed.");
              yield* store.recordDelivery(scope, { ...held, status: "check-pending" });
              yield* saveReceipt(request.commandId, live.revision + 1);
              return (yield* store.getSession(scope))!;
            }),
          );
          yield* Deferred.succeed(receiptReady, current.revision);
        }
        yield* deliver(current, taskId, row.cwd, row.projectId, observe, base, target);
        return retryCheck ? current.revision : undefined;
      }
      if ((yield* observe)._tag !== "shown") return;
      const outstanding = task.verification?.outstanding;
      const interrupted =
        !request && same && last.status === "cancelled" && last.automaticRetryOf === undefined
          ? last
          : undefined;
      const requested = required.filter((check) => {
        if (check.kind !== "check") return false;
        if (!same) return true;
        if (request) return !outstanding?.length || outstanding.includes(check.id);
        return (
          task.verification?.undispatched?.includes(check.id) ||
          interrupted?.requested.some((member) => member.id === check.id)
        );
      });
      if (!requested.length) return;
      const [epoch] = yield* readEpochs(sql, [scope.leadThreadId]);
      let before = session;
      // Each concrete member is a separate execution. A partial aggregate never supplies evidence.
      for (const check of requested) {
        if (
          !(yield* permission) ||
          before.halted ||
          !Equal.equals(before.permissions, session.permissions)
        )
          return;
        const member = before.tasks.find((t) => t.taskId === taskId);
        if (
          !member ||
          userControlled(member) ||
          member.review?.revision !== target.reviewRevision ||
          !Equal.equals(epoch, (yield* readEpochs(sql, [scope.leadThreadId]))[0]) ||
          (before !== session && (yield* observe)._tag !== "shown")
        )
          return;
        let dispatch: TeamleadVerificationRun = {
          ...(session.permissions && { grantCommandId: session.permissions.commandId }),
          ...(interrupted?.requested.some((member) => member.id === check.id) && {
            automaticRetryOf: interrupted.sequence,
          }),
          sequence: before.revision + 1,
          target,
          requested: [check],
          covered: [],
          status: "running",
        };
        let recorded = false;
        const latest = yield* Effect.gen(function* () {
          yield* sql.withTransaction(
            Effect.gen(function* () {
              // Parallel tasks can finish while observing the worktree. Only rebase an automatic
              // dispatch, or a later member of an already receipted selection, over unrelated work.
              if (!request || before !== session) {
                const live = yield* store.getSession(scope);
                if (
                  !live ||
                  live.halted ||
                  !Equal.equals(live.permissions, session.permissions) ||
                  !Equal.equals(
                    live.tasks.find((t) => t.taskId === taskId),
                    member,
                  ) ||
                  !Equal.equals(epoch, (yield* readEpochs(sql, [scope.leadThreadId]))[0])
                )
                  return yield* hold("Verification target changed.");
                dispatch = { ...dispatch, sequence: live.revision + 1 };
              }
              yield* store.recordVerification(dispatch, dispatch.sequence - 1);
              recorded = true;
              if (request && before === session)
                yield* saveReceipt(request.commandId, dispatch.sequence);
            }),
          );
          yield* Deferred.succeed(receiptReady, dispatch.sequence);
          const outcome = yield* execute(check.id, row.cwd, base, review.result.resultSha);
          const observed = yield* observe.pipe(
            Effect.map((o) => o._tag === "shown"),
            Effect.orElseSucceed(() => false),
          );
          const allowed = yield* permission;
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const live = yield* store.getSession(scope);
              const member = live?.tasks.find((t) => t.taskId === taskId);
              if (
                !live ||
                !member ||
                member.verification?.run.sequence !== dispatch.sequence ||
                member.verification.run.status !== "running" ||
                member.review?.revision !== target.reviewRevision
              )
                return;
              const valid =
                observed &&
                allowed &&
                !live.halted &&
                !userControlled(member) &&
                Equal.equals(live.permissions, session.permissions) &&
                Equal.equals(epoch, (yield* readEpochs(sql, [scope.leadThreadId]))[0]);
              yield* store.recordVerification(
                {
                  ...dispatch,
                  covered: valid && outcome === "passed" ? [{ id: check.id }] : [],
                  status: valid ? outcome : "cancelled",
                },
                live.revision,
              );
              if (!valid) return;
              if (outcome === "cancelled") return "cancelled" as const;
              return yield* store.getSession(scope);
            }),
          );
        }).pipe(Effect.onError(() => (recorded ? cancel(dispatch) : Effect.void)));
        if (!latest) return;
        if (latest === "cancelled") return dispatch.sequence;
        before = latest;
      }
      const after = yield* store.getSession(scope);
      if (after && after.permissions?.commandId === session.permissions?.commandId)
        yield* deliver(after, taskId, row.cwd, row.projectId, observe, base, target);
      return session.revision + 1;
    },
    Effect.mapError((e) =>
      e._tag === "TeamleadError" ? e : hold("Cannot verify the approved checks."),
    ),
  );
  // The server owns the check, even if the caller disconnects after dispatch.
  const schedule = Effect.fn("TeamleadVerifier.schedule")(function* (
    scope: TeamleadScope,
    taskId: TeamleadTaskId,
    settled: Effect.Effect<void, TeamleadError>,
    request?: Request,
  ) {
    const id = key(scope, taskId);
    const receipt = yield* Deferred.make<number | undefined, TeamleadError>();
    const existing = active.get(id);
    if (existing) {
      if (request && Equal.equals(request, existing.request))
        return yield* Deferred.await(existing.receipt);
      if (request) return yield* busy();
      existing.rerun = true;
      return;
    }
    const job = { request, receipt, rerun: false };
    active.set(id, job);
    yield* FiberSet.run(
      jobs,
      Effect.gen(function* () {
        let selection = request;
        while (true) {
          const exit = yield* slots
            .withPermit(run(scope, taskId, receipt, selection))
            .pipe(Effect.tapError(Effect.logWarning), Effect.exit);
          if (exit._tag === "Success" && exit.value)
            yield* settled.pipe(Effect.tapError(Effect.logWarning), Effect.ignore);
          // Release a rejected request before waking a caller that can immediately retry.
          if (!job.rerun) active.delete(id);
          yield* Deferred.done(receipt, exit);
          if (active.get(id) !== job) break;
          job.rerun = false;
          selection = undefined;
        }
      }).pipe(
        Effect.onError((cause) => {
          if (active.get(id) === job) active.delete(id);
          return Deferred.failCause(receipt, cause);
        }),
      ),
      { startImmediately: false },
    );
    if (request) return yield* Deferred.await(receipt);
  });
  const recover = Effect.fn("TeamleadVerifier.recover")(function* () {
    const rows = yield* sql<{
      leadThreadId: TeamleadScope["leadThreadId"];
    }>`SELECT DISTINCT lead_id AS leadThreadId FROM teamlead_sessions,json_each(state_json,'$.tasks') task WHERE environment_id=${workers.environmentId}
      AND json_extract(task.value,'$.review.verdict')='approved' AND (json_extract(task.value,'$.review.requiredChecks') IS NOT NULL OR json_extract(task.value,'$.review.delivery') IN ('branch','pull-request'))`;
    const scopes = rows.map(({ leadThreadId }) => ({
      environmentId: workers.environmentId,
      leadThreadId,
    }));
    for (const scope of scopes) {
      const current = yield* store.getSession(scope);
      for (const task of current?.tasks ?? []) {
        const run = task.verification?.run;
        if (
          run &&
          !active.has(key(scope, task.taskId)) &&
          (run.status === "running" || run.status === "pending")
        )
          yield* cancel(run);
      }
    }
    return scopes;
  });
  const runningBackups = new Map<string, boolean>();
  const backup = Effect.fn("TeamleadVerifier.backup")(function* (
    scope: TeamleadScope,
    taskId: TeamleadTaskId,
  ) {
    const key = [scope.environmentId, scope.leadThreadId, taskId].join("\0");
    if (runningBackups.has(key)) {
      runningBackups.set(key, true);
      return;
    }
    runningBackups.set(key, false);
    const check = Effect.fn("TeamleadVerifier.backupCheck")(
      function* (cwd: string, base: string, sha: string) {
        if (!(yield* hasVitePlusCheck(cwd, sha))) return true;
        return (
          (yield* execute("check:changed", cwd, base, sha)) === "passed" &&
          !(yield* git.execute({
            operation: "TeamleadVerifier.backup",
            cwd,
            args: ["status", "--porcelain"],
          })).stdout
        );
      },
      Effect.orElseSucceed(() => false),
    );
    yield* FiberSet.run(
      jobs,
      Effect.gen(function* () {
        do {
          runningBackups.set(key, false);
          yield* landing
            .backup(
              scope,
              taskId,
              check,
              permitted(scope, "delivery").pipe(Effect.orElseSucceed(() => false)),
            )
            .pipe(Effect.ignore);
        } while (runningBackups.get(key));
      }).pipe(Effect.ensuring(Effect.sync(() => runningBackups.delete(key)))),
    );
  });
  return { backup, schedule, recover, drain: FiberSet.awaitEmpty(jobs) };
});
