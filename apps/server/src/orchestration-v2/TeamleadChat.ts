import { stage, restrictions, fingerprint } from "./TeamleadChatFollowUps.ts";
import * as Schema from "effect/Schema";
import {
  decideMerge,
  submissionContext,
  decisionRevisionMatches,
} from "./TeamleadMergeDecision.ts";
import type { readTeam } from "./TeamleadProjectionStore.ts";
import {
  AuthOrchestrationOperateScope,
  type CommandId,
  type AssistantCitation,
  type MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  TeamleadMergeConsent,
  type EnvironmentId,
  type TeamleadActor,
  type TeamleadTask,
  type TeamleadCommand,
  TeamleadError,
  type TeamleadSession,
  type TeamleadSnapshot,
  type TeamleadStoredPlan,
  type ThreadId,
} from "@t3tools/contracts";
import { canApproveTeamlead } from "../auth/EnvironmentAuth.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  accepted,
  matchesAttempt,
  teamleadProgress,
  teamleadWakePrefix,
  userControlled,
} from "@t3tools/shared/teamleadProgress";
import { readEpochs, stopped } from "./TeamleadDeliveryFence.ts";

type Submission = {
  sessionId: string;
  commandId: CommandId;
  threadId: ThreadId;
  messageId: MessageId;
  text: string;
  replies?: readonly AssistantCitation[];
  canApprove: boolean;
};

// A user role is also used for forwarded and generated prompts. Only authenticated client
// dispatch supplies this capability, for one exact message in the command's own transaction.
type Edit = Pick<
  Extract<OrchestrationV2Command, { type: "queued-run.edit" }>,
  "commandId" | "threadId" | "runId" | "text"
> & { sessionId: string };
export function clientInput(command: OrchestrationV2Command, sessionId: string) {
  if (command.type === "queued-run.edit") return { ...command, sessionId };
  return clientSubmission(command, sessionId);
}
export const submission = Context.Reference<Submission | Edit | undefined>(
  "t3/teamlead/submission",
  {
    defaultValue: () => undefined,
  },
);
export function clientSubmission(command: OrchestrationV2Command, sessionId: string) {
  if (
    command.type !== "message.dispatch" ||
    command.createdBy !== "user" ||
    (command.creationSource !== "web" && command.creationSource !== "mobile") ||
    command.senderThreadId ||
    command.linkedSender ||
    command.idleCompaction ||
    command.restartContinuationOfRunId ||
    command.usageLimitContinuationOfRunId ||
    command.manualContinuationOfRunId ||
    command.steerFollowUpOfRunId ||
    command.usageLimitRecoveryRequestId ||
    command.sourcePlanRef ||
    command.guestMessageId !== undefined ||
    command.scheduledTaskId !== undefined ||
    command.notification ||
    command.delegatedCompletion ||
    command.messageId.startsWith(teamleadWakePrefix) ||
    command.context?.guest
  )
    return;
  const replies =
    command.context?.records.flatMap((record) =>
      "citation" in record && record.kind === "response" ? [record.citation] : [],
    ) ?? [];
  const { commandId, threadId, messageId, text } = command;
  return {
    commandId,
    threadId,
    messageId,
    sessionId,
    replies,
    text,
    canApprove: !command.attachments.length && text.length <= 16_384,
  };
}

