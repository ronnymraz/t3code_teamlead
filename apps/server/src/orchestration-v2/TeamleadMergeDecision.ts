import type {
  MessageId,
  TeamleadLandingTarget,
  TeamleadScope,
  TeamleadSession,
  TeamleadTaskId,
} from "@t3tools/contracts";
import { accepted, teamleadWakePrefix, userControlled } from "@t3tools/shared/teamleadProgress";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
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
  if (
    pr.checksState === "failing" ||
    pr.workflowApprovalsRequired ||
    pr.checks.some((c) => c.placeholder || (c.status !== "success" && c.status !== "pending"))
  )
    return "blocked";
  if (pr.checksState === "pending" || pr.checks.some((c) => c.status === "pending"))
    return "pending";
  return pr.checks.length ? "passing" : "absent";
}

function verified(
  session: TeamleadSession,
  choice: Choice,
  observations: readonly MergeObservation[],
  condition: Condition,
  deferCi: boolean,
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
    task.review?.verdict !== "approved" ||
    !Equal.equals(task.review.result, result) ||
    (task.reviewGate && task.reviewGate.status !== "settled") ||
    !Equal.equals(task.acceptedResult, result) ||
    task.landingCheck?.status !== "ready" ||
    task.landingCheck.landing ||
    !Equal.equals(task.landingCheck.target, target) ||
    task.landingAuthorization ||
    reads.length !== 1 ||
    !live ||
    live.sourceBranch !== sourceBranch
  )
    return false;
  return (
    checksAllow(choice, condition, deferCi) &&
    checksAllow(live, condition, deferCi) &&
    choice.pull?.number === live.pull?.number
  );
}

function checksAllow(observation: MergeObservation, condition: Condition, deferCi: boolean) {
  const { target, sourceBranch, pull, localChecks } = observation;
  const { result } = target;
  if (localChecks && (localChecks.sha !== result.resultSha || localChecks.state !== "passing"))
    return false;
  if (condition === "local" && !localChecks) return false;
  if (target.repositoryId.startsWith("local:"))
    return (
      pull === null && condition !== "ci" && !deferCi && (condition !== "checks" || !!localChecks)
    );
  if (
    !pull ||
    !Number.isSafeInteger(pull.number) ||
    pull.number < 1 ||
    pull.sourceRepositoryId !== target.repositoryId ||
    pull.state !== "open" ||
    pull.isDraft ||
    pull.mergeability === "conflicting" ||
    (pull.reviewDecision && pull.reviewDecision !== "approved") ||
    pull.headBranch !== sourceBranch ||
    pull.headSha !== result.resultSha ||
    "refs/heads/" + pull.baseBranch !== target.destinationRef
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

function select(text: string, context: MergeContext): readonly Choice[] | undefined {
  const { choices, focus, competingDecision } = context;
  const single = singular.test(text);
  if (single || plural.test(text)) {
    if (
      competingDecision ||
      (single ? focus.length !== 1 : focus.length < 2) ||
      ((text === "both" || text === "these two") && focus.length !== 2)
    )
      return;
    const matches = choices.filter((c) => focus.includes(c.target.result.taskId));
    return matches.length === focus.length && new Set(focus).size === focus.length
      ? matches
      : undefined;
  }
  const parts = text.split(/, (?:and )?| and /u);
  const numbers = parts.map(pullNumber);
  if (parts.length > choices.length) return;
  if (numbers.every((n) => n !== undefined)) {
    const selected: Choice[] = [];
    for (const n of numbers) {
      const matches = choices.filter((c) => c.pull?.number === n);
      if (matches.length !== 1) return;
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
  return named.length === 1 ? named : undefined;
}

function request(body: string, context: MergeContext) {
  const words = normalize(body).replace(/[.!。！]$/u, "");
  const yes = /^(?:yes|yes,? please|yes,? go ahead)$/u.test(words);
  const question =
    context.precedingQuestion &&
    /^(?:should i|shall i|do you want me to) (merge|land) (.+)\?$/u.exec(
      normalize(context.precedingQuestion),
    );
  if (yes && (context.competingDecision || !question)) return;
  const instruction = yes && question ? question[1] + " " + question[2] : words;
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
  if (!choices?.length || (yes && choices.length !== 1)) return;
  if (!yes && context.precedingQuestion && (singular.test(match[1]!) || plural.test(match[1]!))) {
    if (!question || !Equal.equals(select(question[2]!, context), choices)) return;
  }
  return { choices, condition, deferCi };
}

export function decideMerge(input: {
  readonly session: TeamleadSession;
  readonly message: Message;
  readonly context: MergeContext;
  readonly observations: readonly MergeObservation[];
  readonly strict?: boolean;
}) {
  const { session, message, context, observations } = input;
  if (
    !message ||
    message.usedBy !== null ||
    message.messageId.startsWith(teamleadWakePrefix) ||
    context.messageId !== message.messageId ||
    !Equal.equals(context.scope, session.scope) ||
    context.revision !== session.revision ||
    session.halted ||
    !context.choices.length
  )
    return;
  const quote = message.body.trim();
  const exact = context.choices.filter(
    ({ target }) =>
      target.operation === "merge" &&
      quote === Chat.decisionWords({ _tag: "authorizeLanding", target }),
  );
  const intent =
    exact.length === 1
      ? { choices: exact, condition: undefined, deferCi: false }
      : input.strict || exact.length || /[\r\n]/u.test(quote)
        ? undefined
        : request(quote, context);
  if (!intent) return;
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
      ) ||
      !verified(session, choice, observations, intent.condition, intent.deferCi)
    )
      return;
    bindings.push({ target, pullNumber, sourceBranch });
  }
  return {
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
  } as const;
}
