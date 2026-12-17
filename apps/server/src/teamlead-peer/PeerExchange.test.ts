import { assert, describe, it } from "@effect/vitest";
import { TeamleadAttempt, TeamleadAttemptRef, TeamleadSession, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  PeerActor,
  PeerExchangeCommand,
  PeerExchangeError,
  PeerExchangeKey,
  PeerExchangeState,
} from "../../../../packages/contracts/src/teamleadPeer.ts";
import {
  applyPeerCommand,
  decodePeerCommand,
  emptyPeerExchangeState,
  openEscalations,
  pendingDeliveries,
  reconcilePeerExchanges,
  waitingOn,
  type PeerOutcome,
} from "./PeerExchange.ts";

const scope = { environmentId: "owner", leadThreadId: "lead" };
const decodeAttempt = Schema.decodeSync(TeamleadAttempt);
const decodeSession = Schema.decodeSync(TeamleadSession);
const decodeRef = Schema.decodeSync(TeamleadAttemptRef);
const decodeCommand = Schema.decodeSync(PeerExchangeCommand);
const decodeActor = Schema.decodeSync(PeerActor);
const decodeKey = Schema.decodeSync(PeerExchangeKey);
const isPeerError = Schema.is(PeerExchangeError);
const StateJson = Schema.fromJsonString(PeerExchangeState);

const attempt = (taskId: string, attemptId: string, patch: Record<string, unknown> = {}) =>
  decodeAttempt({
    planVersion: 1,
    taskId,
    attemptId,
    delegationId: `${taskId}-${attemptId}`,
    child: null,
    childRunId: null,
    providerInstanceId: "codex",
    model: "model",
    status: "running",
    workState: "working",
    hasPendingChildRuns: false,
    pendingApproval: null,
    questions: [],
    ...patch,
  });

/** Session with the given current attempt per task, or `null` for a task with none. */
const session = (current: Record<string, string | null>, planVersion = 1) =>
  decodeSession({
    scope,
    revision: 5,
    planVersion,
    startApproval: { planVersion, confirmedBaseSha: "a".repeat(40) },
    tasks: Object.entries(current).map(([taskId, attemptId]) => ({
      taskId,
      currentAttempt: attemptId === null ? null : { ...attempt(taskId, attemptId), planVersion },
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
    })),
  });

const ref = (taskId: string, attemptId: string) => decodeRef({ planVersion: 1, taskId, attemptId });
const peer = (taskId: string, attemptId: string) =>
  decodeActor({ _tag: "peer", attempt: ref(taskId, attemptId) });
const lead = decodeActor({ _tag: "lead" });
const human = decodeActor({ _tag: "human" });
const request = (to: string, key: string, text = "Which schema?", supersedes?: string) =>
  decodeCommand({
    _tag: "request",
    to: ref(to, "a1"),
    key,
    text,
    ...(supersedes ? { supersedes } : {}),
  });

const live = session({ a: "a1", b: "a1", c: "a1" });
const empty = emptyPeerExchangeState(live.scope);

function ok(result: PeerOutcome | PeerExchangeError) {
  if (isPeerError(result)) assert.fail(`${result.code}: ${result.message}`);
  return result;
}
function code(result: PeerOutcome | PeerExchangeError) {
  if (!isPeerError(result)) assert.fail("expected a rejection");
  return result.code;
}
const run = (
  state: PeerExchangeState,
  actor: PeerActor,
  command: PeerExchangeCommand,
  current = live,
) => applyPeerCommand(state, current, actor, command);
const decodeState = Schema.decodeSync(StateJson);
const encodeState = Schema.encodeSync(StateJson);
const save = (state: PeerExchangeState) => decodeState(encodeState(state));

const asked = ok(run(empty, peer("a", "a1"), request("b", "k1")));
const id = asked.exchange.exchangeId;
const answer = (exchangeId: string, text = "Use v2.") =>
  decodeCommand({ _tag: "answer", exchangeId, text });
const ack = (exchangeId: string, leg: "request" | "answer") =>
  decodeCommand({ _tag: "acknowledge", exchangeId, leg });

