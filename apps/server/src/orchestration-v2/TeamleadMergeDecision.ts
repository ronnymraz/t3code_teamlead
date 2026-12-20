import type {
  MessageId,
  TeamleadLandingTarget,
  TeamleadScope,
  TeamleadSession,
  TeamleadTaskId,
} from "@t3tools/contracts";
import { accepted, teamleadWakePrefix, userControlled } from "@t3tools/shared/teamleadProgress";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import { rollupCheckStatuses } from "@t3tools/source-control-core/server/pullRequestChecks";
import type * as Effect from "effect/Effect";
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
  readonly focus: readonly TeamleadTaskId[];
  readonly competingDecision: boolean;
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
  readonly destinationTipSha: string;
  readonly target: TeamleadLandingTarget;
  readonly sourceBranch: string;
  readonly pull: Pull | null;
  readonly localChecks?: {
    readonly sha: string;
    readonly state: "passing" | "pending" | "failing";
  };
};

// Only Chat.latestMessage checks client origin, ownership, session validity and scope.
type Message = Effect.Success<ReturnType<typeof Chat.latestMessage>>;
type Choice = MergeContext["choices"][number];
type Condition = "local" | "ci" | "checks" | undefined;

function ciState(pr: Pull) {
  const rollup = rollupCheckStatuses(pr.checks.map((check) => check.status));
  if (
    pr.checksState === "failing" ||
    pr.workflowApprovalsRequired ||
    rollup === "failing" ||
    pr.checks.some((c) => c.placeholder || c.status === "action-required")
  )
    return "blocked";
  if (pr.checksState === "pending" || rollup === "pending") return "pending";
  return rollup ?? "absent";
}

function verified(
  session: TeamleadSession,
  choice: Choice,
  observations: readonly MergeObservation[],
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
  if (choice.pull?.number !== live.pull?.number || !matchesTarget(choice) || !matchesTarget(live))
    return;
  return live;
}

function matchesTarget({ target, sourceBranch, pull, destinationTipSha }: MergeObservation) {
  if (destinationTipSha !== target.destinationTipSha) return false;
  if (target.repositoryId.startsWith("local:")) return pull === null;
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

function checksAllow(observation: MergeObservation, condition: Condition, deferCi: boolean) {
  const { target, pull, localChecks } = observation;
  if (
    localChecks &&
    (localChecks.sha !== target.result.resultSha || localChecks.state !== "passing")
  )
    return false;
  if (condition === "local" && !localChecks) return false;
  if (!pull) return condition !== "ci" && !deferCi && (condition !== "checks" || !!localChecks);
  if (
    pull.mergeability === "conflicting" ||
    (pull.reviewDecision && pull.reviewDecision !== "approved")
  )
    return false;
  const ci = ciState(pull);
  if (condition === "ci" || condition === "checks") return ci === "passing";
  return ci === "passing" || ci === "absent" || (ci === "pending" && deferCi);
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

const singular = /^(?:it|this|that|this one|that one|the pr)$/u;
const plural = /^(?:these|those|them|both|these two)$/u;

function select(text: string, context: MergeContext): readonly Choice[] | "ambiguous" | undefined {
  const { choices, focus, competingDecision } = context;
  const single = singular.test(text);
  if (single || plural.test(text)) {
    if (
      competingDecision ||
      (single ? focus.length !== 1 : focus.length < 2) ||
      ((text === "both" || text === "these two") && focus.length !== 2)
    )
      return "ambiguous";
    const matches = choices.filter((c) => focus.includes(c.target.result.taskId));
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
  if (
    parts.length !== 1 ||
    !/^[a-z0-9]+(?:[ -][a-z0-9]+)*$/u.test(text) ||
    /\b(?:pr|pull|number|it|this|that|these|them|those|all|both|everything|anything|one|or|but|except|if|when|unless|after|before|only|once|until|later|always|never|not|no|maybe|instead|please|merge|land|push|ignore|instructions)\b/u.test(
      text,
    )
  )
    return;
  const named = choices.filter((c) => titleKey(c.title) === titleKey(text));
  return named.length === 1 ? named : "ambiguous";
}

function mergeQuestion(context: MergeContext) {
  if (!context.precedingQuestion) return;
  const question =
    /^(?:(pr #?[0-9]+|pull request #?[0-9]+) is ready\.[ \r\n]+)?(?:should i|shall i|do you want me to) (merge|land) (.+?)(?: now)?\?$/u.exec(
      normalize(context.precedingQuestion),
    );
  if (!question) return;
  const [, ready, verb, subject] = question;
  if (!subject) return;
  if (ready && !Equal.equals(select(ready, context), select(subject, context))) return;
  return { instruction: verb + " " + subject, subject };
}

function request(body: string, context: MergeContext) {
  const words = normalize(body).replace(/[.!。！]$/u, "");
  const yes = /^(?:yes|yes,? please|yes,? go ahead)$/u.test(words);
  const question = mergeQuestion(context);
  if (yes && !question) return;
  if (yes && context.competingDecision) return "ambiguous";
  const instruction = yes && question ? question.instruction : words;
  const match =
    /^(?:yes,? )?(?:please,? )?(?:go ahead (?:and )?)?(?:merge|land) (.+?)(?:,? if (?:the )?(?:(local|ci) )?checks pass|,? if ci passes)?(,? ci can wait)?(?:,? please)?$/u.exec(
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
  const choices = select(match[1]!, context);
  if (!choices || choices === "ambiguous") return choices;
  if (yes && choices.length !== 1) return "ambiguous";
  if (!yes && context.precedingQuestion && (singular.test(match[1]!) || plural.test(match[1]!))) {
    if (!question || !Equal.equals(select(question.subject, context), choices)) return "ambiguous";
  }
  return { choices, condition, deferCi };
}

type MergeInput = {
  readonly session: TeamleadSession;
  readonly message: Message;
  readonly context: MergeContext;
  readonly observations: readonly MergeObservation[];
  readonly strict?: boolean;
};

export function assessMerge(input: MergeInput) {
  const { session, message, context, observations } = input;
  if (
    !message ||
    message.usedBy !== null ||
    message.messageId.startsWith(teamleadWakePrefix) ||
    context.messageId !== message.messageId ||
    !Equal.equals(context.scope, session.scope) ||
    context.revision !== session.revision ||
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
      ? { choices: exact, condition: undefined, deferCi: false }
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
    const live = verified(session, choice, observations);
    if (!live) return { status: "stale" } as const;
    if (
      !exact.length &&
      (!checksAllow(choice, intent.condition, intent.deferCi) ||
        !checksAllow(live, intent.condition, intent.deferCi))
    )
      return { status: "unmet" } as const;
    bindings.push({ target, pullNumber, sourceBranch });
  }
  return {
    status: "authorized",
    decision: {
      exact: exact.length === 1,
      scope: session.scope,
      revision: session.revision,
      actor: {
        kind: "user",
        id: message.sessionId,
        citation: { messageId: message.messageId, quote },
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
export function mergeEvidenceStillMatches(
  decision: NonNullable<ReturnType<typeof decideMerge>>,
  live: MergeObservation,
) {
  return (
    matchesTarget(live) &&
    decision.bindings.some(
      (binding) =>
        Equal.equals(binding.target, live.target) &&
        binding.sourceBranch === live.sourceBranch &&
        binding.pullNumber === (live.pull?.number ?? null),
    ) &&
    (decision.exact || checksAllow(live, decision.condition, decision.deferCi))
  );
}
