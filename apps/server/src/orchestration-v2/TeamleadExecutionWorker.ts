import type { ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { TeamleadExecution } from "./TeamleadExecution.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const startup = yield* ServerRuntimeStartup;
    const events = yield* EventSinkV2;
    const execution = yield* TeamleadExecution;
    const runner = yield* KeyedLock.makeRunner<ThreadId>();
    const pending = new Set<ThreadId>();
    let retryMs = 1000;
    const follow = Effect.gen(function* () {
      yield* startup.awaitCommandReady;
      // Include changes committed while the durable reservations are being recovered.
      const afterSequence = yield* events.latestSequence();
      yield* execution.recover;
      yield* events.stream({ afterSequence }).pipe(
        Stream.runForEach(({ event }) => {
          retryMs = 1000;
          const child =
            event.type === "subagent.updated"
              ? event.payload.origin === "provider_native"
                ? event.threadId
                : event.payload.childThreadId
              : event.type === "run.created" ||
                  event.type === "run.updated" ||
                  event.type === "thread.metadata-updated" ||
                  event.type === "runtime-request.updated" ||
                  event.type === "provider-thread.updated"
                ? event.threadId
                : null;
          if (!child || pending.has(child)) return Effect.void;
          const observation = execution.observe(child);
          if (!observation) return Effect.void;
          pending.add(child);
          return runner.run(
            child,
            Effect.sync(() => pending.delete(child)).pipe(
              Effect.andThen(observation),
              Effect.tapError(Effect.logWarning),
              Effect.ignore,
            ),
          );
        }),
      );
    });
    yield* follow.pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => Effect.logError("Teamlead event stream failed", cause),
        onSuccess: () => Effect.logWarning("Teamlead event stream ended"),
      }),
      Effect.andThen(() => Effect.sleep(retryMs)),
      Effect.tap(() =>
        Effect.sync(() => {
          retryMs = Math.min(30000, retryMs * 2);
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
