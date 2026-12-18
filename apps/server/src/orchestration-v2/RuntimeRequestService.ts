import {
  type CommandId,
  MessageId,
  ProviderApprovalDecision,
  ProviderSessionId,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { handoffRefusal, ProviderHandoff } from "./ProviderHandoff.ts";
import { deliveryGate, fenceOf, TeamleadDeliveryFenced } from "./TeamleadDeliveryFence.ts";
import { resolutionEvents } from "./TeamleadAnswers.ts";
import { teamleadControlTarget } from "./TeamleadExecution.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export class RuntimeRequestResponseExecutionError extends Schema.TaggedError<RuntimeRequestResponseExecutionError>()(
  "RuntimeRequestResponseExecutionError",
  {
    reason: Schema.Literals([
      "request-missing",
      "request-not-ready",
      "request-not-resumable",
      "provider-session-not-active",
      "stopped",
      "answer-dropped",
      "unexpected-failure",
    ]),
    threadId: ThreadId,
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "request-missing":
        return `Runtime request ${this.requestId} no longer exists on thread ${this.threadId}.`;
      case "request-not-ready":
        return `Runtime request ${this.requestId} on thread ${this.threadId} is not ready for response execution.`;
      case "request-not-resumable":
        return `Runtime request ${this.requestId} on thread ${this.threadId} is not resumable on provider session ${this.providerSessionId}.`;
      case "provider-session-not-active":
        return `Provider session ${this.providerSessionId} is not active for runtime request ${this.requestId} on thread ${this.threadId}.`;
      case "stopped":
        return `Stop reached the run that asked runtime request ${this.requestId} on thread ${this.threadId} before the answer was sent.`;
      case "answer-dropped":
        return `The provider did not take the answer to runtime request ${this.requestId} on thread ${this.threadId}, so the question stays open.`;
      case "unexpected-failure":
        return `Failed to respond to runtime request ${this.requestId} on thread ${this.threadId} via provider session ${this.providerSessionId}.`;
    }
  }
}

const isRuntimeRequestResponseExecutionError = Schema.is(RuntimeRequestResponseExecutionError);

export interface RuntimeRequestServiceV2Shape {
  readonly respond: (input: {
    /** The respond command; on a TeamLead thread its staged answer is the one delivered. */
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly requestId: RuntimeRequestId;
    readonly decision?: ProviderApprovalDecision;
    readonly feedback?: string;
    readonly answers?: ProviderUserInputAnswers;
  }) => Effect.Effect<void, RuntimeRequestResponseExecutionError>;
}

export class RuntimeRequestServiceV2 extends Context.Service<
  RuntimeRequestServiceV2,
  RuntimeRequestServiceV2Shape
>()("t3/orchestration-v2/RuntimeRequestService/RuntimeRequestServiceV2") {}