const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeTargets = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeConsent = Schema.decodeEffect(Schema.fromJsonString(TeamleadMergeConsent));
export const recordSubmission = Effect.fn("TeamleadChat.recordSubmission")(function* (
  sql: SqlClient.SqlClient,
  leadId: ThreadId,
  commandId: CommandId,
  read: typeof readTeam,
  edited?: OrchestrationV2ConversationMessage,
) {
  const client = yield* submission;
  if (!client || client.threadId !== leadId || client.commandId !== commandId) return;
  const input =
    "runId" in client
      ? edited &&
        edited.runId === client.runId &&
        edited.role === "user" &&
        edited.text === client.text &&
        !edited.workflowScript
        ? clientSubmission(
            {
              ...edited,
              type: "message.dispatch",
              commandId,
              messageId: edited.id,
              dispatchMode: { type: "queue_after_active" },
            },
            client.sessionId,
          )
        : undefined
      : client;
  if (!input || input.threadId !== leadId) return;
  const body = input.text.trim();
  if (!body) return;
  const [row] = yield* sql<{ environmentId: EnvironmentId; updated: string }>`
    SELECT s.environment_id AS environmentId,m.updated_at AS updated
    FROM teamlead_sessions s JOIN orchestration_v2_projection_messages m ON m.thread_id=s.lead_id
    WHERE s.lead_id=${leadId} AND m.message_id=${input.messageId} AND m.role='user'
      AND json_extract(m.payload_json,'$.text')=${input.text}
      AND json_extract(m.payload_json,'$.createdBy')='user'
      AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
      AND json_extract(m.payload_json,'$.context.guest') IS NULL
      AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
      AND json_extract(m.payload_json,'$.notification') IS NULL
      AND json_extract(m.payload_json,'$.delegatedCompletion') IS NULL`;
  if (!row) return;
  if (edited) {
    yield* sql`UPDATE teamlead_chat_followups SET superseded=1 WHERE message_id=${input.messageId} AND lead_id=${leadId}`;
    yield* sql`DELETE FROM teamlead_human_messages WHERE message_id=${input.messageId} AND lead_id=${leadId} AND used_by IS NULL`;
  }
  const duplicate =
    yield* sql`SELECT 1 FROM teamlead_human_messages WHERE message_id=${input.messageId}`;
  if (duplicate.length) return;
  const scope = { environmentId: row.environmentId, leadThreadId: leadId };
  const team = yield* read(sql, scope);
  if (!team?.plan) return;
  const { session, plan } = team;
  const reply = input.replies?.[0];
  const [previous] = yield* sql<{ role: string; text: string; id: string; updated: string }>`
    SELECT m.role,json_extract(m.payload_json,'$.text') AS text,m.message_id AS id,m.updated_at AS updated
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_messages own ON own.thread_id=m.thread_id AND own.message_id=${input.messageId}
    WHERE m.thread_id=${leadId} AND m.rowid<own.rowid AND m.updated_at<=own.created_at
      AND ${reply ? sql`m.message_id=${reply.messageId}` : sql`m.rowid=(SELECT max(rowid) FROM orchestration_v2_projection_messages WHERE thread_id=${leadId} AND rowid<own.rowid)`}
      AND m.role IN ('user','assistant') AND NOT m.streaming`;
  const prior = previous?.role === "assistant" ? previous : undefined;
  const validReply =
    !reply ||
    (input.replies?.length === 1 &&
      reply.threadId === leadId &&
      reply.environmentId === scope.environmentId &&
      prior?.text.slice(reply.start, reply.end) === reply.text);
  const canApprove = input.canApprove && validReply;
  const context = submissionContext(
    session,
    input.messageId,
    new Map(plan.tasks.map((t) => [t.taskId, t.title])),
    validReply ? prior?.text : undefined,
  );
  const decision =
    canApprove &&
    decideMerge({
      context,
      session,
      message: { ...input, body: input.text, usedBy: null },
      observations: context.choices,
    });
  const merge = decision
    ? {
        bindings: decision.bindings,
        revision: decision.revision,
        condition: decision.condition,
        exact: decision.exact,
        deferCi: decision.deferCi,
      }
    : undefined;
  const landing = canApprove
    ? session.tasks.find(
        (t) =>
          t.landingCheck &&
          (t.landingCheck.target.operation !== "merge" ||
            (!t.landingCheck.target.pullNumber &&
              !t.landingCheck.target.repositoryId.startsWith("local:"))) &&
          body === decisionWords({ _tag: "authorizeLanding", target: t.landingCheck.target }),
      )?.landingCheck?.target
    : undefined;
  const version = session.proposedPlanVersion ?? session.planVersion;
  const planResponse =
    !merge &&
    (body.startsWith("Approve plan " + version + " and extend team limits to ")
      ? "named"
      : planReply(body, version));
  const planDecision = !!planResponse || /^decline plan /iu.test(body);
  const operation = merge ? "merge" : (landing?.operation ?? (planDecision ? "plan" : "exact"));
  const targets =
    merge?.bindings.map((b) => b.target.result.taskId) ?? (landing ? [landing.result.taskId] : []);
  const explicitPlan =
    planResponse === "named" ||
    (planResponse === "short" &&
      prior &&
      !competingPlanDecision(session, plan) &&
      asksToStart(prior.text, version)) ||
    confirmsExact(body, "Decline plan " + version);
  const exact =
    !targets.length &&
    !explicitPlan &&
    session.tasks.flatMap((task): Pick<Decision, "taskId" | "operation" | "sha">[] => {
      const attempt = task.currentAttempt;
      if (!attempt) return [];
      for (const _tag of ["cancel", "retry", "takeControl", "releaseControl"] as const)
        if (body === decisionWords({ _tag, attempt }))
          return [{ taskId: task.taskId, operation: _tag }];
      if (attempt.resultSha)
        for (const _tag of ["accept", "acceptWithoutReview"] as const)
          if (
            body === decisionWords({ _tag, result: { ...attempt, resultSha: attempt.resultSha } })
          )
            return [{ taskId: task.taskId, operation: _tag, sha: attempt.resultSha }];
      return [];
    })[0];
  const display = exact
    ? [exact]
    : (merge?.bindings.map((b) => b.target) ?? (landing ? [landing] : [])).map((t) => ({
        taskId: t.result.taskId,
        operation: t.operation,
        sha: t.result.resultSha,
        destination: t.destinationRef,
        ...("pullNumber" in t && t.pullNumber && { pullNumber: t.pullNumber }),
      }));
  const control = body.toLowerCase().replace(/[.!]$/u, "");
  const stop =
    control === "stop merging"
      ? "merge"
      : control === "stop" ||
          control === "halt" ||
          control === "halt team" ||
          control === "cancel all"
        ? "all"
        : undefined;
  if (stop || !canApprove || (!targets.length && !explicitPlan && !exact))
    yield* stage(sql, session, input, row.updated, prior, validReply, stop);
  if (
    !canApprove ||
    (planDecision && !explicitPlan) ||
    (!targets.length &&
      !planDecision &&
      !/^(?:decline|halt|resume|take|release|retry|cancel|revoke|assign|accept|reserve|answer|set|recheck|use)\b/iu.test(
        body,
      ))
  )
    return;
  // A new, independently supported decision supersedes only the overlapping members.
  // Never fall back to an older grant after the replacement is consumed or withdrawn.
  const digest = yield* fingerprint(input.text);
  if (targets.length) {
    // SQLite can drop the JSON subtype across a subquery, making json_set quote the array.
    yield* sql`UPDATE teamlead_human_messages AS h SET decision_json=json_set(decision_json,'$.targets',
      json((SELECT json_group_array(value) FROM json_each(h.decision_json,'$.targets')
        WHERE value NOT IN (SELECT value FROM json_each(${yield* encodeSnapshot(targets)})))))
      WHERE lead_id=${leadId} AND used_by IS NULL AND json_extract(decision_json,'$.operation')=${operation}
        AND json_array_length(decision_json,'$.targets')>0`;
  } else {
    yield* sql`UPDATE teamlead_human_messages SET decision_json=json_set(decision_json,'$.retired',1)
      WHERE lead_id=${leadId} AND used_by IS NULL AND
      ${planDecision ? sql`json_extract(decision_json,'$.plan')=1` : sql`body=${digest}`}`;
  }
  const epoch = (yield* readEpochs(sql, [leadId]))[0]!;
  const snapshot = yield* encodeSnapshot({
    operation,
    targets,
    ...(display.length && { display }),
    landing,
    planVersion: version,
    updated: row.updated,
    commandId,
    merge,
    plan: planDecision,
    ...(prior &&
      (reply || planResponse === "short" || (decision && decision.usesPrompt)) && {
        prior: { id: prior.id, updated: prior.updated },
      }),
  });
  yield* sql`INSERT INTO teamlead_human_messages(message_id,lead_id,session_id,project_id,revision,body,decision_json,stop_epoch)
    SELECT ${input.messageId},t.thread_id,${input.sessionId},t.project_id,${session.revision},${digest},${snapshot},${epoch.stop}
    FROM orchestration_v2_projection_threads t WHERE t.thread_id=${leadId}
    ON CONFLICT(message_id) DO NOTHING`;
  if (display.length || edited)
    yield* sql`UPDATE teamlead_sessions SET delivery_sequence=delivery_sequence+1 WHERE lead_id=${leadId}`;
});

