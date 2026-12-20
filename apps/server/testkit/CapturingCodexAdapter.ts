import {
  MessageId,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as CodexAdapterSupport from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

/** Content the provider got: a turn start, a steer into a running turn, or an answer. */
export interface CapturedTurn {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly delivery?: "steer" | "answer";
}

/**
 * Seams a test arms mid-run; the adapter reads them on each call. A hook runs before the call is
 * captured, so content a hook fails or a Stop interrupts never counts as received.
 */
export interface CapturingHooks {
  beforeStart?:
    | ((
        input: ProviderAdapter.ProviderAdapterTurnInput,
      ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>)
    | undefined;
  beforeRespond?: Effect.Effect<void, ProviderAdapter.ProviderAdapterError> | undefined;
  beforeSteer?: Effect.Effect<void> | undefined;
  /** Before a native thread is created to replace a lost one. */
  beforeReplacementThread?: ((threadId: ThreadId) => Effect.Effect<void>) | undefined;
  /** After a held turn reports running and before its startTurn returns. */
  afterRunning?:
    | ((input: ProviderAdapter.ProviderAdapterTurnInput) => Effect.Effect<void>)
    | undefined;
}

/**
 * A Codex-shaped adapter that records every turn's input text, steer and answer,
 * and completes each turn at once with `response`. For tests of what a provider is sent.
 */
export const makeCapturingCodexAdapter = (
  capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  options: {
    readonly response: string;
    readonly modelSelection: ModelSelection;
    readonly driver?: ProviderDriverKind;
    /**
     * Holds each turn open until this completes, so a test can act mid-turn. `"dropped"` ends the
     * turn as a provider that dropped the request before keeping it.
     */
    readonly holdTurn?: Effect.Effect<void | "dropped">;
    readonly hooks?: CapturingHooks;
  },
) => {
  const driver = options.driver ?? ProviderDriverKind.make("codex");
  const instanceId = options.driver
    ? options.modelSelection.instanceId
    : ProviderInstanceId.make("codex");
  const unimplemented = (detail: string) =>
    Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexAdapterSupport.CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: options.modelSelection.model,
          capabilities: CodexAdapterSupport.CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const providerTurnUpdate = (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          status: "running" | "completed" | "interrupted",
          startedAt: DateTime.Utc,
          completedAt: DateTime.Utc | null,
        ): ProviderAdapter.ProviderAdapterEvent => ({
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: ProviderTurnId.make(`provider-turn:${turnInput.threadId}:${turnInput.runOrdinal}`),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: {
              driver,
              nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
              strength: "strong",
            },
            ...(options.driver && { model: options.modelSelection.model }),
            ordinal: turnInput.runOrdinal,
            status,
            startedAt,
            completedAt,
          },
        });
        // Turns a held turn's Stop ends, by provider turn.
        const heldTurns = new Map<ProviderTurnId, ProviderAdapter.ProviderAdapterTurnInput>();
        const finishTurn = (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            const eventTime = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(
              `provider-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
            );
            yield* PubSub.publishAll(events, [
              providerTurnUpdate(turnInput, "completed", eventTime, eventTime),
              {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(
                    `turn-item:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                  ),
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  nodeId: turnInput.rootNodeId,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turnInput.runOrdinal * 100 + 1,
                  status: "completed",
                  title: null,
                  startedAt: eventTime,
                  completedAt: eventTime,
                  updatedAt: eventTime,
                  type: "assistant_message",
                  messageId: MessageId.make(
                    `message:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                  ),
                  text: options.response,
                  streaming: false,
                },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId,
                runOrdinal: turnInput.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>);
          });
        const dropTurn = (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
          PubSub.publish(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turnInput.providerThread.id,
            providerTurnId: ProviderTurnId.make(
              `provider-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
            ),
            runOrdinal: turnInput.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
            promptDropped: true,
          });
        return {
          instanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (
                threadInput.forceNewNativeThread === true &&
                options.hooks?.beforeReplacementThread !== undefined
              )
                yield* options.hooks.beforeReplacementThread(threadInput.threadId);
              const createdAt = yield* DateTime.now;
              // A forced new native thread replaces a lost one, so it gets a fresh native id.
              const nativeThreadId =
                threadInput.forceNewNativeThread === true
                  ? `${driver}:${threadInput.threadId}:replacement`
                  : `${driver}:${threadInput.threadId}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (options.hooks?.beforeStart !== undefined)
                yield* options.hooks.beforeStart(turnInput);
              yield* Ref.update(capturedTurns, (turns) => [
                ...turns,
                {
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                },
              ]);
              if (options.holdTurn !== undefined) {
                // Ends the turn later, as a live provider does; startTurn returns now.
                // Until then the turn is running, so Stop and steering can target it.
                heldTurns.set(
                  ProviderTurnId.make(
                    `provider-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                  ),
                  turnInput,
                );
                yield* PubSub.publish(
                  events,
                  providerTurnUpdate(turnInput, "running", yield* DateTime.now, null),
                );
                if (options.hooks?.afterRunning !== undefined)
                  yield* options.hooks.afterRunning(turnInput);
                yield* Effect.forkDetach(
                  options.holdTurn.pipe(
                    Effect.flatMap((outcome) =>
                      outcome === "dropped" ? dropTurn(turnInput) : finishTurn(turnInput),
                    ),
                  ),
                );
                return;
              }
              yield* finishTurn(turnInput);
            }),
          steerTurn: (steerInput) =>
            (options.hooks?.beforeSteer ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(capturedTurns, (turns) => [
                  ...turns,
                  {
                    threadId: steerInput.threadId,
                    providerThreadId: steerInput.providerThread.id,
                    text: steerInput.message.text,
                    delivery: "steer" as const,
                  },
                ]),
              ),
            ),
          // A held turn ends as interrupted, as a provider reports a Stop it took.
          interruptTurn: ({ providerTurnId }) =>
            Effect.gen(function* () {
              const turnInput = heldTurns.get(providerTurnId);
              if (turnInput === undefined) return;
              heldTurns.delete(providerTurnId);
              const eventTime = yield* DateTime.now;
              yield* PubSub.publishAll(events, [
                providerTurnUpdate(turnInput, "interrupted", eventTime, eventTime),
                {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  status: "interrupted",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>);
            }),
          respondToRuntimeRequest: (response) =>
            (options.hooks?.beforeRespond ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(capturedTurns, (turns) => [
                  ...turns,
                  {
                    threadId: sessionInput.threadId,
                    providerThreadId: ProviderThreadId.make(
                      `provider-thread:${driver}:${sessionInput.threadId}`,
                    ),
                    text: JSON.stringify(response.answers ?? response.decision ?? null),
                    delivery: "answer" as const,
                  },
                ]),
              ),
            ),
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in this test"),
          rollbackThread: () => unimplemented("rollbackThread unused in this test"),
          forkThread: () => unimplemented("forkThread unused in this test"),
        };
      }),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
};
