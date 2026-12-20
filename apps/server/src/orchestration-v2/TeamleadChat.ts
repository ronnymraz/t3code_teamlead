import {
  AuthOrchestrationOperateScope,
  type CommandId,
  type MessageId,
  type OrchestrationV2Command,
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
  const { commandId, threadId, messageId, text } = command;
  return {
    commandId,
    threadId,
    messageId,
    sessionId,
    text: !command.attachments.length && text.length <= 16_384 ? text : "",
  };
}

export const recordSubmission = Effect.fn("TeamleadChat.recordSubmission")(function* (
  sql: SqlClient.SqlClient,
  leadId: ThreadId,
  commandId: CommandId,
) {
  const input = yield* submission;
  if (!input || input.threadId !== leadId || input.commandId !== commandId) return;
  yield* sql`DELETE FROM teamlead_human_messages WHERE lead_id=${leadId} AND used_by IS NULL`;
  if (!input.text.trim()) return;
  yield* sql`INSERT INTO teamlead_human_messages(message_id,lead_id,session_id,project_id,revision,body)
    SELECT m.message_id,m.thread_id,${input.sessionId},t.project_id,s.revision,${input.text}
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
  }>`
    SELECT a.subject,h.message_id AS messageId,h.session_id AS sessionId,h.body,h.revision,h.used_by AS usedBy
    FROM teamlead_human_messages h
    JOIN orchestration_v2_projection_messages m ON m.thread_id=h.lead_id AND m.message_id=h.message_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=h.lead_id AND t.project_id=h.project_id
    JOIN orchestration_v2_projection_runs r ON r.thread_id=m.thread_id AND r.run_id=m.run_id
    AND r.status IN ('preparing','starting','running','waiting','completed')
    JOIN auth_sessions a ON a.session_id=h.session_id
    WHERE h.lead_id=${scope.leadThreadId}
    AND ${
      action._tag === "authorizeLanding"
        ? sql`h.revision<=${expectedRevision}
        AND h.rowid=(
          SELECT rowid FROM teamlead_human_messages WHERE lead_id=${scope.leadThreadId}
          ORDER BY used_by IS ${commandId} DESC, rowid DESC LIMIT 1
        )`
        : sql`h.revision=${expectedRevision}
        AND h.rowid=(SELECT max(rowid) FROM teamlead_human_messages WHERE lead_id=h.lead_id AND revision=h.revision)`
    }
    AND a.revoked_at IS NULL AND a.expires_at>${now}
    AND EXISTS (SELECT 1 FROM json_each(a.scopes) WHERE value=${AuthOrchestrationOperateScope})
    AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.interaction_mode!='plan'
    AND json_extract(t.payload_json,'$.teamleadRole')='lead'
    AND m.role='user' AND json_extract(m.payload_json,'$.text')=h.body
    AND json_extract(m.payload_json,'$.createdBy')='user'
    AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
    AND json_extract(m.payload_json,'$.context.guest') IS NULL
    AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
    AND json_extract(m.payload_json,'$.notification') IS NULL
    AND json_extract(m.payload_json,'$.delegatedCompletion') IS NULL`;
  if (row && canApproveTeamlead({ subject: row.subject, scopes: [AuthOrchestrationOperateScope] }))
    return row;
});

// Only landing decisions on other tasks preserve this ready check. Account for every
// intervening revision so changing a target, permission or control and restoring it cannot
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
    task.landingAuthorization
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
          AND json_extract(entry_json,'$.change.action._tag') IN ('checkLanding','authorizeLanding')
          AND json_extract(entry_json,'$.change.action.target.result.taskId') != ${taskId})
        OR (json_extract(entry_json,'$.change._tag')='landingCheck'
          AND json_extract(entry_json,'$.change.check.target.result.taskId') != ${taskId})
      )`;
  return row?.preserved === session.revision - messageRevision;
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
    message: "Use the latest explicit client message for this decision and revision, once.",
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
    (command.action._tag === "approveAndStart"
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