type Decision = NonNullable<TeamleadSnapshot["decisions"]>[number];
export const recentDecisions = Effect.fn("TeamleadChat.recentDecisions")(function* (
  sql: SqlClient.SqlClient,
  session: TeamleadSession,
) {
  const { scope } = session;
  const rows = yield* sql<{
    messageId: MessageId;
    source: string;
    revision: number;
    taskId: Decision["taskId"];
    operation: Decision["operation"];
    destination: string | null;
    pullNumber: number | null;
    sha: string | null;
    used: string | null;
    stale: number;
    failed: number;
  }>`WITH recent AS (SELECT * FROM teamlead_human_messages WHERE lead_id=${scope.leadThreadId}
      AND json_type(decision_json,'$.display')='array' ORDER BY revision DESC,rowid DESC LIMIT 10)
    SELECT h.message_id AS messageId,h.revision,json_extract(h.decision_json,'$.commandId') AS source,
      json_extract(d.value,'$.taskId') AS taskId,json_extract(d.value,'$.operation') AS operation,
      json_extract(d.value,'$.sha') AS sha,json_extract(d.value,'$.destination') AS destination,
      json_extract(d.value,'$.pullNumber') AS pullNumber,h.used_by AS used,
      coalesce(json_extract(h.decision_json,'$.retired'),0)=1 OR r.status IN ('cancelled','interrupted')
      OR (json_extract(h.decision_json,'$.operation') IN ('push','merge') AND NOT EXISTS(
        SELECT 1 FROM json_each(h.decision_json,'$.targets') t WHERE t.value=json_extract(d.value,'$.taskId'))) AS stale,
      r.status='failed' AS failed
    FROM recent h JOIN json_each(h.decision_json,'$.display') d
    JOIN orchestration_v2_projection_messages m ON m.message_id=h.message_id AND m.thread_id=h.lead_id
    JOIN orchestration_v2_projection_runs r ON r.thread_id=h.lead_id AND r.run_id=m.run_id`;
  const decisions: Decision[] = [];
  for (const row of rows) {
    const { messageId, taskId, operation, destination, pullNumber, sha } = row;
    const task = session.tasks.find((t) => t.taskId === taskId);
    const target = task?.landingCheck?.target;
    let status: Decision["status"] = "pending";
    if (row.stale) status = "stale";
    else if (row.used) status = "applied";
    else if (row.failed) status = "failed";
    else if (
      !task ||
      session.halted ||
      (sha && task.currentAttempt?.resultSha !== sha) ||
      !(yield* targetUnchangedSince(sql, session, taskId, row.revision)) ||
      (yield* restrictions(sql, scope, messageId, row.source))(destination ? target : undefined)
        .kind === "withdraw"
    )
      status = "stale";
    decisions.push({
      messageId,
      taskId,
      status,
      operation,
      ...(destination && { destination }),
      ...(pullNumber && { pullNumber }),
      ...(sha && { sha }),
    });
  }
  return decisions;
});

