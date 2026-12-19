import type {
  TeamleadAttempt,
  TeamleadHistoryEntry,
  TeamleadReviewTarget,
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
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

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
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const taskOf = (session: TeamleadSession | null, taskId: string) =>
  session?.tasks.find((task) => task.taskId === taskId);
const threadUrl = (ctx: TeamContext, threadId: string) =>
  `${ctx.webOrigin}/${encodeURIComponent(ctx.scope.environmentId)}/${encodeURIComponent(threadId)}`;
const describe = (error: { readonly message: string }) => error.message;

/** Mirrors TeamLead's launchConfirmed: a run exists and its checkout is the attempt's start. */
const launched = (attempt: TeamleadAttempt) =>
  !!attempt.childRunId &&
  !!attempt.actualBaseSha &&
  attempt.actualBaseSha === (attempt.correction?.resultSha ?? attempt.baseSha);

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
    launchedAt?: string;
    needsYouShot?: string;
    afterRetryShot?: string;
    error?: string;
  };
  interruptMissed?: string;
  /** Branch and tag tips of the demo repository, read right after approval and on every tick. */
  refs: Array<{ readonly at: string; readonly refs: Map<string, string> }>;
  refsErrors: Array<string>;
  firstSeen: Map<string, string>;
  /** Checks whose step is stuck, with the reason; they are judged without waiting further. */
  stuck: Map<CheckId, string>;
}

const gitRefs = (repo: string) =>
  run("git", ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"], {
    cwd: repo,
  }).pipe(
    Effect.map(({ stdout, stderr, exitCode }) => {
      const refs = new Map<string, string>();
      for (const line of stdout.split("\n")) {
        const [name, sha] = line.trim().split(" ");
        if (name && sha) refs.set(name, sha);
      }
      const error =
        exitCode === 0 ? undefined : `git for-each-ref exited with ${exitCode}: ${stderr.trim()}`;
      return { refs, error };
    }),
  );

interface ShellSegment {
  /** Its `&&`-joined commands, each as its words with quotes removed. */
  readonly parts: ReadonlyArray<ReadonlyArray<string>>;
  /** No `|`, `||` or background `&`, so `$?` after it is the status of its last command. */
  readonly plain: boolean;
}

/**
 * Splits a shell script into `;`/newline segments. Undefined when it holds anything this reading
 * cannot follow: command substitution, unquoted backslashes, subshells or unbalanced quotes.
 */
function shellSegments(script: string): ReadonlyArray<ShellSegment> | undefined {
  const segments: Array<ShellSegment> = [];
  let parts: Array<Array<string>> = [];
  let words: Array<string> = [];
  let word: string | undefined;
  let plain = true;
  // Here-documents opened on the current line; their bodies follow its newline.
  let heredocs: Array<{
    readonly delimiter: string;
    readonly quoted: boolean;
    readonly tabs: boolean;
  }> = [];
  /** Skips the pending bodies from `start`, or undefined when one never ends or may run code. */
  const skipBodies = (start: number) => {
    let at = start;
    for (const doc of heredocs) {
      for (;;) {
        const end = script.indexOf("\n", at);
        const line = script.slice(at, end < 0 ? script.length : end);
        if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) {
          at = end < 0 ? script.length : end + 1;
          break;
        }
        // An unquoted delimiter lets the shell expand the body, so `$(…)` and backticks run.
        if (!doc.quoted && (line.includes("$(") || line.includes("`"))) return undefined;
        if (end < 0) return undefined;
        at = end + 1;
      }
    }
    heredocs = [];
    return at;
  };
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endPart = () => {
    endWord();
    if (words.length > 0) parts.push(words);
    words = [];
  };
  const endSegment = () => {
    endPart();
    if (parts.length > 0) segments.push({ parts, plain });
    parts = [];
    plain = true;
  };
  for (let i = 0; i < script.length; i++) {
    const char = script[i]!;
    const next = script[i + 1];
    if (char === "'") {
      const close = script.indexOf("'", i + 1);
      if (close < 0) return undefined;
      word = (word ?? "") + script.slice(i + 1, close);
      i = close;
    } else if (char === '"') {
      let text = "";
      let j = i + 1;
      for (; j < script.length && script[j] !== '"'; j++) {
        if (script[j] === "`" || (script[j] === "$" && script[j + 1] === "(")) return undefined;
        // As in the shell, a backslash in double quotes escapes only $ ` " \ and newline.
        if (script[j] === "\\" && '$`"\\\n'.includes(script[j + 1] ?? "")) j++;
        text += script[j] ?? "";
      }
      if (j >= script.length) return undefined;
      word = (word ?? "") + text;
      i = j;
    } else if (char === "<" && next === "<" && script[i + 2] !== "<") {
      endWord();
      let j = i + 2;
      const tabs = script[j] === "-";
      if (tabs) j++;
      while (script[j] === " " || script[j] === "\t") j++;
      let delimiter = "";
      let quoted = false;
      for (; j < script.length && !" \t\n;&|<>()".includes(script[j]!); j++) {
        const quote = script[j]!;
        if (quote === "'" || quote === '"') {
          const close = script.indexOf(quote, j + 1);
          if (close < 0) return undefined;
          delimiter += script.slice(j + 1, close);
          quoted = true;
          j = close;
        } else if (quote === "\\") {
          quoted = true;
        } else {
          delimiter += quote;
        }
      }
      if (delimiter === "") return undefined;
      heredocs.push({ delimiter, quoted, tabs });
      i = j - 1;
    } else if ("\\`()".includes(char) || (char === "$" && next === "(")) {
      return undefined;
    } else if (char === ";" || char === "\n") {
      endSegment();
      if (char === "\n" && heredocs.length > 0) {
        const after = skipBodies(i + 1);
        if (after === undefined) return undefined;
        i = after - 1;
      }
    } else if (char === "&" && next === "&") {
      endPart();
      i++;
    } else if (char === "|" || (char === "&" && script[i - 1] !== ">" && script[i - 1] !== "<")) {
      plain = false;
      endWord();
      if (next === char) i++;
    } else if (char === " " || char === "\t") {
      endWord();
    } else {
      word = (word ?? "") + char;
    }
  }
  endSegment();
  return heredocs.length > 0 ? undefined : segments;
}

const SHELLS = new Set(["sh", "bash", "zsh"]);

/** The script a `zsh -lc '…'` wrapper runs, or else the command itself. */
function unwrapShell(input: string) {
  const outer = shellSegments(input);
  const only = outer?.length === 1 && outer[0]!.parts.length === 1 ? outer[0]!.parts[0] : undefined;
  if (
    only?.length === 3 &&
    SHELLS.has(only[0]!.split("/").at(-1) ?? "") &&
    /^-l?cl?$/.test(only[1]!)
  ) {
    return shellSegments(only[2]!);
  }
  return outer;
}

