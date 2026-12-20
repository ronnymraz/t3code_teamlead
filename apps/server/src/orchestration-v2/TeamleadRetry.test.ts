import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  TeamleadAttempt,
  TeamleadAttemptId,
  TeamleadStoredPlan,
  TeamleadTaskId,
  type TeamleadTask,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { projectGate, restartOf } from "./TeamleadProjection.ts";
import { decideTeamleadRetry } from "./TeamleadRetry.ts";
import type { TeamleadReviewEvidence } from "./TeamleadReviewEvidence.ts";

const assignmentRunId = RunId.make("run");
const worker = Schema.decodeSync(TeamleadAttempt)({
  planVersion: 1,
  taskId: "task",
  attemptId: "worker",
  delegationId: "delegation",
  child: { environmentId: "local", threadId: "thread" },
  childRunId: assignmentRunId,
  providerInstanceId: "primary",
  model: "model",
  status: "failed",
  workState: "result_available",
  hasPendingChildRuns: false,
  pendingApproval: null,
  questions: [],
});
const task: TeamleadTask = {
  taskId: worker.taskId,
  currentAttempt: worker,
  failureCount: 1,
  review: null,
  acceptedResult: null,
  landingAuthorization: null,
  landingCheck: null,
};
const outcomeAtMs = Date.parse("2026-01-01T00:00:00Z");
const input = { task, outcomeAtMs, stopped: false, adaptiveLimit: "unlimited" } as const;
const failure = {
  class: "transport_error",
  code: "timeout",
  message: "Connection interrupted",
  retryable: null,
} as const;
const error = { runId: assignmentRunId, failure };
const failedWorker = { ...input, failedRunId: assignmentRunId, error };
const result = {
  planVersion: worker.planVersion,
  taskId: worker.taskId,
  attemptId: worker.attemptId,
  resultSha: "b".repeat(40),
};
const done = { ...worker, status: "completed", resultSha: result.resultSha } as const;

const policy = {
  providerInstanceId: ProviderInstanceId.make("reviewer"),
  model: "other",
  autoAccept: true,
};
const resultIdentity = {
  runId: assignmentRunId,
  branch: "topic",
  driver: ProviderDriverKind.make("driver"),
};
const target = { ...result, ...resultIdentity };
const reviewGate = { policy, target, status: "blocked", reasonCode: "missing-verdict" } as const;
const blocked = { ...task, currentAttempt: { ...done, resultIdentity }, reviewGate };
const reviewer = {
  ...worker,
  attemptId: TeamleadAttemptId.make("reviewer"),
  providerInstanceId: policy.providerInstanceId,
  childRunId: RunId.make("review-run"),
};

it("keeps a retry anchored to the terminal outcome on restart and rechecks stops", () => {
  const decision = { action: "retry", reason: "transient", retryAtMs: outcomeAtMs + 1000 };
  expect(decideTeamleadRetry(failedWorker)).toEqual(decision);
  expect(decideTeamleadRetry(structuredClone(failedWorker))).toEqual(decision);
  expect(decideTeamleadRetry({ ...failedWorker, stopped: true }).reason).toBe("stopped");
  const resumed = { ...worker, workState: "working", status: "running" } as const;
  expect(
    decideTeamleadRetry({ ...failedWorker, task: { ...task, currentAttempt: resumed } }).reason,
  ).toBe("active");
  expect(
    decideTeamleadRetry({ ...failedWorker, task: { ...task, retryHeld: "Manual hold" } }).reason,
  ).toBe("stopped");
  for (const status of ["cancelled", "interrupted"] as const) {
    expect(
      decideTeamleadRetry({
        ...failedWorker,
        task: { ...task, currentAttempt: { ...worker, status } },
      }).action,
    ).toBe("none");
  }
});