// A landing retry needs its original citation to match the receipt. A consumed message
// can never authorize a new command, even if the same command id is supplied.
export const latestMessage = Effect.fn("TeamleadChat.latestMessage")(function* (
  sql: SqlClient.SqlClient,
  { scope, action, expectedRevision, commandId }: TeamleadCommand,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const revision = revalidates(action)
    ? sql`h.revision<=${expectedRevision}`
    : sql`h.revision=${expectedRevision}`;
  const [row] = yield* sql<{
    messageId: MessageId;
    sessionId: string;
    subject: string;
    body: string;
    usedBy: string | null;
    revision: number;
    consent: string | null;
    targets: string;
    fingerprint: string;
    sourceId: string | null;
  }>`
    SELECT json_extract(h.decision_json,'$.targets') AS targets,
      coalesce(json_extract(h.decision_json,'$.recorded'),json_extract(h.decision_json,'$.merge')) AS consent,
      json_extract(h.decision_json,'$.commandId') AS sourceId,
      a.subject,h.message_id AS messageId,h.session_id AS sessionId,json_extract(m.payload_json,'$.text') AS body,
      h.body AS fingerprint,h.revision,h.used_by AS usedBy
    FROM teamlead_human_messages h
    JOIN orchestration_v2_projection_messages m ON m.thread_id=h.lead_id AND m.message_id=h.message_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=h.lead_id AND t.project_id=h.project_id
    JOIN orchestration_v2_projection_runs r ON r.thread_id=m.thread_id AND r.run_id=m.run_id
    AND r.status IN ('preparing','starting','running','waiting','completed')
    JOIN auth_sessions a ON a.session_id=h.session_id
    WHERE h.lead_id=${scope.leadThreadId}
    AND coalesce(json_extract(h.decision_json,'$.updated'),m.updated_at)=m.updated_at
    AND (h.used_by=${commandId} OR (h.used_by IS NULL
      AND h.stop_epoch=coalesce((SELECT stop_epoch FROM teamlead_delivery_fences WHERE thread_id=h.lead_id),0)
      AND coalesce(json_extract(h.decision_json,'$.retired'),0)=0
      AND (json_extract(h.decision_json,'$.prior') IS NULL OR EXISTS(
        SELECT 1 FROM orchestration_v2_projection_messages prior WHERE prior.thread_id=h.lead_id
        AND prior.message_id=json_extract(h.decision_json,'$.prior.id')
        AND prior.role='assistant' AND NOT prior.streaming AND prior.rowid<m.rowid AND prior.updated_at=json_extract(h.decision_json,'$.prior.updated')))
      AND ${revision} AND ${
        action._tag === "authorizeLanding"
          ? sql`coalesce(json_extract(h.decision_json,'$.operation'),${action.target.operation})=${action.target.operation} AND EXISTS(SELECT 1 FROM json_each(h.decision_json,'$.targets') WHERE value=${action.target.result.taskId})`
          : action._tag === "approveAndStart"
            ? sql`h.rowid=(SELECT max(rowid) FROM teamlead_human_messages WHERE lead_id=h.lead_id AND revision=h.revision AND json_extract(decision_json,'$.plan')=1)`
            : sql`(trim(json_extract(m.payload_json,'$.text'))=${decisionWords(action) ?? ""} OR trim(json_extract(m.payload_json,'$.text'))=${(decisionWords(action) ?? "") + "."})`
      }))
    AND a.revoked_at IS NULL AND a.expires_at>${now}
    AND EXISTS (SELECT 1 FROM json_each(a.scopes) WHERE value=${AuthOrchestrationOperateScope})
    AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.interaction_mode!='plan'
    AND json_extract(t.payload_json,'$.teamleadRole')='lead'
    AND m.role='user'
    AND json_extract(m.payload_json,'$.createdBy')='user'
    AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
    AND json_extract(m.payload_json,'$.context.guest') IS NULL
    AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
    AND json_extract(m.payload_json,'$.notification') IS NULL
    AND json_extract(m.payload_json,'$.delegatedCompletion') IS NULL
    ORDER BY h.used_by IS ${commandId} DESC,h.rowid DESC LIMIT 1`;
  if (
    row &&
    (row.fingerprint === (yield* fingerprint(row.body)) ||
      (row.usedBy !== null && row.fingerprint === row.body)) &&
    canApproveTeamlead({ subject: row.subject, scopes: [AuthOrchestrationOperateScope] })
  ) {
    const check =
      row.usedBy === null
        ? yield* restrictions(sql, scope, row.messageId, row.sourceId)
        : undefined;
    if (!row.consent) {
      if (
        check &&
        check(action._tag === "authorizeLanding" ? action.target : undefined).kind !== "preserve"
      )
        return;
      return { ...row, merge: undefined };
    }
    const consent = yield* decodeConsent(row.consent);
    if (row.usedBy !== null && row.sourceId) return { ...row, merge: consent };
    const targets = yield* decodeTargets(row.targets);
    const bindings = [];
    for (const b of consent.bindings) {
      if (!targets.includes(b.target.result.taskId)) continue;
      const state = check?.(b.target);
      if (state?.kind === "withdraw") continue;
      if (state?.kind === "hold") return;
      bindings.push(state?.kind === "condition" ? { ...b, require: state.require } : b);
    }
    if (bindings.length) return { ...row, merge: { ...consent, bindings } };
  }
});

