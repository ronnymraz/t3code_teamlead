import {
  AuthOrchestrationOperateScope,
  type CommandId,
  MessageId,
  TeamleadError,
  type TeamleadFollowUpResolution,
  type TeamleadFollowUpResult,
  TeamleadLandingTarget,
  TeamleadMergeConsent,
  type TeamleadScope,
  type TeamleadSession,
  TeamleadStoredFollowUpResolution,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { canApproveTeamlead } from "../auth/EnvironmentAuth.ts";
import {
  type DecisionTarget,
  type FollowUp,
  type Interpretation,
  transition,
  restriction,
} from "./TeamleadPendingDecision.ts";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

export const fingerprint = (body: string) =>
  Digest.Digest.use((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(body))).pipe(
    Effect.map(Hex.encode),
    Effect.provide(Digest.layerWebCrypto),
  );

const Candidate = Schema.Struct({
  approvalId: MessageId,
  sourceId: Schema.NullOr(Schema.String),
  sessionId: Schema.String,
  revision: Schema.Int,
  planVersion: Schema.Int,
  digest: Schema.String,
  replyTo: Schema.NullOr(MessageId),
  binding: Schema.optionalKey(TeamleadMergeConsent.fields.bindings.value),
  landing: Schema.optionalKey(TeamleadLandingTarget),
});
type Candidate = typeof Candidate.Type;
const decodeCandidates = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Candidate)));
const decodeResolution = Schema.decodeEffect(
  Schema.fromJsonString(TeamleadStoredFollowUpResolution),
);
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const invalid = () =>
  new TeamleadError({
    code: "forbidden",
    message:
      "Refresh pending chat follow-ups and use only their current message, reply and target IDs.",
  });

function target(scope: TeamleadScope, c: Candidate): DecisionTarget {
  const quote = c.sourceId ? c.sourceId + ":" + c.digest : c.digest;
  return {
    scope,
    revision: c.revision,
    planVersion: c.planVersion,
    actor: {
      kind: "user",
      id: c.sessionId,
      citation: { messageId: c.approvalId, quote },
    },
    replyTo: c.replyTo && { messageId: c.replyTo, quote },
    target:
      c.binding ??
      (c.landing ? { _tag: "authorizeLanding", target: c.landing } : { confirmation: c.digest }),
  };
}

type Source = {
  approvalId: MessageId;
  sourceId: string | null;
  sessionId: string;
  revision: number;
  digest: string;
  planVersion: number;
  replyTo: MessageId | null;
  merge: string | null;
  landing: string | null;
  members: string;
  usedBy: string | null;
  operation: string;
};
const decodeMerge = Schema.decodeEffect(Schema.fromJsonString(TeamleadMergeConsent));
const decodeLanding = Schema.decodeEffect(Schema.fromJsonString(TeamleadLandingTarget));
const decodeMembers = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

