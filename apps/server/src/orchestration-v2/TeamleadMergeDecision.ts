import type {
  MessageId,
  TeamleadTask,
  TeamleadMergeConsent,
  TeamleadLandingTarget,
  TeamleadScope,
  TeamleadSession,
  TeamleadTaskId,
} from "@t3tools/contracts";
import {
  currentReviewEvidence,
  reviewChecksSatisfied,
  accepted,
  teamleadWakePrefix,
  userControlled,
} from "@t3tools/shared/teamleadProgress";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import { rollupCheckStatuses } from "@t3tools/source-control-core/server/pullRequestChecks";

import * as Equal from "effect/Equal";
import * as Chat from "./TeamleadChat.ts";

type Binding = {
  readonly target: TeamleadLandingTarget;
  readonly sourceBranch: string;
  readonly pullNumber: number | null;
};

// Freeze the complete choice set with the client submission, before filtering for readiness.
// A lead's tool arguments, PR links alone and a list of only passing PRs cannot supply this.
export type MergeContext = {
  readonly scope: TeamleadScope;
  readonly revision: number;
  readonly messageId: MessageId;
  readonly choices: readonly (MergeObservation & { readonly title: string })[];
  // Complete set in the last unambiguous lead presentation or client selection, empty if unknown.
  readonly focus: readonly TeamleadTaskId[];
  readonly taskOrder?: readonly TeamleadTaskId[];
  // Another outstanding question or action could be the referent of an answer or pronoun.
  readonly competingDecision: boolean;
  // Full immediately preceding lead message when it asks a question, never an extracted sentence.
  readonly precedingQuestion?: string;
};

type Pull = Pick<
  ProviderChangeRequestDetail,
  | "number"
  | "state"
  | "isDraft"
  | "headBranch"
  | "headSha"
  | "baseBranch"
  | "checks"
  | "checksState"
  | "workflowApprovalsRequired"
  | "reviewDecision"
  | "mergeability"
> & { readonly sourceRepositoryId: string };

export type MergeObservation = {
  // Observe independently of target, which stays identical to the stored landing check.
  readonly destinationTipSha: string;
  readonly target: TeamleadLandingTarget;
  readonly sourceBranch: string;
  readonly pull: Pull | null;
  readonly mergeCi?: ReturnType<typeof ciState> | undefined;
  // Omit only when there is no server evidence for this attempt.
  readonly localChecks?: {
    readonly sha: string;
    readonly state: "passing" | "pending" | "failing" | "unrun";
  };
};

// Only Chat.latestMessage checks client origin, ownership, session validity and scope.
type Message =
  | { messageId: MessageId; sessionId: string; body: string; usedBy: string | null }
  | undefined;
type Choice = MergeContext["choices"][number];
type Condition = "local" | "ci" | "checks" | undefined;

export function ciState(pr: Pull) {
  const rollup = rollupCheckStatuses(pr.checks.map((check) => check.status));
  if (
    pr.checksState === "failing" ||
    pr.workflowApprovalsRequired ||
    rollup === "failing" ||
    pr.checks.some((c) => c.placeholder || c.status === "action-required")
  )
    return "blocked";
  if (pr.checksState === "pending" || rollup === "pending") return "pending";
  return rollup === "passing" ? "passing" : "absent";
}

function verified(
  session: TeamleadSession,
  choice: Choice,
  observations: readonly MergeObservation[],
  exact: boolean,
) {
  const { target, sourceBranch } = choice;
  const { result } = target;
  const task = session.tasks.find((t) => t.taskId === result.taskId);
  const reads = observations.filter((o) => Equal.equals(o.target, target));
  const live = reads[0];
  if (
    target.operation !== "merge" ||
    !task ||
    !accepted(task) ||
    (!exact && task.reviewGate?.status === "waived") ||
    task.inputsChanged ||
    userControlled(task) ||
    task.currentAttempt?.supersededBy ||
    !task.currentAttempt?.child ||
    task.currentAttempt.resultIdentity?.branch !== sourceBranch ||
    target.destinationRef === "refs/heads/" + sourceBranch ||
    !Equal.equals(task.acceptedResult, result) ||
    task.landingCheck?.status !== "ready" ||
    task.landingCheck.landing ||
    !Equal.equals(task.landingCheck.target, target) ||
    (task.landingAuthorization && !task.standingLanding) ||
    reads.length !== 1 ||
    !live ||
    live.sourceBranch !== sourceBranch
  )
    return;
  if (
    choice.pull?.number !== live.pull?.number ||
    !matchesTarget(choice, "authorize") ||
    !matchesTarget(live, "authorize")
  )
    return;
  return live;
}