// The receipt stays immutable. An authorized landing remains subject to follow-ups
// until the write claim, including conditions that arrived after recording.
export const landingConsent = Effect.fn("TeamleadChat.landingConsent")(function* (
  sql: SqlClient.SqlClient,
  session: TeamleadSession,
  task: TeamleadTask,
) {
  const { scope } = session;
  const id = task.landingCheck?.chatMessageId;
  const consent = task.landingCheck?.consent;
  if (!id) return consent;
  const target = task.landingAuthorization;
  const [row] = yield* sql<{
    commandId: CommandId;
  }>`SELECT h.used_by AS commandId FROM teamlead_human_messages h
    WHERE h.lead_id=${scope.leadThreadId} AND h.message_id=${id} AND h.used_by IS NOT NULL
    AND h.stop_epoch=coalesce((SELECT stop_epoch FROM teamlead_delivery_fences WHERE thread_id=h.lead_id),0)
    AND (json_extract(h.decision_json,'$.prior') IS NULL OR EXISTS(
      SELECT 1 FROM orchestration_v2_projection_messages p WHERE p.thread_id=h.lead_id
        AND p.message_id=json_extract(h.decision_json,'$.prior.id') AND p.role='assistant' AND NOT p.streaming
        AND p.updated_at=json_extract(h.decision_json,'$.prior.updated')))`;
  if (!row || !target) return yield* invalidCitation();
  const source = yield* latestMessage(sql, {
    scope,
    expectedRevision: session.revision,
    commandId: row.commandId,
    action: { _tag: "authorizeLanding", target },
  });
  if (
    source?.messageId !== id ||
    source.usedBy !== row.commandId ||
    (source.merge
      ? !source.merge.bindings.some((b) => Equal.equals(b.target, target))
      : source.body.trim() !== decisionWords({ _tag: "authorizeLanding", target }))
  )
    return yield* invalidCitation();
  const state = (yield* restrictions(sql, scope, id, source.sourceId))(target);
  if (state.kind === "preserve") return consent;
  if (state.kind === "condition" && consent)
    return {
      ...consent,
      bindings: consent.bindings.map((b) => ({ ...b, require: state.require })),
    };
  return yield* invalidCitation();
});

export function revalidates(action: TeamleadCommand["action"]) {
  return "planVersion" in action || decisionTask(action) !== undefined;
}

function decisionTask(action: TeamleadCommand["action"]) {
  if ("attempt" in action) return action.attempt.taskId;
  if ("result" in action) return action.result.taskId;
  if ("target" in action) return action.target.result.taskId;
  if (action._tag === "recheckInputs") return action.taskId;
  return undefined;
}

