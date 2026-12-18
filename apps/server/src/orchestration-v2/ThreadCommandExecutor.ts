import { type MessageId, type ProviderUserInputAnswers, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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

/** Why a lead's answer did not reach its worker, or that it did. */
export type LeadAnswerOutcome =
  | { readonly _tag: "delivered" }
  | {
      readonly _tag: "refused";
      readonly reason: string;
      /** The answer was recorded before its turn's provider call, which did not confirm it. */
      readonly recorded?: true;
    };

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
     * A TeamLead steer or live answer, which a Stop of its thread ends with TeamleadDeliveryStopped
     * even inside its provider call. A turn start ends when Stop cancels its effect instead.
     */
    readonly deliver: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | TeamleadDeliveryStopped, R>;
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
  const stops = new Map<ThreadId, Set<Deferred.Deferred<void>>>();
  const offers = yield* Ref.make<ReadonlyMap<MessageId, LeadAnswerOffer>>(new Map());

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
