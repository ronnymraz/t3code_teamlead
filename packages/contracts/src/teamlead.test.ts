import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  TEAMLEAD_HISTORY_MAX_BYTES,
  TeamleadPlanInput,
  TeamleadChecksNotRun,
  TeamleadVerdict,
  TeamleadLeadAction,
  TeamleadCommand,
  TeamleadHistoryPage,
  TeamleadPlan,
  TeamleadStoredPlan,
  teamleadIndependence,
  reviewMinimum,
  independenceAllows,
  sameScope,
  TeamleadUpdate,
} from "./index.ts";

const decodePlan = Schema.decodeUnknownSync(TeamleadPlan);
const decodeStoredPlan = Schema.decodeUnknownSync(TeamleadStoredPlan);
const decodePlanInput = Schema.decodeUnknownSync(TeamleadPlanInput);
const decodeCommand = Schema.decodeUnknownSync(TeamleadCommand);
const decodeLeadAction = Schema.decodeUnknownSync(TeamleadLeadAction);
const encodeCommand = Schema.encodeSync(TeamleadCommand);
const encodeHistoryPage = Schema.encodeSync(TeamleadHistoryPage);
const decodeHistoryPage = Schema.decodeUnknownSync(TeamleadHistoryPage);
const encodeUpdate = Schema.encodeSync(TeamleadUpdate);
const decodeUpdate = Schema.decodeUnknownSync(TeamleadUpdate);

const scope = { environmentId: "owner", leadThreadId: "lead" };
const baseSha = "a".repeat(40);
const task = {
  taskId: "M2-01",
  title: "Contracts",
  brief: "Add wire schemas",
  dependsOn: [],
  worker: {
    environmentId: "remote",
    providerInstanceId: "codex",
    model: "model",
    role: "implementation",
  },
};
const limits = {
  workers: [{ providerInstanceId: "codex", model: "model" }],
  reviewers: [],
  maxTasks: 4,
  requireReview: false,
  correctionCycles: 1,
  reviewIndependence: "cross-provider",
  autoAccept: true,
};
const plan = { version: 1, brief: "Supervision", baseSha, tasks: [task], maxParallelism: 1 };
const result = {
  planVersion: 1,
  taskId: task.taskId,
  attemptId: "try-2",
  resultSha: "b".repeat(64),
};
const target = {
  result,
  operation: "merge",
  repositoryId: "repo",
  destinationRef: "refs/heads/main",
  destinationTipSha: baseSha,
};
const command = { scope, commandId: "command", expectedRevision: 3 };