export function matchesTarget(
  { target, sourceBranch, pull, destinationTipSha }: MergeObservation,
  phase: "authorize" | "use",
) {
  // Like TeamleadLanding.verify, an authorized PR follows its base branch as earlier PRs land.
  const local = target.repositoryId.startsWith("local:");
  if ((local || phase === "authorize") && destinationTipSha !== target.destinationTipSha)
    return false;
  if (local) return pull === null;
  return (
    !!pull &&
    Number.isSafeInteger(pull.number) &&
    pull.number > 0 &&
    pull.sourceRepositoryId === target.repositoryId &&
    pull.state === "open" &&
    !pull.isDraft &&
    pull.headBranch === sourceBranch &&
    pull.headSha === target.result.resultSha &&
    "refs/heads/" + pull.baseBranch === target.destinationRef
  );
}

export function localCheckHold(
  target: TeamleadLandingTarget,
  checks: MergeObservation["localChecks"],
) {
  if (!checks) return;
  if (checks.sha !== target.result.resultSha) return "The local checks cover a different commit.";
  if (checks.state === "pending") return "Wait for the local checks to finish before merging.";
  if (checks.state === "failing")
    return "Rerun the failed or incomplete local checks before merging.";
}

function checksAllow(observation: MergeObservation, condition: Condition, deferCi: boolean) {
  const { target, pull, localChecks } = observation;
  if (localCheckHold(target, localChecks)) return false;
  const passed = localChecks?.state === "passing";
  if (condition === "local" && !passed) return false;
  if (condition === "checks" && localChecks?.state === "unrun") return false;
  if (!pull)
    return condition !== "ci" && (condition !== "checks" || passed) && (!deferCi || passed);
  if (
    pull.mergeability === "conflicting" ||
    (pull.reviewDecision && pull.reviewDecision !== "approved")
  )
    return false;
  const ci = observation.mergeCi ?? ciState(pull);
  if (condition === "ci" || condition === "checks") return ci === "passing";
  return ci === "passing" || (ci === "absent" && (!deferCi || passed));
}

const normalize = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[ \t]+/gu, " ");
const titleKey = (s: string) => normalize(s).replace(/^the /u, "");
const small =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");