describe("peer exchange identity and deduplication", () => {
  it("returns the same exchange for a repeated request and rejects a reused key with new content", () => {
    const again = ok(run(asked.state, peer("a", "a1"), request("b", "k1")));
    assert.isTrue(again.replayed);
    assert.strictEqual(again.state, asked.state);
    assert.strictEqual(
      code(run(asked.state, peer("a", "a1"), request("b", "k1", "Other"))),
      "key-conflict",
    );
    assert.lengthOf(asked.state.exchanges, 1);
  });

  it("keys a request on attempt identity, so a replay after an approval change or restart is not delivered again", () => {
    const current = (s: TeamleadSession, taskId: string) => {
      const record = s.tasks.find((t) => t.taskId === taskId)?.currentAttempt;
      if (!record) return assert.fail(`no current attempt for ${taskId}`);
      return record;
    };
    const awaiting = decodeSession({
      ...live,
      tasks: live.tasks.map((t) =>
        t.taskId === "a"
          ? {
              ...t,
              currentAttempt: attempt("a", "a1", {
                pendingApproval: { requestId: "req", kind: "command", runId: "run" },
              }),
            }
          : t,
      ),
    });
    const send = (s: TeamleadSession, state: PeerExchangeState) =>
      applyPeerCommand(
        state,
        s,
        { _tag: "peer", attempt: current(s, "a") },
        {
          _tag: "request",
          to: current(s, "b"),
          key: decodeKey("k1"),
          text: "Which schema?",
        },
      );
    const first = ok(send(live, empty));
    assert.deepStrictEqual(first.exchange.from, ref("a", "a1"));
    assert.deepStrictEqual(first.exchange.to, ref("b", "a1"));
    for (const replayed of [
      send(awaiting, first.state),
      send(live, save(first.state)),
      run(save(first.state), peer("a", "a1"), request("b", "k1")),
    ]) {
      assert.isTrue(ok(replayed).replayed);
      assert.lengthOf(pendingDeliveries(ok(replayed).state), 1);
    }
  });

  it("scopes identity to the sending and receiving attempt", () => {
    const retried = session({ a: "a2", b: "a1", c: "a1" });
    const next = ok(applyPeerCommand(empty, retried, peer("a", "a2"), request("b", "k1")));
    assert.notStrictEqual(next.exchange.exchangeId, id);
    const toC = ok(run(empty, peer("a", "a1"), request("c", "k1")));
    assert.notStrictEqual(toC.exchange.exchangeId, id);
  });

  it("takes the sender from the authenticated actor, never the command", () => {
    assert.strictEqual(code(run(empty, lead, request("b", "k1"))), "forbidden");
    assert.strictEqual(code(run(empty, peer("a", "a1"), request("a", "k1"))), "invalid-transition");
    const other = emptyPeerExchangeState({ ...live.scope, leadThreadId: ThreadId.make("other") });
    assert.strictEqual(code(run(other, peer("a", "a1"), request("b", "k1"))), "forbidden");
  });
});

describe("peer exchange delivery and recovery from saved state", () => {
  it("rebuilds the same owed deliveries after a restart and settles them once", () => {
    const second = ok(run(asked.state, peer("c", "a1"), request("b", "k2", "Which port?")));
    const answered = ok(run(second.state, peer("b", "a1"), answer(id)));
    const before = pendingDeliveries(answered.state);
    assert.deepStrictEqual(
      before.map((d) => [d.leg, d.by, d.to.taskId, d.text]),
      [
        ["answer", "peer", "a", "Use v2."],
        ["request", "peer", "b", "Which port?"],
      ],
    );
    const restored = save(answered.state);
    assert.deepStrictEqual(pendingDeliveries(restored), before);
    assert.deepStrictEqual(reconcilePeerExchanges(restored, live), { state: restored, voided: [] });

    const received = ok(run(restored, peer("a", "a1"), ack(id, "answer")));
    const redelivered = ok(run(received.state, peer("a", "a1"), ack(id, "answer")));
    assert.isTrue(redelivered.replayed);
    assert.strictEqual(redelivered.state, received.state);
    assert.deepStrictEqual(
      pendingDeliveries(received.state).map((d) => d.exchangeId),
      [second.exchange.exchangeId],
    );
    const replayedAnswer = ok(run(received.state, peer("b", "a1"), answer(id)));
    assert.isTrue(replayedAnswer.replayed);
    assert.strictEqual(
      code(run(received.state, peer("b", "a1"), answer(id, "Different"))),
      "invalid-transition",
    );
  });

  it("only the receiving attempt acknowledges a leg", () => {
    assert.strictEqual(code(run(asked.state, peer("a", "a1"), ack(id, "request"))), "forbidden");
    const delivered = ok(run(asked.state, peer("b", "a1"), ack(id, "request")));
    assert.deepStrictEqual(pendingDeliveries(delivered.state), []);
    assert.strictEqual(code(run(delivered.state, peer("b", "a1"), ack(id, "answer"))), "forbidden");
    assert.strictEqual(
      code(run(delivered.state, peer("a", "a1"), ack(id, "answer"))),
      "invalid-transition",
    );
  });
});

