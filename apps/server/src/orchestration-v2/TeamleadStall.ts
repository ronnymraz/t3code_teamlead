import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
  TeamleadAttempt,
  TeamleadAttemptRef,
  TeamleadPlan,
  TeamleadScope,
  TeamleadSession,
  TeamleadTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import { accepted, active } from "./TeamleadProjection.ts";

export interface StallPolicy {
  /** Longest gap between meaningful activity before a working attempt counts as stalled. */
  readonly progressMs: number;
  /** Longest a tool call may run, measured from its start, before it counts as stalled. */
  readonly toolMs: number;
}

export const defaultStallPolicy: StallPolicy = {
  progressMs: 10 * 60_000,
  toolMs: 60 * 60_000,
};

export interface ProviderInterruption {
  readonly at: number;
  readonly cause: "error" | "detached";
  /** Set when the provider announced a retry; the attempt may still recover on its own. */
  readonly retryDelayMs: number | null;
}

/** What a child thread did lately, in epoch milliseconds. Rebuilt from turn items after a restart. */
export interface ChildActivity {
  readonly lastMeaningfulAt: number;
  readonly openTools: ReadonlyMap<TurnItemId, number>;
  readonly interruption: ProviderInterruption | null;
}

export const emptyActivity = (since: number): ChildActivity => ({
  lastMeaningfulAt: since,
  openTools: new Map(),
  interruption: null,
});

export type TaskCondition =
  | { readonly kind: "idle" }
  | { readonly kind: "ready" }
  | { readonly kind: "blocked-dependency"; readonly on: readonly TeamleadTaskId[] }
  | { readonly kind: "human-input"; readonly reason: "start-approval" | "approval" | "question" }
  | { readonly kind: "peer-wait"; readonly on: "lead" | "children" }
  | {
      readonly kind: "review";
      readonly verdict: "none" | "pending" | "changes-requested" | "approved";
    }
  | {
      readonly kind: "provider-interruption";
      readonly cause: "terminal" | "error" | "detached";
      readonly since: number | null;
      readonly deadline: number | null;
    }
  | { readonly kind: "working"; readonly since: number; readonly deadline: number }
  | { readonly kind: "long-tool"; readonly since: number; readonly deadline: number }
  | {
      readonly kind: "stalled";
      readonly previous: "working" | "long-tool" | "provider-interruption";
      readonly since: number;
      readonly deadline: number;
    };

const toolTypes = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "file_search",
  "web_search",
  "subagent",
]);
const unfinished = new Set<OrchestrationV2TurnItem["status"]>(["pending", "running", "waiting"]);
const ms = DateTime.toEpochMillis;

function progressed(activity: ChildActivity, at: number, openTools = activity.openTools) {
  return {
    lastMeaningfulAt: Math.max(activity.lastMeaningfulAt, at),
    openTools,
    interruption: null,
  };
}

function applyItem(
  activity: ChildActivity,
  item: OrchestrationV2TurnItem,
  at: number,
  cleanup: boolean,
): ChildActivity {
  if (item.type === "notification" || item.type === "system_notice") return activity;
  if (item.type === "error") {
    if (cleanup) return activity;
    return {
      ...activity,
      interruption: {
        at,
        cause: "error",
        retryDelayMs: item.retry ? (item.retry.retryDelayMs ?? 0) : null,
      },
    };
  }
  if (!toolTypes.has(item.type)) return cleanup ? activity : progressed(activity, at);
  const open = activity.openTools.has(item.id);
  if (unfinished.has(item.status)) {
    // Output streaming from a tool that is already running is not progress: the tool's own deadline covers it.
    if (open || cleanup) return activity;
    const startedAt = item.startedAt === null ? at : ms(item.startedAt);
    // Anchored at the persisted start, not when the tool was first seen, so a restart cannot extend it.
    return progressed(activity, startedAt, new Map(activity.openTools).set(item.id, startedAt));
  }
  const openTools = new Map(activity.openTools);
  openTools.delete(item.id);
  // Recovery cleanup closes tools that died with the server without counting as progress.
  if (cleanup) return open ? { ...activity, openTools } : activity;
  return progressed(activity, at, openTools);
}