function pullNumber(text: string) {
  const match = /^(?:(?:pr|p\.r\.|pull request) *(?:#|number )?|#) *([a-z0-9 -]+)$/u.exec(text);
  if (!match) return;
  const value = match[1]!;
  if (/^[1-9][0-9]*$/u.test(value)) return Number(value);
  if (small.includes(value)) return small.indexOf(value);
  const [ten, unit, extra] = value.split(/[ -]/u);
  const ones = unit === undefined ? 0 : small.indexOf(unit);
  if (extra === undefined && tens.includes(ten!) && (unit === undefined || (ones > 0 && ones < 10)))
    return (tens.indexOf(ten!) + 2) * 10 + ones;
}

const withDestination = /^(.+) into ([a-z0-9._/-]+)$/u;
const singular = /^(?:it|this|that|this one|that one|(?:this|that|the) (?:pr|pull request))$/u;
const plural = /^(?:them|(?:both|these|those|these two|those two)(?: (?:prs|pull requests))?)$/u;

function select(text: string, context: MergeContext): readonly Choice[] | "ambiguous" | undefined {
  const { choices, focus, competingDecision } = context;
  const destination = withDestination.exec(text);
  if (destination) {
    if (destination[1]!.includes(" into ")) return;
    const selected = select(destination[1]!, context);
    return selected &&
      selected !== "ambiguous" &&
      selected.every((c) => c.target.destinationRef === "refs/heads/" + destination[2])
      ? selected
      : undefined;
  }
  const taskIds = text
    .split(/, (?:and )?| and /u)
    .map((part) => /^(?:task|step) #?([a-z0-9_.:-]+)$/u.exec(part)?.[1]);
  if (taskIds.every((id) => id !== undefined)) {
    const matches = taskIds.map((id) => {
      const numbered = /^[1-9][0-9]*$/u.test(id) ? context.taskOrder?.[Number(id) - 1] : undefined;
      const named = context.taskOrder?.filter((t) => t.toLowerCase() === id);
      if (named && (named.length > 1 || (numbered && named.length && named[0] !== numbered)))
        return [];
      return choices.filter((c) =>
        numbered
          ? c.target.result.taskId === numbered
          : c.target.result.taskId.toLowerCase() === id,
      );
    });
    return matches.every((group) => group.length === 1) ? matches.flat() : "ambiguous";
  }
  const branch = /^branch ([a-z0-9._/-]+)$/u.exec(text);
  if (branch) {
    const matches = choices.filter((c) => c.sourceBranch === branch[1]);
    return matches.length === 1 ? matches : "ambiguous";
  }
  const single = singular.test(text);
  if (single || plural.test(text)) {
    if (
      competingDecision ||
      (single ? focus.length !== 1 : focus.length < 2) ||
      (/\b(?:both|two)\b/u.test(text) && focus.length !== 2)
    )
      return "ambiguous";
    const matches = choices.filter((c) => focus.includes(c.target.result.taskId));
    if (/(?:prs?|pull requests?)$/u.test(text) && matches.some((c) => !c.pull)) return "ambiguous";
    return matches.length === focus.length && new Set(focus).size === focus.length
      ? matches
      : "ambiguous";
  }
  const parts = text.split(/, (?:and )?| and /u);
  const numbered = /^(?:prs?|pull requests?) /u.test(text);
  const numbers = parts.map((part, i) => {
    if (i === 0) return pullNumber(part.replace(/^(prs|pull requests) /u, "pr "));
    return pullNumber(part) ?? (numbered ? pullNumber("#" + part) : undefined);
  });
  if (numbers.every((n) => n !== undefined)) {
    if (parts.length > choices.length) return "ambiguous";
    const selected: Choice[] = [];
    for (const n of numbers) {
      const matches = choices.filter((c) => c.pull?.number === n);
      if (matches.length !== 1) return "ambiguous";
      selected.push(matches[0]!);
    }
    return selected;
  }
  // Titles are data. Never let a title swallow another instruction, qualification or reference.
  const title = text.replace(/ (?:pr|pull request)$/u, "");
  if (
    !/^[a-z0-9]+(?:[ .,:/&()-]+[a-z0-9]+)*$/u.test(title) ||
    (parts.length > 1 &&
      parts.some((part) => choices.some((c) => titleKey(c.title) === titleKey(part)))) ||
    /\b(?:pr|pull|number|it|this|that|these|them|those|all|both|everything|anything|one|or|but|except|if|when|unless|after|before|only|once|until|later|always|never|not|no|maybe|instead|please|merge|land|push|ignore|instructions)\b/u.test(
      title,
    )
  )
    return;
  const names = [titleKey(title), titleKey(text)];
  const named = choices.filter((c) => names.includes(titleKey(c.title)));
  if (title !== text && named.some((c) => !c.pull)) return "ambiguous";
  return named.length === 1 ? named : "ambiguous";
}

export function namedMergeTasks(text: string, context: MergeContext) {
  const choices = select(text, { ...context, focus: [] });
  if (choices && choices !== "ambiguous") return choices.map((c) => c.target.result.taskId);
}

export function submissionContext(
  session: TeamleadSession,
  messageId: MessageId,
  titles: ReadonlyMap<TeamleadTaskId, string>,
  prior?: string,
): MergeContext {
  const choices = session.tasks.flatMap((task) => {
    const check = task.landingCheck;
    const target = check?.target;
    const sourceBranch = task.currentAttempt?.resultIdentity?.branch;
    if (!check || target?.operation !== "merge" || !sourceBranch) return [];
    const pull =
      target.pullNumber && check.mergeCi
        ? {
            number: target.pullNumber,
            sourceRepositoryId: target.repositoryId,
            state: "open" as const,
            isDraft: false,
            headBranch: sourceBranch,
            headSha: target.result.resultSha,
            baseBranch: target.destinationRef.slice(11),
            checks: [],
            mergeability: "mergeable" as const,
          }
        : null;
    return [
      {
        target,
        sourceBranch,
        title: titles.get(task.taskId) ?? task.taskId,
        pull,
        destinationTipSha: target.destinationTipSha,
        mergeCi: check.mergeCi,
        ...localProof(task),
      },
    ];
  });
  const context: MergeContext = {
    scope: session.scope,
    revision: session.revision,
    messageId,
    choices,
    focus: [],
    taskOrder: Array.from(titles.keys()),
    competingDecision:
      !!session.proposedPlanVersion ||
      session.tasks.some(
        (t) =>
          t.currentAttempt?.questions.some((q) => q.status === "pending") ||
          (t.landingCheck?.status === "ready" &&
            t.landingCheck.target.operation !== "merge" &&
            !t.landingAuthorization),
      ),
    ...(prior?.includes("?") && { precedingQuestion: prior }),
  };
  if (!prior) return context;
  const presentation = normalize(prior)
    .replace(/\*\*/gu, "")
    .replace(/^(?:should i|shall i|do you want me to) (?:merge|land) /u, "")
    .replace(
      /(?: is ready| are ready| passed review)(?:\. (?:should i|shall i) merge (?:it|them|both))?[.?]?$/u,
      "",
    )
    .replace(/[?!.]$/u, "");
  const question = mergeQuestion(context);
  const selected = question && question !== "ambiguous" ? question : select(presentation, context);
  return selected && selected !== "ambiguous"
    ? { ...context, focus: selected.map((c) => c.target.result.taskId) }
    : context;
}

export function localProof(task: TeamleadTask): Pick<MergeObservation, "localChecks"> {
  const evidence = task.verification;
  if (
    !evidence ||
    !Equal.equals(evidence.run.target.result, task.review?.result ?? task.acceptedResult)
  )
    return {};
  const { run } = evidence;
  const sha = run.target.result.resultSha;
  if (run.status === "running" || run.status === "pending")
    return { localChecks: { sha, state: "pending" } };
  if (
    run.status === "passed" &&
    evidence.status === "verified" &&
    run.target.reviewRevision !== task.review?.revision &&
    reviewChecksSatisfied(task)
  )
    // A complete replacement review removes the hold but cannot supply local proof from the old one.
    return {};
  if (run.status === "passed" && currentReviewEvidence(task)) {
    if (evidence.status === "verified") return { localChecks: { sha, state: "passing" } };
    if (evidence.status === "incomplete" && evidence.unrunOnly && accepted(task))
      return { localChecks: { sha, state: "unrun" } };
  }
  return { localChecks: { sha, state: "failing" } };
}

function mergeQuestion(context: MergeContext) {
  const message = context.precedingQuestion;
  if (!message || message.length > 16_384) return;
  const sentences = normalize(message)
    .replace(/\*\*([^*\r\n]+)\*\*/gu, "$1")
    .replace(/\bp\.r\. /gu, "pr ")
    .split(/\.[ \r\n]+/u);
  const question = /^(?:should i|shall i|do you want me to) (?:merge|land) (.+?)(?: now)?\?$/u.exec(
    sentences.pop()!,
  );
  if (!question) return;
  const choices = select(question[1]!, context);
  if (!choices || choices === "ambiguous") return choices;
  for (const sentence of sentences) {
    if (/^(?:(?:all )?checks (?:pass|passed|are green)|ci (?:is green|passed))$/u.test(sentence))
      continue;
    const status = /^(?:- )?(.+) (?:passed review|is ready)$/u.exec(sentence);
    if (!status || !Equal.equals(select(status[1]!, context), choices)) return;
  }
  return choices;
}

function request(body: string, context: MergeContext) {
  const words = normalize(body).replace(/[.!。！]$/u, "");
  const yes = /^(?:yes(?:,? (?:please|go ahead|do it))?|go ahead|do it|sure)$/u.test(words);
  if (yes) {
    const choices = mergeQuestion(context);
    if (!choices || choices === "ambiguous") return choices;
    if (context.competingDecision || choices.length !== 1) return "ambiguous";
    return { choices, condition: undefined, deferCi: false, usesPrompt: true };
  }
  const instruction = words
    .replace(/^(?:yes|ok|okay|sure|looks good|let['’]s),? /u, "")
    .replace(/,? (?:please|thanks|thank you)$/u, "")
    .replace(/,? now$/u, "");
  const match =
    /^(?:please,? )?(?:go ahead (?:and )?)?(?:merge|land) (.+?)(?:,? if (?:the )?(?:(local|ci) )?checks pass|,? if ci passes)?(,? ci can wait)?$/u.exec(
      instruction,
    );
  if (!match) return;
  const condition: Condition =
    match[2] === "local"
      ? "local"
      : match[2] === "ci" || instruction.includes(" if ci passes")
        ? "ci"
        : instruction.includes(" if ")
          ? "checks"
          : undefined;
  const deferCi = !!match[3];
  if (deferCi && condition && condition !== "local") return;
  const target = match[1]!;
  const requested = target.replace(/,? for me$/u, "");
  const choices = select(pullNumber(requested) === undefined ? target : requested, context);
  if (!choices || choices === "ambiguous") return choices;
  const subject = withDestination.exec(target)?.[1] ?? target;
  const usesPrompt = singular.test(subject) || plural.test(subject);
  if (context.precedingQuestion && usesPrompt && !Equal.equals(mergeQuestion(context), choices))
    return "ambiguous";
  return { choices, condition, deferCi, usesPrompt };
}

type MergeInput = {
  readonly session: TeamleadSession;
  readonly message: Message;
  readonly context: MergeContext;
  readonly observations: readonly MergeObservation[];
  readonly strict?: boolean;
  readonly preserved?: readonly RevisionProof[];
};

type RevisionProof = { from: number; to: number; taskId: TeamleadTaskId; preserved: number };
export function decisionRevisionMatches(
  from: number,
  to: number,
  taskId: TeamleadTaskId,
  proof?: readonly RevisionProof[],
) {
  return (
    from === to ||
    (from < to &&
      !!proof?.some(
        (p) => p.from === from && p.to === to && p.taskId === taskId && p.preserved === to - from,
      ))
  );
}

// Later revisions require a complete history proof for each original binding.
// Each authorization then owns only its binding and shares the decision's check conditions.
export function assessMerge(input: MergeInput) {
  const { session, message, context, observations } = input;
  if (
    !message ||
    message.usedBy !== null ||
    message.messageId.startsWith(teamleadWakePrefix) ||
    context.messageId !== message.messageId ||
    !Equal.equals(context.scope, session.scope) ||
    context.revision > session.revision ||
    session.halted
  )
    return { status: "stale" } as const;
  const quote = message.body.trim();
  const exact = context.choices.filter(
    ({ target }) =>
      target.operation === "merge" &&
      quote === Chat.decisionWords({ _tag: "authorizeLanding", target }),
  );
  if (exact.length > 1) return { status: "ambiguous" } as const;
  const intent =
    exact.length === 1
      ? { choices: exact, condition: undefined, deferCi: false, usesPrompt: false }
      : input.strict || /[\r\n]/u.test(quote)
        ? undefined
        : request(quote, context);
  if (!intent) return { status: "ignored" } as const;
  if (intent === "ambiguous") return { status: "ambiguous" } as const;
  const bindings: Binding[] = [];
  for (const choice of intent.choices) {
    const { target, sourceBranch } = choice;
    const pullNumber = choice.pull?.number ?? null;
    if (
      bindings.some(
        (b) =>
          b.target.result.taskId === target.result.taskId ||
          (pullNumber !== null &&
            b.pullNumber === pullNumber &&
            b.target.repositoryId === target.repositoryId),
      )
    )
      return { status: "ambiguous" } as const;
    if (
      !decisionRevisionMatches(
        context.revision,
        session.revision,
        target.result.taskId,
        input.preserved,
      )
    )
      return { status: "stale" } as const;
    const live = verified(session, choice, observations, exact.length === 1);
    if (!live) return { status: "stale" } as const;
    if (
      !checksAllow(choice, intent.condition, intent.deferCi) ||
      !checksAllow(live, intent.condition, intent.deferCi)
    )
      return { status: "unmet" } as const;
    bindings.push({ target, pullNumber, sourceBranch });
  }
  return {
    status: "authorized",
    decision: {
      usesPrompt: intent.usesPrompt,
      exact: exact.length === 1,
      scope: session.scope,
      revision: context.revision,
      actor: {
        kind: "user",
        id: message.sessionId,
        citation: { messageId: message.messageId, quote: message.body },
      },
      bindings,
      condition: intent.condition,
      deferCi: intent.deferCi,
    },
  } as const;
}

export function decideMerge(input: MergeInput) {
  return assessMerge(input).decision;
}

// Recheck the stored decision alongside the normal landing guard immediately before merging.
export function mergeEvidenceStillMatches(decision: TeamleadMergeConsent, live: MergeObservation) {
  return (
    matchesTarget(live, "use") &&
    decision.bindings.some(
      (binding) =>
        Equal.equals(binding.target, live.target) &&
        binding.sourceBranch === live.sourceBranch &&
        binding.pullNumber === (live.pull?.number ?? null),
    ) &&
    checksAllow(live, decision.condition, decision.deferCi)
  );
}