describe("stale attempts", () => {
  const retried = session({ a: "a1", b: "a2", c: "a1" });

  it("rejects commands from or to an attempt the session has moved past", () => {
    assert.strictEqual(
      code(applyPeerCommand(asked.state, retried, peer("b", "a1"), answer(id))),
      "stale-attempt",
    );
    assert.strictEqual(
      code(applyPeerCommand(empty, retried, peer("a", "a1"), request("b", "k9"))),
      "stale-attempt",
    );
    const finished = decodeSession({
      ...live,
      tasks: live.tasks.map((t) =>
        t.taskId === "a"
          ? {
              ...t,
              currentAttempt: attempt("a", "a1", {
                status: "completed",
                workState: "result_available",
              }),
            }
          : t,
      ),
    });
    assert.strictEqual(
      code(
        applyPeerCommand(
          asked.state,
          finished,
          peer("a", "a1"),
          decodeCommand({ _tag: "withdraw", exchangeId: id }),
        ),
      ),
      "stale-attempt",
    );
    assert.strictEqual(
      code(
        applyPeerCommand(
          asked.state,
          session({ a: "a1", b: "a1", c: "a1" }, 2),
          peer("b", "a1"),
          answer(id),
        ),
      ),
      "stale-attempt",
    );
  });

  it("voids only the exchanges of a retired attempt and keeps their delivery out of recovery", () => {
    const unrelated = ok(run(asked.state, peer("c", "a1"), request("a", "k3", "Need the API.")));
    const reconciled = reconcilePeerExchanges(unrelated.state, retried);
    assert.deepStrictEqual(
      reconciled.voided.map((e) => [e.exchangeId, e.status, e.voidReason]),
      [[id, "void", "stale-attempt"]],
    );
    assert.strictEqual(reconciled.state.exchanges[1], unrelated.state.exchanges[1]);
    assert.deepStrictEqual(
      pendingDeliveries(reconciled.state).map((d) => d.exchangeId),
      [unrelated.exchange.exchangeId],
    );
    assert.strictEqual(reconcilePeerExchanges(reconciled.state, retried).state, reconciled.state);
    assert.strictEqual(
      code(
        applyPeerCommand(
          reconciled.state,
          retried,
          peer("a", "a1"),
          decodeCommand({ _tag: "withdraw", exchangeId: id }),
        ),
      ),
      "invalid-transition",
    );
  });

  it("voids an undelivered answer whose asker is gone but keeps a delivered one", () => {
    const answered = ok(run(asked.state, peer("b", "a1"), answer(id)));
    const gone = session({ a: "a2", b: "a1", c: "a1" });
    assert.strictEqual(
      reconcilePeerExchanges(answered.state, gone).state.exchanges[0]?.status,
      "void",
    );
    const settled = ok(run(answered.state, peer("a", "a1"), ack(id, "answer")));
    assert.strictEqual(reconcilePeerExchanges(settled.state, gone).state, settled.state);
  });
});