/** Folds one domain event for a child thread. Returns the same object when nothing meaningful happened. */
export function applyEvent(
  activity: ChildActivity,
  event: OrchestrationV2DomainEvent,
): ChildActivity {
  const at = ms(event.occurredAt);
  const cleanup = event.cleanup === true;
  switch (event.type) {
    case "turn-item.updated":
      return applyItem(activity, event.payload, at, cleanup);
    case "provider-session.detached":
      return cleanup
        ? activity
        : { ...activity, interruption: { at, cause: "detached", retryDelayMs: null } };
    case "run.created":
    case "run.updated":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "runtime-request.updated":
    case "message.updated":
      return cleanup ? activity : progressed(activity, at);
    default:
      return activity;
  }
}

// A running tool's item only keeps its latest output time; live, it was folded when it started.
const persistedAt = (item: OrchestrationV2TurnItem) =>
  toolTypes.has(item.type) && unfinished.has(item.status) && item.startedAt !== null
    ? ms(item.startedAt)
    : ms(item.updatedAt);

/**
 * Rebuilds activity from a child's persisted turn items, for restart reconciliation.
 * `since` must be persisted too: when the attempt was last tracked or left a wait, never the restart time.
 */
export function restoreActivity(
  items: Iterable<OrchestrationV2TurnItem>,
  since: number,
): ChildActivity {
  return [...items]
    .toSorted((a, b) => persistedAt(a) - persistedAt(b))
    .reduce<ChildActivity>(
      (activity, item) => applyItem(activity, item, persistedAt(item), false),
      emptyActivity(since),
    );
}

const waiting = (attempt: TeamleadAttempt) =>
  attempt.pendingApproval !== null ||
  attempt.questions.some((q) => q.status === "pending") ||
  attempt.hasPendingChildRuns ||
  attempt.workState === "waiting_for_children";

/** Classifies an attempt from its projected facts and the child's activity at `now`. */
export function classifyAttempt(
  attempt: TeamleadAttempt,
  activity: ChildActivity,
  now: number,
  policy: StallPolicy = defaultStallPolicy,
): TaskCondition {
  // M2 keeps a terminal attempt active until its result is available; its run still cannot progress.
  if (attempt.status === "interrupted" || attempt.status === "failed")
    return { kind: "provider-interruption", cause: "terminal", since: null, deadline: null };
  if (attempt.status === "cancelled") return { kind: "idle" };
  if (!active(attempt)) return { kind: "review", verdict: "none" };
  if (waiting(attempt)) {
    const pending = attempt.questions.filter((q) => q.status === "pending");
    if (attempt.pendingApproval !== null) return { kind: "human-input", reason: "approval" };
    if (pending.some((q) => q.ownership === "human-reserved"))
      return { kind: "human-input", reason: "question" };
    return pending.length > 0
      ? { kind: "peer-wait", on: "lead" }
      : { kind: "peer-wait", on: "children" };
  }

  const due = (
    live: Extract<TaskCondition, { kind: "working" | "long-tool" | "provider-interruption" }> & {
      readonly since: number;
      readonly deadline: number;
    },
  ): TaskCondition =>
    live.deadline <= now
      ? { kind: "stalled", previous: live.kind, since: live.since, deadline: live.deadline }
      : live;

  const { interruption } = activity;
  if (interruption) {
    const { at, cause, retryDelayMs } = interruption;
    // Without an announced retry nothing will resume the attempt, so there is no deadline to wait for.
    if (retryDelayMs === null)
      return { kind: "provider-interruption", cause, since: at, deadline: null };
    const deadline = at + retryDelayMs + policy.progressMs;
    return due({ kind: "provider-interruption", cause, since: at, deadline });
  }
  const progressDeadline = activity.lastMeaningfulAt + policy.progressMs;
  if (activity.openTools.size > 0) {
    const oldest = Math.min(...activity.openTools.values());
    // A tool runs alone for up to toolMs; other activity meanwhile still counts as progress.
    const deadline = Math.max(oldest + policy.toolMs, progressDeadline);
    return due({ kind: "long-tool", since: oldest, deadline });
  }
  return due({ kind: "working", since: activity.lastMeaningfulAt, deadline: progressDeadline });
}

