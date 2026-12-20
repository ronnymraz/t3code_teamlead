import type { MessageId, TeamleadActor, TeamleadCommand, TeamleadScope } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import type { clientSubmission } from "./TeamleadChat.ts";
import type { decideMerge } from "./TeamleadMergeDecision.ts";

type Merge = NonNullable<ReturnType<typeof decideMerge>>;
type Submission = Readonly<NonNullable<ReturnType<typeof clientSubmission>>>;
type Citation = NonNullable<TeamleadActor["citation"]>;

// One member per original binding. Keep the full approval (including its conditions)
// with its owner. These references can only restrict its use.
export type DecisionTarget = Pick<Merge, "scope" | "revision" | "actor"> & {
  readonly replyTo: Citation | null;
  readonly planVersion: number;
  readonly target:
    | TeamleadCommand["action"]
    | Merge["bindings"][number]
    | { readonly confirmation: string };
};

export type FollowUp = {
  readonly scope: TeamleadScope;
  readonly message: Submission;
  // Server sequence of the submission or edit, including edits back to identical text.
  readonly sequence: number;
  readonly candidates: readonly DecisionTarget[];
};

export type Interpretation = {
  // Only an explicit clarification of this message and edit can discharge its hold.
  readonly clarifies?: {
    readonly messageId: MessageId;
    readonly sequence: number;
    readonly targets: readonly DecisionTarget[];
  };
} & (
  | { readonly kind: "unrelated" }
  | {
      readonly kind: "withdraw" | "replace" | "ambiguous";
      readonly targets: readonly DecisionTarget[];
    }
  | {
      readonly kind: "condition";
      readonly targets: readonly DecisionTarget[];
      readonly require: NonNullable<Merge["condition"]>;
    }
  | {
      readonly kind: "narrow";
      readonly keep: readonly DecisionTarget[];
    }
);

type Entry = { readonly followUp: FollowUp; readonly interpretation?: Interpretation };
type History = readonly Entry[];

function includes(targets: readonly DecisionTarget[], target: DecisionTarget) {
  return targets.some((t) => Equal.equals(t, target));
}

function sameBatch(a: DecisionTarget, b: DecisionTarget) {
  return (
    "pullNumber" in a.target &&
    "pullNumber" in b.target &&
    a.target.target.operation === b.target.target.operation &&
    Equal.equals(a.actor, b.actor) &&
    a.revision === b.revision &&
    a.planVersion === b.planVersion &&
    Equal.equals(a.replyTo, b.replyTo)
  );
}

function valid(candidates: readonly DecisionTarget[], interpretation: Interpretation) {
  const { clarifies } = interpretation;
  if (
    clarifies &&
    (!clarifies.targets.length || !clarifies.targets.every((t) => includes(candidates, t)))
  )
    return false;
  if (interpretation.kind === "unrelated") return true;
  if (interpretation.kind === "narrow") {
    const { keep } = interpretation;
    const first = keep[0];
    return (
      !!first &&
      keep.every((t) => includes(candidates, t) && sameBatch(first, t)) &&
      candidates.some((t) => sameBatch(first, t) && !includes(keep, t))
    );
  }
  return (
    interpretation.targets.length > 0 &&
    interpretation.targets.every((t) => includes(candidates, t))
  );
}

// Stage the exact candidate snapshot in the submission transaction. An async result
// can fill only its own open entry. A retry cannot reopen or overwrite a resolution.
export function transition(history: History, event: Entry): History {
  const { followUp, interpretation } = event;
  const { scope, message, sequence, candidates } = followUp;
  if (
    message.threadId !== scope.leadThreadId ||
    candidates.some(
      (t) => !Equal.equals(t.scope, scope) || t.actor.citation.messageId === message.messageId,
    )
  )
    return history;
  const current = history.findLast(
    ({ followUp: f }) => Equal.equals(f.scope, scope) && f.message.messageId === message.messageId,
  );
  if (!interpretation) {
    if (current ? current.followUp.sequence >= sequence : !candidates.length) return history;
    return [...history, { followUp: structuredClone(followUp) }];
  }
  if (
    !current ||
    current.interpretation ||
    !Equal.equals(current.followUp, followUp) ||
    !valid(candidates, interpretation)
  )
    return history;
  return history.map((entry) =>
    entry === current
      ? { followUp: current.followUp, interpretation: structuredClone(interpretation) }
      : entry,
  );
}

// Recompute alongside the original eligibility checks at use. Edits supersede pending
// work, never a withdrawal or a condition. Only an explicit clarification resolves doubt.
export function restriction(history: History, target: DecisionTarget) {
  const pending = new Set<MessageId>();
  const ambiguous = new Map<MessageId, number>();
  const conditions = new Set<NonNullable<Merge["condition"]>>();
  for (const { followUp, interpretation } of history) {
    if (!Equal.equals(followUp.scope, target.scope)) continue;
    const { message, sequence } = followUp;
    pending.delete(message.messageId);
    if (!includes(followUp.candidates, target)) continue;
    if (!interpretation) {
      pending.add(message.messageId);
      continue;
    }
    const { clarifies } = interpretation;
    if (interpretation.kind === "narrow") {
      if (sameBatch(interpretation.keep[0]!, target) && !includes(interpretation.keep, target))
        return { kind: "withdraw" } as const;
    } else if (interpretation.kind !== "unrelated" && includes(interpretation.targets, target)) {
      if (interpretation.kind === "withdraw" || interpretation.kind === "replace")
        return { kind: "withdraw" } as const;
      if (interpretation.kind === "ambiguous") {
        ambiguous.set(message.messageId, sequence);
        continue;
      }
      if (interpretation.kind === "condition") conditions.add(interpretation.require);
    }
    if (
      clarifies &&
      clarifies.messageId !== message.messageId &&
      ambiguous.get(clarifies.messageId) === clarifies.sequence &&
      includes(clarifies.targets, target)
    )
      ambiguous.delete(clarifies.messageId);
  }
  if (pending.size || ambiguous.size) return { kind: "hold" } as const;
  if (conditions.size) return { kind: "condition", require: [...conditions] } as const;
  return { kind: "preserve" } as const;
}
