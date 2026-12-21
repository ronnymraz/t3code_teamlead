import { Binding } from "./TeamleadWorkerAccountSelection.ts";
import {
  effectiveChecks,
  serverCheckSource,
  verificationRequirements,
  verificationTarget,
} from "../teamlead/TeamleadVerification.ts";
import {
  type EnvironmentId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  type RunAttemptId,
  type RunId,
  ScheduledTaskId,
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
  TeamleadPermissions,
  type ProjectId,
  type TeamleadSnapshot,
  type TeamleadReviewGate,
  type TeamleadVerificationRun,
  type TeamleadTask,
  TeamleadTaskId,
  type TeamleadUpdate,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  userControlled,
  isTeamleadMilestone,
  parallelismOpportunity,
  type TeamleadLeadMessage,
  type TeamleadLeadThread,
  type TeamleadProgress,
  teamleadProgress,
  automaticRetry,
  teamleadThreadHold,
  teamleadWakePrefix,
} from "@t3tools/shared/teamleadProgress";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { ServerSettingsService } from "../serverSettings.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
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
  projectLandingClaim,
  projectLandingOutcome,
  pendingLanding,
  settleInputs,
} from "./TeamleadProjection.ts";

import * as TeamleadChat from "./TeamleadChat.ts";
import { changePermissions, standingActor } from "./TeamleadPermissions.ts";

const GrantJson = Schema.fromJsonString(TeamleadPermissions);
const decodeGrant = Schema.decodeEffect(GrantJson);
const encodeGrant = Schema.encodeEffect(GrantJson);
const SessionJson = Schema.fromJsonString(TeamleadSession);
const PlanJson = Schema.fromJsonString(TeamleadStoredPlan);
const BindingJson = Schema.fromJsonString(Binding);
const decodeBinding = Schema.decodeEffect(BindingJson);
const encodeBinding = Schema.encodeEffect(BindingJson);
const AttemptJson = Schema.fromJsonString(TeamleadAttempt);
const EntryJson = Schema.fromJsonString(TeamleadHistoryEntry);
const RequestJson = Schema.fromJsonString(
  Schema.Struct({ command: TeamleadCommand, actor: TeamleadActor }),
);
const OwedJson = Schema.fromJsonString(Schema.Array(TeamleadTaskId));
const isTeamleadError = Schema.is(TeamleadError);
const decodeAttempt = Schema.decodeEffect(AttemptJson);
const decodeEntry = Schema.decodeEffect(EntryJson);
const decodeOwed = Schema.decodeEffect(OwedJson);
const encodeOwed = Schema.encodeEffect(OwedJson);
const decodePlan = Schema.decodeEffect(PlanJson);
const decodeSession = Schema.decodeEffect(SessionJson);
const decodeTeamleadHistoryInput = Schema.decodeEffect(TeamleadHistoryInput);
const encodeAttempt = Schema.encodeEffect(AttemptJson);
const encodeEntry = Schema.encodeEffect(EntryJson);
const encodePlan = Schema.encodeEffect(PlanJson);
const encodeRequest = Schema.encodeEffect(RequestJson);
const encodeSession = Schema.encodeEffect(SessionJson);

type Read<A> = Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>;

// Needs you shows a hold only for decisions; a milestone asks nothing of the person.
const owedTasks = (messages: readonly TeamleadLeadMessage[]) => [
  ...new Set(messages.flatMap((m) => (isTeamleadMilestone(m) ? [] : [m.taskId]))),
];

export const wakeMessageId = (leadThreadId: ThreadId, wakeId: string) =>
  MessageId.make(`${teamleadWakePrefix}${leadThreadId}:${wakeId}`);

const ownedIn = (sql: SqlClient.SqlClient, scope: TeamleadScope) =>
  sql`environment_id = ${scope.environmentId} AND lead_id = ${scope.leadThreadId}`;

export const projectTeams = (
  sql: SqlClient.SqlClient,
  scope: TeamleadScope,
  projectId: ProjectId,
) =>
  sql<{ lead_id: ThreadId; inherited: number }>`SELECT s.lead_id,
    json_extract(s.state_json,'$.permissions.level')='project' AS inherited FROM teamlead_sessions s
    JOIN orchestration_v2_projection_threads t ON t.thread_id=s.lead_id
    WHERE s.environment_id=${scope.environmentId} AND s.lead_id!=${scope.leadThreadId}
    AND (t.project_id=${projectId} OR json_extract(s.state_json,'$.projectPermissions.projectId')=${projectId})
    ORDER BY s.lead_id`;

const verificationRuns = Effect.fn("TeamleadProjectionStore.verificationRuns")(function* (
  sql: SqlClient.SqlClient,
  { scope, result }: TeamleadVerificationRun["target"],
) {
  const { taskId } = result;
  const rows = yield* sql<{
    entry_json: string;
  }>`SELECT entry_json FROM teamlead_history WHERE ${ownedIn(sql, scope)}
      AND json_extract(entry_json,'$.change._tag')='verification'
      AND json_extract(entry_json,'$.change.taskId')=${taskId}
      AND json_extract(entry_json,'$.change.run.target.result.attemptId')=${result.attemptId} ORDER BY revision`;
  const runs = new Map<number, TeamleadVerificationRun>();
  for (const row of rows) {
    const { change } = yield* decodeEntry(row.entry_json);
    if (change._tag === "verification") runs.set(change.run.sequence, change.run);
  }
  return runs;
});

function verificationOutcome(
  task: TeamleadTask,
  target: TeamleadVerificationRun["target"],
  runs: Map<number, TeamleadVerificationRun>,
) {
  const context = { ...target, reviewInputsDigest: null };
  const outcome = effectiveChecks(
    task,
    context,
    Array.from(runs.values(), (r) => ({ ...r, mode: "execute", source: serverCheckSource })),
  );
  if (outcome.status !== "incomplete") return outcome;
  const dispatched = new Set<string>();
  for (const run of runs.values()) {
    if (Equal.equals(run.target, target))
      for (const check of run.requested) dispatched.add(check.id);
  }
  const undispatched = (task.review?.requiredChecks ?? []).filter(
    (id) =>
      outcome.outstanding.includes(id) &&
      !dispatched.has(id) &&
      target.required?.some((c) => c.id === id && c.kind === "check"),
  );
  return { ...outcome, undispatched };
}

const key = (scope: TeamleadScope) => JSON.stringify([scope.environmentId, scope.leadThreadId]);
export const readTeam = Effect.fn("TeamleadProjectionStore.read")(function* (
  sql: SqlClient.SqlClient,
  scope: TeamleadScope,
  plans?: Map<string, { json: string; plan: TeamleadStoredPlan }>,
) {
  const [row] = yield* sql<{
    state_json: string;
    plan_json: string | null;
  }>`SELECT s.state_json, p.plan_json FROM teamlead_sessions s
      LEFT JOIN teamlead_plans p ON p.environment_id = s.environment_id AND p.lead_id = s.lead_id
        AND p.version = s.plan_version
      WHERE s.environment_id = ${scope.environmentId} AND s.lead_id = ${scope.leadThreadId}`;
  if (!row) return null;
  const state = yield* decodeSession(row.state_json);
  const rows = yield* sql<{ attempt_json: string }>`SELECT attempt_json FROM teamlead_attempts
      WHERE ${ownedIn(sql, scope)} AND is_current = 1`;
  const attempts = new Map<string, TeamleadAttempt>();
  for (const row of rows) {
    const attempt = yield* decodeAttempt(row.attempt_json);
    attempts.set(attempt.taskId, attempt);
  }
  const tasks: TeamleadTask[] = [];
  for (const stored of state.tasks) {
    const task = { ...stored, currentAttempt: attempts.get(stored.taskId) ?? null };
    const evidence = task.verification;
    // Older projections only stored the last run. Recover missing dispatches and the
    // distinction between a failed check and an unrun evaluation from the audit history.
    if (
      evidence?.status === "incomplete" &&
      (evidence.unrunOnly === undefined || evidence.undispatched === undefined) &&
      Equal.equals(scope, evidence.run.target.scope)
    ) {
      const { run } = evidence;
      const runs = yield* verificationRuns(sql, run.target);
      const outcome = verificationOutcome(task, run.target, runs);
      const matches =
        outcome.status === "incomplete" &&
        Equal.equals(runs.get(run.sequence), run) &&
        Equal.equals(outcome.outstanding, evidence.outstanding);
      tasks.push({
        ...task,
        verification: {
          ...evidence,
          unrunOnly: matches && outcome.unrunOnly === true,
          undispatched: matches ? outcome.undispatched : [],
        },
      });
    } else tasks.push(task);
  }
  const session = { ...state, tasks };
  if (row.plan_json === null) return { session, plan: null };
  const id = key(scope);
  let cached = plans?.get(id);
  if (cached?.json !== row.plan_json) {
    cached = { json: row.plan_json, plan: yield* decodePlan(row.plan_json) };
    plans?.set(id, cached);
  }
  return { session, plan: cached.plan };
});

