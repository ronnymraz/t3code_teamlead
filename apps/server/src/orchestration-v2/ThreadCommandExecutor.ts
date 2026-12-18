import { type RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/** Stop ended a TeamLead delivery before its provider call returned. */
export class TeamleadDeliveryStopped extends Schema.TaggedError<TeamleadDeliveryStopped>()(
  "TeamleadDeliveryStopped",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Stop ended a delivery to thread ${this.threadId} before its provider confirmed it.`;
  }
}

/** What became of a lead's answer: it reached the worker, waits out a hold, or was not sent. */
export type LeadAnswerOutcome =
  | { readonly _tag: "delivered" }
  | { readonly _tag: "held"; readonly reason: string }
  | { readonly _tag: "refused"; readonly reason: string };

/** A lead's answer to one question of one worker. */
export interface LeadAnswerKey {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

/** A held answer that was not sent after its lead's call returned, so the lead is told. */
export interface DroppedLeadAnswer extends LeadAnswerKey {
  readonly leadId: ThreadId;
  readonly reason: string;
}

const keyOf = (key: LeadAnswerKey) => `${key.threadId} ${key.requestId}`;

export class ThreadCommandExecutor extends Context.Service<
  ThreadCommandExecutor,
  KeyedLock.KeyedLock<ThreadId> & {
    /**
     * One thread deletion plans and commits at a time: each decides what its deleted fork
     * sources keep for the forks still alive. Take it before any thread lock.
     */
    readonly withDeletionLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /**
     * A TeamLead steer or live answer, which a Stop of its thread ends with TeamleadDeliveryStopped
     * even inside its provider call. A turn start ends when Stop cancels its effect instead.
     */
    readonly deliver: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | TeamleadDeliveryStopped, R>;
    /** Ends the thread's steer or live answer in flight, as Stop does. */
    readonly stopDeliveries: (threadId: ThreadId) => Effect.Effect<void>;
    /** The lead's call waiting on its answer, or undefined while another call waits on it. */
    readonly awaitLeadAnswer: (
      key: LeadAnswerKey,
    ) => Effect.Effect<Deferred.Deferred<LeadAnswerOutcome> | undefined>;
    /** Removes this call's wait, however the call ends. */
    readonly forgetLeadAnswer: (
      key: LeadAnswerKey,
      waiter: Deferred.Deferred<LeadAnswerOutcome>,
    ) => Effect.Effect<void>;
    /** Tells the lead's waiting call; false when no call waits. */
    readonly settleLeadAnswer: (
      key: LeadAnswerKey,
      outcome: LeadAnswerOutcome,
    ) => Effect.Effect<boolean>;
    /** For a caller inside a dispatch lock: the orchestrator tells the lead once it is free. */
    readonly tellLeadLater: (dropped: DroppedLeadAnswer) => Effect.Effect<void>;
    readonly droppedLeadAnswers: Queue.Dequeue<DroppedLeadAnswer>;
    /** Marks the answer as handed to its provider, which a person's answer then waits out. */
    readonly markLeadAnswerSent: (key: LeadAnswerKey) => Effect.Effect<void>;
    readonly clearLeadAnswerSent: (key: LeadAnswerKey) => Effect.Effect<void>;
    readonly isLeadAnswerSent: (key: LeadAnswerKey) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/ThreadCommandExecutor") {}

export const make = Effect.gen(function* () {
  const deletion = yield* Semaphore.make(1);
  const stops = new Map<ThreadId, Set<Deferred.Deferred<void>>>();
  const waiters = new Map<string, Deferred.Deferred<LeadAnswerOutcome>>();
  const sent = yield* Ref.make<ReadonlySet<string>>(new Set());
  const dropped = yield* Queue.unbounded<DroppedLeadAnswer>();

  const deliver = Effect.fn("ThreadCommandExecutor.deliver")(function* <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ) {
    const stopped = yield* Deferred.make<void>();
    const registered = stops.get(threadId) ?? new Set();
    registered.add(stopped);
    stops.set(threadId, registered);
    return yield* Effect.raceFirst(
      effect,
      Deferred.await(stopped).pipe(
        Effect.andThen(Effect.fail(new TeamleadDeliveryStopped({ threadId }))),
      ),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          registered.delete(stopped);
          if (registered.size === 0 && stops.get(threadId) === registered) stops.delete(threadId);
        }),
      ),
    );
  });

  const settleLeadAnswer = Effect.fn("ThreadCommandExecutor.settleLeadAnswer")(function* (
    key: LeadAnswerKey,
    outcome: LeadAnswerOutcome,
  ) {
    const waiting = waiters.get(keyOf(key));
    if (waiting === undefined) return false;
    waiters.delete(keyOf(key));
    return yield* Deferred.succeed(waiting, outcome);
  });

  return ThreadCommandExecutor.of({
    ...(yield* KeyedLock.make<ThreadId>()),
    deliver,
    stopDeliveries: Effect.fn("ThreadCommandExecutor.stopDeliveries")(function* (
      threadId: ThreadId,
    ) {
      yield* Effect.forEach(
        stops.get(threadId) ?? [],
        (stopped) => Deferred.succeed(stopped, undefined),
        { discard: true },
      );
    }),
    awaitLeadAnswer: Effect.fn("ThreadCommandExecutor.awaitLeadAnswer")(function* (
      key: LeadAnswerKey,
    ) {
      if (waiters.has(keyOf(key))) return undefined;
      const waiter = yield* Deferred.make<LeadAnswerOutcome>();
      waiters.set(keyOf(key), waiter);
      return waiter;
    }),
    forgetLeadAnswer: Effect.fn("ThreadCommandExecutor.forgetLeadAnswer")(function* (
      key: LeadAnswerKey,
      waiter: Deferred.Deferred<LeadAnswerOutcome>,
    ) {
      if (waiters.get(keyOf(key)) !== waiter) return;
      waiters.delete(keyOf(key));
      // Nothing settled it, so the outcome Deferred is left for no one.
      yield* Deferred.interrupt(waiter);
    }),
    settleLeadAnswer,
    tellLeadLater: Effect.fn("ThreadCommandExecutor.tellLeadLater")(function* (
      answer: DroppedLeadAnswer,
    ) {
      yield* Queue.offer(dropped, answer);
    }),
    droppedLeadAnswers: dropped,
    markLeadAnswerSent: Effect.fn("ThreadCommandExecutor.markLeadAnswerSent")(function* (
      key: LeadAnswerKey,
    ) {
      yield* Ref.update(sent, (current) => new Set(current).add(keyOf(key)));
    }),
    clearLeadAnswerSent: Effect.fn("ThreadCommandExecutor.clearLeadAnswerSent")(function* (
      key: LeadAnswerKey,
    ) {
      yield* Ref.update(sent, (current) => {
        const next = new Set(current);
        next.delete(keyOf(key));
        return next;
      });
    }),
    isLeadAnswerSent: Effect.fn("ThreadCommandExecutor.isLeadAnswerSent")(function* (
      key: LeadAnswerKey,
    ) {
      return (yield* Ref.get(sent)).has(keyOf(key));
    }),
    withDeletionLock: Effect.fn("ThreadCommandExecutor.withDeletionLock")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) {
      return yield* deletion.withPermit(effect);
    }),
  });
});

export const layer = Layer.effect(ThreadCommandExecutor, make);