/** Classifies one planned task from the persisted M2 session and plan. */
export function classifyTask(input: {
  readonly session: TeamleadSession;
  readonly plan: TeamleadPlan;
  readonly taskId: TeamleadTaskId;
  readonly activity: ChildActivity;
  readonly now: number;
  readonly policy?: StallPolicy;
}): TaskCondition {
  const { session, plan, taskId } = input;
  const task = session.tasks.find((t) => t.taskId === taskId);
  const spec = plan.tasks.find((t) => t.taskId === taskId);
  if (!task || !spec) return { kind: "idle" };
  const attempt = task.currentAttempt;
  if (attempt === null) {
    if (session.startApproval?.planVersion !== plan.version)
      return { kind: "human-input", reason: "start-approval" };
    const byId = new Map(session.tasks.map((t) => [t.taskId, t]));
    const on = spec.dependsOn.filter((id) => !accepted(byId.get(id)));
    return on.length > 0 ? { kind: "blocked-dependency", on } : { kind: "ready" };
  }
  const condition = classifyAttempt(attempt, input.activity, input.now, input.policy);
  if (condition.kind !== "review") return condition;
  if (accepted(task)) return { kind: "idle" };
  const sameResult = task.review?.result.resultSha === attempt.resultSha;
  return { kind: "review", verdict: sameResult && task.review ? task.review.verdict : "none" };
}

const deadlineOf = (condition: TaskCondition) =>
  condition.kind === "working" ||
  condition.kind === "long-tool" ||
  condition.kind === "provider-interruption"
    ? condition.deadline
    : null;

export interface StallSignal {
  readonly scope: TeamleadScope;
  readonly attempt: TeamleadAttemptRef;
  readonly child: TeamleadAttempt["child"];
  readonly previous: "working" | "long-tool" | "provider-interruption";
  readonly since: number;
  readonly deadline: number;
  /** Same for the same stall across restarts, so it can serve as an idempotent command id. */
  readonly key: string;
}

export const stallKey = (
  attempt: TeamleadAttemptRef,
  previous: StallSignal["previous"],
  since: number,
) => `teamlead-stall:${attempt.attemptId}:${previous}:${since}`;

export interface WatchedAttempt {
  readonly scope: TeamleadScope;
  readonly attempt: TeamleadAttempt;
  readonly activity: ChildActivity;
  /** The last stall already raised for this attempt, from durable state. */
  readonly raisedKey?: string | null;
}

interface Entry {
  scope: TeamleadScope;
  attempt: TeamleadAttempt;
  activity: ChildActivity;
  raisedKey: string | null;
}

export class TeamleadStallMonitor extends Context.Service<
  TeamleadStallMonitor,
  {
    /** Replaces every watched attempt, as after a restart. Deadlines keep their persisted anchors. */
    readonly reconcile: (attempts: ReadonlyArray<WatchedAttempt>) => Effect.Effect<void>;
    /**
     * Applies a projected attempt change persisted at `at` (epoch ms). A new attempt and one leaving
     * a wait start their progress clock there. Inactive attempts stop being watched.
     */
    readonly track: (
      scope: TeamleadScope,
      attempt: TeamleadAttempt,
      at: number,
    ) => Effect.Effect<void>;
    readonly observe: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly conditions: Effect.Effect<
      ReadonlyArray<{ readonly attempt: TeamleadAttemptRef; readonly condition: TaskCondition }>
    >;
    /** The single deadline the monitor sleeps toward, and how often it has evaluated. */
    readonly diagnostics: Effect.Effect<{
      readonly armedDeadline: number | null;
      readonly evaluations: number;
    }>;
  }
>()("t3/orchestration-v2/TeamleadStall/TeamleadStallMonitor") {}

/**
 * Raises each stall once through `raise`. The monitor never calls a model and never polls:
 * it sleeps until the earliest deadline and wakes early only when a change moves that deadline earlier.
 */