// Capture members before the next message can change the group or the active plan.
// Store fingerprints instead of duplicating chat text in the decision log.
export const stage = Effect.fn("TeamleadChat.stage")(function* (
  sql: SqlClient.SqlClient,
  session: TeamleadSession,
  input: Pick<FollowUp["message"], "messageId" | "commandId" | "sessionId" | "text">,
  updated: string,
  prior: { id: string; updated: string } | undefined,
  validReply: boolean,
  stop: "all" | "merge" | undefined,
) {
  const lead = session.scope.leadThreadId;
  const recorded = session.tasks.flatMap((t) =>
    t.landingAuthorization && t.landingCheck?.chatMessageId ? [t.landingCheck.chatMessageId] : [],
  );
  const rows =
    yield* sql<Source>`SELECT message_id AS approvalId, session_id AS sessionId,revision,body AS digest,
    json_extract(decision_json,'$.commandId') AS sourceId,coalesce(json_extract(decision_json,'$.planVersion'),${session.planVersion}) AS planVersion,
    json_extract(decision_json,'$.prior.id') AS replyTo, json_extract(decision_json,'$.merge') AS merge,
    json_extract(decision_json,'$.landing') AS landing, json_extract(decision_json,'$.targets') AS members,
    used_by AS usedBy,json_extract(decision_json,'$.operation') AS operation FROM teamlead_human_messages
    WHERE lead_id=${lead} AND decision_json IS NOT NULL
      AND (json_extract(decision_json,'$.operation') IN ('plan','exact') OR json_array_length(decision_json,'$.targets')>0)
      AND (
      (used_by IS NULL AND coalesce(json_extract(decision_json,'$.retired'),0)=0 AND
      stop_epoch=coalesce((SELECT stop_epoch FROM teamlead_delivery_fences WHERE thread_id=${lead}),0))
      OR message_id IN (SELECT value FROM json_each(${yield* encode(recorded)}))) ORDER BY rowid`;
  const candidates: Candidate[] = [];
  for (const { merge, landing, members, usedBy, operation, ...source } of rows) {
    if (stop === "merge" && operation !== "merge") continue;
    const active = yield* decodeMembers(members);
    const matches = (t: TeamleadLandingTarget) =>
      usedBy
        ? session.tasks.some(
            (task) =>
              task.landingCheck?.chatMessageId === source.approvalId &&
              Equal.equals(task.landingAuthorization, t),
          )
        : active.includes(t.result.taskId);
    if (merge) {
      for (const binding of (yield* decodeMerge(merge)).bindings)
        if (matches(binding.target)) candidates.push({ ...source, binding });
    } else if (landing) {
      const t = yield* decodeLanding(landing);
      if (matches(t)) candidates.push({ ...source, landing: t });
    } else if (!usedBy) candidates.push(source);
  }
  if (!candidates.length) return;
  const [row] = yield* sql<{ sequence: number }>`INSERT INTO teamlead_chat_followups
    (lead_id,message_id,command_id,session_id,body,updated,reply_id,reply_updated,candidates)
    VALUES(${lead},${input.messageId},${input.commandId},${input.sessionId},${yield* fingerprint(input.text)},${updated},
      ${prior?.id ?? null},${validReply ? (prior?.updated ?? null) : "invalid"},${yield* encode(candidates)})
    ON CONFLICT(command_id) DO NOTHING RETURNING sequence`;
  if (row && stop) {
    const resolution: TeamleadFollowUpResolution = {
      sequence: row.sequence,
      messageId: input.messageId,
      replyTo: prior ? MessageId.make(prior.id) : null,
      kind: "withdraw",
      targets: candidates.map((_, i) => i + 1),
    };
    yield* sql`UPDATE teamlead_chat_followups SET resolution=${yield* encode(resolution)} WHERE sequence=${row.sequence}`;
  }
});

function interpret(f: FollowUp, result: TeamleadFollowUpResolution): Interpretation | undefined {
  const pick = (indices: readonly number[]) => indices.flatMap((i) => f.candidates[i - 1] ?? []);
  const { kind, require, clarifies } = result;
  const targets = pick(result.targets);
  if (new Set(targets).size !== result.targets.length || (kind === "condition") !== !!require)
    return;
  const clarification = clarifies
    ? { clarifies: { ...clarifies, targets: pick(clarifies.targets) } }
    : {};
  if (clarifies && new Set(clarification.clarifies?.targets).size !== clarifies.targets.length)
    return;
  if (kind === "unrelated") return targets.length ? undefined : { kind, ...clarification };
  if (kind === "condition")
    return targets.every((t) => "pullNumber" in t.target)
      ? { kind, targets, require: require!, ...clarification }
      : undefined;
  if (kind === "narrow") return { kind, keep: targets, ...clarification };
  return { kind, targets, ...clarification };
}

