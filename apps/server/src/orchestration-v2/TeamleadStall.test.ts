import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  TeamleadAttempt,
  TeamleadAttemptId,
  TeamleadStoredPlan,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type TeamleadSession,
  TeamleadTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makeRun,
  runEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as Stall from "./TeamleadStall.ts";

const minute = 60_000;
const policy: Stall.StallPolicy = Stall.defaultStallPolicy;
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
const plan = Schema.decodeUnknownSync(TeamleadStoredPlan)({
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
const decodeAttempt = Schema.decodeSync(TeamleadAttempt);
const running = decodeAttempt({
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

const detach: OrchestrationV2DomainEvent = {
  id: EventId.make("detached"),
  type: "provider-session.detached",
  threadId: childThread,
  occurredAt: at(5 * minute),
  payload: { providerSessionId: ProviderSessionId.make("session"), detachedAt: at(5 * minute) },
};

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
      classify(
        session(null, {
          inputConflict: {
            inputs: [
              {
                planVersion: 1,
                taskId: second,
                attemptId: TeamleadAttemptId.make("b"),
                resultSha: baseSha,
              },
            ],
            planBaseSha: baseSha,
            inputTaskId: second,
            reason: "conflict",
            files: [],
            fileCount: 0,
          },
        }),
      ),
      { kind: "human-input", reason: "input-conflict" },
    );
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
    const detached = Stall.applyEvent(finished, detach);

    assert.deepStrictEqual(detached.interruption, {
      at: t0 + 5 * minute,
      cause: "detached",
      retryDelayMs: null,
    });
  });

  const retry = providerError(2 * minute, minute);
  const cancel = toolEvent("build", "cancelled", 0, 30 * minute, true);
  const stream = (offset: number) =>
    turnItemUpdatedEvent("stream", {
      ...tool("stream", "running", 0, offset),
      startedAt: null,
    });
  const update = runEvent("update", "run.updated", makeRun(childThread, runId, at(5 * minute)));
  const delayed = turnItemUpdatedEvent(
    "delayed",
    tool("done", "completed", 0, minute),
    at(3 * minute),
  );
  const cases = [
    {
      name: "cleanup closes a tool without progress",
      events: [toolEvent("build", "running", 0, 0), cancel],
    },
    { name: "run progress supersedes an old retry", events: [retry, update] },
    { name: "a detached session stays interrupted", events: [detach] },
    {
      name: "a tool without a start keeps its first observation",
      events: [stream(minute), stream(55 * minute)],
    },
    { name: "event time differs from item update time", events: [delayed] },
    {
      name: "a completed tool precedes a running tool",
      events: [
        toolEvent("done", "completed", 0, 2 * minute),
        toolEvent("build", "running", 3 * minute, 3 * minute),
      ],
    },
  ];
  const encode = Schema.encodeSync(Stall.ChildActivityJson);
  const decode = Schema.decodeSync(Stall.ChildActivityJson);
  it.each(cases)("restores live activity when $name", ({ events }) => {
    const live = events.reduce(Stall.applyEvent, Stall.emptyActivity(t0));
    for (let split = 0; split <= events.length; split++) {
      const prefix = events.slice(0, split).reduce(Stall.applyEvent, Stall.emptyActivity(t0));
      const restored = Stall.restoreActivity(events.slice(split), t0, decode(encode(prefix)));
      assert.deepStrictEqual(restored, live);
      assert.strictEqual(Stall.stallKey(running, restored), Stall.stallKey(running, live));
      assert.deepStrictEqual(
        Stall.classifyAttempt(running, restored, t0 + 14 * minute),
        Stall.classifyAttempt(running, live, t0 + 14 * minute),
      );
    }
  });

  it("anchors a running tool at its persisted start, however late its output was persisted", () => {
    const events = [
      toolEvent("build", "running", 3 * minute, 3 * minute),
      providerError(4 * minute, minute),
      toolEvent("build", "running", 3 * minute, 6 * minute),
    ];
    const live = events.reduce(Stall.applyEvent, Stall.emptyActivity(t0));
    assert.strictEqual(live.lastMeaningfulAt, t0 + 3 * minute);
    // First seen late, as after a restart, the tool still counts from its start.
    assert.strictEqual(
      Stall.applyEvent(
        Stall.emptyActivity(t0),
        toolEvent("build", "running", 3 * minute, 6 * minute),
      ).lastMeaningfulAt,
      t0 + 3 * minute,
    );
    const restored = Stall.restoreActivity(events, t0);
    assert.deepStrictEqual(restored, live);
  });
});

