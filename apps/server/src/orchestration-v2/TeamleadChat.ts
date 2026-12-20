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
  // Bare ids and titles can be articles or ordinary words. Require a target position in the clause.
  const positions = Array.from(
    tokens.matchAll(
      /\b(?:tasks?|steps?|branch|merge(?: of)?|merging|push(?: of)?|pushing|accept(?:ing)?|result|review(?: for)?|control of|retry|cancel|question|inputs for|ignore|withdraw|disregard|revoke|leave|skip|defer|hold|pause|stop|abort) /gu,
    ),
    (match) => match.index + match[0].length,
  );
  const names = (name: string) => {
    const value = normalize(name) + " ";
    return (
      tokens === " " + value ||
      positions.some((index) => tokens.startsWith(value, index)) ||
      ["merged", "pushed", "landed", "accepted", "can wait"].some((verb) =>
        tokens.includes(" " + value + verb + " "),
      )
    );
  };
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

type Conflict = {
  operations: readonly string[];
  tasks: readonly string[];
  includeFocus?: boolean;
};

function pendingConflict(
  body: string,
  plan: TeamleadStoredPlan,
  session: TeamleadSession,
): Conflict | undefined {
  const text = body.replace(/[.!?]+$/u, "");
  const directive = text
    .replace(/^wait,? (?=(?:what|when|where|why|who|how|which|is|are|has|have|did|does)\b)/u, "")
    .replace(
      /^(?:(?:sorry|hmm|actually|on second thought|but|please|let['’]s|(?:i|we) (?:want|need) (?:you )?to|i['’]d like (?:you )?to|(?:can|could|will|would) you|why don['’]t we)[, ]+)+/u,
      "",
    );
  // Scope a conditional instruction to the action, not the prerequisite.
  // "Merge #19 only after #21 passes CI" must leave approval for #21 alone.
  const action = directive
    .replace(/^(?:only )?(?:if|when|once|after|unless|provided that) [^,]+, /u, "")
    .replace(/ (?:only with|(?:only )?(?:if|when|after|once|until|unless|provided that)) .+$/u, "");
  const operations = [
    ...(/\b(?:(?:un)?merg(?:e[ds]?|ing)|land(?:ing)?)\b/u.test(action) ? ["merge"] : []),
    ...(/\b(?:push(?:ed|ing)?|publish(?:ed|ing)?|publication)\b/u.test(action) ? ["push"] : []),
    ...(/\bcherry[- ]pick(?:ing)?\b/u.test(action) ? ["cherry-pick"] : []),
    ...(/\b(?:start(?:ing)?|plan)\b/u.test(action) ? ["plan"] : []),
    ...(/\b(?:accept(?:ing|ance)?|retry|recheck inputs|assign|reserve question|release question|answer question|(?:take|release) control)\b/u.test(
      action,
    )
      ? ["exact"]
      : []),
  ];
  const replacement =
    /\b(?:i meant|not that one|wrong (?:one|chat|target)|i changed my mind|i take that back)\b/u.test(
      text,
    ) ||
    (/\binstead\b/u.test(text) && (operations.length > 0 || /#\d+/u.test(text)));
  if (
    /^(?:stop|hold|cancel|pause|revoke|withdraw|don['’]t merge) (?:all|everything|the team)\b/u.test(
      directive,
    )
  )
    return { operations, tasks: [] };

  const standaloneCondition =
    /^(?:only (?:if|when|with|after|once)|unless|provided that) [^,]+$/u.test(directive) ||
    /^(?:if|when|once|after|until|wait for) [^,]+ (?:pass(?:es)?|succeed(?:s)?|finish(?:es)?|complete(?:s)?|is green|are green)$/u.test(
      directive,
    ) ||
    /^wait for (?:(?:the|my) )?(?:ci|tests|checks|review|approval|confirmation)$/u.test(directive);
  if (standaloneCondition && !operations.length)
    return { operations, tasks: [], includeFocus: true };

  const tasks = referencedTasks(action, plan, session);
  const named = tasks.length || /(?:\b(?:task|step|pr|pull request)\s*#?|#)\d+\b/u.test(action);
  if (named && !tasks.length && !replacement) return;

  const scoped = operations.length > 0 || tasks.length > 0;
  const conditional =
    (action !== directive &&
      (/^(?:do (?:it|this|that)|go ahead|proceed|wait)$/u.test(action) ||
        (operations.length > 0 &&
          !/^(?:what|who|where|when|why|how|which|is|are|has|have|did|does)\b/u.test(action)) ||
        (tasks.length > 0 && /^(?:(?:task|step|pr|pull request)\s*#?|#)\d+$/u.test(action)))) ||
    /\b(?:review|check|see) (?:it|this|that|them) (?:myself )?first$/u.test(text) ||
    (scoped &&
      (/^(?:if|before|until|after|unless|provided|once|wait for)\b/u.test(directive) ||
        /\bbefore (?:you|we)\b/u.test(text) ||
        (text.endsWith(" first") && !/^(?:what|who|where|when|why|how|which)\b/u.test(directive))));
  // A withdrawal verb with an unrelated object ("ignore the warning") cannot
  // borrow a target from the conversation, even when a prompt is in focus.
  const holdObject =
    /^(?:wait|hang on|hold(?: on| off)?|scratch|belay|stop|cancel|pause|revoke|withdraw|skip|abort|ignore|disregard|forget|rethink|defer|delay|postpone)\b(.*)$/u
      .exec(directive)?.[1]
      ?.trim();
  const withdrawal =
    (holdObject !== undefined &&
      (scoped ||
        /^(?:,? ?not yet|please|for now|a moment|a minute|a second|until .+)?$/u.test(holdObject) ||
        /^(?:on )?(?:it|that|this|them|these|those|(?:my|the) (?:last|previous) (?:message|request|one|approval))(?=$|,| (?:please|for now|until|yet)\b)/u.test(
          holdObject,
        ))) ||
    /^(?:no(?:pe)?(?=$|,| (?:thanks|don|do|not|wait|stop|cancel)\b)|never ?mind|not (?:yet|now|so fast))\b/u.test(
      directive,
    ) ||
    /\b(?:think (?:about (?:it|that|this)|it over)|rather you didn['’]t|(?:it|that|this) can wait)\b/u.test(
      text,
    ) ||
    /\b(?:\w+n['’]t|no longer|never|not) (?:(?:want|do|allow|approve) (?:it|this|that|them|these|those)|go ahead|proceed)\b/u.test(
      text,
    ) ||
    /\b(?:(?:do|should|ca|must|wo|would)n['’]t|cannot|not|never) (?:ever |yet |want (?:you )?to )?(?:merge|land|push|publish|start|accept|retry|assign|cherry[- ]pick)\b/u.test(
      text,
    ) ||
    (scoped &&
      /\b(?:hold off|think about|can wait|no longer want|leave .+ unmerged)\b/u.test(text)) ||
    /^(?:not|don['’]t|do not)$/u.test(directive);
  const correction =
    /^(?:accept|retry|recheck inputs|assign|reserve question|release question|answer question|(?:take|release) control) /u.test(
      directive,
    ) ||
    /^(?:authorize )?(?:merge|land|push|publish|start|cherry[- ]pick) .+ (?:into|to|if|when|after|once|until|unless) /u.test(
      directive,
    );
  if (withdrawal || replacement || conditional || correction)
    return { operations, tasks, includeFocus: replacement || !named };
  if (
    /^(?:change|replace|use|switch|drop|remove|add|revise)\b/u.test(directive) &&
    /\b(?:workers?|reviewers?|models?|effort|tasks?|steps?|parallelism)\b/u.test(text)
  )
    return { operations: ["plan"], tasks: [] };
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
  const conflicts: Conflict[] =
    targets.length || (canApprove && planDecision)
      ? [{ operations: [operation], tasks: targets }]
      : body
          .toLowerCase()
          .replace(/\s+/gu, " ")
          .split(/(?<=[.!?;]) /u)
          .map((sentence) => pendingConflict(sentence, plan, session))
          .filter((conflict) => conflict !== undefined);
  if (conflicts.length) {
    // Pending messages are bounded per lead. Resolve focus before deleting anything, so a
    // correction cannot slide backwards to a second independent decision in the same transaction.
    const pending = yield* sql<{ id: string; operation: string | null; task: string | null }>`
      SELECT h.message_id AS id,json_extract(h.decision_json,'$.operation') AS operation,t.value AS task
      FROM teamlead_human_messages h LEFT JOIN json_each(h.decision_json,'$.targets') t
      WHERE h.lead_id=${leadId} AND h.used_by IS NULL ORDER BY h.rowid DESC`;
    const remove = new Set<string>();
    for (const { operations, tasks, includeFocus } of conflicts) {
      const focused = new Set<string>();
      for (const row of pending) {
        const matchesOperation =
          !operations.length || (row.operation && operations.includes(row.operation));
        if (matchesOperation && row.task && context.focus.some((id) => id === row.task))
          focused.add(row.id);
        const matchesTarget = tasks.length
          ? row.operation === "plan" || (row.task && tasks.includes(row.task))
          : !includeFocus;
        if (!row.operation || (matchesOperation && matchesTarget)) remove.add(row.id);
      }
      if (includeFocus && pending.length) {
        if (!focused.size) {
          const related = pending.find(
            (row) => row.operation && operations.includes(row.operation),
          );
          if (related) focused.add(related.id);
          else if (!operations.length) focused.add(pending[0]!.id);
        }
        for (const id of focused) remove.add(id);
      }
    }
    if (remove.size)
      yield* sql`DELETE FROM teamlead_human_messages WHERE lead_id=${leadId} AND used_by IS NULL
        AND message_id IN (SELECT value FROM json_each(${yield* encodeSnapshot([...remove])}))`;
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
  const revision = decisionTask(action)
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
  )
    return {
      ...row,
      merge: row.consent ? yield* decodeConsent(row.consent) : undefined,
    };
});

export function decisionTask(action: TeamleadCommand["action"]) {
  if ("attempt" in action) return action.attempt.taskId;
  if ("result" in action) return action.result.taskId;
  if ("target" in action) return action.target.result.taskId;
  if (action._tag === "recheckInputs") return action.taskId;
  return undefined;
}

// Check every member of the original decision at preview and again in the write transaction.
export const unchangedTask = Effect.fn("TeamleadChat.unchangedTask")(function* (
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
        OR (json_extract(entry_json,'$.change._tag') IN ('attempt','reviewGate','retryHeld','inputConflict','verification','delivery')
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
    decisionTask(command.action) &&
    (actor.grant || !(yield* unchangedTask(sql, command, message, session)))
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
