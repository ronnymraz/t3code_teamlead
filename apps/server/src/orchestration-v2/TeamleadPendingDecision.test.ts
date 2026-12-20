import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, MessageId, TeamleadSession, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { clientSubmission } from "./TeamleadChat.ts";
import { assessMerge, mergeEvidenceStillMatches } from "./TeamleadMergeDecision.ts";
import {
  transition,
  restriction,
  type DecisionTarget,
  type FollowUp,
} from "./TeamleadPendingDecision.ts";

const scope = { environmentId: EnvironmentId.make("here"), leadThreadId: ThreadId.make("lead") };
const repositoryId = "github.com/acme/app";
const revision = 70;
const session = Schema.decodeSync(TeamleadSession)({
  scope,
  revision,
  planVersion: 3,
  startApproval: null,
  tasks: Array.from({ length: 24 }, (_, index) => {
    const taskId = "review-" + (index + 1);
    const result = {
      planVersion: 3,
      taskId,
      attemptId: "attempt-" + taskId,
      resultSha: (index + 1).toString(16).padStart(40, "0"),
    };
    return {
      taskId,
      acceptedResult: result,
      review: { result, verdict: "approved" },
      currentAttempt: {
        ...result,
        delegationId: taskId,
        child: { environmentId: "here", threadId: taskId },
        childRunId: "run",
        providerInstanceId: "codex",
        model: "model",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        pendingApproval: null,
        questions: [],
        resultIdentity: { branch: "worker/" + taskId, runId: "run", driver: "codex" },
      },
      landingCheck: {
        target: {
          operation: "merge",
          repositoryId,
          result,
          destinationRef: "refs/heads/main",
          destinationTipSha: "a".repeat(40),
        },
        status: "ready",
        checkedAt: "2026-01-01T00:00:00.000Z",
      },
      landingAuthorization: null,
    };
  }),
});
const choices = session.tasks.map((task, index) => {
  const target = task.landingCheck!.target;
  const sourceBranch = task.currentAttempt!.resultIdentity!.branch;
  return {
    target,
    sourceBranch,
    title: task.taskId,
    destinationTipSha: target.destinationTipSha!,
    pull: {
      number: 24 - index,
      sourceRepositoryId: repositoryId,
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      headSha: target.result.resultSha,
      headBranch: sourceBranch,
      baseBranch: "main",
      checks: [],
    },
  } as const;
});

function submission(id: string, text: string) {
  return clientSubmission(
    {
      type: "message.dispatch",
      commandId: CommandId.make("send-" + id),
      threadId: scope.leadThreadId,
      messageId: MessageId.make(id),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "mobile",
    },
    "human",
  )!;
}

function approval(id: string, text: string) {
  const { messageId, sessionId, text: body } = submission(id, text);
  const { decision } = assessMerge({
    session,
    observations: choices,
    context: { scope, revision, messageId, choices, focus: [], competingDecision: false },
    message: { messageId, sessionId, body, revision, subject: "desktop-bootstrap", usedBy: null },
  });
  assert.isDefined(decision);
  const { actor, bindings } = decision;
  const targets = bindings.map((target) => ({
    scope,
    revision,
    actor,
    target,
    planVersion: session.planVersion,
    replyTo: null,
  }));
  return { decision, targets };
}

const first = approval("first", "Merge #19");
const second = approval("second", "Merge #21");
const a = first.targets[0]!;
const b = second.targets[0]!;
const both = [a, b];

function follow(
  id: string,
  text: string,
  candidates: readonly DecisionTarget[] = both,
  sequence = 1,
): FollowUp {
  return { scope, message: submission(id, text), sequence, candidates };
}

it("keeps separate approvals among 24 reviews and distinguishes an objection from a status question", () => {
  const before = structuredClone([first, second]);
  assert.deepEqual(
    [first, second].flatMap(({ decision }) =>
      choices.filter((c) => mergeEvidenceStillMatches(decision, c)).map((c) => c.pull.number),
    ),
    [19, 21],
  );
  for (const [text, interpretation, expected19, expected21] of [
    ["Keep going", { kind: "unrelated" }, "preserve", "preserve"],
    ["Are we done?", { kind: "unrelated" }, "preserve", "preserve"],
    ["Start separate work on the docs", { kind: "unrelated" }, "preserve", "preserve"],
    ["I changed my mind about #19", { kind: "withdraw", targets: [a] }, "withdraw", "preserve"],
    ["Stop both", { kind: "withdraw", targets: both }, "withdraw", "withdraw"],
    [
      "Wait for CI on #21",
      { kind: "condition", targets: [b], require: "ci" },
      "preserve",
      "condition",
    ],
    ["I meant #18 instead of #19", { kind: "replace", targets: [a] }, "withdraw", "preserve"],
    ["Why are you merging #21 before CI?", { kind: "ambiguous", targets: [b] }, "preserve", "hold"],
    [
      "Didn't I tell you to stop both?",
      { kind: "withdraw", targets: both },
      "withdraw",
      "withdraw",
    ],
  ] as const) {
    const followUp = follow("later", text);
    const pending = transition([], { followUp });
    assert.deepEqual(
      both.map((t) => restriction(pending, t).kind),
      ["hold", "hold"],
    );
    const history = transition(pending, { followUp, interpretation });
    assert.deepEqual(
      both.map((t) => restriction(history, t).kind),
      [expected19, expected21],
      text,
    );
    assert.deepEqual(history, [{ followUp, interpretation }]);
  }
  assert.deepEqual([first, second], before);
});