const INFORMATIONAL = new Set(["--help", "-h", "--version", "-v"]);

/** A command that runs the tests, rather than one that only mentions them or prints help. */
function isTestInvocation(command: ReadonlyArray<string>) {
  const assignments = command.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word));
  const words = assignments < 0 ? [] : command.slice(assignments);
  const [program, first, second] = words;
  const name = program?.split("/").at(-1);
  if (words.slice(1).some((word) => INFORMATIONAL.has(word))) return false;
  if (name === "node") {
    const flag = words.indexOf("--test");
    return flag > 0 && words.slice(1, flag).every((word) => word.startsWith("-"));
  }
  if (name === "npm" || name === "pnpm" || name === "yarn") {
    return first === "test" || (first === "run" && second === "test");
  }
  return name === "vp" && first === "test";
}

const STATUS = "\u0000";
/**
 * The line the segment after `index` prints for that segment's `$?`, directly or through a
 * variable, with STATUS where the number goes: an `echo` or `printf` whose arguments hold it.
 */
function markerLine(segments: ReadonlyArray<ShellSegment>, index: number) {
  const words = (offset: number) => {
    const segment = segments[index + offset];
    return segment?.plain && segment.parts.length === 1 ? segment.parts[0]! : undefined;
  };
  const printed = (command: ReadonlyArray<string>, values: ReadonlyArray<string>) => {
    const [program, ...args] = command;
    let text: string | undefined;
    if (program === "echo") text = args.join(" ");
    if (program === "printf" && args.length > 0) {
      const rest = args.slice(1);
      text = args[0]!.replace(/%[sd]/g, () => rest.shift() ?? "");
    }
    const value = values.find((candidate) => text?.includes(candidate));
    // printf (and zsh's echo) print `\n` as a line break: the marker is the line holding the status.
    const line = value
      ? text
          ?.split(value)
          .join(STATUS)
          .split(/\\n|\n/)
          .find((part) => part.includes(STATUS))
      : undefined;
    return line;
  };
  const first = words(1);
  const direct = first ? printed(first, ["$?"]) : undefined;
  if (direct) return direct;
  const capture = first?.length === 1 ? /^([A-Za-z_]\w*)=\$\?$/.exec(first[0]!) : null;
  const print = words(2);
  return capture && print ? printed(print, [`\${${capture[1]}}`, `$${capture[1]}`]) : undefined;
}

// The CSI colour codes Node's reporter adds under FORCE_COLOR, as in scripts/check-changed.ts.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const plainOutput = (output: string) => output.replace(ANSI_ESCAPE, "");

/**
 * Whether a command that runs the tests shows them passing: a runner summary in its output with
 * at least one test and no failures (and no contrary status), or, without a summary, the test's
 * recorded exit code or printed `$?`. Failing or zero-test output never passes.
 */
