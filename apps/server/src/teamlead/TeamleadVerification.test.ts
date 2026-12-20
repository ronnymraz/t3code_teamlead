import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  RunId,
  TeamleadAttemptId,
  TeamleadTask,
  TeamleadTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { accepted, uncheckedApproval } from "@t3tools/shared/teamleadProgress";
import * as Schema from "effect/Schema";

import {
  effectiveChecks,
  serverCheckSource,
  verificationTarget,
  type TeamleadCheckRun as Run,
} from "./TeamleadVerification.ts";

const browser = { id: "browser:settings", kind: "check" } as const;
const changed = { id: "check:changed", kind: "check" } as const;
const evaluation = { id: "eval:mcp-tool-use", kind: "model-eval" } as const;
const required = [browser, changed];
const context = {
  required,
  scope: { environmentId: EnvironmentId.make("local"), leadThreadId: ThreadId.make("lead") },
  repositoryId: "github.com/acme/app",
  inputsDigest: "a".repeat(64),
  reviewInputsDigest: "a".repeat(64),
};
const result = { planVersion: 2, taskId: "ui", attemptId: "worker", resultSha: "b".repeat(40) };
const worker = {
  ...result,
  delegationId: "delegate",
  child: { environmentId: "local", threadId: "worker" },
  childRunId: "work",
  resultIdentity: { runId: "work", branch: "topic", driver: "codex" },
  providerInstanceId: "codex",
  model: "worker",
  status: "completed",
  workState: "result_available",
  hasPendingChildRuns: false,
  pendingApproval: null,
  questions: [],
} as const;
const report =
  "Browser tests could not bind a port. check:changed could not acquire the store lock.";
const summary = "Approved. The optional setting still needs a clearer label.";
const task = Schema.decodeSync(TeamleadTask)({
  taskId: result.taskId,
  currentAttempt: worker,
  review: { result, revision: 8, verdict: "approved", summary, reviewerDelegationId: "reviewer" },
  reviewGate: {
    policy: { providerInstanceId: "claude", model: "review", autoAccept: true },
    status: "settled",
    target: { ...result, ...worker.resultIdentity },
    independence: "cross-provider",
    reviewer: {
      ...worker,
      attemptId: "review",
      delegationId: "reviewer",
      providerInstanceId: "claude",
      model: "review",
      child: { environmentId: "local", threadId: "review" },
      childRunId: "review",
      resultIdentity: { runId: "review", branch: "review", driver: "claudeAgent" },
      actualBaseSha: result.resultSha,
      verdict: {
        resultSha: result.resultSha,
        verdict: "approved",
        summary,
        checksNotRun: [{ id: changed.id, reason: report }],
      },
    },
  },
  acceptedResult: null,
  landingCheck: null,
  landingAuthorization: null,
});
const gate = task.reviewGate!;
const reviewer = gate.reviewer!;
const review = task.review!;
const target = verificationTarget(task, context)!;
const pass: Run = {
  target,
  source: serverCheckSource,
  sequence: 1,
  mode: "execute",
  status: "passed",
  requested: required,
  covered: required.map(({ id }) => ({ id })),
};
const single = (sequence: number, check: Run["requested"][number]): Run => ({
  ...pass,
  sequence,
  requested: [check],
  covered: [{ id: check.id }],
});
const checks = (...runs: Run[]) => effectiveChecks(task, context, runs);

it("resolves the port and store-lock hold with verified coverage or separate passes without rewriting findings", () => {
  assert.equal(checks().status, "incomplete");
  assert.equal(checks(pass).status, "verified");
  assert.equal(checks(single(1, browser), single(2, changed)).status, "verified");
  assert.isFalse(accepted(task));
  assert.deepEqual(uncheckedApproval(task), { reason: changed.id + ": " + report });
  assert.equal(task.review?.summary, summary);
});

it("requires actual aggregate coverage, including on a later partial rerun", () => {
  const partial = { ...pass, sequence: 2, covered: [{ id: changed.id }] };
  const missing = { status: "incomplete" as const, outstanding: [browser.id] };
  assert.deepEqual(checks(partial), missing);
  assert.deepEqual(checks(pass, partial), missing);
  assert.equal(checks(partial, single(3, browser)).status, "verified");
  assert.equal(checks({ ...pass, requested: [changed] }).status, "incomplete");
});

