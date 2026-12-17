import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  TeamleadAttempt,
  TeamleadAttemptId,
  TeamleadPlan,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type TeamleadSession,
  TeamleadTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeDynamicToolItem, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as Stall from "./TeamleadStall.ts";

const minute = 60_000;
const policy: Stall.StallPolicy = { progressMs: 10 * minute, toolMs: 60 * minute };
const t0 = Date.parse("2026-12-01T09:00:00.000Z");
const at = (offsetMs: number) => DateTime.makeUnsafe(t0 + offsetMs);

const scope = { environmentId: EnvironmentId.make("local"), leadThreadId: ThreadId.make("lead") };
const childThread = ThreadId.make("child");
const child = { environmentId: scope.environmentId, threadId: childThread };
const runId = RunId.make("run");
const baseSha = "a".repeat(40);
const worker = {
  environmentId: "local",
  providerInstanceId: "codex",
  model: "model",
  role: "implementation",
};
const plan = Schema.decodeUnknownSync(TeamleadPlan)({
  version: 1,
  brief: "Build",
  baseSha,
  maxParallelism: 2,
  tasks: [
    { taskId: "first", title: "first", brief: "Implement", worker, dependsOn: [] },
    { taskId: "second", title: "second", brief: "Implement", worker, dependsOn: ["first"] },
  ],
});
const first = TeamleadTaskId.make("first");
const second = TeamleadTaskId.make("second");
const running = Schema.decodeSync(TeamleadAttempt)({
  planVersion: 1,
  taskId: "first",
  attemptId: "attempt-1",
  delegationId: "delegate",
  child,
  childRunId: runId,
  providerInstanceId: "codex",
  model: "model",
  status: "running",
  workState: "working",
  hasPendingChildRuns: false,
  pendingApproval: null,
  questions: [],
});
const question = (ownership: "lead-answerable" | "human-reserved") => ({
  child,
  requestId: RuntimeRequestId.make("question"),
  runId,
  ownership,
  blocking: true,
  status: "pending" as const,
});
const completed: TeamleadAttempt = {
  ...running,
  status: "completed",
  workState: "result_available",
  actualBaseSha: baseSha,
  resultSha: "b".repeat(40),
};
const result = {
  planVersion: 1,
  taskId: first,
  attemptId: running.attemptId,
  resultSha: "b".repeat(40),
};

const session = (
  attempt: TeamleadAttempt | null,
  extra: Partial<TeamleadSession["tasks"][number]> = {},
  approved = true,
): TeamleadSession => ({
  scope,
  revision: 3,
  planVersion: 1,
  startApproval: approved ? { planVersion: 1, confirmedBaseSha: baseSha } : null,
  tasks: [
    {
      taskId: first,
      currentAttempt: attempt,
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
      ...extra,
    },
    {
      taskId: second,
      currentAttempt: null,
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
    },
  ],
});

const tool = (
  id: string,
  status: OrchestrationV2TurnItem["status"],
  startedOffset: number,
  updatedOffset: number,
) =>
  makeDynamicToolItem(childThread, TurnItemId.make(id), at(updatedOffset), {
    status,
    startedAt: at(startedOffset),
    completedAt: status === "running" ? null : at(updatedOffset),
  });
const toolEvent = (
  id: string,
  status: OrchestrationV2TurnItem["status"],
  startedOffset: number,
  updatedOffset: number,
  cleanup = false,
): OrchestrationV2DomainEvent => ({
  ...turnItemUpdatedEvent(
    `e-${id}-${updatedOffset}`,
    tool(id, status, startedOffset, updatedOffset),
  ),
  ...(cleanup ? { cleanup: true as const } : {}),
});
const progressEvent = (offset: number): OrchestrationV2DomainEvent =>
  turnItemUpdatedEvent(`e-msg-${offset}`, {
    ...tool("message", "completed", offset, offset),
    type: "file_change",
    fileName: "a.ts",
  } as OrchestrationV2TurnItem);
const notice = (offset: number): OrchestrationV2DomainEvent =>
  turnItemUpdatedEvent(`e-notice-${offset}`, {
    ...tool("notice", "completed", offset, offset),
    type: "system_notice",
    message: "heartbeat",
  } as OrchestrationV2TurnItem);
