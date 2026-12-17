// Contracts for this module live in their own file until M3-06 decides how they are exported.
import {
  canonicalJsonDigest,
  type TeamleadAttemptRef,
  TeamleadScope,
  type TeamleadSession,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { active } from "../orchestration-v2/TeamleadProjection.ts";
import {
  PEER_EXCHANGE_MAX_OPEN_PER_SENDER,
  PeerActor,
  PeerDelivery,
  PeerExchange,
  PeerExchangeCommand,
  PeerExchangeError,
  PeerExchangeId,
  type PeerEscalationTarget,
  type PeerExchangeState,
} from "../../../../packages/contracts/src/teamleadPeer.ts";

/**
 * Pure model of peer exchanges within one lead's plan. Functions take saved state and the saved
 * session and return new state or an error; none reads a clock. The session is never changed.
 */

interface PeerOutcome {
  readonly state: PeerExchangeState;
  readonly exchange: PeerExchange;
  /** True when the command had already been applied and nothing changed. */
  readonly replayed: boolean;
}

const decodeScope = Schema.decodeSync(TeamleadScope);
const decodeExchange = Schema.decodeSync(PeerExchange);
const decodeDelivery = Schema.decodeSync(PeerDelivery);
const isPeerError = Schema.is(PeerExchangeError);

// Internal callers can pass full attempt records. Decode to the same addresses and text as the wire.
const decodeAction = Schema.decodeUnknownOption(
  Schema.Struct({ actor: PeerActor, command: PeerExchangeCommand }),
);

export const emptyPeerExchangeState = (scope: TeamleadScope): PeerExchangeState => ({
  scope: decodeScope(scope),
  nextSeq: 1,
  exchanges: [],
});

/** Rejects fields a command does not define, so a request cannot smuggle a grant or approval. */
const decodeCommand = Schema.decodeUnknownEffect(PeerExchangeCommand);
export const decodePeerCommand = (input: unknown) =>
  decodeCommand(input, { onExcessProperty: "error" });

const fail = (code: PeerExchangeError["code"], message: string) =>
  new PeerExchangeError({ code, message });

function exchangeScope(state: PeerExchangeState, session: TeamleadSession) {
  const scope = decodeScope(state.scope);
  const owner = decodeScope(session.scope);
  if (owner.environmentId !== scope.environmentId || owner.leadThreadId !== scope.leadThreadId) {
    return fail("forbidden", "The exchange belongs to a different lead.");
  }
  return scope;
}

const sameAttempt = (a: TeamleadAttemptRef, b: TeamleadAttemptRef) =>
  a.planVersion === b.planVersion && a.taskId === b.taskId && a.attemptId === b.attemptId;

/** An attempt may take part only while it is the current, unfinished attempt of its task. */
function isLiveAttempt(session: TeamleadSession, ref: TeamleadAttemptRef) {
  const attempt = session.tasks.find((task) => task.taskId === ref.taskId)?.currentAttempt;
  return (
    session.planVersion === ref.planVersion &&
    attempt !== null &&
    attempt !== undefined &&
    sameAttempt(attempt, ref) &&
    active(attempt)
  );
}

const deriveExchangeId = (
  scope: TeamleadScope,
  from: TeamleadAttemptRef,
  to: TeamleadAttemptRef,
  key: string,
) => PeerExchangeId.make(`px:${canonicalJsonDigest({ scope, from, to, key })}`);

function findExchange(state: PeerExchangeState, exchangeId: PeerExchangeId) {
  const match = state.exchanges.find((e) => e.exchangeId === exchangeId);
  return match ? decodeExchange(match) : null;
}

const replace = (state: PeerExchangeState, next: PeerExchange): PeerExchangeState => ({
  ...state,
  exchanges: state.exchanges.map((e) => (e.exchangeId === next.exchangeId ? next : e)),
});

const outcome = (
  state: PeerExchangeState,
  exchange: PeerExchange,
  replayed = false,
): PeerOutcome => ({ state, exchange, replayed });

const update = (
  state: PeerExchangeState,
  previous: PeerExchange,
  changes: Partial<PeerExchange>,
) => {
  const exchange = { ...previous, ...changes };
  return outcome(replace(state, exchange), exchange);
};

export function applyPeerCommand(
  saved: PeerExchangeState,
  session: TeamleadSession,
  acting: PeerActor,
  input: PeerExchangeCommand,
): PeerOutcome | PeerExchangeError {
  const scope = exchangeScope(saved, session);
  if (isPeerError(scope)) return scope;
  const action = decodeAction({ actor: acting, command: input });
  if (Option.isNone(action)) return fail("invalid-transition", "Invalid peer actor or command.");
  const { actor, command } = action.value;
  if (actor._tag === "peer" && !isLiveAttempt(session, actor.attempt)) {
    return fail("stale-attempt", "The acting attempt is no longer current.");
  }

  const state = { ...saved, scope };
  if (command._tag === "request") {
    if (actor._tag !== "peer") return fail("forbidden", "Only a worker attempt sends requests.");
    const from = actor.attempt;
    const to = command.to;
    const exchangeId = deriveExchangeId(scope, from, to, command.key);
    // A saved receipt may predate canonical hashing. Keep its ID and both delivery flags.
    const sameRequest = (e: PeerExchange) =>
      e.key === command.key && sameAttempt(e.from, from) && sameAttempt(e.to, to);
    const match = state.exchanges.find((e) => e.exchangeId === exchangeId || sameRequest(e));
    if (match) {
      const existing = decodeExchange(match);
      return sameRequest(existing) &&
        existing.text === command.text &&
        existing.supersedes === (command.supersedes ?? null)
        ? outcome(saved, existing, true)
        : fail("key-conflict", "This key was already used for a different request.");
    }
    if (!isLiveAttempt(session, to)) {
      return fail("stale-attempt", "The addressed attempt is no longer current.");
    }
    if (from.taskId === to.taskId) {
      return fail("invalid-transition", "A task cannot send a request to itself.");
    }
    const prior = command.supersedes === undefined ? null : findExchange(state, command.supersedes);
    if (command.supersedes !== undefined) {
      if (!prior) return fail("not-found", "The superseded request does not exist.");
      if (!sameAttempt(prior.from, from) || !sameAttempt(prior.to, to)) {
        return fail(
          "forbidden",
          "A request supersedes only the sender's own request to the same attempt.",
        );
      }
      if (prior.status !== "open") {
        return fail("invalid-transition", "Only an open request can be superseded.");
      }
    }
    const open = state.exchanges.filter(
      (e) =>
        e.status === "open" && sameAttempt(e.from, from) && e.exchangeId !== command.supersedes,
    ).length;
    if (open >= PEER_EXCHANGE_MAX_OPEN_PER_SENDER) {
      return fail("limit", "This attempt has too many open requests.");
    }
    const exchange: PeerExchange = {
      exchangeId,
      seq: state.nextSeq,
      from,
      to,
      key: command.key,
      text: command.text,
      supersedes: prior?.exchangeId ?? null,
      supersededBy: null,
      status: "open",
      voidReason: null,
      escalation: null,
      answer: null,
      requestDelivered: false,
      answerDelivered: false,
    };
    const base = prior
      ? replace(state, { ...prior, status: "superseded", supersededBy: exchangeId })
      : state;
    return outcome(
      { ...base, nextSeq: state.nextSeq + 1, exchanges: [...base.exchanges, exchange] },
      exchange,
    );
  }

  const exchange = findExchange(state, command.exchangeId);
  if (!exchange) return fail("not-found", "The exchange does not exist.");
  const isSender = actor._tag === "peer" && sameAttempt(actor.attempt, exchange.from);
  const isRecipient = actor._tag === "peer" && sameAttempt(actor.attempt, exchange.to);

  switch (command._tag) {
    case "answer": {
      const level = exchange.escalation?.to ?? "peer";
      const allowed =
        actor._tag === "human" ||
        (actor._tag === "lead" && level === "lead") ||
        (isRecipient && level === "peer");
      if (!allowed) return fail("forbidden", "This actor may not answer the exchange now.");
      const by = actor._tag === "peer" ? "peer" : actor._tag;
      if (exchange.status === "answered") {
        return exchange.answer?.by === by && exchange.answer.text === command.text
          ? outcome(saved, exchange, true)
          : fail("invalid-transition", "The exchange was already answered.");
      }
      if (exchange.status !== "open") {
        return fail("invalid-transition", `The exchange is ${exchange.status}.`);
      }
      if (!isLiveAttempt(session, exchange.from)) {
        return fail("stale-attempt", "The asking attempt is no longer current.");
      }
      return update(state, exchange, {
        status: "answered",
        answer: { by, text: command.text },
        requestDelivered: exchange.requestDelivered || by === "peer",
      });
    }
    case "escalate": {
      if (!(isSender || isRecipient || actor._tag === "lead")) {
        return fail("forbidden", "This actor may not escalate the exchange.");
      }
      if (actor._tag === "lead" && command.to !== "human") {
        return fail("forbidden", "The lead can only escalate to a human.");
      }
      if (exchange.status !== "open") {
        return fail("invalid-transition", `The exchange is ${exchange.status}.`);
      }
      const current = exchange.escalation?.to;
      if (current === command.to) return outcome(saved, exchange, true);
      if (current === "human") {
        return fail("invalid-transition", "A request for a human cannot return to the lead.");
      }
      if (!isLiveAttempt(session, exchange.from)) {
        return fail("stale-attempt", "The asking attempt is no longer current.");
      }
      return update(state, exchange, { escalation: { to: command.to, reason: command.reason } });
    }
    case "withdraw": {
      if (!isSender) return fail("forbidden", "Only the sender withdraws a request.");
      if (exchange.status === "withdrawn") return outcome(saved, exchange, true);
      if (exchange.status !== "open") {
        return fail("invalid-transition", `The exchange is ${exchange.status}.`);
      }
      return update(state, exchange, { status: "withdrawn" });
    }
    case "acknowledge": {
      const receiving = command.leg === "request" ? isRecipient : isSender;
      if (!receiving) return fail("forbidden", "Only the receiving attempt acknowledges delivery.");
      const field = command.leg === "request" ? "requestDelivered" : "answerDelivered";
      if (exchange[field]) return outcome(saved, exchange, true);
      const receivable =
        command.leg === "request" ? exchange.status === "open" : exchange.status === "answered";
      if (!receivable) return fail("invalid-transition", `The exchange is ${exchange.status}.`);
      return update(state, exchange, { [field]: true });
    }
  }
}

/**
 * Voids exchanges whose attempts the session has moved past (a retry, a new plan, a finished
 * attempt). Run it whenever the session changes and after loading saved state. Exchanges between
 * other attempts keep their identity and are returned unchanged.
 */
export function reconcilePeerExchanges(state: PeerExchangeState, session: TeamleadSession) {
  const scope = exchangeScope(state, session);
  if (isPeerError(scope)) return scope;
  const voided: PeerExchange[] = [];
  const exchanges = state.exchanges.map((exchange) => {
    const dead =
      exchange.status === "open"
        ? !isLiveAttempt(session, exchange.from) ||
          (exchange.escalation === null && !isLiveAttempt(session, exchange.to))
        : exchange.status === "answered" &&
          !exchange.answerDelivered &&
          !isLiveAttempt(session, exchange.from);
    if (!dead) return exchange;
    const next: PeerExchange = {
      ...decodeExchange(exchange),
      status: "void",
      voidReason: "stale-attempt",
    };
    voided.push(next);
    return next;
  });
  return voided.length === 0
    ? { state, voided }
    : { state: { ...state, scope, exchanges }, voided };
}

/**
 * Deliveries still owed, derived from saved state alone, so recovery needs no separate queue.
 * Until acknowledgment, the receiver must deduplicate by exchange ID and leg.
 */
export function pendingDeliveries(state: PeerExchangeState): ReadonlyArray<PeerDelivery> {
  return state.exchanges
    .toSorted((a, b) => a.seq - b.seq)
    .flatMap((e): PeerDelivery[] => {
      if (e.status === "open" && e.escalation === null && !e.requestDelivered) {
        return [
          {
            exchangeId: e.exchangeId,
            leg: "request",
            from: e.from,
            to: e.to,
            by: "peer",
            text: e.text,
          },
        ];
      }
      if (e.status === "answered" && e.answer && !e.answerDelivered) {
        return [
          {
            exchangeId: e.exchangeId,
            leg: "answer",
            from: e.to,
            to: e.from,
            by: e.answer.by,
            text: e.answer.text,
          },
        ];
      }
      return [];
    })
    .map((delivery) => decodeDelivery(delivery));
}

/** Open exchanges raised above the peers. `human` ones belong in Needs you. */
export function openEscalations(state: PeerExchangeState, target: PeerEscalationTarget) {
  return state.exchanges
    .filter((e) => e.status === "open" && e.escalation?.to === target)
    .map((e) => decodeExchange(e));
}

/** What one attempt is waiting on. Other attempts never appear in it. */
export function waitingOn(state: PeerExchangeState, attempt: TeamleadAttemptRef) {
  return state.exchanges
    .filter((e) => e.status === "open" && sameAttempt(e.from, attempt))
    .map((e) => decodeExchange(e));
}
