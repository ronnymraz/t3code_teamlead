import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { type ProviderHandoffGate, ProviderHandoffRefused } from "./ProviderHandoff.ts";
import type * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

/**
 * A TeamLead thread's fence counters: Halt and Take control raise `hold`, Stop raises `stop`.
 * `lifted` is the `stop` a person's message or Resume last lifted, so a lead whose `stop` is higher
 * stays stopped.
 */
export interface DeliveryEpochs {
  readonly hold: number;
  readonly stop: number;
  readonly lifted: number;
}

/**
 * The counters a submission was decided under: its thread's, then its lead's for a worker. A
 * person's own content compares only its thread's `stop`; other work compares every counter, and
 * `lead` (the lead's index) also refuses it while the lead's Stop is not lifted.
 */
export interface DeliveryFence {
  readonly threadIds: readonly [ThreadId] | readonly [ThreadId, ThreadId];
  readonly epochs: ReadonlyArray<DeliveryEpochs>;
  readonly compare: ReadonlyArray<"all" | "stop" | "none">;
  readonly lead?: number;
}

/** The fence of content on a TeamLead thread, from counters read before its decision's reads. */
export const fenceOf = (
  threadIds: DeliveryFence["threadIds"],
  epochs: ReadonlyArray<DeliveryEpochs>,
  sentByPerson: boolean,
  leadId: ThreadId,
): DeliveryFence => ({
  threadIds,
  epochs,
  compare: threadIds.map((_, index) => (!sentByPerson ? "all" : index === 0 ? "stop" : "none")),
  ...(sentByPerson || !threadIds.includes(leadId) ? {} : { lead: threadIds.indexOf(leadId) }),
});

/** A hold or Stop committed after the submission was decided, so nothing reached the provider. */
export class TeamleadDeliveryFenced extends Schema.TaggedError<TeamleadDeliveryFenced>()(
  "TeamleadDeliveryFenced",
  {
    threadId: ThreadId,
    stopped: Schema.Boolean,
    /** A lead's answer whose question or message changed since it was decided. */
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

const isTeamleadDeliveryFenced = Schema.is(TeamleadDeliveryFenced);

/** The fence's refusal behind a refused handoff, if a fence refused it. */
export const fenceRefusal = (refusal: ProviderHandoffRefused | undefined) =>
  refusal !== undefined && isTeamleadDeliveryFenced(refusal.cause) ? refusal.cause : undefined;

export const readEpochs = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<ThreadId>) =>
  sql<{
    readonly thread_id: ThreadId;
    readonly hold_epoch: number;
    readonly stop_epoch: number;
    readonly lifted_epoch: number;
  }>`
    SELECT thread_id, hold_epoch, stop_epoch, lifted_epoch FROM teamlead_delivery_fences
    WHERE thread_id IN ${sql.in(threadIds)}`.pipe(
    Effect.map((rows) =>
      threadIds.map((threadId): DeliveryEpochs => {
        const row = rows.find((candidate) => candidate.thread_id === threadId);
        return {
          hold: row?.hold_epoch ?? 0,
          stop: row?.stop_epoch ?? 0,
          lifted: row?.lifted_epoch ?? 0,
        };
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

/** Lifts every Stop of a lead so far; call it in the commit of a person's start or of Resume. */
export const liftStop = (sql: SqlClient.SqlClient, leadId: ThreadId) =>
  sql`UPDATE teamlead_delivery_fences SET lifted_epoch = stop_epoch WHERE thread_id = ${leadId}`.pipe(
    Effect.asVoid,
  );

/** Whether a Stop of the lead waits for a person to lift it. */
export const stopped = (epochs: DeliveryEpochs | undefined) =>
  epochs !== undefined && epochs.stop > epochs.lifted;

const moved = (fence: DeliveryFence, current: ReadonlyArray<DeliveryEpochs>) => {
  const changed = (counter: "hold" | "stop") =>
    fence.epochs.some(
      (epochs, index) =>
        (fence.compare[index] === "all" ||
          (counter === "stop" && fence.compare[index] === "stop")) &&
        current[index]?.[counter] !== epochs[counter],
    );
  return changed("stop") || (fence.lead !== undefined && stopped(current[fence.lead]))
    ? "stop"
    : changed("hold")
      ? "hold"
      : undefined;
};

/**
 * Runs right before the adapter call, under the dispatch locks every hold and Stop commit takes: a
 * moved counter or a failing `before` refuses the call, else the call starts and the locks go, so
 * a later hold or Stop finds it in the adapter and never waits for the provider.
 */
export const deliveryGate =
  <E1, E2 = never>(input: {
    readonly dispatch: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
    readonly read: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<DeliveryEpochs>, E1>;
    readonly fence: DeliveryFence;
    readonly before?: Effect.Effect<void, E2> | undefined;
  }): ProviderHandoffGate =>
  (call) => {
    const [threadId, leadId] = input.fence.threadIds;
    const checked = Effect.gen(function* () {
      const counter = moved(input.fence, yield* input.read(input.fence.threadIds));
      if (counter !== undefined)
        return yield* new TeamleadDeliveryFenced({ threadId, stopped: counter === "stop" });
      if (input.before !== undefined) yield* input.before;
      return yield* Effect.forkChild(call, { startImmediately: true });
    }).pipe(Effect.mapError((cause) => new ProviderHandoffRefused({ cause })));
    // A Stop of the lead raises its workers' counters under the lead's lock alone, so a worker's
    // check takes both, the lead's first as everywhere else.
    const worker = input.dispatch.withLock(threadId, checked);
    const locked = leadId === undefined ? worker : input.dispatch.withLock(leadId, worker);
    return Effect.flatMap(locked, (fiber) =>
      Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber))),
    );
  };