const providerError = (offset: number, retryDelayMs: number | null): OrchestrationV2DomainEvent =>
  turnItemUpdatedEvent(`e-error-${offset}`, {
    ...tool("error", "failed", offset, offset),
    type: "error",
    failure: { class: "usage_limit", message: "Limit reached", code: null, retryable: true },
    ...(retryDelayMs === null ? {} : { retry: { attempt: 1, maxAttempts: 3, retryDelayMs } }),
  } as OrchestrationV2TurnItem);

describe("classifyTask", () => {
  const classify = (s: TeamleadSession, now = t0, activity = Stall.emptyActivity(t0)) =>
    Stall.classifyTask({ session: s, plan, taskId: first, activity, now, policy });

  it("distinguishes waiting for people, peers and dependencies from progress", () => {
    assert.deepStrictEqual(classify(session(null, {}, false)), {
      kind: "human-input",
      reason: "start-approval",
    });
    assert.deepStrictEqual(classify(session(null)), { kind: "ready" });
    assert.deepStrictEqual(
      Stall.classifyTask({
        session: session(null),
        plan,
        taskId: second,
        activity: Stall.emptyActivity(t0),
        now: t0,
      }),
      { kind: "blocked-dependency", on: [first] },
    );
    assert.deepStrictEqual(
      classify(
        session({
          ...running,
          pendingApproval: {
            requestId: RuntimeRequestId.make("approval"),
            kind: "command",
            runId,
          },
        }),
      ),
      { kind: "human-input", reason: "approval" },
    );
    assert.deepStrictEqual(
      classify(session({ ...running, questions: [question("human-reserved")] })),
      { kind: "human-input", reason: "question" },
    );
    assert.deepStrictEqual(
      classify(session({ ...running, questions: [question("lead-answerable")] })),
      { kind: "peer-wait", on: "lead" },
    );
    assert.deepStrictEqual(classify(session({ ...running, hasPendingChildRuns: true })), {
      kind: "peer-wait",
      on: "children",
    });
    // Waiting never stalls, however long it lasts.
    assert.deepStrictEqual(
      classify(session({ ...running, hasPendingChildRuns: true }), t0 + 48 * 60 * minute),
      { kind: "peer-wait", on: "children" },
    );
  });

  it("separates review, terminal interruption and finished work", () => {
    assert.deepStrictEqual(classify(session(completed)), { kind: "review", verdict: "none" });
    assert.deepStrictEqual(
      classify(session(completed, { review: { result, verdict: "changes-requested" } })),
      { kind: "review", verdict: "changes-requested" },
    );
    assert.deepStrictEqual(
      classify(
        session(completed, { review: { result, verdict: "approved" }, acceptedResult: result }),
      ),
      { kind: "idle" },
    );
    assert.deepStrictEqual(classify(session({ ...running, status: "interrupted" })), {
      kind: "provider-interruption",
      cause: "terminal",
      since: null,
      deadline: null,
    });
    assert.deepStrictEqual(classify(session({ ...running, status: "cancelled" })), {
      kind: "idle",
    });
  });

  it("gives a long tool its own deadline before calling it stalled", () => {
    const activity = Stall.applyEvent(Stall.emptyActivity(t0), toolEvent("build", "running", 0, 0));
    assert.deepStrictEqual(classify(session(running), t0 + 30 * minute, activity), {
      kind: "long-tool",
      since: t0,
      deadline: t0 + 60 * minute,
    });
    assert.deepStrictEqual(classify(session(running), t0 + 60 * minute, activity), {
      kind: "stalled",
      previous: "long-tool",
      since: t0,
      deadline: t0 + 60 * minute,
    });
    assert.deepStrictEqual(classify(session(running), t0 + 10 * minute), {
      kind: "stalled",
      previous: "working",
      since: t0,
      deadline: t0 + 10 * minute,
    });
  });

  it("waits out an announced provider retry and holds an unannounced interruption", () => {
    const retrying = Stall.applyEvent(Stall.emptyActivity(t0), providerError(minute, 5 * minute));
    assert.deepStrictEqual(classify(session(running), t0 + 15 * minute, retrying), {
      kind: "provider-interruption",
      cause: "error",
      since: t0 + minute,
      deadline: t0 + 16 * minute,
    });
    assert.strictEqual(classify(session(running), t0 + 16 * minute, retrying).kind, "stalled");
    const stopped = Stall.applyEvent(Stall.emptyActivity(t0), providerError(minute, null));
    assert.deepStrictEqual(classify(session(running), t0 + 24 * 60 * minute, stopped), {
      kind: "provider-interruption",
      cause: "error",
      since: t0 + minute,
      deadline: null,
    });
    const resumed = Stall.applyEvent(stopped, progressEvent(2 * minute));
    assert.strictEqual(resumed.interruption, null);
  });
});

