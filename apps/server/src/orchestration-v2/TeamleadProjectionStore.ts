import {
  type EnvironmentId,
  MessageId,
  type RunId,
  TEAMLEAD_HISTORY_MAX_BYTES,
  TeamleadActor,
  TeamleadAttempt,
  type TeamleadAttemptRef,
  TeamleadCommand,
  TeamleadError,
  TeamleadHistoryEntry,
  TeamleadHistoryInput,
  type TeamleadHistoryPage,
  type TeamleadInputConflict,
  TeamleadLandingCheck,
  TeamleadStoredPlan,
  type TeamleadPlanInput,
  type TeamleadReceipt,
  type TeamleadScope,
  TeamleadSession,
  type TeamleadReviewGate,
  type TeamleadTaskId,
  type TeamleadUpdate,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  failed,
  type TeamleadLeadDecision,
  type TeamleadProgress,
  teamleadProgress,
} from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import {
  active,
  applyEdits,
  launchConfirmed,
  projectAttempt,
  projectCheck,
  projectGate,
  projectCommand,
  projectHold,
  settleInputs,
} from "./TeamleadProjection.ts";

const SessionJson = Schema.fromJsonString(TeamleadSession);
const PlanJson = Schema.fromJsonString(TeamleadStoredPlan);
const AttemptJson = Schema.fromJsonString(TeamleadAttempt);
const EntryJson = Schema.fromJsonString(TeamleadHistoryEntry);
const RequestJson = Schema.fromJsonString(
  Schema.Struct({ command: TeamleadCommand, actor: TeamleadActor }),
);
const isTeamleadError = Schema.is(TeamleadError);
const decodeAttempt = Schema.decodeEffect(AttemptJson);
const decodeEntry = Schema.decodeEffect(EntryJson);
const decodePlan = Schema.decodeEffect(PlanJson);
const decodeSession = Schema.decodeEffect(SessionJson);
const decodeTeamleadHistoryInput = Schema.decodeEffect(TeamleadHistoryInput);
const encodeAttempt = Schema.encodeEffect(AttemptJson);
const encodeEntry = Schema.encodeEffect(EntryJson);
const encodePlan = Schema.encodeEffect(PlanJson);
const encodeRequest = Schema.encodeEffect(RequestJson);
const encodeSession = Schema.encodeEffect(SessionJson);

type Read<A> = Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>;

export const wakePrefix = "message:teamlead-wake:";
export const wakeMessageId = (leadThreadId: ThreadId, wakeId: string) =>
  MessageId.make(`${wakePrefix}${leadThreadId}:${wakeId}`);

/**
 * A wake message and where its run stands. `accepted` means the lead's provider took the prompt:
 * a provider turn of one of its attempts exists, or the run completed. A start time is no proof,
 * because the server writes it before calling the provider.
 */
export interface LeadWake {
  readonly id: string;
  readonly text: string;
  readonly retired: boolean;
  readonly open: number;
  readonly withdrawn: number;
  readonly run: "unsent" | "queued" | "inflight" | "accepted" | "cancelled" | "ended";
}

export interface LeadWakes {
  readonly wakes: readonly LeadWake[];
  /** The lead's queue is held, or its last run was cut or failed and nothing was released since. */
  readonly parked: boolean;
  /** Nothing else will start a queued wake that is ready now. */
  readonly idle: boolean;
  /** Some decision is still owed to the lead. */
  readonly owed: boolean;
}

/**
 * Startup recovery reconciles a session when the server has a step to take or follow, or the
 * lead has a decision, because no active attempt row surfaces either. Stored as `launchable`.
 */
const launchable = (progress: TeamleadProgress) =>
  progress.serverStep || progress.decisions.some((d) => d.kind !== "question");
type Write<A> = Effect.Effect<A, SqlError.SqlError | Schema.SchemaError | TeamleadError>;
type AttemptWrite = (
  scope: TeamleadScope,
  expectedRevision: number,
  attempt: TeamleadAttempt,
) => Write<number>;

