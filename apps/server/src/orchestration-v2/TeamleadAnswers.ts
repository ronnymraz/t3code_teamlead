import {
  type CommandId,
  type EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  type RuntimeRequestId,
  type ThreadId,
  UserInputAttachments,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/** What an answer resolves its question with once a provider accepts it. */
export const AnswerResponse = Schema.Struct({
  decision: Schema.optional(ProviderApprovalDecision),
  feedback: Schema.optional(Schema.String),
  answers: Schema.optional(ProviderUserInputAnswers),
  attachmentsByQuestionId: Schema.optional(UserInputAttachments),
});
export type AnswerResponse = typeof AnswerResponse.Type;

/**
 * staged: waiting for a delivery. held: a hold keeps a lead's answer until Release or Resume.
 * claimed: the delivery attempt `claim` is handing it to the provider, and only it moves it on.
 */
export type AnswerState = "staged" | "held" | "claimed";

/**
 * An answer to a question on a TeamLead thread, from the command that sends it until a provider
 * accepts it or it is dropped. Delivered and dropped answers have no row: the write that
 * resolves the question removes it, and whoever removes a dropped one tells its sender.
 */
export interface Answer {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly author: "lead" | "person";
  /** The lead that answered; a person's answer has none. */
  readonly leadId: ThreadId | undefined;
  /** The command that staged it, whose call waits for its outcome. */
  readonly commandId: CommandId;
  readonly response: AnswerResponse;
  /** The Stop counters of the worker and the lead a lead's answer was decided under. */
  readonly stops: { readonly worker: number; readonly lead: number };
  readonly state: AnswerState;
  /** A person lifted the hold that kept this lead's answer, by Release or Resume. */
  readonly released: boolean;
  readonly claim: string | undefined;
}

export interface AnswerKey {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

interface AnswerRow {
  readonly thread_id: ThreadId;
  readonly request_id: RuntimeRequestId;
  readonly author: Answer["author"];
  readonly lead_id: ThreadId | null;
  readonly command_id: CommandId;
  readonly response_json: string;
  readonly worker_stop_epoch: number;
  readonly lead_stop_epoch: number;
  readonly state: AnswerState;
  readonly released: number;
  readonly claim: string | null;
}

const ResponseJson = Schema.fromJsonString(AnswerResponse);
const decodeResponse = Schema.decodeUnknownEffect(ResponseJson);
const encodeResponse = Schema.encodeEffect(ResponseJson);

const fromRows = (rows: ReadonlyArray<AnswerRow>) =>
  Effect.forEach(rows, (row) =>
    Effect.map(decodeResponse(row.response_json), (response): Answer => ({
      threadId: row.thread_id,
      requestId: row.request_id,
      author: row.author,
      leadId: row.lead_id ?? undefined,
      commandId: row.command_id,
      response,
      stops: { worker: row.worker_stop_epoch, lead: row.lead_stop_epoch },
      state: row.state,
      released: row.released === 1,
      claim: row.claim ?? undefined,
    })),
  );

const first = (rows: ReadonlyArray<AnswerRow>) =>
  Effect.map(fromRows(rows), (answers) => answers[0]);

/**
 * In the commit of the command that sends it; that command's admission found no other answer. A
 * person's answer or a dismissal names the waiting answer it replaces, removed in the same commit.
 */
export const stageAnswer = Effect.fn("TeamleadAnswers.stageAnswer")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly answer?: Omit<Answer, "state" | "released" | "claim">;
    readonly replaces?: CommandId;
  },
) {
  const { answer, replaces } = input;
  if (replaces !== undefined)
    yield* sql`DELETE FROM teamlead_answers WHERE command_id = ${replaces}
      AND state IN ('staged', 'held')`;
  if (answer === undefined) return;
  yield* sql`INSERT INTO teamlead_answers (thread_id, request_id, author, lead_id, command_id,
      response_json, worker_stop_epoch, lead_stop_epoch)
    VALUES (${answer.threadId}, ${answer.requestId}, ${answer.author}, ${answer.leadId ?? null},
      ${answer.commandId}, ${yield* encodeResponse(answer.response)}, ${answer.stops.worker},
      ${answer.stops.lead})`;
});

export type AnswerFilter =
  | { readonly threadId: ThreadId; readonly requestId?: RuntimeRequestId }
  | { readonly leadId: ThreadId }
  /** Every answer, as recovery reads them after a restart. */
  | "all";

export const readAnswers = (sql: SqlClient.SqlClient, where: AnswerFilter) =>
  sql<AnswerRow>`SELECT * FROM teamlead_answers WHERE ${
    where === "all"
      ? sql`1 = 1`
      : "leadId" in where
        ? sql`lead_id = ${where.leadId}`
        : where.requestId === undefined
          ? sql`thread_id = ${where.threadId}`
          : sql`thread_id = ${where.threadId} AND request_id = ${where.requestId}`
  }`.pipe(Effect.flatMap(fromRows));

/** In a Halt or Take control commit: the lead's staged answers to the held threads wait. */
export const holdAnswers = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<ThreadId>) =>
  threadIds.length === 0
    ? Effect.succeed([])
    : sql<AnswerRow>`UPDATE teamlead_answers SET state = 'held'
        WHERE author = 'lead' AND state = 'staged' AND thread_id IN ${sql.in(threadIds)}
        RETURNING *`.pipe(Effect.flatMap(fromRows));

/** A held answer whose hold a person lifted can be delivered again. */
export const unholdAnswer = (sql: SqlClient.SqlClient, key: AnswerKey) =>
  sql<AnswerRow>`UPDATE teamlead_answers SET state = 'staged', released = 1
    WHERE thread_id = ${key.threadId} AND request_id = ${key.requestId} AND state = 'held'
    RETURNING *`.pipe(Effect.flatMap(first));