it("holds every requested member after an aggregate failure even without coverage", () => {
  const passes = [single(1, browser), single(2, changed)];
  const failure = { ...pass, sequence: 3, status: "failed", covered: [] } as const;
  assert.deepEqual(checks(...passes, failure), {
    status: "incomplete",
    outstanding: [browser.id, changed.id],
  });
  assert.deepEqual(checks(...passes, failure, single(4, browser)), {
    status: "incomplete",
    outstanding: [changed.id],
  });
  const unexpanded = { ...failure, requested: [{ ...browser, id: "aggregate:all" }] };
  assert.equal(checks(...passes, unexpanded).status, "unresolved");
});

it("supersedes individual results by dispatch order and keeps outstanding runs on hold", () => {
  const failed = { ...single(2, browser), status: "failed" } as const;
  assert.deepEqual(checks(failed, pass), { status: "incomplete", outstanding: [browser.id] });
  assert.equal(checks(single(3, browser), failed, pass).status, "verified");
  assert.equal(checks(pass, { ...failed, sequence: 1 }).status, "unresolved");
  for (const status of ["pending", "running", "partial", "cancelled"] as const)
    assert.equal(checks(pass, { ...failed, status }).status, "incomplete");
  assert.equal(
    checks({ ...failed, status: "running" }, { ...pass, sequence: 3 }).status,
    "incomplete",
  );
});

it("ignores dry runs before deciding which execution supersedes another", () => {
  const dry = { ...pass, sequence: 3, mode: "dry-run" } as const;
  const failure = { ...single(2, browser), status: "failed" } as const;
  assert.equal(checks(dry).status, "incomplete");
  assert.equal(checks(pass, dry).status, "verified");
  assert.deepEqual(checks(pass, failure, dry), { status: "incomplete", outstanding: [browser.id] });
});

it("does not count a grader test, dry run or empty model eval as a real evaluation", () => {
  const withEval = { ...context, required: [...required, evaluation] };
  const evalTarget = verificationTarget(task, withEval)!;
  const run = single(2, evaluation);
  const verify = (extra: Run) =>
    effectiveChecks(task, withEval, [
      { ...pass, target: evalTarget },
      { ...extra, target: evalTarget },
    ]).status;
  const real = { ...run, covered: [{ id: evaluation.id, modelSamples: 1 }] };
  const withoutEval = { ...pass, target: evalTarget };
  assert.deepEqual(effectiveChecks(task, withEval, [withoutEval]), {
    status: "incomplete",
    outstanding: [evaluation.id],
    unrunOnly: true,
  });
  for (const status of ["failed", "pending", "running", "cancelled", "partial"] as const) {
    const earlier = { ...run, target: evalTarget, status, covered: [] };
    const later = { ...withoutEval, sequence: 3 };
    assert.deepEqual(effectiveChecks(task, withEval, [later, earlier]), {
      status: "incomplete",
      outstanding: [evaluation.id],
    });
  }
  assert.equal(effectiveChecks(complete, withEval, [withoutEval]).status, "reported-complete");
  assert.equal(verify(single(2, { id: "test:mcp-tool-use", kind: "check" })), "incomplete");
  assert.equal(verify(run), "incomplete");
  assert.equal(verify({ ...run, covered: [{ id: evaluation.id, modelSamples: 0 }] }), "incomplete");
  assert.equal(verify({ ...real, mode: "dry-run" }), "incomplete");
  assert.equal(verify(real), "verified");
});

it("rejects evidence for another scope, result, reviewer or input set", () => {
  for (const stale of [
    { repositoryId: "github.com/acme/fork" },
    { scope: { ...context.scope, leadThreadId: ThreadId.make("other") } },
    { result: { ...target.result, taskId: TeamleadTaskId.make("other") } },
    { result: { ...target.result, attemptId: TeamleadAttemptId.make("retry") } },
    { result: { ...target.result, planVersion: 1 } },
    { result: { ...target.result, resultSha: result.resultSha.slice(0, 8) } },
    { result: { ...target.result, resultSha: "c".repeat(40) } },
    { reviewerDelegationId: NodeId.make("replacement") },
    { workerRunId: RunId.make("replacement") },
    { reviewerRunId: RunId.make("replacement") },
    { reviewRevision: 7 },
    { inputsDigest: "b".repeat(64) },
    { dependencyDigest: "c".repeat(64) },
  ]) {
    const other = { ...target, ...stale };
    assert.equal(checks({ ...pass, target: other }).status, "incomplete");
  }
  assert.equal(
    effectiveChecks({ ...task, inputsChanged: true }, context, [pass]).status,
    "unresolved",
  );
  assert.equal(
    effectiveChecks(task, { ...context, inputsDigest: "d".repeat(64) }, [pass]).status,
    "incomplete",
  );
  assert.equal(
    effectiveChecks(task, { ...context, required: [browser] }, [pass]).status,
    "unresolved",
  );
});