const planOf = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { scope, planVersion }: TeamleadPlanInput,
) {
  const [row] = yield* sql<{
    plan_json: string;
  }>`SELECT plan_json FROM teamlead_plans WHERE ${ownedIn(sql, scope)} AND version = ${planVersion}`;
  return row ? yield* decodePlan(row.plan_json) : null;
});

// A wake attempt's decisions are told once a provider turn of it kept the prompt, or its run
// completed without one that dropped it; a start time is no proof, as the server writes it
// before calling the provider. While the attempt's run runs they are in flight: told, or owed
// again if it ends without delivery. An empty attempt marks a decision learned another way.
const none: LeadOwed = { owed: [], withheld: [], inFlight: false };
const owedFor = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  scope: TeamleadScope,
  session: TeamleadSession,
  plan: TeamleadStoredPlan,
  ceiling?: number | null,
) {
  const lead = (progress: TeamleadProgress): TeamleadLeadMessage[] => [
    ...progress.decisions.filter((d) => d.kind !== "question"),
    ...progress.milestones,
  ];
  const progress = teamleadProgress(session, plan);
  const current = lead(progress);
  const opportunity = parallelismOpportunity(session, plan, progress, ceiling);
  if (opportunity) {
    // A split can be folded into a capacity-only proposal. A different pending
    // graph needs its own decision before the running graph can be reconsidered.
    const pending =
      session.proposedPlanVersion &&
      (yield* planOf(sql, {
        scope,
        planVersion: session.proposedPlanVersion,
      }));
    if (
      !session.proposedPlanVersion ||
      (pending &&
        pending.maxParallelism > plan.maxParallelism &&
        Equal.equals(
          { ...plan, version: pending.version, maxParallelism: pending.maxParallelism },
          pending,
        ))
    )
      current.push(opportunity);
  }
  const keys = new Set(current.map((d) => d.key));
  const held = lead(teamleadProgress(session, plan, { ignoreHolds: true })).filter(
    (d) => !keys.has(d.key),
  );
  const decisions = [...current, ...held];
  if (!decisions.length) return none;
  const rows = yield* sql<{ decision_key: string; told: number; running: number }>`
    SELECT w.decision_key,
      w.run_attempt_id=''
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_turns t
          WHERE t.run_attempt_id=w.run_attempt_id
            AND COALESCE(json_extract(t.payload_json,'$.promptDropped'),0)=0)
        OR (EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a
            JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id
            WHERE a.attempt_id=w.run_attempt_id AND r.status='completed')
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_turns t
            WHERE t.run_attempt_id=w.run_attempt_id
              AND json_extract(t.payload_json,'$.promptDropped')=1)) AS told,
      EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a
        JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id
        WHERE a.attempt_id=w.run_attempt_id AND r.status IN ('running','waiting')) AS running
    FROM teamlead_wakes w
    WHERE w.environment_id=${scope.environmentId} AND w.lead_id=${scope.leadThreadId}
      AND w.decision_key IN ${sql.in(decisions.map((d) => d.key))}`;
  const told = new Set(rows.flatMap((row) => (row.told === 1 ? [row.decision_key] : [])));
  const running = new Set(rows.flatMap((row) => (row.running === 1 ? [row.decision_key] : [])));
  const open = (d: TeamleadLeadMessage) => !told.has(d.key) && !running.has(d.key);
  return {
    owed: current.filter(open),
    withheld: held.filter(open),
    inFlight: decisions.some((d) => running.has(d.key)),
  } satisfies LeadOwed;
});

const owedOf = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  scope: TeamleadScope,
  ceiling?: number | null,
) {
  const stored = yield* readTeam(sql, scope);
  if (!stored?.plan) return none;
  return yield* owedFor(
    sql,
    scope,
    settleInputs(stored.session, stored.plan),
    stored.plan,
    ceiling,
  );
});

/** No wake waits: nothing is owed or held back. A person's pause or release is then spent. */
const settled = (result: LeadOwed) => !result.owed.length && !result.withheld.length;

// The lead's thread as `teamleadThreadHold` reads it: its mode, its stops, and the runs that can
// hold or release a wake, those queued and those requested since the last stop, with their messages.
const leadThread = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  const [thread] = yield* sql<{
    interaction_mode: TeamleadLeadThread["interactionMode"];
  }>`SELECT interaction_mode FROM orchestration_v2_projection_threads WHERE thread_id=${threadId}`;
  if (!thread) return undefined;
  const stops = yield* sql<{
    status: OrchestrationV2TurnItem["status"];
    started_at: string | null;
    updated_at: string;
  }>`SELECT status, json_extract(payload_json,'$.startedAt') AS started_at, updated_at
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id=${threadId} AND type='run_interrupt_request'`;
  const turnItems = stops.map((stop) => ({
    type: "run_interrupt_request" as const,
    status: stop.status,
    startedAt: stop.started_at === null ? null : DateTime.makeUnsafe(stop.started_at),
    updatedAt: DateTime.makeUnsafe(stop.updated_at),
  }));
  const lastStop = stops
    .filter((stop) => stop.status !== "cancelled")
    .map((stop) => stop.started_at ?? stop.updated_at)
    .toSorted()
    .at(-1);
  // To the second, so a run stored at another precision is not missed; the rule compares exactly.
  const since = lastStop?.slice(0, 19) ?? null;
  const rows = yield* sql<{
    status: OrchestrationV2Run["status"];
    requested_at: string;
    started_at: string | null;
    queue_held: number | null;
    user_message_id: string;
  }>`SELECT status, requested_at, json_extract(payload_json,'$.startedAt') AS started_at,
      json_extract(payload_json,'$.queueHeld') AS queue_held,
      json_extract(payload_json,'$.userMessageId') AS user_message_id
    FROM orchestration_v2_projection_runs
    WHERE thread_id=${threadId}
      AND (status='queued' OR (${since} IS NOT NULL AND requested_at >= ${since}))`;
  const runs = rows.map((row) => ({
    status: row.status,
    ...(row.queue_held === null ? {} : { queueHeld: row.queue_held === 1 }),
    userMessageId: MessageId.make(row.user_message_id),
    requestedAt: DateTime.makeUnsafe(row.requested_at),
    startedAt: row.started_at === null ? null : DateTime.makeUnsafe(row.started_at),
  }));
  const senders = rows.length
    ? yield* sql<{
        message_id: string;
        created_by: "user" | "agent" | "system";
        scheduled_task_id: string | null;
      }>`SELECT message_id, json_extract(payload_json,'$.createdBy') AS created_by,
          json_extract(payload_json,'$.scheduledTaskId') AS scheduled_task_id
        FROM orchestration_v2_projection_messages
        WHERE message_id IN ${sql.in(rows.map((row) => row.user_message_id))}`
    : [];
  const messages = senders.map((message) => ({
    id: MessageId.make(message.message_id),
    createdBy: message.created_by,
    ...(message.scheduled_task_id === null
      ? {}
      : { scheduledTaskId: ScheduledTaskId.make(message.scheduled_task_id) }),
  }));
  return {
    interactionMode: thread.interaction_mode,
    runs,
    messages,
    turnItems,
  } satisfies TeamleadLeadThread;
});