const load = Effect.fn("TeamleadChat.loadFollowUps")(function* (
  sql: SqlClient.SqlClient,
  scope: TeamleadScope,
  approvalId?: MessageId,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql<{
    messageId: MessageId;
    sequence: number;
    commandId: CommandId;
    sessionId: string;
    replyTo: MessageId | null;
    digest: string;
    superseded: number;
    text: string | null;
    subject: string | null;
    candidates: string;
    resolution: string | null;
  }>`SELECT f.message_id AS messageId,f.sequence,f.command_id AS commandId,f.session_id AS sessionId,
    f.reply_id AS replyTo,f.body AS digest,f.superseded,json_extract(m.payload_json,'$.text') AS text,
    a.subject,f.candidates,f.resolution
    FROM teamlead_chat_followups f
    LEFT JOIN orchestration_v2_projection_messages m ON m.message_id=f.message_id AND m.thread_id=f.lead_id
      AND m.role='user' AND m.updated_at=f.updated AND json_extract(m.payload_json,'$.createdBy')='user'
      AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
      AND json_extract(m.payload_json,'$.senderThreadId') IS NULL
      AND json_extract(m.payload_json,'$.linkedSender') IS NULL
      AND json_extract(m.payload_json,'$.context.guest') IS NULL
      AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
      AND json_extract(m.payload_json,'$.notification') IS NULL
      AND json_extract(m.payload_json,'$.delegatedCompletion') IS NULL
      AND (f.reply_updated IS NULL OR EXISTS (SELECT 1 FROM orchestration_v2_projection_messages p
        WHERE p.message_id=f.reply_id AND p.thread_id=f.lead_id AND p.rowid<m.rowid AND p.role='assistant'
          AND p.updated_at=f.reply_updated AND NOT p.streaming))
    LEFT JOIN auth_sessions a ON a.session_id=f.session_id AND a.revoked_at IS NULL AND a.expires_at>${now}
      AND EXISTS(SELECT 1 FROM json_each(a.scopes) WHERE value=${AuthOrchestrationOperateScope})
    WHERE f.lead_id=${scope.leadThreadId}
      AND EXISTS(SELECT 1 FROM teamlead_sessions WHERE lead_id=f.lead_id AND environment_id=${scope.environmentId})
    AND (f.superseded=0 OR json_extract(f.resolution,'$.kind') IN ('condition','withdraw','replace','narrow','ambiguous'))
    ${approvalId ? sql`AND EXISTS(SELECT 1 FROM json_each(f.candidates) WHERE json_extract(value,'$.approvalId')=${approvalId})` : sql`AND (f.resolution IS NULL OR json_extract(f.resolution,'$.kind') IN ('withdraw','replace','narrow','ambiguous') OR json_extract(f.resolution,'$.clarifies') IS NOT NULL)`}
    ORDER BY sequence`;
  const entries = [];
  for (const row of rows) {
    const { sequence, messageId, sessionId, commandId, text, replyTo, subject } = row;
    const candidates = yield* decodeCandidates(row.candidates);
    const valid =
      !!subject &&
      canApproveTeamlead({ subject, scopes: [AuthOrchestrationOperateScope] }) &&
      text !== null &&
      (yield* fingerprint(text)) === row.digest;
    const followUp: FollowUp = {
      scope,
      sequence,
      candidates: candidates.map((c) => target(scope, c)),
      message: {
        threadId: scope.leadThreadId,
        messageId,
        sessionId,
        commandId,
        text: text ?? "",
        canApprove: false,
        replies: [],
      },
    };
    const result = row.resolution ? yield* decodeResolution(row.resolution) : undefined;
    const interpretation = result ? interpret(followUp, result) : undefined;
    entries.push({
      followUp,
      replyTo,
      candidates,
      valid,
      result,
      interpretation,
      superseded: !!row.superseded,
    });
  }
  return entries;
});

