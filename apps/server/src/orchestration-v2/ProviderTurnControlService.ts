import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  MessageId,
  type ModelSelection,
  type NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { handoffRefusal, ProviderHandoff } from "./ProviderHandoff.ts";
import { resolutionEvents } from "./TeamleadAnswers.ts";
import {
  deliveryGate,
  fenceOf,
  fenceRefusal,
  TeamleadDeliveryFenced,
} from "./TeamleadDeliveryFence.ts";
import {
  answerRequestId,
  questionNotice,
  sentByPerson,
  teamleadControlTarget,
  teamleadDelivery,
} from "./TeamleadExecution.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const INTERRUPT_CONFIRMATION_TIMEOUT = "2 seconds";

export class ProviderTurnControlError extends Schema.TaggedError<ProviderTurnControlError>()(
  "ProviderTurnControlError",
  {
    threadId: ThreadId,
    operation: Schema.Literals(["interrupt", "restart", "steer"]),
    providerTurnId: ProviderTurnId,
    turnCompleted: Schema.optional(Schema.Boolean),
    steerDeclined: Schema.optional(Schema.Boolean),
    /** The provider never confirmed the stop; Force stop is the way out. */
    unresponsive: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isProviderTurnControlError = Schema.is(ProviderTurnControlError);

export interface ProviderTurnControlServiceV2Shape {
  readonly interrupt: (input: {
    readonly subagent?: {
      readonly id: NodeId;
      readonly nativeTaskId: string;
      readonly requestedAt?: DateTime.Utc;
    };
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
  }) => Effect.Effect<
    void | ProviderAdapter.ProviderAdapterSubagentOutcome,
    ProviderTurnControlError
  >;
  readonly steer: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly messageId: MessageId;
    readonly modelSelection?: ModelSelection;
  }) => Effect.Effect<void, ProviderTurnControlError>;
  /** Best effort: a turn that ended or moved sessions picks the selection up when it next starts. */
  readonly applyModelSelection: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  /** Best effort: a provider thread that is no longer live picks the title up when its next turn starts. */
  readonly applyThreadTitle: (input: {
    readonly threadId: ThreadId;
    readonly title: string;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  readonly interruptAndAwaitTerminal: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly replacementProviderSessionId?: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly interruptedAttemptId: RunAttemptId;
  }) => Effect.Effect<void, ProviderTurnControlError>;
}

