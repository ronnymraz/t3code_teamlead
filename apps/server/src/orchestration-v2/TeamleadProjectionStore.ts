import {
  type EnvironmentId,
  TEAMLEAD_HISTORY_MAX_BYTES,
  TeamleadActor,
  TeamleadAttempt,
  type TeamleadAttemptRef,
  TeamleadCommand,
  TeamleadError,
  TeamleadHistoryEntry,
  TeamleadHistoryInput,
  type TeamleadHistoryPage,
  TeamleadLandingCheck,
  TeamleadPlan,
  type TeamleadPlanInput,
  type TeamleadReceipt,
  type TeamleadScope,
  TeamleadSession,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Equal from "effect/Equal";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { active, projectAttempt, projectCheck, projectCommand } from "./TeamleadProjection.ts";

const SessionJson = Schema.fromJsonString(TeamleadSession);
const PlanJson = Schema.fromJsonString(TeamleadPlan);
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
type Write<A> = Effect.Effect<A, SqlError.SqlError | Schema.SchemaError | TeamleadError>;
type AttemptWrite = (
  scope: TeamleadScope,
  expectedRevision: number,
  attempt: TeamleadAttempt,
) => Write<number>;

export class TeamleadProjectionStore extends Context.Service<
  TeamleadProjectionStore,
  {
    readonly getSession: (scope: TeamleadScope) => Read<TeamleadSession | null>;
    readonly getPlan: (input: TeamleadPlanInput) => Read<TeamleadPlan | null>;
    readonly getAttempt: (
      scope: TeamleadScope,
      ref: TeamleadAttemptRef,
    ) => Read<TeamleadAttempt | null>;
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
    readonly reserveLaunch: AttemptWrite;
    readonly recordAttempt: AttemptWrite;
    readonly recordLandingCheck: (
      scope: TeamleadScope,
      expectedRevision: number,
      check: TeamleadLandingCheck,
    ) => Write<number>;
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
      WHERE ${owned(scope)} AND plan_version = ${state.planVersion} AND is_current = 1`;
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

  const getPlan = Effect.fn("TeamleadProjectionStore.getPlan")(function* ({
    scope,
    planVersion,
  }: TeamleadPlanInput) {
    const [row] = yield* sql<{
      plan_json: string;
    }>`SELECT plan_json FROM teamlead_plans WHERE ${owned(scope)} AND version = ${planVersion}`;
    return row ? yield* decodePlan(row.plan_json) : null;
  });

  const getAttempt = Effect.fn("TeamleadProjectionStore.getAttempt")(function* (
    scope: TeamleadScope,
    ref: TeamleadAttemptRef,
  ) {
    const [row] = yield* sql<{ attempt_json: string }>`SELECT attempt_json FROM teamlead_attempts
      WHERE ${owned(scope)} AND plan_version = ${ref.planVersion} AND task_id = ${ref.taskId} AND attempt_id = ${ref.attemptId}`;
    return row ? yield* decodeAttempt(row.attempt_json) : null;
  });

  const listActive = Effect.fn("TeamleadProjectionStore.listActive")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{
      lead_id: TeamleadScope["leadThreadId"];
      attempt_json: string;
      cancel_requested: number;
    }>`
      SELECT lead_id,attempt_json,cancel_requested FROM teamlead_attempts WHERE environment_id = ${environmentId} AND active = 1`;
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
    session: TeamleadSession | null,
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
    session: TeamleadSession,
    change: TeamleadHistoryEntry["change"],
    request: string | null = null,
  ) {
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
    yield* sql`INSERT INTO teamlead_sessions(environment_id,lead_id,revision,plan_version,state_json)
      VALUES (${scope.environmentId},${scope.leadThreadId},${revision},${planVersion},${state})
      ON CONFLICT(environment_id,lead_id) DO UPDATE SET
      revision=excluded.revision,plan_version=excluded.plan_version,state_json=excluded.state_json`;
    yield* sql`INSERT INTO teamlead_history(environment_id,lead_id,revision,command_id,request_json,entry_json)
      VALUES (${scope.environmentId},${scope.leadThreadId},${revision},${change._tag === "command" ? change.commandId : null},${request},${entry})`;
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

  const commitCommand = Effect.fn("TeamleadProjectionStore.commitCommand")(function* (
    command: TeamleadCommand,
    actor: TeamleadActor,
  ) {
    const request = yield* encodeRequest({ command, actor });
    const receipt = yield* getReceipt(command, actor);
    if (receipt) return receipt;
    const { scope, commandId, expectedRevision, action } = command;
    const previous = yield* current(scope, expectedRevision);
    const plan = action._tag === "propose" ? action.plan : yield* requirePlan(previous);
    const session = projectCommand(previous, command, plan);
    if (isTeamleadError(session)) return yield* session;
    switch (action._tag) {
      case "propose": {
        const body = yield* encodePlan(plan);
        yield* sql`INSERT INTO teamlead_plans(environment_id,lead_id,version,plan_json)
          VALUES (${scope.environmentId},${scope.leadThreadId},${plan.version},${body})`;
        break;
      }
      case "retry":
        yield* sql`UPDATE teamlead_attempts SET is_current=0 WHERE ${owned(scope)} AND attempt_id=${action.attempt.attemptId}`;
        break;
      case "cancel":
        yield* sql`UPDATE teamlead_attempts SET cancel_requested=1 WHERE ${owned(scope)} AND attempt_id=${action.attempt.attemptId}`;
        break;
      case "reserveQuestion":
      case "releaseQuestion": {
        const attempt = session.tasks.find(
          (t) => t.taskId === action.attempt.taskId,
        )?.currentAttempt;
        if (attempt) yield* updateAttempt(scope, attempt);
        break;
      }
    }
    const revision = yield* save(
      session,
      {
        _tag: "command",
        commandId,
        actor,
        action: action._tag === "propose" ? { _tag: "propose", planVersion: plan.version } : action,
      },
      request,
    );
    return { scope, commandId, revision };
  }, sql.withTransaction);

  const writeAttempt = (reserve: boolean) =>
    Effect.fn(
      reserve ? "TeamleadProjectionStore.reserveLaunch" : "TeamleadProjectionStore.recordAttempt",
    )(function* (scope: TeamleadScope, expectedRevision: number, attempt: TeamleadAttempt) {
      const previous = yield* current(scope, expectedRevision);
      if (!previous)
        return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
      const plan = yield* requirePlan(previous);
      const session = projectAttempt(previous, plan, attempt, reserve);
      if (isTeamleadError(session)) return yield* session;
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
      return yield* save(session, { _tag: "attempt", attempt });
    }, sql.withTransaction);

  const recordLandingCheck = Effect.fn("TeamleadProjectionStore.recordLandingCheck")(function* (
    scope: TeamleadScope,
    expectedRevision: number,
    check: TeamleadLandingCheck,
  ) {
    const previous = yield* current(scope, expectedRevision);
    if (!previous)
      return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
    const [request] = yield* sql<{ entry_json: string }>`SELECT entry_json FROM teamlead_history
      WHERE ${owned(scope)} AND revision = ${expectedRevision} AND command_id IS NOT NULL`;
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
    return yield* save(session, { _tag: "landingCheck", check });
  }, sql.withTransaction);

  return TeamleadProjectionStore.of({
    getSession,
    getPlan,
    getAttempt,
    listActive,
    history,
    getReceipt,
    commitCommand,
    reserveLaunch: writeAttempt(true),
    recordAttempt: writeAttempt(false),
    recordLandingCheck,
  });
});

export const layer = Layer.effect(TeamleadProjectionStore, make);