export const make = Effect.fn("TeamleadStallMonitor.make")(function* (options: {
  readonly policy?: StallPolicy;
  readonly raise: (signal: StallSignal) => Effect.Effect<void>;
}): Effect.fn.Return<TeamleadStallMonitor["Service"], never, Scope.Scope> {
  const policy = options.policy ?? defaultStallPolicy;
  const entries = new Map<string, Entry>();
  const byChild = new Map<ThreadId, string>();
  const wake = yield* Queue.sliding<void>(1);
  let armedDeadline: number | null = null;
  let evaluations = 0;

  const ref = (attempt: TeamleadAttempt): TeamleadAttemptRef => ({
    planVersion: attempt.planVersion,
    taskId: attempt.taskId,
    attemptId: attempt.attemptId,
  });
  const index = (key: string, attempt: TeamleadAttempt) => {
    if (attempt.child) byChild.set(attempt.child.threadId, key);
  };
  const remove = (key: string) => {
    const entry = entries.get(key);
    if (entry?.attempt.child) byChild.delete(entry.attempt.child.threadId);
    entries.delete(key);
  };
  const nudgeIfEarlier = (entry: Entry, now: number) => {
    const condition = classifyAttempt(entry.attempt, entry.activity, now, policy);
    // A change can leave an attempt already overdue; that stall is due now unless already raised.
    const deadline =
      condition.kind === "stalled"
        ? stallKey(ref(entry.attempt), condition.previous, condition.since) === entry.raisedKey
          ? null
          : condition.deadline
        : deadlineOf(condition);
    if (deadline !== null && (armedDeadline === null || deadline < armedDeadline))
      return Queue.offer(wake, undefined).pipe(Effect.asVoid);
    return Effect.void;
  };

  const evaluate = Effect.gen(function* () {
    evaluations++;
    const now = yield* Clock.currentTimeMillis;
    let next: number | null = null;
    for (const entry of entries.values()) {
      const condition = classifyAttempt(entry.attempt, entry.activity, now, policy);
      if (condition.kind === "stalled") {
        const key = stallKey(ref(entry.attempt), condition.previous, condition.since);
        if (key === entry.raisedKey) continue;
        entry.raisedKey = key;
        yield* options.raise({
          scope: entry.scope,
          attempt: ref(entry.attempt),
          child: entry.attempt.child,
          previous: condition.previous,
          since: condition.since,
          deadline: condition.deadline,
          key,
        });
        continue;
      }
      const deadline = deadlineOf(condition);
      if (deadline !== null && (next === null || deadline < next)) next = deadline;
    }
    armedDeadline = next;
    if (next === null) return yield* Queue.take(wake);
    yield* Queue.take(wake).pipe(
      Effect.timeoutOrElse({ duration: next - now, orElse: () => Effect.void }),
    );
  });
  yield* Effect.forkScoped(Effect.forever(evaluate));

  const reconcile = Effect.fn("TeamleadStallMonitor.reconcile")(function* (
    attempts: ReadonlyArray<WatchedAttempt>,
  ) {
    const previous = new Map(entries);
    entries.clear();
    byChild.clear();
    for (const watched of attempts) {
      if (!active(watched.attempt)) continue;
      const key = watched.attempt.attemptId;
      entries.set(key, {
        scope: watched.scope,
        attempt: watched.attempt,
        activity: watched.activity,
        raisedKey: watched.raisedKey ?? previous.get(key)?.raisedKey ?? null,
      });
      index(key, watched.attempt);
    }
    yield* Queue.offer(wake, undefined);
  });

  const track = Effect.fn("TeamleadStallMonitor.track")(function* (
    scope: TeamleadScope,
    attempt: TeamleadAttempt,
    at: number,
  ) {
    const key = attempt.attemptId;
    if (!active(attempt)) return remove(key);
    const previous = entries.get(key);
    if (previous?.attempt.child && previous.attempt.child.threadId !== attempt.child?.threadId)
      byChild.delete(previous.attempt.child.threadId);
    // Silence before or during a wait does not count toward a stall once the wait ends.
    const resumed = previous && waiting(previous.attempt) && !waiting(attempt);
    const entry: Entry = previous
      ? {
          ...previous,
          scope,
          attempt,
          activity: resumed
            ? {
                ...previous.activity,
                lastMeaningfulAt: Math.max(previous.activity.lastMeaningfulAt, at),
              }
            : previous.activity,
        }
      : { scope, attempt, activity: emptyActivity(at), raisedKey: null };
    entries.set(key, entry);
    index(key, attempt);
    yield* nudgeIfEarlier(entry, yield* Clock.currentTimeMillis);
  });

  const observe = Effect.fn("TeamleadStallMonitor.observe")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    const key = byChild.get(event.threadId);
    const entry = key === undefined ? undefined : entries.get(key);
    if (!entry) return;
    const activity = applyEvent(entry.activity, event);
    if (activity === entry.activity) return;
    entry.activity = activity;
    yield* nudgeIfEarlier(entry, yield* Clock.currentTimeMillis);
  });

  return TeamleadStallMonitor.of({
    reconcile,
    track,
    observe,
    conditions: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return [...entries.values()].map((entry) => ({
        attempt: ref(entry.attempt),
        condition: classifyAttempt(entry.attempt, entry.activity, now, policy),
      }));
    }),
    diagnostics: Effect.sync(() => ({ armedDeadline, evaluations })),
  });
});