// Lead thread events that can change what holds the lead's decisions or a person's pause of them.
const holdChanges = new Set(["run.created", "run.updated", "thread.interaction-mode-updated"]);

/**
 * A person's last word on a lead's pending wake: `held` while it waits for a release, as after a
 * restart, a Stop or a cut turn, and `released` once Resume or a person's message let it go.
 */
export type WakeRelease = "held" | "released";

// What the lead's queued wakes show of it. With none queued the recorded value stands.
const queuedRelease = (thread: TeamleadLeadThread): WakeRelease | undefined => {
  const wakes = thread.runs.filter(
    (run) => run.status === "queued" && run.userMessageId.startsWith(teamleadWakePrefix),
  );
  if (wakes.some((run) => run.queueHeld === true)) return "held";
  return wakes.some((run) => run.queueHeld === false) ? "released" : undefined;
};

/**
 * Records what holds each TeamLead lead these events touched (`teamleadThreadHold`), a person's
 * pause or release of its wake, and, when a wake's run moved, what it is owed, advancing the
 * delivery sequence when the hold or owed changed. It runs in every event write's transaction,
 * so a wake that ends undelivered is owed in its own commit and a replacement keeps the pause.
 */
export const recordLeadHolds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const threads = new Set<ThreadId>();
  const attempts = new Map<ThreadId, RunAttemptId[]>();
  const requested = new Map<ThreadId, MessageId[]>();
  // A wake that started and ended without delivery, as a restart cuts one before its turn start.
  const cut = new Set<ThreadId>();
  for (const { event } of events) {
    if (
      holdChanges.has(event.type) ||
      (event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request")
    )
      threads.add(event.threadId);
    if (event.type === "run.updated" && event.payload.activeAttemptId !== null)
      attempts.set(event.threadId, [
        ...(attempts.get(event.threadId) ?? []),
        event.payload.activeAttemptId,
      ]);
    if (
      event.type === "run.updated" &&
      (event.payload.status === "interrupted" || event.payload.status === "failed") &&
      event.payload.userMessageId.startsWith(teamleadWakePrefix)
    )
      cut.add(event.threadId);
    if (event.type === "run.created")
      requested.set(event.threadId, [
        ...(requested.get(event.threadId) ?? []),
        event.payload.userMessageId,
      ]);
  }
  if (!threads.size) return;
  const leads = yield* sql<{
    environment_id: EnvironmentId;
    lead_id: ThreadId;
    hold: string | null;
    owed_json: string;
    wake_release: WakeRelease | null;
  }>`SELECT environment_id, lead_id, hold, owed_json, wake_release FROM teamlead_sessions
    WHERE lead_id IN ${sql.in([...threads])}`;
  for (const lead of leads) {
    const scope = { environmentId: lead.environment_id, leadThreadId: lead.lead_id };
    const thread = yield* leadThread(sql, lead.lead_id);
    const hold = (thread && teamleadThreadHold(thread)) ?? null;
    const queued = thread && queuedRelease(thread);
    let release = queued ?? lead.wake_release;
    // A release lets one wake start; after a cut the next waits for another.
    if (queued === undefined && release === "released" && cut.has(lead.lead_id)) release = null;
    // A person's message from a client releases a held queue, so also a pause no queued wake shows.
    const asked = requested.get(lead.lead_id) ?? [];
    if (
      queued === undefined &&
      release === "held" &&
      asked.length > 0 &&
      (yield* sql`SELECT 1 FROM orchestration_v2_projection_messages
        WHERE message_id IN ${sql.in(asked)} AND json_extract(payload_json,'$.createdBy')='user'
          AND json_extract(payload_json,'$.creationSource') IN ('web','mobile')
          AND json_extract(payload_json,'$.scheduledTaskId') IS NULL LIMIT 1`).length > 0
    )
      release = "released";
    let owed = lead.owed_json;
    const moved = attempts.get(lead.lead_id) ?? [];
    const carried =
      moved.length > 0 &&
      (yield* sql`SELECT 1 FROM teamlead_wakes
        WHERE ${ownedIn(sql, scope)} AND run_attempt_id IN ${sql.in(moved)} LIMIT 1`).length > 0;
    if (carried) {
      const result = yield* owedOf(sql, scope);
      owed = yield* encodeOwed(owedTasks(result.owed));
      if (settled(result)) release = null;
    }
    if (hold === lead.hold && owed === lead.owed_json && release === lead.wake_release) continue;
    // The snapshot shows the hold and what is owed; a pause alone changes neither.
    const advance = hold !== lead.hold || owed !== lead.owed_json ? 1 : 0;
    yield* sql`UPDATE teamlead_sessions SET hold=${hold}, owed_json=${owed},
      wake_release=${release}, delivery_sequence=delivery_sequence+${advance}
      WHERE ${ownedIn(sql, scope)}`;
  }
});

/** What a lead has not been told of its decisions and milestones. */
export interface LeadOwed {
  readonly owed: readonly TeamleadLeadMessage[];
  /** Not owed now only because the team is halted or a person holds the task. */
  readonly withheld: readonly TeamleadLeadMessage[];
  /** A wake's run that named some decision is still running, so its delivery is not settled. */
  readonly inFlight: boolean;
}

/** What a lead owes, with a person's pause or release of the wake that waits for it. */
export interface LeadWake extends LeadOwed {
  readonly release: WakeRelease | null;
}

/** A lead's pending wake and whether a turn of the lead is under way. */
export interface LeadQueue {
  /** `held` waits for a person's release; `queued` starts when the lead's queue next moves. */
  readonly wake: "starting" | "queued" | "held" | undefined;
  readonly idle: boolean;
  readonly queued: ReadonlyArray<RunId>;
}

/**
 * Startup recovery reconciles a session when the server has a step to take or follow, or the
 * lead has a decision, because no active attempt row surfaces either.
 */
const reconcilable = (progress: TeamleadProgress) =>
  progress.serverStep || progress.decisions.some((d) => d.kind !== "question");
/**
 * Stored as `launchable`: startup recovery reconciles the session, or only wakes its lead for a
 * milestone it was not told. A told milestone stays derivable, so only an untold one counts; one
 * in a running wake counts too, since a cut can leave it untold after a later write.
 */
const launchable = (progress: TeamleadProgress, result: LeadOwed) =>
  reconcilable(progress) ||
  result.inFlight ||
  [...result.owed, ...result.withheld].some(isTeamleadMilestone);
type Write<A> = Effect.Effect<A, SqlError.SqlError | Schema.SchemaError | TeamleadError>;
type AttemptWrite = (
  scope: TeamleadScope,
  expectedRevision: number,
  attempt: TeamleadAttempt,
  binding?: Binding,
) => Write<number>;