it("backs off on transient errors and stops when only the attempt and diagnostic text change", () => {
  const next = {
    ...failedWorker,
    task: {
      ...task,
      currentAttempt: { ...worker, attemptId: TeamleadAttemptId.make("new") },
      failureCount: 2,
    },
    error: { ...error, failure: { ...failure, message: "Connection interrupted at 12:05" } },
    previousFailure: failure,
  };
  expect(decideTeamleadRetry(next).retryAtMs).toBe(outcomeAtMs + 2000);
  const third = { ...next, task: { ...next.task, failureCount: 3 } };
  expect(decideTeamleadRetry(third)).toEqual({ action: "hold", reason: "no-progress" });
  const changed = { ...third, previousFailure: { ...failure, code: "connection-reset" } };
  expect(decideTeamleadRetry(changed)).toEqual({
    action: "retry",
    reason: "changed-failure",
    retryAtMs: outcomeAtMs + 4000,
  });
  expect(decideTeamleadRetry({ ...changed, task: { ...task, failureCount: 8 } }).retryAtMs).toBe(
    outcomeAtMs + 60_000,
  );
  expect(decideTeamleadRetry({ ...changed, task: { ...task, failureCount: 101 } }).reason).toBe(
    "limit",
  );
});

it("leaves legacy scheduling alone and respects disabled and finite limits even for transient failures", () => {
  expect(decideTeamleadRetry({ task, outcomeAtMs, stopped: false, error })).toEqual({
    action: "none",
    reason: "legacy",
  });
  expect(decideTeamleadRetry({ ...failedWorker, adaptiveLimit: 0 })).toEqual({
    action: "none",
    reason: "disabled",
  });
  const once = { ...failedWorker, adaptiveLimit: 1 };
  expect(decideTeamleadRetry(once).action).toBe("retry");
  expect(decideTeamleadRetry({ ...once, task: { ...task, failureCount: 2 } }).reason).toBe("limit");
});

it("waits for a known provider reset even if the provider exhausted its own retries", () => {
  const decide = (resetAt: string | null) =>
    decideTeamleadRetry({
      ...failedWorker,
      error: { ...error, failure: { ...failure, class: "usage_limit", retryable: false, resetAt } },
    });
  expect(decide("2026-01-01T01:00:00Z")).toEqual({
    action: "retry",
    reason: "provider-reset",
    retryAtMs: outcomeAtMs + 3_600_000,
  });
  expect(decide("2026-01-01T00:00:00.100Z").retryAtMs).toBe(outcomeAtMs + 1000);
  for (const reset of [null, "invalid", "2026-01-01T00:00:00Z"])
    expect(decide(reset)).toEqual({ action: "hold", reason: "missing-reset" });
});

it("does not infer retryability from stale errors, missing credentials or human decisions", () => {
  expect(
    decideTeamleadRetry({ ...failedWorker, error: { ...error, runId: RunId.make("old") } }).reason,
  ).toBe("missing-evidence");
  expect(decideTeamleadRetry({ ...failedWorker, authStatus: "unauthenticated" })).toEqual({
    action: "hold",
    reason: "credentials",
  });
  expect(
    decideTeamleadRetry({
      ...failedWorker,
      task: { ...task, currentAttempt: { ...worker, control: "user" } },
    }).reason,
  ).toBe("human-input");
  const provider = { ...failure, class: "provider_error", retryable: true } as const;
  expect(
    decideTeamleadRetry({ ...failedWorker, error: { ...error, failure: provider } }).action,
  ).toBe("retry");
  for (const reason of [
    { ...provider, class: "permission_error" },
    { ...provider, class: "validation_error" },
    { ...provider, retryable: null },
    { ...failure, retryable: false },
  ] as const)
    expect(
      decideTeamleadRetry({ ...failedWorker, error: { ...error, failure: reason } }).action,
    ).toBe("hold");
});