export class ProviderTurnControlServiceV2 extends Context.Service<
  ProviderTurnControlServiceV2,
  ProviderTurnControlServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnControlService/ProviderTurnControlServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnControlServiceV2,
  never,
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
  | McpAppModelContext.McpAppModelContext
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
> = Layer.effect(
  ProviderTurnControlServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;
    const dispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;

    const load = Effect.fn("ProviderTurnControlService.load")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerSessionId: ProviderSessionId;
      readonly replacementProviderSessionId?: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly operation: "interrupt" | "restart" | "steer";
      readonly messageId?: MessageId;
    }) {
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      const { providerThread, providerTurn } = context;
      const targetsRecordedSession = providerThread?.providerSessionId === input.providerSessionId;
      const targetsCommittedReplacement =
        input.operation === "restart" &&
        input.replacementProviderSessionId !== undefined &&
        providerThread?.providerSessionId === input.replacementProviderSessionId;
      if (
        providerThread === undefined ||
        providerTurn === undefined ||
        (!targetsRecordedSession && !targetsCommittedReplacement) ||
        providerTurn.providerThreadId !== providerThread.id
      ) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: "The recorded provider execution target is no longer valid.",
        });
      }
      // A restart-session command commits the replacement binding before its
      // process-bound effect runs. The old live runtime must still receive
      // the interrupt, but only when the projection matches the exact
      // replacement captured by that same durable effect.
      const interruptProviderThread = targetsRecordedSession
        ? providerThread
        : { ...providerThread, providerSessionId: input.providerSessionId };
      const continuingRun =
        input.operation === "steer" &&
        context.run?.status === "running" &&
        context.run.activeAttemptId === providerTurn.runAttemptId;
      if (providerTurn.status !== "running" && !continuingRun) {
        if (input.operation === "steer") {
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            providerTurnId: input.providerTurnId,
            turnCompleted: providerTurn.status === "completed",
            cause: "The provider turn ended before the steering message was delivered.",
          });
        }
        return {
          context,
          providerThread: interruptProviderThread,
          providerTurn,
          session: Option.none(),
        };
      }
      const session = yield* sessions.get(input.providerSessionId);
      if (Option.isNone(session)) {
        // Interrupt/restart against a already-released session must not fail
        // the durable effect (and retry 5x). The turn may still look running
        // in projection until recovery/finalization; there is no live adapter
        // to interrupt.
        if (input.operation === "interrupt" || input.operation === "restart") {
          yield* Effect.logWarning(
            "Provider interrupt/restart found no live session; treating as already stopped",
            {
              threadId: input.threadId,
              operation: input.operation,
              providerSessionId: input.providerSessionId,
              providerTurnId: input.providerTurnId,
              providerTurnStatus: providerTurn.status,
            },
          );
          return {
            context,
            providerThread: interruptProviderThread,
            providerTurn,
            session: Option.none(),
          };
        }
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: `Provider session ${input.providerSessionId} is not active.`,
        });
      }
      return { context, providerThread: interruptProviderThread, providerTurn, session };
    });

    const quiescence = yield* Quiescence;

    const awaitSettled = Effect.fn("ProviderTurnControlService.awaitSettled")(function* (
      threadId: ThreadId,
      target: ProjectionStore.ProjectionProviderControlTarget,
    ) {
      const isSettled = projections
        .getProviderControlContext(threadId, target)
        .pipe(
          Effect.map(
            ({ providerTurn, attempt }) =>
              providerTurn?.status !== "running" && attempt?.status !== "running",
          ),
        );
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      if (yield* isSettled) return;
      yield* quiescence.waiting(
        eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" || event.type === "run-attempt.updated",
          ),
          Stream.mapEffect(() => isSettled),
          Stream.takeUntil((settled) => settled),
          Stream.runDrain,
        ),
      );
    });

    return ProviderTurnControlServiceV2.of({
      applyModelSelection: Effect.fn("ProviderTurnControlService.applyModelSelection")(
        function* (input) {
          const { providerThread, providerTurn } = yield* projections.getRunningTurnContext(
            input.threadId,
          );
          if (
            providerThread?.id !== input.providerThreadId ||
            providerThread.providerSessionId !== input.providerSessionId ||
            providerTurn === undefined
          ) {
            return;
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session) || session.value.applyModelSelection === undefined) return;
          yield* session.value.applyModelSelection({
            providerThread,
            modelSelection: input.modelSelection,
          });
        },
      ),
      applyThreadTitle: Effect.fn("ProviderTurnControlService.applyThreadTitle")(function* (input) {
        const { thread, providerThreads } = yield* projections.getThreadRecords(input.threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === thread.activeProviderThreadId,
        );
        if (!providerThread?.providerSessionId) return;
        const session = yield* sessions.get(providerThread.providerSessionId);
        if (Option.isNone(session) || session.value.applyThreadTitle === undefined) return;
        yield* session.value.applyThreadTitle({ providerThread, title: input.title });
      }),
      interrupt: Effect.fn("ProviderTurnControlService.interrupt")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "interrupt" });
          const session = Option.isSome(loaded.session)
            ? loaded.session
            : yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session)) {
            if (input.subagent !== undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "No live provider session can confirm this subagent's outcome.",
              });
            }
            return;
          }
          if (input.subagent !== undefined) {
            if (session.value.stopSubagent === undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The provider does not support stopping a native subagent.",
              });
            }
            return yield* session.value.stopSubagent({
              providerThread: loaded.providerThread,
              nativeTaskId: input.subagent.nativeTaskId,
              ...(input.subagent.requestedAt === undefined
                ? {}
                : { requestedAt: input.subagent.requestedAt }),
            });
          }
          // Settled turns still reach adapters, which alone know whether background work remains.
          yield* session.value
            .interruptTurn({
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              requestRuntimeRestart: true,
            })
            .pipe(
              Effect.catchTags({
                ProviderAdapterInterruptTimeoutError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "interrupt",
                      providerTurnId: input.providerTurnId,
                      unresponsive: true,
                      cause,
                    }),
                  ),
              }),
            );
          if (loaded.providerTurn.status === "running") {
            // Let native terminal ingestion finalize the attempt before the Stop follow-up repairs it.
            const { runAttemptId } = loaded.providerTurn;
            yield* awaitSettled(input.threadId, {
              providerThreadId: input.providerThreadId,
              providerTurnId: input.providerTurnId,
              ...(runAttemptId === null ? {} : { attemptId: runAttemptId }),
            }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptAndAwaitTerminal: Effect.fn("ProviderTurnControlService.interruptAndAwaitTerminal")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "restart" });
          if (Option.isNone(loaded.session)) {
            // Without a live adapter, no terminal event can arrive; proceed to detach/start without polling.
            if (loaded.providerTurn.status === "running") {
              yield* Effect.logWarning(
                "Provider restart interrupt skipped; no live session for a still-projected running turn",
                {
                  threadId: input.threadId,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: input.providerTurnId,
                },
              );
            }
            return;
          }

          yield* loaded.session.value.interruptTurn({
            providerThread: loaded.providerThread,
            providerTurnId: loaded.providerTurn.id,
          });

          const settled = yield* awaitSettled(input.threadId, {
            providerThreadId: input.providerThreadId,
            providerTurnId: input.providerTurnId,
            attemptId: input.interruptedAttemptId,
          }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          if (Option.isSome(settled)) return;
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "restart",
            providerTurnId: input.providerTurnId,
            cause: `Provider turn ${input.providerTurnId} did not terminalize before restart.`,
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "restart",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      steer: Effect.fn("ProviderTurnControlService.steer")(
        function* (input) {
          const context = yield* projections.getProviderControlContext(input.threadId, input);
          const ownership = context.message?.delegatedCompletion;
          if (ownership !== undefined) {
            const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
              runIds: [ownership.parentRunId],
            });
            const cohort = projection.runs.find(
              (run) => run.id === ownership.parentRunId,
            )?.delegatedCompletion;
            if (
              cohort?.disposition !== "open" ||
              cohort.delivery?.messageId !== input.messageId ||
              cohort.delivery.generation !== ownership.generation ||
              cohort.delivery.taskIds.length === 0
            )
              return;
          }
          const loaded = yield* load({ ...input, operation: "steer" });
          if (Option.isNone(loaded.session)) return;
          const { message, run } = loaded.context;
          if (message === undefined || run === undefined) {
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              cause: "The persisted steering message or target run is missing.",
            });
          }
          const appContext = yield* McpAppModelContext.forProvider(
            mcpAppModelContext,
            input.threadId,
          );
          // The TeamLead gate: a held steer is declined back to the queue; one into a run Stop
          // reached, or that Stop ends in flight, is declined too, and its follow-up drops it. A
          // hold or Stop after this decision finds the fence's counters moved at the handoff.
          const thread = yield* projections.getThreadShell(input.threadId);
          const target = thread === null ? undefined : teamleadControlTarget(thread);
          const submit = loaded.session.value
            .steerTurn({
              threadId: input.threadId,
              runId: run.id,
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(appContext.length === 0 ? {} : { appContext }),
              message: {
                messageId: message.id,
                text: withMessageSenderNote(
                  message,
                  projectComposerContextForProvider({
                    text: message.text,
                    records: message.context?.records ?? [],
                  }),
                ),
                attachments: message.attachments,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: message.senderThreadId }),
              },
            })
            .pipe(
              // A TeamLead fence refused it before the adapter call: the steer goes back to the queue.
              Effect.catchIf(
                (cause) => handoffRefusal(cause) !== undefined,
                (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      steerDeclined: true,
                      cause:
                        fenceRefusal(handoffRefusal(cause))?.message ?? "The steer was not sent.",
                    }),
                  ),
              ),
              Effect.catchTags({
                ProviderAdapterSteerDeclinedError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      steerDeclined: true,
                      cause,
                    }),
                  ),
              }),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (isProviderTurnControlError(cause)) return yield* cause;
                  const current = yield* projections.getProviderControlContext(
                    input.threadId,
                    input,
                  );
                  const status = current.providerTurn?.status;
                  return yield* new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    turnCompleted: status === "completed",
                    cause,
                  });
                }),
              ),
            );
          if (thread === null || target === undefined) return yield* submit;
          const declined = (cause: string) =>
            new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              steerDeclined: true,
              cause,
            });
          // A person's answer on a TeamLead thread, which this steer hands over and resolves.
          const requestId = answerRequestId(message);
          const answerKey =
            requestId === undefined ? undefined : { threadId: input.threadId, requestId };
          const [answer] = answerKey === undefined ? [] : yield* projections.getAnswers(answerKey);
          const claim = answer?.author === "person" ? `steer:${answer.commandId}` : undefined;
          let claimed = false;
          // The answer this steer was for was dismissed or replaced: its text is never sent as
          // a plain steer, and no follow-up turn takes it on.
          let answerGone = answerKey !== undefined && answer === undefined;
          const retire = Effect.gen(function* () {
            const { turnItems } = yield* projections.getThreadRecords(
              input.threadId,
              ["turnItems"],
              {
                turnItemTypes: ["user_message"],
                turnItemStatuses: ["pending", "completed"],
                turnItemRunIds: [run.id],
              },
            );
            // Only this steer's own item, which no provider accepted and no later input rewrote.
            const item = turnItems.find(
              (candidate) =>
                candidate.type === "user_message" &&
                candidate.messageId === message.id &&
                candidate.text === message.text,
            );
            if (
              item === undefined ||
              (yield* projections.getAcceptedInputs(input.threadId)).has(`${message.id} ${run.id}`)
            )
              return;
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "turn-item.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
                  occurredAt: now,
                  payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
                },
              ],
            });
          });
          if (answerGone) return yield* retire;
          yield* dispatch
            .deliver(
              input.threadId,
              Effect.gen(function* () {
                // Read before the decision's reads, as at a turn start's final gate.
                const fenceThreads =
                  target.workerId === undefined
                    ? ([input.threadId] as const)
                    : ([input.threadId, target.leadId] as const);
                const fence = fenceOf(
                  fenceThreads,
                  yield* projections.getDeliveryEpochs(fenceThreads),
                  sentByPerson(message),
                  target.leadId,
                );
                // A notice to the lead about a worker's question also depends on that worker.
                const asked =
                  target.workerId === undefined
                    ? questionNotice(input.threadId, message)
                    : undefined;
                const [askedEpochs] =
                  asked === undefined ? [] : yield* projections.getDeliveryEpochs([asked.threadId]);
                const control = yield* projections.getTeamleadControl(
                  target.leadId,
                  target.workerId,
                );
                if (
                  teamleadDelivery({ control, thread, runs: [], messages: [], message }) !==
                  undefined
                )
                  return yield* new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    steerDeclined: true,
                    cause: "TeamLead control holds this message until release.",
                  });
                if (yield* projections.hasRunInterruptRequest(input.threadId, run.id))
                  return yield* declined("Stop reached this run before the steer was sent.");
                // A lead's answer reaches its worker only as the idle worker's next turn.
                if (answer?.author === "lead")
                  return yield* declined(
                    "The lead's answer starts the worker's next turn instead.",
                  );
                // Under the fence's locks, right before the adapter call: the notice still has
                // what it was decided on (that worker's hold counter and control, the question's
                // reservation and state), and the steer takes the answer it carries.
                const before = Effect.gen(function* () {
                  if (asked !== undefined) {
                    const [worker] = yield* projections.getDeliveryEpochs([asked.threadId]);
                    const current = yield* projections.getTeamleadControl(target.leadId);
                    const request = yield* projections.getRuntimeRequest(
                      asked.threadId,
                      asked.requestId,
                    );
                    if (
                      worker?.hold !== askedEpochs?.hold ||
                      current.holds(message.id, message) ||
                      request?.status !== "pending"
                    )
                      return yield* new TeamleadDeliveryFenced({
                        threadId: input.threadId,
                        stopped: false,
                      });
                  }
                  if (answerKey !== undefined && answer !== undefined && claim !== undefined) {
                    if (
                      (yield* projections.claimAnswer(answerKey, {
                        claim,
                        commandId: answer.commandId,
                        author: answer.author,
                      })) === undefined
                    ) {
                      answerGone = true;
                      return yield* new TeamleadDeliveryFenced({
                        threadId: input.threadId,
                        stopped: false,
                        changed: true,
                      });
                    }
                    claimed = true;
                  }
                });
                // The session manager checks the fence right before the adapter call.
                yield* submit.pipe(
                  Effect.provideService(
                    ProviderHandoff,
                    deliveryGate({ dispatch, read: projections.getDeliveryEpochs, fence, before }),
                  ),
                );
              }),
            )
            .pipe(
              Effect.catchTags({
                TeamleadDeliveryStopped: () =>
                  Effect.fail(declined("Stop ended this steer before the provider confirmed it.")),
              }),
              // Not accepted: the answer waits staged for the turn its steer becomes, or a retry.
              Effect.tapCause(() =>
                answerKey !== undefined && claim !== undefined && claimed
                  ? projections
                      .unclaimAnswer(answerKey, claim)
                      .pipe(Effect.ignoreCause({ log: true }))
                  : Effect.void,
              ),
              Effect.catchIf(
                () => answerGone,
                () => retire,
              ),
            );
          if (answerGone) return;
          // The provider confirmed it: the answer's question resolves, and rebuilt history may
          // show it.
          if (answerKey !== undefined && claim !== undefined && claimed && answer !== undefined) {
            const context = yield* projections.getRuntimeResponseContext(
              input.threadId,
              answerKey.requestId,
            );
            if (context.request !== undefined)
              yield* eventSink
                .write({
                  onlyIf: projections.acceptAnswer(answerKey, claim),
                  events: yield* resolutionEvents({
                    threadId: input.threadId,
                    request: context.request,
                    node: context.node,
                    item: context.item,
                    response: answer.response,
                    now: yield* DateTime.now,
                    eventId: idAllocator.allocate.event({ threadId: input.threadId }),
                  }),
                })
                .pipe(Effect.ignoreCause({ log: true }));
          }
          yield* projections
            .recordAcceptedInput({ threadId: input.threadId, messageId: message.id, runId: run.id })
            .pipe(Effect.catchCause((cause) => Effect.logWarning(cause)));
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
).pipe(Layer.provide(ThreadCommandExecutor.layer));
