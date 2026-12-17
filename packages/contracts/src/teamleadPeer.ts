import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { TeamleadAttemptRef, TeamleadScope } from "./teamlead.ts";

/**
 * Workers of one lead's plan exchange requests and answers through the lead's session. An exchange
 * is addressed to an attempt, not a task or a thread, so a retry never inherits its predecessor's
 * conversation. Exchange text is information for the recipient and carries no authority: nothing
 * here grants a tool, an approval or access.
 */

const Identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
const Text = TrimmedNonEmptyString.check(Schema.isMaxLength(16_384));

/** Names one logical request. A sender that repeats a request after a crash reuses its key. */
export const PeerExchangeKey = Identifier.pipe(Schema.brand("PeerExchangeKey"));
export type PeerExchangeKey = typeof PeerExchangeKey.Type;

/** Derived from the lead scope, sender, recipient and key; never chosen by a client. */
export const PeerExchangeId = Identifier.pipe(Schema.brand("PeerExchangeId"));
export type PeerExchangeId = typeof PeerExchangeId.Type;

export const PEER_EXCHANGE_MAX_OPEN_PER_SENDER = 8;

export const PeerEscalationTarget = Schema.Literals(["lead", "human"]);
export type PeerEscalationTarget = typeof PeerEscalationTarget.Type;

export const PeerAnswerer = Schema.Literals(["peer", "lead", "human"]);
export type PeerAnswerer = typeof PeerAnswerer.Type;

export const PeerExchangeStatus = Schema.Literals([
  "open",
  "answered",
  "superseded",
  "withdrawn",
  "void",
]);
export type PeerExchangeStatus = typeof PeerExchangeStatus.Type;

export const PeerExchangeVoidReason = Schema.Literals(["stale-attempt"]);
export type PeerExchangeVoidReason = typeof PeerExchangeVoidReason.Type;

export const PeerExchange = Schema.Struct({
  exchangeId: PeerExchangeId,
  seq: PositiveInt,
  from: TeamleadAttemptRef,
  to: TeamleadAttemptRef,
  key: PeerExchangeKey,
  text: Text,
  supersedes: Schema.NullOr(PeerExchangeId),
  supersededBy: Schema.NullOr(PeerExchangeId),
  status: PeerExchangeStatus,
  voidReason: Schema.NullOr(PeerExchangeVoidReason),
  /** Set once. It only ever moves from `lead` to `human`. */
  escalation: Schema.NullOr(Schema.Struct({ to: PeerEscalationTarget, reason: Text })),
  answer: Schema.NullOr(Schema.Struct({ by: PeerAnswerer, text: Text })),
  requestDelivered: Schema.Boolean,
  answerDelivered: Schema.Boolean,
});
export type PeerExchange = typeof PeerExchange.Type;

/** The saved record for one lead. `nextSeq` orders exchanges without a clock. */
export const PeerExchangeState = Schema.Struct({
  scope: TeamleadScope,
  nextSeq: PositiveInt,
  exchanges: Schema.Array(PeerExchange),
});
export type PeerExchangeState = typeof PeerExchangeState.Type;

/**
 * Who is acting is decided by the owner from the authenticated caller, never read from a command.
 * A peer acts only as its own attempt.
 */
export const PeerActor = Schema.Union([
  Schema.TaggedStruct("peer", { attempt: TeamleadAttemptRef }),
  Schema.TaggedStruct("lead", {}),
  Schema.TaggedStruct("human", {}),
]);
export type PeerActor = typeof PeerActor.Type;

export const PeerExchangeCommand = Schema.Union([
  Schema.TaggedStruct("request", {
    to: TeamleadAttemptRef,
    key: PeerExchangeKey,
    text: Text,
    supersedes: Schema.optionalKey(PeerExchangeId),
  }),
  Schema.TaggedStruct("answer", { exchangeId: PeerExchangeId, text: Text }),
  Schema.TaggedStruct("escalate", {
    exchangeId: PeerExchangeId,
    to: PeerEscalationTarget,
    reason: Text,
  }),
  Schema.TaggedStruct("withdraw", { exchangeId: PeerExchangeId }),
  Schema.TaggedStruct("acknowledge", {
    exchangeId: PeerExchangeId,
    leg: Schema.Literals(["request", "answer"]),
  }),
]);
export type PeerExchangeCommand = typeof PeerExchangeCommand.Type;

/** What a recipient is shown. It is text from another worker; it never widens what they may do. */
export const PeerDelivery = Schema.Struct({
  exchangeId: PeerExchangeId,
  leg: Schema.Literals(["request", "answer"]),
  from: TeamleadAttemptRef,
  to: TeamleadAttemptRef,
  /** Who wrote the text: the sending peer for a request, the answerer for an answer. */
  by: PeerAnswerer,
  text: Text,
});
export type PeerDelivery = typeof PeerDelivery.Type;

export class PeerExchangeError extends Schema.TaggedError<PeerExchangeError>()(
  "PeerExchangeError",
  {
    code: Schema.Literals([
      "not-found",
      "forbidden",
      "stale-attempt",
      "key-conflict",
      "invalid-transition",
      "limit",
    ]),
    message: Schema.String,
  },
) {}
