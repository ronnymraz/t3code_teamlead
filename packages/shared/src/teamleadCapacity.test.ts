import {
  ProviderInstanceId,
  TeamleadAttempt,
  TeamleadSession,
  TeamleadStoredPlan,
  type TeamleadTask,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { teamleadCapacity } from "./teamleadCapacity.ts";

const decodeAttempt = Schema.decodeSync(TeamleadAttempt);
const decodeSession = Schema.decodeSync(TeamleadSession);
const baseSha = "a".repeat(40);
const resultSha = "b".repeat(40);
const primary = ProviderInstanceId.make("primary");
const other = ProviderInstanceId.make("other");
const policy = { providerInstanceId: other, model: "m", autoAccept: true };
const limits = {
  workers: [primary, other].map((providerInstanceId) => ({ providerInstanceId, model: "m" })),
  reviewers: [policy],
  requireReview: false,
  maxTasks: 8,
};
const branches = ["one", "two", "three", "four", "five", "six"];
const plan = Schema.decodeSync(TeamleadStoredPlan)({
  version: 1,
  brief: "Build",
  baseSha,
  maxParallelism: 8,
  limits,
  tasks: ["root", ...branches, "join"].map((taskId) => ({
    taskId,
    title: taskId,
    brief: taskId,
    dependsOn: taskId === "root" ? [] : taskId === "join" ? branches : ["root"],
    worker: {
      environmentId: "env",
      providerInstanceId: taskId === "six" ? other : primary,
      model: "m",
      role: "implementation",
    },
  })),
});
const attempt = (taskId: string, fields: Partial<typeof TeamleadAttempt.Encoded> = {}) =>
  decodeAttempt({
    planVersion: 1,
    taskId,
    attemptId: taskId + "-1",
    delegationId: taskId + "-delegate",
    child: null,
    childRunId: null,
    providerInstanceId: taskId === "six" ? other : primary,
    model: "m",
    status: "queued",
    workState: "working",
    hasPendingChildRuns: false,
    pendingApproval: null,
    questions: [],
    ...fields,
  });
const completed = (taskId: string) =>
  attempt(taskId, {
    child: { environmentId: "env", threadId: taskId + "-thread" },
    childRunId: "run",
    status: "completed",
    workState: "result_available",
    resultSha,
    resultIdentity: { runId: "run", branch: "t3/" + taskId, driver: "codex" },
  });
const accepted = (taskId: string): Partial<typeof TeamleadTask.Encoded> => ({
  currentAttempt: completed(taskId),
  acceptedResult: { taskId, planVersion: 1, attemptId: taskId + "-1", resultSha },
  reviewGate: { status: "waived", policy },
});
const session = (
  rows: Record<string, Partial<typeof TeamleadTask.Encoded>> = {},
  fields: Partial<typeof TeamleadSession.Encoded> = {},
) =>
  decodeSession({
    scope: { environmentId: "env", leadThreadId: "lead" },
    revision: 1,
    planVersion: 1,
    startApproval: { planVersion: 1, confirmedBaseSha: baseSha },
    tasks: plan.tasks.map(({ taskId }) => ({
      taskId,
      currentAttempt: null,
      acceptedResult: null,
      review: null,
      landingCheck: null,
      landingAuthorization: null,
      ...(taskId === "root" ? accepted("root") : {}),
      ...rows[taskId],
    })),
    ...fields,
  });

describe("teamleadCapacity", () => {
  it("fans out to every independent worker by default and joins only after all inputs are accepted", () => {
    const open = teamleadCapacity(session(), plan);
    expect(open.starts.map((start) => start.taskId)).toEqual(branches);
    expect(open.limitedBy).toBe("ready");
    const done = Object.fromEntries(branches.map((id) => [id, accepted(id)]));
    expect(
      teamleadCapacity(session({ ...done, six: { currentAttempt: completed("six") } }), plan)
        .starts,
    ).toEqual([]);
    expect(teamleadCapacity(session(done), plan).starts).toEqual([
      { kind: "worker", taskId: "join", providerInstanceId: primary },
    ]);
  });

  it("uses the wider plan a person approved even when a narrower standing grant remains", () => {
    const granted = session(
      {},
      {
        permissions: {
          commandId: "grant",
          grantedBy: "user",
          leadThreadId: "lead",
          projectId: "p",
          mode: "autonomous",
          level: "team",
          maxParallelism: 1,
          retries: 1,
          limits,
        },
      },
    );
    const approved = { ...plan, maxParallelism: 4 };
    expect(teamleadCapacity(granted, approved, { hardCeiling: null })).toMatchObject({
      starts: [{ taskId: "one" }, { taskId: "two" }, { taskId: "three" }, { taskId: "four" }],
      limitedBy: "authorization",
    });
  });

  it("requires live approval and keeps the plan bound under a higher ceiling", () => {
    expect(
      teamleadCapacity(session(), { ...plan, maxParallelism: 1 }, { hardCeiling: 5 }),
    ).toMatchObject({
      starts: [{ taskId: "one" }],
      limitedBy: "authorization",
    });
    expect(teamleadCapacity(session(), { ...plan, version: 2 })).toMatchObject({
      starts: [],
      limitedBy: "unapproved",
    });
    expect(teamleadCapacity(session({}, { halted: true }), plan)).toMatchObject({
      starts: [],
      limitedBy: "halted",
    });
  });

  it("drains without replacing running or reserved attempts after lowering the ceiling to one", () => {
    const running = {
      currentAttempt: attempt("one", {
        status: "running",
        child: { environmentId: "env", threadId: "one-thread" },
        childRunId: "run",
      }),
    };
    const reserved = { currentAttempt: attempt("two") };
    const options = { hardCeiling: 1 };
    expect(teamleadCapacity(session({ one: running, two: reserved }), plan, options)).toMatchObject(
      {
        occupied: 2,
        starts: [],
        limitedBy: "ceiling",
      },
    );
    expect(
      teamleadCapacity(session({ one: accepted("one"), two: reserved }), plan, options),
    ).toMatchObject({
      occupied: 1,
      starts: [],
      limitedBy: "ceiling",
    });
    expect(
      teamleadCapacity(session({ one: accepted("one"), two: accepted("two") }), plan, options),
    ).toMatchObject({
      occupied: 0,
      starts: [{ taskId: "three" }],
      limitedBy: "ceiling",
    });
  });

  it("shares slots with reviews and counts overlapping launch records once before a child exists", () => {
    const pending = {
      currentAttempt: completed("one"),
      reviewGate: { status: "pending" as const, policy },
    };
    expect(teamleadCapacity(session({ one: pending }), plan, { hardCeiling: 1 })).toMatchObject({
      starts: [{ kind: "review", taskId: "one", providerInstanceId: other }],
      limitedBy: "ceiling",
    });
    expect(
      teamleadCapacity(session({ one: pending }), plan, {
        hardCeiling: 1,
        providerLimits: new Map([[other, 0]]),
      }).starts,
    ).toEqual([{ kind: "worker", taskId: "two", providerInstanceId: primary }]);
    const reviewer = attempt("one", {
      attemptId: "review-1",
      delegationId: "review-delegate",
      providerInstanceId: other,
    });
    const worker = attempt("two");
    const launch = attempt("three");
    const value = session({
      one: { ...pending, reviewGate: { status: "running", policy, reviewer } },
      two: { currentAttempt: worker },
    });
    expect(teamleadCapacity(value, plan, { providerLimits: new Map([[other, 1]]) })).toMatchObject({
      occupied: 2,
      starts: [{ taskId: "three" }, { taskId: "four" }, { taskId: "five" }],
      limitedBy: "provider",
    });
    expect(
      teamleadCapacity(value, plan, {
        hardCeiling: 4,
        outstandingLaunches: [reviewer, worker, launch, launch],
      }),
    ).toMatchObject({ occupied: 3, starts: [{ taskId: "four" }], limitedBy: "ceiling" });

    const activeWorker = attempt("one");
    const beforeGate = session({ one: { currentAttempt: activeWorker } });
    const afterGate = session({
      one: {
        currentAttempt: activeWorker,
        reviewGate: { status: "running", policy, reviewer },
      },
    });
    const capped = { ...plan, maxParallelism: 2 };
    for (const snapshot of [session(), beforeGate, afterGate]) {
      const outstandingLaunches = [activeWorker, reviewer];
      expect(
        teamleadCapacity(snapshot, capped, {
          outstandingLaunches,
          providerLimits: new Map([[primary, 1]]),
        }),
      ).toMatchObject({ occupied: 1, starts: [{ taskId: "six" }], limitedBy: "provider" });
      expect(
        teamleadCapacity(snapshot, plan, { outstandingLaunches, resourceLimit: 2 }),
      ).toMatchObject({
        occupied: 1,
        starts: [],
        limitedBy: "resources",
      });
    }
  });

  it("leaves the slot open for a worker while reviews need verification or violate the plan", () => {
    const pending = (id: string, overrides: Partial<typeof policy> = {}) => ({
      currentAttempt: completed(id),
      reviewGate: { status: "pending" as const, policy: { ...policy, ...overrides } },
    });
    const { resultIdentity: _identity, ...unverified } = completed("four");
    const rows = {
      one: pending("one", { model: "unapproved" }),
      two: pending("two", { autoAccept: false }),
      three: pending("three"),
      four: { ...pending("four"), currentAttempt: unverified },
    };
    const revised = {
      ...plan,
      tasks: plan.tasks.map((task) =>
        task.taskId === "three"
          ? { ...task, worker: { ...task.worker, role: "review" as const } }
          : task,
      ),
    };
    expect(teamleadCapacity(session(rows), revised, { hardCeiling: 1 })).toMatchObject({
      ready: [{ taskId: "five" }, { taskId: "six" }],
      starts: [{ kind: "worker", taskId: "five" }],
    });
    const refreshed = session({ ...rows, four: pending("four") });
    expect(teamleadCapacity(refreshed, revised, { hardCeiling: 1 }).starts).toEqual([
      { kind: "review", taskId: "four", providerInstanceId: other },
    ]);
  });

  it("skips constrained providers and unprepared inputs, then refills from fresh resource limits", () => {
    const value = session({ one: { currentAttempt: attempt("one") } });
    const options = { providerLimits: new Map([[primary, 1]]) };
    expect(teamleadCapacity(value, plan, options)).toMatchObject({
      occupied: 1,
      starts: [{ taskId: "six" }],
      limitedBy: "provider",
    });
    expect(teamleadCapacity(session(), plan, { resourceLimit: 0 })).toMatchObject({
      occupied: 0,
      starts: [],
      limitedBy: "resources",
    });
    expect(
      teamleadCapacity(value, plan, {
        resourceLimit: 3,
        providerLimits: new Map([[primary, 2]]),
        unavailable: new Set([attempt("two").taskId]),
      }),
    ).toMatchObject({ occupied: 1, starts: [{ taskId: "three" }, { taskId: "six" }] });
  });
});
