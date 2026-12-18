import { type CommandId, type RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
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

/** What became of an answer: it reached the provider, waits out a hold, or was not sent. */
export type AnswerOutcome =
  | { readonly _tag: "delivered" }
  | { readonly _tag: "held"; readonly reason: string }
  | { readonly _tag: "refused"; readonly reason: string };

/** A lead's answer dropped with no call of the lead waiting on it, so the lead hears by a notice. */
export interface DroppedLeadAnswer {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly leadId: ThreadId;
  /** The command that staged it, so the notice for one answer is sent once. */
  readonly commandId: CommandId;
  readonly reason: string;
}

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
    /** The call of the command that staged an answer waits here for its outcome. */
    readonly awaitAnswer: (
      commandId: CommandId,
    ) => Effect.Effect<Deferred.Deferred<AnswerOutcome> | undefined>;
    /** Removes this call's wait, however the call ends. */
    readonly forgetAnswer: (
      commandId: CommandId,
      waiter: Deferred.Deferred<AnswerOutcome>,
    ) => Effect.Effect<void>;
    /** Tells the waiting call of the command that staged the answer; false when none waits. */
    readonly settleAnswer: (commandId: CommandId, outcome: AnswerOutcome) => Effect.Effect<boolean>;
    /** For a caller inside a dispatch lock: the orchestrator tells the lead once it is free. */
    readonly tellLeadLater: (dropped: DroppedLeadAnswer) => Effect.Effect<void>;
    readonly droppedLeadAnswers: Queue.Dequeue<DroppedLeadAnswer>;
  }
>()("t3/orchestration-v2/ThreadCommandExecutor") {}

export const make = Effect.gen(function* () {
  const deletion = yield* Semaphore.make(1);
  const stops = new Map<ThreadId, Set<Deferred.Deferred<void>>>();
  const waiters = new Map<CommandId, Deferred.Deferred<AnswerOutcome>>();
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

  const settleAnswer = Effect.fn("ThreadCommandExecutor.settleAnswer")(function* (
    commandId: CommandId,
    outcome: AnswerOutcome,
  ) {
    const waiting = waiters.get(commandId);
    if (waiting === undefined) return false;
    waiters.delete(commandId);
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
    awaitAnswer: Effect.fn("ThreadCommandExecutor.awaitAnswer")(function* (commandId: CommandId) {
      if (waiters.has(commandId)) return undefined;
      const waiter = yield* Deferred.make<AnswerOutcome>();
      waiters.set(commandId, waiter);
      return waiter;
    }),
    forgetAnswer: Effect.fn("ThreadCommandExecutor.forgetAnswer")(function* (
      commandId: CommandId,
      waiter: Deferred.Deferred<AnswerOutcome>,
    ) {
      if (waiters.get(commandId) !== waiter) return;
      waiters.delete(commandId);
      // Nothing settled it, so the outcome Deferred is left for no one.
      yield* Deferred.interrupt(waiter);
    }),
    settleAnswer,
    tellLeadLater: Effect.fn("ThreadCommandExecutor.tellLeadLater")(function* (
      answer: DroppedLeadAnswer,
    ) {
      yield* Queue.offer(dropped, answer);
    }),
    droppedLeadAnswers: dropped,
    withDeletionLock: Effect.fn("ThreadCommandExecutor.withDeletionLock")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) {
      return yield* deletion.withPermit(effect);
    }),
  });
});

export const layer = Layer.effect(ThreadCommandExecutor, make);