describe("TeamleadStallMonitor", () => {
  const monitor = Effect.fn(function* (onFirst: Effect.Effect<void> = Effect.void) {
    const firstRaised = yield* Deferred.make<void>();
    const raised: Stall.StallSignal[] = [];
    const service = yield* Stall.make({
      policy,
      raise: (signal) =>
        Effect.gen(function* () {
          raised.push(signal);
          if (raised.length === 1) {
            yield* Deferred.succeed(firstRaised, undefined);
            yield* onFirst;
          }
        }),
    });
    return { service, raised, firstRaised: Deferred.await(firstRaised) };
  });

  it.effect("re-arms progress received while raising the previous stall", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const release = yield* Deferred.make<void>();
      const { service, raised } = yield* monitor(Deferred.await(release));
      yield* service.track(scope, running, t0);
      yield* TestClock.adjust(10 * minute);
      assert.strictEqual(raised.length, 1);
      yield* service.observe(toolEvent("done", "completed", 0, 10 * minute));
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(11 * minute);
      assert.deepStrictEqual(
        raised.map((s) => s.deadline),
        [t0 + 10 * minute, t0 + 20 * minute],
      );
    }),
  );

  it.effect("keeps another attempt's deadline while the first notification is suspended", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const release = yield* Deferred.make<void>();
      const { service, raised } = yield* monitor(Deferred.await(release));
      yield* service.track(scope, running, t0);
      yield* TestClock.adjust(5 * minute);
      yield* service.track(
        scope,
        {
          ...running,
          attemptId: TeamleadAttemptId.make("other"),
          child: { ...child, threadId: ThreadId.make("other") },
        },
        t0 + 5 * minute,
      );
      yield* TestClock.adjust(10 * minute);
      assert.deepStrictEqual(
        raised.map((s) => s.deadline),
        [t0 + 10 * minute, t0 + 15 * minute],
      );
      yield* Deferred.succeed(release, undefined);
    }),
  );

  it.effect("distinguishes successive stalls of the same open tool across reconciliation", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      const build = toolEvent("build", "running", 0, 0);
      const progress = toolEvent("other", "completed", 0, 61 * minute);
      yield* service.track(scope, running, t0);
      yield* service.observe(build);
      yield* TestClock.adjust(61 * minute);
      assert.strictEqual(raised.length, 1);
      yield* service.observe(progress);
      yield* TestClock.adjust(11 * minute);
      assert.deepStrictEqual(
        raised.map((s) => s.deadline),
        [t0 + 60 * minute, t0 + 71 * minute],
      );
      assert.notStrictEqual(raised[1]!.key, raised[0]!.key);
      const restored = yield* monitor();
      const activity = Stall.restoreActivity([build, progress], t0);
      yield* restored.service.reconcile([
        { scope, attempt: running, activity, raisedKey: raised[0]!.key },
      ]);
      yield* restored.firstRaised;
      assert.deepStrictEqual(restored.raised, [raised[1]]);
    }),
  );

  it.effect("a late tool start can move the deadline without moving the progress timestamp", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* TestClock.adjust(15 * minute);
      yield* service.observe(toolEvent("build", "running", 0, 15 * minute));
      yield* TestClock.adjust(45 * minute);
      assert.deepStrictEqual(
        raised.map((s) => s.deadline),
        [t0 + 10 * minute, t0 + 60 * minute],
      );
      assert.notStrictEqual(raised[1]?.key, raised[0]?.key);
    }),
  );

  it.effect("cleanup alone cannot raise a second stall for the same silence", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      const build = toolEvent("build", "running", 0, 0);
      const cancel = toolEvent("build", "cancelled", 0, 61 * minute, true);
      yield* service.observe(build);
      yield* TestClock.adjust(61 * minute);
      yield* service.observe(cancel);
      const restored = yield* monitor();
      yield* restored.service.reconcile([
        {
          scope,
          attempt: running,
          activity: Stall.restoreActivity([build, cancel], t0),
          raisedKey: raised[0]!.key,
        },
      ]);
      yield* TestClock.adjust(minute);
      assert.strictEqual(raised.length, 1);
      assert.deepStrictEqual(restored.raised, []);
    }),
  );

  it.effect("a nonblocking question only holds the attempt once work finishes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      const questions = [{ ...question("lead-answerable"), blocking: false }];
      yield* service.track(scope, decodeAttempt({ ...running, questions }), t0);
      yield* TestClock.adjust(60 * minute);
      assert.strictEqual(raised.length, 1);
      assert.strictEqual(raised[0]!.deadline, t0 + 10 * minute);
      const classify = (attempt: TeamleadAttempt) =>
        Stall.classifyAttempt(attempt, Stall.emptyActivity(t0), t0);
      assert.deepStrictEqual(classify({ ...completed, questions }), {
        kind: "peer-wait",
        on: "lead",
      });
      assert.deepStrictEqual(classify({ ...running, questions, hasPendingChildRuns: true }), {
        kind: "peer-wait",
        on: "children",
      });
    }),
  );

  it.effect("a wait after a retry stall starts a distinct episode", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* service.observe(providerError(0, minute));
      yield* TestClock.adjust(11 * minute);
      assert.strictEqual(raised.length, 1);
      yield* service.track(scope, { ...running, hasPendingChildRuns: true }, t0 + 11 * minute);
      yield* TestClock.adjust(minute);
      yield* service.track(scope, running, t0 + 12 * minute);
      yield* TestClock.adjust(10 * minute);
      assert.strictEqual(raised[1]?.deadline, t0 + 22 * minute);
      assert.notStrictEqual(raised[1]?.key, raised[0]?.key);
    }),
  );

  it.effect("reconciliation with an older receipt cannot repeat a newer signal", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* TestClock.adjust(11 * minute);
      const progress = progressEvent(11 * minute);
      yield* service.observe(progress);
      yield* TestClock.adjust(10 * minute);
      assert.strictEqual(raised.length, 2);
      const activity = Stall.applyEvent(Stall.emptyActivity(t0), progress);
      yield* service.reconcile([{ scope, attempt: running, activity, raisedKey: raised[0]!.key }]);
      yield* TestClock.adjust(0);
      assert.strictEqual(raised.length, 2);
    }),
  );

  it.effect("allows progress from the later of wait exit and provider retry", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0 + 60 * minute);
      const { service, raised } = yield* monitor();
      yield* service.track(scope, running, t0 + 60 * minute);
      const retry = providerError(60 * minute, minute);
      yield* service.observe(retry);
      yield* service.track(scope, { ...running, hasPendingChildRuns: true }, t0 + 60 * minute);
      yield* TestClock.adjust(120 * minute);
      const resumedAt = t0 + 180 * minute;
      yield* service.track(scope, running, resumedAt);
      const checkpoint = Stall.applyEvent(Stall.emptyActivity(t0 + 60 * minute), retry);
      const restored = yield* monitor();
      yield* restored.service.reconcile([
        {
          scope,
          attempt: running,
          activity: Stall.restoreActivity([], resumedAt, checkpoint),
        },
      ]);
      yield* TestClock.adjust(10 * minute - 1);
      assert.deepStrictEqual(raised, []);
      assert.deepStrictEqual(restored.raised, []);
      yield* TestClock.adjust(1);
      assert.strictEqual(raised[0]?.deadline, t0 + 190 * minute);
      assert.deepStrictEqual(restored.raised, raised);
      const future = Stall.restoreActivity(
        [providerError(201 * minute, 30 * minute)],
        t0 + 202 * minute,
      );
      assert.deepStrictEqual(Stall.classifyAttempt(running, future, t0 + 240 * minute), {
        kind: "provider-interruption",
        cause: "error",
        since: t0 + 201 * minute,
        deadline: t0 + 241 * minute,
      });
    }),
  );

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
        key: Stall.stallKey(running, Stall.emptyActivity(t0)),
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
      yield* TestClock.adjust(0);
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
      yield* TestClock.adjust(0);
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
      yield* TestClock.adjust(0);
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

      yield* TestClock.adjust(60 * minute);
      const activity = Stall.restoreActivity([progressEvent(minute)], t0);
      const fresh = yield* monitor();
      yield* fresh.service.reconcile([{ scope, attempt: running, activity }]);
      yield* fresh.firstRaised;
      assert.strictEqual(fresh.raised.length, 1);
      assert.strictEqual(fresh.raised[0]!.key, persistedKey);
      // Repeating reconciliation keeps the raised stall.
      yield* fresh.service.reconcile([{ scope, attempt: running, activity }]);
      yield* TestClock.adjust(0);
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
      yield* TestClock.adjust(0);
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
      const { service, raised, firstRaised } = yield* monitor();
      yield* service.track(scope, running, t0);
      yield* service.observe(toolEvent("build", "running", 0, 0));
      yield* TestClock.adjust(30 * minute);
      // Recovery closes the tool without progress; nothing has happened since t0.
      yield* service.observe(toolEvent("build", "interrupted", 0, 30 * minute, true));
      yield* firstRaised;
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
      const activity = Stall.restoreActivity([toolEvent("build", "running", 0, 55 * minute)], t0);
      yield* restored.service.reconcile([{ scope, attempt: running, activity }]);
      // An attempt change persisted before the restart keeps its own time, not the restart's.
      const tracked = yield* monitor();
      yield* tracked.service.track(scope, running, t0 + 50 * minute);
      yield* TestClock.adjust(0);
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