it("uses legacy feedback once and refers uncertain recurrence to the lead after restart", () => {
  const review = { result, verdict: "changes-requested", summary: "Fix the parser" } as const;
  const first = { ...task, currentAttempt: done, review, rejectionCount: 1, failureCount: 6 };
  expect(decideTeamleadRetry({ ...input, adaptiveLimit: 1, task: first })).toEqual({
    action: "retry",
    reason: "correction",
    requires: ["focused-feedback"],
    findings: [],
    retryAtMs: outcomeAtMs + 1000,
  });
  const prior = {
    from: { ...result, attemptId: TeamleadAttemptId.make("previous") },
    by: "lead",
    findings: " Fix  the parser ",
    resultSha: "a".repeat(40),
  } as const;
  const next = { ...first, currentAttempt: { ...done, correction: prior }, rejectionCount: 2 };
  const changed = { ...next, review: { ...review, summary: "Handle empty responses" } };
  const restarted = { ...next, currentAttempt: { ...done, correction: restartOf(prior) } };
  for (const row of [
    next,
    changed,
    restarted,
    { ...restarted, review: changed.review },
    { ...changed, currentAttempt: done },
  ]) {
    expect(decideTeamleadRetry({ ...input, task: row })).toMatchObject({
      action: "reassess",
      reason: "missing-evidence",
      retryAtMs: outcomeAtMs + 2000,
    });
  }
  expect(decideTeamleadRetry({ ...input, task: changed, adaptiveLimit: 1 }).reason).toBe("limit");
  const unchanged = { ...done, correction: { ...prior, resultSha: result.resultSha } };
  expect(
    decideTeamleadRetry({ ...input, task: { ...changed, currentAttempt: unchanged } }).reason,
  ).toBe("no-progress");
  expect(
    decideTeamleadRetry({
      ...input,
      task: { ...first, review: { result, verdict: "changes-requested" } },
    }).reason,
  ).toBe("missing-findings");
  expect(
    decideTeamleadRetry({ ...input, task: { ...first, review: { ...review, result: prior.from } } })
      .action,
  ).toBe("none");
});

it("restores only the blocked reviewer on its exact result and respects review-specific stops and limits", () => {
  const decide = (changes: Partial<TeamleadTask>) =>
    decideTeamleadRetry({ ...input, adaptiveLimit: 1, task: { ...blocked, ...changes } });
  expect(decide({})).toEqual({
    action: "attachReviewer",
    reason: "review-recovery",
    retryAtMs: outcomeAtMs + 1000,
  });
  expect(decide({ reviewRetries: 1 }).reason).toBe("limit");
  expect(decideTeamleadRetry({ ...input, task: { ...blocked, reviewRetries: 1 } }).reason).toBe(
    "no-progress",
  );
  expect(decide({ reviewGate: { ...reviewGate, reasonCode: "review-input" } }).action).toBe("hold");
  for (const status of ["cancelled", "interrupted"] as const) {
    const gate = {
      ...reviewGate,
      reasonCode: "verification",
      reviewer: { ...reviewer, status },
    } as const;
    expect(decide({ reviewGate: gate })).toEqual({ action: "hold", reason: "review-blocked" });
  }
  expect(
    decide({ reviewGate: { ...reviewGate, target: { ...target, runId: RunId.make("old") } } })
      .action,
  ).toBe("hold");
  expect(decide({ reviewGate: { ...reviewGate, status: "revoked" } }).reason).toBe("stopped");
  const failed = {
    ...blocked,
    reviewGate: { ...reviewGate, reviewer, reasonCode: "review-failed" as const },
  };
  const failedReview = { ...input, task: failed, failedRunId: reviewer.childRunId };
  expect(decideTeamleadRetry({ ...failedReview, error }).action).toBe("hold");
  expect(
    decideTeamleadRetry({ ...failedReview, error: { ...error, runId: reviewer.childRunId } })
      .action,
  ).toBe("attachReviewer");
});

it.each(["cancelled", "interrupted"] as const)(
  "recovers after dispatch cleanup leaves the reviewer %s but respects explicit stops",
  (status) => {
    const gate = {
      ...reviewGate,
      reasonCode: "dispatch",
      reviewer: { ...reviewer, status },
    } as const;
    const dispatch = { ...input, task: { ...blocked, reviewGate: gate } };
    expect(decideTeamleadRetry(dispatch)).toEqual({
      action: "attachReviewer",
      reason: "review-recovery",
      retryAtMs: outcomeAtMs + 1000,
    });
    expect(decideTeamleadRetry({ ...dispatch, stopped: true }).reason).toBe("stopped");
    expect(
      decideTeamleadRetry({ ...dispatch, task: { ...dispatch.task, retryHeld: "Manual hold" } })
        .reason,
    ).toBe("stopped");
    expect(
      decideTeamleadRetry({
        ...input,
        task: { ...blocked, reviewGate: { ...gate, reasonCode: "review-failed" } },
      }).reason,
    ).toBe("stopped");
  },
);

