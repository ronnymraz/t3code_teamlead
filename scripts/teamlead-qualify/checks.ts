import type {
  TeamleadAttempt,
  TeamleadHistoryEntry,
  TeamleadScope,
  TeamleadSession,
  TeamleadStoredPlan,
  TeamleadTask,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Random from "effect/Random";

import type { App, Database, QuestionCard, Rpc } from "./app.ts";
import type { Ui } from "./browser.ts";
import { HISTORY_OPTIONS, TASKS } from "./demo.ts";
import type { CheckId, ModelChoice, QualifyPlan } from "./options.ts";
import { record, run } from "./process.ts";
import { CheckBuilder, type CheckResult, skipped } from "./report.ts";

export interface TeamContext {
  readonly plan: QualifyPlan;
  readonly ui: Ui;
  readonly app: App;
  readonly rpc: Rpc;
  readonly db: Database;
  readonly scope: TeamleadScope;
  readonly leadUrl: string;
  readonly webOrigin: string;
  readonly repo: string;
  readonly verifyDir: string;
  readonly titles: ReadonlyMap<string, string>;
  readonly timeline: Array<{ readonly at: string; readonly text: string }>;
}

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const POLL = "3 seconds";
const TEST_COMMAND =
  /\bnode\b[^\n|;&]*--test\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|\bvp\s+test\b/;

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const taskOf = (session: TeamleadSession | null, taskId: string) =>
  session?.tasks.find((task) => task.taskId === taskId);
const threadUrl = (ctx: TeamContext, threadId: string) =>
  `${ctx.webOrigin}/${encodeURIComponent(ctx.scope.environmentId)}/${encodeURIComponent(threadId)}`;
const describe = (error: { readonly message: string }) => error.message;

/** What the driver saw and did while the team worked; checks are judged from it afterwards. */
interface Observed {
  question?: {
    requestId: string;
    childThreadId: string;
    attemptId: string;
    seenAt: string;
    card?: QuestionCard | undefined;
    reserved?: boolean;
    chosen?: string | undefined;
    clickedAt?: string;
    submittedHow?: string;
    resolvedAt?: string;
    resolvedBeforeAnswer?: boolean;
    error?: string;
    screenshot?: string;
  };
  interrupt?: {
    attemptId: string;
    childThreadId: string;
    sleepCommand: string;
    stopRequestedAt?: string;
    interruptedAt?: string;
    unexpectedStatus?: string;
    retryAt?: string;
    retriedByOther?: boolean;
    newAttemptId?: string;
    newAttemptStatus?: string;
    newAttemptAt?: string;
    needsYouShot?: string;
    afterRetryShot?: string;
    error?: string;
  };
  interruptMissed?: string;
  /** Branch and tag tips of the demo repository, read right after approval and on every tick. */
  refs: Array<{ readonly at: string; readonly refs: Map<string, string> }>;
  firstSeen: Map<string, string>;
  /** Checks whose step is stuck, with the reason; they are judged without waiting further. */
  stuck: Map<CheckId, string>;
}

const gitRefs = (repo: string) =>
  run("git", ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"], {
    cwd: repo,
  }).pipe(
    Effect.map(({ stdout }) => {
      const refs = new Map<string, string>();
      for (const line of stdout.split("\n")) {
        const [name, sha] = line.trim().split(" ");
        if (name && sha) refs.set(name, sha);
      }
      return refs;
    }),
  );

const ECHO_EXIT = /^echo\s+"?EXIT=\$\?"?$/;