describe("activity", () => {
  it("ignores streaming tool output, notices and cleanup as progress", () => {
    const started = Stall.applyEvent(Stall.emptyActivity(t0), toolEvent("build", "running", 0, 0));
    assert.strictEqual(started.openTools.get(TurnItemId.make("build")), t0);
    assert.strictEqual(
      Stall.applyEvent(started, toolEvent("build", "running", 0, minute)),
      started,
    );
    assert.strictEqual(Stall.applyEvent(started, notice(2 * minute)), started);
    const cleaned = Stall.applyEvent(
      started,
      toolEvent("build", "interrupted", 0, 3 * minute, true),
    );
    assert.strictEqual(cleaned.openTools.size, 0);
    assert.strictEqual(cleaned.lastMeaningfulAt, t0);
    const finished = Stall.applyEvent(started, toolEvent("build", "completed", 0, 4 * minute));
    assert.strictEqual(finished.openTools.size, 0);
    assert.strictEqual(finished.lastMeaningfulAt, t0 + 4 * minute);
    const detached = Stall.applyEvent(finished, {
      id: EventId.make("detached"),
      type: "provider-session.detached",
      threadId: childThread,
      occurredAt: at(5 * minute),
      payload: { providerSessionId: ProviderSessionId.make("session"), detachedAt: at(5 * minute) },
    });
    assert.deepStrictEqual(detached.interruption, {
      at: t0 + 5 * minute,
      cause: "detached",
      retryDelayMs: null,
    });
  });

  it("rebuilds the same activity from persisted turn items", () => {
    const items = [
      tool("done", "completed", 0, 2 * minute),
      tool("build", "running", 3 * minute, 3 * minute),
    ];
    const live = items.reduce(
      (activity, item) => Stall.applyEvent(activity, turnItemUpdatedEvent(item.id, item)),
      Stall.emptyActivity(t0),
    );
    assert.deepStrictEqual(Stall.restoreActivity(items.toReversed(), t0), live);
  });

  it("anchors a running tool at its persisted start, however late its output was persisted", () => {
    const error = providerError(4 * minute, minute).payload as OrchestrationV2TurnItem;
    const live = [
      toolEvent("build", "running", 3 * minute, 3 * minute),
      turnItemUpdatedEvent("error", error),
      toolEvent("build", "running", 3 * minute, 6 * minute),
    ].reduce(Stall.applyEvent, Stall.emptyActivity(t0));
    assert.strictEqual(live.lastMeaningfulAt, t0 + 3 * minute);
    // First seen late, as after a restart, the tool still counts from its start.
    assert.strictEqual(
      Stall.applyEvent(
        Stall.emptyActivity(t0),
        toolEvent("build", "running", 3 * minute, 6 * minute),
      ).lastMeaningfulAt,
      t0 + 3 * minute,
    );
    // Persisted, the running tool only carries its last output time.
    const restored = Stall.restoreActivity(
      [tool("build", "running", 3 * minute, 6 * minute), error],
      t0,
    );
    assert.deepStrictEqual(restored, live);
  });
});

