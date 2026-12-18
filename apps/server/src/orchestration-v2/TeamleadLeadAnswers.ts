import { ProviderUserInputAnswers, type RuntimeRequestId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * A lead's answer to its worker's question, from the lead's decision until a provider accepts it.
 * `stops` are the Stop counters of the worker and the lead it was decided under; `held` says the
 * lead's call already returned that a hold keeps it, so the lead is told if it is never sent.
 */
export interface LeadAnswer {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly leadId: ThreadId;
  readonly answers: ProviderUserInputAnswers;
  readonly stops: { readonly worker: number; readonly lead: number };
  readonly held: boolean;
}

interface LeadAnswerRow {
  readonly thread_id: ThreadId;
  readonly request_id: RuntimeRequestId;
  readonly lead_id: ThreadId;
  readonly answers_json: string;
  readonly worker_stop_epoch: number;
  readonly lead_stop_epoch: number;
  readonly held: number;
}

const decodeAnswers = Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderUserInputAnswers));

const fromRow = (row: LeadAnswerRow) =>
  Effect.map(decodeAnswers(row.answers_json), (answers): LeadAnswer => ({
    threadId: row.thread_id,
    requestId: row.request_id,
    leadId: row.lead_id,
    answers,
    stops: { worker: row.worker_stop_epoch, lead: row.lead_stop_epoch },
    held: row.held === 1,
  }));

/** Stages an answer, in the commit that admits it; the admission refused a second one before. */
export const stageLeadAnswer = (sql: SqlClient.SqlClient, answer: Omit<LeadAnswer, "held">) =>
  sql`INSERT INTO teamlead_lead_answers
    (thread_id, request_id, lead_id, answers_json, worker_stop_epoch, lead_stop_epoch)
    VALUES (${answer.threadId}, ${answer.requestId}, ${answer.leadId},
      ${JSON.stringify(answer.answers)}, ${answer.stops.worker}, ${answer.stops.lead})
    ON CONFLICT (thread_id, request_id) DO UPDATE SET lead_id = excluded.lead_id,
      answers_json = excluded.answers_json, worker_stop_epoch = excluded.worker_stop_epoch,
      lead_stop_epoch = excluded.lead_stop_epoch, held = 0`.pipe(Effect.asVoid);

export const readLeadAnswers = (
  sql: SqlClient.SqlClient,
  where:
    | { readonly threadId: ThreadId; readonly requestId?: RuntimeRequestId }
    | { readonly leadId: ThreadId },
) =>
  sql<LeadAnswerRow>`SELECT * FROM teamlead_lead_answers WHERE ${
    "leadId" in where
      ? sql`lead_id = ${where.leadId}`
      : where.requestId === undefined
        ? sql`thread_id = ${where.threadId}`
        : sql`thread_id = ${where.threadId} AND request_id = ${where.requestId}`
  }`.pipe(Effect.flatMap((rows) => Effect.forEach(rows, fromRow)));

/** Marks the answer as held; false when it is gone. */
export const holdLeadAnswer = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) =>
  sql<{ readonly held: number }>`UPDATE teamlead_lead_answers SET held = 1
    WHERE thread_id = ${threadId} AND request_id = ${requestId} RETURNING held`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

/** Removes the answer and returns it, so whoever drops it tells the lead once. */
export const dropLeadAnswer = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) =>
  sql<LeadAnswerRow>`DELETE FROM teamlead_lead_answers
    WHERE thread_id = ${threadId} AND request_id = ${requestId} RETURNING *`.pipe(
    Effect.flatMap((rows) => Effect.forEach(rows, fromRow)),
    Effect.map((answers) => answers[0]),
  );

/**
 * Inside the write that records an accepted answer: true while the question is still pending,
 * taking the staged answer with it.
 */
export const acceptLeadAnswer = Effect.fn("TeamleadLeadAnswers.acceptLeadAnswer")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  const pending = yield* sql`SELECT 1 FROM orchestration_v2_projection_runtime_requests
    WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId} AND status = 'pending'`;
  yield* sql`DELETE FROM teamlead_lead_answers
    WHERE thread_id = ${threadId} AND request_id = ${requestId}`;
  return pending.length > 0;
});