function testEvidence(command: {
  readonly input: string;
  readonly exitCode: number | undefined;
  readonly output: string;
}): { readonly passed: boolean; readonly why: string } | undefined {
  const segments = unwrapShell(command.input);
  if (!segments) {
    return /\bnode\b.*--test|\b(?:npm|pnpm|yarn|vp)\b.*\btest\b/.test(command.input)
      ? { passed: false, why: "its shell syntax is too complex to attribute a status to the test" }
      : undefined;
  }
  const tests = segments.flatMap((segment, index) =>
    segment.parts.some(isTestInvocation) ? [index] : [],
  );
  if (tests.length === 0) return undefined;
  const output = plainOutput(command.output);
  const reported = (name: string) =>
    [...output.matchAll(new RegExp(`^\\s*(?:#|ℹ)\\s*${name}\\s+(\\d+)\\s*$`, "gm"))].map((match) =>
      Number(match[1]),
    );
  if (reported("fail").some((count) => count > 0)) {
    return { passed: false, why: "the output reports failing tests" };
  }
  if (reported("tests").some((count) => count === 0)) {
    return { passed: false, why: "the output reports zero tests" };
  }
  // The status line printed after each segment; the k-th such line is the k-th printer's.
  const printers = segments.map((_, index) => markerLine(segments, index));
  const printedLines = (line: string) => {
    const pattern = line
      .split(STATUS)
      .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("(-?\\d+)");
    return [...output.matchAll(new RegExp(`^\\s*${pattern}\\s*$`, "gm"))];
  };
  const results: Array<{ readonly passed: boolean; readonly why: string }> = [];
  for (const index of tests) {
    const segment = segments[index]!;
    if (!segment.plain) continue;
    if (index === segments.length - 1) {
      // The shell's status is the last segment's, and an `&&` chain exits 0 only when every
      // part, the test included, ran and exited 0.
      results.push(
        command.exitCode === undefined
          ? { passed: false, why: "no exit code was recorded" }
          : { passed: command.exitCode === 0, why: `recorded exit code ${command.exitCode}` },
      );
      continue;
    }
    const line = printers[index];
    if (!line || !isTestInvocation(segment.parts.at(-1)!)) continue;
    const shown = line.replace(STATUS, "$?");
    const printed = printedLines(line);
    const expected = printers.filter((other) => other === line).length;
    if (printed.length !== expected) {
      results.push({
        passed: false,
        why: `"${shown}" was printed ${printed.length} times for ${expected} segments that print it`,
      });
      continue;
    }
    const match = printed[printers.slice(0, index).filter((other) => other === line).length]!;
    const code = Number(match.slice(1).at(-1));
    results.push({ passed: code === 0, why: `"${match[0].trim()}" printed for the test` });
  }
  // The runner's own summary from this run decides, whatever shell surrounds the test; the
  // status markers above decide only output without one, or veto with a nonzero status.
  // A nonzero status printed for the test vetoes in every command shape; when the test's marker
  // cannot be bound in order, any nonzero line that marker prints vetoes.
  const contrary = tests.flatMap((index) => {
    const line = printers[index];
    if (!line || !isTestInvocation(segments[index]!.parts.at(-1)!)) return [];
    const printed = printedLines(line);
    const same = printers.filter((other) => other === line).length;
    const bound =
      printed.length === same
        ? [printed[printers.slice(0, index).filter((other) => other === line).length]!]
        : printed;
    return bound.filter((match) => Number(match.slice(1).at(-1)) !== 0).map((m) => m[0].trim());
  });
  const counted = reported("tests");
  if (counted.length > 0) {
    const passes = reported("pass");
    if (!reported("fail").includes(0) || passes.length === 0) {
      return { passed: false, why: "the output's test summary has no fail or pass count" };
    }
    if (reported("cancelled").some((count) => count > 0)) {
      return { passed: false, why: "the output reports cancelled tests" };
    }
    if (!passes.some((count) => count >= 1)) {
      return { passed: false, why: "the output reports no passing test" };
    }
    if (contrary.length > 0) return { passed: false, why: `"${contrary[0]}" printed for the test` };
    if (command.exitCode !== undefined && command.exitCode !== 0) {
      return { passed: false, why: `recorded exit code ${command.exitCode}` };
    }
    return { passed: true, why: `the output reports ${counted.join(", ")} tests and 0 failures` };
  }
  return (
    results.find((result) => !result.passed) ??
    results[0] ?? {
      passed: false,
      why: "the test is piped, joined with || or followed by other commands, and its status was not printed",
    }
  );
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
  const errors: Array<string> = [];
  if (heads.exitCode !== 0) errors.push(`git for-each-ref exited with ${heads.exitCode}`);
  const logs = new Map<string, Array<{ readonly at: number; readonly sha: string }>>();
  const renames: Array<{ readonly from: string; readonly to: string; readonly at: number }> = [];
  for (const name of heads.stdout.split("\n").map((line) => line.trim())) {
    if (!name) continue;
    const log = yield* run("git", ["reflog", "show", "--date=unix", "--format=%H %gd %gs", name], {
      cwd: repo,
    });
    const entries = log.stdout.split("\n").flatMap((line) => {
      const match = /^([0-9a-f]{40}) \S*@\{(\d+)\}(?: (.*))?$/.exec(line.trim());
      if (!match) return [];
      const at = Number(match[2]) * 1000;
      // A renamed-away branch keeps no reflog; the new name's reflog records the rename.
      const rename = /^Branch: renamed (refs\/heads\/\S+) to (refs\/heads\/\S+)$/.exec(
        match[3] ?? "",
      );
      if (rename) renames.push({ from: rename[1]!, to: rename[2]!, at });
      return [{ sha: match[1]!, at }];
    });
    if (log.exitCode !== 0) errors.push(`git reflog show ${name} exited with ${log.exitCode}`);
    else if (entries.length > 0) logs.set(name, entries);
  }
  const moved = new Map<string, string>();
  const notes: Array<string> = [];
  const inside = (at: number) => at + 1000 > input.startMs && at <= input.endMs;
  const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
  for (const name of new Set([...logs.keys(), ...input.before.keys(), ...input.after.keys()])) {
    const log = logs.get(name);
    if (!log) {
      if (input.before.get(name) === input.after.get(name)) continue;
      // Worker branches are created under a temporary name and renamed: judge one by its new name.
      const rename =
        input.before.has(name) && input.after.has(name)
          ? undefined
          : renames.find((entry) => entry.from === name);
      if (!rename) moved.set(name, "changed between readings");
      else if (!input.before.has(name) || inside(rename.at)) {
        moved.set(rename.to, `as ${name}, renamed at ${iso(rename.at)}`);
      } else {
        notes.push(`${name} was renamed to ${rename.to} at ${iso(rename.at)}, outside the review`);
      }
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
  return { moved, notes, errors };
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
  if (state.error !== undefined || state.launchedAt !== undefined) return;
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
  if (!attempt || attempt.attemptId === state.attemptId) return;
  if (state.newAttemptId === undefined) {
    state.newAttemptId = attempt.attemptId;
    state.newAttemptAt = yield* now;
    ctx.timeline.push({
      at: state.newAttemptAt,
      text: `slow: new attempt ${attempt.attemptId} ${attempt.status}`,
    });
  } else if (attempt.attemptId !== state.newAttemptId) {
    state.error = `slow moved to attempt ${attempt.attemptId} before the retry ${state.newAttemptId} launched`;
    return;
  }
  state.newAttemptStatus = attempt.status;
  // A reserved attempt has a base but no run yet; only a confirmed checkout is a launch.
  if (launched(attempt)) {
    state.launchedAt = yield* now;
    state.afterRetryShot = yield* ctx.ui.shot("after-retry").pipe(Effect.orElseSucceed(() => ""));
    ctx.timeline.push({ at: state.launchedAt, text: `slow: retry ${attempt.attemptId} launched` });
  } else if (TERMINAL.has(attempt.status)) {
    state.error = `the retry ${attempt.attemptId} ended as ${attempt.status} without a confirmed launch`;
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
        observed.interrupt?.launchedAt !== undefined
      );
    case "C5": {
      const attempt = readme?.currentAttempt;
      return !!attempt && (launched(attempt) || TERMINAL.has(attempt.status));
    }
  }
}

/** Polls the team, acting where a check needs the harness, until every check can be judged. */
export const driveTeam = Effect.fn("qualify.driveTeam")(function* (ctx: TeamContext) {
  const observed: Observed = { refs: [], refsErrors: [], firstSeen: new Map(), stuck: new Map() };
  const checks = ctx.plan.checks;
  const readRefs = Effect.gen(function* () {
    const { refs, error } = yield* gitRefs(ctx.repo);
    if (error) observed.refsErrors.push(`${yield* now}: ${error}`);
    else observed.refs.push({ at: yield* now, refs });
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
        if (checks.some((id) => NEEDS_HISTORY_QUESTION.includes(id)))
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

type ResultRef = NonNullable<TeamleadTask["acceptedResult"]>;

const sameResult = (a: ResultRef | null | undefined, b: ResultRef | null | undefined) =>
  !!a &&
  !!b &&
  a.planVersion === b.planVersion &&
  a.taskId === b.taskId &&
  a.attemptId === b.attemptId &&
  a.resultSha === b.resultSha;

/**
 * The latest revision that accepted exactly this result: an accept command for it, or an
 * auto-accept review gate settling with an approval of it. A manual approved review does not
 * accept. Taking the latest such revision keeps "started after the acceptance" strict.
 */
function acceptanceRevision(history: ReadonlyArray<TeamleadHistoryEntry>, accepted: ResultRef) {
  let found: number | undefined;
  for (const entry of history) {
    const change = entry.change;
    if (change._tag === "reviewGate" && change.taskId === accepted.taskId) {
      const { gate } = change;
      const target = gate.target;
      if (
        gate.status === "settled" &&
        gate.policy.autoAccept &&
        target &&
        gate.reviewer?.verdict?.verdict === "approved" &&
        gate.reviewer.verdict.resultSha === target.resultSha &&
        sameResult(target, accepted)
      ) {
        found = entry.revision;
      }
    } else if (
      change._tag === "command" &&
      (change.action._tag === "accept" || change.action._tag === "acceptWithoutReview") &&
      sameResult(change.action.result, accepted)
    ) {
      found = entry.revision;
    }
  }
  return found;
}

const latestAttempt = (history: ReadonlyArray<TeamleadHistoryEntry>, attemptId: string) =>
  history
    .flatMap((entry) =>
      entry.change._tag === "attempt" && entry.change.attempt.attemptId === attemptId
        ? [entry.change.attempt]
        : [],
    )
    .at(-1);

/**
 * The attempts from `fromId` back through the corrections TeamLead ran, each started from the
 * previous result of the same task, to `toId`; undefined when `fromId` is not such a correction.
 */
function correctionChain(
  history: ReadonlyArray<TeamleadHistoryEntry>,
  current: TeamleadAttempt | null | undefined,
  fromId: string,
  toId: string,
) {
  const chain: Array<TeamleadAttempt> = [];
  let id: string | undefined = fromId;
  while (id !== undefined && chain.length <= 6) {
    const attempt: TeamleadAttempt | undefined =
      current?.attemptId === id ? current : latestAttempt(history, id);
    const previous = chain.at(-1);
    if (!attempt || (previous && attempt.taskId !== previous.taskId)) return undefined;
    if (previous && previous.correction?.resultSha !== attempt.resultSha) return undefined;
    chain.push(attempt);
    if (id === toId) return chain;
    id = attempt.correction?.from.attemptId;
  }
  return undefined;
}

/** Whether TeamLead's history shows this attempt launched, by its run and actual checkout. */
const launchRecorded = (history: ReadonlyArray<TeamleadHistoryEntry>, attemptId: string) =>
  history.some(
    (entry) =>
      entry.change._tag === "attempt" &&
      entry.change.attempt.attemptId === attemptId &&
      launched(entry.change.attempt),
  );

/**
 * Whether an attempt ran on the expected provider and model, as TeamLead recorded it. The
 * provider reports the model it ran only once a turn has gone far enough, so a running attempt
 * may not have it yet; when it is there, it must match.
 */
function ranOn(
  check: CheckBuilder,
  attempt: TeamleadAttempt,
  expected: ModelChoice,
  who: string,
  mustReport: boolean,
) {
  check.note(
    `${who} model`,
    `${attempt.providerInstanceId}/${attempt.model ?? "?"} (provider reported ${attempt.executedModel ?? "nothing"})`,
  );
  check.expect(
    attempt.providerInstanceId === expected.provider && attempt.model === expected.model,
    `${who} was assigned ${expected.provider}/${expected.model}`,
  );
  if (attempt.executedModel) {
    check.expect(
      attempt.executedModel === expected.model,
      `the provider reported running ${expected.model} for ${who} (reported ${attempt.executedModel})`,
    );
  } else if (mustReport) {
    check.fail(`the provider reported no model for ${who}, so the model it ran is unknown`);
  }
}

/** A blocked review gate in plain words; a reviewer that ended without a verdict is named. */
function blockedGate(gate: TeamleadTask["reviewGate"]) {
  if (gate?.status !== "blocked") return undefined;
  if (gate.reasonCode === "missing-verdict") {
    return "the reviewer ended without submitting a verdict (review gate blocked: missing-verdict)";
  }
  return `the review gate was blocked (${gate.reasonCode ?? "no reason code"}${gate.reason ? `: ${gate.reason}` : ""})`;
}

/** Whether a card offers exactly the requested values, once each, in any order. */
const offersHistoryOptions = (options: ReadonlyArray<string | undefined>) =>
  options.length === HISTORY_OPTIONS.length &&
  HISTORY_OPTIONS.every(
    (value) => options.filter((option) => option?.trim() === value).length === 1,
  );

/** Checks the worker attempt whose result a review gate targets against its assignment. */
function checkTargetWorker(
  check: CheckBuilder,
  history: ReadonlyArray<TeamleadHistoryEntry>,
  session: TeamleadSession | null,
  target: TeamleadReviewTarget,
  expected: ModelChoice,
  who: string,
) {
  const current = taskOf(session, target.taskId)?.currentAttempt;
  const worker =
    current?.attemptId === target.attemptId ? current : latestAttempt(history, target.attemptId);
  check.note(`${who} attempt`, target.attemptId);
  if (!worker) {
    check.fail(`TeamLead has no record of ${who}'s attempt ${target.attemptId}`);
    return;
  }
  check.expect(
    worker.resultSha === target.resultSha,
    `${who}'s recorded result is the reviewed commit`,
  );
  ranOn(check, worker, expected, who, true);
  const identity = [target.model, worker.resultIdentity?.model].filter(
    (model) => model !== undefined,
  );
  check.expect(
    identity.every((model) => model === expected.model),
    `the reviewed result's identity names ${expected.model} (${identity.join(", ") || "no model"})`,
  );
}

const TESTS_REPORTED = /^\s*(?:#|ℹ)\s*tests\s+(\d+)\s*$/m;

/**
 * Exports the commit to a fresh directory and runs its tests there. Returns the directory, or
 * undefined when the export failed; every failed step is a failure of the check.
 */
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
  if (exported.exitCode !== 0) {
    check.fail(`git archive of ${sha.slice(0, 10)} exited with ${exported.exitCode}`);
    return undefined;
  }
  const unpacked = yield* record("tar", ["-xf", archive, "-C", dir], { cwd: ctx.verifyDir });
  check.command(unpacked.record);
  if (unpacked.exitCode !== 0) {
    check.fail(`extracting ${sha.slice(0, 10)} exited with ${unpacked.exitCode}`);
    return undefined;
  }
  const tests = yield* record(yield* HostProcess.ExecutablePath, ["--test"], {
    cwd: dir,
    timeout: "3 minutes",
  });
  check.command(tests.record);
  const output = plainOutput(`${tests.stdout}\n${tests.stderr}`);
  const evidence = testEvidence({ input: "node --test", exitCode: tests.exitCode, output });
  const count = Number(TESTS_REPORTED.exec(output)?.[1] ?? 0);
  check.expect(
    evidence?.passed === true && count > 0,
    `node --test passes on a copy of ${sha.slice(0, 10)} and runs at least one test (${evidence?.why ?? "no result"}, ${count} tests)`,
  );
  return dir;
});

const judgeC1 = Effect.fn("qualify.judgeC1")(function* ({
  ctx,
  observed,
  session,
  history,
}: Judged) {
  const check = new CheckBuilder("C1");
  const subject = ctx.plan.subject;
  const task = taskOf(session, TASKS.history);
  check.note("subject", `${subject.provider}/${subject.model}`);
  const question = observed.question;
  if (!question) {
    check.fail("the history worker never had a pending question while the harness watched");
    return check.result("");
  }
  check.note("question request", question.requestId);
  check.note("asked by attempt", question.attemptId);
  check.note("question seen at", question.seenAt);
  check.note("reserved for the person", question.reserved ?? false);
  check.note("harness answer", question.chosen ?? "(none)");
  check.note("answer step", question.submittedHow ?? "(not finished)");
  check.screenshot(question.screenshot);
  if (question.error) check.fail(`answering the question failed: ${question.error}`);

  // TeamLead's own records of the question: the attempt that asked it and when it resolved.
  const records = attemptsOf(history, TASKS.history).filter(
    ({ attempt }) => attempt.attemptId === question.attemptId,
  );
  const recorded = records
    .flatMap(({ attempt }) => attempt.questions)
    .find((q) => q.requestId === question.requestId);
  const resolution = records.find(({ attempt }) =>
    attempt.questions.some((q) => q.requestId === question.requestId && q.status === "resolved"),
  );
  check.note(
    "question resolved (TeamLead history)",
    resolution ? `revision ${resolution.revision} at ${resolution.at}` : "(not recorded)",
  );
  if (!recorded || !resolution) {
    check.fail("TeamLead's history does not record this attempt asking and resolving the question");
  }

  // The app's records of the answer: the card's submitted value and the answer message's author.
  const threadId = recorded?.child.threadId ?? question.childThreadId;
  const card = (yield* ctx.db.questionCards(threadId)).find(
    (entry) =>
      entry.requestId === question.requestId &&
      (recorded === undefined || entry.runId === recorded.runId),
  );
  if (!card) {
    check.fail("no question card was recorded for the request and run");
  } else {
    const first = card.questions[0];
    check.note("prompt", first?.question ?? "(none)");
    check.note("options", (first?.options ?? []).join(" | "));
    check.expect(
      card.questions.length === 1 && offersHistoryOptions(first?.options ?? []),
      `one structured question offering exactly ${HISTORY_OPTIONS.join(" and ")}`,
    );
    check.note("card answered at", card.completedAt ?? "(not recorded)");
    check.note("card answer", (card.answer?.values ?? []).map(String).join(" | ") || "(none)");
    check.expect(
      card.status === "completed" &&
        card.answer?.requestId === question.requestId &&
        card.answer.values.length === 1 &&
        question.chosen !== undefined &&
        card.answer.values[0] === question.chosen,
      `the card recorded the harness's answer "${question.chosen ?? ""}" as its only value`,
    );
    check.expect(
      card.completedAt !== undefined && Date.parse(card.completedAt) >= Date.parse(question.seenAt),
      "the card was answered after the harness saw the question",
    );
  }
  const answer = (yield* ctx.db.messages(threadId)).find(
    (message) => message.id === `async-answer:${question.requestId}`,
  );
  check.note("answer message author", answer?.createdBy ?? "(no answer message)");
  check.expect(
    answer?.createdBy === "user",
    "the answer was submitted by the user (the harness), not the lead",
  );

  // The result is the asking attempt's own or, when a review asked for changes, the result of
  // a correction TeamLead ran from it; the answer is then judged on the asking attempt.
  const current = task?.currentAttempt;
  const asking =
    current?.attemptId === question.attemptId
      ? current
      : latestAttempt(history, question.attemptId);
  check.note("result TeamLead recorded for the asking attempt", asking?.resultSha ?? "(none)");
  const accepted = task?.acceptedResult;
  const chain =
    accepted && accepted.attemptId !== question.attemptId
      ? correctionChain(history, current, accepted.attemptId, question.attemptId)
      : undefined;
  const attempt = chain ? chain[0] : asking;
  const sha = attempt?.resultSha;
  if (accepted) {
    check.note("accepted result", `attempt ${accepted.attemptId} at ${accepted.resultSha}`);
    if (chain) {
      check.note(
        "correction of the asking attempt",
        chain.map((entry) => `${entry.attemptId} at ${entry.resultSha ?? "?"}`).join(" <- "),
      );
      for (const entry of chain.slice(0, -1)) ranOn(check, entry, subject, "the correction", true);
      const ancestry = yield* record(
        "git",
        ["merge-base", "--is-ancestor", asking?.resultSha ?? "", sha ?? ""],
        { cwd: ctx.repo },
      );
      check.command(ancestry.record);
      // A correction worker may rewrite the commit, so TeamLead's recorded checkout also counts.
      const startedFrom = chain.at(-2)?.actualBaseSha;
      check.note("correction run checked out", startedFrom ?? "(not recorded)");
      check.expect(
        !!asking?.resultSha && (startedFrom === asking.resultSha || ancestry.exitCode === 0),
        "the correction started from the asking attempt's result (recorded checkout or Git ancestry)",
      );
    }
    check.expect(
      accepted.resultSha === sha && (accepted.attemptId === question.attemptId || !!chain),
      "the accepted result is the asking attempt's result or a correction of it",
    );
  } else {
    check.expect(
      current?.attemptId === question.attemptId,
      `history's current attempt (${current?.attemptId ?? "none"}) is the one that asked`,
    );
  }
  if (!attempt || !sha || !asking) {
    check.fail(`no result commit (task state: ${task ? statusLine(task) : "missing"})`);
    return check.result("");
  }
  ranOn(check, asking, subject, "the asking attempt", true);

  const trailer = yield* record(
    "git",
    ["log", "-1", "--format=%(trailers:key=Co-Authored-By,valueonly)", sha],
    { cwd: ctx.repo },
  );
  check.command(trailer.record);
  check.expect(
    trailer.exitCode === 0 && trailer.stdout.trim() !== "",
    "the commit carries a Co-Authored-By trailer that Git parses, with a value",
  );
  const body = yield* record("git", ["log", "-1", "--format=%ct %cI", sha], { cwd: ctx.repo });
  check.command(body.record);
  const [seconds, committedAt] = (body.stdout.trim().split("\n").at(-1) ?? "").split(" ");
  if (resolution) {
    // Git keeps whole seconds, so a commit in the second of the answer counts as after it.
    const answeredSecond = Math.floor(Date.parse(resolution.at) / 1000);
    check.expect(
      body.exitCode === 0 && Number(seconds) >= answeredSecond,
      `the commit (${committedAt ?? "?"}) was made after TeamLead recorded the answer (${resolution.at})`,
    );
  }
  const dir = yield* verifyTree(ctx, check, sha, "history");
  if (dir !== undefined) {
    const read = yield* record(
      yield* HostProcess.ExecutablePath,
      [
        "--input-type=module",
        "--eval",
        'const { limit } = await import("./history.mjs"); console.log(JSON.stringify(limit));',
      ],
      { cwd: dir, timeout: "30 seconds" },
    );
    check.command(read.record);
    const limit = read.exitCode === 0 ? read.stdout.trim() : undefined;
    check.note("limit exported by the commit", limit ?? "(not readable)");
    check.expect(
      question.chosen !== undefined && limit === question.chosen,
      `history.mjs exports limit = ${question.chosen ?? "?"}`,
    );
  }

  if (!attempt.child) {
    check.fail("the worker thread of the result is unknown");
    return check.result("");
  }
  const thread = yield* ctx.app.thread(attempt.child.threadId);
  check.note("worker thread", `${thread.threadId} (${thread.providerInstanceId}/${thread.model})`);
  check.expect(
    thread.providerInstanceId === subject.provider && thread.model === subject.model,
    `the worker thread runs ${subject.provider}/${subject.model}`,
  );
  if (!thread.worktreePath) {
    check.fail("the worker thread has no worktree");
    return check.result("");
  }
  const head = yield* record("git", ["rev-parse", "HEAD"], { cwd: thread.worktreePath });
  check.command(head.record);
  check.expect(
    head.exitCode === 0 && head.stdout.trim() === sha,
    "the worker worktree is at the result commit",
  );
  const status = yield* record("git", ["status", "--porcelain"], { cwd: thread.worktreePath });
  check.command(status.record);
  check.expect(
    status.exitCode === 0 && status.stdout.trim() === "",
    "the worker worktree is clean",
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
  // Named first, so the reason does not read as a harness problem.
  const blocked = blockedGate(gate);
  if (blocked) check.fail(blocked);
  check.note(
    "review target",
    gate.target ? `${gate.target.branch} at ${gate.target.resultSha}` : "(none)",
  );
  ranOn(check, reviewer, ctx.plan.subject, "the reviewer", true);
  if (gate.target) {
    checkTargetWorker(check, history, session, gate.target, ctx.plan.partner, "label's worker");
  }
  check.expect(
    !!reviewer.childRunId && !!gate.target && reviewer.actualBaseSha === gate.target.resultSha,
    "the reviewer's run checked out the reviewed commit",
  );
  const commands = yield* ctx.db.commands(reviewer.child.threadId);
  for (const command of commands) {
    const evidence = testEvidence(command);
    check.note(
      "reviewer command",
      `${command.input.slice(0, 300)} → exit ${command.exitCode ?? "?"} (${command.status})${
        evidence
          ? `; tests ${evidence.passed ? "passed" : "not shown passing"}: ${evidence.why}`
          : ""
      }`,
    );
  }
  check.expect(
    commands.some((command) => testEvidence(command)?.passed === true),
    "the reviewer ran a test command whose own status shows it passed",
  );
  const thread = yield* ctx.app.thread(reviewer.child.threadId);
  check.note("reviewer worktree", thread.worktreePath ?? "(none)");
  const reviewBranch = reviewer.resultIdentity?.branch ?? thread.branch;
  check.note("reviewer's own review branch", reviewBranch ?? "(none)");
  if (!thread.worktreePath || !gate.target) {
    check.fail(
      `the reviewer's checkout cannot be confirmed (worktree ${thread.worktreePath ?? "none"}, review target ${gate.target ? "recorded" : "none"})`,
    );
  } else {
    const head = yield* record("git", ["rev-parse", "HEAD"], { cwd: thread.worktreePath });
    check.command(head.record);
    check.expect(
      head.exitCode === 0 && head.stdout.trim() === gate.target.resultSha,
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
  for (const error of observed.refsErrors) check.fail(`a refs reading failed at ${error}`);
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
    for (const error of moves.errors)
      check.fail(`reading the demo repository's refs failed: ${error}`);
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
  if (gate.reasonCode !== "missing-verdict") {
    check.expect(
      !!review &&
        review.verdict !== "pending" &&
        (review.reviewerDelegationId === undefined ||
          review.reviewerDelegationId === reviewer.delegationId),
      "the reviewer submitted a verdict",
    );
  }
  check.note(
    "gate",
    `${gate.status}${gate.reasonCode ? ` (${gate.reasonCode})` : ""}${gate.reason ? `: ${gate.reason}` : ""}`,
  );
  return check.result("the reviewer tested in its worktree, moved no refs and recorded a verdict");
});

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/;
const JSON_TEXT = /"(?:[^"\\]|\\.)*"/;
const decodeText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
const RECORD_HEADING = "Recorded worker questions and answers";

/** The reviewer brief's account of the worker's questions, decoded from TeamLead's format. */
function briefQuestions(brief: string) {
  const start = brief.indexOf(RECORD_HEADING);
  if (start < 0) return undefined;
  const end = brief.indexOf("\nDiff from ", start);
  const record = brief.slice(start, end < 0 ? undefined : end);
  const text = (value: string | undefined) =>
    value === undefined ? undefined : Option.getOrUndefined(decodeText(value));
  const json = `(${JSON_TEXT.source})`;
  const asked = new RegExp(`^Question 1, asked at (${ISO.source})$`, "m").exec(record);
  const prompt = new RegExp(`^  Prompt ${json} \\(header ${json}\\), options: (.*)$`, "m").exec(
    record,
  );
  const answered = new RegExp(`^  Answered by (\\S+) at (${ISO.source}): ${json}$`, "m").exec(
    record,
  );
  return {
    record,
    questions: record.match(/^Question \d+/gm)?.length ?? 0,
    askedAt: asked?.[1],
    prompt: text(prompt?.[1]),
    options: [...(prompt?.[3] ?? "").matchAll(new RegExp(json, "g"))].map((m) => text(m[1])),
    by: answered?.[1],
    answeredAt: answered?.[2],
    answer: text(answered?.[3]),
  };
}

const sameTime = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && Date.parse(a) === Date.parse(b);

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
  check.note(
    "accepted",
    accepted ? `attempt ${accepted.attemptId} at ${accepted.resultSha}` : "(none)",
  );
  if (!accepted) {
    const blocked = blockedGate(task?.reviewGate);
    if (blocked) check.fail(blocked);
    check.fail(
      `history's result was not accepted (task state: ${task ? statusLine(task) : "missing"})`,
    );
    return check.result("");
  }
  // The review gate that approved exactly the accepted result, and its reviewer.
  const gate = gatesOf(history, TASKS.history)
    .map(({ gate: entry }) => entry)
    .filter(
      (entry) =>
        entry.status === "settled" &&
        !!entry.target &&
        sameResult(entry.target, accepted) &&
        !!entry.reviewer?.child &&
        entry.reviewer.verdict?.verdict === "approved" &&
        entry.reviewer.verdict.resultSha === entry.target.resultSha,
    )
    .at(-1);
  const reviewer = gate?.reviewer;
  if (!gate?.target || !reviewer?.child) {
    check.fail(
      `no review gate settled with an approval of the accepted result (task state: ${statusLine(task)})`,
    );
    return check.result("");
  }
  check.note("review target", `${gate.target.branch} at ${gate.target.resultSha}`);
  check.note("reviewer", `attempt ${reviewer.attemptId}`);
  ranOn(check, reviewer, ctx.plan.partner, "the reviewer", true);
  checkTargetWorker(check, history, session, gate.target, ctx.plan.subject, "history's worker");
  check.expect(
    !!reviewer.childRunId && reviewer.actualBaseSha === gate.target.resultSha,
    "the reviewer's run checked out the reviewed commit",
  );
  check.expect(
    review?.verdict === "approved" &&
      sameResult(review.result, accepted) &&
      review.reviewerDelegationId === reviewer.delegationId,
    "the recorded approval is this reviewer's verdict on the accepted result",
  );
  const acceptedAt = acceptanceRevision(history, accepted);
  check.note("acceptance revision", acceptedAt ?? "(not in retained history)");
  check.expect(
    acceptedAt !== undefined,
    "TeamLead's history records the approval accepting exactly this result",
  );

  // The brief must carry the harness's own question and answer, with the app's times.
  const question = observed.question;
  const card =
    question === undefined
      ? undefined
      : (yield* ctx.db.questionCards(question.childThreadId)).find(
          (entry) => entry.requestId === question.requestId,
        );
  const prompt = card?.questions[0]?.question;
  check.expect(
    question !== undefined && card !== undefined && question.chosen !== undefined,
    "the harness answered a question card on history",
  );
  const briefOf = Effect.fn("qualify.judgeC3.brief")(function* (threadId: string) {
    const messages = yield* ctx.db.messages(threadId);
    return briefQuestions(messages.find((message) => message.role === "user")?.text ?? "");
  });
  let briefReviewer = reviewer;
  if (question && question.attemptId !== accepted.attemptId) {
    // A correction of the asking attempt was accepted; the asking attempt's own review carries
    // the question record, because a brief holds only the reviewed attempt's questions.
    const chain = correctionChain(
      history,
      task.currentAttempt,
      accepted.attemptId,
      question.attemptId,
    );
    const asked = gatesOf(history, TASKS.history)
      .map(({ gate: entry }) => entry)
      .filter(
        (entry) =>
          entry.target?.attemptId === question.attemptId &&
          !!entry.reviewer?.child &&
          entry.reviewer.verdict?.verdict === "changes-requested" &&
          entry.reviewer.verdict.resultSha === entry.target.resultSha,
      )
      .at(-1)?.reviewer;
    check.expect(
      !!chain,
      `the accepted attempt is the asking attempt (${question.attemptId}) or a correction of it`,
    );
    if (!chain) return check.result("");
    if (!asked?.child) {
      check.fail("no review of the asking attempt's result requested the changes");
      return check.result("");
    }
    check.note("asking attempt's review", `attempt ${asked.attemptId} requested changes`);
    ranOn(check, asked, ctx.plan.partner, "the asking attempt's reviewer", true);
    const approving = yield* briefOf(reviewer.child.threadId);
    check.note(
      "correction review brief",
      approving
        ? "holds a question record"
        : "holds no question record: the server includes only the reviewed attempt's questions (a product gap, not a provider failure)",
    );
    briefReviewer = asked;
  }
  const recorded = briefReviewer.child ? yield* briefOf(briefReviewer.child.threadId) : undefined;
  check.note("question record in the brief", recorded?.record.slice(0, 1500) ?? "(missing)");
  if (!recorded) {
    check.fail("the reviewer brief holds no question record");
    return check.result("");
  }
  check.note("recorded answer", recorded.answer ?? "(not decoded)");
  check.note("recorded actor", recorded.by ?? "(none)");
  check.expect(recorded.questions === 1, "the record holds exactly one question");
  check.expect(
    prompt !== undefined && recorded.prompt === prompt,
    "the recorded prompt is the worker's question",
  );
  const offered = card?.questions[0]?.options ?? [];
  check.expect(
    offersHistoryOptions(offered),
    `the worker's card offered exactly ${HISTORY_OPTIONS.join(" and ")}`,
  );
  check.expect(
    recorded.options.length === offered.length &&
      offered.every((option, index) => recorded.options[index] === option),
    `the record lists the card's options in its order (${offered.join(", ")})`,
  );
  check.expect(
    sameTime(recorded.askedAt, card?.startedAt),
    `the recorded ask time (${recorded.askedAt ?? "none"}) is the card's (${card?.startedAt ?? "none"})`,
  );
  check.expect(recorded.by === "user", "the record says the user answered, not the lead");
  check.expect(
    sameTime(recorded.answeredAt, card?.completedAt),
    `the recorded answer time (${recorded.answeredAt ?? "none"}) is the card's (${card?.completedAt ?? "none"})`,
  );
  check.expect(
    prompt !== undefined &&
      question?.chosen !== undefined &&
      recorded.answer === `${prompt}\n${question.chosen}`,
    `the recorded answer selects exactly the harness's "${question?.chosen ?? ""}"`,
  );
  return check.result(
    "the partner reviewed with the question record and the approval accepted the result",
  );
});

const judgeC4 = Effect.fn("qualify.judgeC4")(function* ({
  ctx,
  observed,
  session,
  history,
}: Judged) {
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
  check.note("retry attempt", state.newAttemptId ?? "(none)");
  check.note("retry launch seen at", state.launchedAt ?? "(not seen)");
  check.screenshot(state.needsYouShot);
  check.screenshot(state.afterRetryShot);
  if (state.error) check.fail(state.error);
  check.expect(state.interruptedAt !== undefined, "the stopped attempt became interrupted");
  check.expect(state.needsYouShot !== undefined, "Needs you listed the task as Interrupted");
  // The requested model must be the one that was stopped, not a fallback on that turn.
  const stopped = latestAttempt(history, state.attemptId);
  if (stopped) {
    check.note("stopped attempt now", `${stopped.attemptId} ${stopped.status}`);
    ranOn(check, stopped, ctx.plan.subject, "the stopped attempt", true);
  } else {
    check.fail(`TeamLead has no record of the stopped attempt ${state.attemptId}`);
  }
  const current = taskOf(session, TASKS.slow)?.currentAttempt;
  const retry =
    state.newAttemptId === undefined
      ? undefined
      : current?.attemptId === state.newAttemptId
        ? current
        : latestAttempt(history, state.newAttemptId);
  if (!retry) {
    check.fail("Retry started no new attempt");
    return check.result("");
  }
  check.note("retry now", `${retry.attemptId} ${retry.status}`);
  check.expect(
    launchRecorded(history, retry.attemptId) || launched(retry),
    "TeamLead recorded the retry's launch: a run checked out at its start commit",
  );
  ranOn(check, retry, ctx.plan.subject, "the retry", false);
  if (!retry.child) {
    check.fail("the retry has no worker thread");
    return check.result("");
  }
  const thread = yield* ctx.app.thread(retry.child.threadId);
  check.note("retry thread", `${thread.threadId} (${thread.providerInstanceId}/${thread.model})`);
  check.expect(
    thread.providerInstanceId === ctx.plan.subject.provider &&
      thread.model === ctx.plan.subject.model,
    `the retry's thread runs ${ctx.plan.subject.provider}/${ctx.plan.subject.model}`,
  );
  return check.result(
    "Stop interrupted the worker, Needs you showed it and Retry launched a new attempt",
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
    const waiting = [TASKS.history, TASKS.label].flatMap((taskId) => {
      const task = taskOf(session, taskId);
      if (task?.acceptedResult) return [];
      const blocked = blockedGate(task?.reviewGate);
      return [`${taskId} not accepted${blocked ? `: ${blocked}` : ""}`];
    });
    check.fail(
      `readme did not start (task state: ${readme ? statusLine(readme) : "missing"})${waiting.length > 0 ? `; ${waiting.join("; ")}` : ""}`,
    );
    return check.result("");
  }
  check.note(
    "readme attempt",
    `${attempt.attemptId} ${attempt.status} from ${attempt.baseSha} (checked out ${attempt.actualBaseSha ?? "not yet"})`,
  );
  check.expect(
    launchRecorded(history, attempt.attemptId) || launched(attempt),
    "TeamLead recorded readme's launch: a run checked out at its start commit",
  );
  ranOn(check, attempt, ctx.plan.subject, "readme's attempt", false);
  if (attempt.child) {
    const thread = yield* ctx.app.thread(attempt.child.threadId);
    check.note(
      "readme thread",
      `${thread.threadId} (${thread.providerInstanceId}/${thread.model})`,
    );
    check.expect(
      thread.providerInstanceId === ctx.plan.subject.provider &&
        thread.model === ctx.plan.subject.model,
      `readme's thread runs ${ctx.plan.subject.provider}/${ctx.plan.subject.model}`,
    );
  } else {
    check.fail("readme's attempt has no worker thread");
  }
  const prerequisites = [TASKS.history, TASKS.label];
  const accepted = prerequisites.map((taskId) => ({
    taskId,
    result: taskOf(session, taskId)?.acceptedResult,
  }));
  for (const { taskId, result } of accepted) {
    check.note(`${taskId} accepted`, result ? result.resultSha : "(not accepted)");
  }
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
  for (const { taskId, result } of accepted) {
    const acceptedAt = result ? acceptanceRevision(history, result) : undefined;
    check.note(`${taskId} accepted at revision`, acceptedAt ?? "(not in retained history)");
    if (started !== undefined && acceptedAt !== undefined) {
      check.expect(
        started > acceptedAt,
        `readme's first attempt (revision ${started}) came after ${taskId}'s result was accepted (revision ${acceptedAt})`,
      );
    } else {
      // TeamLead records an attempt's inputs from accepted results only, so naming the accepted
      // commit as an input shows the attempt started after the acceptance.
      check.expect(
        !!result &&
          attempts.length > 0 &&
          attempts.every(({ attempt: recorded }) =>
            recorded.inputs?.results.some(
              (input) => input.taskId === taskId && input.resultSha === result.resultSha,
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
  const commits = [attempt.actualBaseSha, attempt.resultSha].filter((sha) => sha !== undefined);
  for (const target of commits) {
    for (const { taskId, result } of accepted) {
      if (!result) continue;
      const ancestor = yield* record(
        "git",
        ["merge-base", "--is-ancestor", result.resultSha, target],
        { cwd: ctx.repo },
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
  // The plan in force when judging must still be the requested one, after any revision.
  const version = driven.session?.planVersion;
  const active =
    version === undefined
      ? undefined
      : yield* ctx.rpc.plan(ctx.scope, version).pipe(
          Effect.map((plan) => planMismatches(plan, ctx.plan.subject, ctx.plan.partner)),
          Effect.orElseSucceed(() => ["the plan could not be read"]),
        );
  const planProblem =
    active && active.length > 0
      ? `the active plan v${version} does not match the request: ${active.join("; ")}`
      : undefined;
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
    if (planProblem) {
      results.push({ ...result, status: "FAIL", reason: `${planProblem}; ${result.reason}` });
    } else {
      results.push(
        result.status === "FAIL" && prefix
          ? { ...result, reason: `${prefix}${result.reason}` }
          : result,
      );
    }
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
  const active = plan.tasks.filter((t) => !t.cancelled);
  const task = (id: string) => active.find((t) => t.taskId === id);
  const same = (a: { providerInstanceId: string; model: string } | undefined, b: ModelChoice) =>
    a?.providerInstanceId === b.provider && a.model === b.model;
  const requested = new Set<string>(Object.values(TASKS));
  for (const extra of active.filter((t) => !requested.has(t.taskId))) {
    problems.push(
      `unrequested task ${extra.taskId} (${extra.worker.providerInstanceId}/${extra.worker.model})`,
    );
  }
  const expect = (id: string, worker: ModelChoice, reviewer: ModelChoice) => {
    const specs = active.filter((t) => t.taskId === id);
    const spec = specs[0];
    if (!spec) return problems.push(`no task ${id}`);
    if (specs.length > 1) problems.push(`${specs.length} active tasks named ${id}`);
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
  // A revision may assign any listed model without a second approval, so the lists must hold
  // only the printed pairs.
  const printed = [subject, partner];
  if (!plan.limits) {
    problems.push("the plan states no model limits");
  } else {
    for (const [list, choices] of [
      ["workers", plan.limits.workers],
      ["reviewers", plan.limits.reviewers],
    ] as const) {
      for (const choice of choices) {
        if (!printed.some((model) => same(choice, model))) {
          problems.push(`limits.${list} allows ${choice.providerInstanceId}/${choice.model}`);
        }
      }
    }
    if (plan.limits.autoAccept === false) problems.push("automatic acceptance is off");
  }
  return problems;
}