describe("TeamleadStallMonitor", () => {
  // Lets the forked deadline fiber run the evaluation a change requested.
  const settle = Effect.repeat(Effect.yieldNow, { times: 4 });
  const monitor = Effect.fn(function* () {
    const raised: Stall.StallSignal[] = [];
    const service = yield* Stall.make({
      policy,
      raise: (signal) => Effect.sync(() => void raised.push(signal)),
    });
    return { service, raised };
  });

  it.effect("raises one stall at the fake-clock deadline and re-arms after new progress", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* TestClock.adjust(10 * minute - 1);
      assert.strictEqual(raised.length, 0);
      assert.strictEqual((yield* service.diagnostics).armedDeadline, t0 + 10 * minute);
      yield* TestClock.adjust(1);
      assert.strictEqual(raised.length, 1);
      assert.deepStrictEqual(raised[0], {
        scope,
        attempt: { planVersion: 1, taskId: first, attemptId: running.attemptId },
        child,
        previous: "working",
        since: t0,
        deadline: t0 + 10 * minute,
        key: Stall.stallKey(raised[0]!.attempt, "working", t0),
      });

      // Deduplicated: nothing is armed and nothing evaluates while the stall stands.
      const { evaluations } = yield* service.diagnostics;
      assert.strictEqual((yield* service.diagnostics).armedDeadline, null);
      yield* service.track(scope, running, t0 + 10 * minute);
      yield* TestClock.adjust(24 * 60 * minute);
      assert.strictEqual(raised.length, 1);
      assert.strictEqual((yield* service.diagnostics).evaluations, evaluations);

      const resumedAt = t0 + 24 * 60 * minute + 10 * minute;
      yield* service.observe(progressEvent(resumedAt - t0));
      yield* settle;
      assert.strictEqual((yield* service.diagnostics).armedDeadline, resumedAt + 10 * minute);
      yield* TestClock.adjust(20 * minute);
      assert.strictEqual(raised.length, 2);
      assert.notStrictEqual(raised[1]!.key, raised[0]!.key);
    }),
  );

  it.effect("does no work while an attempt waits on a person or a peer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, { ...running, questions: [question("human-reserved")] }, t0);
      yield* service.track(
        scope,
        {
          ...running,
          attemptId: TeamleadAttemptId.make("attempt-2"),
          child: { ...child, threadId: ThreadId.make("child-2") },
          hasPendingChildRuns: true,
        },
        t0,
      );
      yield* settle;
      const before = yield* service.diagnostics;
      assert.strictEqual(before.armedDeadline, null);
      yield* TestClock.adjust(7 * 24 * 60 * minute);
      assert.deepStrictEqual(yield* service.diagnostics, before);
      assert.deepStrictEqual(raised, []);
      assert.deepStrictEqual(
        (yield* service.conditions).map((c) => c.condition),
        [
          { kind: "human-input", reason: "question" },
          { kind: "peer-wait", on: "children" },
        ],
      );
    }),
  );

  it.effect("streamed activity never wakes the monitor before its deadline", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* service.observe(toolEvent("build", "running", 0, 0));
      yield* settle;
      const { evaluations } = yield* service.diagnostics;
      for (let i = 1; i <= 50; i++) {
        yield* TestClock.adjust(minute);
        yield* service.observe(toolEvent("build", "running", 0, i * minute));
      }
      // Fifty output updates and fifty minutes pass without a single evaluation.
      assert.strictEqual((yield* service.diagnostics).evaluations, evaluations);
      assert.strictEqual((yield* service.diagnostics).armedDeadline, t0 + 60 * minute);
      assert.strictEqual(raised.length, 0);
      yield* TestClock.adjust(10 * minute);
      assert.strictEqual(raised.length, 1);
      assert.strictEqual(raised[0]!.previous, "long-tool");
    }),
  );

  it.effect("reconciles after a restart from persisted anchors without raising twice", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const before = yield* monitor();
      yield* before.service.track(scope, running, t0);
      yield* before.service.observe(progressEvent(minute));
      yield* TestClock.adjust(11 * minute);
      assert.strictEqual(before.raised.length, 1);
      const persistedKey = before.raised[0]!.key;

      // The server was down for an hour. Activity comes back from the child's turn items.
      yield* TestClock.adjust(60 * minute);
      const items = [
        { ...tool("file", "completed", minute, minute), type: "file_change", fileName: "a.ts" },
      ] as OrchestrationV2TurnItem[];
      const activity = Stall.restoreActivity(items, t0);
      const fresh = yield* monitor();
      yield* fresh.service.reconcile([{ scope, attempt: running, activity }]);
      yield* settle;
      assert.strictEqual(fresh.raised.length, 1);
      assert.strictEqual(fresh.raised[0]!.key, persistedKey);
      // Repeating reconciliation keeps the raised stall.
      yield* fresh.service.reconcile([{ scope, attempt: running, activity }]);
      yield* settle;
      assert.strictEqual(fresh.raised.length, 1);

      const remembered = yield* monitor();
      yield* remembered.service.reconcile([
        { scope, attempt: running, activity, raisedKey: persistedKey },
      ]);
      yield* TestClock.adjust(24 * 60 * minute);
      assert.deepStrictEqual(remembered.raised, []);

      // A finished attempt stops being watched.
      yield* fresh.service.track(scope, completed, t0 + 72 * minute);
      assert.deepStrictEqual(yield* fresh.service.conditions, []);
    }),
  );

  it.effect("times a stall from the end of a long wait and raises it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* TestClock.adjust(minute);
      yield* service.track(scope, { ...running, hasPendingChildRuns: true }, t0 + minute);
      yield* TestClock.adjust(2 * 60 * minute);
      assert.deepStrictEqual(raised, []);

      // The wait ends and the child goes silent.
      const resumedAt = t0 + 121 * minute;
      yield* service.track(scope, running, resumedAt);
      yield* settle;
      assert.strictEqual((yield* service.diagnostics).armedDeadline, resumedAt + 10 * minute);
      yield* TestClock.adjust(10 * minute - 1);
      assert.deepStrictEqual(raised, []);
      yield* TestClock.adjust(1);
      assert.strictEqual(raised.length, 1);
      assert.deepStrictEqual(
        { previous: raised[0]!.previous, since: raised[0]!.since, deadline: raised[0]!.deadline },
        { previous: "working", since: resumedAt, deadline: resumedAt + 10 * minute },
      );
    }),
  );

  it.effect("raises at once when a change leaves an attempt already overdue", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* service.observe(toolEvent("build", "running", 0, 0));
      yield* TestClock.adjust(30 * minute);
      // Recovery closes the tool without progress; nothing has happened since t0.
      yield* service.observe(toolEvent("build", "interrupted", 0, 30 * minute, true));
      yield* settle;
      assert.strictEqual(raised.length, 1);
      assert.deepStrictEqual(
        { previous: raised[0]!.previous, since: raised[0]!.since },
        { previous: "working", since: t0 },
      );
    }),
  );

  it.effect("keeps a running tool's deadline at its persisted start across a restart", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const before = yield* monitor();
      yield* before.service.track(scope, running, t0);
      yield* before.service.observe(toolEvent("build", "running", 0, 0));
      yield* TestClock.adjust(55 * minute);
      yield* before.service.observe(toolEvent("build", "running", 0, 55 * minute));

      // The server restarts at t0 + 55m; the tool keeps streaming output.
      const restored = yield* monitor();
      const activity = Stall.restoreActivity([tool("build", "running", 0, 55 * minute)], t0);
      yield* restored.service.reconcile([{ scope, attempt: running, activity }]);
      // An attempt change persisted before the restart keeps its own time, not the restart's.
      const tracked = yield* monitor();
      yield* tracked.service.track(scope, running, t0 + 50 * minute);
      yield* settle;
      for (const { service } of [before, restored, tracked])
        assert.strictEqual((yield* service.diagnostics).armedDeadline, t0 + 60 * minute);

      yield* TestClock.adjust(5 * minute);
      assert.strictEqual(tracked.raised[0]?.since, t0 + 50 * minute);
      for (const { raised } of [before, restored]) {
        assert.strictEqual(raised.length, 1);
        assert.deepStrictEqual(
          { previous: raised[0]!.previous, since: raised[0]!.since },
          { previous: "long-tool", since: t0 },
        );
      }
    }),
  );
});