// Check every member of the original decision at preview and again in the write transaction.
export const unchangedDecision = Effect.fn("TeamleadChat.unchangedDecision")(function* (
  sql: SqlClient.SqlClient,
  { scope, action, expectedRevision }: TeamleadCommand,
  message: { revision: number; merge: TeamleadMergeConsent | undefined },
  session: TeamleadSession | null,
) {
  if (
    !session ||
    !Equal.equals(session.scope, scope) ||
    message.revision > expectedRevision ||
    expectedRevision > session.revision
  )
    return false;
  if ("planVersion" in action) {
    if (action._tag === "halt" || action._tag === "resume") {
      if (
        !session.startApproval ||
        session.planVersion !== action.planVersion ||
        !!session.halted !== (action._tag === "resume")
      )
        return false;
    } else if (
      action.planVersion !==
      (session.startApproval ? session.proposedPlanVersion : session.planVersion)
    )
      return false;
    if (message.revision === session.revision) return true;
    // Only worker progress and landing activity can intervene. Even a restored
    // proposal, permission or control state must invalidate the old decision.
    const [row] = yield* sql<{ preserved: number }>`
      SELECT count(*) AS preserved FROM teamlead_history
      WHERE environment_id=${scope.environmentId} AND lead_id=${scope.leadThreadId}
        AND revision > ${message.revision} AND revision <= ${session.revision}
        AND (json_extract(entry_json,'$.change._tag') IN ('attempt','reviewGate','retryHeld','verification','delivery','backup','landingCheck')
          OR (json_extract(entry_json,'$.change._tag')='command'
            AND json_extract(entry_json,'$.change.action._tag') IN ('review','accept','checkLanding','authorizeLanding','revokeLanding')))`;
    return row?.preserved === session.revision - message.revision;
  }
  if (action._tag === "authorizeLanding") {
    if (session.halted) return false;
    for (const { target } of message.merge?.bindings ?? [action]) {
      const task = session.tasks.find((t) => t.taskId === target.result.taskId);
      if (
        !task ||
        userControlled(task) ||
        !accepted(task) ||
        task.inputsChanged ||
        !Equal.equals(task.acceptedResult, target.result) ||
        task.landingCheck?.status !== "ready" ||
        task.landingCheck.landing ||
        !Equal.equals(task.landingCheck.target, target) ||
        (task.landingAuthorization && !task.standingLanding) ||
        !(yield* targetUnchangedSince(sql, session, task.taskId, message.revision))
      )
        return false;
    }
    return true;
  }
  const taskId = decisionTask(action);
  const task = session.tasks.find((t) => t.taskId === taskId);
  if (!task) return false;
  if (
    "attempt" in action &&
    !matchesAttempt(task.currentAttempt, action.attempt) &&
    !matchesAttempt(task.reviewGate?.reviewer ?? null, action.attempt)
  )
    return false;
  if (
    "result" in action &&
    (!matchesAttempt(task.currentAttempt, action.result) ||
      task.currentAttempt.resultSha !== action.result.resultSha)
  )
    return false;
  if (action._tag === "revokeLanding" && !Equal.equals(task.landingAuthorization, action.target))
    return false;
  return yield* targetUnchangedSince(sql, session, task.taskId, message.revision);
});

// Account for every revision. Changing a target or authority and restoring it cannot revive consent.
export const targetUnchangedSince = Effect.fn("TeamleadChat.targetUnchangedSince")(function* (
  sql: SqlClient.SqlClient,
  session: TeamleadSession,
  taskId: TeamleadSession["tasks"][number]["taskId"],
  messageRevision: number,
) {
  const { environmentId, leadThreadId } = session.scope;
  if (stopped((yield* readEpochs(sql, [leadThreadId]))[0])) return false;
  if (messageRevision === session.revision) return true;
  const [row] = yield* sql<{ preserved: number }>`
    SELECT count(*) AS preserved FROM teamlead_history
    WHERE environment_id=${environmentId} AND lead_id=${leadThreadId}
      AND revision > ${messageRevision} AND revision <= ${session.revision}
      AND (
        (json_extract(entry_json,'$.change._tag')='command'
          AND json_extract(entry_json,'$.change.action._tag') IN ('checkLanding','authorizeLanding','revokeLanding')
          AND json_extract(entry_json,'$.change.action.target.result.taskId') != ${taskId}
          AND NOT EXISTS (SELECT 1 FROM json_each(entry_json,'$.change.actor.citation.merge.bindings') binding
            WHERE json_extract(binding.value,'$.target.result.taskId')=${taskId}))
        OR (json_extract(entry_json,'$.change._tag') IN ('attempt','reviewGate','retryHeld','inputConflict','verification','delivery','backup')
          AND coalesce(json_extract(entry_json,'$.change.taskId'),json_extract(entry_json,'$.change.attempt.taskId')) != ${taskId})
        OR (json_extract(entry_json,'$.change._tag')='command'
          AND json_extract(entry_json,'$.change.action._tag') IN ('review','accept','acceptWithoutReview','retry','cancel','decide','attachReviewer','revokeReviewer','answerQuestion','reserveQuestion','releaseQuestion','recheckInputs','takeControl','releaseControl')
          AND coalesce(json_extract(entry_json,'$.change.action.taskId'),json_extract(entry_json,'$.change.action.result.taskId'),json_extract(entry_json,'$.change.action.review.result.taskId'),json_extract(entry_json,'$.change.action.attempt.taskId'),json_extract(entry_json,'$.change.action.decision.taskId')) != ${taskId})
        OR (json_extract(entry_json,'$.change._tag')='landingCheck'
          AND json_extract(entry_json,'$.change.check.target.result.taskId') != ${taskId})
      )`;
  return decisionRevisionMatches(
    messageRevision,
    session.revision,
    taskId,
    row ? [{ from: messageRevision, to: session.revision, taskId, preserved: row.preserved }] : [],
  );
});

