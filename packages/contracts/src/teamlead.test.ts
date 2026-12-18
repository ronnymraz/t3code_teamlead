import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  TEAMLEAD_HISTORY_MAX_BYTES,
  TeamleadPlanInput,
  TeamleadCommand,
  TeamleadHistoryPage,
  TeamleadPlan,
  TeamleadStoredPlan,
  TeamleadUpdate,
} from "./index.ts";

const decodePlan = Schema.decodeUnknownSync(TeamleadPlan);
const decodeStoredPlan = Schema.decodeUnknownSync(TeamleadStoredPlan);
const decodePlanInput = Schema.decodeUnknownSync(TeamleadPlanInput);
const decodeCommand = Schema.decodeUnknownSync(TeamleadCommand);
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
    expect(decodePlan({ ...plan, tasks: [next, task] }).tasks).toEqual([next, task]);
    const reviewer = { providerInstanceId: "codex-2", model: "gpt-6.3-astra", autoAccept: false };
    expect(() =>
      decodeCommand({
        ...command,
        action: { _tag: "propose", plan: { ...plan, tasks: [{ ...task, reviewer }] } },
      }),
    ).toThrow();
    for (const tasks of [
      [{ ...task, reviewer }],
      [task, task],
      [next],
      [next, { ...task, dependsOn: ["next"] }],
      [{ ...task, taskId: "bad id" }],
    ]) {
      expect(() => decodePlan({ ...plan, tasks })).toThrow();
    }
  });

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