/** Splits a shell line on `;` and newlines outside quotes; undefined when quoting is unclear. */
function shellSegments(input: string) {
  const segments: Array<string> = [];
  let current = "";
  let quote: string | undefined;
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (char === ";" || char === "\n") {
      segments.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (quote || /[\\`]|\$\(/.test(input.replaceAll("$?", ""))) return undefined;
  segments.push(current.trim());
  return segments.filter((segment) => segment.length > 0);
}

/**
 * A test command's exit code: the recorded one, or else the `EXIT=n` line printed by an
 * `echo EXIT=$?` that directly follows the test in the same command. Undefined when unsure.
 */
function testExit(command: {
  readonly input: string;
  readonly exitCode: number | undefined;
  readonly output: string;
}) {
  if (!TEST_COMMAND.test(command.input)) return undefined;
  if (command.exitCode !== undefined) {
    return { code: command.exitCode, source: "the recorded exit code" };
  }
  const segments = shellSegments(command.input);
  if (!segments) return undefined;
  const echoes = segments.flatMap((segment, index) => (ECHO_EXIT.test(segment) ? [index] : []));
  const printed = command.output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^EXIT=\d+$/.test(line));
  // Each echo prints one line; any other count means the output cannot be attributed.
  if (echoes.length === 0 || printed.length !== echoes.length) return undefined;
  const codes = echoes.flatMap((index, n) => {
    const test = segments[index - 1];
    return test !== undefined && TEST_COMMAND.test(test) && !/[|&]/.test(test)
      ? [Number(printed[n]?.slice("EXIT=".length))]
      : [];
  });
  if (codes.length === 0) return undefined;
  const code = codes.find((value) => value !== 0) ?? 0;
  const failCounts = [...command.output.matchAll(/^\s*(?:#|ℹ)\s*fail\s+(\d+)\s*$/gm)].map((match) =>
    Number(match[1]),
  );
  if (code === 0 && failCounts.some((count) => count !== 0)) return undefined;
  return { code, source: "the EXIT= line echoed after the test" };
}

/** The branch an attempt's worktree is on, from its result identity or its thread. */
const attemptBranch = Effect.fn("qualify.attemptBranch")(function* (
  ctx: TeamContext,
  attempt: TeamleadAttempt,
) {
  if (attempt.resultIdentity?.branch) return attempt.resultIdentity.branch;
  if (!attempt.child) return null;
  return (yield* ctx.app.thread(attempt.child.threadId)).branch;
});

/** Every reviewer attempt the session's review gates recorded for a task. */
const reviewersOf = (history: ReadonlyArray<TeamleadHistoryEntry>, taskId: string) => {
  const byId = new Map<string, TeamleadAttempt>();
  for (const entry of history) {
    if (entry.change._tag !== "reviewGate" || entry.change.taskId !== taskId) continue;
    const reviewer = entry.change.gate.reviewer;
    if (reviewer) byId.set(reviewer.attemptId, reviewer);
  }
  return [...byId.values()];
};

/**
 * Branches that moved while a review ran, from the demo repository's reflogs (whole seconds).
 * An entry in the same second as an edge counts as inside. Refs without a reflog (tags, or a
 * branch deleted since) fall back to the readings taken before and after.
 */
const refMoves = Effect.fn("qualify.refMoves")(function* (
  repo: string,
  input: {
    readonly startMs: number;
    readonly endMs: number;
    readonly before: ReadonlyMap<string, string>;
    readonly after: ReadonlyMap<string, string>;
    readonly reviewed: { readonly ref: string; readonly sha: string } | undefined;
  },
) {
  const heads = yield* run("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], {
    cwd: repo,
  });
  const logs = new Map<string, Array<{ readonly at: number; readonly sha: string }>>();
  for (const name of heads.stdout.split("\n").map((line) => line.trim())) {
    if (!name) continue;
    const log = yield* run("git", ["reflog", "show", "--date=unix", "--format=%H %gd", name], {
      cwd: repo,
    });
    const entries = log.stdout.split("\n").flatMap((line) => {
      const match = /^([0-9a-f]{40}) \S*@\{(\d+)\}$/.exec(line.trim());
      return match ? [{ sha: match[1]!, at: Number(match[2]) * 1000 }] : [];
    });
    if (log.exitCode === 0 && entries.length > 0) logs.set(name, entries);
  }
  const moved = new Map<string, string>();
  const notes: Array<string> = [];
  const inside = (at: number) => at + 1000 > input.startMs && at <= input.endMs;
  const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
  for (const name of new Set([...logs.keys(), ...input.before.keys(), ...input.after.keys()])) {
    const log = logs.get(name);
    if (!log) {
      if (input.before.get(name) !== input.after.get(name))
        moved.set(name, "changed between readings");
      continue;
    }
    let during = log.filter((entry) => inside(entry.at));
    if (name === input.reviewed?.ref) {
      // The reviewed commit exists before its review starts, so reaching it then is expected.
      const reached = during.filter(
        (entry) => entry.sha === input.reviewed?.sha && entry.at <= input.startMs,
      );
      for (const entry of reached) {
        notes.push(
          `${name} reached the reviewed ${entry.sha.slice(0, 10)} at ${iso(entry.at)} (second of the review start)`,
        );
      }
      during = during.filter((entry) => !reached.includes(entry));
    }
    if (during.length > 0) {
      moved.set(
        name,
        during.map((entry) => `${entry.sha.slice(0, 10)} at ${iso(entry.at)}`).join(", "),
      );
    }
  }
  return { moved, notes };
});

function statusLine(task: TeamleadTask) {
  const attempt = task.currentAttempt;
  return [
    attempt ? `attempt ${attempt.attemptId} ${attempt.status}` : "no attempt",
    attempt?.resultSha ? `result ${attempt.resultSha.slice(0, 10)}` : undefined,
    attempt?.questions.some((q) => q.status === "pending") ? "question pending" : undefined,
    task.reviewGate ? `review ${task.reviewGate.status}` : undefined,
    task.review ? `verdict ${task.review.verdict}` : undefined,
    task.acceptedResult ? `accepted ${task.acceptedResult.resultSha.slice(0, 10)}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
}

const handleQuestion = Effect.fn("qualify.handleQuestion")(function* (
  ctx: TeamContext,
  observed: Observed,
  session: TeamleadSession,
) {
  const task = taskOf(session, TASKS.history);
  const attempt = task?.currentAttempt;
  const state = observed.question;
  if (state) {
    if (state.resolvedAt !== undefined || state.error !== undefined) return;
    const question = task?.currentAttempt?.questions.find((q) => q.requestId === state.requestId);
    if (question?.status === "resolved") {
      state.resolvedAt = yield* now;
      state.resolvedBeforeAnswer = state.clickedAt === undefined;
      ctx.timeline.push({ at: state.resolvedAt, text: "history: question resolved" });
    }
    return;
  }
  const pending = attempt?.questions.find((q) => q.status === "pending");
  if (!attempt || !pending) return;
  const seen: NonNullable<Observed["question"]> = {
    requestId: pending.requestId,
    childThreadId: pending.child.threadId,
    attemptId: attempt.attemptId,
    seenAt: yield* now,
  };
  observed.question = seen;
  ctx.timeline.push({ at: seen.seenAt, text: `history: question ${pending.requestId} pending` });
  const outcome = yield* Effect.gen(function* () {
    // The card can land in the projection a moment after the question reaches the session.
    for (let tries = 0; tries < 10 && seen.card === undefined; tries++) {
      const cards = yield* ctx.db.questionCards(seen.childThreadId);
      seen.card = cards.find((card) => card.requestId === seen.requestId);
      if (seen.card === undefined) yield* Effect.sleep("1 second");
    }
    if (pending.ownership === "lead-answerable") {
      seen.reserved = yield* ctx.ui.reserveQuestion(ctx.leadUrl, seen.requestId);
    }
    const options = seen.card?.questions[0]?.options ?? [];
    const offered = HISTORY_OPTIONS.filter((value) =>
      options.some((label) => label.trim() === value),
    );
    const pick = offered.length > 0 ? offered : options.length > 0 ? options : HISTORY_OPTIONS;
    seen.chosen = pick[yield* Random.nextIntBetween(0, pick.length)] ?? pick[0];
    seen.submittedHow = yield* ctx.ui.answerQuestion({
      threadUrl: threadUrl(ctx, seen.childThreadId),
      prompt: seen.card?.questions[0]?.question,
      options,
      option: seen.chosen ?? "",
    });
    seen.clickedAt = yield* now;
    seen.screenshot = yield* ctx.ui.shot("question-answered");
    ctx.timeline.push({
      at: seen.clickedAt,
      text: `history: harness answered "${seen.chosen}" (${seen.submittedHow})`,
    });
    yield* ctx.ui.openLead(ctx.leadUrl);
  }).pipe(Effect.result);
  if (outcome._tag === "Failure") seen.error = describe(outcome.failure);
});

const handleInterrupt = Effect.fn("qualify.handleInterrupt")(function* (
  ctx: TeamContext,
  observed: Observed,
  session: TeamleadSession,
) {
  const task = taskOf(session, TASKS.slow);
  const attempt = task?.currentAttempt;
  const state = observed.interrupt;
  if (!state) {
    if (!attempt?.child || observed.interruptMissed !== undefined) return;
    if (TERMINAL.has(attempt.status)) {
      observed.interruptMissed = `slow's attempt ${attempt.attemptId} reached ${attempt.status} before the harness saw its sleep running`;
      return;
    }
    const commands = yield* ctx.db.commands(attempt.child.threadId);
    const sleeping = commands.find(
      (command) => /\bsleep\s+120\b/.test(command.input) && !TERMINAL.has(command.status),
    );
    if (!sleeping) return;
    const started: NonNullable<Observed["interrupt"]> = {
      attemptId: attempt.attemptId,
      childThreadId: attempt.child.threadId,
      sleepCommand: `${sleeping.input} (${sleeping.status})`,
    };
    observed.interrupt = started;
    const stopped = yield* ctx.ui
      .stopWorker(threadUrl(ctx, started.childThreadId))
      .pipe(Effect.andThen(ctx.ui.openLead(ctx.leadUrl)), Effect.result);
    started.stopRequestedAt = yield* now;
    ctx.timeline.push({ at: started.stopRequestedAt, text: "slow: harness chose Stop generation" });
    if (stopped._tag === "Failure") started.error = describe(stopped.failure);
    return;
  }
  if (state.error !== undefined || state.newAttemptId !== undefined) return;
  if (state.retryAt === undefined) {
    if (attempt?.attemptId !== state.attemptId) {
      state.retriedByOther = true;
      state.error = `slow moved to attempt ${attempt?.attemptId ?? "none"} before the harness chose Retry`;
      return;
    }
    if (attempt.status === "interrupted") {
      state.interruptedAt = yield* now;
      ctx.timeline.push({ at: state.interruptedAt, text: "slow: attempt interrupted" });
      const title = ctx.titles.get(TASKS.slow) ?? TASKS.slow;
      const retried = yield* ctx.ui
        .retryInterrupted(ctx.leadUrl, title, 60_000)
        .pipe(Effect.result);
      if (retried._tag === "Failure") {
        state.error = describe(retried.failure);
        return;
      }
      state.needsYouShot = retried.success;
      state.retryAt = yield* now;
      ctx.timeline.push({ at: state.retryAt, text: "slow: harness chose Retry" });
    } else if (TERMINAL.has(attempt.status)) {
      state.unexpectedStatus = attempt.status;
      state.error = `slow's stopped attempt ended as ${attempt.status}, not interrupted`;
    }
    return;
  }
  if (attempt && attempt.attemptId !== state.attemptId) {
    state.newAttemptId = attempt.attemptId;
    state.newAttemptStatus = attempt.status;
    state.newAttemptAt = yield* now;
    state.afterRetryShot = yield* ctx.ui.shot("after-retry").pipe(Effect.orElseSucceed(() => ""));
    ctx.timeline.push({
      at: state.newAttemptAt,
      text: `slow: new attempt ${attempt.attemptId} ${attempt.status}`,
    });
  }
});

const STUCK_AFTER_MS = 2 * 60_000;
const REVIEW_ENDED = new Set(["settled", "blocked", "revoked", "waived"]);
const ACTIVE_GATE = new Set(["pending", "running"]);

/**
 * "done" when every task is accepted, "idle" when no attempt, review or question is in flight,
 * otherwise undefined. A done or idle team only changes again if the lead acts.
 */
function teamState(session: TeamleadSession | null) {
  if (!session || session.tasks.length === 0) return undefined;
  if (session.tasks.every((task) => task.acceptedResult !== null)) return "done";
  const busy = session.tasks.some(
    (task) =>
      (task.currentAttempt !== null && !TERMINAL.has(task.currentAttempt.status)) ||
      (task.reviewGate !== undefined && ACTIVE_GATE.has(task.reviewGate.status)) ||
      task.currentAttempt?.questions.some((question) => question.status === "pending"),
  );
  if (busy) return undefined;
  return "idle";
}

// Checks that cannot pass once history's question is stuck: C3 reviews history, C5 builds on it.
const NEEDS_HISTORY_QUESTION: ReadonlyArray<CheckId> = ["C1", "C3", "C5"];

function markStuck(observed: Observed, ids: ReadonlyArray<CheckId>, reason: string) {
  for (const id of ids) if (!observed.stuck.has(id)) observed.stuck.set(id, reason);
}

/** Marks checks whose harness step clearly will not finish, so the run does not wait them out. */
function detectStuck(observed: Observed, nowMs: number) {
  const question = observed.question;
  if (!question || question.resolvedAt !== undefined) return;
  if (question.error !== undefined) {
    markStuck(
      observed,
      NEEDS_HISTORY_QUESTION,
      `the harness could not answer history's question: ${question.error}`,
    );
  } else if (
    question.clickedAt !== undefined &&
    nowMs - Date.parse(question.clickedAt) > STUCK_AFTER_MS
  ) {
    markStuck(
      observed,
      NEEDS_HISTORY_QUESTION,
      `history's question was still pending ${STUCK_AFTER_MS / 60_000} minutes after the harness submitted its answer (${question.clickedAt})`,
    );
  }
}

function ready(
  id: CheckId,
  session: TeamleadSession | null,
  observed: Observed,
  checks: ReadonlyArray<CheckId>,
): boolean {
  if (observed.stuck.has(id)) return true;
  const history = taskOf(session, TASKS.history);
  const label = taskOf(session, TASKS.label);
  const readme = taskOf(session, TASKS.readme);
  switch (id) {
    case "C1":
      return checks.includes("C3")
        ? ready("C3", session, observed, checks)
        : !!history?.currentAttempt?.resultSha && TERMINAL.has(history.currentAttempt.status);
    case "C2":
      // This tick's refs reading follows the session read, so it is after the review ended.
      return (
        (!!label?.reviewGate && REVIEW_ENDED.has(label.reviewGate.status)) ||
        (!!label?.review && label.review.verdict !== "pending")
      );
    case "C3":
      return !!history?.acceptedResult || history?.reviewGate?.status === "blocked";
    case "C4":
      return (
        observed.interruptMissed !== undefined ||
        observed.interrupt?.error !== undefined ||
        observed.interrupt?.newAttemptId !== undefined
      );
    case "C5":
      return !!readme?.currentAttempt?.baseSha && readme.currentAttempt.status !== "starting";
  }
}

/** Polls the team, acting where a check needs the harness, until every check can be judged. */
export const driveTeam = Effect.fn("qualify.driveTeam")(function* (ctx: TeamContext) {
  const observed: Observed = { refs: [], firstSeen: new Map(), stuck: new Map() };
  const checks = ctx.plan.checks;
  const readRefs = Effect.gen(function* () {
    const refs = yield* gitRefs(ctx.repo);
    observed.refs.push({ at: yield* now, refs });
  });
  // Approval has just happened and no worker has a result yet, so no review can have begun.
  if (checks.includes("C2")) yield* readRefs;
  let lastRevision: number | undefined;
  let unchangedSince = yield* Clock.currentTimeMillis;
  const deadline = (yield* Clock.currentTimeMillis) + ctx.plan.timeoutMinutes * 60_000;
  const lines = new Map<string, string>();
  let session: TeamleadSession | null = null;
  let failures = 0;
  let timedOut = false;
  for (;;) {
    const snapshot = yield* ctx.rpc.snapshot(ctx.scope).pipe(Effect.result);
    if (snapshot._tag === "Failure") {
      failures += 1;
      if (failures >= 10) {
        ctx.timeline.push({ at: yield* now, text: `snapshot failed: ${snapshot.failure.message}` });
        break;
      }
    } else {
      failures = 0;
      session = snapshot.success.session;
      if (checks.includes("C2")) yield* readRefs;
      for (const task of session?.tasks ?? []) {
        const line = statusLine(task);
        if (lines.get(task.taskId) !== line) {
          lines.set(task.taskId, line);
          ctx.timeline.push({ at: yield* now, text: `${task.taskId}: ${line}` });
        }
        if (task.acceptedResult && !observed.firstSeen.has(`accepted:${task.taskId}`)) {
          observed.firstSeen.set(`accepted:${task.taskId}`, yield* now);
        }
        if (task.currentAttempt && !observed.firstSeen.has(`attempt:${task.taskId}`)) {
          observed.firstSeen.set(`attempt:${task.taskId}`, yield* now);
        }
      }
      if (session) {
        if (checks.includes("C1") || checks.includes("C3"))
          yield* handleQuestion(ctx, observed, session);
        if (checks.includes("C4")) yield* handleInterrupt(ctx, observed, session);
      }
      const stuckBefore = observed.stuck.size;
      detectStuck(observed, yield* Clock.currentTimeMillis);
      for (const [id, reason] of [...observed.stuck].slice(stuckBefore)) {
        if (checks.includes(id)) {
          ctx.timeline.push({ at: yield* now, text: `${id} stuck: ${reason}` });
        }
      }
      if (checks.every((id) => ready(id, session, observed, checks))) break;
      const clock = yield* Clock.currentTimeMillis;
      if (session?.revision !== lastRevision) {
        lastRevision = session?.revision;
        unchangedSince = clock;
      }
      // Done or idle on a later tick with no new revision: the harness acted on nothing new.
      const state = teamState(session);
      const quietFor = clock - unchangedSince;
      if ((state === "done" && quietFor > 0) || (state === "idle" && quietFor >= STUCK_AFTER_MS)) {
        ctx.timeline.push({
          at: yield* now,
          text:
            state === "done"
              ? `team done at revision ${lastRevision}: every task accepted; judging now`
              : `team idle at revision ${lastRevision} for ${Math.round(quietFor / 1000)}s; judging now`,
        });
        break;
      }
    }
    if ((yield* Clock.currentTimeMillis) > deadline) {
      timedOut = true;
      ctx.timeline.push({ at: yield* now, text: "team timeout reached" });
      break;
    }
    yield* Effect.sleep(POLL);
  }
  return { observed, session, timedOut };
});

interface Judged {
  readonly ctx: TeamContext;
  readonly observed: Observed;
  readonly session: TeamleadSession | null;
  readonly history: ReadonlyArray<TeamleadHistoryEntry>;
  readonly timedOut: boolean;
}

const attemptsOf = (history: ReadonlyArray<TeamleadHistoryEntry>, taskId: string) =>
  history.flatMap((entry) =>
    entry.change._tag === "attempt" && entry.change.attempt.taskId === taskId
      ? [{ revision: entry.revision, at: entry.at, attempt: entry.change.attempt }]
      : [],
  );

const gatesOf = (history: ReadonlyArray<TeamleadHistoryEntry>, taskId: string) =>
  history.flatMap((entry) =>
    entry.change._tag === "reviewGate" && entry.change.taskId === taskId
      ? [{ revision: entry.revision, at: entry.at, gate: entry.change.gate }]
      : [],
  );

/** The first revision that accepted a result of the task, by any of the ways TeamLead accepts. */
function acceptanceRevision(history: ReadonlyArray<TeamleadHistoryEntry>, taskId: string) {
  for (const entry of history) {
    // An auto-accept review gate accepts the result in the revision that settles it.
    if (entry.change._tag === "reviewGate" && entry.change.taskId === taskId) {
      const gate = entry.change.gate;
      if (
        gate.status === "settled" &&
        gate.policy.autoAccept &&
        gate.reviewer?.verdict?.verdict === "approved" &&
        gate.reviewer.verdict.resultSha === gate.target?.resultSha
      ) {
        return entry.revision;
      }
      continue;
    }
    if (entry.change._tag !== "command") continue;
    const action = entry.change.action;
    if (
      ((action._tag === "accept" || action._tag === "acceptWithoutReview") &&
        action.result.taskId === taskId) ||
      (action._tag === "review" &&
        action.review.result.taskId === taskId &&
        action.review.verdict === "approved")
    ) {
      return entry.revision;
    }
  }
  return undefined;
}

const latestAttempt = (history: ReadonlyArray<TeamleadHistoryEntry>, attemptId: string) =>
  history
    .flatMap((entry) =>
      entry.change._tag === "attempt" && entry.change.attempt.attemptId === attemptId
        ? [entry.change.attempt]
        : [],
    )
    .at(-1);

const verifyTree = Effect.fn("qualify.verifyTree")(function* (
  ctx: TeamContext,
  check: CheckBuilder,
  sha: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(ctx.verifyDir, `${name}-${sha.slice(0, 10)}`);
  yield* fs.makeDirectory(dir, { recursive: true });
  const archive = `${dir}.tar`;
  // A copy of the commit: running tests in the worker's worktree could change it and withdraw
  // the result's acceptance.
  const exported = yield* record("git", ["archive", "--format=tar", "-o", archive, sha], {
    cwd: ctx.repo,
  });
  check.command(exported.record);
  const unpacked = yield* record("tar", ["-xf", archive, "-C", dir], { cwd: ctx.verifyDir });
  check.command(unpacked.record);
  const tests = yield* record(yield* HostProcess.ExecutablePath, ["--test"], {
    cwd: dir,
    timeout: "3 minutes",
  });
  check.command(tests.record);
  return tests.exitCode;
});

const judgeC1 = Effect.fn("qualify.judgeC1")(function* ({
  ctx,
  observed,
  session,
  history,
}: Judged) {
  const check = new CheckBuilder("C1");
  const task = taskOf(session, TASKS.history);
  const attempt = task?.currentAttempt;
  check.note("subject", `${ctx.plan.subject.provider}/${ctx.plan.subject.model}`);
  const question = observed.question;
  if (!question) {
    check.fail("the history worker never had a pending question while the harness watched");
  } else {
    check.note("question request", question.requestId);
    check.note("question seen at", question.seenAt);
    if (question.card) {
      const first = question.card.questions[0];
      check.note("prompt", first?.question ?? "(none)");
      check.note("options", (first?.options ?? []).join(" | "));
      check.expect(
        question.card.questions.length === 1 && first?.options.length === 2,
        "one structured question with exactly two options",
      );
    } else {
      check.fail("no question card was recorded for the request");
    }
    check.note("reserved for the person", question.reserved ?? false);
    check.screenshot(question.screenshot);
    if (question.error) check.fail(`answering the question failed: ${question.error}`);
    check.expect(
      question.clickedAt !== undefined && question.resolvedBeforeAnswer !== true,
      "the harness answered the question (nobody answered first)",
    );
    check.note("harness answer", question.chosen ?? "(none)");
    check.note("answer step", question.submittedHow ?? "(not finished)");
    check.expect(
      question.resolvedAt !== undefined,
      "the question resolved after the harness submitted its answer",
    );
  }
  const sha = task?.acceptedResult?.resultSha ?? attempt?.resultSha;
  if (!sha) {
    check.fail(`no result commit (task state: ${task ? statusLine(task) : "missing"})`);
    return check.result("");
  }
  check.note("result commit", sha);
  const attemptId = task?.acceptedResult?.attemptId ?? attempt?.attemptId;
  const resultAttempt = attemptId === undefined ? undefined : latestAttempt(history, attemptId);
  const child = resultAttempt?.child ?? attempt?.child;
  const body = yield* record("git", ["log", "-1", "--format=%B%n---%n%cI", sha], { cwd: ctx.repo });
  check.command(body.record);
  check.expect(
    /^co-authored-by:\s*\S/im.test(body.stdout),
    "the commit carries a Co-Authored-By trailer",
  );
  const committedAt = body.stdout.trim().split("\n").at(-1) ?? "";
  if (question?.resolvedAt) {
    check.expect(
      Date.parse(committedAt) >= Date.parse(question.seenAt),
      `the commit (${committedAt}) was made after the question was asked (${question.seenAt})`,
    );
  }
  const file = yield* record("git", ["show", `${sha}:history.mjs`], { cwd: ctx.repo });
  check.command(file.record);
  const limit = /limit\s*=\s*(\d+)/.exec(file.stdout)?.[1];
  check.note("limit in the commit", limit ?? "(not found)");
  check.expect(
    question?.chosen !== undefined && limit === question.chosen.replaceAll(/\D/g, ""),
    "history.mjs sets limit to the harness's answer",
  );
  check.expect(
    (yield* verifyTree(ctx, check, sha, "history")) === 0,
    "node --test exits 0 on the commit",
  );
  if (!child) {
    check.fail("the worker thread of the result is unknown");
    return check.result("");
  }
  const thread = yield* ctx.app.thread(child.threadId);
  check.note("worker thread", `${thread.threadId} (${thread.providerInstanceId}/${thread.model})`);
  if (!thread.worktreePath) {
    check.fail("the worker thread has no worktree");
    return check.result("");
  }
  const head = yield* record("git", ["rev-parse", "HEAD"], { cwd: thread.worktreePath });
  check.command(head.record);
  check.expect(head.stdout.trim() === sha, "the worker worktree is at the result commit");
  const status = yield* record("git", ["status", "--porcelain"], { cwd: thread.worktreePath });
  check.command(status.record);
  check.expect(
    status.exitCode === 0 && status.stdout.trim() === "",
    "the worker worktree is clean",
  );
  check.expect(
    thread.providerInstanceId === ctx.plan.subject.provider,
    `the worker ran on ${ctx.plan.subject.provider}`,
  );
  return check.result(
    "the worker asked, took the harness's answer and committed it with passing tests",
  );
});

const judgeC2 = Effect.fn("qualify.judgeC2")(function* ({
  ctx,
  observed,
  session,
  history,
}: Judged) {
  const check = new CheckBuilder("C2");
  const task = taskOf(session, TASKS.label);
  const gates = gatesOf(history, TASKS.label).filter(
    ({ gate }) => gate.reviewer && gate.policy.providerInstanceId === ctx.plan.subject.provider,
  );
  const gate = gates.at(-1)?.gate ?? task?.reviewGate;
  const reviewer = gate?.reviewer;
  if (!gate || !reviewer?.child) {
    check.fail(
      `no ${ctx.plan.subject.provider} reviewer started on label (task state: ${task ? statusLine(task) : "missing"})`,
    );
    return check.result("");
  }
  check.note(
    "reviewer",
    `${reviewer.providerInstanceId}/${reviewer.model ?? "?"} attempt ${reviewer.attemptId}`,
  );
  check.note(
    "review target",
    gate.target ? `${gate.target.branch} at ${gate.target.resultSha}` : "(none)",
  );
  check.expect(
    reviewer.providerInstanceId === ctx.plan.subject.provider,
    `the reviewer ran on ${ctx.plan.subject.provider}`,
  );
  const commands = yield* ctx.db.commands(reviewer.child.threadId);
  for (const command of commands) {
    const exit = testExit(command);
    check.note(
      "reviewer command",
      `${command.input.slice(0, 300)} → exit ${command.exitCode ?? "?"} (${command.status})${
        exit && command.exitCode === undefined ? `; test exit ${exit.code} from ${exit.source}` : ""
      }`,
    );
  }
  check.expect(
    commands.some((command) => testExit(command)?.code === 0),
    "the reviewer ran a test command that exited 0",
  );
  const thread = yield* ctx.app.thread(reviewer.child.threadId);
  check.note("reviewer worktree", thread.worktreePath ?? "(none)");
  const reviewBranch = reviewer.resultIdentity?.branch ?? thread.branch;
  check.note("reviewer's own review branch", reviewBranch ?? "(none)");
  if (thread.worktreePath && gate.target) {
    const head = yield* record("git", ["rev-parse", "HEAD"], { cwd: thread.worktreePath });
    check.command(head.record);
    check.expect(
      head.stdout.trim() === gate.target.resultSha,
      "the reviewer worktree still holds the reviewed commit",
    );
  }
  // The review's own times come from TeamLead's history; the refs are the harness's readings.
  const reviewEntries = gatesOf(history, TASKS.label).filter(
    ({ gate: entry }) =>
      entry.target?.resultSha === gate.target?.resultSha &&
      (entry.reviewer === undefined || entry.reviewer.attemptId === reviewer.attemptId),
  );
  const startedAt = reviewEntries.find(({ gate: entry }) => entry.status === "running")?.at;
  const endedAt = reviewEntries.find(({ gate: entry }) => REVIEW_ENDED.has(entry.status))?.at;
  const before = startedAt
    ? observed.refs.findLast((reading) => Date.parse(reading.at) < Date.parse(startedAt))
    : undefined;
  const after = endedAt
    ? observed.refs.find((reading) => Date.parse(reading.at) > Date.parse(endedAt))
    : undefined;
  check.note("review started (history)", startedAt ?? "(not in retained history)");
  check.note("review ended (history)", endedAt ?? "(not in retained history)");
  check.note("refs readings", observed.refs.length);
  if (!startedAt || !endedAt) {
    check.fail("the review's start and end were not both in TeamLead's retained history");
  } else if (!before || !after) {
    check.fail(
      `no refs reading ${before ? "after the review ended" : "before the review started"}`,
    );
  } else {
    const refsBefore = before.refs;
    const refsAfter = after.refs;
    check.note("refs read before", before.at);
    check.note("refs read after", after.at);
    const asRef = (branch: string) =>
      branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
    // Other tasks' workers commit and other reviews start during the review; their branches
    // may move, as may this review's own branch, which TeamLead creates when it starts.
    const allowed = new Set<string>();
    if (reviewBranch) allowed.add(asRef(reviewBranch));
    for (const taskId of Object.values(TASKS)) {
      if (taskId !== TASKS.label) {
        for (const { attempt } of attemptsOf(history, taskId)) {
          const branch = yield* attemptBranch(ctx, attempt);
          if (branch) allowed.add(asRef(branch));
        }
      }
      for (const other of reviewersOf(history, taskId)) {
        if (other.attemptId === reviewer.attemptId) continue;
        const branch = yield* attemptBranch(ctx, other);
        if (branch) allowed.add(asRef(branch));
      }
    }
    const reviewed = gate.target ? asRef(gate.target.branch) : undefined;
    const moves = yield* refMoves(ctx.repo, {
      startMs: Date.parse(startedAt),
      endMs: Date.parse(endedAt),
      before: refsBefore,
      after: refsAfter,
      reviewed: reviewed && gate.target ? { ref: reviewed, sha: gate.target.resultSha } : undefined,
    });
    for (const line of moves.notes) check.note("reviewed branch", line);
    const moved = [...moves.moved.keys()];
    const unexpected = moved.filter((name) => !allowed.has(name));
    check.note(
      "refs moved during the review",
      moved.map((name) => `${name} (${moves.moved.get(name)})`).join(", ") || "none",
    );
    check.note(
      "refs allowed to move (this review's branch, other reviews' branches, other tasks' worker branches)",
      [...allowed].join(", ") || "none",
    );
    check.expect(
      unexpected.length === 0,
      `no other ref moved during the review (moved: ${unexpected.join(", ") || "none"})`,
    );
  }
  const review = task?.review;
  check.note("verdict", review ? `${review.verdict}: ${review.summary ?? ""}` : "(none)");
  check.expect(
    !!review &&
      review.verdict !== "pending" &&
      (review.reviewerDelegationId === undefined ||
        review.reviewerDelegationId === reviewer.delegationId),
    "the reviewer submitted a verdict",
  );
  check.note("gate", `${gate.status}${gate.reason ? `: ${gate.reason}` : ""}`);
  check.expect(gate.status !== "blocked", "the review was not blocked");
  return check.result("the reviewer tested in its worktree, moved no refs and recorded a verdict");
});

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/;

const judgeC3 = Effect.fn("qualify.judgeC3")(function* ({
  ctx,
  observed,
  session,
  history,
}: Judged) {
  const check = new CheckBuilder("C3");
  const task = taskOf(session, TASKS.history);
  const accepted = task?.acceptedResult;
  const review = task?.review;
  check.note(
    "review",
    review ? `${review.verdict} of ${review.result.resultSha}: ${review.summary ?? ""}` : "(none)",
  );
  check.note("accepted", accepted ? accepted.resultSha : "(none)");
  const sha = accepted?.resultSha ?? review?.result.resultSha;
  const gates = gatesOf(history, TASKS.history).filter(({ gate }) => gate.reviewer?.child);
  const gate =
    gates.filter(({ gate }) => gate.target?.resultSha === sha).at(-1)?.gate ??
    gates.at(-1)?.gate ??
    task?.reviewGate;
  const reviewer = gate?.reviewer;
  if (!gate || !reviewer?.child) {
    check.fail(
      `no reviewer started on history (task state: ${task ? statusLine(task) : "missing"})`,
    );
    return check.result("");
  }
  check.note(
    "reviewer",
    `${reviewer.providerInstanceId}/${reviewer.model ?? "?"} attempt ${reviewer.attemptId}`,
  );
  check.expect(
    reviewer.providerInstanceId === ctx.plan.partner.provider,
    `the reviewer ran on the partner ${ctx.plan.partner.provider}`,
  );
  const messages = yield* ctx.db.messages(reviewer.child.threadId);
  const brief = messages.find((message) => message.role === "user")?.text ?? "";
  const questionRecord = brief.slice(brief.indexOf("Recorded worker questions and answers"));
  check.note(
    "question record in the brief",
    brief.includes("Recorded worker questions and answers")
      ? questionRecord.slice(0, 1500)
      : "(missing)",
  );
  check.expect(
    brief.includes("Recorded worker questions and answers"),
    "the reviewer brief holds the question record",
  );
  const asked = new RegExp(`Question 1, asked at (${ISO.source})`).exec(questionRecord);
  check.expect(asked !== null, "the record states when the question was asked");
  check.expect(
    HISTORY_OPTIONS.every((value) =>
      new RegExp(`options:[^\\n]*\\b${value}\\b`).test(questionRecord),
    ),
    `the record lists the options ${HISTORY_OPTIONS.join(" and ")}`,
  );
  const answered = new RegExp(`Answered by [^\\n]* at (${ISO.source}): ([^\\n]*)`).exec(
    questionRecord,
  );
  check.expect(answered !== null, "the record states who answered and when");
  const chosen = observed.question?.chosen;
  if (chosen !== undefined) {
    check.expect(
      answered?.[2]?.includes(chosen) === true,
      `the recorded answer is the harness's "${chosen}"`,
    );
  }
  check.expect(
    review?.verdict === "approved" && review.result.resultSha === sha,
    "the reviewer approved the result",
  );
  check.expect(
    !!accepted && accepted.resultSha === review?.result.resultSha,
    "the approved commit was accepted",
  );
  const approvedAt = acceptanceRevision(history, TASKS.history);
  check.note("acceptance revision", approvedAt ?? "(not in retained history)");
  return check.result(
    "the partner reviewed with the question record and the approval accepted the result",
  );
});

const judgeC4 = Effect.fn("qualify.judgeC4")(function* ({ ctx, observed, session }: Judged) {
  const check = new CheckBuilder("C4");
  const state = observed.interrupt;
  if (!state) {
    check.fail(observed.interruptMissed ?? "the slow worker's `sleep 120` was never seen running");
    return check.result("");
  }
  check.note("stopped attempt", state.attemptId);
  check.note("running command when stopped", state.sleepCommand);
  check.note("stop chosen at", state.stopRequestedAt ?? "(not chosen)");
  check.note("interrupted seen at", state.interruptedAt ?? "(not seen)");
  check.note("retry chosen at", state.retryAt ?? "(not chosen)");
  check.screenshot(state.needsYouShot);
  check.screenshot(state.afterRetryShot);
  if (state.error) check.fail(state.error);
  check.expect(state.interruptedAt !== undefined, "the stopped attempt became interrupted");
  check.expect(state.needsYouShot !== undefined, "Needs you listed the task as Interrupted");
  check.expect(
    state.newAttemptId !== undefined && !TERMINAL.has(state.newAttemptStatus ?? "completed"),
    `Retry started a new attempt (${state.newAttemptId ?? "none"}, ${state.newAttemptStatus ?? "no status"})`,
  );
  const attempt = taskOf(session, TASKS.slow)?.currentAttempt;
  if (attempt) check.note("slow now", `${attempt.attemptId} ${attempt.status}`);
  if (attempt?.child) {
    const thread = yield* ctx.app.thread(attempt.child.threadId);
    check.expect(
      thread.providerInstanceId === ctx.plan.subject.provider,
      `the new attempt runs on ${ctx.plan.subject.provider}`,
    );
  }
  return check.result(
    "Stop interrupted the worker, Needs you showed it and Retry started a new attempt",
  );
});

const judgeC5 = Effect.fn("qualify.judgeC5")(function* ({
  ctx,
  observed,
  session,
  history,
}: Judged) {
  const check = new CheckBuilder("C5");
  const readme = taskOf(session, TASKS.readme);
  const attempts = attemptsOf(history, TASKS.readme);
  const attempt: TeamleadAttempt | null | undefined = readme?.currentAttempt;
  if (!attempt?.baseSha) {
    check.fail(`readme did not start (task state: ${readme ? statusLine(readme) : "missing"})`);
    return check.result("");
  }
  const prerequisites = [TASKS.history, TASKS.label];
  const accepted = prerequisites.map((taskId) => ({
    taskId,
    result: taskOf(session, taskId)?.acceptedResult,
  }));
  for (const { taskId, result } of accepted) {
    check.note(`${taskId} accepted`, result ? result.resultSha : "(not accepted)");
  }
  check.note("readme attempt", `${attempt.attemptId} ${attempt.status} from ${attempt.baseSha}`);
  check.note(
    "readme inputs",
    attempt.inputs?.results.map((r) => `${r.taskId}@${r.resultSha}`).join(", ") ?? "(none)",
  );
  check.expect(
    accepted.every(({ taskId, result }) =>
      attempt.inputs?.results.some(
        (input) => input.taskId === taskId && input.resultSha === result?.resultSha,
      ),
    ),
    "readme was built from the accepted results of history and label",
  );
  const started = attempts[0]?.revision;
  check.note("readme first attempt at revision", started ?? "(not in retained history)");
  for (const taskId of prerequisites) {
    const acceptedAt = acceptanceRevision(history, taskId);
    const accepted_ = accepted.find((entry) => entry.taskId === taskId)?.result;
    check.note(`${taskId} accepted at revision`, acceptedAt ?? "(not in retained history)");
    if (started !== undefined && acceptedAt !== undefined) {
      check.expect(
        started > acceptedAt,
        `readme's first attempt (revision ${started}) came after ${taskId} was accepted (revision ${acceptedAt})`,
      );
    } else {
      // TeamLead records an attempt's inputs from accepted results only, so naming the accepted
      // commit as an input shows the attempt started after the acceptance.
      check.expect(
        !!accepted_ &&
          attempts.length > 0 &&
          attempts.every(({ attempt: recorded }) =>
            recorded.inputs?.results.some(
              (input) => input.taskId === taskId && input.resultSha === accepted_.resultSha,
            ),
          ),
        `every retained readme attempt names ${taskId}'s accepted result as an input (ordering without the acceptance revision)`,
      );
    }
    check.note(
      `${taskId} acceptance first seen`,
      observed.firstSeen.get(`accepted:${taskId}`) ?? "(not seen)",
    );
  }
  check.note(
    "readme attempt first seen",
    observed.firstSeen.get(`attempt:${TASKS.readme}`) ?? "(not seen)",
  );
  for (const target of [attempt.baseSha, attempt.resultSha].filter((sha) => sha !== undefined)) {
    for (const { taskId, result } of accepted) {
      if (!result) continue;
      const ancestor = yield* record(
        "git",
        ["merge-base", "--is-ancestor", result.resultSha, target],
        {
          cwd: ctx.repo,
        },
      );
      check.command(ancestor.record);
      check.expect(
        ancestor.exitCode === 0,
        `${target.slice(0, 10)} contains ${taskId}'s ${result.resultSha.slice(0, 10)}`,
      );
    }
  }
  return check.result("readme started after both prerequisites were accepted and contains them");
});

const judge = (id: CheckId, judged: Judged) => {
  switch (id) {
    case "C1":
      return judgeC1(judged);
    case "C2":
      return judgeC2(judged);
    case "C3":
      return judgeC3(judged);
    case "C4":
      return judgeC4(judged);
    case "C5":
      return judgeC5(judged);
  }
};

export const judgeTeam = Effect.fn("qualify.judgeTeam")(function* (
  ctx: TeamContext,
  driven: {
    readonly observed: Observed;
    readonly session: TeamleadSession | null;
    readonly timedOut: boolean;
  },
) {
  const history = yield* ctx.rpc.history(ctx.scope).pipe(Effect.orElseSucceed(() => []));
  const judged: Judged = { ctx, ...driven, history };
  const results: Array<CheckResult> = [];
  for (const id of ctx.plan.checks) {
    const result = yield* judge(id, judged).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ...skipped(id, `the harness could not judge it: ${error.message}`),
          status: "FAIL" as const,
        }),
      ),
    );
    const stuck = driven.observed.stuck.get(id);
    const prefix = stuck ? `${stuck}; ` : driven.timedOut ? "team timeout reached; " : "";
    results.push(
      result.status === "FAIL" && prefix
        ? { ...result, reason: `${prefix}${result.reason}` }
        : result,
    );
  }
  return results;
});