export class TeamleadProjectionStore extends Context.Service<
  TeamleadProjectionStore,
  {
    readonly subscribe: (
      scope: TeamleadScope,
    ) => Stream.Stream<TeamleadUpdate, SqlError.SqlError | Schema.SchemaError>;
    readonly getSession: (scope: TeamleadScope) => Read<TeamleadSession | null>;
    readonly getPlan: (input: TeamleadPlanInput) => Read<TeamleadStoredPlan | null>;
    readonly latestVersion: (scope: TeamleadScope) => Read<number>;
    readonly getAttempt: (
      scope: TeamleadScope,
      ref: TeamleadAttemptRef,
    ) => Read<TeamleadAttempt | null>;
    readonly listLaunchable: (environmentId: EnvironmentId) => Read<readonly TeamleadScope[]>;
    readonly listActive: (
      environmentId: EnvironmentId,
    ) => Read<
      ReadonlyArray<{ scope: TeamleadScope; attempt: TeamleadAttempt; cancelRequested: boolean }>
    >;
    readonly history: (input: TeamleadHistoryInput) => Read<TeamleadHistoryPage>;
    readonly getReceipt: (
      command: TeamleadCommand,
      actor: TeamleadActor,
    ) => Write<TeamleadReceipt | null>;
    readonly commitCommand: (
      command: TeamleadCommand,
      actor: TeamleadActor,
    ) => Write<TeamleadReceipt>;
    readonly recordGate: (
      scope: TeamleadScope,
      expectedRevision: number,
      taskId: TeamleadTaskId,
      gate: TeamleadReviewGate,
    ) => Write<number>;
    readonly reserveLaunch: AttemptWrite;
    readonly recordAttempt: AttemptWrite;
    readonly supersede: (scope: TeamleadScope, successor: TeamleadAttempt) => Write<void>;
    /** Holds a dependent at the inputs it was prepared from, if they are still its inputs. */
    readonly holdTask: (
      scope: TeamleadScope,
      taskId: TeamleadTaskId,
      conflict: TeamleadInputConflict,
    ) => Write<number>;
    readonly recordLandingCheck: (
      scope: TeamleadScope,
      requestRevision: number,
      check: TeamleadLandingCheck,
    ) => Write<number>;
    /**
     * Brings the lead's owed decisions in step with a session saved before they were kept.
     * Every save keeps them in step in its own transaction.
     */
    readonly syncWakes: (scope: TeamleadScope) => Write<void>;
    readonly leadWakes: (scope: TeamleadScope) => Read<LeadWakes>;
    /**
     * Retires the given wakes and claims, as wake `id`, every owed decision that no live wake
     * claims, with the text built from exactly those decisions as one revision has them.
     */
    readonly claimWake: (
      scope: TeamleadScope,
      id: string,
      retire: readonly string[],
      text: (decisions: readonly TeamleadLeadDecision[]) => string,
    ) => Write<{ readonly id: string; readonly text: string } | undefined>;
    /** Stops a wake from starting. Its run is cancelled next. */
    readonly retireWake: (scope: TeamleadScope, id: string) => Read<void>;
    /**
     * The wake's run is over. `accepted`: everything it named reached the lead. `removed`: a person
     * removed it, which counts as told. `owed`: its decisions go out again in a later wake.
     */
    readonly endWake: (
      scope: TeamleadScope,
      id: string,
      outcome: "accepted" | "removed" | "owed",
    ) => Write<void>;
    readonly listWaking: (environmentId: EnvironmentId) => Read<readonly TeamleadScope[]>;
  }
