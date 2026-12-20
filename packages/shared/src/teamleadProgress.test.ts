import {
  TeamleadAttempt,
  TeamleadPermissions,
  TeamleadSession,
  TeamleadStoredPlan,
  type TeamleadTask,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { coversPlan, teamleadProgress } from "./teamleadProgress.ts";

const decodeAttempt = Schema.decodeUnknownSync(TeamleadAttempt);
const decodeSession = Schema.decodeUnknownSync(TeamleadSession);
const baseSha = "a".repeat(40);
const resultSha = "b".repeat(40);
const worker = {
  environmentId: "env",
  providerInstanceId: "codex",
  model: "m",
  role: "implementation",
};
const plan = Schema.decodeUnknownSync(TeamleadStoredPlan)({
  version: 1,
  brief: "Build",
  baseSha,
  maxParallelism: 1,
  limits: {
    workers: [{ providerInstanceId: "codex", model: "m" }],
    reviewers: [],
    requireReview: false,
    maxTasks: 6,
  },
  tasks: ["first", "second", "dependent"].map((taskId) => ({
    taskId,
    title: taskId,
    brief: taskId,
    worker,
    dependsOn: taskId === "dependent" ? ["first"] : [],
  })),
});
const decodeGrant = Schema.decodeUnknownSync(TeamleadPermissions);
it("distinguishes model-only grants from effort restrictions for each role", () => {
  const grants = decodeGrant({
    level: "team",
    projectId: "project",
    leadThreadId: "lead",
    commandId: "grant",
    grantedBy: "user",
    mode: "autonomous",
    retries: 1,
    limits: plan.limits,
    maxParallelism: 1,
  });
  const elevated = {
    ...plan.limits!,
    workers: [{ ...plan.limits!.workers[0]!, effort: { id: "depth", value: "deep" } }],
  };
  expect(coversPlan(grants, plan)).toBe(true);
  const deep = { ...plan, limits: elevated };
  expect(coversPlan(grants, deep)).toBe(true);
  const limited = { ...grants, limits: elevated };
  expect(coversPlan(limited, deep)).toBe(true);
  const light = { ...elevated.workers[0]!, effort: { id: "depth", value: "light" } };
  const mixed = {
    ...grants,
    limits: { ...plan.limits!, workers: [...plan.limits!.workers, light] },
  };
  expect(coversPlan(mixed, deep)).toBe(false);
  expect(coversPlan(mixed, plan)).toBe(true);
  expect(coversPlan(grants, { ...plan, limits: { ...elevated, reviewers: [light] } })).toBe(false);
  expect(
    coversPlan(grants, {
      ...plan,
      limits: { ...elevated, workers: [{ ...light, model: "other" }] },
    }),
  ).toBe(false);
  expect(coversPlan({ ...grants, limits: elevated }, plan)).toBe(false);
});

const attempt = (taskId: string, fields: Record<string, unknown> = {}) =>
  decodeAttempt(
    Object.fromEntries(
      Object.entries({
        planVersion: 1,
        taskId,
        attemptId: `${taskId}-1`,
        delegationId: `${taskId}-delegation`,
        child: null,
        childRunId: null,
        providerInstanceId: "codex",
        model: "m",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        pendingApproval: null,
        questions: [],
        resultSha,
        ...fields,
      }).filter(([, value]) => value !== undefined),
    ),
  );
const session = (
  tasks: Record<string, Partial<Record<keyof TeamleadTask, unknown>>>,
  fields: Partial<TeamleadSession> = {},
): TeamleadSession =>
  decodeSession({
    scope: { environmentId: "env", leadThreadId: "lead" },
    revision: 3,
    planVersion: 1,
    startApproval: { planVersion: 1, confirmedBaseSha: baseSha },
    ...fields,
    tasks: plan.tasks.map(({ taskId }) => ({
      taskId,
      currentAttempt: null,
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
      ...tasks[taskId],
    })),
  });
const summary = (value: TeamleadSession, stored = plan) => {
  const progress = teamleadProgress(value, stored);
  return {
    status: progress.status,
    tasks: Object.fromEntries(progress.tasks),
    decisions: progress.decisions.map(({ key, kind }) => [kind, key]),
    serverStep: progress.serverStep,
  };
};

describe("teamleadProgress", () => {
  it("starts eligible work up to the free slots and queues the rest", () => {
    expect(summary(session({}))).toEqual({
      status: "working",
      tasks: {
        first: { kind: "starting" },
        second: { kind: "queued" },
        dependent: { kind: "blocked", on: ["first"] },
      },
      decisions: [],
      serverStep: true,
    });
  });

  it("asks the lead once per failed, rejected or unreviewed attempt and keys each occurrence", () => {
    const rejected = attempt("second");
    const value = session({
      first: { currentAttempt: attempt("first", { status: "failed", resultSha: undefined }) },
      second: {
        currentAttempt: rejected,
        review: {
          verdict: "changes-requested",
          result: {
            planVersion: 1,
            taskId: rejected.taskId,
            attemptId: rejected.attemptId,
            resultSha,
          },
        },
        rejectionCount: 1,
      },
    });
    expect(summary(value).decisions).toEqual([
      ["retry", "first:retry:1:first-1"],
      ["correct", `second:correct:1:second-1:${resultSha}:`],
    ]);
    expect(summary(value).status).toBe("lead");
    expect(summary(value).serverStep).toBe(false);
    // A correction answers one recorded rejection: a later one of the same commit is new.
    const recorded = (revision: number) =>
      summary(
        session({
          second: {
            currentAttempt: rejected,
            review: { ...value.tasks[1]!.review!, revision },
            rejectionCount: 1,
          },
        }),
      ).decisions;
    expect(recorded(4)).toEqual([["correct", `second:correct:1:second-1:${resultSha}:4`]]);
    expect(recorded(6)).toEqual([["correct", `second:correct:1:second-1:${resultSha}:6`]]);
    // So is the limit a rejection reaches; a failure's limit keeps one key per attempt.
    const atLimit = (revision: number) =>
      summary(
        session({
          second: {
            currentAttempt: rejected,
            review: { ...value.tasks[1]!.review!, revision },
            rejectionCount: 2,
          },
        }),
      ).decisions;
    expect(atLimit(4)).toEqual([["limit", `second:limit:1:second-1:${resultSha}:4`]]);
    expect(atLimit(6)).toEqual([["limit", `second:limit:1:second-1:${resultSha}:6`]]);
    const limited = session({
      first: {
        currentAttempt: attempt("first", { status: "failed", resultSha: undefined }),
        failureCount: 2,
      },
      second: { currentAttempt: attempt("second") },
    });
    expect(summary(limited).decisions).toEqual([
      ["limit", "first:limit:1:first-1"],
      ["review", `second:review:1:second-1:${resultSha}`],
    ]);
  });

  it("leaves people's decisions, stops and control to people and wakes nobody while halted", () => {
    const failed = { currentAttempt: attempt("first", { status: "failed", resultSha: undefined }) };
    expect(summary(session(failed, { halted: true }))).toMatchObject({
      status: "halted",
      decisions: [],
      serverStep: false,
    });
    expect(
      summary(
        session({
          first: { currentAttempt: attempt("first", { status: "failed", control: "user" }) },
          second: { currentAttempt: attempt("second", { status: "cancelled" }) },
        }),
      ),
    ).toMatchObject({
      status: "user",
      tasks: { first: { kind: "user" }, second: { kind: "user" } },
      decisions: [],
    });
    const asking = attempt("first", {
      status: "running",
      workState: "working",
      resultSha: undefined,
      questions: [
        {
          child: { environmentId: "env", threadId: "child" },
          requestId: "request",
          runId: "run",
          ownership: "human-reserved",
          blocking: true,
          status: "pending",
        },
      ],
    });
    expect(summary(session({ first: { currentAttempt: asking } })).tasks.first).toEqual({
      kind: "user",
    });
    const { limits: _limits, ...unlimited } = plan;
    expect(summary(session(failed), unlimited).decisions).toEqual([]);
  });

  it("holds a conflict for the lead and a dependent whose prerequisites moved behind them", () => {
    const first = attempt("first");
    const accepted = {
      currentAttempt: first,
      review: {
        verdict: "approved" as const,
        result: { planVersion: 1, taskId: first.taskId, attemptId: first.attemptId, resultSha },
      },
      acceptedResult: {
        planVersion: 1,
        taskId: first.taskId,
        attemptId: first.attemptId,
        resultSha,
      },
    };
    const conflict = {
      planBaseSha: baseSha,
      inputs: [accepted.acceptedResult],
      inputTaskId: first.taskId,
      reason: "conflict" as const,
      files: ["a.ts"],
      fileCount: 1,
    };
    expect(
      summary(session({ first: accepted, second: {}, dependent: { inputConflict: conflict } }))
        .decisions,
    ).toEqual([["conflict", `dependent:conflict:first:${resultSha}`]]);
    const moved = attempt("dependent", { inputs: undefined });
    expect(
      summary(session({ first: {}, dependent: { currentAttempt: moved, inputsChanged: true } }))
        .tasks.dependent,
    ).toEqual({ kind: "blocked", on: ["first"] });
    expect(
      summary(
        session({ first: accepted, dependent: { currentAttempt: moved, inputsChanged: true } }),
      ).decisions,
    ).toEqual([["inputs-changed", "dependent:inputs:1:dependent-1"]]);
    // A reviewer still running stays the server's to follow, whatever its task shows.
    const target = { planVersion: 1, taskId: moved.taskId, attemptId: moved.attemptId, resultSha };
    const reviewer = attempt("dependent", {
      attemptId: "dependent-review",
      delegationId: "review-delegation",
      status: "running",
      workState: "working",
      resultSha: undefined,
    });
    const reviewing = session({
      first: accepted,
      dependent: {
        currentAttempt: moved,
        inputsChanged: true,
        reviewGate: {
          policy: { providerInstanceId: "opus", model: "m", autoAccept: false },
          status: "running",
          target: { ...target, runId: "run", branch: "t3/dependent", driver: "codex" },
          reviewer,
        },
      },
    });
    expect(summary(reviewing)).toMatchObject({ serverStep: true, status: "working" });
    // A reached limit is the person's, even when prerequisites changed too.
    const rejected = {
      currentAttempt: moved,
      review: { verdict: "changes-requested" as const, result: target },
      rejectionCount: 2,
      inputsChanged: true,
    };
    const failed = {
      currentAttempt: attempt("dependent", { status: "failed", resultSha: undefined }),
      failureCount: 2,
      inputsChanged: true,
    };
    for (const [dependent, key] of [
      [rejected, `dependent:limit:1:dependent-1:${resultSha}:`],
      [failed, "dependent:limit:1:dependent-1"],
    ] as const) {
      const value = session({ first: accepted, dependent });
      expect(summary(value).decisions).toEqual([["limit", key]]);
      expect(teamleadProgress(value, plan).outcomes.get(moved.taskId)?.kind).toBe("limit");
    }
  });

  it("asks nobody to review an implementation that left its starting commit unchanged", () => {
    const unchanged = attempt("first", { actualBaseSha: resultSha });
    expect(summary(session({ first: { currentAttempt: unchanged } }))).toMatchObject({
      tasks: { first: { kind: "user" } },
      decisions: [],
    });
    expect(
      teamleadProgress(session({ first: { currentAttempt: unchanged } }), plan).outcomes.get(
        unchanged.taskId,
      )?.kind,
    ).toBe("stopped");
    // A review-only worker reports without a commit of its own.
    const reviewOnly = {
      ...plan,
      tasks: plan.tasks.map((t) => ({ ...t, worker: { ...t.worker, role: "review" as const } })),
    };
    expect(
      summary(session({ first: { currentAttempt: unchanged } }), reviewOnly).decisions,
    ).toEqual([["review", `first:review:1:first-1:${resultSha}`]]);
  });

  it("reports each accepted result and the completed team once, and none while held", () => {
    const acceptedTask = (taskId: string, fields: Record<string, unknown> = {}) => {
      const current = attempt(taskId, fields);
      const result = { planVersion: 1, taskId, attemptId: current.attemptId, resultSha };
      return {
        currentAttempt: current,
        review: { verdict: "approved" as const, result, summary: "Checks pass." },
        acceptedResult: result,
      };
    };
    const milestones = (value: TeamleadSession, options?: { ignoreHolds: true }) =>
      teamleadProgress(value, plan, options).milestones.map(({ kind, key }) => [kind, key]);
    const first = ["accepted", `first:accepted:1:first-1:${resultSha}`];
    expect(milestones(session({ first: acceptedTask("first") }))).toEqual([first]);
    const all = session({
      first: acceptedTask("first"),
      second: acceptedTask("second"),
      dependent: acceptedTask("dependent"),
    });
    expect(summary(all).status).toBe("complete");
    expect(milestones(all)).toEqual([
      first,
      ["accepted", `second:accepted:1:second-1:${resultSha}`],
      ["accepted", `dependent:accepted:1:dependent-1:${resultSha}`],
      ["complete", `complete:dependent@${resultSha},first@${resultSha},second@${resultSha}`],
    ]);
    // A halt or a person's control withholds them; they are owed again once the hold ends.
    const halted = session({ first: acceptedTask("first") }, { halted: true });
    expect(milestones(halted)).toEqual([]);
    expect(milestones(halted, { ignoreHolds: true })).toEqual([first]);
    const held = session({ first: acceptedTask("first", { control: "user" }) });
    expect(milestones(held)).toEqual([]);
    expect(milestones(held, { ignoreHolds: true })).toEqual([first]);
    expect(milestones(session({ first: acceptedTask("first") }, { startApproval: null }))).toEqual(
      [],
    );
    // A person's acceptance of an approval with unrun or unreported checks carries the report.
    const reviewed = (checks: { checksNotRun?: string | null }) => {
      const task = acceptedTask("first");
      const reviewer = attempt("first", {
        attemptId: "review-1",
        delegationId: "reviewer",
        verdict: { resultSha, verdict: "approved", summary: "Checks pass.", ...checks },
      });
      const policy = { providerInstanceId: "claude", model: "r", autoAccept: true };
      const value = session({
        first: {
          ...task,
          review: { ...task.review, reviewerDelegationId: "reviewer" },
          reviewGate: { policy, status: "settled", independence: "cross-provider", reviewer },
        },
      });
      return teamleadProgress(value, plan).milestones[0];
    };
    expect(reviewed({ checksNotRun: "Tests did not start." })).toMatchObject({
      key: first[1],
      unchecked: { reason: "Tests did not start." },
    });
    expect(reviewed({})).toMatchObject({ key: first[1], unchecked: { reason: undefined } });
    expect(reviewed({ checksNotRun: null })).not.toHaveProperty("unchecked");
  });

  it("reports complete and stranded sessions without a step for anyone", () => {
    const cancel = (ids: readonly string[]) => ({
      ...plan,
      tasks: plan.tasks.map((t) =>
        ids.includes(t.taskId) ? { ...t, cancelled: true as const } : t,
      ),
    });
    expect(summary(session({}), cancel(["first", "second", "dependent"]))).toMatchObject({
      status: "complete",
      serverStep: false,
    });
    expect(summary(session({}), cancel(["first", "second"]))).toMatchObject({
      status: "stranded",
      tasks: { dependent: { kind: "blocked", on: ["first"] } },
      decisions: [],
      serverStep: false,
    });
    expect(summary(session({}, { startApproval: null }))).toMatchObject({
      status: "unapproved",
      decisions: [],
      serverStep: false,
    });
  });
});
