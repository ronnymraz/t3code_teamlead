import { type MessageId, type ProviderUserInputAnswers, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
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

/**
 * How long Halt and Take control wait for a TeamLead delivery already in flight. A delivery's
 * decision is local and short, so only a provider call that hangs runs past it; that delivery was
 * decided before the hold, and Stop is how a person ends it.
 */
export const DeliverySettleBound = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/ThreadCommandExecutor/DeliverySettleBound",
  { defaultValue: () => Duration.seconds(10) },
);

/** Why a lead's answer did not reach its worker, or that it did. */
export type LeadAnswerOutcome =
  | { readonly _tag: "delivered" }
  | { readonly _tag: "refused"; readonly reason: string };

/**
 * A lead's answer to a question its idle worker can take only as a new turn. The answer's turn
 * start takes it from here at its final decision, and only while the lead's call still waits.
 */
export interface LeadAnswerOffer {
  readonly threadId: ThreadId;
  readonly answers: ProviderUserInputAnswers;
  readonly outcome: Deferred.Deferred<LeadAnswerOutcome>;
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
     * One TeamLead delivery: its final decision and its provider call. A thread's deliveries run
     * one at a time; Halt and Take control wait for the one in flight, and Stop ends it with
     * TeamleadDeliveryStopped. Take it before the thread's lock. Nothing inside may wait for a
     * control command.
     */
    readonly deliver: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | TeamleadDeliveryStopped, R>;
    /**
     * A turn start's delivery, held until the current scope closes. Stop ends it by cancelling
     * the start's effect.
     */
    readonly holdDelivery: (threadId: ThreadId) => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Runs Halt or Take control once the deliveries in flight on these threads are done, waiting
     * at most DeliverySettleBound in all. Deliveries that start meanwhile wait for it.
     */
    readonly afterDeliveries: <A, E, R>(
      threadIds: ReadonlyArray<ThreadId>,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Ends the thread's delivery in flight and refuses a lead's answer waiting to start, as Stop does. */
    readonly stopDeliveries: (threadId: ThreadId) => Effect.Effect<void>;
    /** False when another answer to the same question already waits. */
    readonly offerLeadAnswer: (
      messageId: MessageId,
      offer: LeadAnswerOffer,
    ) => Effect.Effect<boolean>;
    /** The waiting answer, which no longer waits once taken. */
    readonly takeLeadAnswer: (messageId: MessageId) => Effect.Effect<LeadAnswerOffer | undefined>;
    /** False when its turn start took it first. */
    readonly withdrawLeadAnswer: (
      messageId: MessageId,
      offer: LeadAnswerOffer,
    ) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/ThreadCommandExecutor") {}

export const make = Effect.gen(function* () {
  const deletion = yield* Semaphore.make(1);
  const sections = new Map<ThreadId, { readonly lock: Semaphore.Semaphore; users: number }>();
  const stops = new Map<ThreadId, Set<Deferred.Deferred<void>>>();
  const offers = yield* Ref.make<ReadonlyMap<MessageId, LeadAnswerOffer>>(new Map());

  // A thread's section lock lives while anyone holds or waits for it.
  const section = <A, E, R>(
    threadId: ThreadId,
    use: (lock: Semaphore.Semaphore) => Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      Effect.flatMap(Semaphore.make(1), (candidate) =>
        Effect.sync(() => {
          const entry = sections.get(threadId) ?? { lock: candidate, users: 0 };
          entry.users += 1;
          sections.set(threadId, entry);
          return entry.lock;
        }),
      ),
      use,
      () =>
        Effect.sync(() => {
          const entry = sections.get(threadId);
          if (entry === undefined) return;
          entry.users -= 1;
          if (entry.users === 0) sections.delete(threadId);
        }),
    );

  const deliver: ThreadCommandExecutor["Service"]["deliver"] = (threadId, effect) =>
    section(threadId, (lock) =>
      lock.withPermit(
        Effect.gen(function* () {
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
                if (registered.size === 0 && stops.get(threadId) === registered)
                  stops.delete(threadId);
              }),
            ),
          );
        }),
      ),
    );

  return ThreadCommandExecutor.of({
    ...(yield* KeyedLock.make<ThreadId>()),
    deliver,
    // A fiber in the caller's scope holds the section; closing the scope interrupts it, which
    // releases the section or cancels the wait for it.
    holdDelivery: Effect.fn("ThreadCommandExecutor.holdDelivery")(function* (threadId: ThreadId) {
      const held = yield* Deferred.make<void>();
      yield* Effect.forkIn(
        section(threadId, (lock) =>
          lock.withPermit(Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never))),
        ),
        yield* Effect.scope,
      );
      yield* Deferred.await(held);
    }),
    afterDeliveries: Effect.fn("ThreadCommandExecutor.afterDeliveries")(function* <A, E, R>(
      threadIds: ReadonlyArray<ThreadId>,
      effect: Effect.Effect<A, E, R>,
    ) {
      const deadline =
        (yield* Clock.currentTimeMillis) + Duration.toMillis(yield* DeliverySettleBound);
      // In the given order, so two holds over the same threads never wait on each other. Each
      // section stays held until the hold commits; one still busy at the deadline is passed over.
      const settled = (index: number): Effect.Effect<A, E, R | Scope.Scope> => {
        const threadId = threadIds[index];
        if (threadId === undefined) return effect;
        return section(threadId, (lock) =>
          Effect.gen(function* () {
            const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
            yield* lock.takeScoped(1).pipe(Effect.timeoutOption(Duration.millis(remaining)));
            return yield* settled(index + 1);
          }),
        );
      };
      return yield* Effect.scoped(settled(0));
    }),
    stopDeliveries: Effect.fn("ThreadCommandExecutor.stopDeliveries")(function* (
      threadId: ThreadId,
    ) {
      yield* Effect.forEach(
        stops.get(threadId) ?? [],
        (stopped) => Deferred.succeed(stopped, undefined),
        { discard: true },
      );
      const stopped = yield* Ref.modify(
        offers,
        (
          current,
        ): readonly [ReadonlyArray<LeadAnswerOffer>, ReadonlyMap<MessageId, LeadAnswerOffer>] => {
          const next = new Map(current);
          const waiting: Array<LeadAnswerOffer> = [];
          for (const [messageId, offer] of current) {
            if (offer.threadId !== threadId) continue;
            next.delete(messageId);
            waiting.push(offer);
          }
          return [waiting, next];
        },
      );
      yield* Effect.forEach(
        stopped,
        (offer) =>
          Deferred.succeed(offer.outcome, {
            _tag: "refused",
            reason: "The worker was stopped, so the answer was not sent.",
          }),
        { discard: true },
      );
    }),
    offerLeadAnswer: Effect.fn("ThreadCommandExecutor.offerLeadAnswer")(function* (
      messageId: MessageId,
      offer: LeadAnswerOffer,
    ) {
      return yield* Ref.modify(offers, (current) =>
        current.has(messageId)
          ? ([false, current] as const)
          : ([true, new Map(current).set(messageId, offer)] as const),
      );
    }),
    takeLeadAnswer: Effect.fn("ThreadCommandExecutor.takeLeadAnswer")(function* (
      messageId: MessageId,
    ) {
      return yield* Ref.modify(offers, (current) => {
        const offer = current.get(messageId);
        if (offer === undefined) return [undefined, current] as const;
        const next = new Map(current);
        next.delete(messageId);
        return [offer, next] as const;
      });
    }),
    withdrawLeadAnswer: Effect.fn("ThreadCommandExecutor.withdrawLeadAnswer")(function* (
      messageId: MessageId,
      offer: LeadAnswerOffer,
    ) {
      return yield* Ref.modify(offers, (current) => {
        if (current.get(messageId) !== offer) return [false, current] as const;
        const next = new Map(current);
        next.delete(messageId);
        return [true, next] as const;
      });
    }),
    withDeletionLock: Effect.fn("ThreadCommandExecutor.withDeletionLock")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) {
      return yield* deletion.withPermit(effect);
    }),
  });
});

export const layer = Layer.effect(ThreadCommandExecutor, make);
