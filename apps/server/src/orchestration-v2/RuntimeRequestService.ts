import * as NodeUtil from "node:util";
import {
  MessageId,
  ProviderApprovalDecision,
  ProviderSessionId,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { teamleadControlTarget, teamleadDelivery } from "./TeamleadExecution.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export class RuntimeRequestResponseExecutionError extends Schema.TaggedError<RuntimeRequestResponseExecutionError>()(
  "RuntimeRequestResponseExecutionError",
  {
    reason: Schema.Literals([
      "request-missing",
      "request-not-ready",
      "request-not-resumable",
      "provider-session-not-active",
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
      case "unexpected-failure":
        return `Failed to respond to runtime request ${this.requestId} on thread ${this.threadId} via provider session ${this.providerSessionId}.`;
    }
  }
}

const isRuntimeRequestResponseExecutionError = Schema.is(RuntimeRequestResponseExecutionError);

export interface RuntimeRequestServiceV2Shape {
  /**
   * Returns `withheld` when TeamLead control holds the lead's answer, and `stale` when a
   * withdrawal or a later answer replaced it; neither was sent.
   */
  readonly respond: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly requestId: RuntimeRequestId;
    readonly decision?: ProviderApprovalDecision;
    readonly feedback?: string;
    readonly answers?: ProviderUserInputAnswers;
    /** A TeamLead lead's answer to its worker. */
    readonly fromLead?: boolean;
    /** When the lead's answer resolved the request. */
    readonly answeredAt?: string;
  }) => Effect.Effect<void | "withheld" | "stale", RuntimeRequestResponseExecutionError>;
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
          // A lead's answer that TeamLead withdrew reopened its request; nothing is sent.
          if (request.status !== "resolved" && input.fromLead === true) return "stale" as const;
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
          // The TeamLead delivery gate for the lead's answer: the decision and the submission hold
          // the delivery lock, which Halt and Take control wait for.
          const thread =
            input.fromLead === true ? yield* projections.getThreadShell(input.threadId) : null;
          const target = thread === null ? undefined : teamleadControlTarget(thread);
          const respond = session.value.respondToRuntimeRequest({
            requestId: input.requestId,
            ...(input.decision === undefined ? {} : { decision: input.decision }),
            ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
            ...(input.answers === undefined ? {} : { answers: input.answers }),
          });
          if (thread === null || target === undefined) return yield* respond;
          return yield* dispatch.withDeliveryLock(
            input.threadId,
            Effect.all([
              projections.getTeamleadControl(target.leadId, target.workerId),
              projections.getRuntimeRequest(input.threadId, input.requestId),
            ]).pipe(
              Effect.flatMap(([control, current]) =>
                // Only the answer the request still holds is sent; a withdrawal reopened it.
                current?.status !== "resolved" ||
                (input.answeredAt === undefined
                  ? !NodeUtil.isDeepStrictEqual(current.answers, input.answers)
                  : current.resolvedAt === null ||
                    DateTime.formatIso(current.resolvedAt) !== input.answeredAt)
                  ? Effect.succeed("stale" as const)
                  : teamleadDelivery({
                        control,
                        thread,
                        runs: [],
                        messages: [],
                        message: {
                          id: MessageId.make(`async-answer:${input.requestId}`),
                          createdBy: "agent",
                          creationSource: "mcp",
                        },
                      }) === undefined
                    ? respond
                    : Effect.succeed("withheld" as const),
              ),
            ),
          );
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
