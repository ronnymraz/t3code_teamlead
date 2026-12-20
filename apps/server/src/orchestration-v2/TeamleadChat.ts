import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import {
  decideMerge,
  namedMergeTasks,
  type MergeContext,
  submissionContext,
  decisionRevisionMatches,
} from "./TeamleadMergeDecision.ts";
import type { readTeam } from "./TeamleadProjectionStore.ts";
import {
  AuthOrchestrationOperateScope,
  type CommandId,
  type AssistantCitation,
  type MessageId,
  type OrchestrationV2Command,
  TeamleadMergeConsent,
  type EnvironmentId,
  type TeamleadActor,
  type TeamleadCommand,
  TeamleadError,
  type TeamleadSession,
  type TeamleadStoredPlan,
  type ThreadId,
} from "@t3tools/contracts";
import { canApproveTeamlead } from "../auth/EnvironmentAuth.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  accepted,
  matchesAttempt,
  teamleadProgress,
  teamleadWakePrefix,
  userControlled,
} from "@t3tools/shared/teamleadProgress";
import { readEpochs, stopped } from "./TeamleadDeliveryFence.ts";

type Submission = {
  sessionId: string;
  commandId: CommandId;
  threadId: ThreadId;
  messageId: MessageId;
  text: string;
  replies?: readonly AssistantCitation[];
  canApprove: boolean;
};

// A user role is also used for forwarded and generated prompts. Only authenticated client
// dispatch supplies this capability, for one exact message in the command's own transaction.
export const submission = Context.Reference<Submission | undefined>("t3/teamlead/submission", {
  defaultValue: () => undefined,
});
export function clientSubmission(command: OrchestrationV2Command, sessionId: string) {
  if (
    command.type !== "message.dispatch" ||
    command.createdBy !== "user" ||
    (command.creationSource !== "web" && command.creationSource !== "mobile") ||
    command.senderThreadId ||
    command.linkedSender ||
    command.idleCompaction ||
    command.restartContinuationOfRunId ||
    command.usageLimitContinuationOfRunId ||
    command.manualContinuationOfRunId ||
    command.steerFollowUpOfRunId ||
    command.usageLimitRecoveryRequestId ||
    command.sourcePlanRef ||
    command.guestMessageId !== undefined ||
    command.scheduledTaskId !== undefined ||
    command.notification ||
    command.delegatedCompletion ||
    command.messageId.startsWith(teamleadWakePrefix) ||
    command.context?.guest
  )
    return;
  const replies =
    command.context?.records.flatMap((record) =>
      "citation" in record && record.kind === "response" ? [record.citation] : [],
    ) ?? [];
  const { commandId, threadId, messageId, text } = command;
  return {
    commandId,
    threadId,
    messageId,
    sessionId,
    replies,
    text,
    canApprove: !command.attachments.length && text.length <= 16_384,
  };
}