export const followUps = Effect.fn("TeamleadChat.followUps")(function* (
  sql: SqlClient.SqlClient,
  scope: TeamleadScope,
  resolution?: TeamleadFollowUpResolution,
) {
  const entries = yield* load(sql, scope);
  const ids = new Set(entries.flatMap((e) => e.candidates.map((c) => c.approvalId)));
  const now = DateTime.formatIso(yield* DateTime.now);
  const sources = ids.size
    ? yield* sql<{
        id: MessageId;
        sourceId: string | null;
        quote: string;
        members: string;
        subject: string;
        digest: string;
      }>`
    SELECT h.message_id AS id,json_extract(h.decision_json,'$.commandId') AS sourceId,
      json_extract(m.payload_json,'$.text') AS quote,h.body AS digest,a.subject,
      CASE WHEN h.used_by IS NULL THEN json_extract(h.decision_json,'$.targets')
        ELSE (SELECT json_group_array(json_extract(t.value,'$.taskId'))
          FROM teamlead_sessions s,json_each(s.state_json,'$.tasks') t WHERE s.lead_id=h.lead_id
          AND json_extract(t.value,'$.landingCheck.chatMessageId')=h.message_id
          AND json_extract(t.value,'$.landingAuthorization') IS NOT NULL) END AS members
    FROM teamlead_human_messages h JOIN orchestration_v2_projection_messages m
      ON h.message_id=m.message_id AND h.lead_id=m.thread_id AND m.role='user'
    JOIN auth_sessions a ON a.session_id=h.session_id AND a.revoked_at IS NULL AND a.expires_at>${now}
      AND EXISTS(SELECT 1 FROM json_each(a.scopes) WHERE value=${AuthOrchestrationOperateScope})
    WHERE h.lead_id=${scope.leadThreadId} AND coalesce(json_extract(h.decision_json,'$.retired'),0)=0
      AND h.stop_epoch=coalesce((SELECT stop_epoch FROM teamlead_delivery_fences WHERE thread_id=h.lead_id),0)
      AND coalesce(json_extract(h.decision_json,'$.updated'),m.updated_at)=m.updated_at
      AND (h.used_by IS NULL OR json_array_length(members)>0)
      AND h.message_id IN (SELECT value FROM json_each(${yield* encode([...ids])}))`
    : [];
  const live = new Map<
    MessageId,
    { sourceId: string | null; quote: string; digest: string; members: readonly string[] }
  >();
  for (const source of sources)
    if (
      canApproveTeamlead({ subject: source.subject, scopes: [AuthOrchestrationOperateScope] }) &&
      source.digest === (yield* fingerprint(source.quote))
    )
      live.set(source.id, { ...source, members: yield* decodeMembers(source.members) });
  const resolved = entries.flatMap(({ followUp, interpretation }) =>
    interpretation ? [{ followUp, interpretation }] : [],
  );
  const current = (c: Candidate) => {
    const row = live.get(c.approvalId);
    const landing = c.binding?.target ?? c.landing;
    return row?.sourceId === c.sourceId &&
      row.digest === c.digest &&
      (!landing || row.members.includes(landing.result.taskId)) &&
      restriction(resolved, target(scope, c)).kind !== "withdraw"
      ? row
      : undefined;
  };
  const clarified = (sequence: number, target: DecisionTarget) =>
    entries.some(
      (e) =>
        e.valid &&
        e.interpretation?.clarifies?.sequence === sequence &&
        e.interpretation.clarifies.targets.some((p) => Equal.equals(target, p)),
    );
  if (resolution) {
    const entry = entries.find((e) => e.followUp.sequence === resolution.sequence);
    if (
      !entry?.valid ||
      !entry.candidates.some(current) ||
      [...resolution.targets, ...(resolution.clarifies?.targets ?? [])].some(
        (i) => !entry.candidates[i - 1] || !current(entry.candidates[i - 1]!),
      ) ||
      entry.followUp.message.messageId !== resolution.messageId ||
      entry.replyTo !== resolution.replyTo ||
      entry.result
    )
      return yield* invalid();
    const { followUp } = entry;
    const interpretation = interpret(followUp, resolution);
    const open = transition([], { followUp });
    if (!interpretation || transition(open, { followUp, interpretation }) === open)
      return yield* invalid();
    const clarify = interpretation.clarifies;
    if (clarify) {
      const earlier = entries.find((e) => e.followUp.sequence === clarify.sequence);
      const prior = earlier?.interpretation;
      if (
        !earlier?.valid ||
        earlier.followUp.message.messageId !== clarify.messageId ||
        clarify.sequence >= followUp.sequence ||
        prior?.kind !== "ambiguous" ||
        !clarify.targets.every(
          (t) => !clarified(clarify.sequence, t) && prior.targets.some((p) => Equal.equals(p, t)),
        )
      )
        return yield* invalid();
    }
    yield* sql`UPDATE teamlead_chat_followups SET resolution=${yield* encode(resolution)} WHERE sequence=${resolution.sequence} AND resolution IS NULL`;
    entry.result = resolution;
    entry.interpretation = interpretation;
    resolved.push({ followUp, interpretation });
  }
  const pending: TeamleadFollowUpResult["pending"][number][] = [];
  for (const { followUp, replyTo, candidates, valid, result, interpretation } of entries) {
    if (!valid || (result && result.kind !== "ambiguous")) continue;
    const ambiguous =
      interpretation?.kind === "ambiguous"
        ? interpretation.targets
            .filter((t) => !clarified(followUp.sequence, t))
            .map((t) => followUp.candidates.indexOf(t) + 1)
            .filter((i) => current(candidates[i - 1]!))
        : undefined;
    if (ambiguous && !ambiguous.length) continue;
    const choices = [];
    for (const [i, c] of candidates.entries()) {
      const row = current(c);
      if (!row) continue;
      const landing = c.binding?.target ?? c.landing;
      choices.push({
        index: i + 1,
        approvalId: c.approvalId,
        quote: row.quote,
        replyTo: c.replyTo,
        planVersion: c.planVersion,
        ...(landing && { landing }),
      });
    }
    if (!choices.length) continue;
    pending.push({
      messageId: followUp.message.messageId,
      sequence: followUp.sequence,
      text: followUp.message.text,
      replyTo,
      candidates: choices,
      ...(ambiguous && { ambiguous }),
    });
  }
  return { pending };
});

export const restrictions = Effect.fn("TeamleadChat.restrictions")(function* (
  sql: SqlClient.SqlClient,
  scope: TeamleadScope,
  approvalId: MessageId,
  sourceId: string | null,
) {
  const entries = yield* load(sql, scope, approvalId);
  const active = entries.filter((e) =>
    e.candidates.some((c) => c.approvalId === approvalId && c.sourceId === sourceId),
  );
  const history = active.map(({ followUp, interpretation, valid, superseded }) =>
    (valid || superseded) && interpretation ? { followUp, interpretation } : { followUp },
  );
  return (landing?: TeamleadLandingTarget) => {
    const candidate = active
      .flatMap((e) => e.candidates)
      .find(
        (c) =>
          c.approvalId === approvalId &&
          (!landing ||
            (!c.binding && !c.landing) ||
            Equal.equals(c.binding?.target ?? c.landing, landing)),
      );
    return candidate
      ? restriction(history, target(scope, candidate))
      : ({ kind: "preserve" } as const);
  };
});
