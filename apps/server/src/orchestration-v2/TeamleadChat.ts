import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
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
  TeamleadMergeConsent,
  type EnvironmentId,
  type TeamleadActor,
  type TeamleadCommand,
  TeamleadError,
  type TeamleadSession,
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
export const submission = Context.Reference<Submission | undefined>("t3/teamlead/submission", {
  defaultValue: () => undefined,
});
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

function referencedTasks(body: string, plan: TeamleadStoredPlan, session: TeamleadSession) {
  const pulls = new Set<number>();
  const steps = new Set<number>();
  // A continued "#21" inherits the namespace of the preceding PR or step.
  const remaining = body
    .toLowerCase()
    .replace(
      /(?:\b(prs?|pull requests?|tasks?|steps?)\s*#?|#)\s*\d+\b(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|or)\s+)#?\d+\b)*/gu,
      (list, label: string | undefined) => {
        const numbers = label?.startsWith("t") || label?.startsWith("s") ? steps : pulls;
        for (const [value] of list.matchAll(/\d+/gu)) numbers.add(Number(value));
        return " ";
      },
    );
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/[\s,!?;()`"“”]+/gu, " ")
      .replace(/[.:]+(?= |$)/gu, "")
      .trim();
  const tokens = " " + normalize(remaining) + " ";
  const names = (name: string) => tokens.includes(" " + normalize(name) + " ");
  return plan.tasks
    .filter(({ taskId, title }, i) => {
      const task = session.tasks.find((t) => t.taskId === taskId);
      const target = task?.landingCheck?.target;
      const number = target?.operation === "merge" && target.pullNumber;
      const branch = task?.currentAttempt?.resultIdentity?.branch;
      return (
        steps.has(i + 1) ||
        (number && pulls.has(number)) ||
        (branch && (names(branch) || names("refs/heads/" + branch))) ||
        names(taskId) ||
        names(title)
      );
    })
    .map((t) => t.taskId);
}

// An objection or new prerequisite can stand alone, including in a spoken follow-up.
// Match the directive independently of explanations, politeness and trailing clauses.
function holdsDecision(text: string) {
  return (
    /\b(?:abort|skip|cancel|hold|halt|stop|pause|wait|hang on|revoke|withdraw|retract|postpone|defer|delay|changed my mind|scratch that|forget (?:it|that)|take (?:it|that) back|never ?mind)\b/u.test(
      text,
    ) ||
    /^(?:but |and )?(?:if|once|after|when|before|until)\b/u.test(text) ||
    /\b(?:only (?:if|when|once|after)|unless|provided (?:that|we)|on condition|not (?:yet|now|until|before|anymore))\b/u.test(
      text,
    ) ||
    /\b(?:let['’]s not|do not|don['’]t|no)(?=$|[,.!?;]| (?:please|do|go|proceed|thanks|more|longer|just yet|for now|right now)\b)/u.test(
      text,
    )
  );
}

function withdrawal(text: string) {
  return (
    holdsDecision(text) ||
    /\b(?:instead|scratch|leave|never|not|no|unmerged|don['’]t)\b/u.test(text)
  );
}

// Resolve informational sentences before collecting targets. A status question about one PR
// and a changed instruction about another can arrive in the same client message.
function concernsDecision(sentence: string) {
  if (
    /^(?:(?:can|could|would) you (?:please )?(?:explain|tell me|check|show me|confirm) |(?:please )?(?:explain|tell me|show me) )(?:why|whether|if|what|when|how|the status)\b/u.test(
      sentence,
    ) &&
    !/[,;] /u.test(sentence)
  )
    return false;
  if (
    /^(?:why|what|where|when|who|how|is|are|has|have|did|does|do we|should|will|was|were)\b/u.test(
      sentence,
    ) &&
    (sentence.endsWith("?") || !withdrawal(sentence))
  )
    return false;
  if (withdrawal(sentence)) return true;
  if (
    sentence.endsWith("?") ||
    /^(?:thanks for|checking on|any (?:updates?|news)|status of|tell me about|i (?:saw|noticed|mentioned)|just mentioning)\b/u.test(
      sentence,
    )
  )
    return false;
  return !/^(?:the )?(?:merge|push|plan|(?:pr|task|step) #?[\w.:-]+) (?:is|was|has been) (?:ready|open|pending|blocked|complete|running|slow|green|red)\b/u.test(
    sentence,
  );
}

function pendingConflict(
  body: string,
  plan: TeamleadStoredPlan,
  session: TeamleadSession,
  focus: readonly string[],
) {
  const text = body
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .split(/(?<=[.!?;]) /u)
    .filter(concernsDecision)
    .join(" ")
    .replace(/[.!]+$/u, "")
    .trim();
  if (!text) return;
  const operations = [
    ...(/\b(?:(?:un)?merg(?:e[ds]?|ing)|land(?:ing)?)\b/u.test(text) ? ["merge"] : []),
    ...(/\b(?:push(?:ed|ing)?|publish(?:ed|ing)?|publication)\b/u.test(text) ? ["push"] : []),
    ...(/\bcherry[- ]pick(?:ing)?\b/u.test(text) ? ["cherry-pick"] : []),
    ...(/\b(?:start(?:ing)?|plan)\b/u.test(text) ? ["plan"] : []),
    ...(/\baccept(?:ing|ance)?\b/u.test(text) ? ["exact"] : []),
  ];
  // A short task ID like "a" can also be the article in "wait a moment".
  const mentioned = referencedTasks(
    text.replace(/\ba (?:moment|minute|second|bit)\b/gu, " "),
    plan,
    session,
  );
  const named = /(?:\b(?:prs?|pull requests?|tasks?|steps?)\s*#?|#)\s*\d+\b/u.test(text);
  if (!mentioned.length && named) return;
  if (!operations.length) {
    const reminder = /^(?:please )?(?:don['’]t|do not) forget to (.+)$/u.exec(text);
    if (reminder && !withdrawal(reminder[1]!)) return;
    if (!mentioned.length) {
      if (!holdsDecision(text)) return;
      return { operations, tasks: /\b(?:all|everything|the team)\b/u.test(text) ? [] : focus };
    }
    if (/^(?:(?:pr|pull request|task|step) )?#?[\w.:-]+$/u.test(text)) return;
    if (!named && !withdrawal(text)) return;
  }
  const tasks =
    !mentioned.length && /\b(?:it|that|this|them|those|these)\b/u.test(text) ? focus : mentioned;
  return { operations, tasks };
}

const fingerprint = (body: string) =>
  Digest.Digest.use((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(body))).pipe(
    Effect.map(Hex.encode),
    Effect.provide(Digest.layerWebCrypto),
  );
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeConsent = Schema.decodeEffect(Schema.fromJsonString(TeamleadMergeConsent));
export const recordSubmission = Effect.fn("TeamleadChat.recordSubmission")(function* (
  sql: SqlClient.SqlClient,
  leadId: ThreadId,
  commandId: CommandId,
  read: typeof readTeam,
) {
  const input = yield* submission;
  if (!input || input.threadId !== leadId || input.commandId !== commandId) return;
  const body = input.text.trim();
  if (!body) return;
  const duplicate =
    yield* sql`SELECT 1 FROM teamlead_human_messages WHERE message_id=${input.messageId}`;
  if (duplicate.length) return;
  const [row] = yield* sql<{
    environmentId: EnvironmentId;
  }>`SELECT environment_id AS environmentId FROM teamlead_sessions WHERE lead_id=${leadId}`;
  if (!row) return;
  const scope = { environmentId: row.environmentId, leadThreadId: leadId };
  const team = yield* read(sql, scope);
  if (!team?.plan) return;
  const { session, plan } = team;
  const reply = input.replies?.[0];
  const [prior] = yield* sql<{ text: string; id: string; updated: string }>`
    SELECT json_extract(m.payload_json,'$.text') AS text,m.message_id AS id,m.updated_at AS updated
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_messages own ON own.thread_id=m.thread_id AND own.message_id=${input.messageId}
    WHERE m.thread_id=${leadId} AND m.rowid<own.rowid AND m.updated_at<=own.created_at
      AND ${reply ? sql`m.message_id=${reply.messageId}` : sql`m.rowid=(SELECT max(rowid) FROM orchestration_v2_projection_messages WHERE thread_id=${leadId} AND rowid<own.rowid)`}
      AND m.role='assistant' AND NOT m.streaming`;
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
  const planDecision =
    !!planReply(body, session.proposedPlanVersion ?? session.planVersion) ||
    /^decline plan /iu.test(body);
  const operation = merge ? "merge" : (landing?.operation ?? (planDecision ? "plan" : "exact"));
  const targets =
    merge?.bindings.map((b) => b.target.result.taskId) ?? (landing ? [landing.result.taskId] : []);
  const conflict =
    targets.length || (canApprove && planDecision)
      ? { operations: [operation], tasks: targets }
      : pendingConflict(body, plan, session, context.focus);
  if (conflict) {
    const { operations: affected, tasks: conflicts } = conflict;
    yield* sql`DELETE FROM teamlead_human_messages WHERE lead_id=${leadId} AND used_by IS NULL
      AND (json_extract(decision_json,'$.operation') IS NULL OR (
        (${Number(!affected.length)} OR json_extract(decision_json,'$.operation') IN (SELECT value FROM json_each(${yield* encodeSnapshot(affected)})))
        AND (${Number(!conflicts.length)} OR (${Number(affected.includes("plan"))} AND json_extract(decision_json,'$.plan')=1)
          OR EXISTS(SELECT 1 FROM json_each(decision_json,'$.targets') WHERE value IN (SELECT value FROM json_each(${yield* encodeSnapshot(conflicts)}))))))`;
  }
  if (
    !canApprove ||
    (!targets.length &&
      !planDecision &&
      !/^(?:decline|halt|resume|take|release|retry|cancel|revoke|assign|accept|reserve|answer|set|recheck)\b/iu.test(
        body,
      ))
  )
    return;
  const epoch = (yield* readEpochs(sql, [leadId]))[0]!;
  const snapshot = yield* encodeSnapshot({
    operation,
    targets: operation === "exact" ? referencedTasks(body, plan, session) : targets,
    merge,
    plan: planDecision,
    ...(merge &&
      prior &&
      /^(?:yes\b|.*\b(?:it|them|these|those|both|that|this)\b)/iu.test(body) && {
        prior: { id: prior.id, updated: prior.updated },
      }),
  });
  yield* sql`INSERT INTO teamlead_human_messages(message_id,lead_id,session_id,project_id,revision,body,decision_json,stop_epoch)
    SELECT m.message_id,m.thread_id,${input.sessionId},t.project_id,s.revision,${yield* fingerprint(input.text)},${snapshot},${epoch.stop}
    FROM orchestration_v2_projection_messages m JOIN teamlead_sessions s ON s.lead_id=m.thread_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
    WHERE m.thread_id=${leadId} AND m.message_id=${input.messageId} AND m.role='user'
    AND json_extract(m.payload_json,'$.text')=${input.text}
    AND json_extract(m.payload_json,'$.createdBy')='user'
    AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
    AND json_extract(m.payload_json,'$.context.guest') IS NULL
    AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
    AND json_extract(m.payload_json,'$.notification') IS NULL
    AND json_extract(m.payload_json,'$.delegatedCompletion') IS NULL
    ON CONFLICT(message_id) DO NOTHING`;
  yield* sql`DELETE FROM teamlead_human_messages WHERE rowid IN (
    SELECT rowid FROM teamlead_human_messages WHERE lead_id=${leadId} AND used_by IS NULL ORDER BY rowid DESC LIMIT -1 OFFSET 64)`;
});

// A landing retry needs its original citation to match the receipt. A consumed message
// can never authorize a new command, even if the same command id is supplied.
export const latestMessage = Effect.fn("TeamleadChat.latestMessage")(function* (
  sql: SqlClient.SqlClient,
  { scope, action, expectedRevision, commandId }: TeamleadCommand,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const [row] = yield* sql<{
    messageId: MessageId;
    sessionId: string;
    subject: string;
    body: string;
    usedBy: string | null;
    revision: number;
    consent: string | null;
    fingerprint: string;
  }>`
    SELECT json_extract(h.decision_json,'$.merge') AS consent,a.subject,h.message_id AS messageId,h.session_id AS sessionId,json_extract(m.payload_json,'$.text') AS body,h.body AS fingerprint,h.revision,h.used_by AS usedBy
    FROM teamlead_human_messages h
    JOIN orchestration_v2_projection_messages m ON m.thread_id=h.lead_id AND m.message_id=h.message_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=h.lead_id AND t.project_id=h.project_id
    JOIN orchestration_v2_projection_runs r ON r.thread_id=m.thread_id AND r.run_id=m.run_id
    AND r.status IN ('preparing','starting','running','waiting','completed')
    JOIN auth_sessions a ON a.session_id=h.session_id
    WHERE h.lead_id=${scope.leadThreadId}
    AND (h.used_by=${commandId} OR (h.used_by IS NULL
      AND h.stop_epoch=coalesce((SELECT stop_epoch FROM teamlead_delivery_fences WHERE thread_id=h.lead_id),0)
      AND (json_extract(h.decision_json,'$.prior') IS NULL OR EXISTS(
        SELECT 1 FROM orchestration_v2_projection_messages prior WHERE prior.thread_id=h.lead_id
        AND prior.message_id=json_extract(h.decision_json,'$.prior.id')
        AND prior.updated_at=json_extract(h.decision_json,'$.prior.updated')))
      AND ${
        action._tag === "authorizeLanding"
          ? sql`h.revision<=${expectedRevision} AND coalesce(json_extract(h.decision_json,'$.operation'),${action.target.operation})=${action.target.operation} AND EXISTS(SELECT 1 FROM json_each(h.decision_json,'$.targets') WHERE value=${action.target.result.taskId})`
          : action._tag === "approveAndStart"
            ? sql`h.revision=${expectedRevision} AND h.rowid=(SELECT max(rowid) FROM teamlead_human_messages WHERE lead_id=h.lead_id AND revision=h.revision AND json_extract(decision_json,'$.plan')=1)`
            : sql`h.revision=${expectedRevision} AND (trim(json_extract(m.payload_json,'$.text'))=${decisionWords(action) ?? ""} OR trim(json_extract(m.payload_json,'$.text'))=${(decisionWords(action) ?? "") + "."})`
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
  )
    return {
      ...row,
      merge: row.consent ? yield* decodeConsent(row.consent) : undefined,
    };
});

// Account for every intervening revision so changing a target, permission or control and restoring it cannot
// revive an old message. The same proof runs again inside the command transaction.
export const unchangedLanding = Effect.fn("TeamleadChat.unchangedLanding")(function* (
  sql: SqlClient.SqlClient,
  { scope, action, expectedRevision }: TeamleadCommand,
  { revision: messageRevision }: { revision: number },
  session: TeamleadSession | null,
) {
  if (action._tag !== "authorizeLanding" || !session || !Equal.equals(session.scope, scope))
    return false;
  const { target } = action;
  const taskId = target.result.taskId;
  const task = session.tasks.find((t) => t.taskId === taskId);
  if (
    session.halted ||
    messageRevision > expectedRevision ||
    expectedRevision > session.revision ||
    !task ||
    userControlled(task) ||
    !accepted(task) ||
    task.inputsChanged ||
    !Equal.equals(task.acceptedResult, target.result) ||
    task.landingCheck?.status !== "ready" ||
    task.landingCheck.landing ||
    !Equal.equals(task.landingCheck.target, target) ||
    (task.landingAuthorization && !task.standingLanding)
  )
    return false;
  const { environmentId, leadThreadId } = scope;
  if (stopped((yield* readEpochs(sql, [leadThreadId]))[0])) return false;
  if (messageRevision === session.revision) return true;
  const [row] = yield* sql<{ preserved: number }>`
    SELECT count(*) AS preserved FROM teamlead_history
    WHERE environment_id=${environmentId} AND lead_id=${leadThreadId}
      AND revision > ${messageRevision} AND revision <= ${session.revision}
      AND (
        (json_extract(entry_json,'$.change._tag')='command'
          AND json_extract(entry_json,'$.change.action._tag') IN ('checkLanding','authorizeLanding','revokeLanding')
          AND json_extract(entry_json,'$.change.action.target.result.taskId') != ${taskId})
        OR (json_extract(entry_json,'$.change._tag') IN ('attempt','reviewGate','retryHeld','inputConflict','verification','delivery')
          AND coalesce(json_extract(entry_json,'$.change.taskId'),json_extract(entry_json,'$.change.attempt.taskId')) != ${taskId})
        OR (json_extract(entry_json,'$.change._tag')='command'
          AND json_extract(entry_json,'$.change.action._tag') IN ('review','accept','retry','cancel','decide','attachReviewer')
          AND coalesce(json_extract(entry_json,'$.change.action.result.taskId'),json_extract(entry_json,'$.change.action.review.result.taskId'),json_extract(entry_json,'$.change.action.attempt.taskId'),json_extract(entry_json,'$.change.action.decision.taskId')) != ${taskId})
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

// The immutable session revision binds short phrases to the exact live proposal, attempt,
// question, result and landing check. Never interpret a substring or a model's paraphrase.
export function decisionWords(action: TeamleadCommand["action"]) {
  switch (action._tag) {
    case "approveAndStart":
      return "Approve plan " + action.planVersion;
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
      return (
        "Set " +
        action.level +
        " permissions to " +
        action.mode.replace("-", " ") +
        " with " +
        action.retries +
        " retries" +
        (action.publication
          ? " for " + action.publication.repositoryId + " " + action.publication.mergeRef
          : "")
      );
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
    session.revision !== command.expectedRevision ||
    action.planVersion !==
      (session.startApproval ? session.proposedPlanVersion : session.planVersion)
  )
    return false;
  const reply = planReply(message.body, action.planVersion);
  if (reply !== "short") return reply === "named";
  if (session.startApproval) {
    if (!currentPlan) return false;
    const progress = teamleadProgress(session, currentPlan);
    if (
      session.tasks.some((task) => {
        const state = progress.tasks.get(task.taskId);
        return (
          state?.kind === "lead" ||
          state?.kind === "user" ||
          (task.landingCheck?.status === "ready" && !task.landingCheck.landing) ||
          task.currentAttempt?.questions.some((q) => q.status === "pending")
        );
      })
    )
      return false;
  }
  const [prior] = yield* sql<{ role: string; text: string; streaming: number; edited: number }>`
    SELECT m.role, json_extract(m.payload_json,'$.text') AS text, m.streaming,
      m.updated_at > reply.created_at AS edited
    FROM orchestration_v2_projection_messages reply
    JOIN orchestration_v2_projection_messages m ON m.thread_id=reply.thread_id
    WHERE reply.message_id=${message.messageId} AND m.rowid < reply.rowid
      AND m.created_at <= reply.created_at
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`;
  if (prior?.role !== "assistant" || prior.streaming || prior.edited) return false;
  if (prior.text.indexOf("?") !== prior.text.lastIndexOf("?")) return false;
  // A blank line ends a paragraph. A single line break can wrap a choice or negation.
  const question = prior.text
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
  return match?.[1] === String(action.planVersion);
});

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
    command.action._tag === "authorizeLanding" &&
    (actor.grant || !(yield* unchangedLanding(sql, command, message, session)))
  )
    return yield* invalidCitation();
  for (const { target } of message.merge?.bindings ?? [])
    if (
      !(yield* unchangedLanding(
        sql,
        { ...command, action: { _tag: "authorizeLanding", target } },
        message,
        session,
      ))
    )
      return yield* invalidCitation();
  yield* sql`UPDATE teamlead_human_messages SET used_by=${command.commandId} WHERE message_id=${message.messageId}`;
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