it("keeps a replacement, revoked or dissenting reviewer from inheriting verification", () => {
  const replacement = NodeId.make("new-reviewer");
  for (const next of [
    { ...task, reviewGate: { ...gate, status: "revoked" as const } },
    { ...task, review: { ...review, verdict: "changes-requested" as const } },
    {
      ...task,
      review: { ...review, reviewerDelegationId: replacement, revision: 9 },
      reviewGate: { ...gate, reviewer: { ...reviewer, delegationId: replacement } },
    },
  ])
    assert.notEqual(effectiveChecks(next, context, [pass]).status, "verified");
  const next = {
    ...complete,
    review: { ...review, reviewerDelegationId: replacement, revision: 9 },
    reviewGate: {
      ...complete.reviewGate!,
      reviewer: { ...complete.reviewGate!.reviewer!, delegationId: replacement },
    },
  };
  const failure = { ...single(1, browser), status: "failed", covered: [] } as const;
  assert.deepEqual(effectiveChecks(next, context, [failure]), {
    status: "incomplete",
    outstanding: [browser.id],
  });
  const rerun = { ...single(2, browser), target: verificationTarget(next, context)! };
  for (const status of ["failed", "running", "pending"] as const) {
    const interrupted = { ...failure, status };
    assert.equal(effectiveChecks(next, context, [interrupted]).status, "incomplete");
    assert.equal(effectiveChecks(next, context, [rerun, interrupted]).status, "reported-complete");
  }
});

it("keeps manual acceptance independent of the evidence, including later failures", () => {
  const manual = {
    ...task,
    reviewGate: { ...gate, policy: { ...gate.policy, autoAccept: false } },
  };
  const approved = { ...manual, acceptedResult: review.result };
  for (const current of [manual, approved]) {
    const verify = (...runs: Run[]) => effectiveChecks(current, context, runs).status;
    assert.equal(verify(), "incomplete");
    assert.equal(verify(pass), "verified");
    assert.equal(verify(pass, { ...pass, sequence: 2, status: "failed" }), "incomplete");
  }
  assert.isTrue(accepted(approved));
  assert.isFalse(accepted(manual));
});

it("never interprets legacy prose, assistant assertions or an empty selection as proof", () => {
  const verdict = {
    verdict: "approved",
    summary: "All tests now pass.",
    resultSha: result.resultSha,
  } as const;
  const legacy = { ...task, reviewGate: { ...gate, reviewer: { ...reviewer, verdict } } };
  assert.equal(effectiveChecks(legacy, context, [pass]).status, "unresolved");
  assert.equal(effectiveChecks(task, { ...context, required: null }, [pass]).status, "unresolved");
  assert.equal(effectiveChecks(task, { ...context, required: [] }, [pass]).status, "unresolved");
  for (const checksNotRun of [
    report,
    [{ id: null, reason: report }],
    [{ id: "model-eval" as const, reason: report }],
  ]) {
    const unmapped = {
      ...task,
      reviewGate: { ...gate, reviewer: { ...reviewer, verdict: { ...verdict, checksNotRun } } },
    };
    assert.equal(effectiveChecks(unmapped, context, [pass]).status, "unresolved");
  }
  const assertion = { ...pass };
  Reflect.set(assertion, "source", "server");
  assert.equal(checks(assertion).status, "incomplete");
});

const complete = {
  ...task,
  reviewGate: {
    ...gate,
    reviewer: { ...reviewer, verdict: { ...reviewer.verdict!, checksNotRun: null } },
  },
};

it("keeps a browser failure when the required checks are reordered", () => {
  const reversed = { ...context, required: [changed, browser] };
  const failure = { ...single(1, browser), status: "failed", covered: [] } as const;
  assert.deepEqual(effectiveChecks(complete, reversed, [failure]), {
    status: "incomplete",
    outstanding: [browser.id],
  });
  assert.equal(effectiveChecks(task, reversed, [pass]).status, "verified");
});