it("holds just the plausible targets until the corresponding ambiguity is explicitly resolved", () => {
  const question = follow("question", "Why would you merge these now?");
  const answer = follow("answer", "I was only asking about #21");
  const clarifies = {
    messageId: question.message.messageId,
    sequence: question.sequence,
    targets: [a],
  };
  const other = follow("status", "Are we done?");
  let history = transition([], { followUp: question });
  history = transition(history, {
    followUp: question,
    interpretation: { kind: "ambiguous", targets: both },
  });
  history = transition(history, { followUp: other });
  history = transition(history, { followUp: other, interpretation: { kind: "unrelated" } });
  history = transition(history, { followUp: answer });
  assert.deepEqual(
    both.map((t) => restriction(history, t).kind),
    ["hold", "hold"],
  );
  const stale = transition(history, {
    followUp: answer,
    interpretation: { kind: "unrelated", clarifies: { ...clarifies, sequence: 0 } },
  });
  assert.equal(restriction(stale, a).kind, "hold");
  history = transition(history, {
    followUp: answer,
    interpretation: { kind: "unrelated", clarifies },
  });
  assert.deepEqual(
    both.map((t) => restriction(history, t).kind),
    ["preserve", "hold"],
  );
  const stop = follow("stop", "Don't merge #21", [b]);
  history = transition(history, { followUp: stop });
  history = transition(history, {
    followUp: stop,
    interpretation: { kind: "withdraw", targets: [b] },
  });
  assert.deepEqual(
    both.map((t) => restriction(history, t).kind),
    ["preserve", "withdraw"],
  );
  assert.equal(history[0]?.interpretation?.kind, "ambiguous");
});

it("intersects batch restrictions without transferring a correction to a different approval", () => {
  const batch = approval("batch", "Merge #19 and #21 and #23").targets;
  const [left, middle, right] = batch;
  const one = follow("one", "Leave #23 out", [...batch, a]);
  const two = follow("two", "Only the last two from that list", batch.toReversed());
  const start = transition(transition([], { followUp: one }), { followUp: two });
  for (const keep of [[a], [left!, b], [], batch]) {
    assert.strictEqual(
      transition(start, { followUp: one, interpretation: { kind: "narrow", keep } }),
      start,
    );
  }
  const history = transition(
    transition(start, {
      followUp: two,
      interpretation: { kind: "narrow", keep: [middle!, right!] },
    }),
    { followUp: one, interpretation: { kind: "narrow", keep: [left!, middle!] } },
  );
  assert.deepEqual(
    [...batch, ...both].map((t) => restriction(history, t).kind),
    ["withdraw", "preserve", "withdraw", "preserve", "preserve"],
  );
});

it("never clears another pending interpretation or restores withdrawn eligibility in any completion order", () => {
  const events = [
    {
      followUp: follow("local", "Run local checks first", [a]),
      interpretation: { kind: "condition", targets: [a], require: "local" },
    },
    {
      followUp: follow("ci", "Wait for CI", both),
      interpretation: { kind: "condition", targets: both, require: "ci" },
    },
    {
      followUp: follow("stop", "Leave #21 alone", [b]),
      interpretation: { kind: "withdraw", targets: [b] },
    },
    { followUp: follow("other", "How much longer?"), interpretation: { kind: "unrelated" } },
  ] as const;
  const staged = events.reduce<ReturnType<typeof transition>>(
    (history, { followUp }) => transition(history, { followUp }),
    [],
  );
  function resolve(
    history: ReturnType<typeof transition>,
    remaining: readonly (typeof events)[number][],
  ) {
    const [local, ci, stop, other] = events.map((e) => remaining.includes(e));
    assert.deepEqual(
      restriction(history, a),
      local || ci || other ? { kind: "hold" } : { kind: "condition", require: ["local", "ci"] },
    );
    assert.equal(restriction(history, b).kind, stop ? "hold" : "withdraw");
    for (const event of remaining) {
      const next = transition(history, event);
      assert.strictEqual(transition(next, event), next);
      assert.strictEqual(transition(next, { followUp: event.followUp }), next);
      assert.strictEqual(
        transition(next, { followUp: event.followUp, interpretation: { kind: "unrelated" } }),
        next,
      );
      resolve(
        next,
        remaining.filter((e) => e !== event),
      );
    }
  }
  resolve(staged, events);
});