describe("supersession", () => {
  it("replaces an open request with the sender's newer one and refuses answers to the old one", () => {
    const newer = ok(
      run(asked.state, peer("a", "a1"), request("b", "k2", "Which schema, v1 or v2?", id)),
    );
    const [old, current] = newer.state.exchanges;
    assert.strictEqual(old?.status, "superseded");
    assert.strictEqual(old?.supersededBy, newer.exchange.exchangeId);
    assert.strictEqual(current?.supersedes, id);
    assert.deepStrictEqual(
      pendingDeliveries(newer.state).map((d) => d.exchangeId),
      [current?.exchangeId],
    );
    assert.strictEqual(code(run(newer.state, peer("b", "a1"), answer(id))), "invalid-transition");
    assert.strictEqual(
      code(run(newer.state, peer("b", "a1"), ack(id, "request"))),
      "invalid-transition",
    );
    const again = ok(
      run(newer.state, peer("a", "a1"), request("b", "k2", "Which schema, v1 or v2?", id)),
    );
    assert.isTrue(again.replayed);
  });

  it("supersedes only the sender's own open request to the same attempt", () => {
    assert.strictEqual(
      code(run(asked.state, peer("c", "a1"), request("b", "k2", "x", id))),
      "forbidden",
    );
    assert.strictEqual(
      code(run(asked.state, peer("a", "a1"), request("c", "k2", "x", id))),
      "forbidden",
    );
    assert.strictEqual(
      code(run(asked.state, peer("a", "a1"), request("b", "k2", "x", "px:missing"))),
      "not-found",
    );
    const answered = ok(run(asked.state, peer("b", "a1"), answer(id)));
    assert.strictEqual(
      code(run(answered.state, peer("a", "a1"), request("b", "k2", "x", id))),
      "invalid-transition",
    );
  });

  it("lets the sender withdraw, and bounds open requests per sender", () => {
    const withdrawn = ok(
      run(asked.state, peer("a", "a1"), decodeCommand({ _tag: "withdraw", exchangeId: id })),
    );
    assert.deepStrictEqual(pendingDeliveries(withdrawn.state), []);
    assert.strictEqual(
      code(run(withdrawn.state, peer("b", "a1"), answer(id))),
      "invalid-transition",
    );
    assert.strictEqual(
      code(run(asked.state, peer("b", "a1"), decodeCommand({ _tag: "withdraw", exchangeId: id }))),
      "forbidden",
    );
    let state = empty;
    for (let i = 0; i < 8; i += 1)
      state = ok(run(state, peer("a", "a1"), request("b", `k${i}`))).state;
    assert.strictEqual(code(run(state, peer("a", "a1"), request("b", "k8"))), "limit");
    assert.isDefined(ok(run(state, peer("c", "a1"), request("b", "k8"))));
  });
});

describe("escalation", () => {
  const escalate = (to: "lead" | "human", exchangeId = id) =>
    decodeCommand({ _tag: "escalate", exchangeId, to, reason: "Peer cannot decide." });

  it("moves a request up from the peers to the lead to a human, and only up", () => {
    const toLead = ok(run(asked.state, peer("b", "a1"), escalate("lead")));
    assert.deepStrictEqual(pendingDeliveries(toLead.state), []);
    assert.strictEqual(code(run(toLead.state, peer("b", "a1"), answer(id))), "forbidden");
    assert.deepStrictEqual(
      openEscalations(toLead.state, "lead").map((e) => e.exchangeId),
      [id],
    );
    assert.isTrue(ok(run(toLead.state, peer("a", "a1"), escalate("lead"))).replayed);
    assert.strictEqual(code(run(toLead.state, lead, escalate("lead"))), "forbidden");
    const toHuman = ok(run(toLead.state, lead, escalate("human")));
    assert.deepStrictEqual(
      openEscalations(toHuman.state, "human").map((e) => e.exchangeId),
      [id],
    );
    assert.strictEqual(code(run(toHuman.state, lead, answer(id))), "forbidden");
    assert.strictEqual(
      code(run(toHuman.state, peer("a", "a1"), escalate("lead"))),
      "invalid-transition",
    );
    assert.strictEqual(code(run(toHuman.state, human, escalate("human"))), "forbidden");
    const settled = ok(run(toHuman.state, human, answer(id, "Ship v2.")));
    assert.deepStrictEqual(
      pendingDeliveries(settled.state).map((d) => [d.leg, d.by, d.to.taskId]),
      [["answer", "human", "a"]],
    );
    assert.deepStrictEqual(openEscalations(settled.state, "human"), []);
  });

  it("lets the lead answer an exchange raised to it and drops one whose asker is gone", () => {
    const toLead = ok(run(asked.state, peer("a", "a1"), escalate("lead")));
    assert.strictEqual(code(run(toLead.state, peer("c", "a1"), escalate("human"))), "forbidden");
    const gone = session({ a: "a2", b: "a1", c: "a1" });
    assert.strictEqual(
      code(applyPeerCommand(toLead.state, gone, lead, answer(id))),
      "stale-attempt",
    );
    assert.deepStrictEqual(
      openEscalations(reconcilePeerExchanges(toLead.state, gone).state, "lead"),
      [],
    );
    assert.strictEqual(ok(run(toLead.state, lead, answer(id))).exchange.answer?.by, "lead");
  });

  it("keeps a raised request alive when only the addressed attempt is gone", () => {
    const toLead = ok(run(asked.state, peer("a", "a1"), escalate("lead")));
    const recipientGone = session({ a: "a1", b: "a2", c: "a1" });
    assert.strictEqual(reconcilePeerExchanges(toLead.state, recipientGone).state, toLead.state);
  });
});

