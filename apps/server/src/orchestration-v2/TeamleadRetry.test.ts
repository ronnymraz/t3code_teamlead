import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  TeamleadAttempt,
  TeamleadAttemptId,
  type TeamleadTask,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { restartOf } from "./TeamleadProjection.ts";
import { decideTeamleadRetry } from "./TeamleadRetry.ts";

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

it("requires new findings on a changed result for further corrections, independently of failure count", () => {
  const review = { result, verdict: "changes-requested", summary: "Fix the parser" } as const;
  const first = { ...task, currentAttempt: done, review, rejectionCount: 1, failureCount: 6 };
  expect(decideTeamleadRetry({ ...input, adaptiveLimit: 1, task: first })).toEqual({
    action: "retry",
    reason: "correction",
    retryAtMs: outcomeAtMs + 1000,
  });
  const prior = {
    from: { ...result, attemptId: TeamleadAttemptId.make("previous") },
    by: "lead",
    findings: " Fix  the parser ",
    resultSha: "a".repeat(40),
  } as const;
  const next = { ...first, currentAttempt: { ...done, correction: prior }, rejectionCount: 2 };
  expect(decideTeamleadRetry({ ...input, task: next }).reason).toBe("repeated-findings");
  const changed = { ...next, review: { ...review, summary: "Handle empty responses" } };
  expect(decideTeamleadRetry({ ...input, task: changed }).reason).toBe("correction");
  expect(decideTeamleadRetry({ ...input, task: changed, adaptiveLimit: 1 }).reason).toBe("limit");
  const restarted = { ...next, currentAttempt: { ...done, correction: restartOf(prior) } };
  expect(decideTeamleadRetry({ ...input, task: restarted }).reason).toBe("repeated-findings");
  expect(decideTeamleadRetry({ ...input, task: { ...restarted, review: changed.review } })).toEqual(
    { action: "retry", reason: "correction", retryAtMs: outcomeAtMs + 2000 },
  );
  expect(decideTeamleadRetry({ ...input, task: { ...changed, currentAttempt: done } }).reason).toBe(
    "missing-evidence",
  );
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