// Never interpret a substring or a model's paraphrase as exact confirmation.
export function decisionWords(action: TeamleadCommand["action"]) {
  switch (action._tag) {
    case "approveAndStart":
      return (
        "Approve plan " +
        action.planVersion +
        (action.extend
          ? " and extend team limits to " +
            (action.extend.totalTaskCap ?? "unlimited") +
            " total tasks and " +
            action.extend.maxParallelism +
            " slots"
          : "")
      );
    case "declineProposal":
      return "Decline plan " + action.planVersion;
    case "halt":
      return "Halt team";
    case "resume":
      return "Resume team";
    case "takeControl":
    case "releaseControl":
      return (
        (action._tag === "takeControl" ? "Take" : "Release") +
        " control of " +
        action.attempt.taskId +
        (action.attempt.attemptId.startsWith("review:") ? " reviewer" : " worker")
      );
    case "retry":
      return "Retry " + action.attempt.taskId + (action.notes ? " with notes " + action.notes : "");
    case "cancel":
      return "Cancel " + action.attempt.taskId;
    case "revokeReviewer":
      return "Revoke review for " + action.attempt.taskId;
    case "attachReviewer":
      return (
        "Assign " +
        action.policy.providerInstanceId +
        " " +
        action.policy.model +
        (action.policy.effort ? " effort " + JSON.stringify(action.policy.effort) : "") +
        " to review " +
        action.result.taskId +
        (action.policy.autoAccept ? " with automatic acceptance" : " with manual acceptance")
      );
    case "accept":
      return "Accept result " + action.result.taskId + " " + action.result.resultSha;
    case "acceptWithoutReview":
      return (
        "Accept without independent review " + action.result.taskId + " " + action.result.resultSha
      );
    case "reserveQuestion":
    case "releaseQuestion":
    case "answerQuestion": {
      const target = action.attempt.taskId + " " + action.question.requestId;
      if (action._tag === "reserveQuestion") return "Reserve question " + target;
      if (action._tag === "releaseQuestion") return "Release question " + target;
      const answers = Object.entries(action.answers);
      return (
        "Answer question " +
        target +
        " " +
        (answers.length === 1
          ? answers[0]![0] + " " + answers[0]![1]
          : JSON.stringify(action.answers))
      );
    }
    case "authorizeLanding":
    case "revokeLanding": {
      const t = action.target;
      return [
        action._tag === "authorizeLanding" ? "Authorize" : "Revoke",
        t.operation,
        ...(t.operation === "merge" && t.pullNumber ? ["PR #" + t.pullNumber] : []),
        t.result.taskId,
        t.result.resultSha,
        "to",
        t.repositoryId,
        t.destinationRef,
        "at",
        t.destinationTipSha ?? "new branch",
      ].join(" ");
    }
    case "setPermissions":
      if (action.change === "inherit") return "Use project defaults for this team";
      return (
        (action.mode === "supervised" && !action.change ? "Revoke and halt " : "Set ") +
        action.level +
        " permissions to " +
        action.mode.replace("-", " ") +
        " with " +
        action.retries +
        " retries" +
        (action.totalTaskCap === undefined
          ? ""
          : action.totalTaskCap === null
            ? ", no total task cap"
            : ", total task cap " + action.totalTaskCap) +
        (action.workerCeiling === undefined
          ? ""
          : action.workerCeiling === null
            ? ", automatic capacity"
            : ", worker ceiling " + action.workerCeiling) +
        (action.backupRepositoryId
          ? ", back up isolated worker branches before review to " + action.backupRepositoryId
          : "") +
        (action.publication
          ? " for " + action.publication.repositoryId + " " + action.publication.mergeRef
          : "")
      );
    case "retryBackup":
      return "Retry backup for " + action.attempt.taskId + " attempt " + action.attempt.attemptId;
    case "recheckInputs":
      return "Recheck inputs for " + action.taskId;
    default:
      return undefined;
  }
}

const spokenVersions = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

function planReply(body: string, version: number) {
  const reply = body
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/(?:\.|!{1,3})$/u, "")
    .trimEnd()
    .replace(/^(?:yes|ok|okay|looks good|sounds good)(?: ?[,.!] ?| )/u, "")
    .replace(/^please /u, "")
    .replace(/,? please$/u, "");
  const named =
    /^(?:(?:i )?approve|(?:approve and |go ahead and )?start|go ahead with|proceed with) (?:the )?plan (?:version |v|# ?)?(\d+|[a-z]+)$/u.exec(
      reply,
    );
  if (named) {
    return named[1] === String(version) || named[1] === spokenVersions[version - 1]
      ? "named"
      : undefined;
  }
  return /^(?:go ahead|start it|(?:approve|start|go ahead with|proceed with) the plan)$/u.test(
    reply,
  )
    ? "short"
    : undefined;
}