it("rejects stale interpretations across edits, including an edit back to the original words", () => {
  const original = follow("edit", "Keep going", [a]);
  const edit = follow("edit", "Stop #19", [a], 2);
  const restored = { ...original, sequence: 3 };
  const staged = transition([], { followUp: original });
  assert.equal(restriction(staged, b).kind, "preserve");
  const redirected = transition(staged, { followUp: follow("edit", "Stop #21", [b], 2) });
  assert.deepEqual(
    both.map((t) => restriction(redirected, t).kind),
    ["preserve", "hold"],
  );
  const edited = transition(staged, { followUp: edit });
  const current = transition(edited, { followUp: restored });
  for (const followUp of [
    original,
    edit,
    { ...restored, message: edit.message },
    { ...restored, candidates: both },
  ]) {
    assert.strictEqual(
      transition(current, { followUp, interpretation: { kind: "unrelated" } }),
      current,
    );
  }
  assert.strictEqual(transition(current, { followUp: edit }), current);
  assert.equal(restriction(current, a).kind, "hold");
  assert.equal(
    restriction(
      transition(current, { followUp: restored, interpretation: { kind: "unrelated" } }),
      a,
    ).kind,
    "preserve",
  );
  const stopped = transition(edited, {
    followUp: edit,
    interpretation: { kind: "withdraw", targets: [a] },
  });
  const later = transition(transition(stopped, { followUp: restored }), {
    followUp: restored,
    interpretation: { kind: "unrelated" },
  });
  assert.equal(restriction(later, a).kind, "withdraw");
});

it("binds follow-ups to the original reply, action, version, result and PR across reordered choices", () => {
  const replyTo = { messageId: MessageId.make("ask"), quote: "Start plan 3?" };
  const plan = {
    scope,
    revision,
    actor: { ...a.actor, citation: { messageId: MessageId.make("answer"), quote: "Go ahead" } },
    replyTo,
    planVersion: 3,
    target: { _tag: "approveAndStart", planVersion: 3, confirmedBaseSha: "a".repeat(40) },
  } as const;
  const followUp = follow("change", "Cancel the plan and #19", [plan, a]);
  const pending = transition([], { followUp });
  const { target } = a.target;
  const unrelated: DecisionTarget[] = [
    { ...plan, target: { _tag: "declineProposal", planVersion: 3 } },
    { ...plan, planVersion: 4 },
    { ...plan, replyTo: { ...replyTo, quote: "Resume the team?" } },
    { ...plan, replyTo: { ...replyTo, messageId: MessageId.make("other") } },
    {
      ...a,
      actor: {
        ...a.actor,
        citation: { ...a.actor.citation, messageId: MessageId.make("new-approval") },
      },
    },
    { ...a, target: { ...a.target, pullNumber: 21 } },
    { ...a, target: { ...a.target, target: { ...target, operation: "push" } } },
    { ...a, target: { ...a.target, target: { ...target, repositoryId: "github.com/acme/other" } } },
    { ...a, target: { ...a.target, target: { ...target, result: b.target.target.result } } },
    {
      ...a,
      target: {
        ...a.target,
        target: { ...target, result: { ...target.result, resultSha: "b".repeat(40) } },
      },
    },
    { ...a, scope: { ...scope, environmentId: EnvironmentId.make("remote") } },
  ];
  for (const t of unrelated) {
    assert.strictEqual(
      transition(pending, { followUp, interpretation: { kind: "withdraw", targets: [t] } }),
      pending,
    );
    assert.equal(restriction(pending, t).kind, "preserve");
  }
  const history = transition(pending, {
    followUp,
    interpretation: { kind: "withdraw", targets: [a, plan] },
  });
  assert.deepEqual(
    [plan, a, b].map((t) => restriction(history, t).kind),
    ["withdraw", "withdraw", "preserve"],
  );
  assert.deepEqual(
    unrelated.filter((t) => restriction(history, t).kind !== "preserve"),
    [],
  );
});