describe("Teamlead supervision", () => {
  it("defaults only new proposals and permission commands to automatic scheduling", () => {
    const proposal = { version: 1, brief: plan.brief, baseSha, tasks: [task], limits };
    expect(decodePlan(proposal).maxParallelism).toBe(100);
    expect(decodeStoredPlan(plan).maxParallelism).toBe(1);
    expect(() => decodeStoredPlan(proposal)).toThrow();
    const settings = {
      _tag: "setPermissions",
      level: "team",
      projectId: "project",
      mode: "full-trust",
    };
    expect(decodeCommand({ ...command, action: settings }).action).toEqual({
      ...settings,
      retries: "automatic",
    });
    for (const retries of [0, 1, "unlimited"]) {
      const action = { ...settings, retries };
      expect(decodeCommand({ ...command, action }).action).toEqual(action);
    }
  });
  it("supports publication without repository-specific tooling and accepts only known check ids", () => {
    const delivery = { ...task, delivery: "branch" };
    for (const requiredChecks of [
      [],
      ["check:changed", "check:changed"],
      ["check:changed", "run shell"],
    ]) {
      expect(() =>
        decodePlan({ ...plan, limits, tasks: [{ ...delivery, requiredChecks }] }),
      ).toThrow();
    }
    expect(decodePlan({ ...plan, limits, tasks: [delivery] }).tasks[0]).toEqual(delivery);
    const selected = { ...delivery, requiredChecks: ["git:diff"] };
    expect(decodePlan({ ...plan, limits, tasks: [selected] }).tasks[0]).toEqual(selected);
  });
  it("binds effort to each approved model and rejects unsupported option shapes", () => {
    const effort = { id: "depth", value: "deep" };
    const worker = { ...task.worker, effort };
    const withEffort = {
      ...plan,
      limits: { ...limits, workers: [worker] },
      tasks: [{ ...task, worker }],
    };
    expect(decodePlan(withEffort).tasks[0]?.worker.effort).toEqual(effort);
    expect(decodeStoredPlan(plan).tasks[0]?.worker.effort).toBeUndefined();
    expect(() => decodePlan({ ...withEffort, limits })).toThrow();
    expect(() => decodePlan({ ...withEffort, tasks: [task] })).toThrow();
    for (const invalid of [
      { id: "different", value: "deep" },
      { id: "depth", value: "low" },
      { id: "depth", value: true },
      [effort],
    ]) {
      expect(() =>
        decodePlan({ ...withEffort, tasks: [{ ...task, worker: { ...worker, effort: invalid } }] }),
      ).toThrow();
    }
  });
  it("keeps start approval separate from exact landing authority and discards caller authority", () => {
    const start = {
      ...command,
      action: { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: baseSha },
    };
    const actor = { kind: "user", id: "principal" };
    expect(decodeCommand({ ...start, actor })).toEqual(start);
    const change = { _tag: "command", commandId: start.commandId, actor, action: start.action };
    const entry = { revision: 4, at: "2026-12-16T00:00:00Z", change };
    const page = { scope, entries: [entry], nextBeforeRevision: null };
    expect(encodeHistoryPage(decodeHistoryPage(page))).toEqual(page);
    expect(() =>
      decodeHistoryPage({
        ...page,
        entries: [{ ...entry, change: { ...change, actor: undefined } }],
      }),
    ).toThrow();
    const landing = { ...command, action: { _tag: "authorizeLanding", target } };
    expect(encodeCommand(decodeCommand(landing))).toEqual(landing);
    const first = {
      ...landing,
      action: {
        ...landing.action,
        target: { ...target, operation: "push", destinationTipSha: null },
      },
    };
    expect(encodeCommand(decodeCommand(first))).toEqual(first);
    const revoke = { ...command, action: { _tag: "revokeLanding", target } };
    expect(encodeCommand(decodeCommand(revoke))).toEqual(revoke);
    for (const invalid of [
      { ...command, action: { _tag: "revokeLanding", result } },
      { ...start, action: { ...start.action, confirmedBaseSha: baseSha.toUpperCase() } },
      { ...start, expectedRevision: -1 },
      { ...start, commandId: " " },
      { ...start, action: { ...start.action, confirmedBaseSha: "abcdef1" } },
      { ...start, action: { ...start.action, _tag: "authorizeLanding" } },
      ...[
        { ...target, result: { ...result, resultSha: result.resultSha.toUpperCase() } },
        { ...target, destinationTipSha: undefined },
        { ...target, operation: "merge", destinationTipSha: null },
        { ...target, operation: "cherry-pick", destinationTipSha: null },
        { ...target, operation: "push", destinationTipSha: undefined },
        { ...target, destinationRef: "HEAD" },
        { ...target, destinationRef: "refs/heads/../main" },
        { ...target, repositoryId: "" },
        { ...target, result: { ...result, attemptId: " " } },
        { ...target, result: { ...result, resultSha: "abcdef1" } },
      ].map((invalidTarget) => ({
        ...landing,
        action: { ...landing.action, target: invalidTarget },
      })),
    ]) {
      expect(() => decodeCommand(invalid)).toThrow();
    }
  });

  it("rejects plans that could strand tasks, including cycles across forward references", () => {
    const next = { ...task, taskId: "next", dependsOn: [task.taskId] };
    expect(decodePlan({ ...plan, limits, tasks: [next, task] }).tasks).toEqual([next, task]);
    for (const tasks of [
      [
        {
          ...task,
          worker: { ...task.worker, role: "review" },
          reviewer: { providerInstanceId: "other", model: "test", autoAccept: true },
        },
      ],
      [task, task],
      [next],
      [next, { ...task, cancelled: true }],
      [next, { ...task, dependsOn: ["next"] }],
      [{ ...task, taskId: "bad id" }],
    ]) {
      expect(() => decodePlan({ ...plan, limits, tasks })).toThrow();
    }
  });

  it("decodes M2 plans and sessions without new authority or implied approval limits", () => {
    expect(() => decodePlan(plan)).toThrow();
    const old = decodeStoredPlan(plan);
    expect(old.limits).toBeUndefined();
    expect(reviewMinimum(old)).toBe("cross-provider");
    const session = {
      scope,
      revision: 2,
      planVersion: 1,
      startApproval: { planVersion: 1, confirmedBaseSha: baseSha },
      tasks: [
        {
          taskId: task.taskId,
          currentAttempt: null,
          review: null,
          acceptedResult: null,
          landingCheck: null,
          landingAuthorization: null,
        },
      ],
    };
    const snapshot = { _tag: "snapshot", scope, session };
    expect(decodeUpdate(snapshot)).toEqual(snapshot);
  });

  it("enforces the scope of a proposal and defaults to one cycle and automatic cross-provider review", () => {
    const worker = { providerInstanceId: "codex", model: "model" };
    const choice = { providerInstanceId: "custom", model: "other" };
    const limits = { workers: [worker], reviewers: [choice], maxTasks: 1, requireReview: true };
    const reviewed = { ...task, reviewer: { ...choice, autoAccept: true } };
    const proposed = { ...plan, limits, tasks: [reviewed] };
    const current = decodePlan(proposed);
    expect(current.limits).toEqual({
      ...limits,
      correctionCycles: 1,
      reviewIndependence: "cross-provider",
      autoAccept: true,
    });
    expect(sameScope(current, { ...current, version: 2, tasks: [] })).toBe(true);
    expect(sameScope(current, { ...current, limits: { ...current.limits!, maxTasks: 2 } })).toBe(
      false,
    );
    for (const change of [
      { tasks: [task] },
      { tasks: [reviewed, { ...reviewed, taskId: "two" }] },
      { limits: { ...limits, workers: [choice] } },
      { limits: { ...limits, reviewers: [worker] } },
      { limits: { ...limits, autoAccept: false } },
      { limits: { ...limits, correctionCycles: 6 } },
      {
        limits: { ...limits, reviewers: [] },
        tasks: [{ ...task, worker: { ...worker, environmentId: "remote", role: "review" } }],
      },
    ])
      expect(() => decodePlan({ ...proposed, ...change })).toThrow();
  });

  it.each([
    ["other", "second", null, "cross-provider"],
    ["driver", "second", null, "same-provider"],
    ["driver", "first", null, "same-model"],
    ["other", "second", "actual", "same-model"],
    ["other", "actual", null, "same-model"],
    ["other", "second", "first", "same-model"],
  ] as const)(
    "teamleadIndependence uses the weakest requested or executed evidence for %s/%s/%s",
    (driver, model, executedModel, expected) => {
      const level = teamleadIndependence(
        { driver: "driver", model: "first", executedModel: "actual" },
        { driver, model, executedModel },
      );
      expect(level).toBe(expected);
      expect(independenceAllows("cross-provider", level)).toBe(expected === "cross-provider");
      expect(independenceAllows("same-provider", level)).toBe(expected !== "same-model");
      expect(independenceAllows("same-model", level)).toBe(true);
    },
  );

  it("keeps stored reviewer models readable independently of the current pairing", () => {
    const reviewer = { providerInstanceId: "alternate", model: "retired-model", autoAccept: false };
    const stored = { ...plan, tasks: [{ ...task, reviewer }] };
    expect(decodeStoredPlan(stored)).toEqual(stored);
  });

  it("budgets aggregate UTF-8 plan bytes and keeps only the scoped version in proposal history", () => {
    const proposal = (brief: string) => ({
      ...command,
      action: {
        _tag: "propose",
        plan: {
          ...plan,
          limits,
          tasks: Array.from({ length: 4 }, (_, i) => ({ ...task, taskId: String(i), brief })),
        },
      },
    });
    const small = proposal("x".repeat(12_000));
    expect(encodeCommand(decodeCommand(small))).toEqual(small);
    expect(() => decodeCommand(proposal("界".repeat(12_000)))).toThrow();
    const lookup = { scope, planVersion: plan.version };
    expect(decodePlanInput(lookup)).toEqual(lookup);
    const page = (action: unknown) => ({
      scope,
      nextBeforeRevision: null,
      entries: [
        {
          revision: 1,
          at: "2026-12-16T00:00:00Z",
          change: {
            _tag: "command",
            actor: { kind: "agent", id: "lead" },
            commandId: command.commandId,
            action,
          },
        },
      ],
    });
    expect(() => decodeHistoryPage(page(small.action))).toThrow();
    const compact = { _tag: "propose", planVersion: plan.version };
    expect(encodeHistoryPage(decodeHistoryPage(page({ ...compact, plan })))).toEqual(page(compact));
  });

  it("bounds the aggregate UTF-8 bytes of repeated revisions even when the last edit is small", () => {
    const revise = (text: string) => ({
      _tag: "revise",
      edits: [
        ...Array.from({ length: 4 }, () => ({ _tag: "update", taskId: task.taskId, brief: text })),
        { _tag: "update", taskId: task.taskId, brief: "Final" },
      ],
    });
    const small = revise("a".repeat(12_000));
    expect(decodeCommand({ ...command, action: small }).action).toEqual(small);
    const large = revise("界".repeat(12_000));
    expect(() => decodeCommand({ ...command, action: large })).toThrow();
    expect(() => decodeLeadAction(large)).toThrow();
  });

  it("retains prior attempts, child ownership and delegate metadata across history and reconnect", () => {
    const child = { environmentId: "remote", threadId: "worker" };
    const question = { child, requestId: "request", runId: "run" };
    const attemptRef = { planVersion: 1, taskId: task.taskId, attemptId: result.attemptId };
    for (const _tag of ["reserveQuestion", "releaseQuestion"]) {
      const reservation = { ...command, action: { _tag, attempt: attemptRef, question } };
      expect(encodeCommand(decodeCommand(reservation))).toEqual(reservation);
      expect(() => decodeCommand({ ...command, action: { _tag, question } })).toThrow();
      expect(() => decodeCommand({ ...command, action: { _tag, attempt: attemptRef } })).toThrow();
    }
    const attempt = {
      ...result,
      delegationId: "delegate-2",
      child,
      childRunId: "run",
      providerInstanceId: "codex",
      model: "model",
      executedModel: null,
      actualBaseSha: baseSha,
      status: "completed",
      workState: "waiting_for_children",
      hasPendingChildRuns: true,
      pendingApproval: { requestId: "permission", runId: "run", kind: "permission" },
      questions: [
        { ...question, ownership: "human-reserved", blocking: true, status: "pending" },
        {
          ...question,
          requestId: "followup",
          ownership: "lead-answerable",
          blocking: false,
          status: "pending",
        },
        {
          ...question,
          requestId: "prior",
          ownership: "human-reserved",
          blocking: true,
          status: "resolved",
        },
      ],
      branchProvenance: "from parent HEAD",
      setup: { status: "not-configured", actionName: "setup", next: "Configure setup" },
    };
    const previous = {
      planVersion: 1,
      taskId: task.taskId,
      attemptId: "try-1",
      delegationId: "delegate-1",
      child: null,
      childRunId: null,
      providerInstanceId: "codex",
      model: null,
      status: "failed",
      workState: "result_available",
      hasPendingChildRuns: false,
      pendingApproval: null,
      questions: [],
    };
    const page = {
      scope,
      entries: [attempt, previous].map((value, index) => ({
        revision: 4 - index,
        at: "2026-12-16T00:00:00Z",
        change: { _tag: "attempt", attempt: value },
      })),
      nextBeforeRevision: 3,
    };
    expect(encodeHistoryPage(decodeHistoryPage(page))).toEqual(page);
    const oversized = {
      revision: 5,
      at: "2026-12-16T00:00:00Z",
      change: {
        _tag: "attempt",
        attempt: { ...attempt, branchProvenance: "x".repeat(TEAMLEAD_HISTORY_MAX_BYTES) },
      },
    };
    const single = { ...page, entries: [oversized], nextBeforeRevision: 5 };
    expect(encodeHistoryPage(decodeHistoryPage(single))).toEqual(single);
    expect(() => decodeHistoryPage({ ...page, entries: [oversized, ...page.entries] })).toThrow();
    const snapshot = {
      _tag: "snapshot",
      scope,
      session: {
        scope,
        revision: 4,
        planVersion: plan.version,
        startApproval: { planVersion: 1, confirmedBaseSha: baseSha },
        tasks: [
          {
            taskId: task.taskId,
            currentAttempt: attempt,
            review: null,
            acceptedResult: null,
            landingCheck: null,
            landingAuthorization: null,
          },
        ],
      },
    };
    expect(() =>
      decodeUpdate({ ...snapshot, scope: { ...scope, environmentId: "other" } }),
    ).toThrow();
    const withPayload = {
      ...attempt,
      pendingApproval: { ...attempt.pendingApproval, payload: "private" },
    };
    expect(
      encodeUpdate(
        decodeUpdate({
          ...snapshot,
          session: {
            ...snapshot.session,
            plan,
            tasks: [{ ...snapshot.session.tasks[0], currentAttempt: withPayload }],
          },
        }),
      ),
    ).toEqual(snapshot);
  });
});

const validGaps = Schema.is(TeamleadChecksNotRun);
const validVerdict = Schema.is(TeamleadVerdict);

it("reads historical review gaps but requires check identities or an explicit unlisted gap for new reports", () => {
  const reason = "Sandbox denied port binding";
  expect(
    validGaps([
      { id: "node:test", reason },
      { id: null, reason },
    ]),
  ).toBe(true);
  expect(validGaps([])).toBe(false);
  expect(validGaps(reason)).toBe(false);
  expect(
    validVerdict({
      resultSha: "a".repeat(40),
      summary: "Reviewed",
      verdict: "approved",
      checksNotRun: reason,
    }),
  ).toBe(true);
});
