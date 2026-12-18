import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

/** A TeamLead thread's fence counters: Halt and Take control raise `hold`, Stop raises `stop`. */
export interface DeliveryEpochs {
  readonly hold: number;
  readonly stop: number;
}

/**
 * The counters a TeamLead submission was decided under: its thread's, then its lead's for a worker.
 * `compare` says which of them it depends on. Holds never hold a person's own content, so it
 * compares only its thread's `stop`; work a person did not send to a worker compares every counter
 * of both, since a Stop of the lead alone also ends what the lead sent.
 */
export interface DeliveryFence {
  readonly threadIds: readonly [ThreadId] | readonly [ThreadId, ThreadId];
  readonly epochs: ReadonlyArray<DeliveryEpochs>;
  readonly compare: ReadonlyArray<"all" | "stop" | "none">;
}

/** The fence of content on a TeamLead thread, from counters read before its decision's reads. */
export const fenceOf = (
  threadIds: DeliveryFence["threadIds"],
  epochs: ReadonlyArray<DeliveryEpochs>,
  sentByPerson: boolean,
): DeliveryFence => ({
  threadIds,
  epochs,
  compare: threadIds.map((_, index) => (!sentByPerson ? "all" : index === 0 ? "stop" : "none")),
});

/** A hold or Stop committed after the submission was decided, so nothing reached the provider. */
export class TeamleadDeliveryFenced extends Schema.TaggedError<TeamleadDeliveryFenced>()(
  "TeamleadDeliveryFenced",
  {
    threadId: ThreadId,
    stopped: Schema.Boolean,
    /** A lead's answer whose question or message changed since its turn start took it. */
    changed: Schema.optional(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return this.changed === true
      ? `The question changed before the lead's answer reached thread ${this.threadId}.`
      : this.stopped
        ? `Stop came after this delivery to thread ${this.threadId} was decided, so it was not sent.`
        : `A hold came after this delivery to thread ${this.threadId} was decided, so it was not sent.`;
  }
}

export const readEpochs = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<ThreadId>) =>
  sql<{ readonly thread_id: ThreadId; readonly hold_epoch: number; readonly stop_epoch: number }>`
    SELECT thread_id, hold_epoch, stop_epoch FROM teamlead_delivery_fences
    WHERE thread_id IN ${sql.in(threadIds)}`.pipe(
    Effect.map((rows) =>
      threadIds.map((threadId): DeliveryEpochs => {
        const row = rows.find((candidate) => candidate.thread_id === threadId);
        return { hold: row?.hold_epoch ?? 0, stop: row?.stop_epoch ?? 0 };
      }),
    ),
  );

/** Raises a counter of each thread; call it inside the transaction that commits the hold or Stop. */
export const raiseEpochs = (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
  counter: "hold" | "stop",
) =>
  Effect.forEach(
    new Set(threadIds),
    (threadId) =>
      counter === "hold"
        ? sql`INSERT INTO teamlead_delivery_fences (thread_id, hold_epoch) VALUES (${threadId}, 1)
            ON CONFLICT (thread_id) DO UPDATE SET hold_epoch = hold_epoch + 1`
        : sql`INSERT INTO teamlead_delivery_fences (thread_id, stop_epoch) VALUES (${threadId}, 1)
            ON CONFLICT (thread_id) DO UPDATE SET stop_epoch = stop_epoch + 1`,
    { discard: true },
  );

const moved = (fence: DeliveryFence, current: ReadonlyArray<DeliveryEpochs>) => {
  const changed = (counter: "hold" | "stop") =>
    fence.epochs.some(
      (epochs, index) =>
        (fence.compare[index] === "all" ||
          (counter === "stop" && fence.compare[index] === "stop")) &&
        current[index]?.[counter] !== epochs[counter],
    );
  return changed("stop") ? "stop" : changed("hold") ? "hold" : undefined;
};

/**
 * Starts the provider call only while the fence's counters are unchanged, under the dispatch locks
 * every hold and Stop commit takes: a later hold or Stop finds the call already in the adapter, and
 * never waits for it. `before` runs under the same locks after the check; its failure refuses too.
 */
export const handOff = <A, E, R, E2, R2, E3 = never, R3 = never>(input: {
  readonly dispatch: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
  readonly read: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyArray<DeliveryEpochs>, E2, R2>;
  readonly fence: DeliveryFence;
  readonly submit: Effect.Effect<A, E, R>;
  readonly before?: Effect.Effect<void, E3, R3> | undefined;
}): Effect.Effect<A, E | E2 | E3 | TeamleadDeliveryFenced, R | R2 | R3> => {
  const [threadId, leadId] = input.fence.threadIds;
  const checked = Effect.gen(function* () {
    const counter = moved(input.fence, yield* input.read(input.fence.threadIds));
    if (counter !== undefined)
      return yield* new TeamleadDeliveryFenced({ threadId, stopped: counter === "stop" });
    if (input.before !== undefined) yield* input.before;
    return yield* Effect.forkChild(input.submit, { startImmediately: true });
  });
  // A Stop of the lead raises its workers' counters under the lead's lock alone, so a worker's
  // check takes both, the lead's first as everywhere else.
  const worker = input.dispatch.withLock(threadId, checked);
  const locked = leadId === undefined ? worker : input.dispatch.withLock(leadId, worker);
  return Effect.flatMap(locked, (fiber) =>
    Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber))),
  );
};