function competingPlanDecision(session: TeamleadSession, currentPlan: TeamleadStoredPlan | null) {
  if (!session.startApproval) return false;
  if (!currentPlan) return true;
  const progress = teamleadProgress(session, currentPlan);
  return session.tasks.some((task) => {
    const state = progress.tasks.get(task.taskId);
    return (
      state?.kind === "lead" ||
      state?.kind === "user" ||
      (task.landingCheck?.status === "ready" && !task.landingCheck.landing) ||
      task.currentAttempt?.questions.some((q) => q.status === "pending")
    );
  });
}

// A short reply needs a question about this version in the conversation itself.
// A pending plan alone cannot tell us what the person is saying "go ahead" to.
export const confirmsPlan = Effect.fn("TeamleadChat.confirmsPlan")(function* (
  sql: SqlClient.SqlClient,
  command: TeamleadCommand,
  message: { messageId: MessageId; body: string },
  session: TeamleadSession | null,
  currentPlan: TeamleadStoredPlan | null,
) {
  const { action } = command;
  if (
    action._tag !== "approveAndStart" ||
    !session ||
    session.halted ||
    action.planVersion !==
      (session.startApproval ? session.proposedPlanVersion : session.planVersion)
  )
    return false;
  if (action.extend) return confirmsExact(message.body, decisionWords(action)!);
  const reply = planReply(message.body, action.planVersion);
  if (reply !== "short") return reply === "named";
  if (competingPlanDecision(session, currentPlan)) return false;
  const [prior] = yield* sql<{ text: string }>`
    SELECT json_extract(m.payload_json,'$.text') AS text
    FROM teamlead_human_messages h
    JOIN orchestration_v2_projection_messages m ON m.thread_id=h.lead_id
      AND m.message_id=json_extract(h.decision_json,'$.prior.id')
      AND m.updated_at=json_extract(h.decision_json,'$.prior.updated')
    WHERE h.message_id=${message.messageId} AND m.role='assistant' AND NOT m.streaming`;
  if (!prior) return false;
  return asksToStart(prior.text, action.planVersion);
});

function asksToStart(text: string, version: number) {
  // A blank line ends a paragraph. A single line break can wrap a choice or negation.
  const question = text
    .trim()
    .split(/\n[ \t\r]*\n|[.!]\s/u)
    .at(-1)!
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/^\*\*(.+)\*\*$/u, "$1");
  const match =
    /^(?:(?:shall|should) i |(?:do you want|would you like) me to )?(?:approve and start|start|go ahead with) plan (\d+)\?$/u.exec(
      question,
    );
  return text.indexOf("?") === text.lastIndexOf("?") && match?.[1] === String(version);
}

export function confirmsExact(quote: string, words: string) {
  return (
    quote === words ||
    (/^(?:Decline plan [0-9]+|(?:Halt|Resume) team)$/u.test(words) && quote === words + ".")
  );
}

export const invalidCitation = () =>
  new TeamleadError({
    code: "forbidden",
    message: "Use the matching explicit client message once for this unchanged decision.",
  });

export const consume = Effect.fn("TeamleadChat.consume")(function* (
  sql: SqlClient.SqlClient,
  command: TeamleadCommand,
  actor: TeamleadActor,
  session: TeamleadSession | null,
  currentPlan: TeamleadStoredPlan,
) {
  const citation = actor.citation;
  if (!citation) return;
  const message = yield* latestMessage(sql, command);
  const words = decisionWords(command.action);
  if (
    !message ||
    message.usedBy !== null ||
    actor.kind !== "user" ||
    actor.id !== message.sessionId ||
    citation.messageId !== message.messageId ||
    !words ||
    !Equal.equals(message.merge, citation.merge) ||
    (message.merge
      ? citation.quote !== message.body ||
        !message.merge.bindings.some(
          (b) =>
            command.action._tag === "authorizeLanding" &&
            Equal.equals(b.target, command.action.target),
        )
      : command.action._tag === "approveAndStart"
        ? citation.quote !== message.body ||
          !(yield* confirmsPlan(sql, command, message, session, currentPlan))
        : citation.quote !== message.body.trim() || !confirmsExact(citation.quote, words))
  )
    return yield* invalidCitation();
  if (
    revalidates(command.action) &&
    (actor.grant || !(yield* unchangedDecision(sql, command, message, session)))
  )
    return yield* invalidCitation();
  yield* sql`UPDATE teamlead_human_messages SET used_by=${command.commandId},
    decision_json=json_set(decision_json,'$.recorded',json(${yield* encodeSnapshot(message.merge ?? null)})) WHERE message_id=${message.messageId}`;
});

// The orchestrator stages a person's answer and records the citation in the same commit.
export const answerCommit = Context.Reference<
  | {
      commandId: CommandId;
      threadId: ThreadId;
      requestId: string;
      record: Effect.Effect<void, TeamleadError>;
    }
  | undefined
>("t3/teamlead/answerCommit", { defaultValue: () => undefined });