it("uses the failed worker's budget when its previous review target went stale", () => {
  const failedRunId = RunId.make("rerun");
  const stale = {
    ...input,
    task: {
      ...task,
      reviewGate: { ...reviewGate, reasonCode: "result-changed" },
      failureCount: 2,
    },
    failedRunId,
    error: { runId: failedRunId, failure },
  } as const;
  const retry = { action: "retry", reason: "transient", retryAtMs: outcomeAtMs + 2000 };
  expect(decideTeamleadRetry(stale)).toEqual(retry);
  expect(decideTeamleadRetry({ ...stale, adaptiveLimit: 1 }).reason).toBe("limit");
  for (const status of ["cancelled", "interrupted"] as const) {
    const gate = { ...stale.task.reviewGate, reviewer: { ...reviewer, status } };
    expect(decideTeamleadRetry({ ...stale, task: { ...stale.task, reviewGate: gate } })).toEqual(
      retry,
    );
  }
});

it("matches errors to the failed result run even when the assignment run differs", () => {
  const failedRunId = RunId.make("follow-up");
  const latest = { ...input, failedRunId };
  const current = { ...error, runId: failedRunId };
  expect(decideTeamleadRetry({ ...latest, error: current }).action).toBe("retry");
  expect(decideTeamleadRetry({ ...latest, error }).reason).toBe("missing-evidence");
  expect(decideTeamleadRetry({ ...input, error }).reason).toBe("missing-evidence");
  expect(
    decideTeamleadRetry({
      ...latest,
      error: { ...current, failure: { ...failure, class: "permission_error" } },
    }).reason,
  ).toBe("human-input");
});

const plan = Schema.decodeUnknownSync(TeamleadStoredPlan)({
  version: 1,
  brief: "Keep the latest decision",
  baseSha: "a".repeat(40),
  maxParallelism: 1,
  tasks: [
    {
      taskId: task.taskId,
      title: "Decisions",
      brief: "Restore after reconnect",
      dependsOn: [],
      worker: {
        model: worker.model,
        providerInstanceId: worker.providerInstanceId,
        environmentId: "local",
        role: "implementation",
      },
      reviewer: policy,
    },
  ],
});

function rejection(n: number, previous?: TeamleadTask) {
  const attemptId = TeamleadAttemptId.make(`worker-${n}`);
  const resultSha = n.toString(16).padStart(40, "0");
  const currentAttempt = {
    ...done,
    attemptId,
    resultSha,
    resultIdentity,
    ...(previous?.review && {
      correction: {
        by: "lead" as const,
        from: previous.review.result,
        resultSha: previous.review.result.resultSha,
        findings: previous.review.summary!,
      },
    }),
  };
  const summary =
    n % 2
      ? `Approval disappeared after reconnect in case ${n}`
      : `Withdrawal ignored on replay in scenario ${n}`;
  const gate = {
    policy,
    target: { ...target, attemptId, resultSha },
    reviewer: {
      ...reviewer,
      attemptId: TeamleadAttemptId.make(`review-${n}`),
      child: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make(`review-${n}`) },
      delegationId: NodeId.make(`review-${n}`),
      model: policy.model,
      executedModel: policy.model,
      status: "completed",
      resultIdentity: {
        ...resultIdentity,
        runId: reviewer.childRunId,
        driver: ProviderDriverKind.make("other"),
      },
      actualBaseSha: resultSha,
      resultSha,
      verdict: { verdict: "changes-requested", summary, resultSha, checksNotRun: null },
    },
  } as const;
  const projected = projectGate(
    {
      scope: { environmentId: EnvironmentId.make("local"), leadThreadId: ThreadId.make("lead") },
      revision: n * 4,
      planVersion: 1,
      startApproval: { planVersion: 1, confirmedBaseSha: plan.baseSha },
      tasks: [
        {
          ...task,
          rejectionCount: previous?.rejectionCount ?? 0,
          currentAttempt,
          reviewGate: { ...gate, status: "running" },
        },
      ],
    },
    plan,
    task.taskId,
    { ...gate, status: "settled", independence: "cross-provider" },
  );
  if (!("tasks" in projected)) throw projected;
  return projected.tasks[0]!;
}

