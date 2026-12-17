// Contracts for this module live in their own file until M3-06 decides how they are exported.
import {
  canonicalJsonDigest,
  type TeamleadAttemptRef,
  type TeamleadScope,
  type TeamleadSession,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { active } from "../orchestration-v2/TeamleadProjection.ts";
import {
  PEER_EXCHANGE_MAX_OPEN_PER_SENDER,
  PeerExchangeCommand,
  PeerExchangeError,
  PeerExchangeId,
  type PeerActor,
  type PeerDelivery,
  type PeerEscalationTarget,
  type PeerExchange,
  type PeerExchangeState,
} from "../../../../packages/contracts/src/teamleadPeer.ts";

/**
 * Pure model of peer exchanges within one lead's plan. Functions take saved state and the saved
 * session and return new state or an error; none reads a clock. The session is never changed.
 */

export interface PeerOutcome {
  readonly state: PeerExchangeState;
  readonly exchange: PeerExchange;
  /** True when the command had already been applied and nothing changed. */
  readonly replayed: boolean;
}

export const emptyPeerExchangeState = (scope: TeamleadScope): PeerExchangeState => ({
  scope,
  nextSeq: 1,
  exchanges: [],
});

/** Rejects fields a command does not define, so a request cannot smuggle a grant or approval. */
const decodeCommand = Schema.decodeUnknownEffect(PeerExchangeCommand);
export const decodePeerCommand = (input: unknown) =>
  decodeCommand(input, { onExcessProperty: "error" });

const fail = (code: PeerExchangeError["code"], message: string) =>
  new PeerExchangeError({ code, message });

/**
 * A full attempt record also satisfies `TeamleadAttemptRef`. Keep only its identity, so status or
 * approval changes never alter an exchange's id or stored addresses.
 */
const attemptRef = ({
  planVersion,
  taskId,
  attemptId,
}: TeamleadAttemptRef): TeamleadAttemptRef => ({
  planVersion,
  taskId,
  attemptId,
});

const sameAttempt = (a: TeamleadAttemptRef, b: TeamleadAttemptRef) =>
  a.planVersion === b.planVersion && a.taskId === b.taskId && a.attemptId === b.attemptId;

/** An attempt may take part only while it is the current, unfinished attempt of its task. */
export function isLiveAttempt(session: TeamleadSession, ref: TeamleadAttemptRef) {
  const attempt = session.tasks.find((task) => task.taskId === ref.taskId)?.currentAttempt;
  return (
    session.planVersion === ref.planVersion &&
    attempt !== null &&
    attempt !== undefined &&
    attempt.planVersion === ref.planVersion &&
    attempt.attemptId === ref.attemptId &&
    active(attempt)
  );
}

const deriveExchangeId = (
  scope: TeamleadScope,
  from: TeamleadAttemptRef,
  to: TeamleadAttemptRef,
  key: string,
) => PeerExchangeId.make(`px:${canonicalJsonDigest({ scope, from, to, key })}`);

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

function livePeer(session: TeamleadSession, actor: PeerActor) {
  return actor._tag === "peer" && !isLiveAttempt(session, actor.attempt)
    ? fail("stale-attempt", "The acting attempt is no longer current.")
    : null;
}

export function applyPeerCommand(
  state: PeerExchangeState,
  session: TeamleadSession,
  actor: PeerActor,
  command: PeerExchangeCommand,
): PeerOutcome | PeerExchangeError {
  if (
    session.scope.environmentId !== state.scope.environmentId ||
    session.scope.leadThreadId !== state.scope.leadThreadId
  ) {
    return fail("forbidden", "The exchange belongs to a different lead.");
  }
  const stale = livePeer(session, actor);
  if (stale) return stale;

  if (command._tag === "request") {
    if (actor._tag !== "peer") return fail("forbidden", "Only a worker attempt sends requests.");
    const from = attemptRef(actor.attempt);
    const to = attemptRef(command.to);
    const exchangeId = deriveExchangeId(state.scope, from, to, command.key);
    const existing = state.exchanges.find((e) => e.exchangeId === exchangeId);
    if (existing) {
      return sameAttempt(existing.from, from) &&
        sameAttempt(existing.to, to) &&
        existing.key === command.key &&
        existing.text === command.text &&
        existing.supersedes === (command.supersedes ?? null)
        ? outcome(state, existing, true)
        : fail("key-conflict", "This key was already used for a different request.");
    }
    if (!isLiveAttempt(session, to)) {
      return fail("stale-attempt", "The addressed attempt is no longer current.");
    }
    if (from.taskId === to.taskId) {
      return fail("invalid-transition", "A task cannot send a request to itself.");
    }
    const prior =
      command.supersedes === undefined
        ? null
        : (state.exchanges.find((e) => e.exchangeId === command.supersedes) ?? null);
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
      (e) => e.status === "open" && sameAttempt(e.from, from) && e !== prior,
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

  const exchange = state.exchanges.find((e) => e.exchangeId === command.exchangeId);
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
          ? outcome(state, exchange, true)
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
      if (current === command.to) return outcome(state, exchange, true);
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
      if (exchange.status === "withdrawn") return outcome(state, exchange, true);
      if (exchange.status !== "open") {
        return fail("invalid-transition", `The exchange is ${exchange.status}.`);
      }
      return update(state, exchange, { status: "withdrawn" });
    }
    case "acknowledge": {
      const receiving = command.leg === "request" ? isRecipient : isSender;
      if (!receiving) return fail("forbidden", "Only the receiving attempt acknowledges delivery.");
      const field = command.leg === "request" ? "requestDelivered" : "answerDelivered";
      if (exchange[field]) return outcome(state, exchange, true);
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
    const next: PeerExchange = { ...exchange, status: "void", voidReason: "stale-attempt" };
    voided.push(next);
    return next;
  });
  return voided.length === 0 ? { state, voided } : { state: { ...state, exchanges }, voided };
}

/**
 * Deliveries still owed, derived from saved state alone, so recovery needs no separate queue.
 * Delivery is at least once; `acknowledge` makes a repeat harmless.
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
    });
}

/** Open exchanges raised above the peers. `human` ones belong in Needs you. */
export function openEscalations(state: PeerExchangeState, target: PeerEscalationTarget) {
  return state.exchanges.filter((e) => e.status === "open" && e.escalation?.to === target);
}

/** What one attempt is waiting on. Other attempts never appear in it. */
export function waitingOn(state: PeerExchangeState, attempt: TeamleadAttemptRef) {
  return state.exchanges.filter((e) => e.status === "open" && sameAttempt(e.from, attempt));
}
