import {
  type EnvironmentId,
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
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
  launchable,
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
export interface OpenWake {
  readonly wakeId: string;
  readonly state: "pending" | "dispatched";
  readonly keys: readonly string[];
}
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
    /** Which of these lead decisions already have a wake. */
    readonly knownWakes: (
      scope: TeamleadScope,
      keys: readonly string[],
    ) => Read<ReadonlySet<string>>;
    readonly openWakes: (scope: TeamleadScope) => Read<readonly OpenWake[]>;
    readonly recordWake: (
      scope: TeamleadScope,
      wakeId: string,
      keys: readonly string[],
      state: "pending" | "done",
    ) => Read<void>;
    readonly settleWake: (
      scope: TeamleadScope,
      wakeId: string,
      state: "dispatched" | "done",
    ) => Read<void>;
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
      if (launchable(session, plan)) scopes.push(scope);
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

  // History is append-only, independent of orchestration event retention. Its command rows double as receipts.
  const save = Effect.fn("TeamleadProjectionStore.save")(function* (
    projected: TeamleadSession,
    plan: TeamleadStoredPlan,
    change: TeamleadHistoryEntry["change"],
    request: string | null = null,
  ) {
    const session = settleInputs(projected, plan);
    const { scope, revision, planVersion } = session;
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
      VALUES (${scope.environmentId},${scope.leadThreadId},${revision},${planVersion},${state},${Number(launchable(session, plan))})
      ON CONFLICT(environment_id,lead_id) DO UPDATE SET
      revision=excluded.revision,plan_version=excluded.plan_version,state_json=excluded.state_json,launchable=excluded.launchable`;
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

  const knownWakes = Effect.fn("TeamleadProjectionStore.knownWakes")(function* (
    scope: TeamleadScope,
    keys: readonly string[],
  ) {
    const known = keys.length
      ? yield* sql<{ decision_key: string }>`SELECT decision_key FROM teamlead_wakes
          WHERE ${owned(scope)} AND decision_key IN ${sql.in([...keys])}`
      : [];
    return new Set(known.map((row) => row.decision_key));
  });

  const openWakes = Effect.fn("TeamleadProjectionStore.openWakes")(function* (
    scope: TeamleadScope,
  ) {
    const rows = yield* sql<{
      wake_id: string;
      state: OpenWake["state"];
      decision_key: string;
    }>`SELECT wake_id,state,decision_key FROM teamlead_wakes
      WHERE ${owned(scope)} AND state <> 'done' ORDER BY wake_id,decision_key`;
    const open = new Map<string, { wakeId: string; state: OpenWake["state"]; keys: string[] }>();
    for (const row of rows) {
      const wake = open.get(row.wake_id) ?? { wakeId: row.wake_id, state: row.state, keys: [] };
      wake.keys.push(row.decision_key);
      open.set(row.wake_id, wake);
    }
    return [...open.values()];
  });

  const recordWake = Effect.fn("TeamleadProjectionStore.recordWake")(function* (
    scope: TeamleadScope,
    wakeId: string,
    keys: readonly string[],
    state: "pending" | "done",
  ) {
    for (const key of keys)
      yield* sql`INSERT OR IGNORE INTO teamlead_wakes(environment_id,lead_id,decision_key,wake_id,state)
        VALUES (${scope.environmentId},${scope.leadThreadId},${key},${wakeId},${state})`;
  }, sql.withTransaction);

  const settleWake = Effect.fn("TeamleadProjectionStore.settleWake")(function* (
    scope: TeamleadScope,
    wakeId: string,
    state: "dispatched" | "done",
  ) {
    yield* sql`UPDATE teamlead_wakes SET state=${state}
      WHERE ${owned(scope)} AND wake_id=${wakeId} AND state <> 'done'`;
  });

  const listWaking = Effect.fn("TeamleadProjectionStore.listWaking")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{ lead_id: TeamleadScope["leadThreadId"] }>`
      SELECT DISTINCT lead_id FROM teamlead_wakes WHERE environment_id=${environmentId} AND state <> 'done'`;
    return rows.map(({ lead_id: leadThreadId }) => ({ environmentId, leadThreadId }));
  });

  return TeamleadProjectionStore.of({
    knownWakes,
    openWakes,
    recordWake,
    settleWake,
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