const approval = {
  area: "decisions.ts",
  invariant: "latest-decision-wins",
  reproduction: "approve-then-reconnect",
  outcome: "failed",
} as const;
const withdrawal = { ...approval, reproduction: "withdraw-then-reconnect" };
const unrelated = { ...approval, invariant: "preserve-author", reproduction: "import" };

function evidence(
  row: TeamleadTask,
  ...observations: TeamleadReviewEvidence["observations"]
): TeamleadReviewEvidence {
  const { result, revision } = row.review!;
  return { result, revision: revision!, observations };
}

it("escalates opposite symptoms of one replay defect despite different reports and commits", () => {
  let previous: TeamleadTask | undefined;
  const reviewEvidence: TeamleadReviewEvidence[] = [];
  const fresh: TeamleadReviewEvidence[] = [];
  const actions = Array.from({ length: 24 }, (_, index) => {
    previous = rejection(index + 1, previous);
    const failure = index % 2 ? withdrawal : approval;
    const passing = index % 2 ? approval : withdrawal;
    reviewEvidence.push(evidence(previous, failure, { ...passing, outcome: "passed" }));
    fresh.push(evidence(previous, { ...failure, invariant: `unrelated-${index}` }));
    const request = { ...input, task: previous, reviewEvidence };
    expect(decideTeamleadRetry({ ...request, reviewEvidence: fresh }).action).toBe("retry");
    const decision = decideTeamleadRetry(request);
    expect(decideTeamleadRetry(structuredClone(request))).toEqual(decision);
    expect(decision.retryAtMs).toBe(outcomeAtMs + Math.min(60_000, 1000 * 2 ** index));
    return decision.action;
  });
  expect(actions).toEqual([
    "retry",
    "analyzeRootCause",
    "diagnoseIndependently",
    ...Array.from({ length: 21 }, () => "reassess"),
  ]);
});

it("counts each defect once per attempt and keeps the strongest prerequisite with fresh findings", () => {
  const first = rejection(1);
  const second = rejection(2, first);
  const third = rejection(3, second);
  const fourth = rejection(4, third);
  const reviewEvidence = [
    evidence(first, approval, withdrawal),
    evidence(second, unrelated, withdrawal),
  ];
  const root = decideTeamleadRetry({ ...input, task: second, reviewEvidence });
  const attempt = second.currentAttempt!;
  const restarted = {
    ...second,
    currentAttempt: { ...attempt, correction: restartOf(attempt.correction!) },
  };
  expect(decideTeamleadRetry({ ...input, task: restarted, reviewEvidence })).toEqual(root);
  expect(root).toMatchObject({
    action: "analyzeRootCause",
    requires: ["compare-prior-attempts", "failing-reproduction", "proposed-causal-fix"],
    findings: [
      { invariant: unrelated.invariant, attempts: ["worker-2"] },
      {
        invariant: approval.invariant,
        attempts: ["worker-1", "worker-2"],
        reproductions: [approval.reproduction, withdrawal.reproduction],
      },
    ],
  });
  reviewEvidence.push(evidence(third, { ...approval, reproduction: "new-test" }, unrelated));
  expect(decideTeamleadRetry({ ...input, task: third, reviewEvidence })).toMatchObject({
    action: "diagnoseIndependently",
    requires: expect.arrayContaining(["independent-diagnosis", "materially-different-strategy"]),
  });
  reviewEvidence.push(evidence(fourth, { ...approval, area: "other.ts" }, approval));
  expect(decideTeamleadRetry({ ...input, task: fourth, reviewEvidence })).toMatchObject({
    action: "reassess",
    requires: ["architecture", "task-split", "dependencies", "eligible-model-or-effort"],
  });
});