function referencedTasks(body: string, plan: TeamleadStoredPlan, session: TeamleadSession) {
  const pulls = new Set<number>();
  const steps = new Set<number>();
  // A bare number can withdraw both a PR and a plan item. An explicit label
  // scopes the whole list. This lookup never grants merge consent.
  const remaining = body
    .toLowerCase()
    .replace(/\b(?:a|another) new (?:task|step|item|branch|pr|pull request)\b/gu, " ")
    .replace(
      /(?:\b(prs?|pull requests?|tasks?|steps?|items?)\s*#?|#)\s*\d+\b(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|or)\s+)#?\d+\b)*/gu,
      (list, label: string | undefined) => {
        for (const [value] of list.matchAll(/\d+/gu)) {
          if (!label || label.startsWith("p")) pulls.add(Number(value));
          if (!label?.startsWith("p")) steps.add(Number(value));
        }
        return " ";
      },
    );
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/[\s,!?;()`"“”]+/gu, " ")
      .replace(/[.:]+(?= |$)/gu, "")
      .trim();
  const tokens = " " + normalize(remaining) + " ";
  // An id like "a" is also an article. Require a target position in the clause for articles.
  const objects = Array.from(
    tokens.matchAll(
      /\b(?:(tasks?|steps?|branch|result|review(?: for)?|control of|retry|question|inputs for)|merge(?: of)?|merging|push(?: of)?|pushing|accept(?:ing)?|cancel|drop|kill|call off|ignore|reject|close|revert|send|request changes on|withdraw|disregard|revoke|leave|skip|defer|hold|pause|stop|abort|ship|keep|not) /gu,
    ),
    (match) => ({ start: match.index + match[0].length, explicit: !!match[1] }),
  );
  const predicates = Array.from(
    tokens.matchAll(
      /\b(?:has|had|looks|seems|is|isn['’]t|was|wasn['’]t|needs|must|should|shouldn['’]t|could|would|can|can['’]t|still|out of|merged|pushed|landed|accepted) /gu,
    ),
    (match) => match.index,
  );
  const names = (name: string) => {
    const value = normalize(name) + " ";
    if (!/^(?:a|an|the) $/u.test(value)) return tokens.includes(" " + value);
    return (
      remaining
        .split(/[,;:]/u)
        .some((clause) => (" " + normalize(clause) + " ").endsWith(" " + value)) ||
      predicates.some((end) => tokens.endsWith(" " + value, end)) ||
      objects.some(
        ({ start, explicit }) =>
          tokens.startsWith(value, start) &&
          (explicit ||
            /^(?:back|tomorrow|next|later|not|yet|now|into|to|from|please|until|without|unmerged|[a-f0-9]{40,64})\b/u.test(
              tokens.slice(start + value.length),
            )),
      )
    );
  };
  const direct = plan.tasks
    .filter(({ taskId, title }, i) => {
      const task = session.tasks.find((t) => t.taskId === taskId);
      const target = task?.landingCheck?.target;
      const number = target?.operation === "merge" && target.pullNumber;
      const branch = task?.currentAttempt?.resultIdentity?.branch;
      return (
        steps.has(i + 1) ||
        (number && pulls.has(number)) ||
        (branch && (names(branch) || names("refs/heads/" + branch))) ||
        names(taskId) ||
        names(title)
      );
    })
    .map((t) => t.taskId);
  // A destination alone can refer to several pending landings. An explicit
  // PR or task on that branch narrows the instruction to that result.
  if (direct.length || pulls.size || steps.size) return direct;
  return session.tasks.flatMap(({ taskId, landingCheck }) => {
    const ref = landingCheck?.target.destinationRef;
    return ref && (names(ref) || names(ref.replace(/^refs\/heads\//u, ""))) ? [taskId] : [];
  });
}

type Conflict = {
  operations: readonly string[];
  tasks: readonly string[];
  reference?: "singular" | "context";
  keep?: readonly string[];
};

// Recognize a complete status request. Question words and punctuation alone
// also introduce objections like "Who said this could be merged?".
function progressReportOrInquiry(directive: string) {
  const report = directive
    .replaceAll("’", "'")
    .replace(/^(?:do you know (?:if |whether )?|explain |tell me |show me )/u, "")
    .replace(/^how's /u, "how is ")
    .replace(
      /\b(?:(?:pr|pull request) #?\d+|(?:task|step) #?(?:\d+|[a-z]\d*))\b|#\d+\b/gu,
      "target",
    )
    .replace(/(?:both )?target and target/gu, "target");

  const status = report.replace(
    /\b(?:the )?(?:merge|push|build|review|ci|tests?|checks|(?:other )?workers?|it|they)\b/gu,
    "target",
  );
  if (
    /^(?:(?:give me |get )?(?:an? )?(?:status|update|progress)(?: report)?(?: (?:on |of |for )?(?:target|\d+))?|(?:target|\d+) (?:status|update|progress))$/u.test(
      status,
    ) ||
    /^(?:any (?:news|updates?|progress)(?: on target)?|what about (?:the (?:checks|status|progress) (?:on|of|for) )?(?:target|\d+|ci|tests|checks))$/u.test(
      report,
    ) ||
    /^(?:what(?:'s| is) (?:next|blocking target|the (?:status|progress) of target)|how (?:is|are) target|how long is the wait for target|what happens(?: to target)? after target(?: passes)?)$/u.test(
      status,
    ) ||
    /^(?:check on target|check (?:the )?status of target|thanks? for the update(?: on (?:target of )?target)?|target passed)$/u.test(
      status,
    ) ||
    /^(?:has|have) target (?:been )?(?:merged|pushed|passed|finished|failed|started|landed|completed|accepted|run)(?: target)?(?: yet)?$/u.test(
      status,
    ) ||
    /^(?:(?:(?:why|how) )?(?:is|are)(?:n't)? target|why target (?:is|are)(?:n't)?) (?:not (?:yet )?)?(?:merged|pushed|accepted|started|ready|done|running|going|doing|blocked|finished|passing|failing|green|pending|cancell?ed|revoked|withdrawn|paused|on hold)(?: yet| now)?$/u.test(
      status,
    )
  )
    return true;
  return (
    /^target is (?:merged|pushed)$/u.test(report) ||
    /^target (?:is not|isn't|hasn't been) (?:merged|pushed|accepted|started)(?: yet)?$/u.test(
      report,
    ) ||
    /^(?:what did (?:the )?(?:reviewer|worker|lead) say|what should i look at first|(?:which|what) branch are (?:we|you) (?:merging into|pushing to))$/u.test(
      report,
    ) ||
    /^(?:when (?:will|can) (?:you|we)|did (?:you|we)) (?:merge|push|start|accept) (?:it|target)(?: yet)?$/u.test(
      report,
    ) ||
    /^(?:did the (?:merge|push) go through|did you (?:call off the (?:merge|push)|wait for ci before (?:merging|pushing))|have you (?:merged|pushed) (?:it|target)(?: yet)?)$/u.test(
      report,
    ) ||
    (/^summarize (?:what changed|it(?: for me)?|(?:the )?(?:[\w-]+ ){0,3}changes)$/u.test(report) &&
      !/\b(?:not|don't|never|without|before|first|but|instead)\b/u.test(report) &&
      !withdrawalVerb.test(report))
  );
}

const withdrawalVerb =
  /\b(?:scratch|belay|undo|scrap|revert|stop(?:s|ped|ping)?|cancel(?:s|l?(?:ed|ing))?|paus(?:e[ds]?|ing)|revok(?:e[ds]?|ing)|unapprov(?:e[ds]?|ing)|withdraw(?:s|n|ing)?|withdrew|hold(?:s|ing)?|held|skip(?:s|ped|ping)?|park(?:s|ed|ing)?|shelv(?:e[ds]?|ing)|exclude|abort|ignore|retract(?:s|ed|ing)?|rescind(?:s|ed|ing)?|disregard|forget(?! to )|rethink|defer|delay|postpone|leave|drop|kill|unmerge)\b/u;

// An instruction with its own object ("stop the server") is not a bare stop.
function withdrawsDecision(text: string, scoped: boolean) {
  const verb = withdrawalVerb.exec(text);
  if (!verb) return false;
  if (scoped) return true;
  const rest = text.slice(verb.index + verb[0].length).trimStart();
  return (
    !rest ||
    withdrawalVerb.exec(rest)?.index === 0 ||
    /^[,:-]|^(?:please|now|right|immediately|off|up|on(?!, (?:i|we) also )|your horses|for|until|because|while|before|as|i|we|there|something|what|(?:a|one) (?:minute|moment|bit|second|while))\b/u.test(
      rest,
    )
  );
}

const objection =
  /\b(?:wrong|broken|crash(?:es|ed)?|bugs?|regressions?|problems?|issues?|errors?|security hole|unsafe|risky|fail(?:s|ed|ing|ure)?|premature|mistake|frozen|freeze|needs? (?:more |another )?(?:work|changes?|fixes|review|pass|look)|can wait|postponing)\b/u;

// A mention identifies where an objection would apply. On its own it changes nothing.
function changesDecision(directive: string, scoped: boolean) {
  const text = directive
    .replaceAll("’", "'")
    .replace(/\bdont\b/gu, "don't")
    .replace(/^(?:can|could|should) we /u, "");
  if (withdrawsDecision(text, scoped)) return true;

  // A direct refusal or pause can stand alone without repeating the target.
  if (
    /^(?:no(?:pe)?|nah)(?:$|,? (?:no|stop|cancel|wait|i|we|please|don't|keep|not)\b)/u.test(text) ||
    /^(?:(?:maybe|probably|definitely|absolutely) )?not\b(?! (?:a problem|an issue|bad)\b)/u.test(
      text,
    ) ||
    /^(?:don't|do not)(?:$| (?:proceed|continue|ship|deploy|go ahead|thanks|yet|now|today|please)\b)/u.test(
      text,
    ) ||
    /^(?:nvm|never ?mind|wait(?! time)|hang on|freeze|(?:give me )?(?:a|one) (?:minute|moment|sec|second)|are we sure about this)\b/u.test(
      text,
    ) ||
    /\b(?:halt|stand down|do nothing|sleep on it|spoke too soon|second thoughts|don't think so|rather not|(?:rather|prefer) you (?:did|would)n't|take (?:it|that|this) back|call (?:it |this |that |them )?off)\b/u.test(
      text,
    ) ||
    /\b(?:no (?:more )?(?:deploys?|releases?|merges?|merging|push(?:es|ing)?)|(?:code|release|deployment|merge) freeze|release window (?:is )?closed|nothing should (?:land|ship))\b/u.test(
      text,
    ) ||
    /^(?:(?:i|we)(?:'m|'re| am| are) )?(?:not (?:so |too )?(?:ready|sure|certain)|unsure)(?: anymore| now| yet)?$/u.test(
      text,
    )
  )
    return true;

  // A new prerequisite or a problem with the work can also suspend consent.
  if (
    /^(?:go ahead (?:only )?(?:if|when|after|once|unless)|(?:if|once|when|after) .+, go ahead|make sure (?:the )?(?:ci|checks|tests)|check with (?:me|us)|(?:let me )?(?:double-check|check something|think about it)|(?:(?:i|we) need )?(?:another look|a second opinion))\b/u.test(
      text,
    ) ||
    /\b(?:first|before (?:starting|merging|pushing|landing|you (?:start|begin|merge|push)))$/u.test(
      text,
    ) ||
    (objection.test(text) &&
      /^(?:(?:i|we)(?:'ve| have)? (?:just )?(?:found|noticed|spotted|see|saw|made)|there(?:'s| is| are)|something|(?:the )?(?:build|checks?|tests?|ci|review|pr|pull request))\b/u.test(
        text,
      )) ||
    /\b(?:does not|doesn't) (?:look|seem|feel) right\b/u.test(text)
  )
    return true;

  if (!scoped) return false;
  return (
    /\b(?:\w+n't|cannot|no longer|never|not|no more|against|abandon|reject|close|request changes|send .+ back|keep .+ (?:open|out of))\b/u.test(
      text,
    ) ||
    objection.test(text) ||
    /\b(?:remove|back out|off the table|except|(?:everything|all|both) but)\b/u.test(text) ||
    /\b(?:before|first|until|unless|only|later|tomorrow|next (?:week|month|time)|another day|manually|myself|without (?:asking|approval)|instead)\b/u.test(
      text,
    ) ||
    /\b(?:who (?:said|authorized|approved)|did i (?:say|authorize|approve)|how (?:can|could) you|(?:i(?:'ll| will)|let me|i(?:'m| am) going to) (?:handle|do|merge|push|publish|start|accept|land|cherry[- ]pick))\b/u.test(
      text,
    )
  );
}

// A pronoun can be the subject of an objection or the object of a decision.
// In "fix it" and "run all of them" the verb instead points to separate work.
function decisionReference(action: string) {
  if (
    /^(?:they|both|these|those)(?: both| all)? (?:are|aren['’]t|should|shouldn['’]t|can|can['’]t|must|need|have|look|seem)\b/u.test(
      action,
    ) ||
    /\b(?:the team|approvals|requests|decisions|(?:both|all) (?:tasks|work))$/u.test(action)
  )
    return "group";
  if (
    /^(?:it|this|that)(?:['’]s| (?:has|had|looks|seems|is|was|needs|still|should|can|must|will|would break|fails?|failed|breaks|broke|(?:is|was|ca|does|should|would|did|wo)n['’]?t))\b/u.test(
      action,
    ) ||
    /\b(?:that|this) (?:has|had|looks|seems|is|was|branch|pr|merge|push|one|thought)\b/u.test(
      action,
    ) ||
    /\b(?:think|thought|sure|believe|noticed|realized) it\b/u.test(action) ||
    /\b(?:my|the) (?:last|previous) (?:message|request|one|approval)\b/u.test(action)
  )
    return "singular";

  for (const [, negative, verb, object] of action.matchAll(
    /\b(?:(don['’]?t|do not|never) )?([\w-]+) (it|them|anything|everything|(?:all|both|any) of (?:them|these|those)|(?:this|that|these|those|both|all|any)(?=$|,| (?:back|off|again|myself|first|please|for now|now|until|yet|anymore|can wait|over|open|on hold|thanks|later|tomorrow|next)\b))\b/gu,
  )) {
    if (
      negative ||
      withdrawalVerb.test(verb!) ||
      /^(?:merge|merging|land|push|pushing|publish|start|accept|approve|ship|cherry-pick|do|handle|reject|close|revert|reconsider|take|put|keep|call|off|want|mean|about|not|never|nvm|mind|nevermind)$/u.test(
        verb!,
      )
    )
      return /^(?:it|this|that)$/u.test(object!) ? "singular" : "group";
  }
}

function neutralFollowup(directive: string) {
  const report = directive.replace(/^(?:thanks|great|nice work), /u, "");
  if (/,|\b(?:but|instead|unless|except|first|before|after|only|until)\b/u.test(report)) {
    // A task can be the scope of a separate implementation instruction.
    return /^for (?:task|step) #?\S+, (?:use|cache|add|update|write|fix|implement) [^,]+$/u.test(
      report,
    );
  }
  return (
    /^(?:(?:the )?(?:checks|tests) for )?(?:(?:task|step|pr|pull request) )?#?\S+ (?:looks (?:good|great)|is (?:ready|pending|merged|pushed|running|passing|green)|passed(?: with no issues)?|ready yet)$/u.test(
      report,
    ) ||
    /^(?:(?:is|are) there (?:any |a |an )?|(?:(?:(?:i|we) found|there (?:are|is)) )?no )(?:issues?|problems?|errors?|bugs?|regressions?|failures?)(?: (?:with|in|on|for) (?:pr|task|step|pull request) #?\S+)?$/u.test(
      report,
    ) ||
    /^(?:remove|fix|update|add|write) (?:the |an? )?(?:unused )?(?:imports?|typos?|tests?|docs|comments?) (?:from|in|on|for) (?:task|step|pr|pull request) #?\d+$/u.test(
      report,
    ) ||
    /^(?:nice|great|good) work on (?:task|step|pr|pull request) #?\S+$/u.test(report) ||
    /^don['’]?t forget to (?:update|write|add|fix) .+ for (?:task|step|pr|pull request) #?\S+$/u.test(
      report,
    )
  );
}

function pendingConflict(
  body: string,
  plan: TeamleadStoredPlan,
  session: TeamleadSession,
  context: MergeContext,
): Conflict | undefined {
  const text = body.replace(/[.!?]+$/u, "");
  const directive = text
    .replace(/^status\s*:\s*/u, "")
    .replace(/^wait,? (?=(?:what|when|where|why|who|how|which|is|are|has|have|did|does)\b)/u, "")
    .replace(
      /^(?:(?:sorry|hmm|whoa|actually|on (?:second thoughts?|(?:further )?reflection)|but|please|(?:what if|how about) we|let['’]s|(?:i|we) (?:want|need) (?:you )?to|i['’]d like (?:you )?to|(?:can|could|will|would) you|why (?:don['’]?t (?:we|you)|not))[, ]+)+/u,
      "",
    );
  if (
    progressReportOrInquiry(directive) ||
    /^status\s*:\s*(?:(?:pr|task|step|pull request) )?#?\d+$/u.test(text)
  )
    return;
  const planEdit =
    /^(?:the )?(?:reviewer|worker) should /u.test(directive) ||
    (/^(?:also )?(?:change|replace|use|switch|drop|remove|add|include|revise|make|set|have|give|let)\b/u.test(
      directive,
    ) &&
      /\b(?:workers?|reviewers?|models?|effort|tasks?|steps?|parallelism|objective|scope|brief)\b/u.test(
        text,
      ));

  // Scope a conditional instruction to the action, not the prerequisite.
  // "Merge #19 only after #21 passes CI" must leave approval for #21 alone.
  const action = directive
    .replace(/^(?:only )?(?:if|when|once|after|unless|provided that) [^,]+, /u, "")
    .replace(/ (?:only with|(?:only )?(?:if|when|after|once|until|unless|provided that)) .+$/u, "");
  if (
    action !== directive &&
    /^(?:summarize|explain|show me|tell me) /u.test(action) &&
    progressReportOrInquiry(action)
  )
    return;
  const operations = [
    ...(/\b(?:(?:un)?merg(?:e[ds]?|ing)|land(?:ing)?(?! page\b))\b/u.test(action) ? ["merge"] : []),
    ...(/\b(?:push(?:es|ed|ing)?|publish(?:ed|ing)?|publication)\b/u.test(action) ? ["push"] : []),
    ...(/\bcherry[- ]pick(?:ing)?\b/u.test(action) ? ["cherry-pick"] : []),
    ...(/\b(?:start(?:ing)?|plan)\b/u.test(action) ? ["plan"] : []),
    ...(/\b(?:accept(?:ing|ance)?|retry|recheck inputs|assign|reserve question|release question|answer question|(?:take|release) control)\b/u.test(
      action,
    )
      ? ["exact"]
      : []),
  ];
  const standaloneCondition =
    /^(?:only (?:if|when|with|after|once)|unless|provided that) [^,]+$/u.test(directive) ||
    /^(?:if|when|once|after|until|wait for) [^,]+ (?:first|pass(?:es)?|succeed(?:s)?|finish(?:es)?|complete(?:s)?|is green|are green)$/u.test(
      directive,
    ) ||
    /^wait for (?:(?:the|my) )?(?:ci|tests|checks|review|approval|confirmation)$/u.test(directive);
  if (standaloneCondition && !operations.length)
    return { operations, tasks: [], reference: "context" };

  const replacement =
    /\b(?:i meant|not that one|wrong (?:one|chat|target)|changed my mind)\b/u.test(text) ||
    (/\binstead\b/u.test(text) && (operations.length > 0 || /#\d+/u.test(text)));

  // Restrict an existing group without minting an approval or changing its conditions.
  const restriction =
    /^(?:(?:only|just) (?:merge |land )?|(?:merge|land) (?:only|just) )(.+?)(?:,? not (.+))?$/u.exec(
      directive,
    );
  if (restriction && !replacement) {
    const keep = namedMergeTasks(restriction[1]!, context);
    const exclude = restriction[2] ? referencedTasks(restriction[2], plan, session) : [];
    if (keep) return { operations: ["merge"], tasks: exclude, keep };
  }

  const tasks = referencedTasks(action, plan, session);
  if (planEdit && !tasks.length) return { operations: ["plan"], tasks: [] };
  if (
    !tasks.length &&
    !replacement &&
    /(?:\b(?:task|step|item|pr|pull request)\s*#?|#)\d+\b/u.test(action)
  )
    return;

  if (/^(?:halt|stop|stand down|freeze|do nothing|don['’]?t ship|do not ship)$/u.test(action))
    return { operations: [], tasks: [] };
  if (
    !replacement &&
    !planEdit &&
    !operations.length &&
    !withdrawalVerb.test(directive) &&
    neutralFollowup(directive)
  )
    return;

  const reference = decisionReference(action);
  const scoped =
    !!tasks.length ||
    !!operations.length ||
    !!reference ||
    /\b(?:approvals?|approve|permission|consent|authorization|(?:my|the|that|this) (?:request|decision|change|patch|diff))\b/u.test(
      action,
    );
  const revisedAction =
    operations.length > 0 &&
    (tasks.length > 0 ||
      !!reference ||
      /^(?:merge|land|push|publish|start|accept)$/u.test(action)) &&
    (action !== directive || /\b(?:into|to) (?:refs\/heads\/)?[\w/-]+$/u.test(action));
  const control =
    operations.includes("exact") &&
    /^(?:accept|retry|assign|recheck inputs|(?:reserve|release|answer) question|(?:take|release) control)\b/u.test(
      action,
    );
  if (
    !replacement &&
    !planEdit &&
    !revisedAction &&
    !control &&
    !changesDecision(directive, scoped)
  )
    return;

  if (tasks.length) return { operations, tasks, ...(replacement && { reference: "context" }) };
  if (reference === "group" || (operations.length && !reference && !replacement))
    return { operations, tasks: [] };
  return { operations, tasks: [], reference: reference ?? "context" };
}

const fingerprint = (body: string) =>
  Digest.Digest.use((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(body))).pipe(
    Effect.map(Hex.encode),
    Effect.provide(Digest.layerWebCrypto),
  );
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeTargets = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeConsent = Schema.decodeEffect(Schema.fromJsonString(TeamleadMergeConsent));
export const recordSubmission = Effect.fn("TeamleadChat.recordSubmission")(function* (
  sql: SqlClient.SqlClient,
  leadId: ThreadId,
  commandId: CommandId,
  read: typeof readTeam,
) {
  const input = yield* submission;
  if (!input || input.threadId !== leadId || input.commandId !== commandId) return;
  const body = input.text.trim();
  if (!body) return;
  const duplicate =
    yield* sql`SELECT 1 FROM teamlead_human_messages WHERE message_id=${input.messageId}`;
  if (duplicate.length) return;
  const [row] = yield* sql<{
    environmentId: EnvironmentId;
  }>`SELECT environment_id AS environmentId FROM teamlead_sessions WHERE lead_id=${leadId}`;
  if (!row) return;
  const scope = { environmentId: row.environmentId, leadThreadId: leadId };
  const team = yield* read(sql, scope);
  if (!team?.plan) return;
  const { session, plan } = team;
  const reply = input.replies?.[0];
  const [previous] = yield* sql<{ role: string; text: string; id: string; updated: string }>`
    SELECT m.role,json_extract(m.payload_json,'$.text') AS text,m.message_id AS id,m.updated_at AS updated
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_messages own ON own.thread_id=m.thread_id AND own.message_id=${input.messageId}
    WHERE m.thread_id=${leadId} AND m.rowid<own.rowid AND m.updated_at<=own.created_at
      AND ${reply ? sql`m.message_id=${reply.messageId}` : sql`m.rowid=(SELECT max(rowid) FROM orchestration_v2_projection_messages WHERE thread_id=${leadId} AND rowid<own.rowid)`}
      AND m.role IN ('user','assistant') AND NOT m.streaming`;
  const prior = previous?.role === "assistant" ? previous : undefined;
  const validReply =
    !reply ||
    (input.replies?.length === 1 &&
      reply.threadId === leadId &&
      reply.environmentId === scope.environmentId &&
      prior?.text.slice(reply.start, reply.end) === reply.text);
  const canApprove = input.canApprove && validReply;
  const context = submissionContext(
    session,
    input.messageId,
    new Map(plan.tasks.map((t) => [t.taskId, t.title])),
    validReply ? prior?.text : undefined,
  );
  const decision =
    canApprove &&
    decideMerge({
      context,
      session,
      message: { ...input, body: input.text, usedBy: null },
      observations: context.choices,
    });
  const merge = decision
    ? {
        bindings: decision.bindings,
        revision: decision.revision,
        condition: decision.condition,
        exact: decision.exact,
        deferCi: decision.deferCi,
      }
    : undefined;
  const landing = canApprove
    ? session.tasks.find(
        (t) =>
          t.landingCheck &&
          (t.landingCheck.target.operation !== "merge" ||
            (!t.landingCheck.target.pullNumber &&
              !t.landingCheck.target.repositoryId.startsWith("local:"))) &&
          body === decisionWords({ _tag: "authorizeLanding", target: t.landingCheck.target }),
      )?.landingCheck?.target
    : undefined;
  const planResponse =
    !merge && planReply(body, session.proposedPlanVersion ?? session.planVersion);
  const planDecision = !!planResponse || /^decline plan /iu.test(body);
  const operation = merge ? "merge" : (landing?.operation ?? (planDecision ? "plan" : "exact"));
  const targets =
    merge?.bindings.map((b) => b.target.result.taskId) ?? (landing ? [landing.result.taskId] : []);
  const conflicts: Conflict[] =
    targets.length || (canApprove && planDecision)
      ? [{ operations: [operation], tasks: targets }]
      : body
          .toLowerCase()
          .replace(/\s+/gu, " ")
          .split(/(?<=[.!?;]) /u)
          .map((sentence) => pendingConflict(sentence, plan, session, context))
          .filter((conflict) => conflict !== undefined);
  if (conflicts.length) {
    // Pending messages are bounded per lead. Resolve focus before deleting anything, so a
    // correction cannot slide backwards to a second independent decision in the same transaction.
    const rows = yield* sql<{ id: string; operation: string | null; targets: string }>`
      SELECT message_id AS id,json_extract(decision_json,'$.operation') AS operation,
        coalesce(json_extract(decision_json,'$.targets'),'[]') AS targets
      FROM teamlead_human_messages WHERE lead_id=${leadId} AND used_by IS NULL`;
    const pending = [];
    for (const row of rows) {
      const tasks = yield* decodeTargets(row.targets);
      pending.push({ ...row, tasks, remaining: new Set(tasks) });
    }
    const remove = new Set<string>();
    const focus = new Set<string>(context.focus);
    for (const { operations, tasks, reference, keep } of conflicts) {
      const related = pending.filter(
        ({ operation }) => !operations.length || (operation && operations.includes(operation)),
      );
      // Only a singular reference can point to the immediately preceding human
      // decision. Without that or a specific prompt, hold all plausible matches.
      const preceding =
        reference === "singular" && !reply && previous?.role === "user"
          ? related.find((row) => row.id === previous.id)
          : undefined;
      const unresolved = reference && !focus.size && !preceding;
      for (const row of related) {
        if (
          (!tasks.length && !reference && !keep) ||
          unresolved ||
          row === preceding ||
          (tasks.length && row.operation === "plan")
        ) {
          remove.add(row.id);
          continue;
        }
        const narrow = keep && row.tasks.some((id) => keep.includes(id));
        for (const id of row.tasks) {
          if (
            tasks.includes(id) ||
            (reference && focus.has(id)) ||
            (narrow && !keep.includes(id))
          ) {
            if (row.operation === "merge") row.remaining.delete(id);
            else remove.add(row.id);
          }
        }
      }
    }
    // Keep the original bindings immutable. Only shrink the eligible subset, including
    // when a later message supersedes one member of a still-pending batch.
    for (const row of pending) {
      if (row.remaining.size === row.tasks.length || remove.has(row.id)) continue;
      if (!row.remaining.size) remove.add(row.id);
      else
        yield* sql`UPDATE teamlead_human_messages
        SET decision_json=json_set(decision_json,'$.targets',json(${yield* encodeSnapshot([...row.remaining])}))
        WHERE lead_id=${leadId} AND message_id=${row.id} AND used_by IS NULL`;
    }
    if (remove.size)
      yield* sql`DELETE FROM teamlead_human_messages WHERE lead_id=${leadId} AND used_by IS NULL
        AND message_id IN (SELECT value FROM json_each(${yield* encodeSnapshot([...remove])}))`;
  }
  if (
    !canApprove ||
    (planResponse === "short" && (!prior || competingPlanDecision(session, plan))) ||
    (!targets.length &&
      !planDecision &&
      !/^(?:decline|halt|resume|take|release|retry|cancel|revoke|assign|accept|reserve|answer|set|recheck)\b/iu.test(
        body,
      ))
  )
    return;
  const epoch = (yield* readEpochs(sql, [leadId]))[0]!;
  const snapshot = yield* encodeSnapshot({
    operation,
    targets: operation === "exact" ? referencedTasks(body, plan, session) : targets,
    merge,
    plan: planDecision,
    ...(prior &&
      (planResponse === "short" || (decision && decision.usesPrompt)) && {
        prior: { id: prior.id, updated: prior.updated },
      }),
  });
  yield* sql`INSERT INTO teamlead_human_messages(message_id,lead_id,session_id,project_id,revision,body,decision_json,stop_epoch)
    SELECT m.message_id,m.thread_id,${input.sessionId},t.project_id,s.revision,${yield* fingerprint(input.text)},${snapshot},${epoch.stop}
    FROM orchestration_v2_projection_messages m JOIN teamlead_sessions s ON s.lead_id=m.thread_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
    WHERE m.thread_id=${leadId} AND m.message_id=${input.messageId} AND m.role='user'
    AND json_extract(m.payload_json,'$.text')=${input.text}
    AND json_extract(m.payload_json,'$.createdBy')='user'
    AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
    AND json_extract(m.payload_json,'$.context.guest') IS NULL
    AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
    AND json_extract(m.payload_json,'$.notification') IS NULL
    AND json_extract(m.payload_json,'$.delegatedCompletion') IS NULL
    ON CONFLICT(message_id) DO NOTHING`;
  yield* sql`DELETE FROM teamlead_human_messages WHERE rowid IN (
    SELECT rowid FROM teamlead_human_messages WHERE lead_id=${leadId} AND used_by IS NULL ORDER BY rowid DESC LIMIT -1 OFFSET 64)`;
});

// A landing retry needs its original citation to match the receipt. A consumed message
// can never authorize a new command, even if the same command id is supplied.
export const latestMessage = Effect.fn("TeamleadChat.latestMessage")(function* (
  sql: SqlClient.SqlClient,
  { scope, action, expectedRevision, commandId }: TeamleadCommand,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const revision = revalidates(action)
    ? sql`h.revision<=${expectedRevision}`
    : sql`h.revision=${expectedRevision}`;
  const [row] = yield* sql<{
    messageId: MessageId;
    sessionId: string;
    subject: string;
    body: string;
    usedBy: string | null;
    revision: number;
    consent: string | null;
    targets: string;
    fingerprint: string;
  }>`
    SELECT json_extract(h.decision_json,'$.targets') AS targets,json_extract(h.decision_json,'$.merge') AS consent,a.subject,h.message_id AS messageId,h.session_id AS sessionId,json_extract(m.payload_json,'$.text') AS body,h.body AS fingerprint,h.revision,h.used_by AS usedBy
    FROM teamlead_human_messages h
    JOIN orchestration_v2_projection_messages m ON m.thread_id=h.lead_id AND m.message_id=h.message_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=h.lead_id AND t.project_id=h.project_id
    JOIN orchestration_v2_projection_runs r ON r.thread_id=m.thread_id AND r.run_id=m.run_id
    AND r.status IN ('preparing','starting','running','waiting','completed')
    JOIN auth_sessions a ON a.session_id=h.session_id
    WHERE h.lead_id=${scope.leadThreadId}
    AND (h.used_by=${commandId} OR (h.used_by IS NULL
      AND h.stop_epoch=coalesce((SELECT stop_epoch FROM teamlead_delivery_fences WHERE thread_id=h.lead_id),0)
      AND (json_extract(h.decision_json,'$.prior') IS NULL OR EXISTS(
        SELECT 1 FROM orchestration_v2_projection_messages prior WHERE prior.thread_id=h.lead_id
        AND prior.message_id=json_extract(h.decision_json,'$.prior.id')
        AND prior.updated_at=json_extract(h.decision_json,'$.prior.updated')))
      AND ${revision} AND ${
        action._tag === "authorizeLanding"
          ? sql`coalesce(json_extract(h.decision_json,'$.operation'),${action.target.operation})=${action.target.operation} AND EXISTS(SELECT 1 FROM json_each(h.decision_json,'$.targets') WHERE value=${action.target.result.taskId})`
          : action._tag === "approveAndStart"
            ? sql`h.rowid=(SELECT max(rowid) FROM teamlead_human_messages WHERE lead_id=h.lead_id AND revision=h.revision AND json_extract(decision_json,'$.plan')=1)`
            : sql`(trim(json_extract(m.payload_json,'$.text'))=${decisionWords(action) ?? ""} OR trim(json_extract(m.payload_json,'$.text'))=${(decisionWords(action) ?? "") + "."})`
      }))
    AND a.revoked_at IS NULL AND a.expires_at>${now}
    AND EXISTS (SELECT 1 FROM json_each(a.scopes) WHERE value=${AuthOrchestrationOperateScope})
    AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.interaction_mode!='plan'
    AND json_extract(t.payload_json,'$.teamleadRole')='lead'
    AND m.role='user'
    AND json_extract(m.payload_json,'$.createdBy')='user'
    AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
    AND json_extract(m.payload_json,'$.context.guest') IS NULL
    AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
    AND json_extract(m.payload_json,'$.notification') IS NULL
    AND json_extract(m.payload_json,'$.delegatedCompletion') IS NULL
    ORDER BY h.used_by IS ${commandId} DESC,h.rowid DESC LIMIT 1`;
  if (
    row &&
    (row.fingerprint === (yield* fingerprint(row.body)) ||
      (row.usedBy !== null && row.fingerprint === row.body)) &&
    canApproveTeamlead({ subject: row.subject, scopes: [AuthOrchestrationOperateScope] })
  ) {
    if (!row.consent) return { ...row, merge: undefined };
    const consent = yield* decodeConsent(row.consent);
    const targets = yield* decodeTargets(row.targets);
    const bindings = consent.bindings.filter((b) => targets.includes(b.target.result.taskId));
    if (bindings.length && bindings.length === targets.length)
      return { ...row, merge: { ...consent, bindings } };
  }
});

export function revalidates(action: TeamleadCommand["action"]) {
  return "planVersion" in action || decisionTask(action) !== undefined;
}

function decisionTask(action: TeamleadCommand["action"]) {
  if ("attempt" in action) return action.attempt.taskId;
  if ("result" in action) return action.result.taskId;
  if ("target" in action) return action.target.result.taskId;
  if (action._tag === "recheckInputs") return action.taskId;
  return undefined;
}

// Check every member of the original decision at preview and again in the write transaction.
export const unchangedDecision = Effect.fn("TeamleadChat.unchangedDecision")(function* (
  sql: SqlClient.SqlClient,
  { scope, action, expectedRevision }: TeamleadCommand,
  message: { revision: number; merge: TeamleadMergeConsent | undefined },
  session: TeamleadSession | null,
) {
  if (
    !session ||
    !Equal.equals(session.scope, scope) ||
    message.revision > expectedRevision ||
    expectedRevision > session.revision
  )
    return false;
  if ("planVersion" in action) {
    if (action._tag === "halt" || action._tag === "resume") {
      if (
        !session.startApproval ||
        session.planVersion !== action.planVersion ||
        !!session.halted !== (action._tag === "resume")
      )
        return false;
    } else if (
      action.planVersion !==
      (session.startApproval ? session.proposedPlanVersion : session.planVersion)
    )
      return false;
    if (message.revision === session.revision) return true;
    // Only worker progress and landing activity can intervene. Even a restored
    // proposal, permission or control state must invalidate the old decision.
    const [row] = yield* sql<{ preserved: number }>`
      SELECT count(*) AS preserved FROM teamlead_history
      WHERE environment_id=${scope.environmentId} AND lead_id=${scope.leadThreadId}
        AND revision > ${message.revision} AND revision <= ${session.revision}
        AND (json_extract(entry_json,'$.change._tag') IN ('attempt','reviewGate','retryHeld','verification','delivery','landingCheck')
          OR (json_extract(entry_json,'$.change._tag')='command'
            AND json_extract(entry_json,'$.change.action._tag') IN ('review','accept','checkLanding','authorizeLanding','revokeLanding')))`;
    return row?.preserved === session.revision - message.revision;
  }
  if (action._tag === "authorizeLanding") {
    if (session.halted) return false;
    for (const { target } of message.merge?.bindings ?? [action]) {
      const task = session.tasks.find((t) => t.taskId === target.result.taskId);
      if (
        !task ||
        userControlled(task) ||
        !accepted(task) ||
        task.inputsChanged ||
        !Equal.equals(task.acceptedResult, target.result) ||
        task.landingCheck?.status !== "ready" ||
        task.landingCheck.landing ||
        !Equal.equals(task.landingCheck.target, target) ||
        (task.landingAuthorization && !task.standingLanding) ||
        !(yield* targetUnchangedSince(sql, session, task.taskId, message.revision))
      )
        return false;
    }
    return true;
  }
  const taskId = decisionTask(action);
  const task = session.tasks.find((t) => t.taskId === taskId);
  if (!task) return false;
  if (
    "attempt" in action &&
    !matchesAttempt(task.currentAttempt, action.attempt) &&
    !matchesAttempt(task.reviewGate?.reviewer ?? null, action.attempt)
  )
    return false;
  if (
    "result" in action &&
    (!matchesAttempt(task.currentAttempt, action.result) ||
      task.currentAttempt.resultSha !== action.result.resultSha)
  )
    return false;
  if (action._tag === "revokeLanding" && !Equal.equals(task.landingAuthorization, action.target))
    return false;
  return yield* targetUnchangedSince(sql, session, task.taskId, message.revision);
});

// Account for every revision. Changing a target or authority and restoring it cannot revive consent.
export const targetUnchangedSince = Effect.fn("TeamleadChat.targetUnchangedSince")(function* (
  sql: SqlClient.SqlClient,
  session: TeamleadSession,
  taskId: TeamleadSession["tasks"][number]["taskId"],
  messageRevision: number,
) {
  const { environmentId, leadThreadId } = session.scope;
  if (stopped((yield* readEpochs(sql, [leadThreadId]))[0])) return false;
  if (messageRevision === session.revision) return true;
  const [row] = yield* sql<{ preserved: number }>`
    SELECT count(*) AS preserved FROM teamlead_history
    WHERE environment_id=${environmentId} AND lead_id=${leadThreadId}
      AND revision > ${messageRevision} AND revision <= ${session.revision}
      AND (
        (json_extract(entry_json,'$.change._tag')='command'
          AND json_extract(entry_json,'$.change.action._tag') IN ('checkLanding','authorizeLanding','revokeLanding')
          AND json_extract(entry_json,'$.change.action.target.result.taskId') != ${taskId}
          AND NOT EXISTS (SELECT 1 FROM json_each(entry_json,'$.change.actor.citation.merge.bindings') binding
            WHERE json_extract(binding.value,'$.target.result.taskId')=${taskId}))
        OR (json_extract(entry_json,'$.change._tag') IN ('attempt','reviewGate','retryHeld','inputConflict','verification','delivery')
          AND coalesce(json_extract(entry_json,'$.change.taskId'),json_extract(entry_json,'$.change.attempt.taskId')) != ${taskId})
        OR (json_extract(entry_json,'$.change._tag')='command'
          AND json_extract(entry_json,'$.change.action._tag') IN ('review','accept','acceptWithoutReview','retry','cancel','decide','attachReviewer','revokeReviewer','answerQuestion','reserveQuestion','releaseQuestion','recheckInputs','takeControl','releaseControl')
          AND coalesce(json_extract(entry_json,'$.change.action.taskId'),json_extract(entry_json,'$.change.action.result.taskId'),json_extract(entry_json,'$.change.action.review.result.taskId'),json_extract(entry_json,'$.change.action.attempt.taskId'),json_extract(entry_json,'$.change.action.decision.taskId')) != ${taskId})
        OR (json_extract(entry_json,'$.change._tag')='landingCheck'
          AND json_extract(entry_json,'$.change.check.target.result.taskId') != ${taskId})
      )`;
  return decisionRevisionMatches(
    messageRevision,
    session.revision,
    taskId,
    row ? [{ from: messageRevision, to: session.revision, taskId, preserved: row.preserved }] : [],
  );
});

// Never interpret a substring or a model's paraphrase as exact confirmation.
export function decisionWords(action: TeamleadCommand["action"]) {
  switch (action._tag) {
    case "approveAndStart":
      return "Approve plan " + action.planVersion;
    case "declineProposal":
      return "Decline plan " + action.planVersion;
    case "halt":
      return "Halt team";
    case "resume":
      return "Resume team";
    case "takeControl":
    case "releaseControl":
      return (
        (action._tag === "takeControl" ? "Take" : "Release") +
        " control of " +
        action.attempt.taskId +
        (action.attempt.attemptId.startsWith("review:") ? " reviewer" : " worker")
      );
    case "retry":
      return "Retry " + action.attempt.taskId + (action.notes ? " with notes " + action.notes : "");
    case "cancel":
      return "Cancel " + action.attempt.taskId;
    case "revokeReviewer":
      return "Revoke review for " + action.attempt.taskId;
    case "attachReviewer":
      return (
        "Assign " +
        action.policy.providerInstanceId +
        " " +
        action.policy.model +
        (action.policy.effort ? " effort " + JSON.stringify(action.policy.effort) : "") +
        " to review " +
        action.result.taskId +
        (action.policy.autoAccept ? " with automatic acceptance" : " with manual acceptance")
      );
    case "accept":
      return "Accept result " + action.result.taskId + " " + action.result.resultSha;
    case "acceptWithoutReview":
      return (
        "Accept without independent review " + action.result.taskId + " " + action.result.resultSha
      );
    case "reserveQuestion":
    case "releaseQuestion":
    case "answerQuestion": {
      const target = action.attempt.taskId + " " + action.question.requestId;
      if (action._tag === "reserveQuestion") return "Reserve question " + target;
      if (action._tag === "releaseQuestion") return "Release question " + target;
      const answers = Object.entries(action.answers);
      return (
        "Answer question " +
        target +
        " " +
        (answers.length === 1
          ? answers[0]![0] + " " + answers[0]![1]
          : JSON.stringify(action.answers))
      );
    }
    case "authorizeLanding":
    case "revokeLanding": {
      const t = action.target;
      return [
        action._tag === "authorizeLanding" ? "Authorize" : "Revoke",
        t.operation,
        ...(t.operation === "merge" && t.pullNumber ? ["PR #" + t.pullNumber] : []),
        t.result.taskId,
        t.result.resultSha,
        "to",
        t.repositoryId,
        t.destinationRef,
        "at",
        t.destinationTipSha ?? "new branch",
      ].join(" ");
    }
    case "setPermissions":
      return (
        "Set " +
        action.level +
        " permissions to " +
        action.mode.replace("-", " ") +
        " with " +
        action.retries +
        " retries" +
        (action.publication
          ? " for " + action.publication.repositoryId + " " + action.publication.mergeRef
          : "")
      );
    case "recheckInputs":
      return "Recheck inputs for " + action.taskId;
    default:
      return undefined;
  }
}

const spokenVersions = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

function planReply(body: string, version: number) {
  const reply = body
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/(?:\.|!{1,3})$/u, "")
    .trimEnd()
    .replace(/^(?:yes|ok|okay|looks good|sounds good)(?: ?[,.!] ?| )/u, "")
    .replace(/^please /u, "")
    .replace(/,? please$/u, "");
  const named =
    /^(?:(?:i )?approve|(?:approve and |go ahead and )?start|go ahead with|proceed with) (?:the )?plan (?:version |v|# ?)?(\d+|[a-z]+)$/u.exec(
      reply,
    );
  if (named) {
    return named[1] === String(version) || named[1] === spokenVersions[version - 1]
      ? "named"
      : undefined;
  }
  return /^(?:go ahead|start it|(?:approve|start|go ahead with|proceed with) the plan)$/u.test(
    reply,
  )
    ? "short"
    : undefined;
}

function competingPlanDecision(session: TeamleadSession, currentPlan: TeamleadStoredPlan | null) {
  if (!session.startApproval) return false;
  if (!currentPlan) return true;
  const progress = teamleadProgress(session, currentPlan);
  return session.tasks.some((task) => {
    const state = progress.tasks.get(task.taskId);
    return (
      state?.kind === "lead" ||
      state?.kind === "user" ||
      (task.landingCheck?.status === "ready" && !task.landingCheck.landing) ||
      task.currentAttempt?.questions.some((q) => q.status === "pending")
    );
  });
}

// A short reply needs a question about this version in the conversation itself.
// A pending plan alone cannot tell us what the person is saying "go ahead" to.
export const confirmsPlan = Effect.fn("TeamleadChat.confirmsPlan")(function* (
  sql: SqlClient.SqlClient,
  command: TeamleadCommand,
  message: { messageId: MessageId; body: string },
  session: TeamleadSession | null,
  currentPlan: TeamleadStoredPlan | null,
) {
  const { action } = command;
  if (
    action._tag !== "approveAndStart" ||
    !session ||
    session.halted ||
    action.planVersion !==
      (session.startApproval ? session.proposedPlanVersion : session.planVersion)
  )
    return false;
  const reply = planReply(message.body, action.planVersion);
  if (reply !== "short") return reply === "named";
  if (competingPlanDecision(session, currentPlan)) return false;
  const [prior] = yield* sql<{ text: string }>`
    SELECT json_extract(m.payload_json,'$.text') AS text
    FROM teamlead_human_messages h
    JOIN orchestration_v2_projection_messages m ON m.thread_id=h.lead_id
      AND m.message_id=json_extract(h.decision_json,'$.prior.id')
      AND m.updated_at=json_extract(h.decision_json,'$.prior.updated')
    WHERE h.message_id=${message.messageId} AND m.role='assistant' AND NOT m.streaming`;
  if (!prior) return false;
  if (prior.text.indexOf("?") !== prior.text.lastIndexOf("?")) return false;
  // A blank line ends a paragraph. A single line break can wrap a choice or negation.
  const question = prior.text
    .trim()
    .split(/\n[ \t\r]*\n|[.!]\s/u)
    .at(-1)!
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/^\*\*(.+)\*\*$/u, "$1");
  const match =
    /^(?:(?:shall|should) i |(?:do you want|would you like) me to )?(?:approve and start|start|go ahead with) plan (\d+)\?$/u.exec(
      question,
    );
  return match?.[1] === String(action.planVersion);
});

export function confirmsExact(quote: string, words: string) {
  return (
    quote === words ||
    (/^(?:Decline plan [0-9]+|(?:Halt|Resume) team)$/u.test(words) && quote === words + ".")
  );
}

export const invalidCitation = () =>
  new TeamleadError({
    code: "forbidden",
    message: "Use the matching explicit client message once for this unchanged decision.",
  });

export const consume = Effect.fn("TeamleadChat.consume")(function* (
  sql: SqlClient.SqlClient,
  command: TeamleadCommand,
  actor: TeamleadActor,
  session: TeamleadSession | null,
  currentPlan: TeamleadStoredPlan,
) {
  const citation = actor.citation;
  if (!citation) return;
  const message = yield* latestMessage(sql, command);
  const words = decisionWords(command.action);
  if (
    !message ||
    message.usedBy !== null ||
    actor.kind !== "user" ||
    actor.id !== message.sessionId ||
    citation.messageId !== message.messageId ||
    !words ||
    !Equal.equals(message.merge, citation.merge) ||
    (message.merge
      ? citation.quote !== message.body ||
        !message.merge.bindings.some(
          (b) =>
            command.action._tag === "authorizeLanding" &&
            Equal.equals(b.target, command.action.target),
        )
      : command.action._tag === "approveAndStart"
        ? citation.quote !== message.body ||
          !(yield* confirmsPlan(sql, command, message, session, currentPlan))
        : citation.quote !== message.body.trim() || !confirmsExact(citation.quote, words))
  )
    return yield* invalidCitation();
  if (
    revalidates(command.action) &&
    (actor.grant || !(yield* unchangedDecision(sql, command, message, session)))
  )
    return yield* invalidCitation();
  yield* sql`UPDATE teamlead_human_messages SET used_by=${command.commandId} WHERE message_id=${message.messageId}`;
});

// The orchestrator stages a person's answer and records the citation in the same commit.
export const answerCommit = Context.Reference<
  | {
      commandId: CommandId;
      threadId: ThreadId;
      requestId: string;
      record: Effect.Effect<void, TeamleadError>;
    }
  | undefined
>("t3/teamlead/answerCommit", { defaultValue: () => undefined });
