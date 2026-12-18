import type { ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export class ThreadCommandExecutor extends Context.Service<
  ThreadCommandExecutor,
  KeyedLock.KeyedLock<ThreadId> & {
    /**
     * One thread deletion plans and commits at a time: each decides what its deleted fork
     * sources keep for the forks still alive. Take it before any thread lock.
     */
    readonly withDeletionLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /**
     * A TeamLead delivery's final decision and its provider submission, which Halt and Take
     * control wait for. Take it before the thread's lock; Stop never takes it.
     */
    readonly withDeliveryLock: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Holds the delivery lock until the current scope closes. */
    readonly holdDeliveryLock: (threadId: ThreadId) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/ThreadCommandExecutor") {}

export const make = Effect.gen(function* () {
  const deletion = yield* Semaphore.make(1);
  const deliveries = yield* KeyedLock.make<ThreadId>();
  return ThreadCommandExecutor.of({
    ...(yield* KeyedLock.make<ThreadId>()),
    withDeliveryLock: deliveries.withLock,
    // A fiber in the caller's scope holds the lock; closing the scope interrupts it, which
    // releases the lock or cancels the wait for it.
    holdDeliveryLock: Effect.fn("ThreadCommandExecutor.holdDeliveryLock")(function* (
      threadId: ThreadId,
    ) {
      const held = yield* Deferred.make<void>();
      yield* Effect.forkIn(
        deliveries.withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never)),
        ),
        yield* Effect.scope,
      );
      yield* Deferred.await(held);
    }),
    withDeletionLock: Effect.fn("ThreadCommandExecutor.withDeletionLock")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) {
      return yield* deletion.withPermit(effect);
    }),
  });
});

export const layer = Layer.effect(ThreadCommandExecutor, make);