export class TeamleadProjectionStore extends Context.Service<
  TeamleadProjectionStore,
  {
    readonly subscribe: (
      scope: TeamleadScope,
    ) => Stream.Stream<TeamleadUpdate, SqlError.SqlError | Schema.SchemaError>;
    /**
     * Each session commit, once its transaction has committed. It subscribes when it runs, so
     * what a later recovery pass commits is not missed.
     */
    readonly commits: Effect.Effect<Stream.Stream<TeamleadScope>, never, Scope.Scope>;
    readonly getSession: (scope: TeamleadScope) => Read<TeamleadSession | null>;
    /**
     * The session with the tasks whose decision the lead has not received yet, as last recorded,
     * and the delivery sequence that orders snapshots.
     */
    readonly snapshot: (scope: TeamleadScope) => Read<TeamleadSnapshot>;
    readonly getPlan: (input: TeamleadPlanInput) => Read<TeamleadStoredPlan | null>;
    readonly latestVersion: (scope: TeamleadScope) => Read<number>;
    readonly getAttempt: (
      scope: TeamleadScope,
      ref: TeamleadAttemptRef,
    ) => Read<TeamleadAttempt | null>;
    /** Sessions startup recovery reconciles, or whose lead it only wakes (`reconcile` false). */
    readonly listLaunchable: (
      environmentId: EnvironmentId,
    ) => Read<ReadonlyArray<{ readonly scope: TeamleadScope; readonly reconcile: boolean }>>;
    /** Records what reading derives for state written before its prerequisites were pinned. */
    readonly settle: (environmentId: EnvironmentId) => Write<void>;
    readonly listActive: (environmentId: EnvironmentId) => Read<
      ReadonlyArray<{
        scope: TeamleadScope;
        attempt: TeamleadAttempt;
        binding?: Binding;
        cancelRequested: boolean;
      }>
    >;
    readonly history: (input: TeamleadHistoryInput) => Read<TeamleadHistoryPage>;
    readonly getReceipt: (
      command: TeamleadCommand,
      actor: TeamleadActor,
    ) => Write<TeamleadReceipt | null>;
    readonly commitCommand: (
      command: TeamleadCommand,
      actor: TeamleadActor,
      proposed?: TeamleadStoredPlan,
      inspectedChatRevision?: number,
    ) => Write<TeamleadReceipt>;
    readonly recordBackup: (
      scope: TeamleadScope,
      expectedRevision: number,
      taskId: TeamleadTaskId,
      backup: NonNullable<TeamleadTask["backup"]>,
    ) => Write<number>;
    readonly recordDelivery: (
      scope: TeamleadScope,
      outcome: NonNullable<TeamleadTask["deliveryOutcome"]>,
    ) => Write<void>;
    readonly recordVerification: (
      run: TeamleadVerificationRun,
      expectedRevision: number,
    ) => Write<void>;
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
    readonly holdRetry: (
      scope: TeamleadScope,
      expectedRevision: number,
      taskId: TeamleadTaskId,
      reason: string,
    ) => Write<number>;
    readonly holdAccount: (
      scope: TeamleadScope,
      revision: number,
      taskId: TeamleadTaskId,
      message: string,
    ) => Write<number>;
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
    /** The TeamLead session a lead thread runs, if it has one. */
    readonly leadScope: (leadThreadId: ThreadId) => Read<TeamleadScope | null>;
    /** Every lead thread that runs a TeamLead session. */
    readonly leadThreads: Read<readonly ThreadId[]>;
    /**
     * The lead's decisions it has not been told, from one snapshot, with a person's pause or
     * release of its pending wake. A decision is told once a provider turn of a wake attempt that
     * named it kept the prompt or that attempt's run completed, or when the lead reviewed the task
     * itself. One a running wake names is not owed while it runs.
     */
    readonly owedDecisions: (scope: TeamleadScope) => Read<LeadWake>;
    /**
     * As `owedDecisions`, and records the owed tasks for snapshots if they changed. The lead thread's
     * own events change them without a TeamLead write, so the wake pass that follows those events
     * records them and has each subscriber compare its sequence.
     */
    readonly notifyChat: (scope: TeamleadScope) => void;
    readonly recordOwed: (scope: TeamleadScope) => Read<LeadOwed>;
    /**
     * If exactly these decisions are owed, records that a wake attempt's prompt names them, with the
     * session revision, in place of any earlier record of that attempt. Runs in the transaction of
     * the attempt's running write, which commits only if this holds.
     */
    readonly carryWake: (
      scope: TeamleadScope,
      runAttemptId: RunAttemptId,
      keys: readonly string[],
    ) => Effect.Effect<boolean>;
    /** Forgets what a wake attempt carried, after its provider refused it before the prompt. */
    readonly uncarryWake: (scope: TeamleadScope, runAttemptId: RunAttemptId) => Read<void>;
    /**
     * The lead's own commands recorded after the first attempted send of a wake that carried one of
     * these decisions, oldest first. Empty unless such a send exists, so a first delivery lists none.
     */
    readonly resentActions: (
      scope: TeamleadScope,
      keys: readonly string[],
    ) => Read<readonly TeamleadHistoryEntry[]>;
    /** The lead's wake that is queued or starting, which names what is owed once it starts. */
    readonly leadQueue: (scope: TeamleadScope) => Read<LeadQueue>;
    /** Leads with a queued wake, which startup recovery checks are still owed something. */
    readonly leadsWithQueuedWakes: (environmentId: EnvironmentId) => Read<readonly TeamleadScope[]>;
    /** Claims a local landing at the revision its final observation read, before Git is written. */
    readonly claimLanding: (
      scope: TeamleadScope,
      expectedRevision: number,
      claim: TeamleadLandingCheck,
      consent?: TeamleadLandingCheck["consent"],
    ) => Write<number>;
    /** Records what Git did for a landing claim. */
    readonly recordLandingOutcome: (
      scope: TeamleadScope,
      claim: TeamleadLandingCheck,
      outcome: TeamleadLandingCheck,
    ) => Write<number>;
    /** The landings this environment's teams claimed without recording what Git did. */
    readonly listPendingLandings: (
      environmentId: EnvironmentId,
    ) => Read<ReadonlyArray<{ scope: TeamleadScope; claim: TeamleadLandingCheck }>>;
  }
>()("t3/orchestration-v2/TeamleadProjectionStore") {}

