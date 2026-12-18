import {
  MessageId,
  ProviderApprovalDecision,
  ProviderSessionId,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { handoffRefusal, ProviderHandoff } from "./ProviderHandoff.ts";
import { deliveryGate, fenceOf } from "./TeamleadDeliveryFence.ts";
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
      case "unexpected-failure":
        return `Failed to respond to runtime request ${this.requestId} on thread ${this.threadId} via provider session ${this.providerSessionId}.`;
    }
  }
}

const isRuntimeRequestResponseExecutionError = Schema.is(RuntimeRequestResponseExecutionError);

export interface RuntimeRequestServiceV2Shape {
  readonly respond: (input: {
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
  ProjectionStore.ProjectionStoreV2 | ProviderSessionManager.ProviderSessionManagerV2
> = Layer.effect(
  RuntimeRequestServiceV2,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const dispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;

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
          if (request.status !== "resolved") {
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
          const shell = yield* projections.getThreadShell(input.threadId);
          const target = shell === null ? undefined : teamleadControlTarget(shell);
          if (target === undefined) return yield* respond;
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
          if (asking != null && (yield* projections.hasRunInterruptRequest(input.threadId, asking)))
            return yield* stopped;
          // The session manager checks the fence right before the adapter call.
          yield* respond.pipe(
            Effect.provideService(
              ProviderHandoff,
              deliveryGate({ dispatch, read: projections.getDeliveryEpochs, fence }),
            ),
            Effect.catchIf(
              (error) => handoffRefusal(error) !== undefined,
              () => Effect.fail(stopped),
            ),
          );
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
        (effect, input) =>
          effect.pipe(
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
          ),
      ),
    });
  }),
).pipe(Layer.provide(ThreadCommandExecutor.layer));
