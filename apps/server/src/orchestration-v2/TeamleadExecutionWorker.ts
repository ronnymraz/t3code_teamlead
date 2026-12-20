import type { TeamleadScope, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { TeamleadExecution } from "./TeamleadExecution.ts";

type Change = { readonly threadId: ThreadId } | { readonly committed: TeamleadScope };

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
      // From the store the execution writes to, so no commit is followed on another instance.
      const commits = yield* execution.commits;
      yield* execution.recover;
      const threads = events.stream({ afterSequence }).pipe(
        Stream.tap(({ event }) =>
          event.type === "message.updated" && event.payload.role === "user"
            ? execution.observeActivity(event.threadId, false)
            : event.type === "turn-item.updated" &&
                (event.payload.type === "command_execution" ||
                  event.payload.type === "dynamic_tool") &&
                event.payload.status === "completed"
              ? execution.observeActivity(event.threadId, true)
              : Effect.void,
        ),
        Stream.map(({ event }) =>
          event.type === "subagent.updated"
            ? event.payload.origin === "provider_native"
              ? event.threadId
              : event.payload.childThreadId
            : event.type === "run.created" ||
                event.type === "run.updated" ||
                event.type === "thread.metadata-updated" ||
                event.type === "thread.interaction-mode-updated" ||
                event.type === "thread.unarchived" ||
                event.type === "runtime-request.updated" ||
                event.type === "provider-thread.updated"
              ? event.threadId
              : null,
        ),
        Stream.filter((threadId) => threadId !== null),
        Stream.map((threadId): Change => ({ threadId })),
      );
      yield* Stream.merge(
        threads,
        commits.pipe(Stream.map((committed): Change => ({ committed }))),
      ).pipe(
        Stream.runForEach((change) => {
          retryMs = 1000;
          const threadId = "committed" in change ? change.committed.leadThreadId : change.threadId;
          if (pending.has(threadId)) return Effect.void;
          const observation =
            "committed" in change
              ? execution.keepWakeLive(change.committed)
              : execution.observe(threadId);
          if (!observation) return Effect.void;
          pending.add(threadId);
          return runner.run(
            threadId,
            Effect.sync(() => pending.delete(threadId)).pipe(
              Effect.andThen(observation),
              Effect.tapError(Effect.logWarning),
              Effect.ignore,
            ),
          );
        }),
      );
    }).pipe(Effect.scoped);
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