>()("t3/orchestration-v2/TeamleadProjectionStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const owned = (scope: TeamleadScope) =>
    sql`environment_id = ${scope.environmentId} AND lead_id = ${scope.leadThreadId}`;

  const load = Effect.fn("TeamleadProjectionStore.load")(function* (scope: TeamleadScope) {
    const [row] = yield* sql<{
      state_json: string;
    }>`SELECT state_json FROM teamlead_sessions WHERE ${owned(scope)}`;
    if (!row) return null;
    const state = yield* decodeSession(row.state_json);
    const rows = yield* sql<{ attempt_json: string }>`SELECT attempt_json FROM teamlead_attempts
      WHERE ${owned(scope)} AND is_current = 1`;
    const attempts = new Map<string, TeamleadAttempt>();
    for (const row of rows) {
      const attempt = yield* decodeAttempt(row.attempt_json);
      attempts.set(attempt.taskId, attempt);
    }
    return {
      ...state,
      tasks: state.tasks.map((task) => ({
        ...task,
        currentAttempt: attempts.get(task.taskId) ?? null,
      })),
    };
  });
  const getSession = Effect.fn("TeamleadProjectionStore.getSession")(function* (
    scope: TeamleadScope,
  ) {
    return yield* sql.withTransaction(load(scope)).pipe(NodeSqliteClient.readOnly);
  });

  const watchers = new Map<string, Set<Queue.Queue<void>>>();
  const key = (scope: TeamleadScope) => JSON.stringify([scope.environmentId, scope.leadThreadId]);
  const subscribe = (scope: TeamleadScope) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = key(scope);
        const wake = yield* Queue.sliding<void>(1);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const group = watchers.get(id) ?? new Set<Queue.Queue<void>>();
            watchers.set(id, group);
            group.add(wake);
            return group;
          }),
          (group) =>
            Effect.sync(() => {
              group.delete(wake);
              if (!group.size) watchers.delete(id);
            }),
        );
        // Both reads queue on the writer behind any enclosing transaction, including a
        // save before registration. A wake is only a hint and can precede rollback.
        const session = yield* sql.withTransaction(load(scope));
        let last = session?.revision ?? 0;
        return Stream.succeed<TeamleadUpdate>({ _tag: "snapshot", scope, session }).pipe(
          Stream.concat(
            Stream.fromQueue(wake).pipe(
              Stream.mapEffect(
                () =>
                  sql<{
                    revision: number;
                  }>`SELECT revision FROM teamlead_sessions WHERE ${owned(scope)}`,
              ),
              Stream.map((rows) => rows[0]?.revision ?? 0),
              Stream.filter((revision) => revision > last),
              Stream.map((revision): TeamleadUpdate => {
                last = revision;
                return { _tag: "changed", scope, revision };
              }),
            ),
          ),
        );
      }),
    );

  const getPlan = Effect.fn("TeamleadProjectionStore.getPlan")(function* ({
    scope,
    planVersion,
  }: TeamleadPlanInput) {
    const [row] = yield* sql<{
      plan_json: string;
    }>`SELECT plan_json FROM teamlead_plans WHERE ${owned(scope)} AND version = ${planVersion}`;
    return row ? yield* decodePlan(row.plan_json) : null;
  });

  const latestVersion = Effect.fn("TeamleadProjectionStore.latestVersion")(function* (
    scope: TeamleadScope,
  ) {
    const [row] = yield* sql<{ latest: number }>`SELECT coalesce(max(version),0) AS latest
      FROM teamlead_plans WHERE ${owned(scope)}`;
    return row!.latest;
  });

  const getAttempt = Effect.fn("TeamleadProjectionStore.getAttempt")(function* (
    scope: TeamleadScope,
    ref: TeamleadAttemptRef,
  ) {
    const [row] = yield* sql<{ attempt_json: string }>`SELECT attempt_json FROM teamlead_attempts
      WHERE ${owned(scope)} AND plan_version = ${ref.planVersion} AND task_id = ${ref.taskId} AND attempt_id = ${ref.attemptId}`;
    return row ? yield* decodeAttempt(row.attempt_json) : null;
  });

  const listLaunchable = Effect.fn("TeamleadProjectionStore.listLaunchable")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{ lead_id: TeamleadScope["leadThreadId"] }>`
      SELECT lead_id FROM teamlead_sessions WHERE environment_id = ${environmentId} AND launchable = 1`;
    const scopes: TeamleadScope[] = [];
    for (const { lead_id: leadThreadId } of rows) {
      const scope = { environmentId, leadThreadId };
      const session = yield* getSession(scope);
      const plan = session && (yield* getPlan(session));
      if (!session || !plan) continue;
      if (launchable(teamleadProgress(session, plan))) scopes.push(scope);
      // Older servers indexed settled gates as launchable. Repair each stale entry
      // once without refreshing its checkouts or racing a new revision.
      else
        yield* sql`UPDATE teamlead_sessions SET launchable=0 WHERE ${owned(scope)} AND revision=${session.revision}`;
    }
    return scopes;
  });

  const listActive = Effect.fn("TeamleadProjectionStore.listActive")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{
      lead_id: TeamleadScope["leadThreadId"];
      attempt_json: string;
      cancel_requested: number;
    }>`
      SELECT lead_id,attempt_json,cancel_requested FROM teamlead_attempts WHERE environment_id = ${environmentId} AND active = 1 AND is_current = 1`;
    return yield* Effect.forEach(
      rows,
      Effect.fnUntraced(function* (row) {
        return {
          scope: { environmentId, leadThreadId: row.lead_id },
          attempt: yield* decodeAttempt(row.attempt_json),
          cancelRequested: row.cancel_requested === 1,
        };
      }),
    );
  });

  const history = Effect.fn("TeamleadProjectionStore.history")(function* (
    input: TeamleadHistoryInput,
  ) {
    const { scope, limit, beforeRevision } = yield* decodeTeamleadHistoryInput(input);
    const sizes = yield* sql<{ revision: number; entry_bytes: number }>`
      SELECT revision,entry_bytes FROM teamlead_history WHERE ${owned(scope)}
      AND revision < ${beforeRevision ?? Number.MAX_SAFE_INTEGER} ORDER BY revision DESC LIMIT ${limit + 1}`;
    let bytes = 2;
    let count = 0;
    for (const row of sizes) {
      bytes += row.entry_bytes + (count ? 1 : 0);
      if (count === limit || (count > 0 && bytes > TEAMLEAD_HISTORY_MAX_BYTES)) break;
      count++;
    }
    const newest = sizes[0];
    const oldest = sizes[count - 1];
    if (!newest || !oldest) return { scope, entries: [], nextBeforeRevision: null };
    const rows = yield* sql<{
      entry_json: string;
    }>`SELECT entry_json FROM teamlead_history WHERE ${owned(scope)}
      AND revision BETWEEN ${oldest.revision} AND ${newest.revision} ORDER BY revision DESC`;
    const entries = yield* Effect.forEach(rows, (row) => decodeEntry(row.entry_json));
    return { scope, entries, nextBeforeRevision: count < sizes.length ? oldest.revision : null };
  });

  const getReceipt = Effect.fn("TeamleadProjectionStore.getReceipt")(function* (
    command: TeamleadCommand,
    actor: TeamleadActor,
  ) {
    const { scope, commandId } = command;
    const [row] = yield* sql<{ revision: number; request_json: string }>`
      SELECT revision,request_json FROM teamlead_history WHERE ${owned(scope)} AND command_id = ${commandId}`;
    if (!row) return null;
    if (row.request_json !== (yield* encodeRequest({ command, actor }))) {
      return yield* new TeamleadError({
        code: "command-conflict",
        message: "Command id already belongs to another request.",
      });
    }
    return { scope, commandId, revision: row.revision };
  });

  const current = Effect.fn("TeamleadProjectionStore.current")(function* (
    scope: TeamleadScope,
    expectedRevision: number,
  ) {
    const session = yield* load(scope);
    const currentRevision = session?.revision ?? 0;
    if (currentRevision !== expectedRevision)
      return yield* new TeamleadError({
        code: "stale-revision",
        message: "Session revision changed.",
        currentRevision,
      });
    return session;
  });
  const requirePlan = Effect.fn("TeamleadProjectionStore.requirePlan")(function* (
    session: TeamleadPlanInput | null,
  ) {
    const plan = session && (yield* getPlan(session));
    if (!plan)
      return yield* new TeamleadError({
        code: "not-found",
        message: "No current plan for this lead.",
      });
    return plan;
  });

  // Owed lead decisions change in the same transaction as the session, so a wake the orchestrator
  // is about to start is checked against the decisions as they stand (see getTeamleadControl).
  const keepWakes = Effect.fn("TeamleadProjectionStore.keepWakes")(function* (
    scope: TeamleadScope,
    progress: TeamleadProgress,
    told?: TeamleadTaskId,
  ) {
    const decisions = progress.decisions.filter((d) => d.kind !== "question");
    const keys = decisions.map((d) => d.key);
    const rows = yield* sql<{ decision_key: string; wake_id: string | null; state: string }>`
      SELECT decision_key,wake_id,state FROM teamlead_wakes WHERE ${owned(scope)}
        AND (state='open'${keys.length ? sql` OR decision_key IN ${sql.in(keys)}` : sql``})`;
    const known = new Set(rows.map((row) => row.decision_key));
    const fresh = decisions.filter((d) => !known.has(d.key));
    if (fresh.length) {
      // Before TeamLead woke the lead itself, a worker's completion did. Do not ask twice.
      const completions = fresh.flatMap((d) =>
        d.kind === "review" || ((d.kind === "retry" || d.kind === "limit") && failed(d.attempt))
          ? [d.attempt.delegationId]
          : [],
      );
      const delivered = new Set(
        completions.length
          ? (yield* sql<{ subagent_id: string }>`SELECT subagent_id
              FROM orchestration_v2_projection_subagents
              WHERE thread_id=${scope.leadThreadId} AND subagent_id IN ${sql.in(completions)}
                AND completion_delivery_state IN ('claimed','delivered','acknowledged')`).map(
              (row) => row.subagent_id,
            )
          : [],
      );
      const alreadyTold = (d: TeamleadLeadDecision) =>
        d.taskId === told || ("attempt" in d && delivered.has(d.attempt.delegationId));
      for (const d of fresh)
        yield* sql`INSERT INTO teamlead_wakes(environment_id,lead_id,decision_key,wake_id,state)
          VALUES (${scope.environmentId},${scope.leadThreadId},${d.key},NULL,${alreadyTold(d) ? "done" : "open"})`;
    }
    // A decision that comes back while the wake that claimed it is still unresolved is owed to it again.
    if (rows.some((row) => row.state === "withdrawn"))
      yield* sql`UPDATE teamlead_wakes SET state='open'
        WHERE ${owned(scope)} AND state='withdrawn' AND decision_key IN ${sql.in(keys)}`;
    const current = new Set(keys);
    const gone = rows.filter((row) => row.state === "open" && !current.has(row.decision_key));
    // The lead has nothing to do for it now, and is asked again if it comes back. A claimed one
    // stays until its wake resolves, and stops that wake from starting.
    const unclaimed = gone.flatMap((row) => (row.wake_id === null ? [row.decision_key] : []));
    const claimed = gone.flatMap((row) => (row.wake_id === null ? [] : [row.decision_key]));
    if (unclaimed.length)
      yield* sql`DELETE FROM teamlead_wakes
        WHERE ${owned(scope)} AND decision_key IN ${sql.in(unclaimed)}`;
    if (claimed.length)
      yield* sql`UPDATE teamlead_wakes SET state='withdrawn'
        WHERE ${owned(scope)} AND decision_key IN ${sql.in(claimed)}`;
  });

  // History is append-only, independent of orchestration event retention. Its command rows double as receipts.
  const save = Effect.fn("TeamleadProjectionStore.save")(function* (
    projected: TeamleadSession,
    plan: TeamleadStoredPlan,
    change: TeamleadHistoryEntry["change"],
    request: string | null = null,
  ) {
    const session = settleInputs(projected, plan);
    const { scope, revision, planVersion } = session;
    const progress = teamleadProgress(session, plan);
    const state = yield* encodeSession({
      ...session,
      tasks: session.tasks.map((task) => ({ ...task, currentAttempt: null })),
    });
    const entry = yield* encodeEntry({
      revision,
      at: DateTime.formatIso(yield* DateTime.now),
      change,
    });
    yield* sql`INSERT INTO teamlead_sessions(environment_id,lead_id,revision,plan_version,state_json,launchable)
      VALUES (${scope.environmentId},${scope.leadThreadId},${revision},${planVersion},${state},${Number(launchable(progress))})
      ON CONFLICT(environment_id,lead_id) DO UPDATE SET
      revision=excluded.revision,plan_version=excluded.plan_version,state_json=excluded.state_json,launchable=excluded.launchable`;
    // The lead reviewed this task itself, so it already knows what its verdict leaves to do.
    const told =
      change._tag === "command" &&
      change.action._tag === "review" &&
      change.actor.kind === "agent" &&
      change.actor.id === scope.leadThreadId
        ? change.action.review.result.taskId
        : undefined;
    yield* keepWakes(scope, progress, told);
    yield* sql`INSERT INTO teamlead_history(environment_id,lead_id,revision,command_id,request_json,entry_json)
      VALUES (${scope.environmentId},${scope.leadThreadId},${revision},${change._tag === "command" ? change.commandId : null},${request},${entry})`;
    const group = watchers.get(key(scope));
    if (group) for (const wake of group) Queue.offerUnsafe(wake, undefined);
    return revision;
  });

  const updateAttempt = Effect.fn("TeamleadProjectionStore.updateAttempt")(function* (
    scope: TeamleadScope,
    attempt: TeamleadAttempt,
  ) {
    const body = yield* encodeAttempt(attempt);
    const rows =
      yield* sql`UPDATE OR IGNORE teamlead_attempts SET attempt_json=${body},active=${Number(active(attempt))},
      child_environment_id=${attempt.child?.environmentId ?? null}, child_thread_id=${attempt.child?.threadId ?? null}
      WHERE ${owned(scope)} AND attempt_id=${attempt.attemptId} AND is_current=1 RETURNING attempt_id`;
    if (!rows.length)
      return yield* new TeamleadError({
        code: "invalid-transition",
        message: "Child already belongs to another attempt.",
      });
  });

  const supersede = Effect.fn("TeamleadProjectionStore.supersede")(function* (
    scope: TeamleadScope,
    successor: TeamleadAttempt,
  ) {
    const session = yield* load(scope);
    const current = session?.tasks.find((t) => t.taskId === successor.taskId)?.currentAttempt;
    const from = current?.correction?.from;
    const previous = from && (yield* getAttempt(scope, from));
    if (
      !session ||
      !current ||
      current.attemptId !== successor.attemptId ||
      !active(current) ||
      !launchConfirmed(successor) ||
      !previous?.child ||
      active(previous) ||
      previous.control === "user"
    )
      return yield* new TeamleadError({
        code: "invalid-transition",
        message: "No confirmed replacement for this worker.",
      });
    if (previous.supersededBy === successor.attemptId) return;
    const attempt = { ...previous, supersededBy: successor.attemptId };
    const body = yield* encodeAttempt(attempt);
    const rows = yield* sql`UPDATE teamlead_attempts SET attempt_json=${body}
      WHERE ${owned(scope)} AND attempt_id=${previous.attemptId} AND is_current=0 AND active=0
        AND json_extract(attempt_json,'$.supersededBy') IS NULL RETURNING attempt_id`;
    if (!rows.length)
      return yield* new TeamleadError({
        code: "invalid-transition",
        message: "Predecessor changed.",
      });
    yield* save({ ...session, revision: session.revision + 1 }, yield* requirePlan(session), {
      _tag: "attempt",
      attempt,
    });
  }, sql.withTransaction);

  const commitCommand = Effect.fn("TeamleadProjectionStore.commitCommand")(function* (
    command: TeamleadCommand,
    actor: TeamleadActor,
  ) {
    const request = yield* encodeRequest({ command, actor });
    const receipt = yield* getReceipt(command, actor);
    if (receipt) return receipt;
    const { scope, commandId, expectedRevision, action } = command;
    const previous = yield* current(scope, expectedRevision);
    if (action._tag === "propose") {
      if (action.plan.version <= (yield* latestVersion(scope)))
        return yield* new TeamleadError({
          code: "invalid-transition",
          message: "Propose a version newer than all previous proposals.",
        });
    }
    const currentPlan =
      action._tag === "propose" && !previous?.startApproval
        ? action.plan
        : yield* requirePlan(previous);
    const plan =
      action._tag === "propose"
        ? action.plan
        : action._tag === "revise"
          ? applyEdits(currentPlan, action.edits, (yield* latestVersion(scope)) + 1)
          : action._tag === "approveAndStart" && previous?.proposedPlanVersion !== undefined
            ? yield* requirePlan({ scope, planVersion: previous.proposedPlanVersion })
            : currentPlan;
    if (isTeamleadError(plan)) return yield* plan;
    const session = projectCommand(previous, command, plan, actor, currentPlan);
    if (isTeamleadError(session)) return yield* session;
    switch (action._tag) {
      case "revise":
      case "propose": {
        const body = yield* encodePlan(plan);
        yield* sql`INSERT INTO teamlead_plans(environment_id,lead_id,version,plan_json)
          VALUES (${scope.environmentId},${scope.leadThreadId},${plan.version},${body})`;
        break;
      }
      case "checkLanding":
        yield* sql`UPDATE teamlead_attempts SET landing_request_revision=${session.revision}
          WHERE ${owned(scope)} AND attempt_id=${action.target.result.attemptId}`;
        break;
      case "retry":
        yield* sql`UPDATE teamlead_attempts SET is_current=0 WHERE ${owned(scope)} AND attempt_id=${action.attempt.attemptId}`;
        break;
      case "cancel":
        yield* sql`UPDATE teamlead_attempts SET cancel_requested=1 WHERE ${owned(scope)} AND attempt_id=${action.attempt.attemptId}`;
        break;
      case "takeControl":
      case "releaseControl":
      case "reserveQuestion":
      case "releaseQuestion": {
        const attempt = session.tasks.find(
          (t) => t.taskId === action.attempt.taskId,
        )?.currentAttempt;
        if (attempt?.attemptId === action.attempt.attemptId) yield* updateAttempt(scope, attempt);
        break;
      }
    }
    if (action._tag === "revise" || action._tag === "approveAndStart") {
      const cancelled = plan.tasks.filter((t) => t.cancelled).map((t) => t.taskId);
      if (cancelled.length)
        yield* sql`UPDATE teamlead_attempts SET cancel_requested=1 WHERE ${owned(scope)}
          AND is_current=1 AND active=1 AND task_id IN ${sql.in(cancelled)}`;
    }
    const revision = yield* save(
      session,
      session.planVersion === plan.version ? plan : currentPlan,
      {
        _tag: "command",
        commandId,
        actor,
        action:
          action._tag === "propose"
            ? { _tag: "propose", planVersion: plan.version }
            : action._tag === "revise"
              ? { ...action, planVersion: plan.version }
              : action,
      },
      request,
    );
    return { scope, commandId, revision };
  }, sql.withTransaction);

  const continuationRuns = Effect.fn("TeamleadProjectionStore.continuationRuns")(function* (
    scope: TeamleadScope,
    attempt: TeamleadAttempt,
  ) {
    const ids = new Set(attempt.questions.map((q) => q.runId));
    if (attempt.pendingApproval) ids.add(attempt.pendingApproval.runId);
    if (!attempt.childRunId || attempt.child?.environmentId !== scope.environmentId)
      return new Set<RunId>();
    ids.delete(attempt.childRunId);
    if (!ids.size) return ids;
    const rows = yield* sql<{ run_id: RunId }>`
      SELECT r.run_id FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_subagents task ON task.child_thread_id = r.thread_id
      WHERE task.subagent_id = ${attempt.delegationId} AND task.thread_id = ${scope.leadThreadId}
        AND task.origin = 'app_owned' AND r.thread_id = ${attempt.child.threadId}
        AND r.run_id IN ${sql.in([...ids])} AND json_valid(r.payload_json)
        AND json_extract(r.payload_json, '$.delegatedTaskId') = task.subagent_id`;
    return new Set(rows.map((row) => row.run_id));
  });

  const writeAttempt = (reserve: boolean) =>
    Effect.fn(
      reserve ? "TeamleadProjectionStore.reserveLaunch" : "TeamleadProjectionStore.recordAttempt",
    )(function* (scope: TeamleadScope, expectedRevision: number, attempt: TeamleadAttempt) {
      const previous = yield* current(scope, expectedRevision);
      if (!previous)
        return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
      const plan = yield* requirePlan(previous);
      const session = projectAttempt(
        previous,
        plan,
        attempt,
        reserve,
        yield* continuationRuns(scope, attempt),
      );
      if (isTeamleadError(session)) return yield* session;
      if (session === previous) return previous.revision;
      if (reserve) {
        const body = yield* encodeAttempt(attempt);
        const rows =
          yield* sql`INSERT INTO teamlead_attempts(environment_id,lead_id,attempt_id,plan_version,task_id,delegation_id,active,attempt_json)
        VALUES (${scope.environmentId},${scope.leadThreadId},${attempt.attemptId},${attempt.planVersion},${attempt.taskId},${attempt.delegationId},1,${body})
        ON CONFLICT DO NOTHING RETURNING attempt_id`;
        if (!rows.length)
          return yield* new TeamleadError({
            code: "invalid-transition",
            message: "Attempt or delegation is already reserved.",
          });
      } else yield* updateAttempt(scope, attempt);
      return yield* save(session, plan, { _tag: "attempt", attempt });
    }, sql.withTransaction);

  const recordGate = Effect.fn("TeamleadProjectionStore.recordGate")(function* (
    scope: TeamleadScope,
    expectedRevision: number,
    taskId: TeamleadTaskId,
    gate: TeamleadReviewGate,
  ) {
    const previous = yield* current(scope, expectedRevision);
    if (!previous)
      return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
    const plan = yield* requirePlan(previous);
    const session = projectGate(previous, plan, taskId, gate);
    if (isTeamleadError(session)) return yield* session;
    if (session === previous) return previous.revision;
    return yield* save(session, plan, { _tag: "reviewGate", taskId, gate });
  }, sql.withTransaction);

  const holdTask = Effect.fn("TeamleadProjectionStore.holdTask")(function* (
    scope: TeamleadScope,
    taskId: TeamleadTaskId,
    conflict: TeamleadInputConflict,
  ) {
    const previous = yield* load(scope);
    if (!previous)
      return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
    const plan = yield* requirePlan(previous);
    const session = projectHold(previous, plan, taskId, conflict);
    if (isTeamleadError(session)) return yield* session;
    if (session === previous) return previous.revision;
    return yield* save(session, plan, { _tag: "inputConflict", taskId, conflict });
  }, sql.withTransaction);

  const recordLandingCheck = Effect.fn("TeamleadProjectionStore.recordLandingCheck")(function* (
    scope: TeamleadScope,
    requestRevision: number,
    check: TeamleadLandingCheck,
  ) {
    const previous = yield* load(scope);
    if (!previous)
      return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
    const [request] = yield* sql<{ entry_json: string }>`SELECT entry_json FROM teamlead_history
      WHERE ${owned(scope)} AND revision = ${requestRevision} AND revision = (
        SELECT landing_request_revision FROM teamlead_attempts
        WHERE ${owned(scope)} AND attempt_id = ${check.target.result.attemptId}
          AND plan_version = ${check.target.result.planVersion} AND is_current = 1
      )`;
    const change = request && (yield* decodeEntry(request.entry_json)).change;
    if (
      change?._tag !== "command" ||
      change.action._tag !== "checkLanding" ||
      !Equal.equals(change.action.target, check.target)
    ) {
      return yield* new TeamleadError({
        code: "invalid-transition",
        message: "Landing check must match the requested target and revision.",
      });
    }
    const session = projectCheck(previous, check);
    if (isTeamleadError(session)) return yield* session;
    yield* sql`UPDATE teamlead_attempts SET landing_request_revision=NULL
      WHERE ${owned(scope)} AND attempt_id = ${check.target.result.attemptId}`;
    return yield* save(session, yield* requirePlan(previous), { _tag: "landingCheck", check });
  }, sql.withTransaction);

  const leadWakes = Effect.fn("TeamleadProjectionStore.leadWakes")(function* (
    scope: TeamleadScope,
  ) {
    const lead = scope.leadThreadId;
    // A queued wake with no message row is retired: nothing may start it, and it is cancelled.
    const prefix = wakeMessageId(lead, "");
    const rows = yield* sql<{
      wake_id: string;
      text: string;
      retired: number;
      open: number;
      withdrawn: number;
      status: string | null;
      accepted: number;
    }>`
      SELECT m.wake_id, m.text, m.retired,
        COUNT(CASE WHEN w.state='open' THEN 1 END) AS open,
        COUNT(CASE WHEN w.state='withdrawn' THEN 1 END) AS withdrawn,
        r.status,
        EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a
          JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id = a.attempt_id
          WHERE a.run_id = r.run_id) AS accepted
      FROM teamlead_wake_messages m
      LEFT JOIN teamlead_wakes w ON w.environment_id=m.environment_id AND w.lead_id=m.lead_id
        AND w.wake_id=m.wake_id
      LEFT JOIN orchestration_v2_projection_runs r ON r.thread_id=m.lead_id
        AND json_extract(r.payload_json,'$.userMessageId') = ${wakePrefix} || m.lead_id || ':' || m.wake_id
      WHERE m.environment_id=${scope.environmentId} AND m.lead_id=${lead}
      GROUP BY m.wake_id
      UNION ALL
      SELECT substr(json_extract(r.payload_json,'$.userMessageId'), ${prefix.length + 1}), '', 1, 0, 0,
        r.status, 0
      FROM orchestration_v2_projection_runs r
      WHERE r.thread_id=${lead} AND r.status='queued'
        AND json_extract(r.payload_json,'$.userMessageId') LIKE ${prefix} || '%'
        AND NOT EXISTS (SELECT 1 FROM teamlead_wake_messages m
          WHERE m.environment_id=${scope.environmentId} AND m.lead_id=${lead}
            AND ${prefix} || m.wake_id = json_extract(r.payload_json,'$.userMessageId'))`;
    const [queue] = yield* sql<{
      held: number;
      released: number;
      latest: string | null;
      owed: number;
    }>`
      SELECT
        EXISTS (SELECT 1 FROM teamlead_wakes WHERE ${owned(scope)} AND state != 'done') AS owed,
        EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=${lead}
          AND status='queued' AND json_extract(payload_json,'$.queueHeld')=1) AS held,
        EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=${lead}
          AND status='queued' AND COALESCE(json_extract(payload_json,'$.queueHeld'),0)=0) AS released,
        (SELECT status FROM orchestration_v2_projection_runs WHERE thread_id=${lead}
          AND status NOT IN ('queued','cancelled') ORDER BY ordinal DESC LIMIT 1) AS latest`;
    const cut = queue?.latest === "interrupted" || queue?.latest === "failed";
    return {
      wakes: rows.map((row) => ({
        id: row.wake_id,
        text: row.text,
        retired: row.retired === 1,
        open: row.open,
        withdrawn: row.withdrawn,
        run:
          row.status === null
            ? "unsent"
            : row.accepted || row.status === "completed"
              ? "accepted"
              : row.status === "queued"
                ? "queued"
                : row.status === "cancelled"
                  ? "cancelled"
                  : row.status === "interrupted" || row.status === "failed"
                    ? "ended"
                    : "inflight",
      })),
      parked: queue?.held === 1 || (cut && queue?.released !== 1),
      idle: queue?.held !== 1 && !cut,
      owed: queue?.owed === 1,
    } satisfies LeadWakes;
  });

  const claimWake = Effect.fn("TeamleadProjectionStore.claimWake")(function* (
    scope: TeamleadScope,
    id: string,
    retire: readonly string[],
    text: (decisions: readonly TeamleadLeadDecision[]) => string,
  ) {
    const session = yield* load(scope);
    const plan = session && (yield* getPlan(session));
    if (!session || !plan) return undefined;
    if (retire.length) {
      yield* sql`UPDATE teamlead_wake_messages SET retired=1
        WHERE ${owned(scope)} AND wake_id IN ${sql.in([...retire])}`;
      yield* sql`DELETE FROM teamlead_wakes
        WHERE ${owned(scope)} AND state='withdrawn' AND wake_id IN ${sql.in([...retire])}`;
    }
    const open = new Set(
      (yield* sql<{ decision_key: string }>`SELECT decision_key FROM teamlead_wakes
        WHERE ${owned(scope)} AND state='open'
          AND (wake_id IS NULL${retire.length ? sql` OR wake_id IN ${sql.in([...retire])}` : sql``})`).map(
        (row) => row.decision_key,
      ),
    );
    const claimed = teamleadProgress(session, plan).decisions.filter(
      (d) => d.kind !== "question" && open.has(d.key),
    );
    if (!claimed.length) return undefined;
    const wake = { id, text: text(claimed) };
    yield* sql`INSERT INTO teamlead_wake_messages(environment_id,lead_id,wake_id,text)
      VALUES (${scope.environmentId},${scope.leadThreadId},${wake.id},${wake.text})`;
    yield* sql`UPDATE teamlead_wakes SET wake_id=${wake.id}
      WHERE ${owned(scope)} AND state='open' AND decision_key IN ${sql.in(claimed.map((d) => d.key))}`;
    return wake;
  }, sql.withTransaction);

  const retireWake = Effect.fn("TeamleadProjectionStore.retireWake")(function* (
    scope: TeamleadScope,
    id: string,
  ) {
    yield* sql`UPDATE teamlead_wake_messages SET retired=1 WHERE ${owned(scope)} AND wake_id=${id}`;
  });

  const endWake = Effect.fn("TeamleadProjectionStore.endWake")(function* (
    scope: TeamleadScope,
    id: string,
    outcome: "accepted" | "removed" | "owed",
  ) {
    if (outcome !== "owed")
      yield* sql`UPDATE teamlead_wakes SET state='done' WHERE ${owned(scope)} AND wake_id=${id}
        AND (state='open'${outcome === "accepted" ? sql` OR state='withdrawn'` : sql``})`;
    yield* sql`DELETE FROM teamlead_wakes WHERE ${owned(scope)} AND wake_id=${id} AND state='withdrawn'`;
    yield* sql`UPDATE teamlead_wakes SET wake_id=NULL WHERE ${owned(scope)} AND wake_id=${id} AND state='open'`;
    yield* sql`DELETE FROM teamlead_wake_messages WHERE ${owned(scope)} AND wake_id=${id}`;
  }, sql.withTransaction);

  const syncWakes = Effect.fn("TeamleadProjectionStore.syncWakes")(function* (
    scope: TeamleadScope,
  ) {
    const session = yield* load(scope);
    const plan = session && (yield* getPlan(session));
    if (session && plan) yield* keepWakes(scope, teamleadProgress(session, plan));
  }, sql.withTransaction);

  const listWaking = Effect.fn("TeamleadProjectionStore.listWaking")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{ lead_id: TeamleadScope["leadThreadId"] }>`
      SELECT lead_id FROM teamlead_wakes WHERE environment_id=${environmentId} AND state != 'done'
      UNION SELECT lead_id FROM teamlead_wake_messages WHERE environment_id=${environmentId}`;
    return rows.map(({ lead_id: leadThreadId }) => ({ environmentId, leadThreadId }));
  });

  return TeamleadProjectionStore.of({
    syncWakes,
    leadWakes,
    claimWake,
    retireWake,
    endWake,
    listWaking,
    subscribe,
    getSession,
    getPlan,
    latestVersion,
    getAttempt,
    listActive,
    listLaunchable,
    history,
    getReceipt,
    commitCommand,
    recordGate,
    reserveLaunch: writeAttempt(true),
    recordAttempt: writeAttempt(false),
    supersede,
    holdTask,
    recordLandingCheck,
  });
});

export const layer = Layer.effect(TeamleadProjectionStore, make);