const make = Effect.gen(function* () {
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const ceiling = settings
    ? settings.getSettings.pipe(
        Effect.map((s) => s.teamlead.maxWorkers),
        Effect.orElseSucceed(() => 0),
      )
    : Effect.succeed(null);
  const sql = yield* SqlClient.SqlClient;
  const owned = (scope: TeamleadScope) => ownedIn(sql, scope);

  // Plans are immutable per version, so each lead keeps its last decoded plan.
  const plans = new Map<string, { json: string; plan: TeamleadStoredPlan }>();
  const read = (scope: TeamleadScope) => readTeam(sql, scope, plans);
  // Signoffs are trusted only against the plan: state recorded before a dependency was pinned,
  // or with its pins missing, reads as changed and is written that way with the next change.
  const load = (scope: TeamleadScope) =>
    Effect.map(
      read(scope),
      (stored) =>
        stored && (stored.plan ? settleInputs(stored.session, stored.plan) : stored.session),
    );
  const getSession = Effect.fn("TeamleadProjectionStore.getSession")(function* (
    scope: TeamleadScope,
  ) {
    return yield* sql.withTransaction(load(scope)).pipe(NodeSqliteClient.readOnly);
  });

  // Each subscriber's hint that the session or what the lead is owed changed.
  const watchers = new Map<string, Set<Queue.Queue<void>>>();
  const saved = yield* PubSub.unbounded<TeamleadScope>();
  const notify = (scope: TeamleadScope) => {
    const group = watchers.get(key(scope));
    if (group) for (const watcher of group) Queue.offerUnsafe(watcher, undefined);
  };
  const subscribe = (scope: TeamleadScope) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = key(scope);
        const watcher = yield* Queue.sliding<void>(1);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const group = watchers.get(id) ?? new Set<Queue.Queue<void>>();
            watchers.set(id, group);
            group.add(watcher);
            return group;
          }),
          (group) =>
            Effect.sync(() => {
              group.delete(watcher);
              if (!group.size) watchers.delete(id);
            }),
        );
        // Every read queues on the writer behind any enclosing transaction, including a save
        // before registration. A hint can precede rollback.
        const first = yield* sql.withTransaction(readSnapshot(scope));
        let revision = first.session?.revision ?? 0;
        let sent = first.sequence;
        // Every change advances the sequence. A new revision is a hint, for which the client reads
        // the session; a change only to what the lead is owed is sent whole.
        const unchanged: readonly TeamleadUpdate[] = [];
        const next = Effect.gen(function* () {
          const [row] = yield* sql<{ revision: number; delivery_sequence: number }>`
            SELECT revision, delivery_sequence FROM teamlead_sessions WHERE ${owned(scope)}`;
          if (!row || row.delivery_sequence <= sent) return unchanged;
          if (row.revision > revision) {
            revision = row.revision;
            sent = row.delivery_sequence;
            return [{ _tag: "changed", scope, revision } satisfies TeamleadUpdate];
          }
          const snapshot = yield* sql.withTransaction(readSnapshot(scope));
          revision = Math.max(revision, snapshot.session?.revision ?? 0);
          sent = snapshot.sequence;
          return [snapshot];
        });
        return Stream.succeed<TeamleadUpdate>(first).pipe(
          Stream.concat(
            Stream.fromQueue(watcher).pipe(
              Stream.mapEffect(() => next),
              Stream.flattenIterable,
            ),
          ),
        );
      }),
    );

  const getPlan = Effect.fn("TeamleadProjectionStore.getPlan")(function* (
    input: TeamleadPlanInput,
  ) {
    return yield* planOf(sql, input);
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
    const scopes: { scope: TeamleadScope; reconcile: boolean }[] = [];
    for (const { lead_id: leadThreadId } of rows) {
      const scope = { environmentId, leadThreadId };
      const session = yield* getSession(scope);
      const plan = session && (yield* getPlan(session));
      if (!session || !plan) continue;
      const progress = teamleadProgress(session, plan);
      if (reconcilable(progress)) scopes.push({ scope, reconcile: true });
      else if (launchable(progress, yield* owedFor(sql, scope, session, plan, yield* ceiling)))
        scopes.push({ scope, reconcile: false });
      // Older servers indexed settled gates as launchable. Repair each stale entry
      // once without refreshing its checkouts or racing a new revision.
      else
        yield* sql`UPDATE teamlead_sessions SET launchable=0 WHERE ${owned(scope)} AND revision=${session.revision}`;
    }
    return scopes;
  });

  const settle = Effect.fn("TeamleadProjectionStore.settle")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{ lead_id: TeamleadScope["leadThreadId"] }>`
      SELECT lead_id FROM teamlead_sessions WHERE environment_id = ${environmentId}`;
    for (const { lead_id: leadThreadId } of rows) {
      const scope = { environmentId, leadThreadId };
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const stored = yield* read(scope);
          if (!stored?.plan) return;
          const settled = settleInputs(stored.session, stored.plan);
          if (settled === stored.session) return;
          const taskIds = settled.tasks
            .filter((task, index) => task !== stored.session.tasks[index])
            .map((task) => task.taskId);
          yield* save({ ...settled, revision: settled.revision + 1 }, stored.plan, {
            _tag: "inputsChanged",
            taskIds,
          });
        }),
      );
    }
  });

  const listActive = Effect.fn("TeamleadProjectionStore.listActive")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{
      lead_id: TeamleadScope["leadThreadId"];
      attempt_json: string;
      cancel_requested: number;
      account_binding?: string | null;
    }>`
      SELECT * FROM teamlead_attempts WHERE environment_id = ${environmentId} AND active = 1 AND is_current = 1`;
    return yield* Effect.forEach(
      rows,
      Effect.fnUntraced(function* (row) {
        return {
          scope: { environmentId, leadThreadId: row.lead_id },
          attempt: yield* decodeAttempt(row.attempt_json),
          cancelRequested: row.cancel_requested === 1,
          ...(row.account_binding && { binding: yield* decodeBinding(row.account_binding) }),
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
    // A command id is bound once: by its history entry, or by its receipt when it changed nothing.
    const [row] = yield* sql<{ revision: number; request_json: string }>`
      SELECT revision,request_json FROM teamlead_history WHERE ${owned(scope)} AND command_id = ${commandId}
      UNION ALL
      SELECT revision,request_json FROM teamlead_receipts WHERE ${owned(scope)} AND command_id = ${commandId}`;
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

  const owed = Effect.fn("TeamleadProjectionStore.owed")(function* (scope: TeamleadScope) {
    return yield* owedOf(sql, scope, yield* ceiling);
  });
  // Records the tasks owed to the lead and advances the sequence that orders its snapshots, in the
  // caller's transaction. A subscriber's read waits on the writer for that transaction. Once nothing
  // waits, a person's pause or release is spent.
  const deliver = Effect.fn("TeamleadProjectionStore.deliver")(function* (
    scope: TeamleadScope,
    result: LeadOwed,
  ) {
    yield* sql`UPDATE teamlead_sessions SET owed_json=${yield* encodeOwed(owedTasks(result.owed))},
      ${settled(result) ? sql`wake_release=NULL,` : sql``}
      delivery_sequence=delivery_sequence+1 WHERE ${owned(scope)}`;
    notify(scope);
  });

  // Needs you shows a lead's hold only for a decision the lead has not received.
  const readSnapshot = Effect.fn("TeamleadProjectionStore.readSnapshot")(function* (
    scope: TeamleadScope,
  ) {
    const session = yield* load(scope);
    const [row] = yield* sql<{ owed_json: string; delivery_sequence: number }>`
      SELECT owed_json, delivery_sequence FROM teamlead_sessions WHERE ${owned(scope)}`;
    const decisions = session ? yield* TeamleadChat.recentDecisions(sql, session) : [];
    return {
      _tag: "snapshot",
      scope,
      session,
      ...(decisions.length && { decisions }),
      owed: row ? yield* decodeOwed(row.owed_json) : [],
      sequence: row?.delivery_sequence ?? 0,
    } satisfies TeamleadSnapshot;
  });
  const snapshot = Effect.fn("TeamleadProjectionStore.snapshot")(function* (scope: TeamleadScope) {
    return yield* sql.withTransaction(readSnapshot(scope)).pipe(NodeSqliteClient.readOnly);
  });

  // History is append-only, independent of orchestration event retention. Its command rows double as receipts.
  const save = Effect.fn("TeamleadProjectionStore.save")(function* (
    projected: TeamleadSession,
    plan: TeamleadStoredPlan,
    change: TeamleadHistoryEntry["change"],
    request: string | null = null,
  ) {
    const settled = settleInputs(projected, plan);
    const now = yield* DateTime.now;
    const session = {
      ...settled,
      tasks: settled.tasks.map((task) =>
        task.retrySince === undefined && automaticRetry(settled, plan, task)
          ? { ...task, retrySince: DateTime.toEpochMillis(now) }
          : task,
      ),
    };
    const { scope, revision, planVersion } = session;
    const progress = teamleadProgress(session, plan);
    const state = yield* encodeSession({
      ...session,
      tasks: session.tasks.map((task) => ({ ...task, currentAttempt: null })),
    });
    const entry = yield* encodeEntry({
      revision,
      at: DateTime.formatIso(now),
      change,
    });
    // The lead reviewed or accepted this task itself, so it already knows what that leaves to do.
    if (
      change._tag === "command" &&
      (change.action._tag === "review" || change.action._tag === "accept") &&
      change.actor.kind === "agent" &&
      change.actor.id === scope.leadThreadId
    ) {
      const { taskId } =
        change.action._tag === "review" ? change.action.review.result : change.action.result;
      const known = [
        ...progress.decisions.filter((d) => d.kind !== "correct" || d.correction === "retry"),
        ...progress.milestones.filter((m) => m.kind === "accepted"),
      ];
      for (const d of known)
        if (d.taskId === taskId)
          yield* sql`INSERT OR IGNORE INTO teamlead_wakes(environment_id,lead_id,decision_key,run_attempt_id)
            VALUES (${scope.environmentId},${scope.leadThreadId},${d.key},'')`;
    }
    const owing = yield* owedFor(sql, scope, session, plan, yield* ceiling);
    yield* sql`INSERT INTO teamlead_sessions(environment_id,lead_id,revision,plan_version,state_json,launchable)
      VALUES (${scope.environmentId},${scope.leadThreadId},${revision},${planVersion},${state},${Number(launchable(progress, owing))})
      ON CONFLICT(environment_id,lead_id) DO UPDATE SET
      revision=excluded.revision,plan_version=excluded.plan_version,state_json=excluded.state_json,launchable=excluded.launchable`;
    yield* sql`INSERT INTO teamlead_history(environment_id,lead_id,revision,command_id,request_json,entry_json)
      VALUES (${scope.environmentId},${scope.leadThreadId},${revision},${change._tag === "command" ? change.commandId : null},${request},${entry})`;
    yield* deliver(scope, owing);
    yield* sql.afterCommit(PubSub.publish(saved, scope).pipe(Effect.asVoid));
    return revision;
  });

  const commits = PubSub.subscribe(saved).pipe(Effect.map(Stream.fromSubscription));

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

  const leadProject = Effect.fn("TeamleadProjectionStore.leadProject")(function* (
    scope: TeamleadScope,
  ) {
    const [row] = yield* sql<{
      project_id: ProjectId;
    }>`SELECT project_id FROM orchestration_v2_projection_threads
      WHERE thread_id=${scope.leadThreadId} AND deleted_at IS NULL AND archived_at IS NULL
      AND json_extract(payload_json,'$.teamleadRole')='lead' AND json_extract(payload_json,'$.linkOrigin') IS NULL`;
    return row?.project_id;
  });

  const projectGrant = Effect.fn("TeamleadProjectionStore.projectGrant")(function* (
    scope: TeamleadScope,
  ) {
    const id = yield* leadProject(scope);
    if (!id) return;
    const [row] = yield* sql<{
      grant_json: string;
    }>`SELECT grant_json FROM teamlead_project_permissions
      WHERE project_id=${id} AND environment_id=${scope.environmentId}`;
    if (row) return yield* decodeGrant(row.grant_json);
  });

  const applyProject = Effect.fn("TeamleadProjectionStore.applyProject")(function* (
    scope: TeamleadScope,
    projectId: ProjectId,
    grant: TeamleadPermissions | undefined,
    actor: TeamleadActor,
  ) {
    const { environmentId, leadThreadId } = scope;
    if (grant) {
      const json = yield* encodeGrant(grant);
      yield* sql`INSERT OR REPLACE INTO teamlead_project_permissions(environment_id,project_id,grant_json)
        VALUES(${environmentId},${projectId},${json})`;
    } else
      yield* sql`DELETE FROM teamlead_project_permissions WHERE environment_id=${environmentId} AND project_id=${projectId}`;
    const others = yield* projectTeams(sql, scope, projectId);
    for (const row of others) {
      const team = yield* load({ environmentId, leadThreadId: row.lead_id });
      if (!team) continue;
      const next = changePermissions(team, "project", grant, false);
      yield* save({ ...next, revision: team.revision + 1 }, yield* requirePlan(team), {
        _tag: "projectPermissions",
        source: leadThreadId,
        actor,
        ...(grant && { grant }),
      });
    }
  });

  const commitCommand = Effect.fn("TeamleadProjectionStore.commitCommand")(function* (
    command: TeamleadCommand,
    actor: TeamleadActor,
    proposed?: TeamleadStoredPlan,
    inspectedChatRevision?: number,
  ) {
    const request = yield* encodeRequest({ command, actor });
    const receipt = yield* getReceipt(command, actor);
    if (receipt) return receipt;
    const { scope, commandId, expectedRevision, action } = command;
    // Bind the receipt to the original request. Compare and write at the exact revision
    // inspected by the decision service, with the citation checked again below.
    const previous = yield* current(
      scope,
      actor.citation && TeamleadChat.revalidates(action)
        ? (inspectedChatRevision ?? expectedRevision)
        : expectedRevision,
    );
    const boundProject =
      action._tag === "setPermissions"
        ? action.projectId
        : action._tag === "approveAndStart" && action.extend
          ? previous?.permissions?.projectId
          : (actor.grant?.projectId ??
            (action._tag === "revise" ? previous?.permissions?.projectId : undefined));
    if (boundProject) {
      if (boundProject !== (yield* leadProject(scope)))
        return yield* new TeamleadError({
          code: "forbidden",
          message: "TeamLead project changed.",
        });
    }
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
    if (actor.citation) yield* TeamleadChat.consume(sql, command, actor, previous, currentPlan);
    const editBase =
      action._tag === "revise" && previous?.proposedPlanVersion
        ? yield* requirePlan({ scope, planVersion: previous.proposedPlanVersion })
        : currentPlan;
    const plan =
      action._tag === "propose"
        ? (proposed ?? action.plan)
        : action._tag === "revise"
          ? (proposed ??
            applyEdits(
              editBase,
              action.edits,
              (yield* latestVersion(scope)) + 1,
              !!previous?.permissions,
            ))
          : action._tag === "approveAndStart" && previous?.proposedPlanVersion !== undefined
            ? yield* requirePlan({ scope, planVersion: previous.proposedPlanVersion })
            : currentPlan;
    if (isTeamleadError(plan)) return yield* plan;
    const projected = projectCommand(previous, command, plan, actor, currentPlan);
    if (isTeamleadError(projected)) return yield* projected;
    const inherited = !previous ? yield* projectGrant(scope) : undefined;
    const session = inherited
      ? changePermissions(projected, "project", inherited, true)
      : projected;
    if (action._tag === "setPermissions" && action.level === "project")
      yield* applyProject(scope, action.projectId, session.projectPermissions, actor);
    // Its effect is already present: it keeps only its receipt, with no history entry or revision.
    if (session === previous) {
      yield* sql`INSERT INTO teamlead_receipts(environment_id,lead_id,command_id,request_json,revision)
        VALUES (${scope.environmentId},${scope.leadThreadId},${commandId},${request},${session.revision})`;
      return { scope, commandId, revision: session.revision };
    }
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
      case "answerQuestion":
      case "releaseQuestion": {
        const attempt = session.tasks.find(
          (t) => t.taskId === action.attempt.taskId,
        )?.currentAttempt;
        if (attempt?.attemptId === action.attempt.attemptId) yield* updateAttempt(scope, attempt);
        break;
      }
    }
    if (
      (action._tag === "revise" && session.planVersion === plan.version) ||
      action._tag === "approveAndStart"
    ) {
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
        actor:
          action._tag === "revise" && session.planVersion === plan.version && session.permissions
            ? { ...actor, grant: standingActor(session.permissions).grant }
            : actor,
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
    )(function* (
      scope: TeamleadScope,
      expectedRevision: number,
      attempt: TeamleadAttempt,
      binding?: Binding,
    ) {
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
        binding,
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
        if (binding) {
          const bound =
            yield* sql`UPDATE teamlead_attempts SET account_binding=${yield* encodeBinding(binding)}
            WHERE ${owned(scope)} AND attempt_id=${attempt.attemptId}
            AND EXISTS (SELECT 1 FROM teamlead_account_consent WHERE ${owned(scope)}
              AND plan_version=${plan.version} AND project_id=${binding.projectId}
              AND instance_id=${attempt.providerInstanceId} AND account_key=${binding.accountKey})
            RETURNING attempt_id`;
          if (!bound.length)
            return yield* new TeamleadError({
              code: "forbidden",
              message: "The current login is not approved for this plan.",
            });
        }
      } else yield* updateAttempt(scope, attempt);
      return yield* save(session, plan, { _tag: "attempt", attempt });
    }, sql.withTransaction);

  const recordBackup = Effect.fn("TeamleadProjectionStore.recordBackup")(function* (
    scope: TeamleadScope,
    expectedRevision: number,
    taskId: TeamleadTaskId,
    backup: NonNullable<TeamleadTask["backup"]>,
  ) {
    const session = yield* current(scope, expectedRevision);
    const task = session?.tasks.find((t) => t.taskId === taskId);
    if (
      !session ||
      !task ||
      session.halted ||
      userControlled(task) ||
      task.currentAttempt?.attemptId !== backup.record.assignment.attempt.attemptId ||
      session.permissions?.backupRepositoryId !== backup.record.assignment.repositoryId
    )
      return yield* new TeamleadError({
        code: "invalid-transition",
        message: "Worker backup no longer authorized.",
      });
    if (Equal.equals(task.backup, backup)) return session.revision;
    return yield* save(
      {
        ...session,
        revision: session.revision + 1,
        tasks: session.tasks.map((t) => (t === task ? { ...t, backup } : t)),
      },
      yield* requirePlan(session),
      { _tag: "backup", taskId, state: backup.state, sha: backup.localSha },
    );
  }, sql.withTransaction);

  const recordDelivery = Effect.fn("TeamleadProjectionStore.recordDelivery")(function* (
    scope: TeamleadScope,
    outcome: NonNullable<TeamleadTask["deliveryOutcome"]>,
  ) {
    const session = yield* getSession(scope);
    const taskId = outcome.result.taskId;
    const task = session?.tasks.find((t) => t.taskId === taskId);
    if (
      !session ||
      !task ||
      !Equal.equals(task.acceptedResult, outcome.result) ||
      session.permissions?.commandId !== outcome.grantCommandId ||
      Equal.equals(task.deliveryOutcome, outcome)
    )
      return;
    yield* save(
      {
        ...session,
        revision: session.revision + 1,
        tasks: session.tasks.map((t) => (t === task ? { ...task, deliveryOutcome: outcome } : t)),
      },
      yield* requirePlan(session),
      { _tag: "delivery", taskId, outcome },
    );
  }, sql.withTransaction);

  const recordVerification = Effect.fn("TeamleadProjectionStore.recordVerification")(function* (
    run: TeamleadVerificationRun,
    expectedRevision: number,
  ) {
    const { scope, result } = run.target;
    const { taskId } = result;
    const session = yield* current(scope, expectedRevision);
    const task = session?.tasks.find((t) => t.taskId === taskId);
    const context = { ...run.target, reviewInputsDigest: null };
    if (!session || !task || !Equal.equals(verificationTarget(task, context), run.target))
      return yield* new TeamleadError({
        code: "stale-result",
        message: "Review or inputs changed.",
      });
    const plan = yield* requirePlan(session);
    const ids = plan.tasks.find((spec) => spec.taskId === taskId)?.requiredChecks ?? [];
    if (
      !Equal.equals(task.review?.requiredChecks ?? [], ids) ||
      !Equal.equals(run.target.required, verificationRequirements(ids.toSorted()))
    )
      return yield* new TeamleadError({
        code: "stale-result",
        message: "Required checks changed.",
      });
    const runs = yield* verificationRuns(sql, run.target);
    const prior = runs.get(run.sequence);
    if (
      prior &&
      (!Equal.equals(prior.target, run.target) ||
        !Equal.equals(prior.requested, run.requested) ||
        (prior.status !== "running" && prior.status !== "pending"))
    )
      return;
    if (
      !prior &&
      (!["pending", "running"].includes(run.status) || run.sequence !== session.revision + 1)
    )
      return;
    runs.set(run.sequence, run);
    const effective = verificationOutcome(task, run.target, runs);
    const verification = {
      status: effective.status,
      unrunOnly: effective.status === "incomplete" && effective.unrunOnly === true,
      outstanding: effective.status === "incomplete" ? effective.outstanding : [],
      undispatched: effective.status === "incomplete" ? effective.undispatched : [],
      run:
        task.verification &&
        task.verification.run.sequence > run.sequence &&
        Equal.equals(task.verification.run.target, run.target)
          ? task.verification.run
          : run,
    };
    const accept =
      effective.status === "verified" &&
      !task.acceptedResult &&
      task.reviewGate?.policy.autoAccept === true &&
      !session.halted &&
      !userControlled(task);
    const next = {
      ...task,
      verification,
      ...(accept && {
        acceptedResult: result,
        acceptance: { result, source: "automatic" as const },
      }),
    };
    yield* save(
      {
        ...session,
        revision: session.revision + 1,
        tasks: session.tasks.map((t) => (t === task ? next : t)),
      },
      plan,
      { _tag: "verification", taskId, run, accepted: accept },
    );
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

  const holdRetry = Effect.fn("TeamleadProjectionStore.holdRetry")(function* (
    scope: TeamleadScope,
    expectedRevision: number,
    taskId: TeamleadTaskId,
    message: string,
  ) {
    const session = yield* current(scope, expectedRevision);
    const row = session?.tasks.find((t) => t.taskId === taskId);
    if (!session?.permissions || !row?.currentAttempt)
      return yield* new TeamleadError({
        code: "not-found",
        message: "The retry is no longer pending.",
      });
    const { attemptId, planVersion } = row.currentAttempt;
    const reason = message.slice(0, 16_384).trim() || "Retry unavailable.";
    return yield* save(
      {
        ...session,
        revision: session.revision + 1,
        tasks: session.tasks.map((t) => (t === row ? { ...t, retryHeld: reason } : t)),
      },
      yield* requirePlan(session),
      {
        _tag: "retryHeld",
        attempt: { taskId, planVersion, attemptId },
        actor: standingActor(session.permissions),
        reason,
      },
    );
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

  const leadScope = Effect.fn("TeamleadProjectionStore.leadScope")(function* (
    leadThreadId: ThreadId,
  ) {
    const [row] = yield* sql<{ environment_id: EnvironmentId }>`SELECT environment_id
      FROM teamlead_sessions WHERE lead_id=${leadThreadId} LIMIT 1`;
    return row ? { environmentId: row.environment_id, leadThreadId } : null;
  });

  const leadThreads = sql<{
    lead_id: ThreadId;
  }>`SELECT DISTINCT lead_id FROM teamlead_sessions`.pipe(
    Effect.map((rows) => rows.map((row) => row.lead_id)),
    Effect.withSpan("TeamleadProjectionStore.leadThreads"),
  );

  const owedDecisions = Effect.fn("TeamleadProjectionStore.owedDecisions")(function* (
    scope: TeamleadScope,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const result = yield* owed(scope);
          const [row] = yield* sql<{ wake_release: WakeRelease | null }>`
            SELECT wake_release FROM teamlead_sessions WHERE ${owned(scope)}`;
          return { ...result, release: row?.wake_release ?? null } satisfies LeadWake;
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
  });

  const recordOwed = Effect.fn("TeamleadProjectionStore.recordOwed")(function* (
    scope: TeamleadScope,
  ) {
    const current = Effect.gen(function* () {
      const result = yield* owed(scope);
      const [row] = yield* sql<{ owed_json: string; wake_release: WakeRelease | null }>`
        SELECT owed_json, wake_release FROM teamlead_sessions WHERE ${owned(scope)}`;
      const tasks = yield* encodeOwed(owedTasks(result.owed));
      const spent = row?.wake_release != null && settled(result);
      return { result, changed: !!row && (row.owed_json !== tasks || spent) };
    });
    const read = yield* sql.withTransaction(current).pipe(NodeSqliteClient.readOnly);
    const result = !read.changed
      ? read.result
      : yield* sql.withTransaction(
          Effect.gen(function* () {
            const { result, changed } = yield* current;
            if (changed) yield* deliver(scope, result);
            return result;
          }),
        );
    // The lead's own events can move the sequence with its hold; each subscriber compares.
    notify(scope);
    return result;
  });

  const resentActions = Effect.fn("TeamleadProjectionStore.resentActions")(function* (
    scope: TeamleadScope,
    keys: readonly string[],
  ) {
    if (!keys.length) return [];
    const [first] = yield* sql<{ revision: number | null }>`SELECT MIN(revision) AS revision
      FROM teamlead_wakes
      WHERE ${owned(scope)} AND run_attempt_id <> '' AND decision_key IN ${sql.in(keys)}`;
    if (first?.revision == null) return [];
    const rows = yield* sql<{ entry_json: string }>`SELECT entry_json FROM teamlead_history
      WHERE ${owned(scope)} AND revision > ${first.revision} AND command_id IS NOT NULL
        AND json_extract(entry_json,'$.change.actor.kind')='agent'
        AND json_extract(entry_json,'$.change.actor.id')=${scope.leadThreadId}
      ORDER BY revision`;
    return yield* Effect.forEach(rows, (row) => decodeEntry(row.entry_json));
  });

  const carryWake = Effect.fn("TeamleadProjectionStore.carryWake")(
    function* (scope: TeamleadScope, runAttemptId: RunAttemptId, keys: readonly string[]) {
      const { owed: decisions } = yield* owed(scope);
      if (decisions.length !== keys.length || decisions.some((d) => !keys.includes(d.key)))
        return false;
      const [session] = yield* sql<{ revision: number }>`SELECT revision FROM teamlead_sessions
        WHERE ${owned(scope)}`;
      yield* sql`DELETE FROM teamlead_wakes WHERE ${owned(scope)} AND run_attempt_id=${runAttemptId}`;
      for (const key of keys)
        yield* sql`INSERT INTO teamlead_wakes(environment_id,lead_id,decision_key,run_attempt_id,revision)
          VALUES (${scope.environmentId},${scope.leadThreadId},${key},${runAttemptId},${session?.revision ?? 0})`;
      // Once this running write commits, everything the lead was owed is in flight: nothing waits,
      // and the release that let this wake start is spent.
      yield* deliver(scope, none);
      return true;
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not record the decisions a TeamLead wake names", error).pipe(
        Effect.as(false),
      ),
    ),
  );

  const uncarryWake = Effect.fn("TeamleadProjectionStore.uncarryWake")(function* (
    scope: TeamleadScope,
    runAttemptId: RunAttemptId,
  ) {
    yield* sql`DELETE FROM teamlead_wakes WHERE ${owned(scope)} AND run_attempt_id=${runAttemptId}`;
    yield* deliver(scope, yield* owed(scope));
  }, sql.withTransaction);

  const leadQueue = Effect.fn("TeamleadProjectionStore.leadQueue")(function* (
    scope: TeamleadScope,
  ) {
    const prefix = wakeMessageId(scope.leadThreadId, "");
    const runs = yield* sql<{ run_id: RunId; status: string; held: number | null; wake: number }>`
      SELECT run_id, status, json_extract(payload_json,'$.queueHeld') AS held,
        substr(json_extract(payload_json,'$.userMessageId'),1,${prefix.length})=${prefix} AS wake
      FROM orchestration_v2_projection_runs
      WHERE thread_id=${scope.leadThreadId}
        AND status IN ('queued','preparing','starting','running','waiting')`;
    // A running wake already named its decisions, so only a queued or starting one is pending.
    const wakes = runs.filter(
      (run) => run.wake === 1 && run.status !== "running" && run.status !== "waiting",
    );
    const queued = wakes.filter((run) => run.status === "queued");
    return {
      wake: wakes.some((run) => run.status !== "queued")
        ? "starting"
        : queued.some((run) => run.held !== 1)
          ? "queued"
          : queued.length
            ? "held"
            : undefined,
      idle: runs.every((run) => run.status === "queued"),
      queued: queued.map((run) => run.run_id),
    } satisfies LeadQueue;
  });

  const leadsWithQueuedWakes = Effect.fn("TeamleadProjectionStore.leadsWithQueuedWakes")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{ lead_id: ThreadId }>`SELECT s.lead_id FROM teamlead_sessions s
        WHERE s.environment_id=${environmentId} AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id=s.lead_id AND r.status='queued'
            AND substr(json_extract(r.payload_json,'$.userMessageId'),1,${teamleadWakePrefix.length})=${teamleadWakePrefix})`;
    return rows.map(({ lead_id }) => ({ environmentId, leadThreadId: lead_id }));
  });

  const claimLanding = Effect.fn("TeamleadProjectionStore.claimLanding")(function* (
    scope: TeamleadScope,
    expectedRevision: number,
    claim: TeamleadLandingCheck,
    consent?: TeamleadLandingCheck["consent"],
  ) {
    const previous = yield* current(scope, expectedRevision);
    if (!previous)
      return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
    const task = previous.tasks.find((t) => t.taskId === claim.target.result.taskId);
    if (
      task?.landingCheck?.chatMessageId &&
      !Equal.equals(consent, yield* TeamleadChat.landingConsent(sql, previous, task))
    )
      return yield* TeamleadChat.invalidCitation();
    if (task?.standingLanding) {
      const [stop] =
        yield* sql`SELECT 1 FROM teamlead_delivery_fences WHERE thread_id=${scope.leadThreadId} AND stop_epoch>lifted_epoch`;
      if (
        stop ||
        !previous.permissions ||
        (yield* leadProject(scope)) !== previous.permissions.projectId
      )
        return yield* new TeamleadError({
          code: "forbidden",
          message: "Standing landing is suspended.",
        });
    }
    const session = projectLandingClaim(previous, claim);
    if (isTeamleadError(session)) return yield* session;
    return yield* save(session, yield* requirePlan(previous), {
      _tag: "landingCheck",
      check: claim,
    });
  }, sql.withTransaction);

  const recordLandingOutcome = Effect.fn("TeamleadProjectionStore.recordLandingOutcome")(function* (
    scope: TeamleadScope,
    claim: TeamleadLandingCheck,
    outcome: TeamleadLandingCheck,
  ) {
    const previous = yield* load(scope);
    if (!previous)
      return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
    const session = projectLandingOutcome(previous, claim, outcome);
    if (isTeamleadError(session)) return yield* session;
    return yield* save(session, yield* requirePlan(previous), {
      _tag: "landingCheck",
      check: outcome,
    });
  }, sql.withTransaction);

  const listPendingLandings = Effect.fn("TeamleadProjectionStore.listPendingLandings")(function* (
    environmentId: EnvironmentId,
  ) {
    const rows = yield* sql<{ lead_id: TeamleadScope["leadThreadId"] }>`
      SELECT DISTINCT s.lead_id FROM teamlead_sessions s, json_each(s.state_json, '$.tasks') t
      WHERE s.environment_id = ${environmentId}
        AND json_extract(t.value, '$.landingCheck.landing.state') = 'claimed'`;
    const pending: Array<{ scope: TeamleadScope; claim: TeamleadLandingCheck }> = [];
    for (const { lead_id: leadThreadId } of rows) {
      const scope = { environmentId, leadThreadId };
      for (const task of (yield* getSession(scope))?.tasks ?? []) {
        const claim = pendingLanding(task);
        if (claim) pending.push({ scope, claim });
      }
    }
    return pending;
  });

  return TeamleadProjectionStore.of({
    leadScope,
    leadThreads,
    owedDecisions,
    notifyChat: notify,
    recordOwed,
    carryWake,
    uncarryWake,
    resentActions,
    leadQueue,
    leadsWithQueuedWakes,
    subscribe,
    commits,
    getSession,
    snapshot,
    getPlan,
    latestVersion,
    getAttempt,
    listActive,
    listLaunchable,
    settle,
    history,
    getReceipt,
    commitCommand,
    recordBackup,
    recordDelivery,
    recordVerification,
    recordGate,
    reserveLaunch: writeAttempt(true),
    recordAttempt: writeAttempt(false),
    supersede,
    holdRetry,
    holdAccount: Effect.fn("TeamleadProjectionStore.holdAccount")(function* (
      scope,
      revision,
      taskId,
      message,
    ) {
      const previous = yield* current(scope, revision);
      if (!previous)
        return yield* new TeamleadError({ code: "not-found", message: "Session does not exist." });
      const task = previous.tasks.find((t) => t.taskId === taskId);
      if (!task || task.accountHold === message) return revision;
      const plan = yield* requirePlan(previous);
      return yield* save(
        {
          ...previous,
          revision: revision + 1,
          tasks: previous.tasks.map((t) => (t === task ? { ...task, accountHold: message } : t)),
        },
        plan,
        { _tag: "accountHold", taskId, message },
      );
    }, sql.withTransaction),
    holdTask,
    recordLandingCheck,
    claimLanding,
    recordLandingOutcome,
    listPendingLandings,
  });
});

export const layer = Layer.effect(TeamleadProjectionStore, make);