it("clears only a defect whose known reproductions pass together on a later result", () => {
  const first = rejection(1);
  const second = rejection(2, first);
  const third = rejection(3, second);
  const decide = (...passes: TeamleadReviewEvidence["observations"]) =>
    decideTeamleadRetry({
      ...input,
      task: third,
      reviewEvidence: [
        evidence(first, approval, withdrawal),
        evidence(second, unrelated, ...passes),
        evidence(third, approval),
      ],
    });
  const passed = { ...approval, outcome: "passed" } as const;
  expect(decide().action).toBe("analyzeRootCause");
  expect(decide(passed, { ...passed, reproduction: "new-test" }).action).toBe("analyzeRootCause");
  expect(decide(passed, { ...withdrawal, outcome: "passed" }).action).toBe("retry");
});

it("refuses to dispatch from incomplete, stale, duplicate or oversized evidence", () => {
  const first = rejection(1);
  const second = rejection(2, first);
  const prior = evidence(first, approval);
  const latest = evidence(second, withdrawal);
  for (const reviewEvidence of [
    [latest],
    [prior, prior],
    [{ ...prior, result: { ...prior.result, attemptId: latest.result.attemptId } }, latest],
    [{ ...prior, result: { ...prior.result, resultSha: plan.baseSha } }, latest],
    [{ ...prior, result: { ...prior.result, taskId: TeamleadTaskId.make("other") } }, latest],
    [prior, { ...latest, revision: latest.revision - 1 }],
    [prior, { ...latest, result: { ...latest.result, resultSha: prior.result.resultSha } }],
    [prior, evidence(second, { ...withdrawal, invariant: "" })],
    [prior, evidence(second, { ...withdrawal, reproduction: "r".repeat(129) })],
    [prior, evidence(second, ...Array.from({ length: 17 }, () => withdrawal))],
  ]) {
    expect(decideTeamleadRetry({ ...input, task: second, reviewEvidence })).toMatchObject({
      action: "reassess",
      reason: "missing-evidence",
    });
  }
});

it("keeps grant limits, stops, unrun checks and blocked reviews ahead of correction analysis", () => {
  const first = rejection(1);
  const second = rejection(2, first);
  const request = {
    ...input,
    task: second,
    reviewEvidence: [evidence(first, approval), evidence(second, withdrawal)],
  };
  expect(decideTeamleadRetry({ ...request, adaptiveLimit: 0 }).reason).toBe("disabled");
  expect(decideTeamleadRetry({ ...request, adaptiveLimit: 1 }).reason).toBe("limit");
  expect(decideTeamleadRetry({ ...request, adaptiveLimit: 2 }).action).toBe("analyzeRootCause");
  expect(decideTeamleadRetry({ ...request, stopped: true }).reason).toBe("stopped");
  const decide = (patch: Partial<TeamleadTask>) =>
    decideTeamleadRetry({ ...request, task: { ...second, ...patch } });
  expect(decide({ retryHeld: "Manual hold" }).reason).toBe("stopped");
  expect(decide({ rejectionCount: 101 }).reason).toBe("limit");
  expect(decide({ inputsChanged: true }).reason).toBe("human-input");
  const gate = second.reviewGate!;
  const assigned = gate.reviewer!;
  expect(
    decide({
      reviewGate: {
        ...gate,
        reviewer: {
          ...assigned,
          verdict: { ...assigned.verdict!, checksNotRun: "Unavailable runner" },
        },
      },
    }).reason,
  ).toBe("checks-not-run");
  expect(
    decide({ reviewGate: { ...gate, status: "blocked", reasonCode: "provider" } }).reason,
  ).toBe("review-blocked");
  expect(decideTeamleadRetry({ ...request, task: blocked }).action).toBe("attachReviewer");
  expect(
    decideTeamleadRetry({ ...failedWorker, reviewEvidence: request.reviewEvidence }).reason,
  ).toBe("transient");
});