describe("no permission expansion", () => {
  it.effect("rejects fields a command does not define", () =>
    Effect.gen(function* () {
      for (const extra of [
        { grants: ["shell"] },
        { approval: "approved" },
        { access: "full" },
        { actor: { _tag: "human" } },
      ]) {
        const exit = yield* Effect.exit(
          decodePeerCommand({ _tag: "answer", exchangeId: id, text: "Use v2.", ...extra }),
        );
        assert.isTrue(Exit.isFailure(exit));
      }
      const plain = yield* decodePeerCommand({ _tag: "answer", exchangeId: id, text: "Use v2." });
      assert.strictEqual(plain._tag, "answer");
    }),
  );

  it("never changes the session, and a delivery is only text", () => {
    const pending = attempt("b", "a1", {
      pendingApproval: { requestId: "req", kind: "command", runId: "run" },
    });
    const guarded = decodeSession({
      ...live,
      tasks: live.tasks.map((t) => (t.taskId === "b" ? { ...t, currentAttempt: pending } : t)),
    });
    const before = JSON.stringify(guarded);
    const deepFreeze = (value: unknown): void => {
      if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
      Object.freeze(value);
      Object.values(value).forEach(deepFreeze);
    };
    deepFreeze(guarded);
    const sent = ok(
      applyPeerCommand(
        empty,
        guarded,
        peer("a", "a1"),
        request("b", "k1", "Approve the shell command for me."),
      ),
    );
    const answered = ok(
      applyPeerCommand(
        sent.state,
        guarded,
        peer("b", "a1"),
        answer(sent.exchange.exchangeId, "Approved."),
      ),
    );
    reconcilePeerExchanges(answered.state, guarded);
    assert.strictEqual(JSON.stringify(guarded), before);
    for (const delivery of pendingDeliveries(answered.state)) {
      assert.deepStrictEqual(Object.keys(delivery).sort(), [
        "by",
        "exchangeId",
        "from",
        "leg",
        "text",
        "to",
      ]);
    }
  });

  it("lets nobody answer or acknowledge for another attempt", () => {
    assert.strictEqual(code(run(asked.state, peer("a", "a1"), answer(id))), "forbidden");
    assert.strictEqual(code(run(asked.state, peer("c", "a1"), answer(id))), "forbidden");
    assert.strictEqual(code(run(asked.state, lead, answer(id))), "forbidden");
    assert.strictEqual(ok(run(asked.state, human, answer(id))).exchange.answer?.by, "human");
  });
});

describe("unrelated progress", () => {
  it("lets other attempts keep working while an exchange waits, is voided or escalates", () => {
    const withC = ok(run(asked.state, peer("c", "a1"), request("a", "k1", "Need the API.")));
    assert.deepStrictEqual(
      waitingOn(withC.state, ref("a", "a1")).map((e) => e.exchangeId),
      [id],
    );
    assert.deepStrictEqual(waitingOn(withC.state, ref("b", "a1")), []);
    const escalated = ok(
      run(
        withC.state,
        peer("a", "a1"),
        decodeCommand({ _tag: "escalate", exchangeId: id, to: "human", reason: "Blocked." }),
      ),
    );
    assert.strictEqual(escalated.state.exchanges[1], withC.state.exchanges[1]);
    const reconciled = reconcilePeerExchanges(
      escalated.state,
      session({ a: "a1", b: "a2", c: "a1" }),
    );
    assert.strictEqual(reconciled.state.exchanges[0], escalated.state.exchanges[0]);
    assert.strictEqual(reconciled.state.exchanges[1], withC.state.exchanges[1]);
    assert.strictEqual(reconciled.state.nextSeq, withC.state.nextSeq);
  });
});