/** One delivery attempt takes a staged answer; any other attempt finds it gone. */
export const claimAnswer = (sql: SqlClient.SqlClient, key: AnswerKey, claim: string) =>
  sql<AnswerRow>`UPDATE teamlead_answers SET state = 'claimed', claim = ${claim}
    WHERE thread_id = ${key.threadId} AND request_id = ${key.requestId} AND state = 'staged'
    RETURNING *`.pipe(Effect.flatMap(first));

/** The attempt gives its claim back: its provider never read the prompt. */
export const unclaimAnswer = (sql: SqlClient.SqlClient, key: AnswerKey, claim: string) =>
  sql<AnswerRow>`UPDATE teamlead_answers SET state = 'staged', claim = NULL
    WHERE thread_id = ${key.threadId} AND request_id = ${key.requestId} AND state = 'claimed'
      AND claim = ${claim}
    RETURNING *`.pipe(Effect.flatMap(first));

/**
 * Removes an answer that will not be sent, if it is in one of `states` (and, when given, is the
 * command's or the claim's). Only the caller that gets it back tells its sender.
 */
export const dropAnswer = (
  sql: SqlClient.SqlClient,
  key: AnswerKey,
  from: {
    readonly states: ReadonlyArray<AnswerState>;
    readonly commandId?: CommandId;
    readonly claim?: string;
  },
) =>
  sql<AnswerRow>`DELETE FROM teamlead_answers WHERE ${sql.and([
    sql`thread_id = ${key.threadId}`,
    sql`request_id = ${key.requestId}`,
    sql`state IN ${sql.in(from.states)}`,
    ...(from.commandId === undefined ? [] : [sql`command_id = ${from.commandId}`]),
    ...(from.claim === undefined ? [] : [sql`claim = ${from.claim}`]),
  ])} RETURNING *`.pipe(Effect.flatMap(first));

/** A Stop refuses the lead answers it reaches: to a stopped worker, or of a stopped lead. */
export const dropStoppedAnswers = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<ThreadId>) =>
  threadIds.length === 0
    ? Effect.succeed([])
    : sql<AnswerRow>`DELETE FROM teamlead_answers
        WHERE author = 'lead' AND state IN ('staged', 'held')
          AND (thread_id IN ${sql.in(threadIds)} OR lead_id IN ${sql.in(threadIds)})
        RETURNING *`.pipe(Effect.flatMap(fromRows));

/**
 * Inside the write that records an accepted answer: true while the question is still pending and
 * this claim still owns the answer, which the write then removes.
 */
export const acceptAnswer = Effect.fn("TeamleadAnswers.acceptAnswer")(function* (
  sql: SqlClient.SqlClient,
  key: AnswerKey,
  claim: string,
) {
  const pending = yield* sql`SELECT 1 FROM orchestration_v2_projection_runtime_requests
    WHERE thread_id = ${key.threadId} AND runtime_request_id = ${key.requestId}
      AND status = 'pending'`;
  const owned = yield* sql`DELETE FROM teamlead_answers WHERE thread_id = ${key.threadId}
    AND request_id = ${key.requestId} AND state = 'claimed' AND claim = ${claim}
    RETURNING request_id`;
  return pending.length > 0 && owned.length > 0;
});

/** The records of a question an answer resolves, once a provider accepted it. */
export const answerResolution = (input: {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode | undefined;
  readonly item: OrchestrationV2TurnItem | undefined;
  readonly response: AnswerResponse;
  readonly now: DateTime.Utc;
}) => {
  const { response, now } = input;
  const status =
    response.decision === "decline" || response.decision === "cancel"
      ? ("cancelled" as const)
      : ("completed" as const);
  return {
    request: {
      ...input.request,
      status: "resolved" as const,
      resolvedAt: now,
      ...(response.decision === undefined ? {} : { decision: response.decision }),
      ...(response.feedback === undefined ? {} : { feedback: response.feedback }),
      ...(response.answers === undefined ? {} : { answers: response.answers }),
    },
    node: input.node === undefined ? undefined : { ...input.node, status, completedAt: now },
    item:
      input.item === undefined
        ? undefined
        : {
            ...input.item,
            ...(input.item.type === "user_input_request" && response.answers !== undefined
              ? {
                  questionAnswer: {
                    requestId: input.request.id,
                    answers: response.answers,
                    attachmentsByQuestionId: response.attachmentsByQuestionId ?? {},
                    questionTextById: Object.fromEntries(
                      input.item.questions.map((question) => [question.id, question.question]),
                    ),
                  },
                }
              : {}),
            status,
            completedAt: now,
            updatedAt: now,
          },
  };
};

/** The events that resolve a question with an answer a provider accepted. */
export const resolutionEvents = <E>(input: {
  readonly threadId: ThreadId;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode | undefined;
  readonly item: OrchestrationV2TurnItem | undefined;
  readonly response: AnswerResponse;
  readonly now: DateTime.Utc;
  readonly eventId: Effect.Effect<EventId, E>;
}) => {
  const resolved = answerResolution(input);
  const at = {
    threadId: input.threadId,
    ...(input.node?.runId == null ? {} : { runId: input.node.runId }),
    nodeId: input.request.nodeId,
    occurredAt: input.now,
  };
  return Effect.forEach(
    [
      { type: "runtime-request.updated" as const, payload: resolved.request },
      ...(resolved.node === undefined
        ? []
        : [{ type: "node.updated" as const, payload: resolved.node }]),
      ...(resolved.item === undefined
        ? []
        : [{ type: "turn-item.updated" as const, payload: resolved.item }]),
    ],
    (event) =>
      Effect.map(input.eventId, (id): OrchestrationV2DomainEvent => ({ id, ...at, ...event })),
  );
};