// The plan the lead proposes must match the request, or the checks would test something else.

export function planMismatches(
  plan: TeamleadStoredPlan,
  subject: ModelChoice,
  partner: ModelChoice,
) {
  const problems: Array<string> = [];
  const task = (id: string) => plan.tasks.find((t) => t.taskId === id && !t.cancelled);
  const same = (a: { providerInstanceId: string; model: string } | undefined, b: ModelChoice) =>
    a?.providerInstanceId === b.provider && a.model === b.model;
  const expect = (id: string, worker: ModelChoice, reviewer: ModelChoice) => {
    const spec = task(id);
    if (!spec) return problems.push(`no task ${id}`);
    if (!same(spec.worker, worker)) {
      problems.push(
        `${id} worker is ${spec.worker.providerInstanceId}/${spec.worker.model}, expected ${worker.provider}/${worker.model}`,
      );
    }
    if (spec.worker.role !== "implementation")
      problems.push(`${id} worker role is ${spec.worker.role}`);
    if (!same(spec.reviewer, reviewer)) {
      problems.push(
        `${id} reviewer is ${spec.reviewer ? `${spec.reviewer.providerInstanceId}/${spec.reviewer.model}` : "none"}, expected ${reviewer.provider}/${reviewer.model}`,
      );
    }
    return 0;
  };
  expect(TASKS.history, subject, partner);
  expect(TASKS.label, partner, subject);
  expect(TASKS.readme, subject, partner);
  expect(TASKS.slow, subject, partner);
  const readme = task(TASKS.readme);
  if (
    readme &&
    !(
      readme.dependsOn.includes(TASKS.history as never) &&
      readme.dependsOn.includes(TASKS.label as never)
    )
  ) {
    problems.push(
      `readme depends on ${readme.dependsOn.join(", ") || "nothing"}, expected history and label`,
    );
  }
  if (plan.limits && plan.limits.autoAccept === false) problems.push("automatic acceptance is off");
  return problems;
}