it("keeps a failed check when the selection becomes known or changes", () => {
  for (const selection of [null, [browser]]) {
    const failure = {
      ...single(1, browser),
      target: verificationTarget(complete, { ...context, required: selection })!,
      status: "failed",
      covered: [],
    } as const;
    assert.deepEqual(effectiveChecks(complete, context, [failure]), {
      status: "incomplete",
      outstanding: [browser.id],
    });
    const retry = { ...single(2, browser), target: failure.target };
    assert.equal(
      effectiveChecks(complete, context, [retry, failure, single(3, changed)]).status,
      "reported-complete",
    );
    assert.equal(
      effectiveChecks(complete, context, [failure, { ...pass, sequence: 2 }]).status,
      "verified",
    );
  }
});

it("holds on a failed extra check until that check passes", () => {
  const types = { id: "check:types", kind: "check" } as const;
  const failure = { ...single(2, types), status: "failed", covered: [] } as const;
  const held = { status: "incomplete" as const, outstanding: [types.id] };
  assert.deepEqual(effectiveChecks(complete, context, [pass, failure]), held);
  assert.deepEqual(checks(pass, failure), held);
  assert.equal(checks(pass, failure, single(3, types)).status, "verified");
});

it("retains reported coverage for untouched checks until every check is verified", () => {
  const verify = (...runs: Run[]) => effectiveChecks(complete, context, runs);
  const stale = { ...pass, target: { ...target, reviewRevision: 7 }, status: "failed" as const };
  const rerun = single(1, browser);
  assert.equal(verify().status, "reported-complete");
  assert.equal(verify(stale).status, "incomplete");
  assert.equal(verify(rerun).status, "reported-complete");
  assert.equal(verify(rerun, single(2, changed)).status, "verified");
  assert.equal(verify({ ...pass, mode: "dry-run" }).status, "reported-complete");
  for (const status of ["failed", "cancelled", "partial", "running", "pending"] as const)
    assert.deepEqual(verify({ ...rerun, status }), {
      status: "incomplete",
      outstanding: [browser.id],
    });
  assert.deepEqual(verify({ ...pass, covered: rerun.covered }), {
    status: "incomplete",
    outstanding: [changed.id],
  });
});

it("keeps a complete report without a known selection and still respects rerun failures", () => {
  const unknown = { ...context, required: null };
  const rerun = { ...single(1, browser), target: verificationTarget(complete, unknown)! };
  const failed = { ...rerun, status: "failed" } as const;
  const verify = (...runs: Run[]) => effectiveChecks(complete, unknown, runs);
  assert.equal(verify(rerun).status, "reported-complete");
  assert.deepEqual(verify(failed), { status: "incomplete", outstanding: [browser.id] });
  assert.equal(verify(failed, { ...rerun, sequence: 2 }).status, "reported-complete");

  const evalRun = { ...single(2, evaluation), target: rerun.target };
  const evalFailure = { ...evalRun, sequence: 1, status: "failed", covered: [] } as const;
  const retry = (modelSamples: number) => ({
    ...evalRun,
    covered: [{ id: evaluation.id, modelSamples }],
  });
  const held = { status: "incomplete" as const, outstanding: [evaluation.id] };
  assert.deepEqual(verify(evalFailure, retry(0)), held);
  assert.deepEqual(verify(evalFailure, evalRun), held);
  assert.equal(verify(evalFailure, retry(1)).status, "reported-complete");
  const misclassified = single(2, { ...evaluation, kind: "check" });
  assert.equal(
    verify(evalFailure, { ...misclassified, target: rerun.target }).status,
    "unresolved",
  );
});

it("requires current coverage when the inputs no longer match the review", () => {
  const current = { ...context, inputsDigest: "d".repeat(64) };
  const failure = { ...single(1, browser), status: "failed" } as const;
  const currentTarget = verificationTarget(complete, current)!;
  assert.deepEqual(effectiveChecks(complete, current, [failure]), {
    status: "incomplete",
    outstanding: [browser.id, changed.id],
  });
  const retry = { ...single(2, browser), target: currentTarget };
  assert.deepEqual(effectiveChecks(complete, current, [failure, retry]), {
    status: "incomplete",
    outstanding: [changed.id],
  });
  assert.equal(
    effectiveChecks(complete, current, [{ ...pass, target: currentTarget }]).status,
    "verified",
  );
  assert.equal(effectiveChecks(complete, { ...current, required: null }, []).status, "unresolved");
  assert.equal(
    effectiveChecks(complete, { ...context, reviewInputsDigest: null }, []).status,
    "incomplete",
  );
});