export const layer: Layer.Layer<
  RuntimeRequestServiceV2,
  never,
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
> = Layer.effect(
  RuntimeRequestServiceV2,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const dispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;

    return RuntimeRequestServiceV2.of({
      respond: Effect.fn("RuntimeRequestService.respond")(
        function* (input) {
          const request = yield* projections.getRuntimeRequest(input.threadId, input.requestId);
          if (request === undefined) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-missing",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }
          // Dispatch persists resolution before this effect runs; pending requests are not executable.
          // On a TeamLead thread the question resolves once the provider accepts this command's
          // staged answer, so it is still pending here.
          const shell = yield* projections.getThreadShell(input.threadId);
          const target = shell === null ? undefined : teamleadControlTarget(shell);
          const key = { threadId: input.threadId, requestId: input.requestId };
          const [answer] = target === undefined ? [] : yield* projections.getAnswers(key);
          if (
            target === undefined
              ? request.status !== "resolved"
              : request.status !== "pending" ||
                answer?.commandId !== input.commandId ||
                answer.state !== "staged"
          ) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-not-ready",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }
          if (
            request.responseCapability.type !== "live" ||
            request.responseCapability.providerSessionId !== input.providerSessionId
          ) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-not-resumable",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session)) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "provider-session-not-active",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }
          const respond = session.value.respondToRuntimeRequest({
            requestId: input.requestId,
            ...(input.decision === undefined ? {} : { decision: input.decision }),
            ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
            ...(input.answers === undefined ? {} : { answers: input.answers }),
          });
          if (target === undefined || answer === undefined) return yield* respond;
          // A person's answer on a TeamLead thread is never held, so only a Stop fences it: one
          // that reached the asking run before this read, or one the handoff finds after it.
          const fenceThreads =
            target.workerId === undefined
              ? ([input.threadId] as const)
              : ([input.threadId, target.leadId] as const);
          const fence = fenceOf(
            fenceThreads,
            yield* projections.getDeliveryEpochs(fenceThreads),
            true,
            target.leadId,
          );
          const asking = (yield* projections.getRuntimeResponseContext(
            input.threadId,
            input.requestId,
          )).node?.runId;
          const stopped = new RuntimeRequestResponseExecutionError({
            reason: "stopped",
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
            requestId: input.requestId,
          });
          // The provider accepted the answer: its question resolves, and the claim ends with it.
          const resolve = Effect.fn("RuntimeRequestService.resolve")(function* (claim: string) {
            const context = yield* projections.getRuntimeResponseContext(
              input.threadId,
              input.requestId,
            );
            if (context.request === undefined || answer === undefined) return;
            yield* eventSink.write({
              onlyIf: projections.acceptAnswer(key, claim),
              events: yield* resolutionEvents({
                threadId: input.threadId,
                request: context.request,
                node: context.node,
                item: context.item,
                response: answer.response,
                now: yield* DateTime.now,
                eventId: idAllocator.allocate.event({ threadId: input.threadId }),
              }),
            });
          });
          if (asking != null && (yield* projections.hasRunInterruptRequest(input.threadId, asking)))
            return yield* stopped;
          const claim = `respond:${input.commandId}`;
          // The session manager checks the fence right before the adapter call, and this delivery
          // takes the staged answer there, so no other delivery hands it over too.
          yield* respond.pipe(
            Effect.provideService(
              ProviderHandoff,
              deliveryGate({
                dispatch,
                read: projections.getDeliveryEpochs,
                fence,
                before: Effect.gen(function* () {
                  if (
                    (yield* projections.claimAnswer(key, {
                      claim,
                      commandId: input.commandId,
                      author: "person",
                    })) === undefined
                  )
                    return yield* new TeamleadDeliveryFenced({
                      threadId: input.threadId,
                      stopped: false,
                      changed: true,
                    });
                }),
              }),
            ),
            Effect.catchIf(
              (error) => handoffRefusal(error) !== undefined,
              () => Effect.fail(stopped),
            ),
          );
          yield* resolve(claim).pipe(Effect.ignoreCause({ log: true }));
          // The provider confirmed it, so rebuilt history may show the answer.
          if (asking != null)
            yield* projections
              .recordAcceptedInput({
                threadId: input.threadId,
                messageId: MessageId.make(`async-answer:${input.requestId}`),
                runId: asking,
              })
              .pipe(Effect.catchCause((cause) => Effect.logWarning(cause)));
        },
        (effect, input) => {
          const key = { threadId: input.threadId, requestId: input.requestId };
          return effect.pipe(
            Effect.mapError((cause) =>
              isRuntimeRequestResponseExecutionError(cause)
                ? cause
                : new RuntimeRequestResponseExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerSessionId: input.providerSessionId,
                    requestId: input.requestId,
                    cause,
                  }),
            ),
            // A TeamLead answer the provider did not take is dropped, so its question is open for
            // another answer and a retry of this effect has nothing to send.
            Effect.catch((error) =>
              projections
                .dropAnswer(key, { states: ["staged", "claimed"], commandId: input.commandId })
                .pipe(
                  Effect.orElseSucceed(() => undefined),
                  Effect.flatMap((dropped) =>
                    Effect.fail(
                      dropped === undefined
                        ? error
                        : new RuntimeRequestResponseExecutionError({
                            reason: "answer-dropped",
                            threadId: input.threadId,
                            providerSessionId: input.providerSessionId,
                            requestId: input.requestId,
                            cause: error,
                          }),
                    ),
                  ),
                ),
            ),
            // Interrupted, as when a Stop cancels the effect: nothing will send this answer, so the
            // question is open for another.
            Effect.onInterrupt(() =>
              projections
                .dropAnswer(key, { states: ["staged", "claimed"], commandId: input.commandId })
                .pipe(Effect.ignore),
            ),
          );
        },
      ),
    });
  }),
).pipe(Layer.provide(ThreadCommandExecutor.layer));
