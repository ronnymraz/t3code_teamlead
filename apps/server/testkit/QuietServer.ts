import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Effect from "effect/Effect";

import type { OrchestrationEffectWorkerV2 } from "../src/orchestration-v2/EffectWorker.ts";
import type { EventSinkV2 } from "../src/orchestration-v2/EventSink.ts";

// Stream consumers pick up a published event on a later scheduler turn. Story.Runner waits as long.
const QUIET_TURNS = 16;

/**
 * Waits until the server is quiet: every due outbox effect ran, every keyed reaction finished,
 * and no event arrived while the stream consumers had turns to pick one up. The server's layers
 * must be built with `controller.tracker` as their `Quiescence`.
 */
export const make = (input: {
  readonly controller: Quiescence.QuiescenceController;
  readonly events: EventSinkV2["Service"];
  readonly effects: OrchestrationEffectWorkerV2["Service"];
}) =>
  Effect.gen(function* () {
    for (;;) {
      yield* input.effects.drain();
      yield* input.controller.awaitIdle;
      const before = yield* input.events.latestSequence();
      let idle = true;
      for (let turn = 0; idle && turn < QUIET_TURNS; turn += 1) {
        yield* Effect.yieldNow;
        idle = input.controller.isIdle();
      }
      if (!idle) continue;
      if ((yield* input.events.latestSequence()) === before && (yield* input.effects.drain()) === 0)
        return;
    }
  }).pipe(Effect.orDie);
