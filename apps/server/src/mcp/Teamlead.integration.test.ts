import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as Landing from "../orchestration-v2/TeamleadLanding.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ChildProcessSpawner } from "effect/process";
import { beforePush } from "../orchestration-v2/TeamleadLandingHooks.ts";
import { CommandReceiptStoreV2 } from "../orchestration-v2/CommandReceiptStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import { SourceControlProviderKind } from "@t3tools/contracts";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as Exit from "effect/Exit";
import { AuthOrchestrationOperateScope, AuthSessionId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as QuestionReactor from "../orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as TeamleadRpc from "../orchestration-v2/TeamleadRpc.ts";
import * as TeamleadExecutionWorker from "../orchestration-v2/TeamleadExecutionWorker.ts";
import { continueRestartedRun } from "../orchestration-v2/RestartContinuation.ts";
import { ProviderRuntimeRecoveryService } from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestrationEffectWorkerV2 } from "../orchestration-v2/EffectWorker.ts";
import { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { McpSchema, McpServer } from "effect/ai";
import * as Store from "../orchestration-v2/TeamleadProjectionStore.ts";
import {
  answeringLead,
  layer as executionLayer,
  WorkerRuntime,
  TeamleadExecution,
} from "../orchestration-v2/TeamleadExecution.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { workerCommandId } from "../orchestration-v2/TeamleadExecution.ts";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  RunId,
  ScheduledTaskId,
  TurnItemId,
  RuntimeRequestId,
  type TeamleadActor,
  type TeamleadAttempt,
  type TeamleadUpdate,
  type TeamleadCommand,
  type TeamleadError,
  TeamleadAttemptId,
  TeamleadPlan,
  type TeamleadLandingTarget,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  OrchestratorMcpDelegateTaskInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  type CapturedTurn,
  type CapturingHooks,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import { makeProviderSession } from "../../testkit/PersistenceFixtures.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";

const decodePlan = Schema.decodeUnknownSync(TeamleadPlan);
const decodeDelegateTask = Schema.decodeEffect(OrchestratorMcpDelegateTaskInput);

type RestartStep =
  /** The lead and the worker have turns running when the server stops. */
  | "turns"
  /** Only the lead has a turn running; the provider never accepted the worker's assignment. */
  | "lead turn"
  /** The provider accepts the worker's assignment. */
  | "worker turn"
  /** The lead queues an unattended MCP follow-up for itself. */
  | "follow-up"
  /** The lead's running turn ends while the worker keeps running. */
  | "complete lead"
  /** The user sends the lead a message, which starts at once. */
  | "message lead"
  /** The worker sends the idle lead an instruction over MCP, which starts at once. */
  | "worker message"
  /** The worker's MCP instruction to the idle lead queues behind the person's queued message. */
  | "worker message queued"
  /** TeamLead sends the lead a decision as a system notification queued after its active run. */
  | "wake lead"
  /** The user resumes the lead's or the worker's held queue, as the client's Resume does. */
  | "resume queue"
  | "resume worker queue"
  /** The effect worker runs every pending effect; provider starts reach the capturing adapter. */
  | "deliver"
  /** Every running turn ends, then the queued-run sweep moves each queue. */
  | "finish turns"
  /** The user queues a follow-up for the worker. */
  | "later"
  /** The user picks the worker's queued follow-up with Send now. */
  | "send now later"
  /** The user picks the worker's held assignment with Send now, which is refused. */
  | "send now assignment"
  /** The user picks the lead's held MCP follow-up with Send now, which is refused. */
  | "send now step two"
  /** The user picks the lead's held MCP follow-up with Send now, which starts it. */
  | "pick step two"
  /** The client sends that Send now again with the same command, as after a lost reply. */
  | "replay pick step two"
  /** A path that skips the queue's rules starts the lead's follow-up and enqueues its turn start. */
  | "force start step two"
  /** The put-back start's reaction starts the person's queued note on the lead. */
  | "await queue move"
  /** The worker's follow-up commits a result and ends. */
  | "complete later"
  | "snooze worker"
  /** Taken over before the provider accepted it, the assignment goes back to the queue. */
  | "push back"
  | "halt"
  | "take control"
  /** The user stops the lead's running turn. */
  | "stop"
  /** The user stops the held lead, as the client's Stop does. */
  | "stop lead"
  /** The user stops the worker, as the client's Stop does. */
  | "stop worker"
  | "crash"
  /** The shutdown finalizer prepares continuations and releases sessions, then the server starts. */
  | "graceful"
  /** The effect worker runs each pending restart continuation. */
  | "continue"
  /** The user sends the held thread a new instruction, which starts at once. */
  | "redirect"
  | "complete redirect"
  /** The provider accepts the redirect on the thread's native thread. */
  | "run redirect"
  | "release"
  /** The release commits, then the server exits before any queue moves. */
  | "release cut"
  /** The client retries the cut release after the restart. */
  | "replay release"
  /** The worker's running assignment commits its result. */
  | "commit result"
  /** The user edits the worker's queued follow-up. */
  | "edit later"
  /** The client sends the Send now on the worker's follow-up again with the same command. */
  | "replay send now later"
  /** A Send now on the lead's follow-up reuses the command id of an accepted message. */
  | "mismatched pick step two"
  /** A scheduled prompt for the lead, which starts at once when the lead is idle. */
  | "scheduled lead"
  /** The user queues a note for the lead. */
  | "queue lead note"
  /** The recurring scheduler steers the lead's queued scheduled prompt into its running turn. */
  | "steer check"
  /** A scheduled prompt in auto mode steers the running turn of the lead or the worker. */
  | "scheduled steer lead"
  | "scheduled steer worker"
  /** A scheduled prompt in auto mode for the running lead, which may steer or queue. */
  | "scheduled send lead"
  /** The worker's running assignment asks a live question. */
  | "worker question"
  /** The lead answers the worker's question with `t3_pending_request` and waits for the call. */
  | "lead answer"
  /** The user answers the worker's question. */
  | "person answer"
  /** The lead's answer call, left running: it waits for the worker's turn start or a held hook. */
  | "lead answer waiting"
  /** The user resumes the lead's interrupted run of the worker's instruction, as the client's Resume does. */
  | "resume apply"
  /** The lead's MCP `t3_queue` edits the worker's queued "later". */
  | "agent edit later"
  /** The worker's MCP `t3_queue` promotes the lead's queued scheduled prompt to steer. */
  | "agent promote check"
  /** The worker's running assignment asks a question answered by message. */
  | "worker message question"
  /** Retry, with the user's Stop of the lead committing after its validation (t54 B4). */
  | "retry stopped mid-validate"
  /** The next turn start on the lead or the worker loses its native session before the prompt. */
  | "lose native session lead"
  | "lose native session worker"
  /** A scheduled prompt for the worker, which starts at once when the worker is idle. */
  | "scheduled worker"
  /** The provider holds the next answer it receives until "release answer". */
  | "hold answer"
  | "await answer held"
  | "release answer"
  /** The provider holds the next steer it receives until "release steer". */
  | "hold steer"
  | "await steer held"
  | "release steer"
  /** The effect worker runs every pending effect in the background; the row's end joins it. */
  | "deliver in background"
  /** One control-lane claim, which must take the pending Stop interrupt. */
  | "run control lane"
  /** The worker's assignment start waits for Take control of that worker inside the provider call. */
  | "take control inside start"
  /** The provider holds the next lead turn start until "release start". */
  | "hang next lead start"
  | "await start hung"
  | "release start"
  /** Halt while a delivery is in flight; it commits at once, without waiting for the delivery. */
  | "halt during delivery"
  /** The provider holds the next replacement of a lost native thread until "release replacement". */
  | "hold replacement thread"
  | "await replacement held"
  | "release replacement"
  /** The worker's next turn start holds at its final gate, as the gate reads TeamLead control. */
  | "hold worker gate"
  | "await worker gate held"
  | "release worker gate"
  /** The provider refuses the next answer it receives with a protocol error. */
  | "reject next answer"
  /** The worker's next turn reports running, then its start holds until "release worker start". */
  | "hold worker start running"
  | "await worker start running"
  | "release worker start"
  /** One turns-lane claim in the background, which runs the worker's pending start. */
  | "start worker in background"
  /** The worker's running turn ends as Stop's interrupt reports it. */
  | "await worker interrupted"
  /** The user sends the worker "Fresh prompt", which starts at once. */
  | "fresh prompt"
  /** One turns-lane claim, which must find a start to run. */
  | "run turns lane"
  /** The worker's running turn ends while the lead keeps running. */
  | "complete worker"
  /** The last lead answer call returns within a few seconds. */
  | "await answer settled"
  /** The lead's last answer call is interrupted, as a dropped MCP call is. */
  | "interrupt lead call"
  /** The user reserves the worker's question, as the client's Reserve for me does. */
  | "reserve question"
  /** The user stops the lead as the client's Stop does; the delegated Stop it queues has not run. */
  | "stop lead only"
  /** The user stops the lead and leaves its tasks running. */
  | "stop lead alone"
  /**
   * The next turn start holds inside the session manager at its per-turn feedback settings read,
   * after its other preparation and before the adapter call, until "release start feedback read".
   */
  | "hold start feedback read"
  | "await start feedback read"
  | "release start feedback read"
  /** The next live lead answer holds after its call staged it, until "release answer read". */
  | "hold answer read"
  | "await answer read held"
  | "release answer read"
  /** The lead answers the worker's question in the background. */
  | "lead answer in background"
  /** Every lead answer call so far has returned. */
  | "await lead answers"
  /**
   * The next live lead answer holds in its delivery, after it read its staged answer and before
   * its session lookup, until "release lead delivery".
   */
  | "hold lead delivery"
  | "await lead delivery held"
  | "release lead delivery"
  /** The user dismisses the worker's question, as the client's Dismiss does. */
  | "dismiss question"
  /** The user edits the text of the worker's queued answer turn. */
  | "edit answer"
  /** The lead promotes the worker's queued answer turn to steer its running turn, over MCP. */
  | "lead promote answer"
  /** The user promotes the worker's queued answer turn to steer its running turn. */
  | "person promote answer"
  /** TeamLead's question reactor tells the lead about the worker's pending question. */
  | "question notice"
  /** A steer into the lead holds after its TeamLead control read, before its handoff. */
  | "hold lead steer decision"
  | "await lead steer decision"
  | "release lead steer decision"
  /** The answer the provider holds stays held; answers after it no longer wait. */
  | "unhook answer"
  /** The user answers the worker's question again, with a new command. */
  | "person answer again"
  /** The provider refuses the worker's next turn start before its prompt. */
  | "refuse next worker start";

interface RestartRow {
  readonly name: string;
  readonly steps: ReadonlyArray<RestartStep>;
  readonly continueAfterRestart?: false;
  /** The user takes control of the worker between its checkout permission read and release. */
  readonly takenDuringCheckout?: true;
  /** Runs by ordinal as `label ordinal status`; a held queue entry ends with `held`. */
  readonly lead: ReadonlyArray<string>;
  readonly worker: ReadonlyArray<string>;
  /** Pending provider starts on the lead and on the worker. */
  readonly starts: readonly [lead: number, worker: number];
  readonly task: TeamleadAttempt["status"];
  /** A lead whose only message is still queued has no turn that ran, so it admits no work. */
  readonly retry?: "admitted" | "refused" | "unavailable" | "stopped";
  /** Assign reviewer starts a reviewer for the worker's completed result. */
  readonly review?: true;
  /** What reached the provider: `thread: label` per turn, `thread: steer label`, `thread: answer`. */
  readonly provider?: ReadonlyArray<string>;
  /** The run whose turn the completed result names. */
  readonly resultBy?: string;
  /** The worker's question after its last step. */
  /** The worker's question at the end: pending, resolved, or cancelled by a Stop. */
  readonly question?: "open" | "answered" | "closed";
  /** Each lead answer call's outcome, in order: delivered, or the refusal it returned. */
  readonly answers?: ReadonlyArray<string>;
  /** Text no provider input may contain, such as held work in rebuilt history. */
  readonly notSent?: ReadonlyArray<string>;
  /** Each promotion of the answer turn to steer: "steered", or the refusal it returned. */
  readonly promotions?: ReadonlyArray<string>;
  /** Each edit of the queued answer turn: "edited", or the refusal it returned. */
  readonly edits?: ReadonlyArray<string>;
}

// t26 rows fail before round 3 (88bfc9b); t32 rows fail on round 3 (01b70a8).
const restartRows = [
  {
    name: "worker restart",
    steps: ["turns", "crash", "crash", "continue"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  // t26 B1: a second shutdown before the continuation runs.
  {
    name: "graceful restart",
    steps: ["turns", "graceful", "graceful", "continue"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "resend restarts",
    steps: ["lead turn", "crash", "graceful", "continue"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "follow-up restart",
    steps: ["turns", "follow-up", "graceful", "continue"],
    lead: ["lead 1 cancelled", "step two 2 queued held", "continue lead 3 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "halt restart",
    steps: ["turns", "halt", "later", "graceful", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "later 2 queued held", "continue assignment 3 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "halt crash",
    steps: ["lead turn", "halt", "crash", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "halt resend",
    steps: ["lead turn", "halt", "graceful", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 starting"],
    starts: [1, 1],
    task: "starting",
  },
  // Resume after a third restart still continues each cut turn once.
  {
    name: "halt restarts",
    steps: ["turns", "halt", "crash", "continue", "crash", "crash", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "takeover restart",
    steps: ["turns", "take control", "graceful", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "takeover crash",
    steps: ["turns", "take control", "crash", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "takeover resend",
    steps: ["lead turn", "take control", "graceful", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "takeover resend crash",
    steps: ["lead turn", "take control", "crash", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 starting"],
    starts: [1, 1],
    task: "starting",
  },
  // t26 S2: the user's finished redirect supersedes the held cut turn.
  {
    name: "halt stale",
    steps: ["turns", "halt", "graceful", "continue", "redirect", "complete redirect", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 cancelled", "redirect 3 completed"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [0, 1],
    task: "starting",
  },
  {
    name: "takeover stale",
    steps: [
      "turns",
      "take control",
      "graceful",
      "continue",
      "redirect",
      "complete redirect",
      "release",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 cancelled", "redirect 3 completed"],
    starts: [1, 0],
    task: "completed",
  },
  // t32 B1: the unsent assignment keeps ordinal 1, and the user's finished redirect retires it.
  {
    name: "takeover redirect",
    steps: [
      "lead turn",
      "take control",
      "graceful",
      "continue",
      "redirect",
      "complete redirect",
      "release",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "redirect 2 completed"],
    starts: [1, 0],
    task: "completed",
  },
  // t32 B2: a second restart cuts the redirect, and only the redirect's continuation runs.
  {
    name: "halt redirect cut",
    steps: [
      "turns",
      "halt",
      "graceful",
      "continue",
      "redirect",
      "run redirect",
      "graceful",
      "continue",
      "release",
    ],
    lead: [
      "lead 1 cancelled",
      "continue lead 2 cancelled",
      "redirect 3 cancelled",
      "continue redirect 4 starting",
    ],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "takeover redirect cut",
    steps: [
      "turns",
      "take control",
      "graceful",
      "continue",
      "redirect",
      "run redirect",
      "graceful",
      "continue",
      "release",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 cancelled", "continue continue lead 3 starting"],
    worker: [
      "assignment 1 cancelled",
      "continue assignment 2 cancelled",
      "redirect 3 cancelled",
      "continue redirect 4 starting",
    ],
    starts: [1, 1],
    task: "starting",
  },
  // t32 B3: Resume continues the cut turn before the follow-up queued behind it.
  {
    name: "halt follow-up",
    steps: ["turns", "follow-up", "halt", "graceful", "continue", "release"],
    lead: ["lead 1 cancelled", "step two 2 queued held", "continue lead 3 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  // t32 S1: startup moves the queues of a release whose commit outlived its promotion.
  {
    name: "halt release cut",
    steps: ["turns", "halt", "graceful", "continue", "release cut", "crash", "replay release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  {
    name: "takeover release cut",
    steps: [
      "lead turn",
      "take control",
      "graceful",
      "continue",
      "release cut",
      "crash",
      "continue",
      "replay release",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 cancelled", "continue continue lead 3 starting"],
    worker: ["assignment 1 starting"],
    starts: [1, 1],
    task: "starting",
  },
  // Stop while held ends the queued continuations. t71 B2: Resume lifts the lead's Stop, as a
  // person's message to the lead does, so admission passes again.
  {
    name: "halt stop",
    steps: ["turns", "halt", "graceful", "continue", "stop lead", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 cancelled"],
    worker: ["assignment 1 cancelled", "continue assignment 2 cancelled"],
    starts: [0, 0],
    task: "cancelled",
  },
  {
    name: "restart disabled",
    steps: ["turns", "crash"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    retry: "admitted",
  },
  // t26 S1: the user's Stop refuses Retry until the user messages the lead.
  {
    name: "stop retry",
    steps: ["turns", "stop", "crash"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    retry: "refused",
  },
  // t38 B1: Stop reaches the cut turn when it lands on a continuation that never started.
  {
    name: "halt stop chain",
    steps: ["turns", "crash", "continue", "halt", "crash", "continue", "stop lead", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 cancelled", "continue continue lead 3 cancelled"],
    worker: [
      "assignment 1 cancelled",
      "continue assignment 2 cancelled",
      "continue continue assignment 3 cancelled",
    ],
    starts: [0, 0],
    task: "cancelled",
  },
  {
    name: "stop chain",
    steps: ["turns", "crash", "continue", "crash", "stop lead", "continue"],
    lead: ["lead 1 cancelled", "continue lead 2 cancelled"],
    worker: ["assignment 1 cancelled", "continue assignment 2 cancelled"],
    starts: [0, 0],
    task: "cancelled",
    retry: "refused",
  },
  // t38 B2: startup starts no agent message ahead of the user's unsent one, as on any thread.
  {
    name: "unsent message",
    steps: ["turns", "complete lead", "message lead", "follow-up", "crash", "continue"],
    lead: ["lead 1 completed", "note 2 queued held", "step two 3 queued held"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [0, 1],
    task: "starting",
  },
  // The pushed-back assignment is not cut, so no worker completion reaches the lead's queue.
  {
    name: "unsent message disabled",
    steps: [
      "lead turn",
      "take control",
      "push back",
      "complete lead",
      "message lead",
      "follow-up",
      "crash",
    ],
    continueAfterRestart: false,
    lead: ["lead 1 completed", "note 2 queued held", "step two 3 queued held"],
    worker: ["assignment 1 queued"],
    starts: [0, 0],
    task: "starting",
  },
  // t38 B3: the user's finished instruction retires the agent's held send on Resume.
  {
    name: "halt send stale",
    steps: [
      "turns",
      "complete lead",
      "worker message",
      "halt",
      "crash",
      "continue",
      "redirect",
      "complete redirect",
      "release",
    ],
    lead: ["lead 1 completed", "apply 2 cancelled", "redirect 3 completed"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [0, 1],
    task: "starting",
  },
  // t38 B4: a follow-up sent while held is the reviewable result after Release.
  {
    name: "takeover send now",
    steps: [
      "turns",
      "take control",
      "later",
      "crash",
      "continue",
      "send now later",
      "complete later",
      "release",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "later 2 completed", "continue assignment 3 cancelled"],
    starts: [1, 0],
    task: "completed",
    review: true,
  },
  // t38 S1: Send now refuses held work and leaves the user's unsent message held.
  {
    name: "takeover unsent redirect",
    steps: [
      "lead turn",
      "take control",
      "crash",
      "redirect",
      "crash",
      "continue",
      "send now assignment",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 queued", "redirect 2 queued held"],
    starts: [1, 0],
    task: "starting",
  },
  // Released held work waits behind the user's unsent message, on Release and at startup.
  {
    name: "takeover unsent redirect release",
    steps: ["lead turn", "take control", "crash", "redirect", "crash", "continue", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 queued", "redirect 2 queued held"],
    starts: [1, 0],
    task: "starting",
  },
  {
    name: "takeover unsent redirect release cut",
    steps: [
      "lead turn",
      "take control",
      "crash",
      "redirect",
      "crash",
      "release cut",
      "crash",
      "continue",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 queued", "redirect 2 queued held"],
    starts: [1, 0],
    task: "starting",
  },
  {
    name: "halt send now",
    steps: ["turns", "follow-up", "halt", "graceful", "continue", "send now step two", "release"],
    lead: ["lead 1 cancelled", "step two 2 queued held", "continue lead 3 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 starting"],
    starts: [1, 1],
    task: "starting",
  },
  // t38 S2: release decides a held continuation under the thread's current eligibility.
  {
    name: "takeover snooze",
    steps: ["turns", "take control", "crash", "continue", "snooze worker", "release"],
    lead: ["lead 1 cancelled", "continue lead 2 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 cancelled"],
    starts: [1, 0],
    task: "cancelled",
  },
  {
    name: "takeover snooze release cut",
    steps: [
      "turns",
      "take control",
      "crash",
      "continue",
      "snooze worker",
      "release cut",
      "crash",
      "continue",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 cancelled", "continue continue lead 3 starting"],
    worker: ["assignment 1 cancelled", "continue assignment 2 cancelled"],
    starts: [1, 0],
    task: "cancelled",
  },
  // t42 finding 1: TeamLead work waits behind a person's held message, in either order.
  {
    name: "held note wake",
    steps: ["lead turn", "message lead", "crash", "wake lead", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted", "note 2 queued held", "wake 3 queued held"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  {
    name: "held note wake resume",
    steps: ["lead turn", "message lead", "crash", "wake lead", "resume queue", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted", "note 2 running", "wake 3 queued"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["lead: note"],
  },
  {
    name: "wake held note resume",
    steps: ["lead turn", "wake lead", "message lead", "crash", "resume queue", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted", "wake 2 queued", "note 3 running"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["lead: note"],
  },
  {
    name: "follow-up held note resume",
    steps: ["lead turn", "follow-up", "message lead", "crash", "resume queue", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted", "step two 2 queued", "note 3 running"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["lead: note"],
  },
  // The cut worker's completion bookkeeping releases the lead's follow-up, which still waits.
  {
    name: "unsent message disabled cut worker",
    steps: ["turns", "complete lead", "message lead", "follow-up", "crash", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 completed", "note 2 queued held", "step two 3 queued"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  // Released restart work does not jump the user's message that queue.resume releases.
  {
    name: "takeover unsent redirect resume",
    steps: [
      "lead turn",
      "take control",
      "crash",
      "redirect",
      "crash",
      "continue",
      "release",
      "resume worker queue",
      "deliver",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 running"],
    worker: ["assignment 1 queued", "redirect 2 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: continue lead", "worker: redirect"],
  },
  // t43 B2: a takeover during checkout puts the assignment back as a hold at turn start does.
  {
    name: "checkout takeover redirect",
    takenDuringCheckout: true,
    steps: ["lead turn", "redirect", "complete redirect", "release", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 cancelled", "redirect 2 completed"],
    starts: [0, 0],
    task: "completed",
    provider: [],
  },
  {
    name: "checkout takeover restart",
    takenDuringCheckout: true,
    steps: ["lead turn", "crash", "release", "deliver"],
    lead: ["lead 1 cancelled", "continue lead 2 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "lead: continue lead"],
  },
  {
    name: "checkout takeover stop",
    takenDuringCheckout: true,
    steps: ["lead turn", "stop worker", "release", "resume worker queue", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 cancelled"],
    starts: [0, 0],
    task: "cancelled",
    provider: [],
  },
  {
    name: "checkout takeover redirect restart",
    takenDuringCheckout: true,
    continueAfterRestart: false,
    steps: [
      "lead turn",
      "redirect",
      "run redirect",
      "crash",
      "release",
      "resume worker queue",
      "deliver",
    ],
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 cancelled", "redirect 2 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  // t43 B3: a lead whose first message is still queued has no executed run to queue behind.
  {
    name: "first message wake",
    steps: ["crash", "wake lead", "deliver"],
    lead: ["lead 1 queued held", "wake 2 queued held"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    retry: "unavailable",
    provider: ["worker: assignment"],
  },
  {
    name: "first message wake disabled",
    steps: ["crash", "wake lead", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 queued held", "wake 2 queued held"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    retry: "unavailable",
    provider: [],
  },
  {
    name: "first message worker message",
    steps: ["crash", "worker turn", "worker message queued", "deliver"],
    lead: ["lead 1 queued held", "apply 2 queued held"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    retry: "unavailable",
    provider: [],
  },
  // t43 B4: a send a hold put back waits for a person's message queued before it.
  {
    name: "halt wake note resume",
    steps: [
      "turns",
      "complete lead",
      "wake lead",
      "message lead",
      "halt",
      "deliver",
      "release",
      "deliver",
      "finish turns",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 3 completed", "wake 4 running"],
    worker: ["assignment 1 completed"],
    starts: [0, 0],
    task: "completed",
    provider: ["lead: note", "lead: wake"],
  },
  {
    name: "takeover later push back release",
    steps: [
      "lead turn",
      "later",
      "take control",
      "push back",
      "release",
      "deliver",
      "finish turns",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["later 2 completed", "assignment 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: later", "worker: assignment"],
  },
  {
    name: "takeover later push back restart",
    steps: ["lead turn", "later", "take control", "push back", "crash", "release", "deliver"],
    lead: ["lead 1 cancelled", "continue lead 2 running"],
    worker: ["assignment 1 queued", "later 2 queued held"],
    starts: [0, 0],
    task: "starting",
    provider: ["lead: continue lead"],
  },
  {
    name: "takeover later push back resume",
    steps: [
      "lead turn",
      "later",
      "take control",
      "push back",
      "crash",
      "release",
      "resume worker queue",
      "deliver",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 running"],
    worker: ["assignment 1 queued", "later 2 running"],
    starts: [0, 0],
    task: "starting",
    provider: ["worker: later", "lead: continue lead"],
  },
  // t43 S2: a continuation dispatched after Resume waits for a person's message sent after the cut.
  {
    name: "halt note continue late",
    steps: ["turns", "halt", "crash", "redirect", "crash", "release", "continue", "deliver"],
    lead: ["lead 1 cancelled", "redirect 2 queued held", "continue lead 3 queued held"],
    worker: ["assignment 1 cancelled", "continue assignment 2 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: continue assignment"],
  },
  // t43 B5: replaying an old Send now receipt does not start work that a later hold put back.
  {
    name: "halt replayed pick",
    continueAfterRestart: false,
    steps: [
      "turns",
      "follow-up",
      "crash",
      "pick step two",
      "halt",
      "deliver",
      "redirect",
      "complete redirect",
      "release cut",
      "replay pick step two",
      "deliver",
    ],
    lead: ["lead 1 interrupted", "step two 2 cancelled", "redirect 3 completed"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  {
    name: "halt replayed pick restart",
    continueAfterRestart: false,
    steps: [
      "turns",
      "follow-up",
      "crash",
      "pick step two",
      "halt",
      "deliver",
      "redirect",
      "crash",
      "release",
      "replay pick step two",
      "deliver",
    ],
    lead: ["lead 1 interrupted", "step two 2 queued", "redirect 3 queued held"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  // A start that skipped the queue's rules still meets them at the turn start.
  {
    name: "forced start behind note",
    steps: [
      "turns",
      "follow-up",
      "message lead",
      "complete lead",
      "force start step two",
      "deliver",
      "await queue move",
      "deliver",
    ],
    lead: ["lead 1 completed", "step two 2 queued", "note 3 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: note"],
  },
  {
    name: "forced start superseded",
    continueAfterRestart: false,
    steps: [
      "turns",
      "follow-up",
      "crash",
      "pick step two",
      "halt",
      "deliver",
      "redirect",
      "complete redirect",
      "release cut",
      "force start step two",
      "deliver",
    ],
    lead: ["lead 1 interrupted", "step two 2 cancelled", "redirect 3 completed"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  // t43 S1, t71 B2: a server wake neither starts a lead the user stopped nor lifts its Stop.
  {
    name: "stop wake retry",
    steps: ["turns", "stop", "crash", "wake lead", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted", "wake 2 queued"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
    retry: "refused",
  },
  {
    name: "stop lead wake retry",
    steps: ["turns", "stop lead", "crash", "crash", "wake lead", "deliver"],
    lead: ["lead 1 cancelled", "wake 2 queued"],
    worker: ["assignment 1 cancelled"],
    starts: [0, 0],
    task: "cancelled",
    provider: [],
    retry: "refused",
  },
  {
    name: "stop lead wake retry disabled",
    steps: ["turns", "stop lead", "crash", "crash", "wake lead", "deliver"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted", "wake 2 queued"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
    retry: "refused",
  },
  // t50 B1: the put-back assignment ran after the person's note, so its turn is the result.
  {
    name: "takeover note result",
    steps: [
      "lead turn",
      "later",
      "take control",
      "push back",
      "release",
      "deliver",
      "finish turns",
      "deliver",
      "commit result",
      "finish turns",
    ],
    lead: ["lead 1 completed"],
    worker: ["later 2 completed", "assignment 3 completed"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: later", "worker: assignment"],
    review: true,
    resultBy: "assignment",
  },
  {
    name: "takeover tagged note result",
    steps: [
      "lead turn",
      "take control",
      "later",
      "push back",
      "release",
      "deliver",
      "finish turns",
      "deliver",
      "commit result",
      "finish turns",
    ],
    lead: ["lead 1 completed"],
    worker: ["later 2 completed", "assignment 3 completed"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: later", "worker: assignment"],
    review: true,
    resultBy: "assignment",
  },
  {
    name: "takeover tagged note cut",
    continueAfterRestart: false,
    steps: [
      "lead turn",
      "take control",
      "later",
      "push back",
      "release",
      "deliver",
      "finish turns",
      "deliver",
      "commit result",
      "crash",
    ],
    lead: ["lead 1 completed"],
    worker: ["later 2 completed", "assignment 3 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: later", "worker: assignment"],
  },
  // t50 B2: a replayed Send now starts nothing a restart put back, edited or not.
  {
    name: "takeover replayed edited pick",
    continueAfterRestart: false,
    steps: [
      "lead turn",
      "take control",
      "later",
      "push back",
      "send now later",
      "crash",
      "edit later",
      "replay send now later",
      "deliver",
    ],
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 queued", "later 2 queued held"],
    starts: [0, 0],
    task: "starting",
    provider: [],
  },
  {
    name: "mismatched pick",
    continueAfterRestart: false,
    steps: [
      "turns",
      "complete lead",
      "message lead",
      "follow-up",
      "crash",
      "mismatched pick step two",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 queued held", "step two 3 queued"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  // t50 B3: an unattended steer meets supersession and person-first before it leaves the queue.
  {
    name: "halt scheduled steer superseded",
    steps: [
      "turns",
      "complete lead",
      "scheduled lead",
      "halt",
      "deliver",
      "redirect",
      "deliver",
      "release",
      "steer check",
      "deliver",
    ],
    lead: ["lead 1 completed", "check 2 queued", "redirect 3 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: redirect"],
  },
  {
    name: "scheduled steer behind note",
    steps: [
      "turns",
      "complete lead",
      "message lead",
      "deliver",
      "scheduled lead",
      "queue lead note",
      "steer check",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 running", "check 3 queued", "wait 4 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: note"],
  },
  {
    name: "scheduled send behind note",
    steps: [
      "turns",
      "complete lead",
      "message lead",
      "deliver",
      "queue lead note",
      "scheduled send lead",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 running", "wait 3 queued", "check 4 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: note"],
  },
  // t50 S1: a steer accepted before a hold reaches the provider only after release.
  {
    name: "halt accepted steer",
    steps: [
      "turns",
      "complete lead",
      "message lead",
      "deliver",
      "scheduled steer lead",
      "halt",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 running", "check 3 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: note"],
  },
  {
    name: "takeover accepted steer",
    steps: ["lead turn", "deliver", "scheduled steer worker", "take control", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running", "check 2 queued"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
  },
  {
    name: "takeover accepted steer release",
    steps: [
      "lead turn",
      "deliver",
      "scheduled steer worker",
      "take control",
      "deliver",
      "release",
      "finish turns",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "check 2 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: check"],
  },
  // A Resume replays the cut run's unsent message, so the gate judges that message (t47, t52).
  {
    name: "halt resumed unsent send",
    continueAfterRestart: false,
    steps: ["turns", "complete lead", "worker message", "crash", "halt", "resume apply", "deliver"],
    lead: ["lead 1 completed", "apply 2 interrupted", "resume 3 queued"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: [],
  },
  {
    name: "halt resumed unsent send release",
    continueAfterRestart: false,
    steps: [
      "turns",
      "complete lead",
      "worker message",
      "crash",
      "halt",
      "resume apply",
      "deliver",
      "release",
      "deliver",
    ],
    lead: ["lead 1 completed", "apply 2 interrupted", "resume 3 running"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["lead: apply"],
  },
  // t54 B4: a Stop that commits after Retry's validation still refuses it.
  {
    name: "stop during retry validation",
    steps: ["turns", "crash", "retry stopped mid-validate"],
    continueAfterRestart: false,
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    retry: "refused",
  },
  // t54 B1: an agent cannot rewrite a person's queued message on a TeamLead thread.
  {
    name: "takeover agent edit",
    steps: [
      "lead turn",
      "deliver",
      "take control",
      "later",
      "agent edit later",
      "finish turns",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "later 2 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: later"],
  },
  // t54 B2: an agent's promotion to steer waits behind a person's queued message.
  {
    name: "agent promote behind note",
    steps: [
      "turns",
      "complete lead",
      "message lead",
      "deliver",
      "queue lead note",
      "scheduled lead",
      "agent promote check",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 running", "wait 3 queued", "check 4 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: note"],
  },
  // Lead decision 1 (round 9): a lead's answer is recorded only as it reaches the worker's
  // provider, and its call says whether it did. A live answer is sent by the call itself.
  {
    name: "lead answer before takeover",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "lead answer",
      "take control",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: ["delivered"],
  },
  {
    name: "takeover lead answer",
    steps: ["lead turn", "deliver", "worker question", "take control", "lead answer", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  {
    name: "takeover lead answer released",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "take control",
      "lead answer",
      "release",
      "lead answer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
      "delivered",
    ],
  },
  {
    name: "halt lead answer",
    steps: ["lead turn", "deliver", "worker question", "halt", "lead answer", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "The team is halted, so the question stays open for the person in control. Answer again after Resume.",
    ],
  },
  // Take control during the answer's provider call waits for it: the answer was decided first.
  {
    name: "takeover during lead answer",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer",
      "lead answer waiting",
      "await answer held",
      "release answer",
      "take control",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: ["delivered"],
  },
  // t57 B2: Stop ends a lead's answer in flight and does not wait behind it.
  {
    name: "stop during lead answer",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer",
      "lead answer waiting",
      "deliver in background",
      "await answer held",
      "stop worker",
      "run control lane",
      "release answer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment"],
    question: "closed",
    answers: ["Stop ended the delivery before the worker's provider confirmed your answer."],
  },
  // A steer in flight when Stop lands never reaches the stopped turn.
  {
    name: "stop during steer",
    steps: [
      "lead turn",
      "deliver",
      "hold steer",
      "scheduled steer worker",
      "deliver in background",
      "await steer held",
      "stop worker",
      "run control lane",
      "release steer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment"],
  },
  // A person's answer in flight does not hold up a TeamLead Stop either, and Stop ends it; t78 B6:
  // no provider took the answer, so it resolves nothing and the Stop closes the question.
  {
    name: "stop during person answer",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer",
      "person answer",
      "deliver in background",
      "await answer held",
      "stop worker",
      "run control lane",
      "release answer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment"],
    question: "closed",
  },
  // Lead q-1: an answer by message reaches only an idle worker, as its next turn.
  {
    name: "message answer running",
    steps: ["lead turn", "deliver", "worker message question", "lead answer", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "The worker is running a turn, so it cannot take this answer now. Answer again when the worker is idle.",
    ],
  },
  {
    name: "message answer idle",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "finish turns",
      "lead answer waiting",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "answer 2 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: ["delivered"],
  },
  {
    name: "message answer person queued",
    continueAfterRestart: false,
    steps: ["lead turn", "deliver", "worker message question", "later", "crash", "lead answer"],
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 interrupted", "later 2 queued held"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "A person's message to this worker is queued and goes first, so the answer was not sent. Answer again when the worker is idle.",
    ],
  },
  // Stop of the worker ends an answer waiting for its turn start, and the call says so.
  {
    name: "message answer stop",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "finish turns",
      "lead answer waiting",
      "stop worker",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "answer 2 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment"],
    question: "open",
    answers: ["The worker was stopped, so your answer was not sent."],
  },
  // t71 S1 (user decision e-12): a hold that lands before the answer's turn starts drops the
  // answer and cancels its turn; the lead's call says so and the question stays open.
  {
    name: "message answer hold",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "finish turns",
      "lead answer waiting",
      "take control",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  // t57 B1: a replacement native session's history holds only what a provider accepted.
  {
    name: "halt native loss",
    steps: [
      "turns",
      "complete lead",
      "worker message",
      "halt",
      "deliver",
      "lose native session lead",
      "message lead",
      "deliver",
    ],
    lead: ["lead 1 completed", "apply 2 queued", "note 3 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: note"],
    notSent: ["Apply the first approach"],
  },
  {
    name: "takeover native loss",
    steps: [
      "lead turn",
      "deliver",
      "finish turns",
      "scheduled worker",
      "take control",
      "deliver",
      "lose native session worker",
      "redirect",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "check 2 queued", "redirect 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: redirect"],
    notSent: ["Check progress"],
  },
  // t57 S1: a control command awaited inside a delivery's own provider call commits at once; the
  // delivery was already in the adapter, so it completes and counts as delivered.
  {
    name: "take control inside start",
    steps: ["lead turn", "take control inside start", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
  },
  // Halt does not wait for a turn start in flight; the start was already in the adapter when the
  // hold committed, so it completes and counts as delivered.
  {
    name: "halt during hung start",
    steps: [
      "turns",
      "complete lead",
      "hang next lead start",
      "message lead",
      "deliver in background",
      "await start hung",
      "halt during delivery",
      "release start",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: note"],
  },
  // t63 B2: Halt commits at once while a lost native session is being replaced, and the
  // replacement start it came after sends nothing; the put-back run goes once after Resume.
  {
    name: "halt during native replacement",
    steps: [
      "turns",
      "complete lead",
      "worker message",
      "lose native session lead",
      "hold replacement thread",
      "deliver in background",
      "await replacement held",
      "halt",
      "release replacement",
      "deliver",
    ],
    lead: ["lead 1 completed", "apply 2 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: [],
  },
  {
    name: "halt during native replacement resumed",
    steps: [
      "turns",
      "complete lead",
      "worker message",
      "lose native session lead",
      "hold replacement thread",
      "deliver in background",
      "await replacement held",
      "halt",
      "release replacement",
      "deliver",
      "release",
      "deliver",
    ],
    lead: ["lead 1 completed", "apply 2 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["lead: apply"],
  },
  // t63 B3: rebuilt history holds a message inside an accepted run only once its provider
  // confirmed it: not a lead's answer or a steer Stop ended, a person's answer Stop cancelled, or
  // an answer the provider refused.
  {
    name: "stopped lead answer history",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer",
      "lead answer waiting",
      "deliver in background",
      "await answer held",
      "stop worker",
      "run control lane",
      "release answer",
      "deliver",
      "halt",
      "lose native session worker",
      "fresh prompt",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 interrupted", "fresh 2 running"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment", "worker: fresh"],
    question: "closed",
    answers: ["Stop ended the delivery before the worker's provider confirmed your answer."],
    notSent: ["Use the second approach"],
  },
  {
    name: "stopped steer history",
    steps: [
      "lead turn",
      "deliver",
      "hold steer",
      "scheduled steer worker",
      "deliver in background",
      "await steer held",
      "stop worker",
      "run control lane",
      "release steer",
      "deliver",
      "halt",
      "lose native session worker",
      "fresh prompt",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 interrupted", "fresh 2 running"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment", "worker: fresh"],
    notSent: ["Check progress"],
  },
  {
    name: "stopped person answer history",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer",
      "person answer",
      "deliver in background",
      "await answer held",
      "stop worker",
      "run control lane",
      "release answer",
      "deliver",
      "halt",
      "lose native session worker",
      "fresh prompt",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 interrupted", "fresh 2 running"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment", "worker: fresh"],
    question: "closed",
    notSent: ["Use my approach"],
  },
  {
    name: "refused lead answer history",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "reject next answer",
      "lead answer",
      "finish turns",
      "halt",
      "lose native session worker",
      "fresh prompt",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "fresh 2 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: fresh"],
    question: "open",
    answers: ["The worker's provider did not confirm your answer, so the question stays open."],
    notSent: ["Use the second approach"],
  },
  // t63 B4: a person who reserves the question while the lead's answer waits for the worker's
  // turn keeps it; the answer is refused as it would be recorded.
  {
    name: "reserve during message answer",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "finish turns",
      "lead answer waiting",
      "reserve question",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: ["The question was answered or closed before your answer reached the worker."],
  },
  // t63 B5: a person's reply under the same message id runs once, in its own run.
  {
    name: "person answer over lead answer",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "finish turns",
      "lead answer waiting",
      "take control",
      "person answer",
      "deliver",
      "finish turns",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "answer 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    notSent: ["Use the second approach"],
  },
  // t63 B6: Stop ends a turn start whose provider already reported its turn running: the worker
  // takes the person's next prompt at once, and a lead's answer call returns what reached it.
  {
    name: "stop during running start",
    steps: [
      "lead turn",
      "hold worker start running",
      "start worker in background",
      "await worker start running",
      "stop worker",
      "run control lane",
      "await worker interrupted",
      "fresh prompt",
      "run turns lane",
      "release worker start",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 interrupted", "fresh 2 running"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment", "worker: fresh"],
  },
  {
    name: "stop during running answer start",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "finish turns",
      "hold worker start running",
      "lead answer waiting",
      "deliver in background",
      "await worker start running",
      "stop worker",
      "run control lane",
      "await answer settled",
      "release worker start",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "answer 2 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: ["delivered"],
  },
  // t63 B7: once the lead's Stop commits, before its delegated Stop reaches the worker, the lead
  // gets nothing new to the worker: no answer, no assignment, no steer decided before it.
  {
    name: "lead stop then lead answer",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "stop lead only",
      "lead answer",
      "deliver",
      "finish turns",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    retry: "refused",
    task: "interrupted",
    provider: ["worker: assignment"],
    answers: [
      "The lead was stopped, so its answer was not sent. A person must message the lead first.",
    ],
  },
  {
    name: "lead stop then message answer",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "stop lead only",
      "lead answer waiting",
      "deliver",
      "finish turns",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed"],
    starts: [0, 0],
    retry: "stopped",
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "The lead was stopped, so its answer was not sent. A person must message the lead first.",
    ],
  },
  {
    name: "lead stop before assignment",
    steps: ["lead turn", "stop lead only", "run turns lane", "deliver", "finish turns"],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 cancelled"],
    starts: [0, 0],
    retry: "refused",
    task: "cancelled",
    provider: [],
  },
  {
    name: "lead stop then scheduled steer",
    steps: [
      "lead turn",
      "deliver",
      "scheduled steer worker",
      "stop lead only",
      "deliver",
      "finish turns",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 interrupted", "check 2 queued held"],
    starts: [0, 0],
    retry: "stopped",
    task: "running",
    provider: ["worker: assignment"],
  },
  // t63 S1: a lead's answer call that ends before the worker's turn starts withdraws its answer.
  {
    name: "interrupted message answer call",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "finish turns",
      "lead answer waiting",
      "hold worker gate",
      "deliver in background",
      "await worker gate held",
      "interrupt lead call",
      "release worker gate",
      "deliver",
    ],
    lead: ["lead 1 completed"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: ["interrupted"],
  },
  // t71 B1: the fence is checked right before the adapter call, after the session manager's own
  // preparation. A hold that commits while a start waits at its per-turn feedback settings read
  // (t71's pause point) keeps the start from the provider; the work waits in the queue.
  {
    name: "take control at assignment handoff",
    steps: [
      "lead turn",
      "hold start feedback read",
      "deliver in background",
      "await start feedback read",
      "take control",
      "release start feedback read",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 queued"],
    starts: [0, 0],
    task: "starting",
    provider: [],
  },
  {
    name: "halt at scheduled lead start handoff",
    steps: [
      "lead turn",
      "deliver",
      "complete lead",
      "scheduled lead",
      "hold start feedback read",
      "deliver in background",
      "await start feedback read",
      "halt",
      "release start feedback read",
      "deliver",
    ],
    lead: ["lead 1 completed", "check 2 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
  },
  // t71 B1 and user decision e-12: Take control at the handoff of the turn that carries a lead's
  // answer drops the answer and cancels its turn, and the lead's call says so.
  {
    name: "take control at message answer handoff",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "hold start feedback read",
      "lead answer waiting",
      "deliver in background",
      "await start feedback read",
      "take control",
      "release start feedback read",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  // Release sends nothing the hold dropped: the question waits for a new answer.
  {
    name: "dropped message answer then release",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "hold start feedback read",
      "lead answer waiting",
      "deliver in background",
      "await start feedback read",
      "take control",
      "release start feedback read",
      "deliver",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  // A person who answers during the hold sends the only answer.
  {
    name: "dropped message answer then person answers",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "hold start feedback read",
      "lead answer waiting",
      "deliver in background",
      "await start feedback read",
      "take control",
      "release start feedback read",
      "deliver",
      "person answer",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "answer 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    notSent: ["Use the second approach"],
  },
  // Work a person runs on the worker during the hold, and Release after it, send no dropped answer.
  {
    name: "dropped message answer after a person's turn",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "hold start feedback read",
      "lead answer waiting",
      "deliver in background",
      "await start feedback read",
      "take control",
      "release start feedback read",
      "deliver",
      "fresh prompt",
      "deliver",
      "complete worker",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "fresh 3 completed"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment", "worker: fresh"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  // The same for a live answer: the hold lands after the lead's call staged it.
  {
    name: "dropped live answer then release",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer read",
      "lead answer in background",
      "await answer read held",
      "take control",
      "release answer read",
      "await lead answers",
      "deliver",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  {
    name: "dropped live answer then person answers",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer read",
      "lead answer in background",
      "await answer read held",
      "take control",
      "release answer read",
      "await lead answers",
      "person answer",
      "deliver",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    notSent: ["Use the second approach"],
  },
  // t71 B3: a turn start that a lost native session refused before its prompt does not resolve
  // the lead's answer. Take control while the replacement session opens drops the answer, the
  // question stays open, and the person's own answer goes out.
  {
    name: "take control during answer replacement",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lose native session worker",
      "hold replacement thread",
      "lead answer waiting",
      "deliver in background",
      "await replacement held",
      "take control",
      "release replacement",
      "deliver",
      "person answer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "answer 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    notSent: ["Use the second approach"],
  },
  {
    name: "halt during answer replacement",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lose native session worker",
      "hold replacement thread",
      "lead answer waiting",
      "deliver in background",
      "await replacement held",
      "halt",
      "release replacement",
      "deliver",
      "person answer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "answer 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "The team is halted, so the question stays open for the person in control. Answer again after Resume.",
    ],
    notSent: ["Use the second approach"],
  },
  // t71 B2: a server wake after a Stop of the lead neither starts the lead nor lets it answer; a
  // Stop that leaves the lead's tasks running holds the same.
  {
    name: "lead stopped alone then wake and answer",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "stop lead alone",
      "complete lead",
      "wake lead",
      "deliver",
      "lead answer",
      "deliver",
    ],
    lead: ["lead 1 completed", "wake 2 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
    retry: "stopped",
    // With no run of its own, the stopped lead cannot call its tools at all.
    answers: ["The calling provider no longer owns an active thread run."],
  },
  // Only a person's message to the lead lifts it.
  {
    name: "person message lifts lead stop",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "stop lead alone",
      "complete lead",
      "wake lead",
      "deliver",
      "lead answer",
      "message lead",
      "lead answer",
      "deliver",
    ],
    lead: ["lead 1 completed", "wake 2 queued", "note 3 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer", "lead: note"],
    question: "answered",
    answers: ["The calling provider no longer owns an active thread run.", "delivered"],
  },
  {
    name: "lead answer",
    steps: ["lead turn", "deliver", "worker question", "lead answer", "deliver"],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: ["delivered"],
  },
  // t78 B1 under e-12: the hold dropped the answer and cancelled its turn, so promoting that turn
  // to steer is refused, by the lead over MCP or by a person. Only the person's answer arrives.
  {
    name: "promote dropped answer by lead",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lead answer waiting",
      "take control",
      "deliver",
      "fresh prompt",
      "deliver",
      "release",
      "reserve question",
      "lead promote answer",
      "deliver",
      "person answer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "fresh 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: fresh", "worker: steer answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    promotions: ["Queued run <answer run> is not queued."],
    notSent: ["Use the second approach"],
  },
  {
    name: "promote dropped answer by person",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lead answer waiting",
      "halt",
      "deliver",
      "fresh prompt",
      "deliver",
      "release",
      "person promote answer",
      "deliver",
      "person answer",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "fresh 3 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: fresh", "worker: steer answer"],
    question: "answered",
    answers: [
      "The team is halted, so the question stays open for the person in control. Answer again after Resume.",
    ],
    promotions: ["Queued run <answer run> is not queued."],
    notSent: ["Use the second approach"],
  },
  // t78 B2: a notice about a worker's question that was decided before Take control of that
  // worker, or before Reserve for me, does not reach the lead's provider; it waits in the queue.
  {
    name: "question notice take control at lead start",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "complete lead",
      "hold start feedback read",
      "question notice",
      "deliver in background",
      "await start feedback read",
      "take control",
      "release start feedback read",
      "deliver",
    ],
    lead: ["lead 1 completed", "notice 2 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
  },
  {
    name: "question notice reserve at lead start",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "complete lead",
      "hold start feedback read",
      "question notice",
      "deliver in background",
      "await start feedback read",
      "reserve question",
      "release start feedback read",
      "deliver",
    ],
    lead: ["lead 1 completed", "notice 2 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
  },
  {
    name: "question notice take control at lead steer",
    steps: [
      "lead turn",
      "deliver",
      "complete lead",
      "message lead",
      "deliver",
      "worker message question",
      "hold lead steer decision",
      "question notice",
      "deliver in background",
      "await lead steer decision",
      "take control",
      "release lead steer decision",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 running", "notice 3 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "lead: note"],
    question: "open",
  },
  {
    name: "question notice reserve at lead steer",
    steps: [
      "lead turn",
      "deliver",
      "complete lead",
      "message lead",
      "deliver",
      "worker message question",
      "hold lead steer decision",
      "question notice",
      "deliver in background",
      "await lead steer decision",
      "reserve question",
      "release lead steer decision",
      "deliver",
    ],
    lead: ["lead 1 completed", "note 2 running", "notice 3 queued"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "lead: note"],
    question: "open",
  },
  // t78 B3: Release or Resume while the lead's live answer is inside its adapter call does not
  // send it again; the call in flight delivers it once.
  {
    name: "release during live answer delivery",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer",
      "lead answer in background",
      "await answer held",
      "take control",
      "unhook answer",
      "release",
      "release answer",
      "await lead answers",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: ["delivered"],
  },
  {
    name: "resume during live answer delivery",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer",
      "lead answer in background",
      "await answer held",
      "halt",
      "unhook answer",
      "release",
      "release answer",
      "await lead answers",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: ["delivered"],
  },
  // t78 B4 under e-12: the hold dropped the first answer, a second one is refused while the hold
  // lasts, and Release sends neither.
  {
    name: "second lead answer after message answer dropped",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lead answer waiting",
      "take control",
      "deliver",
      "lead answer",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  {
    name: "second lead answer after live answer dropped",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer read",
      "lead answer in background",
      "await answer read held",
      "halt",
      "release answer read",
      "await lead answers",
      "lead answer",
      "release",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "The team is halted, so the question stays open for the person in control. Answer again after Resume.",
      "The team is halted, so the question stays open for the person in control. Answer again after Resume.",
    ],
  },
  // t78 B5 under e-12: the hold dropped the answer, so neither a restart in either continuation
  // setting nor Release or Resume after it sends anything; the question stays open.
  {
    name: "dropped message answer after crash",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lead answer waiting",
      "take control",
      "deliver",
      "crash",
      "release",
      "deliver",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment", "lead: continue lead"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  {
    name: "dropped message answer after graceful restart without continuation",
    continueAfterRestart: false,
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lead answer waiting",
      "halt",
      "deliver",
      "graceful",
      "release",
      "deliver",
    ],
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 completed", "answer 2 cancelled"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment"],
    question: "open",
    answers: [
      "The team is halted, so the question stays open for the person in control. Answer again after Resume.",
    ],
  },
  // A live question whose turn the restart cut is dismissed with the task that settled
  // interrupted.
  {
    name: "dropped live answer after graceful restart",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer read",
      "lead answer in background",
      "await answer read held",
      "halt",
      "release answer read",
      "await lead answers",
      "graceful",
      "release",
      "deliver",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 running"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment", "lead: continue lead"],
    question: "answered",
    answers: [
      "The team is halted, so the question stays open for the person in control. Answer again after Resume.",
    ],
  },
  {
    name: "dropped live answer after crash without continuation",
    continueAfterRestart: false,
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer read",
      "lead answer in background",
      "await answer read held",
      "take control",
      "release answer read",
      "await lead answers",
      "crash",
      "release",
      "deliver",
    ],
    lead: ["lead 1 interrupted"],
    worker: ["assignment 1 interrupted"],
    starts: [0, 0],
    task: "interrupted",
    provider: ["worker: assignment"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  // A question the restart left open (the task waits on the person's queued message) gets no
  // dropped answer after Release: only the person's message runs.
  {
    name: "dropped live answer by message after crash",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer read",
      "lead answer in background",
      "await answer read held",
      "take control",
      "release answer read",
      "await lead answers",
      "later",
      "crash",
      "continue",
      "release",
      "deliver",
      "resume worker queue",
      "deliver",
      "finish turns",
      "deliver",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 completed"],
    worker: ["assignment 1 interrupted", "later 2 completed"],
    starts: [0, 0],
    task: "completed",
    provider: ["worker: assignment", "lead: continue lead", "worker: later"],
    question: "open",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
  },
  // t78 B6: on a TeamLead worker a person's answer resolves the question only once a provider
  // accepts it; one the provider refuses leaves the question open, and the next answer goes out.
  {
    name: "refused person live answer",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold answer read",
      "lead answer in background",
      "await answer read held",
      "take control",
      "release answer read",
      "await lead answers",
      "reject next answer",
      "person answer",
      "deliver",
      "person answer again",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    notSent: ["Use the second approach"],
  },
  {
    name: "refused person message answer",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "lead answer waiting",
      "take control",
      "deliver",
      "refuse next worker start",
      "person answer",
      "deliver",
      "person answer again",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 completed", "answer 2 cancelled", "answer 3 failed", "answer 4 running"],
    starts: [0, 0],
    task: "failed",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    notSent: ["Use the second approach"],
  },
  // t86 B1: a lead's live answer the hold dropped while its delivery was on its way does not
  // claim the person's answer that replaced it; only the person's answer reaches the worker.
  {
    name: "lead delivery after its answer was replaced",
    steps: [
      "lead turn",
      "deliver",
      "worker question",
      "hold lead delivery",
      "lead answer in background",
      "await lead delivery held",
      "take control",
      "person answer",
      "release lead delivery",
      "await lead answers",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer"],
    question: "answered",
    answers: [
      "A person took control of this worker, so the question stays open for them. Answer again after Release.",
    ],
    notSent: ["Use the second approach"],
  },
  // t86 B2: a person's answer that would steer the running worker is not sent once the question
  // is dismissed, as a steer or as a later turn.
  {
    name: "dismissed person answer steer",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "person answer",
      "dismiss question",
      "deliver",
    ],
    lead: ["lead 1 running"],
    worker: ["assignment 1 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment"],
    question: "answered",
    notSent: ["Use my approach"],
  },
  // t86 B3: the text of a queued answer cannot be edited, so the question resolves with what the
  // provider read.
  {
    name: "edited person answer after crash",
    steps: [
      "lead turn",
      "deliver",
      "worker message question",
      "complete worker",
      "person answer",
      "crash",
      "edit answer",
      "resume worker queue",
      "deliver",
    ],
    lead: ["lead 1 cancelled", "continue lead 2 running"],
    worker: ["assignment 1 completed", "answer 2 running"],
    starts: [0, 0],
    task: "running",
    provider: ["worker: assignment", "worker: answer", "lead: continue lead"],
    question: "answered",
    edits: ["A queued answer to a question cannot be edited. Cancel it and answer again."],
    notSent: ["Use only the NEW answer"],
  },
] as const satisfies ReadonlyArray<RestartRow>;

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const model = "test-model";
const reviewer = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  model: "claude-opus-5-5",
};
const alias = { ...reviewer, instanceId: ProviderInstanceId.make("misconfigured") };
const alternate = {
  instanceId: ProviderInstanceId.make("other"),
  driver: ProviderDriverKind.make("other"),
  model,
};
const same = { ...reviewer, instanceId: ProviderInstanceId.make("codex-2"), driver };

const teamleadLayer = (
  continueThreadsAfterServerUpdate = true,
  correction = false,
  capture = false,
) => {
  const capturedTurns = Ref.makeUnsafe<ReadonlyArray<CapturedTurn>>([]);
  const providerHooks: CapturingHooks = {};
  // Holds a worker's turn start at its final TeamLead gate: a start reads its control once per
  // gate pass, so the second read after arming is the final gate's.
  const gateReads: {
    hold?:
      | {
          readonly workerId: NodeId;
          readonly held: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
          passes: number;
        }
      | undefined;
  } = {};
  // Holds a turn start inside the session manager at its per-turn feedback settings read, the
  // last step of its preparation before the adapter call (t71's pause point). Run execution reads
  // the streaming mode first, so the second read of a start after arming is the feedback one.
  const feedbackReads: {
    hold?:
      | {
          readonly held: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
          passes: number;
        }
      | undefined;
  } = {};
  // Holds a lead's live answer call after its answer was staged: its admission reads the staged
  // answers once, so the second read after arming is the delivery's.
  const answerReads: {
    hold?:
      | {
          readonly held: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
          passes: number;
        }
      | undefined;
  } = {};
  // Holds a lead's live answer delivery at its first read after it took its staged answer.
  const leadDeliveries: {
    hold?:
      | { readonly held: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      | undefined;
  } = {};
  // Holds a steer into the lead right after its TeamLead control read, so the steer is decided
  // and a hold that commits now finds it on its way to the handoff. The steer reads the lead's
  // control inside its delivery; other reads of the lead's control run outside one.
  const steerDecisions: {
    hold?:
      | {
          readonly leadId: ThreadId;
          readonly held: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        }
      | undefined;
  } = {};
  let branchNumber = 0;
  const layer = Layer.mergeAll(
    OrchestratorMcpService.layer,
    OrchestratorMcpService.layerTeamlead,
    Store.layer,
    Layer.merge(McpHttpServer.layerOrchestratorToolkit, McpHttpServer.layerThreadToolkit).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    ),
  ).pipe(
    Layer.provideMerge(
      Layer.fresh(ThreadLaunch.layer).pipe(
        Layer.updateService(TextGeneration.TextGeneration, (service) => ({
          ...service,
          generateBranchName: () => Effect.succeed({ branch: `t3/worker-${++branchNumber}` }),
        })),
        // A new worktree can swap in a refreshed index about a second later under index.lock,
        // failing a fixture's commit. At test-clock time zero the driver cannot time that second,
        // so it schedules no swap.
        Layer.updateService(GitWorkflow.GitWorkflowService, (git) => ({
          ...git,
          createWorktree: (input, options) =>
            git.createWorktree(input, options).pipe(Effect.provide(TestClock.layer())),
        })),
      ),
    ),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "teamlead-delegation",
        settings: {
          continueThreadsAfterServerUpdate,
          providerInstances: {
            [same.instanceId]: { driver, enabled: true },
            [alias.instanceId]: { driver: alias.driver, enabled: true },
            [alternate.instanceId]: { driver: alternate.driver, enabled: true },
          },
        },
        wrapServerSettings: (settings) => ({
          ...settings,
          getSettings: Effect.suspend(() => {
            const hold = feedbackReads.hold;
            if (hold === undefined) return settings.getSettings;
            return Effect.currentSpan.pipe(
              Effect.option,
              Effect.flatMap((span) => {
                if (
                  Option.isNone(span) ||
                  (span.value.name !== "RunExecutionService.startRootRun" &&
                    span.value.name !== "ProviderTurnStartService.startWithHandoffs") ||
                  ++hold.passes < 2
                )
                  return settings.getSettings;
                feedbackReads.hold = undefined;
                return Deferred.succeed(hold.held, undefined).pipe(
                  Effect.andThen(Deferred.await(hold.release)),
                  Effect.andThen(settings.getSettings),
                );
              }),
            );
          }),
        }),
        wrapProjectionStore: (store) => ({
          ...store,
          getAnswers: (where) => {
            const hold = answerReads.hold;
            if (hold === undefined || ++hold.passes < 2) return store.getAnswers(where);
            answerReads.hold = undefined;
            return Deferred.succeed(hold.held, undefined).pipe(
              Effect.andThen(Deferred.await(hold.release)),
              Effect.andThen(store.getAnswers(where)),
            );
          },
          getRuntimeResponseContext: (threadId, requestId) => {
            const hold = leadDeliveries.hold;
            if (hold === undefined) return store.getRuntimeResponseContext(threadId, requestId);
            return Effect.currentSpan.pipe(
              Effect.option,
              Effect.flatMap((span) => {
                if (Option.isNone(span) || span.value.name !== "Orchestrator.deliverLeadAnswer")
                  return store.getRuntimeResponseContext(threadId, requestId);
                leadDeliveries.hold = undefined;
                return Deferred.succeed(hold.held, undefined).pipe(
                  Effect.andThen(Deferred.await(hold.release)),
                  Effect.andThen(store.getRuntimeResponseContext(threadId, requestId)),
                );
              }),
            );
          },
          getTeamleadControl: (leadId, workerId) => {
            const decision = steerDecisions.hold;
            if (decision !== undefined && workerId === undefined && leadId === decision.leadId)
              return Effect.currentSpan.pipe(
                Effect.option,
                Effect.flatMap((span) => {
                  const read = store.getTeamleadControl(leadId, workerId);
                  if (
                    Option.isNone(span) ||
                    span.value.name !== "ThreadCommandExecutor.deliver" ||
                    steerDecisions.hold !== decision
                  )
                    return read;
                  steerDecisions.hold = undefined;
                  return read.pipe(
                    Effect.tap(() =>
                      Deferred.succeed(decision.held, undefined).pipe(
                        Effect.andThen(Deferred.await(decision.release)),
                      ),
                    ),
                  );
                }),
              );
            const hold = gateReads.hold;
            if (hold === undefined || workerId !== hold.workerId || ++hold.passes < 2)
              return store.getTeamleadControl(leadId, workerId);
            gateReads.hold = undefined;
            return Deferred.succeed(hold.held, undefined).pipe(
              Effect.andThen(Deferred.await(hold.release)),
              Effect.andThen(store.getTeamleadControl(leadId, workerId)),
            );
          },
        }),
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
          [{ instanceId, driver }, reviewer, { ...alias, driver }, alternate, same].map(
            ({ instanceId: id, driver }) =>
              capture && id === instanceId
                ? makeCapturingCodexAdapter(capturedTurns, {
                    response: "ok",
                    modelSelection: { instanceId, model },
                    holdTurn: Effect.never,
                    hooks: providerHooks,
                  })
                : {
                    instanceId: id,
                    driver,
                    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
                    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
                    openSession: (input) =>
                      correction
                        ? Effect.flatMap(Ref.make<readonly CapturedTurn[]>([]), (turns) =>
                            makeCapturingCodexAdapter(turns, {
                              response: "Ready",
                              modelSelection: { instanceId: id, model },
                            }).openSession(input),
                          )
                        : Effect.die("Provider execution is disabled in this test."),
                  },
          ),
        ),
        providerRegistry: ProviderRegistryMock.layer(
          [{ instanceId, driver, model }, reviewer, alias, alternate, same].map(
            ({ instanceId, driver, model }) => ({
              instanceId,
              driver,
              enabled: true,
              installed: true,
              version: "test",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-06-17T00:00:00.000Z",
              models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
              slashCommands: [],
              skills: [],
            }),
          ),
        ),
      }),
    ),
  );
  return {
    layer,
    branchCount: () => branchNumber,
    capturedTurns,
    providerHooks,
    gateReads,
    feedbackReads,
    answerReads,
    leadDeliveries,
    steerDecisions,
  };
};

it.live.each([
  "implementation",
  "review",
  "ordinary review",
  "dependencies",
  "cross-provider",
  "review moved HEAD",
  "review large diff",
  "review admission",
  "review correction",
  "review same-provider",
  "review same-model",
  "review execution drift",
  "review restart",
  "review resend crash",
  "review control",
  ...restartRows.map((row) => row.name),
  "takeover follow-up",
  "landing",
] as const)(
  "prepares %s in a real worktree and pins only Teamlead workers to the proposed commit",
  (scenario) => {
    const restart: RestartRow | undefined = restartRows.find((row) => row.name === scenario);
    const gated = scenario === "cross-provider" || scenario.startsWith("review ");
    const selected =
      scenario === "review same-model"
        ? { instanceId, driver, model }
        : scenario === "review same-provider" || scenario === "review execution drift"
          ? same
          : reviewer;
    const minimum =
      selected === reviewer ? "cross-provider" : selected === same ? "same-provider" : "same-model";
    const limits = {
      workers: [{ providerInstanceId: instanceId, model }],
      reviewers: [{ providerInstanceId: selected.instanceId, model: selected.model }],
      maxTasks: 4,
      correctionCycles: 1,
      requireReview: false,
      autoAccept: true,
      reviewIndependence: minimum,
    } as const;
    const runtimeMode = scenario === "implementation" ? "approval-required" : "full-access";
    const {
      layer,
      branchCount,
      capturedTurns,
      providerHooks,
      gateReads,
      feedbackReads,
      answerReads,
      leadDeliveries,
      steerDecisions,
    } = teamleadLayer(
      restart?.continueAfterRestart !== false,
      scenario === "review correction",
      restart?.provider !== undefined,
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const workspaceRoot = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-teamlead-" }),
      );
      const run = (...args: string[]) =>
        git.execute({ operation: "teamlead-test", cwd: workspaceRoot, args });
      const head = (cwd: string) =>
        git.resolveCommit({ cwd, revision: "HEAD" }).pipe(Effect.map((commit) => commit.commitSha));
      yield* run("init", "-b", "main");
      yield* run("config", "user.email", "worker@example.test");
      yield* run("config", "user.name", "Worker");
      if (scenario !== "ordinary review") {
        yield* fs.writeFileString(
          `${workspaceRoot}/teamlead.json`,
          `{"scripts":[
            {"name":"Dev server","command":"echo dev"},
            {"name":"Setup Worktree","command":"touch setup-ran","runOnWorktreeCreate":true}
          ]}`,
        );
        yield* run("add", "teamlead.json");
      }
      yield* run("commit", "--allow-empty", "-m", "proposed");
      const proposed = yield* head(workspaceRoot);
      if (scenario !== "implementation") yield* run("branch", "reviewed", proposed);
      const projectId = ProjectId.make("project:teamlead");
      const threadId = ThreadId.make("thread:lead");
      yield* projects.create({
        commandId: CommandId.make("project"),
        projectId,
        title: "Teamlead",
        workspaceRoot,
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-lead"),
        threadId,
        projectId,
        title: "Lead",
        ...(scenario === "ordinary review" ? {} : { teamleadRole: "lead" as const }),
        modelSelection: { instanceId, model },
        runtimeMode,
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: "session:lead",
        thread: { threadId, providerSessionId: "session:lead", providerInstanceId: instanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const request = yield* decodeDelegateTask({
        task:
          scenario === "implementation"
            ? "Implement the approved change."
            : `Review branch reviewed at ${proposed}.`,
        role:
          scenario === "implementation" ||
          gated ||
          restart !== undefined ||
          scenario === "takeover follow-up"
            ? "implementation"
            : "review",
        mode: "async",
        isolation: "worktree",
        clientRequestId: "worker-1",
        expectedBaseSha: proposed,
      });
      assert.equal(
        (yield* service.delegateTask(scope, request).pipe(Effect.flip)).code,
        "parent_not_active",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-lead"),
        threadId,
        messageId: MessageId.make("lead-message"),
        text: "Delegate the change",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const preparedChild = (id: ThreadId) =>
        orchestrator.streamStoredEventsFrom({ threadId: id }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status !== "preparing",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.andThen(orchestrator.getThreadProjection(id)),
        );
      yield* run("commit", "--allow-empty", "-m", "moved");
      const expectedBaseSha = yield* head(workspaceRoot);
      if (scenario === "ordinary review") {
        const worker = yield* service.delegateTask(scope, {
          ...request,
          expectedBaseSha: undefined,
        });
        if (worker.childThreadId === null) return assert.fail("Missing ordinary worker");
        assert.notProperty(worker, "branchProvenance");
        const child = yield* preparedChild(worker.childThreadId);
        assert.isUndefined(worker.setup);
        assert.equal(child.runs[0]?.status, "starting");
        assert.deepEqual(child.runs[0]?.workspacePreparation, {
          type: "worktree",
          baseRef: "main",
          startFromOrigin: false,
        });
        assert.equal(
          child.messages[0]?.text,
          `Act as the review sub-agent for this task.\n\n${request.task}`,
        );
        return;
      }
      const owner = { environmentId: scope.environmentId, leadThreadId: threadId };
      const planAt = (baseSha: string, providerInstanceId = instanceId) =>
        decodePlan({
          version: 1,
          brief: "Team",
          limits: { ...limits, workers: [{ providerInstanceId, model }] },
          baseSha,
          maxParallelism: 2,
          tasks: [
            {
              taskId: "task",
              title: "Worker",
              brief: request.task,
              dependsOn: [],
              worker: {
                environmentId: scope.environmentId,
                providerInstanceId,
                model,
                role: request.role,
              },
            },
          ],
        });
      const drift = yield* service.workers.validate(owner, planAt(proposed)).pipe(Effect.flip);
      assert.equal(drift.code, "base-mismatch");
      const bypass = yield* service
        .delegateTask(scope, { ...request, expectedBaseSha })
        .pipe(Effect.flip);
      assert.include(bypass.message, "Approve and start");
      const missing = yield* service.workers
        .validate(owner, planAt(expectedBaseSha, ProviderInstanceId.make("missing-worker")))
        .pipe(Effect.flip);
      assert.include(missing.message, "missing-worker");
      assert.isEmpty((yield* orchestrator.getThreadProjection(threadId)).subagents);
      const launch = Effect.fn("Story.launchReserved")(function* (base: string, id: string) {
        const plan = planAt(base);
        const task = plan.tasks[0]!;
        const attemptId = TeamleadAttemptId.make(id);
        const delegationId = IdAllocator.derive.delegatedTaskNode({
          commandId: workerCommandId(attemptId),
        });
        const attempt = yield* service.workers.reconcile(
          owner,
          plan,
          task,
          {
            taskId: task.taskId,
            planVersion: 1,
            baseSha: base,
            attemptId,
            delegationId,
            child: null,
            childRunId: null,
            providerInstanceId: instanceId,
            model,
            status: "queued",
            workState: "working",
            hasPendingChildRuns: false,
            pendingApproval: null,
            questions: [],
          },
          Effect.succeed(true),
        );
        assert.isNotNull(attempt.childRunId);
        return { ...attempt, childThreadId: attempt.child?.threadId ?? null };
      });
      yield* fs.writeFileString(`${workspaceRoot}/uncommitted`, "local edits");
      const parentStatus = (yield* run("status", "--porcelain", "--branch")).stdout;
      const execution = yield* TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const plan = planAt(expectedBaseSha);
      if (scenario === "dependencies") {
        const config = `${workspaceRoot}/.git/config`;
        const original = yield* fs.readFileString(config);
        yield* fs.writeFileString(config, "[broken");
        yield* launch(expectedBaseSha, "unavailable-base").pipe(Effect.flip);
        yield* fs.writeFileString(config, original);
      }
      const tasks =
        scenario === "implementation"
          ? [
              ...plan.tasks,
              { ...plan.tasks[0]!, taskId: "sibling" },
              { ...plan.tasks[0]!, taskId: "cancelled" },
              { ...plan.tasks[0]!, taskId: "preparing" },
            ]
          : scenario === "dependencies"
            ? [...plan.tasks, { ...plan.tasks[0]!, taskId: "next", dependsOn: ["task"] }]
            : plan.tasks;
      const mcpClient = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "teamlead", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "teamlead", version: "1" },
        },
        getClient: Effect.die("unused"),
      });

      const server = yield* McpServer.McpServer;
      const updates = yield* Queue.unbounded<TeamleadUpdate>();
      if (scenario === "review") {
        yield* store.subscribe(owner).pipe(
          Stream.take(2),
          Stream.runForEach((update) => Queue.offer(updates, update)),
          Effect.forkScoped,
        );
        assert.deepEqual(yield* Queue.take(updates), {
          _tag: "snapshot",
          scope: owner,
          session: null,
        });
      }
      if (scenario === "review admission") {
        for (const [worker, providerInstanceId, reviewModel] of [
          [instanceId, instanceId, model],
          [instanceId, same.instanceId, reviewer.model],
          [instanceId, alias.instanceId, reviewer.model],
          [instanceId, reviewer.instanceId, "gpt-6.3-astra"],
        ] as const) {
          const candidate = planAt(expectedBaseSha, worker).tasks[0]!;
          const proposal = yield* server
            .callTool({
              name: "teamlead_propose",
              arguments: {
                commandId: "invalid",
                expectedRevision: 0,
                plan: {
                  ...plan,
                  limits: {
                    ...limits,
                    reviewers: [{ providerInstanceId, model: reviewModel }],
                    requireReview: true,
                  },
                  tasks: [
                    {
                      ...candidate,
                      reviewer: { providerInstanceId, model: reviewModel, autoAccept: true },
                    },
                  ],
                },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
              Effect.result,
            );
          assert.equal(proposal._tag, "Success");
          if (proposal._tag === "Success")
            assert.isTrue(proposal.success.isError, JSON.stringify(proposal.success));
          assert.isNull(yield* store.getSession(owner));
        }
        const candidate = planAt(expectedBaseSha, alternate.instanceId);
        const pair = { providerInstanceId: alternate.instanceId, model };
        const allowed = decodePlan({
          ...candidate,
          limits: { ...limits, workers: [pair], requireReview: true },
          tasks: [
            { ...candidate.tasks[0]!, reviewer: { ...limits.reviewers[0], autoAccept: true } },
          ],
        });
        yield* service.workers.validate(owner, allowed, "admit");
        const noIndependentReviewer = decodePlan({
          ...allowed,
          version: 2,
          limits: { ...allowed.limits, workers: [pair, limits.reviewers[0]] },
        });
        const priorPairs = decodePlan({
          ...allowed,
          limits: { ...noIndependentReviewer.limits, reviewers: [...limits.reviewers, pair] },
        });
        yield* service.workers.validate(owner, priorPairs, "admit");
        for (const previous of [allowed, priorPairs]) {
          const error = yield* service.workers
            .validate(owner, noIndependentReviewer, "admit", {
              plan: previous,
              started: new Set([allowed.tasks[0]!.taskId]),
            })
            .pipe(Effect.flip);
          assert.include(error.message, "independence");
        }
        const sameDriver = { providerInstanceId: same.instanceId, model: same.model };
        const sameDriverPlan = decodePlan({
          ...plan,
          limits: {
            ...limits,
            reviewers: [sameDriver, ...limits.reviewers],
            reviewIndependence: "same-provider",
          },
          tasks: [{ ...plan.tasks[0]!, reviewer: { ...sameDriver, autoAccept: true } }],
        });
        yield* service.workers.validate(owner, sameDriverPlan, "admit");
        const stricterPlan = decodePlan({
          ...sameDriverPlan,
          version: 2,
          limits: { ...sameDriverPlan.limits, reviewIndependence: "cross-provider" },
        });
        yield* service.workers
          .validate(owner, stricterPlan, "admit", {
            plan: sameDriverPlan,
            started: new Set([plan.tasks[0]!.taskId]),
          })
          .pipe(Effect.flip);
        const gone = planAt(expectedBaseSha, ProviderInstanceId.make("removed-instance"));
        const prior = { plan: gone, started: new Set([gone.tasks[0]!.taskId]) };
        const expanded = decodePlan({
          ...gone,
          version: 2,
          limits: { ...gone.limits, workers: [...gone.limits.workers, pair] },
          tasks: [...gone.tasks, { ...candidate.tasks[0], taskId: "unrelated" }],
        });
        yield* service.workers.validate(owner, expanded, "admit", prior);
        for (const requireReview of [false, true]) {
          const gated = decodePlan({
            ...gone,
            limits: { ...gone.limits, requireReview },
            tasks: [{ ...gone.tasks[0], reviewer: allowed.tasks[0]!.reviewer }],
          });
          const revised = decodePlan({
            ...expanded,
            limits: { ...expanded.limits, requireReview },
            tasks: [...gated.tasks, { ...allowed.tasks[0], taskId: "unrelated" }],
          });
          yield* service.workers.validate(owner, revised, "admit", { ...prior, plan: gated });
        }
        for (const task of [
          { ...gone.tasks[0], title: "edited" },
          { ...gone.tasks[0], taskId: "added" },
        ])
          yield* service.workers
            .validate(owner, decodePlan({ ...expanded, tasks: [task] }), "admit", prior)
            .pipe(Effect.flip);
        for (const change of [
          { workers: [pair, limits.reviewers[0]] },
          { reviewers: [...limits.reviewers, { ...pair, model: "unavailable" }] },
        ])
          yield* service.workers
            .validate(
              owner,
              decodePlan({ ...allowed, limits: { ...allowed.limits, ...change } }),
              "admit",
            )
            .pipe(Effect.flip);
        return;
      }
      const proposal = yield* server
        .callTool({
          name: "teamlead_propose",
          arguments: {
            commandId: "propose",
            expectedRevision: 0,
            plan: { ...plan, tasks, maxParallelism: 4, limits },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      assert.isNotTrue(proposal.isError, JSON.stringify(proposal));
      if (scenario === "review") {
        assert.deepEqual(yield* Queue.take(updates), {
          _tag: "changed",
          scope: owner,
          revision: 1,
        });
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const completed = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* projections.apply({
          type: "run.updated",
          threadId,
          runId: completed.id,
          id: EventId.make("lead-completed"),
          occurredAt: completed.requestedAt,
          payload: { ...completed, status: "completed", completedAt: completed.requestedAt },
        });
      }

      const approval = {
        commandId: CommandId.make("start"),
        expectedRevision: 1,
        scope: owner,
        action: { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: expectedBaseSha },
      } as const;
      const startup = ServerRuntimeStartup.of({
        awaitCommandReady: Effect.void,
        markHttpListening: Effect.void,
        enqueueCommand: (effect) => effect,
      });
      const rpc = (subject: string) =>
        TeamleadRpc.handler(
          {
            sessionId: AuthSessionId.make("human"),
            subject,
            method: "browser-session-cookie",
            scopes: [AuthOrchestrationOperateScope],
          },
          startup,
          execution,
        );
      const approve = (subject: string) => rpc(subject)(approval);
      for (const subject of ["mcp-client", "scheduled-task", "cli-issued-session"]) {
        assert.equal((yield* approve(subject).pipe(Effect.flip)).code, "forbidden");
      }
      assert.isNull((yield* store.getSession(owner))?.startApproval);
      if (scenario === "implementation") {
        // Stop the first runtime after dispatch, before scheduling the last worker's preparation.
        const interrupted = WorkerRuntime.of({
          ...service.workers,
          environmentId: owner.environmentId,
          reconcile: (scope, approved, task, attempt, canLaunch, cancelRequested) =>
            Effect.gen(function* () {
              let checks = 0;
              const next = yield* service.workers.reconcile(
                scope,
                approved,
                task,
                attempt,
                canLaunch.pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      // Take over between the preparation permission read and the workspace release.
                      checks++;
                      if (task.taskId !== "sibling" || checks !== 2) return;
                      const { taskId, attemptId, planVersion } = attempt;
                      yield* execution.command(
                        {
                          ...approval,
                          commandId: CommandId.make("take-preparing"),
                          expectedRevision: (yield* store.getSession(owner).pipe(Effect.orDie))!
                            .revision,
                          action: {
                            _tag: "takeControl",
                            attempt: { taskId, attemptId, planVersion },
                          },
                        },
                        { kind: "user", id: "human" },
                      );
                    }),
                  ),
                  Effect.map((ok) => ok && (task.taskId !== "preparing" || checks === 1)),
                ),
                cancelRequested,
              );
              if (task.taskId === "task") {
                const current = (yield* store.getSession(owner).pipe(Effect.orDie))!;
                const { taskId, attemptId, planVersion } = current.tasks[2]!.currentAttempt!;
                yield* store
                  .commitCommand(
                    {
                      scope,
                      commandId: CommandId.make("cancel"),
                      expectedRevision: current.revision,
                      action: { _tag: "cancel", attempt: { taskId, attemptId, planVersion } },
                    },
                    { kind: "user", id: "human" },
                  )
                  .pipe(Effect.orDie);
              } else if (task.taskId === "preparing") {
                return yield* Effect.interrupt;
              }
              return next;
            }),
        });
        const error = yield* TeamleadExecution.pipe(
          Effect.flatMap((first) => first.command(approval, { kind: "user", id: "human" })),
          Effect.provide(
            Layer.fresh(executionLayer).pipe(
              Layer.provide(Layer.succeed(WorkerRuntime, interrupted)),
            ),
          ),
          Effect.exit,
        );
        assert.isTrue(Exit.hasInterrupts(error));
        const active = yield* store.listActive(owner.environmentId);
        assert.lengthOf(active, 3);
        const pending = active.find((row) => row.attempt.taskId === "preparing")!.attempt;
        assert.isNull(pending.child);
        const preparingId = IdAllocator.derive.delegatedTaskThread({
          commandId: workerCommandId(pending.attemptId),
        });
        assert.equal(
          (yield* orchestrator.getThreadProjection(preparingId)).runs[0]?.status,
          "preparing",
        );
        const cancel = {
          ...approval,
          commandId: CommandId.make("cancel-preparing"),
          expectedRevision: (yield* store.getSession(owner))!.revision,
          action: {
            _tag: "cancel",
            attempt: { taskId: pending.taskId, planVersion: 1, attemptId: pending.attemptId },
          },
        } as const;
        const human = { kind: "user", id: "human" } as const;
        yield* execution.command(cancel, human);
        yield* execution.command(cancel, human);
        assert.equal(
          (yield* orchestrator.getThreadProjection(preparingId)).runs[0]?.status,
          "interrupted",
        );
        assert.equal(
          (yield* store.getSession(owner))!.tasks[3]!.currentAttempt!.status,
          "cancelled",
        );
        const sibling = active.find((row) => row.attempt.taskId === "sibling")!.attempt;
        assert.equal(sibling.control, "user");
        const id = sibling.child!.threadId;
        const queued = (yield* preparedChild(id)).runs[0]!;
        assert.equal(queued.status, "queued");
        yield* orchestrator.resumeQueuedRuns;
        assert.equal((yield* orchestrator.getThreadProjection(id)).runs[0]?.status, "queued");
        const { taskId, attemptId, planVersion } = sibling;
        yield* execution.command(
          {
            ...approval,
            commandId: CommandId.make("release-prepared"),
            expectedRevision: (yield* store.getSession(owner))!.revision,
            action: { _tag: "releaseControl", attempt: { taskId, attemptId, planVersion } },
          },
          human,
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(id)).runs.map((run) => [run.id, run.status]),
          [[queued.id, "starting"]],
        );
        yield* execution.recover;
        assert.equal(
          (yield* store.getSession(owner))!.tasks[2]!.currentAttempt!.status,
          "cancelled",
        );
      }
      if (restart?.takenDuringCheckout === true) {
        let checks = 0;
        const taking = WorkerRuntime.of({
          ...service.workers,
          environmentId: owner.environmentId,
          reconcile: (scope, approved, task, attempt, canLaunch, cancelRequested) =>
            service.workers.reconcile(
              scope,
              approved,
              task,
              attempt,
              canLaunch.pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    // Take over between the preparation permission read and the workspace release.
                    if (++checks !== 2) return;
                    const { taskId, attemptId, planVersion } = attempt;
                    yield* execution.command(
                      {
                        ...approval,
                        commandId: CommandId.make("take-preparing"),
                        expectedRevision: (yield* store.getSession(owner).pipe(Effect.orDie))!
                          .revision,
                        action: {
                          _tag: "takeControl",
                          attempt: { taskId, attemptId, planVersion },
                        },
                      },
                      { kind: "user", id: "human" },
                    );
                  }),
                ),
              ),
              cancelRequested,
            ),
        });
        yield* TeamleadExecution.pipe(
          Effect.flatMap((first) => first.command(approval, { kind: "user", id: "human" })),
          Effect.provide(
            Layer.fresh(executionLayer).pipe(Layer.provide(Layer.succeed(WorkerRuntime, taking))),
          ),
        );
      }
      const start = approve("administrative-bootstrap");
      const receipt =
        scenario === "review"
          ? yield* Effect.all([start, start], { concurrency: 2 }).pipe(
              Effect.map(([first, duplicate]) => {
                assert.deepEqual(duplicate, first);
                return first;
              }),
            )
          : yield* start;
      const readAttempt = Effect.fn("Story.attempt")(function* (index: number) {
        const attempt = (yield* store.getSession(owner))!.tasks[index]!.currentAttempt!;
        return { ...attempt, childThreadId: attempt.child?.threadId ?? null };
      });
      const worker = yield* readAttempt(0);
      const childThreadId = worker.childThreadId;
      if (childThreadId === null) return assert.fail("Missing local worker");
      const sibling = scenario === "implementation" ? yield* readAttempt(1) : undefined;
      assert.equal(yield* head(workspaceRoot), expectedBaseSha);
      if (!gated && restart === undefined && scenario !== "dependencies" && scenario !== "landing")
        yield* run("commit", "--allow-empty", "-m", "after acceptance");
      assert.deepEqual(yield* approve("administrative-bootstrap"), receipt);
      const retry = yield* readAttempt(0);
      assert.equal(retry.delegationId, worker.delegationId);
      assert.equal(retry.childThreadId, childThreadId);
      assert.equal(retry.childRunId, worker.childRunId);
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).subagents,
        sibling ? 3 : 1,
      );
      const child = yield* preparedChild(childThreadId);
      assert.lengthOf(child.runs, 1);
      const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const setupStage = (yield* setupTracker.get(childThreadId))?.stages.find(
        (stage) => stage.id === "setup-script",
      );
      assert.equal(setupStage?.status, "skipped");
      assert.isNull(setupStage?.detail);
      assert.equal(
        child.runs[0]?.status,
        restart?.takenDuringCheckout === true ? "queued" : "starting",
      );
      assert.deepEqual(child.runs[0]?.workspacePreparation, {
        type: "worktree",
        baseRef: expectedBaseSha,
        verifyBaseCommit: true,
        startFromOrigin: false,
      });
      const cwd = child.thread.worktreePath;
      assert.equal(
        worker.branchProvenance,
        "TeamLead creates the worker's initial branch and may rename it during setup. The worker does not create it.",
      );
      const detail = yield* service.readThread(scope, { threadId: childThreadId });
      assert.equal(detail.thread.branch, child.thread.branch);
      assert.equal(detail.thread.branchProvenance, worker.branchProvenance);
      if (cwd === null) return assert.fail("Missing worker worktree");
      assert.notEqual(cwd, workspaceRoot);
      assert.equal(yield* head(cwd), expectedBaseSha);
      yield* execution.recover;
      assert.equal((yield* readAttempt(0)).actualBaseSha, expectedBaseSha);
      assert.match(child.thread.branch ?? "", /^t3\/worker-\d+$/);
      assert.equal(
        (yield* run("-C", cwd, "branch", "--show-current")).stdout.trim(),
        child.thread.branch,
      );
      assert.isFalse(yield* fs.exists(`${cwd}/uncommitted`));
      const first = child.runs[0]!;
      const events = yield* EventSinkV2;
      const recovery = yield* ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutboxV2;
      // What the effect worker records once an effect ran.
      const succeeded = Effect.fn("Story.succeeded")(function* (effectIds: ReadonlyArray<string>) {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE orchestration_v2_effect_outbox
          SET status = 'succeeded', lease_owner = NULL, completed_at = ${now}, updated_at = ${now}
          WHERE effect_id IN ${sql.in(effectIds)}`;
      });
      const settleStart = Effect.fn("Story.settleStart")(function* (runId: RunId) {
        const effects = yield* sql<{ readonly effect_id: string }>`
          SELECT effect_id FROM orchestration_v2_effect_outbox
          WHERE effect_type = 'provider-turn.start' AND status IN ('pending', 'running')
          AND json_extract(payload_json, '$.runId') = ${runId}`;
        if (effects.length > 0) yield* succeeded(effects.map(({ effect_id }) => effect_id));
      });
      const startTurn = Effect.fn("Story.startTurn")(function* (run: typeof first, ordinal = 1) {
        yield* events.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("running-" + run.id),
              threadId: run.threadId,
              runId: run.id,
              occurredAt: run.requestedAt,
              payload: { ...run, status: "running", startedAt: run.requestedAt },
            },
            {
              type: "provider-turn.updated",
              id: EventId.make("cut-" + run.id),
              threadId: run.threadId,
              occurredAt: run.requestedAt,
              payload: {
                id: ProviderTurnId.make("cut-" + run.id),
                providerThreadId: run.providerThreadId!,
                nodeId: run.rootNodeId!,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal,
                status: "running",
                startedAt: run.requestedAt,
                completedAt: null,
                model: run.modelSelection.model,
              },
            },
          ],
        });
        // The provider has the turn, so its start is done.
        yield* settleStart(run.id);
      });
      if (restart !== undefined) {
        const attempt = { taskId: worker.taskId, planVersion: 1, attemptId: worker.attemptId };
        const human = { kind: "user", id: "human" } as const;
        const command = Effect.fn("Story.restartCommand")(function* (
          action: TeamleadCommand["action"],
        ) {
          const expectedRevision = (yield* store.getSession(owner))!.revision;
          return {
            scope: owner,
            expectedRevision,
            commandId: CommandId.make(`${action._tag}-${expectedRevision}`),
            action,
          } satisfies TeamleadCommand;
        });
        const control = (action: TeamleadCommand["action"]) =>
          command(action).pipe(Effect.flatMap(rpc("administrative-bootstrap")));
        const halted = restart.steps.includes("halt");
        // A halted team resumes; a worker the user took over is released.
        const release = halted
          ? ({ _tag: "resume", planVersion: 1 } as const)
          : ({ _tag: "releaseControl", attempt } as const);
        const held = halted ? threadId : childThreadId;
        const labels = new Map<string, string>([
          ["lead-message", "lead"],
          [first.userMessageId, "assignment"],
          ["later", "later"],
          ["redirect", "redirect"],
          ["lead-note", "note"],
          ["wake", "wake"],
          ["check", "check"],
          ["lead-wait", "wait"],
          ["resume-apply", "resume"],
          ["async-answer:worker-question", "answer"],
          ["fresh", "fresh"],
          [`message:delegated-task-question:${threadId}:worker-question`, "notice"],
        ]);
        // A notice that the lead's answer was dropped is named for the answer's own command.
        const labelOf = (id: string) =>
          labels.get(id) ?? (id.startsWith("message:lead-answer-dropped:") ? "dropped" : undefined);
        const workerScope: McpInvocationScope = {
          ...scope,
          requestNamespace: "session:worker",
          thread: {
            threadId: childThreadId,
            providerSessionId: "session-" + first.id,
            providerInstanceId: instanceId,
          },
        };
        // The client's Send now on the queued run carrying the labelled message.
        const sendNow = Effect.fn("Story.sendNow")(function* (id: ThreadId, label: string) {
          const picked = (yield* orchestrator.getThreadProjection(id)).runs.find(
            (candidate) => labels.get(candidate.userMessageId) === label,
          )!;
          return yield* orchestrator
            .dispatch({
              type: "queued-run.start",
              commandId: CommandId.make("send-now-" + label),
              threadId: id,
              runId: picked.id,
            })
            .pipe(Effect.result);
        });
        const dispatchRefusal = (
          result: Result.Result<unknown, Orchestrator.OrchestratorV2Error>,
        ) =>
          Result.isFailure(result) && result.failure._tag === "OrchestratorDispatchError"
            ? result.failure.cause
            : result;
        const live: Array<OrchestrationV2ProviderSession & { threadId: ThreadId }> = [];
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const continuationMessage = "message:restart-continuation:";
        const runTurn = Effect.fn("Story.runTurn")(function* (id: ThreadId, messageId: string) {
          const source = yield* orchestrator.getThreadProjection(id);
          const run = source.runs.find((candidate) => candidate.userMessageId === messageId)!;
          const providerThread = source.providerThreads.find(
            (candidate) => candidate.id === run.providerThreadId,
          )!;
          const sessionId = ProviderSessionId.make("session-" + run.id);
          const session = makeProviderSession(sessionId, run.requestedAt, {
            driver,
            providerInstanceId: instanceId,
            cwd: source.thread.worktreePath ?? workspaceRoot,
            model,
          });
          live.push({ ...session, threadId: id });
          yield* events.write({
            events: [
              {
                type: "provider-session.attached",
                threadId: id,
                id: EventId.make("session-" + run.id),
                occurredAt: run.requestedAt,
                payload: session,
              },
              {
                type: "provider-thread.updated",
                threadId: id,
                id: EventId.make("native-" + run.id),
                occurredAt: run.requestedAt,
                payload: {
                  ...providerThread,
                  providerSessionId: sessionId,
                  nativeThreadRef: providerThread.nativeThreadRef ?? {
                    driver,
                    nativeId: "native-" + run.id,
                    strength: "strong",
                  },
                  status: "active",
                },
              },
            ],
          });
          yield* startTurn(
            run,
            source.providerTurns.filter((turn) => turn.providerThreadId === run.providerThreadId)
              .length + 1,
          );
        });
        // The server's startup: recovery, delegated tasks, then TeamLead's own recovery. The
        // effect worker runs nothing here; `continue` stands in for its restart continuations.
        const startup = Effect.gen(function* () {
          live.splice(0);
          yield* recovery.reconcile("startup");
          yield* orchestrator.recoverDelegatedTasks;
          yield* execution.recover;
        });
        // The server shutdown finalizer: prepare continuations while sessions are live, release
        // every session as stopped (ProviderSessionManager.shutdown), then reconcile.
        const shutdown = Effect.gen(function* () {
          yield* recovery.prepareForShutdown;
          const now = yield* DateTime.now;
          yield* events.write({
            events: live.splice(0).map(({ threadId: sessionThreadId, ...session }) => ({
              type: "provider-session.updated" as const,
              threadId: sessionThreadId,
              id: EventId.make("released-" + session.id + DateTime.formatIso(now)),
              occurredAt: now,
              payload: { ...session, status: "stopped" as const, updatedAt: now, lastError: null },
            })),
          });
          yield* recovery.reconcile("shutdown");
        });
        const callTool = (name: string, args: Record<string, unknown>, from = scope) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, from),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );
        // The capturing adapter reports a turn's start through the provider event stream.
        const awaitProviderTurn = Effect.fn("Story.awaitProviderTurn")(function* (
          id: ThreadId,
          messageId?: string,
        ) {
          const run = (yield* orchestrator.getThreadProjection(id)).runs.find((candidate) =>
            messageId === undefined
              ? candidate.status === "running"
              : candidate.userMessageId === messageId,
          )!;
          yield* events
            .stream({ threadId: id, afterSequence: 0, eventType: "provider-turn.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" &&
                  event.payload.runAttemptId === run.activeAttemptId &&
                  event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.timeout("10 seconds"),
            );
        });
        let cutRelease: TeamleadCommand | undefined;
        const effectWorker = yield* OrchestrationEffectWorkerV2;
        const background: Array<
          Fiber.Fiber<number, Effect.Error<typeof effectWorker.runRecoveryOnce>>
        > = [];
        const answerHeld = Deferred.makeUnsafe<void>();
        const answerRelease = Deferred.makeUnsafe<void>();
        const steerHeld = Deferred.makeUnsafe<void>();
        const steerRelease = Deferred.makeUnsafe<void>();
        const startHung = Deferred.makeUnsafe<void>();
        const startRelease = Deferred.makeUnsafe<void>();
        const replacementHeld = Deferred.makeUnsafe<void>();
        const replacementRelease = Deferred.makeUnsafe<void>();
        const runningHeld = Deferred.makeUnsafe<void>();
        const runningRelease = Deferred.makeUnsafe<void>();
        const feedbackHeld = Deferred.makeUnsafe<void>();
        const feedbackRelease = Deferred.makeUnsafe<void>();
        const answerReadHeld = Deferred.makeUnsafe<void>();
        const answerReadRelease = Deferred.makeUnsafe<void>();
        const leadDeliveryHeld = Deferred.makeUnsafe<void>();
        const leadDeliveryRelease = Deferred.makeUnsafe<void>();
        const steerDecisionHeld = Deferred.makeUnsafe<void>();
        const steerDecisionRelease = Deferred.makeUnsafe<void>();
        const promotions: Array<string> = [];
        const edits: Array<string> = [];
        // The message of a failed MCP tool call.
        const toolRefusal = (result: { readonly content: ReadonlyArray<unknown> }) =>
          (
            JSON.parse(
              result.content.flatMap((part) =>
                typeof part === "object" &&
                part !== null &&
                "type" in part &&
                part.type === "text" &&
                "text" in part &&
                typeof part.text === "string"
                  ? [part.text]
                  : [],
              )[0]!,
            ) as { readonly message: string }
          ).message;
        let workerStart: Fiber.Fiber<boolean, unknown> | undefined;
        const answerLead = () =>
          callTool("t3_pending_request", {
            action: "respond",
            threadId: childThreadId,
            requestId: "worker-question",
            answers: { choice: "Use the second approach" },
          });
        const answerCalls: Array<
          Fiber.Fiber<
            Effect.Success<ReturnType<typeof answerLead>>,
            Effect.Error<ReturnType<typeof answerLead>>
          >
        > = [];
        // The next start on the thread fails as a lost native session does, before any prompt.
        const loseNativeSession = (id: ThreadId) => {
          providerHooks.beforeStart = (turnInput) => {
            if (turnInput.threadId !== id) return Effect.void;
            providerHooks.beforeStart = undefined;
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver,
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
                runId: turnInput.runId,
                cause: { _tag: "AcpInputStreamEndedError" },
                refusedBeforePrompt: true,
              }),
            );
          };
        };
        for (const step of restart.steps) {
          switch (step) {
            case "turns":
            case "lead turn":
              yield* runTurn(threadId, "lead-message");
              if (step === "turns") yield* runTurn(childThreadId, first.userMessageId);
              break;
            case "worker turn":
              yield* runTurn(childThreadId, first.userMessageId);
              break;
            case "follow-up": {
              const sent = yield* service.sendToThread(scope, {
                threadId,
                message: "Do step two",
                mode: "queue",
                clientRequestId: "followup",
              });
              assert.equal(sent.delivery, "queued");
              labels.set(sent.messageId, "step two");
              break;
            }
            case "complete lead": {
              const lead = yield* orchestrator.getThreadProjection(threadId);
              const leadRun = lead.runs[0]!;
              const turn = lead.providerTurns.find(
                (candidate) => candidate.runAttemptId === leadRun.activeAttemptId,
              )!;
              const now = yield* DateTime.now;
              // Through projections, so no run-end reaction races the next step.
              yield* projections.apply({
                type: "provider-turn.updated",
                id: EventId.make("lead-turn-done"),
                threadId,
                occurredAt: now,
                payload: { ...turn, status: "completed", completedAt: now },
              });
              yield* projections.apply({
                type: "run.updated",
                id: EventId.make("lead-done"),
                threadId,
                runId: leadRun.id,
                occurredAt: now,
                payload: { ...leadRun, status: "completed", completedAt: now },
              });
              break;
            }
            case "message lead":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("lead-note"),
                threadId,
                messageId: MessageId.make("lead-note"),
                text: "Use the second approach",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
              break;
            case "worker message":
            case "worker message queued": {
              const sent = yield* service.sendToThread(workerScope, {
                threadId,
                message: "Apply the first approach",
                mode: "auto",
                clientRequestId: "apply",
              });
              assert.equal(sent.status, step === "worker message" ? "starting" : "queued");
              labels.set(sent.messageId, "apply");
              break;
            }
            case "wake lead":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("wake-lead"),
                threadId,
                messageId: MessageId.make("wake"),
                text: "Decide on the failed attempt",
                notification: {
                  source: { kind: "system" },
                  outcome: "updated",
                  summary: "TeamLead needs a decision",
                  detail: "Decide on the failed attempt",
                },
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
              });
              break;
            case "resume queue":
            case "resume worker queue":
              yield* orchestrator.dispatch({
                type: "queue.resume",
                commandId: CommandId.make(step.replaceAll(" ", "-")),
                threadId: step === "resume queue" ? threadId : childThreadId,
              });
              break;
            case "deliver":
              for (const fiber of background.splice(0)) yield* Fiber.join(fiber);
              yield* (yield* OrchestrationEffectWorkerV2).drain();
              break;
            case "finish turns":
              for (const id of [threadId, childThreadId]) {
                const projection = yield* orchestrator.getThreadProjection(id);
                const now = yield* DateTime.now;
                for (const running of projection.runs.filter((run) => run.status === "running")) {
                  for (const turn of projection.providerTurns.filter(
                    (candidate) =>
                      candidate.runAttemptId === running.activeAttemptId &&
                      candidate.completedAt === null,
                  )) {
                    yield* projections.apply({
                      type: "provider-turn.updated",
                      id: EventId.make("finished-" + turn.id),
                      threadId: id,
                      occurredAt: now,
                      payload: { ...turn, status: "completed", completedAt: now },
                    });
                  }
                  yield* projections.apply({
                    type: "run.updated",
                    id: EventId.make("finished-" + running.id),
                    threadId: id,
                    runId: running.id,
                    occurredAt: now,
                    payload: { ...running, status: "completed", completedAt: now },
                  });
                }
              }
              yield* orchestrator.resumeQueuedRuns;
              break;
            case "send now later":
              assert.isTrue(Result.isSuccess(yield* sendNow(childThreadId, "later")));
              break;
            case "send now assignment":
              assert.equal(
                dispatchRefusal(yield* sendNow(childThreadId, "assignment")),
                "Release worker control first.",
              );
              break;
            case "send now step two":
              assert.equal(
                dispatchRefusal(yield* sendNow(threadId, "step two")),
                "Resume the team first.",
              );
              break;
            case "pick step two":
            case "replay pick step two": {
              const picked = yield* sendNow(threadId, "step two");
              assert.isTrue(Result.isSuccess(picked));
              assert.equal(
                Result.isSuccess(picked) && picked.success.replayed === true,
                step === "replay pick step two",
              );
              break;
            }
            case "force start step two": {
              const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (run) => labels.get(run.userMessageId) === "step two",
              )!;
              assert.equal(queued.status, "queued");
              const now = yield* DateTime.now;
              const commandId = CommandId.make("forced-step-two");
              yield* events.writeWithEffects({
                commandId,
                events: [
                  {
                    type: "run.updated",
                    id: EventId.make("forced-step-two"),
                    threadId,
                    runId: queued.id,
                    occurredAt: now,
                    payload: {
                      ...queued,
                      status: "starting",
                      queuePosition: null,
                      queueHeld: false,
                    },
                  },
                ],
                effects: [
                  {
                    id: "effect:forced-step-two",
                    commandId,
                    threadId,
                    request: { type: "provider-turn.start", runId: queued.id },
                  },
                ],
              });
              break;
            }
            case "await queue move":
              // No lead turn reached the provider ahead of the person's note.
              assert.deepEqual(
                (yield* Ref.get(capturedTurns))
                  .filter((turn) => turn.threadId === threadId)
                  .map((turn) => turn.text),
                [],
              );
              yield* events.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.userMessageId === "lead-note" &&
                    event.payload.status === "starting",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.timeout("10 seconds"),
              );
              break;
            case "complete later": {
              yield* run("-C", cwd, "commit", "--allow-empty", "-m", "follow-up result");
              const later = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (candidate) => candidate.userMessageId === "later",
              )!;
              assert.equal(later.status, "starting");
              const now = yield* DateTime.now;
              yield* projections.apply({
                type: "run.updated",
                threadId: childThreadId,
                runId: later.id,
                id: EventId.make("later-done"),
                occurredAt: now,
                payload: { ...later, status: "completed", startedAt: now, completedAt: now },
              });
              yield* settleStart(later.id);
              break;
            }
            case "push back":
              yield* (yield* OrchestrationEffectWorkerV2).drain();
              assert.equal(
                (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.status,
                "queued",
              );
              break;
            case "snooze worker":
              yield* orchestrator.dispatch({
                type: "thread.snooze",
                commandId: CommandId.make("snooze-worker"),
                threadId: childThreadId,
                snoozedUntil: "2099-01-01T00:00:00.000Z",
              });
              break;
            case "later":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("later"),
                threadId: childThreadId,
                messageId: MessageId.make("later"),
                text: "Follow up later",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "queue_after_active" },
              });
              break;
            case "halt":
              yield* control({ _tag: "halt", planVersion: 1 });
              break;
            case "take control":
              yield* control({ _tag: "takeControl", attempt });
              break;
            case "stop":
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("stop-lead"),
                threadId,
                runId: (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id,
                reason: "user_stop",
              });
              break;
            case "stop lead": {
              // As the client's Stop sends it, so the effect worker then stops the lead's tasks.
              const commandId = CommandId.make("stop-held-lead");
              yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId });
              const effectId = `effect:${commandId}:delegated-tasks.stop`;
              assert.isTrue(Option.isSome(yield* outbox.get(effectId)));
              yield* threads.stopDelegatedTasks({ threadId, commandId });
              yield* succeeded([effectId]);
              break;
            }
            case "stop worker":
              yield* orchestrator.dispatch({
                type: "thread.stop",
                commandId: CommandId.make("stop-worker"),
                threadId: childThreadId,
              });
              break;
            case "crash":
              yield* startup;
              break;
            case "graceful":
              yield* shutdown;
              yield* startup;
              break;
            case "continue": {
              const pending = yield* sql<{ readonly effect_id: string }>`
                SELECT effect_id FROM orchestration_v2_effect_outbox
                WHERE effect_type = 'provider-runtime.continue' AND status = 'pending'
                ORDER BY created_at, effect_id`;
              assert.isNotEmpty(pending);
              for (const { effect_id } of pending) {
                const effect = Option.getOrThrow(yield* outbox.get(effect_id));
                if (effect.request.type !== "provider-runtime.continue")
                  return assert.fail(effect_id);
                const { sourceRunId, processLossCount, cause } = effect.request;
                const continuation = continueRestartedRun({
                  threadId: effect.threadId,
                  sourceRunId,
                  ...(processLossCount === undefined ? {} : { processLossCount }),
                  ...(cause === undefined ? {} : { cause }),
                });
                // A retried effect dispatches nothing more.
                yield* continuation;
                yield* continuation;
                yield* succeeded([effect_id]);
              }
              break;
            }
            case "redirect":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("redirect"),
                threadId: held,
                messageId: MessageId.make("redirect"),
                text: "Do it differently",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
              break;
            case "complete redirect": {
              const redirect = (yield* orchestrator.getThreadProjection(held)).runs.find(
                (run) => run.userMessageId === "redirect",
              )!;
              assert.equal(redirect.status, "starting");
              const now = yield* DateTime.now;
              yield* projections.apply({
                type: "run.updated",
                threadId: held,
                runId: redirect.id,
                id: EventId.make("redirected"),
                occurredAt: now,
                payload: { ...redirect, status: "completed", startedAt: now, completedAt: now },
              });
              yield* settleStart(redirect.id);
              break;
            }
            case "run redirect":
              yield* runTurn(held, "redirect");
              break;
            case "release":
              yield* control(release);
              break;
            case "release cut": {
              const released = yield* command(release);
              cutRelease = released;
              const exit = yield* TeamleadExecution.pipe(
                Effect.flatMap((cutShort) => cutShort.command(released, human)),
                Effect.provide(
                  Layer.fresh(executionLayer).pipe(
                    Layer.provide(
                      Layer.succeed(
                        WorkerRuntime,
                        WorkerRuntime.of({
                          ...service.workers,
                          environmentId: owner.environmentId,
                          resumeQueue: () => Effect.interrupt,
                        }),
                      ),
                    ),
                  ),
                ),
                Effect.exit,
              );
              assert.isTrue(Exit.hasInterrupts(exit));
              break;
            }
            case "replay release":
              yield* rpc("administrative-bootstrap")(cutRelease!);
              break;
            case "commit result":
              yield* run("-C", cwd, "commit", "--allow-empty", "-m", "assignment result");
              break;
            case "edit later": {
              const later = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (candidate) => candidate.userMessageId === "later",
              )!;
              yield* orchestrator.dispatch({
                type: "queued-run.edit",
                commandId: CommandId.make("edit-later"),
                threadId: childThreadId,
                runId: later.id,
                text: "Different text, not approved to send",
              });
              break;
            }
            case "replay send now later": {
              const replayed = yield* sendNow(childThreadId, "later");
              assert.isTrue(Result.isSuccess(replayed) && replayed.success.replayed === true);
              break;
            }
            case "mismatched pick step two": {
              const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (candidate) => labels.get(candidate.userMessageId) === "step two",
              )!;
              // The id of the accepted "message lead" dispatch on this thread.
              yield* orchestrator.dispatch({
                type: "queued-run.start",
                commandId: CommandId.make("lead-note"),
                threadId,
                runId: queued.id,
              });
              break;
            }
            case "scheduled lead":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("scheduled-check"),
                threadId,
                messageId: MessageId.make("check"),
                text: "Check progress",
                attachments: [],
                scheduledTaskId: ScheduledTaskId.make("task:check"),
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
              break;
            case "queue lead note":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("lead-wait"),
                threadId,
                messageId: MessageId.make("lead-wait"),
                text: "Please wait",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "queue_after_active" },
              });
              break;
            case "steer check": {
              const check = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (candidate) => candidate.userMessageId === "check",
              )!;
              assert.equal(check.status, "queued");
              yield* awaitProviderTurn(threadId);
              // What the recurring scheduler's next auto interval calls; a refusal leaves it queued.
              yield* threads
                .steerQueuedRun({
                  threadId,
                  commandId: CommandId.make("scheduled-task-steer-queued:check"),
                  queuedRunId: check.id,
                })
                .pipe(Effect.result);
              break;
            }
            case "scheduled steer lead":
            case "scheduled steer worker":
            case "scheduled send lead": {
              const target = step === "scheduled steer worker" ? childThreadId : threadId;
              yield* awaitProviderTurn(target);
              const sent = yield* threads.sendToThread({
                projectId,
                commandId: CommandId.make("scheduled-steer"),
                threadId: target,
                messageId: MessageId.make("check"),
                scheduledTaskId: ScheduledTaskId.make("task:check"),
                text: "Check progress",
                attachments: [],
                mode: "auto",
                createdBy: "user",
                creationSource: "web",
              });
              if (step !== "scheduled send lead") assert.equal(sent.delivery, "steered");
              break;
            }
            case "retry stopped mid-validate": {
              const { revision } = (yield* store.getSession(owner))!;
              const stopping = WorkerRuntime.of({
                ...service.workers,
                environmentId: owner.environmentId,
                validate: (...args: Parameters<typeof service.workers.validate>) =>
                  service.workers.validate(...args).pipe(
                    Effect.tap(() =>
                      orchestrator
                        .dispatch({
                          type: "thread.stop",
                          commandId: CommandId.make("stop-mid-validate"),
                          threadId,
                        })
                        .pipe(Effect.orDie),
                    ),
                  ),
              });
              const retried = yield* TeamleadExecution.pipe(
                Effect.flatMap((fresh) =>
                  fresh.command(
                    {
                      scope: owner,
                      expectedRevision: revision,
                      commandId: CommandId.make("retry-mid-stop"),
                      action: { _tag: "retry", attempt },
                    },
                    human,
                  ),
                ),
                Effect.provide(
                  Layer.fresh(executionLayer).pipe(
                    Layer.provide(Layer.succeed(WorkerRuntime, stopping)),
                  ),
                ),
                Effect.result,
              );
              assert.equal(
                Result.isFailure(retried) && retried.failure.message,
                "The lead was stopped. Message the lead first.",
              );
              assert.equal((yield* store.getSession(owner))!.revision, revision);
              break;
            }
            case "agent edit later": {
              const later = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (candidate) => candidate.userMessageId === "later",
              )!;
              const edited = yield* callTool("t3_queue", {
                action: "edit",
                threadId: childThreadId,
                queuedRunId: later.id,
                text: "Changed by the agent",
              });
              // The message keeps its id, so a label shows whose text the provider got.
              if (edited.isError !== true) labels.set("later", "agent edit");
              break;
            }
            case "agent promote check": {
              yield* awaitProviderTurn(threadId);
              const { runs } = yield* orchestrator.getThreadProjection(threadId);
              yield* callTool(
                "t3_queue",
                {
                  action: "promote_to_steer",
                  threadId,
                  queuedRunId: runs.find((candidate) => candidate.userMessageId === "check")!.id,
                  targetRunId: runs.find((candidate) => candidate.status === "running")!.id,
                },
                workerScope,
              );
              break;
            }
            case "worker question":
            case "worker message question": {
              yield* awaitProviderTurn(childThreadId, first.userMessageId);
              const asking = yield* orchestrator.getThreadProjection(childThreadId);
              const assignment = asking.runs.find((candidate) => candidate.id === first.id)!;
              const providerThread = asking.providerThreads.find(
                (candidate) => candidate.id === assignment.providerThreadId,
              )!;
              const providerTurn = asking.providerTurns.find(
                (candidate) =>
                  candidate.runAttemptId === assignment.activeAttemptId &&
                  candidate.status === "running",
              )!;
              const now = yield* DateTime.now;
              const requestId = RuntimeRequestId.make("worker-question");
              yield* events.write({
                events: [
                  {
                    type: "runtime-request.updated",
                    threadId: childThreadId,
                    runId: assignment.id,
                    id: EventId.make("worker-question"),
                    occurredAt: now,
                    payload: {
                      id: requestId,
                      nodeId: assignment.rootNodeId!,
                      providerTurnId: providerTurn.id,
                      nativeRequestRef: null,
                      kind: "user_input",
                      status: "pending",
                      responseCapability:
                        step === "worker message question"
                          ? { type: "message" }
                          : { type: "live", providerSessionId: providerThread.providerSessionId! },
                      createdAt: now,
                      resolvedAt: null,
                    },
                  },
                  {
                    type: "turn-item.updated",
                    threadId: childThreadId,
                    runId: assignment.id,
                    id: EventId.make("worker-question-card"),
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make("turn-item:worker-question"),
                      threadId: childThreadId,
                      runId: assignment.id,
                      nodeId: assignment.rootNodeId,
                      providerThreadId: providerThread.id,
                      providerTurnId: providerTurn.id,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 0,
                      status: "waiting",
                      title: null,
                      startedAt: now,
                      completedAt: null,
                      updatedAt: now,
                      type: "user_input_request",
                      requestId,
                      questions: [
                        {
                          id: "choice",
                          header: "Approach",
                          question: "Which approach?",
                          options: [],
                        },
                      ],
                    },
                  },
                ],
              });
              // TeamLead records the question as the lead's to answer.
              yield* execution.recover;
              break;
            }
            case "resume apply": {
              const apply = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (candidate) => labels.get(candidate.userMessageId) === "apply",
              )!;
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("resume-apply"),
                threadId,
                messageId: MessageId.make("resume-apply"),
                text: "",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
                manualContinuationOfRunId: apply.id,
              });
              yield* orchestrator.dispatch({
                type: "queue.resume",
                commandId: CommandId.make("resume-apply-queue"),
                threadId,
              });
              break;
            }
            case "lead answer":
              answerCalls.push(yield* Effect.forkChild(answerLead()));
              yield* Fiber.await(answerCalls.at(-1)!);
              break;
            case "lead answer waiting": {
              const call = yield* Effect.forkChild(answerLead());
              answerCalls.push(call);
              // Until the call ends, its answer's turn is queued, or a hook holds its answer.
              yield* Effect.raceFirst(
                Fiber.await(call),
                Effect.raceFirst(
                  Deferred.await(answerHeld),
                  events
                    .stream({
                      threadId: childThreadId,
                      afterSequence: 0,
                      eventType: "message.updated",
                    })
                    .pipe(
                      Stream.filter(
                        ({ event }) =>
                          event.type === "message.updated" &&
                          event.payload.id === "async-answer:worker-question",
                      ),
                      Stream.take(1),
                      Stream.runDrain,
                    ),
                ),
              ).pipe(Effect.timeout("10 seconds"));
              break;
            }
            case "person answer":
              yield* orchestrator.dispatch({
                type: "runtime-request.respond",
                threadId: childThreadId,
                requestId: RuntimeRequestId.make("worker-question"),
                commandId: CommandId.make("person-answer"),
                createdBy: "user",
                creationSource: "web",
                answers: { choice: "Use my approach" },
              });
              break;
            case "lose native session lead":
              loseNativeSession(threadId);
              break;
            case "lose native session worker":
              loseNativeSession(childThreadId);
              break;
            case "scheduled worker":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("scheduled-check-worker"),
                threadId: childThreadId,
                messageId: MessageId.make("check"),
                text: "Check progress",
                attachments: [],
                scheduledTaskId: ScheduledTaskId.make("task:check"),
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "queue_after_active" },
              });
              break;
            case "hold answer":
              providerHooks.beforeRespond = Deferred.succeed(answerHeld, undefined).pipe(
                Effect.andThen(Deferred.await(answerRelease)),
              );
              break;
            case "await answer held":
              yield* Deferred.await(answerHeld).pipe(Effect.timeout("10 seconds"));
              break;
            case "release answer":
              providerHooks.beforeRespond = undefined;
              yield* Deferred.succeed(answerRelease, undefined);
              break;
            case "hold steer":
              providerHooks.beforeSteer = Deferred.succeed(steerHeld, undefined).pipe(
                Effect.andThen(Deferred.await(steerRelease)),
              );
              break;
            case "await steer held":
              yield* Deferred.await(steerHeld).pipe(Effect.timeout("10 seconds"));
              break;
            case "release steer":
              providerHooks.beforeSteer = undefined;
              yield* Deferred.succeed(steerRelease, undefined);
              break;
            case "deliver in background":
              background.push(yield* Effect.forkChild(effectWorker.drain()));
              break;
            case "hold start feedback read":
              feedbackReads.hold = { held: feedbackHeld, release: feedbackRelease, passes: 0 };
              break;
            case "await start feedback read":
              yield* Deferred.await(feedbackHeld).pipe(Effect.timeout("10 seconds"));
              break;
            case "release start feedback read":
              yield* Deferred.succeed(feedbackRelease, undefined);
              break;
            case "hold answer read":
              answerReads.hold = { held: answerReadHeld, release: answerReadRelease, passes: 0 };
              break;
            case "lead answer in background":
              answerCalls.push(yield* Effect.forkChild(answerLead()));
              break;
            case "hold lead delivery":
              leadDeliveries.hold = { held: leadDeliveryHeld, release: leadDeliveryRelease };
              break;
            case "await lead delivery held":
              yield* Deferred.await(leadDeliveryHeld).pipe(Effect.timeout("10 seconds"));
              break;
            case "release lead delivery":
              yield* Deferred.succeed(leadDeliveryRelease, undefined);
              break;
            case "dismiss question":
              yield* orchestrator.dispatch({
                type: "thread.user-input.dismiss",
                commandId: CommandId.make("dismiss-question"),
                threadId: childThreadId,
                requestId: RuntimeRequestId.make("worker-question"),
              });
              break;
            case "edit answer": {
              const queued = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (candidate) =>
                  candidate.status === "queued" &&
                  candidate.userMessageId === "async-answer:worker-question",
              )!;
              const edited = yield* orchestrator
                .dispatch({
                  type: "queued-run.edit",
                  commandId: CommandId.make("edit-answer"),
                  threadId: childThreadId,
                  runId: queued.id,
                  text: "Which approach?\nUse only the NEW answer",
                })
                .pipe(Effect.result);
              edits.push(
                Result.isSuccess(edited)
                  ? "edited"
                  : edited.failure._tag === "OrchestratorCommandRejectedError"
                    ? String(edited.failure.cause)
                    : String(dispatchRefusal(edited)),
              );
              break;
            }
            case "await answer read held":
              yield* Deferred.await(answerReadHeld).pipe(Effect.timeout("10 seconds"));
              break;
            case "release answer read":
              yield* Deferred.succeed(answerReadRelease, undefined);
              break;
            case "await lead answers":
              for (const call of answerCalls) yield* Fiber.await(call);
              break;
            case "stop lead alone":
              yield* orchestrator.dispatch({
                type: "thread.stop",
                commandId: CommandId.make("stop-lead-alone"),
                threadId,
                stopDelegatedTasks: false,
              });
              break;
            case "run control lane": {
              // The interrupt Stop enqueued runs while the answer is held: nothing holds it back.
              yield* effectWorker.runOnce({ lane: "control" });
              const interrupts = yield* sql<{ readonly effect_id: string }>`
                SELECT effect_id FROM orchestration_v2_effect_outbox
                WHERE effect_type = 'provider-turn.interrupt' AND thread_id = ${childThreadId}`;
              assert.lengthOf(interrupts, 1);
              yield* outbox
                .awaitSettled(interrupts[0]!.effect_id)
                .pipe(Effect.timeout("10 seconds"));
              assert.equal(
                Option.getOrThrow(yield* outbox.get(interrupts[0]!.effect_id)).status,
                "succeeded",
              );
              break;
            }
            case "take control inside start":
              providerHooks.beforeStart = (turnInput) => {
                if (turnInput.threadId !== childThreadId) return Effect.void;
                providerHooks.beforeStart = undefined;
                return control({ _tag: "takeControl", attempt }).pipe(
                  Effect.timeout("5 seconds"),
                  Effect.orDie,
                  Effect.asVoid,
                );
              };
              break;
            case "hang next lead start":
              providerHooks.beforeStart = (turnInput) => {
                if (turnInput.threadId !== threadId) return Effect.void;
                providerHooks.beforeStart = undefined;
                return Deferred.succeed(startHung, undefined).pipe(
                  Effect.andThen(Deferred.await(startRelease)),
                );
              };
              break;
            case "await start hung":
              yield* Deferred.await(startHung).pipe(Effect.timeout("10 seconds"));
              break;
            case "release start":
              yield* Deferred.succeed(startRelease, undefined);
              break;
            case "hold replacement thread":
              providerHooks.beforeReplacementThread = () => {
                providerHooks.beforeReplacementThread = undefined;
                return Deferred.succeed(replacementHeld, undefined).pipe(
                  Effect.andThen(Deferred.await(replacementRelease)),
                );
              };
              break;
            case "hold worker gate":
              gateReads.hold = {
                workerId: worker.delegationId,
                held: replacementHeld,
                release: replacementRelease,
                passes: 0,
              };
              break;
            case "await replacement held":
            case "await worker gate held":
              yield* Deferred.await(replacementHeld).pipe(Effect.timeout("10 seconds"));
              break;
            case "release replacement":
            case "release worker gate":
              yield* Deferred.succeed(replacementRelease, undefined);
              break;
            case "reject next answer":
              providerHooks.beforeRespond = Effect.suspend(() => {
                providerHooks.beforeRespond = undefined;
                return Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: "The provider refused the answer.",
                  }),
                );
              });
              break;
            case "hold worker start running":
              providerHooks.afterRunning = (turnInput) => {
                if (turnInput.threadId !== childThreadId) return Effect.void;
                providerHooks.afterRunning = undefined;
                return Deferred.succeed(runningHeld, undefined).pipe(
                  Effect.andThen(Deferred.await(runningRelease)),
                );
              };
              break;
            case "await worker start running":
              yield* Deferred.await(runningHeld).pipe(Effect.timeout("10 seconds"));
              yield* awaitProviderTurn(childThreadId);
              break;
            case "release worker start":
              yield* Deferred.succeed(runningRelease, undefined);
              break;
            case "start worker in background":
              workerStart = yield* Effect.forkChild(effectWorker.runOnce({ lane: "turns" }));
              break;
            case "await worker interrupted": {
              const running = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (run) => run.status === "running",
              );
              if (running !== undefined)
                yield* events
                  .stream({ threadId: childThreadId, afterSequence: 0, eventType: "run.updated" })
                  .pipe(
                    Stream.filter(
                      ({ event }) =>
                        event.type === "run.updated" &&
                        event.payload.id === running.id &&
                        event.payload.status === "interrupted",
                    ),
                    Stream.take(1),
                    Stream.runDrain,
                    Effect.timeout("10 seconds"),
                  );
              break;
            }
            case "fresh prompt":
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("fresh"),
                threadId: childThreadId,
                messageId: MessageId.make("fresh"),
                text: "Fresh prompt",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
              break;
            case "run turns lane":
              // A server runs every lane at once; the capture of a run that ended goes first here.
              while (yield* effectWorker.runOnce({ lane: "housekeeping" }));
              assert.isTrue(yield* effectWorker.runOnce({ lane: "turns" }));
              break;
            case "complete worker": {
              const projection = yield* orchestrator.getThreadProjection(childThreadId);
              const running = projection.runs.find((candidate) => candidate.status === "running")!;
              const now = yield* DateTime.now;
              for (const turn of projection.providerTurns.filter(
                (candidate) =>
                  candidate.runAttemptId === running.activeAttemptId &&
                  candidate.completedAt === null,
              ))
                yield* projections.apply({
                  type: "provider-turn.updated",
                  id: EventId.make("worker-turn-done"),
                  threadId: childThreadId,
                  occurredAt: now,
                  payload: { ...turn, status: "completed", completedAt: now },
                });
              yield* projections.apply({
                type: "run.updated",
                id: EventId.make("worker-done"),
                threadId: childThreadId,
                runId: running.id,
                occurredAt: now,
                payload: { ...running, status: "completed", completedAt: now },
              });
              break;
            }
            case "await answer settled":
              yield* Fiber.await(answerCalls.at(-1)!).pipe(Effect.timeout("10 seconds"));
              break;
            case "interrupt lead call":
              yield* Fiber.interrupt(answerCalls.at(-1)!);
              break;
            case "reserve question":
              yield* control({
                _tag: "reserveQuestion",
                attempt,
                question: {
                  child: worker.child!,
                  requestId: RuntimeRequestId.make("worker-question"),
                  runId: first.id,
                },
              });
              break;
            case "stop lead only": {
              const commandId = CommandId.make("stop-lead-only");
              yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId });
              assert.equal(
                Option.getOrThrow(yield* outbox.get(`effect:${commandId}:delegated-tasks.stop`))
                  .status,
                "pending",
              );
              break;
            }
            case "halt during delivery":
              yield* control({ _tag: "halt", planVersion: 1 }).pipe(Effect.timeout("5 seconds"));
              break;
            case "lead promote answer":
            case "person promote answer": {
              const { runs } = yield* orchestrator.getThreadProjection(childThreadId);
              // The answer's turn, which a hold that dropped the answer has cancelled.
              const queuedRunId = runs.find(
                (candidate) => candidate.userMessageId === "async-answer:worker-question",
              )!.id;
              const targetRunId = runs.find((candidate) => candidate.status === "running")!.id;
              if (step === "lead promote answer") {
                const promoted = yield* callTool("t3_queue", {
                  action: "promote_to_steer",
                  threadId: childThreadId,
                  queuedRunId,
                  targetRunId,
                });
                promotions.push(
                  promoted.isError === true
                    ? toolRefusal(promoted).replace(queuedRunId, "<answer run>")
                    : "steered",
                );
              } else {
                const promoted = yield* orchestrator
                  .dispatch({
                    type: "queued-message.promote-to-steer",
                    commandId: CommandId.make("person-promote-answer"),
                    threadId: childThreadId,
                    queuedRunId,
                    targetRunId,
                  })
                  .pipe(Effect.result);
                promotions.push(
                  Result.isSuccess(promoted)
                    ? "steered"
                    : String(dispatchRefusal(promoted)).replace(queuedRunId, "<answer run>"),
                );
              }
              break;
            }
            case "question notice": {
              const asked = yield* events
                .stream({
                  threadId: childThreadId,
                  afterSequence: 0,
                  eventType: "runtime-request.updated",
                })
                .pipe(
                  Stream.filter(({ event }) => event.id === "worker-question"),
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
                );
              yield* QuestionReactor.DelegatedTaskQuestionReactor.pipe(
                Effect.flatMap((reactor) => reactor.handle(asked.event)),
                Effect.provide(QuestionReactor.layer),
              );
              break;
            }
            case "hold lead steer decision":
              steerDecisions.hold = {
                leadId: threadId,
                held: steerDecisionHeld,
                release: steerDecisionRelease,
              };
              break;
            case "await lead steer decision":
              yield* Deferred.await(steerDecisionHeld).pipe(Effect.timeout("10 seconds"));
              break;
            case "release lead steer decision":
              yield* Deferred.succeed(steerDecisionRelease, undefined);
              break;
            case "unhook answer":
              providerHooks.beforeRespond = undefined;
              break;
            case "person answer again":
              yield* orchestrator.dispatch({
                type: "runtime-request.respond",
                threadId: childThreadId,
                requestId: RuntimeRequestId.make("worker-question"),
                commandId: CommandId.make("person-answer-again"),
                createdBy: "user",
                creationSource: "web",
                answers: { choice: "Use my approach" },
              });
              break;
            case "refuse next worker start":
              providerHooks.beforeStart = (turnInput) => {
                if (turnInput.threadId !== childThreadId) return Effect.void;
                providerHooks.beforeStart = undefined;
                return Effect.fail(
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause: "The provider refused the turn.",
                    refusedBeforePrompt: true,
                  }),
                );
              };
              break;
          }
        }
        for (const fiber of background.splice(0)) yield* Fiber.join(fiber);
        if (workerStart !== undefined) yield* Fiber.await(workerStart);
        // Each lead answer call reports whether its answer reached the worker's provider.
        const answered = yield* Effect.forEach(answerCalls, (call) =>
          Fiber.await(call).pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.map((exit) =>
              Option.isNone(exit)
                ? "still waiting"
                : Exit.hasInterrupts(exit.value)
                  ? "interrupted"
                  : Exit.isFailure(exit.value)
                    ? `failed: ${String(exit.value.cause)}`
                    : exit.value.value.isError === true
                      ? (
                          JSON.parse(
                            exit.value.value.content.flatMap((part) =>
                              part.type === "text" ? [part.text] : [],
                            )[0]!,
                          ) as { readonly message: string }
                        ).message
                      : "delivered",
            ),
          ),
        );
        assert.deepEqual(answered, [...(restart.answers ?? [])]);
        assert.deepEqual(promotions, [...(restart.promotions ?? [])]);
        assert.deepEqual(edits, [...(restart.edits ?? [])]);
        for (const text of restart.notSent ?? []) {
          for (const turn of yield* Ref.get(capturedTurns)) assert.notInclude(turn.text, text);
        }
        // A lost native session was replaced, so the provider got rebuilt history.
        for (const [lost, id] of [
          ["lose native session lead", threadId],
          ["lose native session worker", childThreadId],
        ] as const) {
          if (!restart.steps.includes(lost)) continue;
          const { thread, providerThreads } = yield* orchestrator.getThreadProjection(id);
          assert.match(
            providerThreads.find((candidate) => candidate.id === thread.activeProviderThreadId)
              ?.nativeThreadRef?.nativeId ?? "",
            /:replacement$/,
          );
        }
        yield* execution.recover;
        const label = (
          runs: ReadonlyArray<OrchestrationV2Run>,
          run: OrchestrationV2Run,
        ): string => {
          const sourceRunId = run.userMessageId.startsWith(continuationMessage)
            ? run.userMessageId.slice(continuationMessage.length)
            : undefined;
          const source = runs.find((candidate) => candidate.id === sourceRunId);
          if (source !== undefined) return "continue " + label(runs, source);
          return labelOf(run.userMessageId) ?? run.userMessageId;
        };
        if (restart.provider !== undefined) {
          const received = yield* Effect.forEach(yield* Ref.get(capturedTurns), (turn) =>
            orchestrator.getThreadProjection(turn.threadId).pipe(
              Effect.map(({ runs, messages }) => {
                const thread = turn.threadId === threadId ? "lead" : "worker";
                if (turn.delivery === "answer") return `${thread}: answer`;
                // An agent's message reaches the provider after a line naming its sender.
                const sent =
                  messages.find((message) => message.text === turn.text) ??
                  messages.find((message) => turn.text.endsWith("\n" + message.text));
                const run = runs.find((candidate) => candidate.userMessageId === sent?.id);
                const name =
                  (sent && labelOf(sent.id)) ?? (run === undefined ? turn.text : label(runs, run));
                return `${thread}: ${turn.delivery === "steer" ? "steer " : ""}${name}`;
              }),
            ),
          );
          assert.deepEqual(received, [...restart.provider]);
        }
        const describe = Effect.fn("Story.describeRuns")(function* (id: ThreadId) {
          const { runs } = yield* orchestrator.getThreadProjection(id);
          return runs
            .toSorted((left, right) => left.ordinal - right.ordinal)
            .map(
              (run) =>
                `${label(runs, run)} ${run.ordinal} ${run.status}` +
                (run.status === "queued" && run.queueHeld === true ? " held" : ""),
            );
        });
        assert.deepEqual(
          { lead: yield* describe(threadId), worker: yield* describe(childThreadId) },
          { lead: restart.lead, worker: restart.worker },
        );
        // Every pending provider start belongs to a starting run, one each.
        const starts = yield* sql<{ readonly thread_id: string; readonly run_id: string }>`
          SELECT thread_id, json_extract(payload_json, '$.runId') AS run_id
          FROM orchestration_v2_effect_outbox
          WHERE effect_type = 'provider-turn.start' AND status IN ('pending', 'running')`;
        const startCounts = yield* Effect.forEach([threadId, childThreadId], (id) =>
          Effect.gen(function* () {
            const { runs } = yield* orchestrator.getThreadProjection(id);
            const pending = starts.filter((start) => start.thread_id === id);
            assert.deepEqual(
              pending.map((start) => start.run_id).toSorted(),
              runs.flatMap((run) => (run.status === "starting" ? [run.id] : [])).toSorted(),
            );
            return pending.length;
          }),
        );
        assert.deepEqual(startCounts, [...restart.starts]);
        const continuations = yield* sql<{ readonly status: string }>`
          SELECT status FROM orchestration_v2_effect_outbox
          WHERE effect_type = 'provider-runtime.continue'`;
        assert.isEmpty(
          continuations.filter(
            ({ status }) => restart.continueAfterRestart === false || status === "pending",
          ),
        );
        const after = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(after.thread.worktreePath, cwd);
        // The assignment keeps its run and attempt, and moves after work that ran before it.
        // Every continuation keeps its source's thread.
        assert.equal(
          after.runs.find((run) => run.id === first.id)?.activeAttemptId,
          first.activeAttemptId,
        );
        for (const run of after.runs.filter((candidate) =>
          candidate.userMessageId.startsWith(continuationMessage),
        )) {
          assert.equal(run.providerThreadId, first.providerThreadId);
          assert.equal(run.delegatedTaskId, worker.delegationId);
        }
        const settled = yield* readAttempt(0);
        assert.equal(settled.attemptId, worker.attemptId);
        assert.equal(settled.status, restart.task);
        if (restart.question !== undefined) {
          const asked = yield* orchestrator.getThreadProjection(childThreadId);
          const question = asked.runtimeRequests.find(
            (request) => request.id === "worker-question",
          );
          assert.equal(
            question?.status,
            restart.question === "open"
              ? "pending"
              : restart.question === "closed"
                ? "cancelled"
                : "resolved",
          );
        }
        if (restart.review === true) {
          const result = { ...attempt, resultSha: yield* head(cwd) };
          assert.equal(settled.resultSha, result.resultSha);
          assert.isDefined(settled.resultIdentity);
          if (restart.resultBy !== undefined) {
            const { runs } = yield* orchestrator.getThreadProjection(childThreadId);
            const resultRun = runs.find((run) => run.id === settled.resultIdentity?.runId);
            assert.equal(resultRun && label(runs, resultRun), restart.resultBy);
          }
          yield* control({
            _tag: "attachReviewer",
            result,
            policy: {
              providerInstanceId: reviewer.instanceId,
              model: reviewer.model,
              autoAccept: limits.autoAccept,
            },
          });
          const gate = (yield* store.getSession(owner))!.tasks[0]!.reviewGate;
          assert.equal(gate?.status, "running");
          assert.isDefined(gate?.reviewer?.child);
          return;
        }
        if (restart.retry === "unavailable") {
          const refused = yield* service.workers.validate(owner, plan, "admit").pipe(Effect.flip);
          assert.equal(
            refused.message,
            "An available TeamLead thread in default mode is required.",
          );
          return;
        }
        if (restart.retry === undefined) {
          // A lead turn a restart cut does not block admission.
          yield* service.workers.validate(owner, plan, "admit");
          return;
        }
        if (restart.retry === "stopped") {
          // The lead's Stop still holds admission, and the attempt is not one Retry replaces.
          const refused = yield* service.workers.validate(owner, plan, "admit").pipe(Effect.flip);
          assert.equal(refused.message, "The lead was stopped. Message the lead first.");
          return;
        }
        if (restart.retry === "refused") {
          const stopped = {
            code: "forbidden" as const,
            message: "The lead was stopped. Message the lead first.",
          };
          // Propose and Approve admit, Retry checks the plan and Assign reviewer attaches.
          const admissions: Array<Parameters<typeof service.workers.validate>[2]> = [
            "admit",
            undefined,
            {
              task: plan.tasks[0]!,
              policy: {
                providerInstanceId: reviewer.instanceId,
                model: reviewer.model,
                autoAccept: limits.autoAccept,
              },
              attempt: worker,
            },
          ];
          const refusal = (result: Result.Result<unknown, TeamleadError>) =>
            Result.isFailure(result)
              ? { code: result.failure.code, message: result.failure.message }
              : result;
          for (const review of admissions) {
            assert.deepEqual(
              refusal(yield* service.workers.validate(owner, plan, review).pipe(Effect.result)),
              stopped,
            );
          }
          const { revision } = (yield* store.getSession(owner))!;
          const refused = yield* rpc("administrative-bootstrap")({
            scope: owner,
            expectedRevision: revision,
            commandId: CommandId.make("retry-stopped"),
            action: { _tag: "retry", attempt },
          }).pipe(Effect.result);
          assert.deepEqual(refusal(refused), stopped);
          assert.equal((yield* store.getSession(owner))!.revision, revision);
          assert.equal((yield* readAttempt(0)).attemptId, worker.attemptId);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("after-stop"),
            threadId,
            messageId: MessageId.make("after-stop"),
            text: "Carry on",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
        }
        yield* control({ _tag: "retry", attempt });
        const retried = yield* readAttempt(0);
        assert.notEqual(retried.attemptId, worker.attemptId);
        assert.equal(retried.status, "starting");
        assert.isNotNull(retried.child);
        // The retried attempt's child may start no agent work again; the new one may.
        const retired = (id: NodeId) =>
          projections.getTeamleadControl(threadId, id).pipe(Effect.map((c) => c.retired));
        assert.deepEqual(
          [yield* retired(worker.delegationId), yield* retired(retried.delegationId)],
          [true, false],
        );
        return;
      }
      if (
        gated ||
        scenario === "dependencies" ||
        scenario === "landing" ||
        scenario === "takeover follow-up"
      ) {
        if (scenario === "review large diff") {
          yield* fs.writeFileString(cwd + "/large.txt", "changed line\n".repeat(10000));
          yield* run("-C", cwd, "add", "large.txt");
        }
        const sessionId = ProviderSessionId.make("correction-worker");
        if (scenario === "review correction") {
          const sessions = yield* ProviderSessionManagerV2;
          yield* sessions.open({
            threadId: childThreadId,
            providerSessionId: sessionId,
            modelSelection: first.modelSelection,
            runtimePolicy: { cwd, runtimeMode, interactionMode: "default" },
          });
          yield* events.write({
            events: [
              {
                type: "provider-session.attached",
                threadId: childThreadId,
                id: EventId.make("worker-session"),
                occurredAt: first.requestedAt,
                payload: makeProviderSession(sessionId, first.requestedAt, {
                  driver,
                  providerInstanceId: instanceId,
                  cwd,
                  model,
                }),
              },
              {
                type: "provider-thread.updated",
                threadId: childThreadId,
                id: EventId.make("worker-native"),
                occurredAt: first.requestedAt,
                payload: {
                  ...child.providerThreads[0]!,
                  providerSessionId: sessionId,
                  status: "active",
                },
              },
            ],
          });
        }
        yield* run("-C", cwd, "commit", "--allow-empty", "-m", "result");
        yield* events.write({
          events: [
            {
              type: "run.updated",
              threadId: childThreadId,
              runId: first.id,
              id: EventId.make("completed"),
              occurredAt: first.requestedAt,
              payload: { ...first, status: "completed", completedAt: first.requestedAt },
            },
          ],
        });
        const gitFile = `${cwd}/.git`;
        const checkout = yield* fs.readFileString(gitFile);
        const failReads = fs.writeFileString(gitFile, "gitdir: unavailable");
        const restore = fs.writeFileString(gitFile, checkout);
        yield* failReads;
        yield* execution.recover;
        yield* restore;
        yield* execution.recover;
        const session = store.getSession(owner).pipe(Effect.map((s) => s!));
        if (scenario === "dependencies") assert.isNull((yield* session).tasks[1]!.currentAttempt);
        const actor = { kind: "agent", id: threadId } as const;
        const ref = { taskId: worker.taskId, planVersion: 1, attemptId: worker.attemptId };
        const review = Effect.fn("Story.review")(function* () {
          const result = { ...ref, resultSha: yield* head(cwd) };
          yield* execution.command(
            {
              ...approval,
              commandId: CommandId.make("review-" + result.resultSha),
              expectedRevision: (yield* session).revision,
              action: { _tag: "review", review: { result, verdict: "approved" } },
            },
            { kind: "user", id: "human" },
          );
          return {
            ...approval,
            commandId: CommandId.make("accept-" + result.resultSha),
            expectedRevision: (yield* session).revision,
            action: { _tag: "accept", result },
          } as const;
        });
        const finished = (yield* session).tasks[0]!;
        assert.equal(finished.currentAttempt?.status, "completed");
        assert.isNull(finished.acceptedResult);
        if (scenario === "takeover follow-up") {
          yield* rpc("administrative-bootstrap")({
            scope: owner,
            commandId: CommandId.make("take-finished"),
            expectedRevision: (yield* session).revision,
            action: { _tag: "takeControl", attempt: ref },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("follow-up"),
            threadId: childThreadId,
            messageId: MessageId.make("follow-up"),
            text: "Revise the result",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          const followUp = (yield* orchestrator.getThreadProjection(childThreadId)).runs[1]!;
          assert.equal(followUp.delegatedTaskId, worker.delegationId);
          yield* execution.observe(childThreadId)!;
          assert.isUndefined((yield* readAttempt(0)).resultSha);
          yield* run("-C", cwd, "commit", "--allow-empty", "-m", "revision");
          yield* events.write({
            events: [
              {
                type: "run.updated",
                threadId: childThreadId,
                runId: followUp.id,
                id: EventId.make("revision"),
                occurredAt: followUp.requestedAt,
                payload: { ...followUp, status: "completed", completedAt: followUp.requestedAt },
              },
            ],
          });
          yield* execution.observe(childThreadId)!;
          assert.equal((yield* readAttempt(0)).resultSha, yield* head(cwd));
          assert.isDefined(execution.observe(childThreadId));
          yield* Effect.gen(function* () {
            const reopened = yield* TeamleadExecution;
            yield* reopened.recover;
            assert.isDefined(reopened.observe(childThreadId));
          }).pipe(
            Effect.provide(
              Layer.fresh(executionLayer).pipe(
                Layer.provide(
                  Layer.succeed(WorkerRuntime, {
                    ...service.workers,
                    environmentId: owner.environmentId,
                  }),
                ),
              ),
            ),
          );
          yield* rpc("administrative-bootstrap")({
            scope: owner,
            commandId: CommandId.make("release-finished"),
            expectedRevision: (yield* session).revision,
            action: { _tag: "releaseControl", attempt: ref },
          });
          assert.isUndefined(execution.observe(childThreadId));
          return;
        }
        if (gated) {
          assert.equal(finished.currentAttempt?.workState, "result_available");
          assert.equal(finished.currentAttempt?.resultSha, yield* head(cwd));
          assert.isNull(finished.review);
          const result = { ...ref, resultSha: yield* head(cwd) };
          const humanAction = rpc("administrative-bootstrap");
          const control = Effect.fn("Story.controlReview")(function* (
            action: TeamleadCommand["action"],
          ) {
            const expectedRevision = (yield* session).revision;
            return yield* humanAction({
              scope: owner,
              commandId: CommandId.make(action._tag + "-" + expectedRevision),
              expectedRevision,
              action,
            });
          });
          yield* humanAction({
            ...approval,
            commandId: CommandId.make("review-before-attachment"),
            expectedRevision: (yield* session).revision,
            action: {
              _tag: "review",
              review: { result, verdict: "changes-requested", summary: "Verify worker evidence" },
            },
          });
          yield* execution.command(
            {
              ...approval,
              commandId: CommandId.make("decision-before-attachment"),
              expectedRevision: (yield* session).revision,
              action: {
                _tag: "decide",
                decision: {
                  taskId: result.taskId,
                  summary: "Use a second provider",
                  rationale: "Independent review",
                },
              },
            },
            actor,
          );
          const leadAction = Effect.fn("Story.leadAction")(function* ({
            commandId,
            expectedRevision,
            action,
          }: TeamleadCommand) {
            const response = yield* server
              .callTool({
                name: "teamlead_action",
                arguments: { commandId, expectedRevision, action },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );
            assert.isNotTrue(response.isError, JSON.stringify(response));
          });
          const attach = Effect.fn("Story.attachReviewer")(function* (
            providerInstanceId: ProviderInstanceId,
          ) {
            const command = {
              ...approval,
              commandId: CommandId.make("attach-" + providerInstanceId),
              expectedRevision: (yield* session).revision,
              action: {
                _tag: "attachReviewer",
                result,
                policy: {
                  providerInstanceId,
                  model: selected.model,
                  autoAccept: true,
                },
              },
            } as const;
            if (scenario === "review correction") return yield* leadAction(command);
            yield* humanAction(command);
          });
          if (scenario === "cross-provider") {
            for (const id of [same.instanceId, alias.instanceId]) {
              yield* attach(id).pipe(Effect.flip);
              assert.isUndefined((yield* session).tasks[0]!.reviewGate);
            }
          }
          if (scenario === "review moved HEAD")
            yield* run("commit", "--allow-empty", "-m", "advance lead");
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).subagents, 1);
          if (scenario === "review control") {
            yield* startTurn((yield* orchestrator.getThreadProjection(threadId)).runs[0]!);
            yield* control({ _tag: "halt", planVersion: 1 });
          }
          yield* attach(selected.instanceId);
          if (scenario === "review control") {
            yield* recovery.reconcile("startup");
            yield* execution.recover;
            const pending = (yield* session).tasks[0]!.reviewGate!;
            assert.equal(pending.status, "pending");
            assert.isUndefined(pending.reviewer);
            const lead = yield* orchestrator.getThreadProjection(threadId);
            assert.lengthOf(lead.subagents, 1);
            assert.equal(lead.runs[0]?.status, "interrupted");
            yield* control({ _tag: "resume", planVersion: 1 });
            yield* service.workers.validate(owner, plan, "admit");
          }
          const attached = (yield* session).tasks[0]!;
          assert.deepEqual(attached.currentAttempt, finished.currentAttempt);
          assert.equal(attached.rejectionCount, 1);
          assert.isTrue(
            (yield* store.history({ scope: owner, limit: 50 })).entries.some(
              ({ change }) =>
                change._tag === "command" &&
                change.action._tag === "decide" &&
                change.actor.id === threadId,
            ),
          );
          const gate = attached.reviewGate;
          assert.equal(gate?.status, "running", JSON.stringify((yield* session).tasks[0]));
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).subagents, 2);
          const reviewId = gate!.reviewer!.child!.threadId;
          const reviewChild = yield* preparedChild(reviewId);
          const reviewRun = reviewChild.runs[0]!;
          assert.equal(reviewChild.thread.runtimeMode, "approval-required");
          assert.equal(yield* head(reviewChild.thread.worktreePath!), result.resultSha);
          assert.notEqual(reviewChild.thread.worktreePath, cwd);
          assert.isDefined(reviewRun.outputSchema);
          if (scenario === "review same-provider") {
            const next = decodePlan({ ...plan, version: 2, limits: { ...limits, maxTasks: 5 } });
            yield* execution.command(
              {
                ...approval,
                commandId: CommandId.make("propose-with-review"),
                expectedRevision: (yield* session).revision,
                action: { _tag: "propose", plan: next },
              },
              actor,
            );
            yield* control({ ...approval.action, planVersion: 2 });
            const resumed = (yield* session).tasks[0]?.reviewGate;
            assert.equal(resumed?.status, "running");
            assert.equal(resumed?.reviewer?.attemptId, gate?.reviewer?.attemptId);
            assert.deepEqual(resumed?.target, gate?.target);
          }
          const projection = yield* ProjectionStore.ProjectionStoreV2;
          assert.isTrue(
            yield* projection.reviewerAuthorized(reviewChild.thread, reviewRun, selected.driver),
          );
          if (minimum === "cross-provider")
            assert.isFalse(
              yield* projection.reviewerAuthorized(reviewChild.thread, reviewRun, driver),
            );
          assert.equal(branchCount(), 1);
          if (scenario === "review large diff") {
            const prompt = reviewChild.messages.find((m) => m.id === reviewRun.userMessageId)!.text;
            assert.include(prompt, "large.txt");
            assert.include(prompt, expectedBaseSha);
            assert.include(prompt, "inspect");
            assert.isBelow(prompt.length, 96 * 1024);
          }
          if (
            scenario === "review restart" ||
            scenario === "review resend crash" ||
            scenario === "review control"
          ) {
            yield* startTurn(reviewRun);
            const held = scenario === "review control";
            const reviewerRef = { ...ref, attemptId: gate!.reviewer!.attemptId };
            if (held) {
              yield* control({ _tag: "halt", planVersion: 1 });
              assert.isFalse(
                yield* projection.reviewerAuthorized(
                  reviewChild.thread,
                  reviewRun,
                  selected.driver,
                ),
              );
              yield* control({ _tag: "takeControl", attempt: reviewerRef });
              const rejection = yield* orchestrator
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make("message-reviewer"),
                  threadId: reviewId,
                  messageId: MessageId.make("message-reviewer"),
                  text: "Change the review",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                  dispatchMode: { type: "start_immediately" },
                })
                .pipe(Effect.flip);
              assert.include(rejection.message, "take control of a reviewer to pause its review");
            }
            for (const trigger of ["shutdown", "startup", "startup"] as const) {
              yield* recovery.reconcile(trigger);
              yield* execution.recover;
              const restarted = yield* orchestrator.getThreadProjection(reviewId);
              assert.lengthOf(restarted.runs, 1);
              assert.equal(restarted.runs[0]!.id, reviewRun.id);
              assert.equal(restarted.runs[0]!.status, held ? "queued" : "starting");
              assert.equal(restarted.providerTurns[0]?.status, "cancelled");
              const effects =
                yield* sql`SELECT command_id, status FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${reviewId} AND effect_type = 'provider-turn.start'
                AND status IN ('pending', 'running')`;
              assert.deepEqual(
                effects,
                held
                  ? []
                  : [{ command_id: "command:restart-resend:" + reviewRun.id, status: "pending" }],
              );
              assert.equal(restarted.runs[0]!.activeAttemptId, reviewRun.activeAttemptId);
              assert.equal(
                (yield* session).tasks[0]?.reviewGate?.reviewer?.attemptId,
                gate!.reviewer!.attemptId,
              );
              assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).subagents, 2);
            }
            if (scenario === "review resend crash") {
              // The resend reaches the provider start's running write, then the server exits before
              // the provider accepts it. The cut turn of the earlier delivery accepted nothing.
              const resent = yield* orchestrator.getThreadProjection(reviewId);
              const run = resent.runs[0]!;
              const attempt = resent.attempts.find(
                (candidate) => candidate.id === run.activeAttemptId,
              )!;
              const node = resent.nodes.find((candidate) => candidate.id === run.rootNodeId)!;
              const now = yield* DateTime.now;
              const resendCommandId = "command:restart-resend:" + reviewRun.id;
              yield* sql`UPDATE orchestration_v2_effect_outbox
                SET status = 'running', lease_owner = 'cut', attempt_count = attempt_count + 1
                WHERE command_id = ${resendCommandId} AND status = 'pending'`;
              yield* events.write({
                events: [
                  {
                    type: "run.updated",
                    id: EventId.make("resend-running"),
                    threadId: reviewId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, status: "running", startedAt: run.startedAt ?? now },
                  },
                  {
                    type: "run-attempt.updated",
                    id: EventId.make("resend-attempt-running"),
                    threadId: reviewId,
                    runId: run.id,
                    nodeId: attempt.rootNodeId,
                    occurredAt: now,
                    payload: { ...attempt, status: "running", startedAt: now },
                  },
                  {
                    type: "node.updated",
                    id: EventId.make("resend-node-running"),
                    threadId: reviewId,
                    runId: run.id,
                    nodeId: node.id,
                    occurredAt: now,
                    payload: { ...node, status: "running", startedAt: now },
                  },
                ],
              });
              yield* recovery.reconcile("startup");
              yield* execution.recover;
              assert.deepEqual(
                (yield* orchestrator.getThreadProjection(reviewId)).runs.map((r) => [
                  r.id,
                  r.status,
                  r.activeAttemptId,
                  r.outputSchema,
                ]),
                [[reviewRun.id, "starting", reviewRun.activeAttemptId, reviewRun.outputSchema]],
              );
              assert.deepEqual(
                yield* sql`SELECT status, attempt_count FROM orchestration_v2_effect_outbox
                  WHERE command_id = ${resendCommandId} AND (status = 'pending' OR attempt_count > 0)
                  ORDER BY status`,
                [
                  { status: "cancelled", attempt_count: 1 },
                  { status: "pending", attempt_count: 0 },
                ],
              );
            }
            if (held) {
              yield* control({ _tag: "resume", planVersion: 1 });
            } else {
              // The resend was already committed, but the provider has not received it.
              yield* control({ _tag: "takeControl", attempt: reviewerRef });
              yield* (yield* OrchestrationEffectWorkerV2).drain();
            }
            const task = (yield* session).tasks[0]!;
            assert.equal(task.reviewGate?.reviewer?.control, "user");
            assert.deepEqual(task.currentAttempt, finished.currentAttempt);
            assert.isFalse(
              yield* projection.reviewerAuthorized(reviewChild.thread, reviewRun, selected.driver),
            );
            assert.equal(
              (yield* orchestrator.getThreadProjection(reviewId)).runs[0]?.status,
              "queued",
            );
            yield* control({ _tag: "releaseControl", attempt: reviewerRef });
            yield* execution.recover;
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(reviewId)).runs.map((r) => [r.id, r.status]),
              [[reviewRun.id, "starting"]],
            );
            assert.isTrue(
              yield* projection.reviewerAuthorized(reviewChild.thread, reviewRun, selected.driver),
            );
            assert.lengthOf(
              yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${reviewId} AND effect_type = 'provider-turn.start'
                AND status IN ('pending', 'running')`,
              1,
            );
          }
          const submit = (json: string, reviewId: ThreadId = reviewChild.thread.id) =>
            server.callTool({ name: "t3_submit_output", arguments: { json } }).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                ...scope,
                thread: {
                  threadId: reviewId,
                  providerSessionId: "review",
                  providerInstanceId: selected.instanceId,
                  subagent: true,
                },
              }),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );
          assert.isTrue((yield* submit(JSON.stringify({ verdict: "approved" }))).isError);
          assert.isTrue(
            (yield* submit(
              JSON.stringify({
                verdict: "approved",
                summary: "Wrong commit",
                resultSha: expectedBaseSha,
              }),
            )).isError,
          );
          const submission = yield* submit(
            JSON.stringify({
              verdict: scenario === "review correction" ? "changes-requested" : "approved",
              summary:
                scenario === "review correction" ? "Fix the missing test." : "Checked the diff.",
              resultSha: result.resultSha,
            }),
          );
          assert.isNotTrue(submission.isError, JSON.stringify(submission));
          assert.isTrue(
            (yield* submit(
              JSON.stringify({
                verdict: "changes-requested",
                summary: "Duplicate",
                resultSha: result.resultSha,
              }),
            )).isError,
          );
          yield* execution.recover;
          assert.isNull((yield* session).tasks[0]!.acceptedResult);
          const finishReview = Effect.fn("Story.finishReview")(function* (reviewId: ThreadId) {
            const submitted = (yield* orchestrator.getThreadProjection(reviewId)).runs[0]!;
            yield* events.write({
              events: [
                {
                  type: "provider-turn.updated",
                  id: EventId.make("review-turn-" + reviewId),
                  threadId: reviewId,
                  occurredAt: submitted.requestedAt,
                  payload: {
                    id: ProviderTurnId.make("review-turn-" + reviewId),
                    providerThreadId: submitted.providerThreadId!,
                    nodeId: submitted.rootNodeId!,
                    runAttemptId: submitted.activeAttemptId,
                    nativeTurnRef: null,
                    ordinal:
                      scenario === "review restart" ||
                      scenario === "review resend crash" ||
                      scenario === "review control"
                        ? 2
                        : 1,
                    status: "completed",
                    startedAt: submitted.requestedAt,
                    completedAt: submitted.requestedAt,
                    model: scenario === "review execution drift" ? model : selected.model,
                  },
                },
                {
                  type: "run.updated",
                  id: EventId.make("review-done-" + reviewId),
                  threadId: reviewId,
                  runId: submitted.id,
                  occurredAt: submitted.requestedAt,
                  payload: {
                    ...submitted,
                    status: "completed",
                    completedAt: submitted.requestedAt,
                  },
                },
              ],
            });
            yield* execution.observe(reviewId)!;
          });
          yield* finishReview(reviewId);
          const settled = (yield* session).tasks[0]!;
          if (scenario === "review correction") {
            assert.equal(settled.review?.verdict, "changes-requested");
            const sessions = yield* ProviderSessionManagerV2;
            assert.isTrue(yield* sessions.isLive(sessionId));
            const correct = Effect.fn("Story.correct")(function* (
              attempt: typeof ref,
              notes?: string,
              by: "lead" | "user" = "lead",
            ) {
              const command = {
                ...approval,
                commandId: CommandId.make("correct-" + attempt.attemptId),
                expectedRevision: (yield* session).revision,
                action: { _tag: "retry", attempt, ...(notes && { notes }) },
              } as const;
              if (by === "lead") yield* leadAction(command);
              else yield* humanAction(command);
              const next = yield* readAttempt(0);
              assert.isNotNull(next.childThreadId, JSON.stringify(next));
              const replacement = yield* preparedChild(next.childThreadId!);
              yield* execution.recover;
              return replacement;
            });
            const replacement = yield* correct(ref, "Cover both cases.");
            const successor = yield* readAttempt(0);
            assert.equal(successor.actualBaseSha, result.resultSha);
            assert.equal(successor.baseSha, expectedBaseSha);
            const initialTree = replacement.thread.worktreePath!;
            assert.notEqual(initialTree, cwd);
            assert.equal(yield* head(initialTree), result.resultSha);
            assert.include(replacement.messages[0]!.text, request.task);
            assert.include(replacement.messages[0]!.text, "Fix the missing test.");
            assert.include(replacement.messages[0]!.text, "Cover both cases.");
            assert.equal((yield* store.getAttempt(owner, ref))?.supersededBy, successor.attemptId);
            assert.isFalse(yield* sessions.isLive(sessionId));
            const receipts = yield* CommandReceiptStoreV2;
            const stopped = yield* receipts.getByCommandId(
              CommandId.make("teamlead-supersede:" + ref.attemptId),
            );
            assert.equal(Option.getOrThrow(stopped).commandType, "thread.stop");
            assert.equal(yield* head(cwd), result.resultSha);
            assert.equal(
              (yield* run("-C", cwd, "branch", "--show-current")).stdout.trim(),
              child.thread.branch,
            );
            assert.equal(
              (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.status,
              "completed",
            );
            const crashed = replacement.runs[0]!;
            yield* events.write({
              events: [
                {
                  type: "run.updated",
                  threadId: crashed.threadId,
                  runId: crashed.id,
                  id: EventId.make("correction-crash"),
                  occurredAt: crashed.requestedAt,
                  payload: { ...crashed, status: "failed", completedAt: crashed.requestedAt },
                },
              ],
            });
            yield* execution.observe(crashed.threadId)!;
            assert.equal((yield* session).tasks[0]?.failureCount, 1);
            const failedRef = { ...ref, attemptId: successor.attemptId };
            const resumed = yield* correct(failedRef);
            const retried = yield* readAttempt(0);
            const worktree = resumed.thread.worktreePath!;
            assert.equal(yield* head(worktree), result.resultSha);
            const context = (yield* session).tasks[0]!.currentAttempt!.correction!;
            assert.deepEqual(context.from, failedRef);
            assert.equal(context.by, "lead");
            assert.equal(context.branch, child.thread.branch);
            assert.equal(context.findings, "Fix the missing test.");
            assert.equal(context.notes, "Cover both cases.");
            assert.include(resumed.messages[0]!.text, "Fix the missing test.");
            assert.include(resumed.messages[0]!.text, "Cover both cases.");
            assert.include(resumed.messages[0]!.text, "Retry of attempt " + successor.attemptId);
            assert.equal(
              (yield* store.getAttempt(owner, failedRef))?.supersededBy,
              retried.attemptId,
            );
            assert.equal((yield* session).tasks[0]?.reviewGate?.status, "pending");
            yield* run("-C", worktree, "commit", "--allow-empty", "-m", "correction");
            yield* run("-C", worktree, "merge-base", "--is-ancestor", result.resultSha, "HEAD");
            const corrected = resumed.runs[0]!;
            yield* events.write({
              events: [
                {
                  type: "run.updated",
                  threadId: corrected.threadId,
                  runId: corrected.id,
                  id: EventId.make("corrected"),
                  occurredAt: corrected.requestedAt,
                  payload: {
                    ...corrected,
                    status: "completed",
                    completedAt: corrected.requestedAt,
                  },
                },
              ],
            });
            yield* execution.observe(corrected.threadId)!;
            const correctedRef = { ...ref, attemptId: retried.attemptId };
            const fresh = (yield* session).tasks[0]!.reviewGate!.reviewer!;
            assert.notEqual(fresh.attemptId, gate!.reviewer!.attemptId);
            const reviewerId = fresh.child!.threadId;
            yield* preparedChild(reviewerId);
            assert.isNotTrue(
              (yield* submit(
                JSON.stringify({
                  verdict: "changes-requested",
                  summary: "One more case.",
                  resultSha: yield* head(worktree),
                }),
                reviewerId,
              )).isError,
            );
            yield* finishReview(reviewerId);
            const second = yield* correct(correctedRef, "Add an edge case.", "user");
            assert.include(second.messages[0]!.text, "Cover both cases.");
            assert.include(second.messages[0]!.text, ref.attemptId + " · Fix the missing test.");
            assert.lengthOf(second.messages[0]!.text.match(/Fix the missing test\./g) ?? [], 1);
            assert.include(second.messages[0]!.text, "One more case.");
            return;
          }
          if (scenario === "review execution drift") {
            assert.equal(settled.reviewGate?.status, "blocked");
            assert.equal(settled.reviewGate?.reasonCode, "provider");
            assert.equal(settled.reviewGate?.independence, "same-model");
            assert.isNull(settled.acceptedResult);
            return;
          }
          assert.deepEqual(settled.acceptedResult, result, JSON.stringify(settled));
          assert.equal(settled.reviewGate?.independence, minimum);
          if (scenario === "review same-provider") {
            const next = decodePlan({ ...plan, version: 3, limits });
            yield* execution.command(
              {
                ...approval,
                commandId: CommandId.make("propose-after-review"),
                expectedRevision: (yield* session).revision,
                action: { _tag: "propose", plan: next },
              },
              actor,
            );
            yield* control({ ...approval.action, planVersion: 3 });
            assert.deepEqual((yield* session).tasks[0], settled);
          }
          assert.equal(settled.review?.reviewerDelegationId, gate!.reviewer!.delegationId);
          assert.isFalse(
            yield* projection.reviewerAuthorized(reviewChild.thread, reviewRun, selected.driver),
          );
          yield* execution.recover;
          assert.deepEqual((yield* session).tasks[0], settled);
          if (scenario === "cross-provider") {
            yield* fs.rename(cwd, cwd + "-landed");
            yield* execution.reconcile(owner);
            assert.deepEqual((yield* session).tasks[0], settled);
            yield* fs.rename(cwd + "-landed", cwd);
          }
          yield* fs.writeFileString(cwd + "/untracked.txt", "new unreviewed changes");
          yield* execution.recover;
          assert.deepEqual((yield* session).tasks[0], settled);
          yield* execution.reconcile(owner);
          const dirty = (yield* session).tasks[0]!;
          assert.isNull(dirty.acceptedResult);
          assert.isNull(dirty.review);
          assert.equal(dirty.reviewGate?.status, "blocked");
          assert.equal(dirty.rejectionCount, 1);
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).subagents, 2);
          return;
        }
        const reviewed = yield* review();
        assert.isNull((yield* session).tasks[0]!.acceptedResult);
        if (scenario === "landing") {
          yield* execution.command(reviewed, actor);
          const result = reviewed.action.result;
          const target = {
            result,
            operation: "cherry-pick",
            repositoryId: "local:" + workspaceRoot + "/.git",
            destinationRef: "refs/heads/main",
            destinationTipSha: expectedBaseSha,
          } as const;
          const command = Effect.fn("Story.landing")(function* (
            _tag: "checkLanding" | "authorizeLanding" | "revokeLanding",
            destination: TeamleadLandingTarget = target,
          ) {
            const expectedRevision = (yield* session).revision;
            return {
              ...approval,
              expectedRevision,
              commandId: CommandId.make("landing-" + expectedRevision),
              action: { _tag, target: destination },
            };
          });
          const human = rpc("administrative-bootstrap");
          yield* execution.command(
            {
              ...approval,
              commandId: CommandId.make("propose-v2"),
              expectedRevision: (yield* session).revision,
              action: { _tag: "propose", plan: { ...plan, version: 2 } },
            },
            actor,
          );
          yield* human({
            ...approval,
            commandId: CommandId.make("approve-v2"),
            expectedRevision: (yield* session).revision,
            action: { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: expectedBaseSha },
          });
          assert.equal((yield* session).planVersion, 2);
          assert.deepEqual((yield* session).tasks[0]?.acceptedResult, result);
          yield* human(yield* command("checkLanding"));
          assert.equal((yield* session).tasks[0]?.landingCheck?.status, "ready");
          const check = execution.landing.verify(owner, target);
          yield* run("-C", cwd, "config", "status.showUntrackedFiles", "no");
          yield* fs.writeFileString(`${cwd}/unreviewed`, "local work");
          yield* human(yield* command("checkLanding"));
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "stale");
          yield* run("-C", cwd, "add", "unreviewed");
          yield* human(yield* command("checkLanding"));
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "stale");
          yield* run("-C", cwd, "rm", "-f", "unreviewed");
          yield* run("-C", cwd, "config", "--unset", "status.showUntrackedFiles");
          yield* human(yield* command("checkLanding"));
          yield* run("-C", cwd, "switch", "-c", "other");
          yield* human(yield* command("authorizeLanding")).pipe(Effect.flip);
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "stale");
          yield* run("-C", cwd, "switch", "--detach");
          yield* human(yield* command("checkLanding"));
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "stale");
          yield* run("-C", cwd, "switch", child.thread.branch!);
          const call = (name: string, args: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );
          const { scope: _, ...requestInput } = yield* command("checkLanding");
          assert.isNotTrue((yield* call("teamlead_action", requestInput)).isError);
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "ready");
          yield* check.pipe(Effect.flip);
          const sign = yield* command("authorizeLanding");
          assert.equal((yield* execution.command(sign, actor).pipe(Effect.flip)).code, "forbidden");
          assert.equal((yield* rpc("mcp-client")(sign).pipe(Effect.flip)).code, "forbidden");
          yield* human(sign);
          const authorized = (yield* session).tasks[0]!;
          assert.deepEqual(authorized.landingAuthorization, target);
          yield* execution.command(
            {
              ...approval,
              commandId: CommandId.make("propose-after-authorization"),
              expectedRevision: (yield* session).revision,
              action: { _tag: "propose", plan: { ...plan, version: 3 } },
            },
            actor,
          );
          yield* human({
            ...approval,
            commandId: CommandId.make("approve-v3"),
            expectedRevision: (yield* session).revision,
            action: { ...approval.action, planVersion: 3 },
          });
          assert.deepEqual((yield* session).tasks[0], authorized);
          yield* execution.command(yield* command("checkLanding"), actor);
          const signed = yield* session;
          assert.isNotTrue((yield* call("teamlead_check_landing", { target })).isError);
          yield* check;
          yield* execution.landing
            .verify(owner, { ...target, operation: "merge" })
            .pipe(Effect.flip);
          yield* failReads;
          yield* check.pipe(Effect.flip);
          yield* restore;
          assert.deepEqual(yield* session, signed);
          yield* human(yield* command("revokeLanding"));
          yield* human(sign);
          yield* check.pipe(Effect.flip);
          yield* human(yield* command("authorizeLanding"));
          yield* run("update-ref", "refs/heads/main", proposed);
          yield* check.pipe(Effect.flip);
          yield* run("update-ref", "refs/heads/main", expectedBaseSha);
          yield* check.pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "stale");

          yield* run("remote", "add", "origin", workspaceRoot);
          const push = {
            ...target,
            operation: "push",
            repositoryId: "file:" + workspaceRoot,
          } as const;
          const guard = execution.landing.push();
          assert.isUndefined(yield* guard(workspaceRoot, "origin", push.destinationRef));
          yield* guard(cwd, "origin", push.destinationRef).pipe(Effect.flip);
          yield* human(yield* command("checkLanding", push));
          yield* human(yield* command("authorizeLanding", push));
          assert.include(yield* guard(cwd, "origin", push.destinationRef), {
            sha: result.resultSha,
            tip: expectedBaseSha,
            url: workspaceRoot,
          });
          yield* guard(cwd, "origin", "refs/heads/other").pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          // A clone can have the same origin, branch, HEAD and destination tip as the worker.
          yield* human(yield* command("checkLanding", push));
          yield* human(yield* command("authorizeLanding", push));
          const copy = yield* fs.makeTempDirectoryScoped({ prefix: "t3-copy-" });
          yield* run("clone", "--local", "--branch", child.thread.branch!, workspaceRoot, copy);
          yield* fs.rename(gitFile, `${copy}/original`);
          yield* fs.rename(`${copy}/.git`, gitFile);
          yield* guard(cwd, "origin", push.destinationRef).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* fs.rename(gitFile, `${copy}/.git`);
          yield* fs.rename(`${copy}/original`, gitFile);
          const otherTip = (yield* run(
            "commit-tree",
            "HEAD^{tree}",
            "-m",
            "unrelated",
          )).stdout.trim();
          yield* run("update-ref", "refs/heads/diverged", otherTip);
          const diverged = {
            ...push,
            destinationRef: "refs/heads/diverged",
            destinationTipSha: otherTip,
          };
          yield* human(yield* command("checkLanding", diverged));
          assert.include((yield* session).tasks[0]!.landingCheck?.reason ?? "", "fast-forward");
          const bare = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-first-push-" }),
          );
          yield* run("init", "--bare", bare);
          yield* run("--git-dir=" + bare, "fetch", workspaceRoot, "main:refs/heads/main");
          yield* run("remote", "set-url", "origin", bare);
          const firstPush = {
            ...push,
            repositoryId: "file:" + bare,
            destinationRef: "refs/heads/" + child.thread.branch,
            destinationTipSha: null,
          };
          const publish = git.pushCurrentBranch(cwd, null, { remoteName: "origin" });
          const guarded = publish.pipe(Effect.provideService(beforePush, guard));
          yield* guarded.pipe(Effect.flip);
          const approveFirst = Effect.gen(function* () {
            yield* human(yield* command("checkLanding", firstPush));
            yield* human(yield* command("authorizeLanding", firstPush));
          });
          yield* approveFirst;
          yield* execution.landing.verify(owner, firstPush);
          assert.deepEqual((yield* session).tasks[0]!.landingAuthorization, firstPush);
          const claim = guard(cwd, "origin", firstPush.destinationRef).pipe(Effect.result);
          const claims = yield* Effect.all([claim, claim], { concurrency: 2 });
          assert.lengthOf(claims.filter(Result.isSuccess), 1);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* approveFirst;
          const race = run(
            "--git-dir=" + bare,
            "update-ref",
            firstPush.destinationRef,
            expectedBaseSha,
          );
          yield* publish.pipe(
            Effect.provideService(beforePush, (...args) =>
              guard(...args).pipe(Effect.tap(() => race.pipe(Effect.orDie))),
            ),
            Effect.flip,
          );
          const published = run("--git-dir=" + bare, "rev-parse", firstPush.destinationRef).pipe(
            Effect.map((r) => r.stdout.trim()),
          );
          assert.equal(yield* published, expectedBaseSha);
          yield* guarded.pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* run("--git-dir=" + bare, "update-ref", "-d", firstPush.destinationRef);
          yield* approveFirst;
          const sameHead = run(
            "--git-dir=" + bare,
            "fetch",
            workspaceRoot,
            firstPush.destinationRef + ":" + firstPush.destinationRef,
          );
          yield* publish.pipe(
            Effect.provideService(beforePush, (...args) =>
              guard(...args).pipe(Effect.tap(() => sameHead.pipe(Effect.orDie))),
            ),
            Effect.flip,
          );
          assert.equal(yield* published, result.resultSha);
          yield* guarded.pipe(Effect.flip);
          yield* run("--git-dir=" + bare, "update-ref", "-d", firstPush.destinationRef);
          yield* approveFirst;
          yield* git
            .pushCurrentBranch(cwd, null, { expectedBranch: child.thread.branch! })
            .pipe(Effect.provideService(beforePush, guard));
          assert.equal(yield* published, result.resultSha);
          yield* run("--git-dir=" + bare, "update-ref", "-d", firstPush.destinationRef);
          yield* guarded.pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* run("remote", "set-url", "origin", workspaceRoot);
          const forge = {
            projectId,
            host: "github.com",
            repository: "acme/app",
            number: 42,
            unattended: false,
            read: Effect.succeed({
              headBranch: child.thread.branch!,
              headRepositoryNameWithOwner: "acme/app",
              headSha: result.resultSha,
              baseBranch: "main",
            }),
          };
          const merge = execution.landing.merge();
          assert.isUndefined(
            yield* merge({
              ...forge,
              read: Effect.succeed({
                headBranch: "ordinary",
                headSha: proposed,
                baseBranch: "main",
              }),
            }),
          );

          const destination = {
            ...target,
            operation: "merge",
            repositoryId: "github.com/acme/app",
          } as const;
          let onLookup = Effect.void;
          let pushRepository = "acme/app";
          let fetchRepository = "acme/app";
          let alias = false;
          let ancestryUnavailable = false;
          let leadUnavailable = false;
          let sshHost = "github.com";
          const ssh = Layer.succeed(ProcessRunner.ProcessRunner, {
            run: () =>
              Effect.succeed({
                stdout: "hostname " + sshHost + "\n",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(sshHost ? 0 : 1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              }),
          });
          const fakeGit = Layer.merge(
            ssh,
            Layer.succeed(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                (ancestryUnavailable && input.operation === "TeamleadLanding.ancestry") ||
                (leadUnavailable && input.cwd === workspaceRoot && input.args[0] === "rev-parse")
                  ? git.execute({
                      ...input,
                      args: ["rev-parse", "--verify", "refs/heads/unavailable"],
                    })
                  : input.args[0] === "remote"
                    ? git.execute(input).pipe(
                        Effect.map((r) => ({
                          ...r,
                          stdout: alias
                            ? "git@github.com-personal:acme/app.git"
                            : input.args.includes("--push")
                              ? "https://github.com/" + pushRepository + ".git"
                              : "https://github.com/" + fetchRepository + ".git",
                        })),
                      )
                    : input.args[0] === "ls-remote"
                      ? git
                          .execute({
                            ...input,
                            args: ["ls-remote", "--exit-code", "--refs", bare, input.args.at(-1)!],
                          })
                          .pipe(Effect.tap(() => onLookup))
                      : git.execute(input),
            }),
          );
          const fake = yield* TeamleadExecution.pipe(
            Effect.provide(
              Layer.fresh(executionLayer).pipe(
                Layer.provide(
                  Layer.succeed(WorkerRuntime, {
                    ...service.workers,
                    environmentId: owner.environmentId,
                  }),
                ),
                Layer.provide(fakeGit),
              ),
            ),
          );
          const fakeHuman = { kind: "user", id: "session" } as const;
          const remotePush = { ...push, repositoryId: destination.repositoryId };
          yield* fake.command(yield* command("checkLanding", remotePush), actor);
          yield* fake.command(yield* command("authorizeLanding", remotePush), fakeHuman);
          leadUnavailable = true;
          const unreadable = yield* fake.landing.verify(owner, remotePush).pipe(Effect.flip);
          assert.include(unreadable.message, "lead checkout");
          leadUnavailable = false;
          ancestryUnavailable = true;
          const unavailable = yield* fake.landing.verify(owner, remotePush).pipe(Effect.flip);
          assert.include(unavailable.message, "Fetch the destination");
          assert.deepEqual((yield* session).tasks[0]!.landingAuthorization, remotePush);
          ancestryUnavailable = false;
          const pushGuard = fake.landing.push();
          // A guard claim without a completed push must not change the PR source.
          yield* pushGuard(cwd, "origin", remotePush.destinationRef);
          const signMerge = Effect.gen(function* () {
            yield* fake.command(yield* command("checkLanding", destination), actor);
            yield* fake.command(yield* command("authorizeLanding", destination), fakeHuman);
          });
          yield* signMerge;
          const enforce = fake.landing.merge();
          assert.equal(yield* enforce(forge), result.resultSha);
          let headBranch = child.thread.branch!;
          let headSha = proposed;
          let baseBranch = "main";
          let headRepositoryNameWithOwner: string | null = "acme/app";
          const writes: number[] = [];
          const date = "2026-07-01T00:00:00Z";
          const { service: prs } = yield* makePullRequestServiceHarness({
            projects: [
              {
                id: projectId,
                title: "Teamlead",
                workspaceRoot,
                repositoryIdentity: {
                  canonicalKey: destination.repositoryId,
                  locator: {
                    source: "git-remote",
                    remoteName: "origin",
                    remoteUrl: "https://github.com/acme/app.git",
                  },
                  provider: SourceControlProviderKind.make("github"),
                  displayName: "acme/app",
                },
                defaultModelSelection: null,
                scripts: [],
                createdAt: date,
                updatedAt: date,
              },
            ],
            providers: [
              fakePullRequestProvider("github", {
                getChangeRequest: ({ number }) =>
                  Effect.succeed({
                    number,
                    title: "Work",
                    body: "",
                    url: "https://github.com/acme/app/pull/" + number,
                    author: null,
                    headBranch,
                    headSha,
                    headRepositoryNameWithOwner,
                    baseBranch,
                    state: "open",
                    isDraft: false,
                    mergeability: "mergeable",
                    additions: 1,
                    deletions: 0,
                    createdAt: date,
                    updatedAt: date,
                    reviewRequestLogins: [],
                    labels: [],
                    changedFiles: 1,
                    mergedAt: null,
                    closedAt: null,
                    reviewers: [],
                    checks: [],
                    mergeCapabilities: { merge: true, squash: true, rebase: true },
                    viewerPermissions: {
                      actions: ["merge"],
                      comment: true,
                      resolve: true,
                      verdicts: [],
                      requestReviewers: true,
                    },
                  }),
                runAction: ({ number }) =>
                  Effect.sync(() => {
                    writes.push(number);
                  }),
              }),
            ],
          });
          yield* run("remote", "set-url", "--push", "origin", "https://github.com/acme/app.git");
          const prServer = yield* McpServer.McpServer.pipe(
            Effect.provide(
              McpHttpServer.layerPullRequestsToolkit.pipe(
                Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
                Layer.provide([
                  GitManager.layer,
                  WorkspaceFolders.layer,
                  PullRequestReviewGuideService.layer.pipe(
                    Layer.provide(PullRequestReviewGuides.layer),
                  ),
                ]),
                Layer.provide([Layer.succeed(PullRequestService.PullRequestService, prs), fakeGit]),
              ),
              { local: true },
            ),
          );
          const leadMerge = (number: number) =>
            prServer
              .callTool({
                name: "pull_request_merge",
                arguments: { repository: "acme/app", number, expectedHeadSha: headSha },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, {
                  ...scope,
                  capabilities: new Set(["orchestration", "pull-requests"] as const),
                }),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );
          const wsMerge = (number: number) =>
            TeamleadRpc.pullRequestsRunAction(fake, prs, {
              projectId,
              number,
              repository: "acme/app",
              action: "merge",
            });
          const workflow = yield* WorkflowForge.WorkflowForge.pipe(
            Effect.provide(
              WorkflowForge.layer.pipe(
                Layer.provide([
                  Layer.succeed(Landing.TeamleadLanding, fake.landing),
                  Layer.succeed(PullRequestService.PullRequestService, prs),
                  IssueService.layer.pipe(
                    Layer.provide([
                      IssueTrackerBindings.layer,
                      Layer.succeed(
                        IssueTrackerRegistry.IssueTrackerRegistry,
                        IssueTrackerRegistry.fromTrackers([]),
                      ),
                    ]),
                  ),
                  Layer.succeed(ProjectService.ProjectService, projects),
                ]),
              ),
            ),
          );
          const workflowMerge = (number: number) =>
            workflow.pullRequests.act(
              { projectId, host: "github.com", repository: "acme/app", number },
              "merge",
            );
          headSha = result.resultSha;
          pushRepository = "other/project";
          yield* fake.command(yield* command("checkLanding", destination), actor);
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "stale");
          pushRepository = "acme/app";
          yield* signMerge;
          pushRepository = "other/project";
          fetchRepository = pushRepository;
          yield* wsMerge(42).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          pushRepository = "acme/app";
          fetchRepository = pushRepository;
          yield* signMerge;
          headBranch = "other-branch";
          yield* wsMerge(42).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          headBranch = child.thread.branch!;
          yield* signMerge;
          const followUp = (status: "running" | "failed" | "completed") => {
            const ordinal = status === "completed" ? 3 : 2;
            const runId = RunId.make("follow-up-" + ordinal);
            return events.write({
              events: [
                {
                  type: status === "failed" ? "run.updated" : "run.created",
                  threadId: childThreadId,
                  runId,
                  id: EventId.make("worker-" + status),
                  occurredAt: first.requestedAt,
                  payload: {
                    ...first,
                    id: runId,
                    ordinal,
                    delegatedTaskId: worker.delegationId,
                    status,
                    completedAt: status === "running" ? null : first.requestedAt,
                  },
                },
              ],
            });
          };
          onLookup = followUp("running").pipe(Effect.orDie, Effect.asVoid);
          yield* wsMerge(42).pipe(Effect.flip);
          assert.deepEqual(writes, []);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* followUp("failed");
          yield* human(yield* command("checkLanding"));
          assert.equal((yield* session).tasks[0]!.landingCheck?.status, "stale");
          yield* followUp("completed");
          onLookup = human(yield* command("checkLanding")).pipe(Effect.orDie, Effect.asVoid);
          const competing = {
            ...(yield* command("checkLanding", destination)),
            commandId: CommandId.make("competing-check"),
          };
          assert.equal(
            (yield* fake.command(competing, actor).pipe(Effect.flip)).code,
            "stale-revision",
          );
          assert.deepEqual((yield* session).tasks[0]!.landingCheck?.target, target);
          onLookup = Effect.void;
          yield* signMerge;
          const workflowResult = yield* workflowMerge(49).pipe(Effect.result);
          alias = true;
          yield* human(yield* command("revokeLanding", destination));
          const aliasLead = yield* leadMerge(47);
          const aliasWs = yield* wsMerge(48).pipe(Effect.result);
          assert.deepEqual(writes, [], "workflow or SSH alias bypass");
          assert.isTrue(Result.isFailure(workflowResult));
          assert.isTrue(aliasLead.isError);
          assert.include(JSON.stringify(aliasLead), "No human landing authorization");
          assert.isTrue(Result.isFailure(aliasWs));
          yield* signMerge;
          sshHost = "";
          yield* wsMerge(42).pipe(Effect.flip);
          sshHost = "github.com-personal";
          yield* wsMerge(42).pipe(Effect.flip);
          sshHost = "github.com\nhostname gitlab.com";
          yield* wsMerge(42).pipe(Effect.flip);
          sshHost = "github.com";
          yield* wsMerge(42);
          const authorizedAlias = yield* leadMerge(47);
          assert.isNotTrue(authorizedAlias.isError, JSON.stringify(authorizedAlias));
          assert.deepEqual(writes.splice(0), [42, 47]);
          alias = false;
          headSha = proposed;
          pushRepository = "fork/app";
          yield* wsMerge(42).pipe(Effect.flip);
          pushRepository = "acme/app";
          const leadDrift = yield* leadMerge(42);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* signMerge;
          const wsDrift = yield* wsMerge(42).pipe(Effect.result);
          assert.deepEqual(writes, [], "changed heads reached the forge");
          assert.isTrue(leadDrift.isError, JSON.stringify(leadDrift));
          assert.isTrue(Result.isFailure(wsDrift));
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          headSha = result.resultSha;
          yield* signMerge;
          yield* enforce({ ...forge, unattended: true }).pipe(Effect.flip);
          yield* enforce({
            ...forge,
            unattended: true,
            read: Effect.succeed({
              headBranch: "top",
              layerSource: () => Effect.succeed("acme/app"),
              baseBranch: "main",
              headSha: proposed,
              layers: [
                {
                  number: 41,
                  state: "open" as const,
                  headBranch: child.thread.branch!,
                  headSha: result.resultSha,
                },
              ],
            }),
          }).pipe(Effect.flip);
          const linkToLead = (number: number) =>
            orchestrator.dispatch({
              type: "thread.pull-request.link",
              commandId: CommandId.make("lead-pr-" + number),
              threadId,
              host: "github.com",
              repository: "acme/app",
              number,
              url: "https://github.com/acme/app/pull/" + number,
              source: "agent",
            });
          yield* linkToLead(42);
          headRepositoryNameWithOwner = null;
          yield* wsMerge(42).pipe(Effect.flip);
          assert.deepEqual((yield* session).tasks[0]!.landingAuthorization, destination);
          headRepositoryNameWithOwner = "acme/app";
          baseBranch = "other";
          yield* wsMerge(42).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* signMerge;
          assert.isTrue((yield* leadMerge(42)).isError);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          assert.deepEqual(writes, []);
          baseBranch = "main";
          const privatePr = yield* prServer
            .callTool({
              name: "pull_request_create",
              arguments: {
                title: "Private",
                body: "Body",
                head: child.thread.branch!,
                private: true,
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                ...scope,
                capabilities: new Set(["orchestration", "pull-requests"] as const),
              }),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );
          assert.isTrue(privatePr.isError);
          assert.include(JSON.stringify(privatePr), "companion repository");
          yield* linkToLead(43);
          headRepositoryNameWithOwner = "fork/app";
          headBranch = "different-fork-branch";
          const forkLead = yield* leadMerge(43);
          const forkWs = yield* wsMerge(43).pipe(Effect.result);
          assert.deepEqual(writes, [], "fork reached the forge");
          assert.isTrue(forkLead.isError);
          assert.include(JSON.stringify(forkLead), "fork PR");
          assert.isTrue(Result.isFailure(forkWs));
          headBranch = child.thread.branch!;
          yield* wsMerge(43).pipe(Effect.flip);
          headSha = expectedBaseSha;
          assert.isNotTrue((yield* leadMerge(43)).isError);
          yield* wsMerge(43);
          headRepositoryNameWithOwner = "acme/app";
          yield* linkToLead(44);
          headBranch = "ordinary";
          yield* workflowMerge(44);
          yield* wsMerge(44);
          assert.isNotTrue((yield* leadMerge(44)).isError);
          assert.deepEqual(writes, [43, 43, 44, 44, 44]);
          headSha = result.resultSha;
          yield* wsMerge(44).pipe(Effect.flip);
          headBranch = child.thread.branch!;
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* signMerge;
          yield* wsMerge(42);
          assert.deepEqual(writes, [43, 43, 44, 44, 44, 42]);
          // Git drops the destination remote's prefix when publishing this local branch.
          const local = "origin/feature";
          yield* run("-C", cwd, "switch", "-c", local);
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("rename-worker"),
            threadId: childThreadId,
            branch: local,
            worktreePath: cwd,
          });
          yield* run("remote", "set-url", "origin", bare);
          yield* run("remote", "set-url", "--push", "origin", bare);
          const renamed = {
            ...remotePush,
            destinationRef: "refs/heads/feature",
            destinationTipSha: null,
          };
          yield* fake.command(yield* command("checkLanding", renamed), actor);
          yield* fake.command(yield* command("authorizeLanding", renamed), fakeHuman);
          yield* publish.pipe(
            Effect.provideService(beforePush, (...args) =>
              pushGuard(...args).pipe(Effect.map((pin) => pin && { ...pin, url: bare })),
            ),
          );
          assert.equal(
            (yield* run("--git-dir=" + bare, "rev-parse", renamed.destinationRef)).stdout.trim(),
            result.resultSha,
          );
          yield* signMerge;
          headBranch = "feature";
          yield* wsMerge(46);
          assert.equal(writes.at(-1), 46);
          headBranch = local;
          yield* wsMerge(47).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          assert.include((yield* session).tasks[0]!.landingCheck?.reason ?? "", "branch feature");
          yield* signMerge;
          headBranch = "feature";
          headSha = proposed;
          yield* wsMerge(48).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          assert.equal(
            writes.at(-1),
            46,
            "Only the published branch at the accepted SHA can merge.",
          );
          headSha = result.resultSha;
          yield* signMerge;
          const revoke = yield* command("revokeLanding", destination);
          onLookup = human(revoke).pipe(Effect.orDie, Effect.asVoid);
          yield* wsMerge(46).pipe(Effect.flip);
          onLookup = Effect.void;
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* fake.command(yield* command("authorizeLanding", destination), fakeHuman);
          onLookup = run("-C", cwd, "commit", "--allow-empty", "-m", "drift").pipe(
            Effect.orDie,
            Effect.asVoid,
          );
          yield* wsMerge(46).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          onLookup = Effect.die("A moved worker must fail before the network lookup");
          yield* fake.command(yield* command("checkLanding", destination), actor);
          assert.equal((yield* session).tasks[0]!.landingCheck?.reason, "Worker commit changed.");
          onLookup = Effect.void;
          const completed = yield* readAttempt(0);
          yield* store.recordAttempt(owner, (yield* session).revision, {
            ...completed,
            resultSha: expectedBaseSha,
          });
          headSha = expectedBaseSha;
          headBranch = "ordinary";
          yield* wsMerge(44);
          yield* store.recordAttempt(owner, (yield* session).revision, completed);
          assert.isNull((yield* session).tasks[0]!.review);
          yield* fake.command(yield* command("checkLanding", destination), actor).pipe(Effect.flip);
          headSha = result.resultSha;
          headBranch = "feature";
          yield* wsMerge(45).pipe(Effect.flip);
          assert.notEqual(
            writes.at(-1),
            45,
            "The earlier plan's current attempt still protects its branch.",
          );
          return;
        }
        // Simulate shutdown after the acceptance commit and before scheduling the dependent.
        const beforeFailure = yield* session;
        yield* failReads;
        yield* execution.command(reviewed, actor).pipe(Effect.flip);
        assert.deepEqual(yield* session, beforeFailure);
        yield* restore;
        yield* store.commitCommand(reviewed, actor);
        const committed = yield* session;
        yield* failReads;
        yield* execution.recover;
        assert.deepEqual(yield* session, committed);
        yield* restore;
        yield* run("-C", cwd, "commit", "--allow-empty", "-m", "moved while offline");
        assert.deepEqual(yield* execution.status(owner), committed);
        assert.deepEqual(yield* session, committed);
        yield* TeamleadExecution.pipe(
          Effect.flatMap((runtime) => runtime.recover),
          Effect.provide(
            Layer.fresh(executionLayer).pipe(
              Layer.provide(
                Layer.succeed(WorkerRuntime, {
                  ...service.workers,
                  environmentId: owner.environmentId,
                }),
              ),
            ),
          ),
        );
        const after = yield* session;
        assert.isNull(after.tasks[0]!.acceptedResult);
        assert.isNull(after.tasks[0]!.review);
        assert.isNull(after.tasks[1]!.currentAttempt);
        const accept = yield* review();
        const accepted = yield* execution.command(accept, actor);
        assert.deepEqual(yield* execution.command(accept, actor), accepted);
        yield* execution.recover;
        const next = yield* readAttempt(1);
        const dependent = yield* preparedChild(next.child!.threadId);
        assert.equal(yield* head(dependent.thread.worktreePath!), expectedBaseSha);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).subagents, 2);
        yield* fs.rename(gitFile, gitFile + ".missing");
        yield* execution.reconcile(owner);
        yield* fs.rename(gitFile + ".missing", gitFile);
        assert.isNull((yield* session).tasks[0]!.acceptedResult);
        assert.isNull((yield* session).tasks[0]!.review);
        return;
      }
      if (sibling) {
        if (sibling.childThreadId === null) return assert.fail("Missing sibling worker");
        const other = yield* preparedChild(sibling.childThreadId);
        assert.equal(other.runs[0]?.status, "starting");
        const otherCwd = other.thread.worktreePath;
        if (otherCwd === null) return assert.fail("Missing sibling worktree");
        assert.notEqual(otherCwd, cwd);
        assert.notEqual(otherCwd, workspaceRoot);
        assert.equal(yield* head(otherCwd), expectedBaseSha);
        yield* run("-C", otherCwd, "commit", "--allow-empty", "-m", "worker result");
        const resultSha = yield* head(otherCwd);
        const events = yield* EventSinkV2;
        const ready = yield* Deferred.make<void>();
        const observedEvent = yield* Deferred.make<void>();
        const waiting = yield* Deferred.make<void>();
        yield* Layer.build(TeamleadExecutionWorker.layer).pipe(
          Effect.provideService(ServerRuntimeStartup, startup),
          Effect.provideService(TeamleadExecution, {
            ...execution,
            recover: execution.recover.pipe(Effect.tap(() => Deferred.succeed(ready, undefined))),
            observe: (id) =>
              execution.observe(id)?.pipe(
                Effect.tap(() =>
                  id === other.thread.id
                    ? readAttempt(1).pipe(
                        Effect.orDie,
                        Effect.flatMap((a) =>
                          Deferred.succeed(a.resultSha ? observedEvent : waiting, undefined),
                        ),
                      )
                    : Effect.void,
                ),
              ),
          }),
        );
        yield* Deferred.await(ready);
        const completed = other.runs[0]!;
        const native = {
          type: "subagent.updated",
          threadId: other.thread.id,
          runId: completed.id,
          id: EventId.make("native-start"),
          occurredAt: completed.requestedAt,
          payload: {
            id: NodeId.make("native"),
            threadId: other.thread.id,
            runId: completed.id,
            parentNodeId: completed.rootNodeId!,
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId: instanceId,
            providerThreadId: completed.providerThreadId,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Check",
            title: null,
            model: null,
            status: "running",
            result: null,
            startedAt: completed.requestedAt,
            completedAt: null,
            updatedAt: completed.requestedAt,
          },
        } as const;
        yield* events.write({
          events: [
            native,
            {
              type: "run.updated",
              threadId: other.thread.id,
              runId: completed.id,
              id: EventId.make("worker-completed"),
              occurredAt: completed.requestedAt,
              payload: { ...completed, status: "completed", completedAt: completed.requestedAt },
            },
          ],
        });
        yield* Deferred.await(waiting);
        assert.isTrue((yield* readAttempt(1)).hasPendingChildRuns);
        assert.isUndefined((yield* readAttempt(1)).resultSha);
        yield* events.write({
          events: [
            {
              ...native,
              id: EventId.make("native-done"),
              payload: {
                ...native.payload,
                status: "completed",
                completedAt: completed.requestedAt,
              },
            },
          ],
        });
        yield* Deferred.await(observedEvent);
        const observed = yield* readAttempt(1);
        assert.equal(observed.actualBaseSha, expectedBaseSha);
        assert.equal(observed.resultSha, resultSha);
        assert.notEqual(observed.resultSha, expectedBaseSha);
        const result = {
          planVersion: 1,
          taskId: observed.taskId,
          attemptId: observed.attemptId,
          resultSha,
        };
        const lead = { kind: "agent", id: threadId } as const;
        const call = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );
        const state = yield* call("teamlead_status", { taskId: observed.taskId });
        assert.include(JSON.stringify(state), resultSha);
        const args = {
          commandId: "decision",
          expectedRevision: (yield* store.getSession(owner))!.revision,
          action: {
            _tag: "decide",
            decision: {
              taskId: observed.taskId,
              summary: "Review independently",
              rationale: "Check evidence",
            },
          },
        };
        yield* call("teamlead_action", { ...args, actor: { kind: "user", id: "spoof" } }).pipe(
          Effect.flip,
        );
        const decision = yield* call("teamlead_action", args);
        assert.isNotTrue(decision.isError, JSON.stringify(decision));
        const change = (yield* store.history({ scope: owner, limit: 1 })).entries[0]!.change;
        assert.deepEqual(change._tag === "command" && change.actor, lead);
        const review = yield* call("teamlead_action", {
          commandId: "review",
          expectedRevision: (yield* store.getSession(owner))!.revision,
          action: { _tag: "review", review: { result, verdict: "approved" } },
        });
        assert.isTrue(review.isError, JSON.stringify(review));
        yield* execution.command(
          {
            ...approval,
            commandId: CommandId.make("human-review"),
            expectedRevision: (yield* store.getSession(owner))!.revision,
            action: { _tag: "review", review: { result, verdict: "approved" } },
          },
          { kind: "user", id: "human" },
        );
        const movedBase = yield* execution
          .command(
            {
              ...approval,
              commandId: CommandId.make("moved-base"),
              expectedRevision: (yield* store.getSession(owner))!.revision,
              action: { _tag: "accept", result },
            },
            lead,
          )
          .pipe(Effect.flip);
        assert.equal(movedBase.code, "base-mismatch");
        yield* run("-C", otherCwd, "commit", "--allow-empty", "-m", "changed result");
        const stale = yield* execution
          .command(
            {
              ...approval,
              commandId: CommandId.make("accept"),
              expectedRevision: (yield* store.getSession(owner))!.revision,
              action: { _tag: "accept", result },
            },
            lead,
          )
          .pipe(Effect.flip);
        assert.equal(stale.code, "stale-result");
        assert.isNull((yield* store.getSession(owner))!.tasks[1]!.review);
        assert.isFalse(yield* fs.exists(`${otherCwd}/uncommitted`));
        assert.equal((yield* run("status", "--porcelain", "--branch")).stdout, parentStatus);
        assert.equal(yield* fs.readFileString(`${workspaceRoot}/uncommitted`), "local edits");
      }
      assert.equal(child.thread.runtimeMode, runtimeMode);
      assert.isUndefined(child.thread.teamleadRole);
      const brief = child.messages[0]!.text;
      assert.include(brief, request.task);
      assert.include(brief, "structured question tool");
      if (scenario === "review") {
        const events = yield* EventSinkV2;
        const first = child.runs[0]!;
        const requestId = RuntimeRequestId.make("question");
        const now = first.requestedAt;
        yield* events.write({
          events: [
            {
              type: "runtime-request.updated",
              threadId: childThreadId,
              runId: first.id,
              id: EventId.make("ask"),
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId: first.rootNodeId!,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              type: "turn-item.updated",
              threadId: childThreadId,
              runId: first.id,
              id: EventId.make("ask-item"),
              occurredAt: now,
              payload: {
                id: TurnItemId.make("ask-item"),
                threadId: childThreadId,
                runId: first.id,
                nodeId: first.rootNodeId!,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 10,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "user_input_request",
                requestId,
                questions: [
                  {
                    id: "choice",
                    header: "Choice",
                    question: "Proceed?",
                    options: [],
                    multiSelect: false,
                  },
                ],
              },
            },
          ],
        });
        yield* execution.recover;
        const question = { child: worker.child!, requestId, runId: first.id };
        assert.deepEqual((yield* readAttempt(0)).questions, [
          { ...question, blocking: false, status: "pending", ownership: "lead-answerable" },
        ]);
        const attempt = { planVersion: 1, taskId: worker.taskId, attemptId: worker.attemptId };
        const human = { kind: "user", id: "human" } as const;
        const reserve = {
          ...approval,
          commandId: CommandId.make("reserve"),
          expectedRevision: (yield* store.getSession(owner))!.revision,
          action: { _tag: "reserveQuestion", attempt, question },
        } as const;
        const reservations = yield* Effect.all(
          [
            execution.command(reserve, human).pipe(Effect.result),
            execution
              .command(
                { ...reserve, commandId: CommandId.make("reserve-other") },
                { kind: "user", id: "other" },
              )
              .pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        assert.lengthOf(
          reservations.filter((r) => r._tag === "Success"),
          1,
        );
        yield* execution.recover;
        assert.equal((yield* readAttempt(0)).questions[0]?.ownership, "human-reserved");
        const answer = server
          .callTool({
            name: "t3_pending_request",
            arguments: {
              action: "respond",
              threadId: childThreadId,
              requestId,
              answers: { choice: "yes" },
            },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        assert.isTrue((yield* answer).isError);
        yield* execution.command(
          {
            ...reserve,
            commandId: CommandId.make("release"),
            expectedRevision: (yield* store.getSession(owner))!.revision,
            action: { ...reserve.action, _tag: "releaseQuestion" },
          },
          human,
        );
        const control = Effect.fn("Story.controlWorker")(function* (
          tag: "takeControl" | "releaseControl" | "halt" | "resume",
        ) {
          return yield* execution.command(
            {
              ...reserve,
              commandId: CommandId.make(tag),
              expectedRevision: (yield* store.getSession(owner))!.revision,
              action:
                tag === "halt" || tag === "resume"
                  ? { _tag: tag, planVersion: 1 }
                  : { _tag: tag, attempt },
            },
            human,
          );
        });
        yield* control("takeControl");
        assert.isTrue((yield* answer).isError);
        assert.equal((yield* readAttempt(0)).questions[0]?.ownership, "lead-answerable");
        const ask = yield* events
          .stream({
            threadId: childThreadId,
            afterSequence: 0,
            eventType: "runtime-request.updated",
          })
          .pipe(
            Stream.filter(({ event }) => event.id === "ask"),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        const wake = QuestionReactor.DelegatedTaskQuestionReactor.pipe(
          Effect.flatMap((reactor) => reactor.handle(ask.event)),
          Effect.provide(QuestionReactor.layer),
        );
        yield* wake;
        const runs = orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.runs));
        const queued = (yield* runs).at(-1)!;
        assert.equal(queued.status, "queued");
        yield* control("halt");
        yield* control("releaseControl");
        yield* orchestrator.resumeQueuedRuns;
        assert.equal((yield* runs).at(-1)?.status, "queued");
        assert.isTrue((yield* answer).isError);
        yield* control("resume");
        yield* wake;
        assert.deepEqual(
          (yield* runs).map((run) => run.status),
          ["completed", "starting"],
        );
        assert.equal((yield* runs).at(-1)?.id, queued.id);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const lead = (yield* orchestrator.getThreadProjection(threadId)).thread;
        yield* projections.apply({
          type: "thread.archived",
          threadId,
          id: EventId.make("lead-archive"),
          occurredAt: now,
          payload: { ...lead, archivedAt: now },
        });
        assert.isTrue((yield* answer).isError);
        yield* projections.apply({
          type: "thread.unarchived",
          threadId,
          id: EventId.make("lead-restore"),
          occurredAt: now,
          payload: lead,
        });
        // The assignment is still starting, and only an idle worker takes the lead's answer.
        const busy = yield* answer;
        assert.isTrue(busy.isError);
        assert.include(
          JSON.stringify(busy),
          "The worker is running a turn, so it cannot take this answer now.",
        );
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          threadId: childThreadId,
          requestId,
          commandId: CommandId.make("human-answer"),
          createdBy: "user",
          creationSource: "web",
          answers: { choice: "yes" },
        });
        // The person's answer waits in the queue behind the assignment. On a TeamLead worker a
        // question resolves only once a provider takes its answer, so it stays open, and the lead
        // cannot answer it while the person's answer is on its way.
        assert.include(
          JSON.stringify(yield* answer),
          "A person answered this question, so your answer was not sent.",
        );
        yield* execution.recover;
        assert.equal((yield* readAttempt(0)).questions[0]?.status, "pending");
        const resumed = yield* orchestrator.getThreadProjection(childThreadId);
        const continuation = resumed.runs.at(-1)!;
        assert.notEqual(continuation.id, first.id);
        assert.equal(continuation.delegatedTaskId, worker.delegationId);
        assert.equal(
          resumed.messages.find((m) => m.id === continuation.userMessageId)?.createdBy,
          "user",
        );
        const sessionId = ProviderSessionId.make("question-session");
        const liveId = RuntimeRequestId.make("live");
        const nativeId = RuntimeRequestId.make("permission");
        const live = {
          id: liveId,
          nodeId: continuation.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        } as const;
        yield* events.write({
          events: [
            {
              type: "provider-session.attached",
              threadId: childThreadId,
              id: EventId.make("session"),
              occurredAt: now,
              payload: {
                id: sessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model,
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
            },
            {
              type: "runtime-request.updated",
              threadId: childThreadId,
              runId: continuation.id,
              id: EventId.make("live"),
              occurredAt: now,
              payload: live,
            },
            {
              type: "runtime-request.updated",
              threadId: childThreadId,
              runId: continuation.id,
              id: EventId.make("permission"),
              occurredAt: now,
              payload: { ...live, id: nativeId, kind: "command" },
            },
          ],
        });
        yield* execution.recover;
        const current = yield* readAttempt(0);
        assert.equal(current.childRunId, first.id);
        const target = { child: worker.child!, runId: continuation.id, requestId: liveId };
        assert.deepEqual(
          current.questions.find((q) => q.requestId === liveId),
          { ...target, status: "pending", ownership: "lead-answerable", blocking: true },
        );
        assert.equal(current.pendingApproval?.requestId, nativeId);
        const agent = {
          type: "runtime-request.respond",
          threadId: childThreadId,
          requestId: nativeId,
          commandId: CommandId.make("native"),
          createdBy: "agent",
          creationSource: "mcp",
          decision: "accept",
        } as const;
        yield* orchestrator
          .dispatch(agent)
          .pipe(Effect.provideService(answeringLead, owner), Effect.flip);
        const race = yield* Effect.all(
          [
            execution
              .command(
                {
                  ...reserve,
                  commandId: CommandId.make("reserve-live"),
                  expectedRevision: (yield* store.getSession(owner))!.revision,
                  action: { ...reserve.action, question: target },
                },
                human,
              )
              .pipe(Effect.result),
            orchestrator
              .dispatch({
                ...agent,
                commandId: CommandId.make("lead-live"),
                requestId: liveId,
                decision: undefined,
                answers: { choice: "yes" },
              })
              .pipe(Effect.provideService(answeringLead, owner), Effect.result),
          ],
          { concurrency: 2 },
        );
        assert.lengthOf(
          race.filter((r) => r._tag === "Success"),
          1,
        );
        if (race[0]._tag === "Success") {
          yield* orchestrator.dispatch({
            type: "runtime-request.respond",
            threadId: childThreadId,
            requestId: liveId,
            commandId: CommandId.make("human-live"),
            createdBy: "user",
            creationSource: "web",
            answers: { choice: "no" },
          });
        }
        yield* execution.recover;
        // No provider holds the question's session, so neither answer resolves it.
        assert.equal(
          (yield* readAttempt(0)).questions.find((q) => q.requestId === liveId)?.status,
          "pending",
        );
        assert.equal((yield* readAttempt(0)).pendingApproval?.requestId, nativeId);
        const blockedId = RuntimeRequestId.make("blocked-at-stop");
        yield* events.write({
          events: [
            {
              type: "runtime-request.updated",
              threadId: childThreadId,
              runId: first.id,
              id: EventId.make("blocked-at-stop"),
              occurredAt: now,
              payload: { ...live, id: blockedId, nodeId: first.rootNodeId! },
            },
          ],
        });
        yield* execution.recover;
        assert.isTrue(
          (yield* readAttempt(0)).questions.some(
            (q) => q.requestId === blockedId && q.blocking && q.status === "pending",
          ),
        );
        yield* execution.command(
          {
            ...reserve,
            commandId: CommandId.make("cancel-blocked"),
            expectedRevision: (yield* store.getSession(owner))!.revision,
            action: { _tag: "cancel", attempt },
          },
          human,
        );
        yield* execution.recover;
        const cancelled = yield* readAttempt(0);
        assert.equal(cancelled.status, "cancelled");
        assert.isEmpty(yield* store.listActive(owner.environmentId));
        assert.isTrue(cancelled.questions.every((q) => q.status === "resolved"));
        assert.isNull(cancelled.pendingApproval);
        const stopped = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(stopped.runtimeRequests.find((r) => r.id === blockedId)?.status, "cancelled");
        assert.equal(stopped.runtimeRequests.find((r) => r.id === nativeId)?.status, "cancelled");
        yield* orchestrator
          .dispatch({ ...agent, commandId: CommandId.make("late-permission"), createdBy: "user" })
          .pipe(Effect.flip);
        assert.equal(worker.setup?.status, "not-configured");
        assert.equal(worker.setup?.actionName, "Setup Worktree");
        assert.include(worker.setup?.next, "teamlead.json");
        assert.include(worker.setup?.next, "Settings > Projects > Actions");
        assert.isFalse(yield* fs.exists(`${cwd}/setup-ran`));
        const reviewed = yield* git.resolveCommit({ cwd, revision: "refs/heads/reviewed" });
        assert.equal(reviewed.commitSha, proposed);
        assert.include(brief, "read-only");
        assert.include(brief, "no edits or commits");
        assert.include(brief, "APPROVE or CHANGES REQUESTED");
        assert.include(brief, "file:line");
        assert.include(brief, "exit codes");
        assert.notInclude(brief, "commit locally");

        // A different saved setup action takes precedence even while the file action is importable.
        yield* projects.update({
          commandId: CommandId.make("save-setup"),
          projectId,
          scripts: [
            {
              id: "setup",
              name: "Local setup",
              command: "true",
              icon: "configure",
              runOnWorktreeCreate: true,
            },
          ],
        });
      } else {
        assert.isUndefined(worker.setup);
        assert.include(brief, "branch, commit SHA");
        assert.include(brief, "Do not delegate, push, merge");
        assert.notInclude(brief, "CHANGES REQUESTED");

        yield* execution.command(
          {
            ...approval,
            commandId: CommandId.make("cancel-running"),
            expectedRevision: (yield* store.getSession(owner))!.revision,
            action: {
              _tag: "cancel",
              attempt: { taskId: worker.taskId, planVersion: 1, attemptId: worker.attemptId },
            },
          },
          { kind: "user", id: "human" },
        );
        yield* execution.recover;
        assert.equal((yield* readAttempt(0)).status, "cancelled");
        assert.equal((yield* readAttempt(1)).status, "completed");
        assert.isEmpty(yield* store.listActive(owner.environmentId));
        const resume = yield* service
          .sendToThread(scope, {
            threadId: childThreadId,
            message: "Resume the work.",
          })
          .pipe(Effect.flip);
        assert.include(resume.message, "TeamLead retry");
        const outside = yield* service.readThread(
          {
            ...scope,
            thread: undefined,
            client: { sessionId: "reader", label: "Reader", access: "read-only" },
          },
          { threadId: childThreadId },
        );
        assert.deepEqual(
          outside.recentRuns.map((run) => run.ordinal),
          [1],
        );
        assert.equal(outside.thread.branchProvenance, worker.branchProvenance);
      }

      // A post-checkout hook can move HEAD even when Git was given an immutable commit.
      const hooks = `${workspaceRoot}/.git/hooks`;
      yield* fs.makeDirectory(hooks, { recursive: true });
      yield* run("config", "core.hooksPath", hooks);
      const hook = `${hooks}/post-checkout`;
      yield* fs.writeFileString(hook, "#!/bin/sh\ngit update-ref HEAD HEAD^\n");
      yield* fs.chmod(hook, 0o755);
      const latest = yield* head(workspaceRoot);
      const moved = yield* launch(latest, "moved");
      if (moved.childThreadId === null) return assert.fail("Missing second worker");
      assert.isUndefined(moved.setup);
      const failed = yield* preparedChild(moved.childThreadId);
      assert.equal(failed.runs[0]?.status, "failed");
      const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
      yield* threadLaunch
        .retryPreparation({
          commandId: CommandId.make("bypass-retry"),
          threadId: moved.childThreadId,
          runId: failed.runs[0]!.id,
        })
        .pipe(Effect.flip);
      assert.isNull(failed.thread.worktreePath, "Wrong checkout was recorded before verification");
      const error = failed.turnItems.find((item) => item.type === "error");
      assert.include(error?.failure.message, latest);
      assert.include(error?.failure.message, expectedBaseSha);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// Defect: a dependent worker is pinned to the plan base, so its checkout lacks the accepted prerequisite result.
it.live.fails("starts a dependent worker from its accepted prerequisite result", () => {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const execution = yield* TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const workspaceRoot = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-teamlead-stack-" }),
    );
    const run = (...args: string[]) =>
      git.execute({ operation: "teamlead-test", cwd: workspaceRoot, args });
    const head = (cwd: string) =>
      git.resolveCommit({ cwd, revision: "HEAD" }).pipe(Effect.map((commit) => commit.commitSha));
    yield* run("init", "-b", "main");
    yield* run("config", "user.email", "worker@example.test");
    yield* run("config", "user.name", "Worker");
    yield* run("commit", "--allow-empty", "-m", "base");
    const baseSha = yield* head(workspaceRoot);
    const projectId = ProjectId.make("project:teamlead");
    const threadId = ThreadId.make("thread:lead");
    yield* (yield* ProjectService.ProjectService).create({
      commandId: CommandId.make("project"),
      projectId,
      title: "Teamlead",
      workspaceRoot,
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-lead"),
      threadId,
      projectId,
      title: "Lead",
      teamleadRole: "lead",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-lead"),
      threadId,
      messageId: MessageId.make("lead-message"),
      text: "Plan stacked work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const owner = { environmentId: EnvironmentId.make("env-local"), leadThreadId: threadId };
    const lead = { kind: "agent", id: threadId } as const;
    const worker = {
      environmentId: owner.environmentId,
      providerInstanceId: instanceId,
      model,
      role: "implementation",
    } as const;
    const plan = decodePlan({
      version: 1,
      brief: "Stacked",
      limits: { workers: [worker], reviewers: [], maxTasks: 2, requireReview: false },
      baseSha,
      maxParallelism: 2,
      tasks: [
        { taskId: "first", title: "First", brief: "Add the base.", dependsOn: [], worker },
        { taskId: "next", title: "Next", brief: "Build on first.", dependsOn: ["first"], worker },
      ],
    });
    const session = store.getSession(owner).pipe(Effect.map((s) => s!));
    let step = 0;
    const command = (action: TeamleadCommand["action"], actor: TeamleadActor = lead) =>
      Effect.flatMap(session, ({ revision }) =>
        execution.command(
          {
            scope: owner,
            commandId: CommandId.make(`step-${++step}`),
            expectedRevision: revision,
            action,
          },
          actor,
        ),
      );
    yield* execution.command(
      {
        scope: owner,
        commandId: CommandId.make("propose"),
        expectedRevision: 0,
        action: { _tag: "propose", plan },
      },
      lead,
    );
    yield* command(
      { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: baseSha },
      {
        kind: "user",
        id: "human",
      },
    );
    const preparedChild = (id: ThreadId) =>
      orchestrator.streamStoredEventsFrom({ threadId: id }).pipe(
        Stream.filter(
          ({ event }) => event.type === "run.updated" && event.payload.status !== "preparing",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(orchestrator.getThreadProjection(id)),
      );
    const first = (yield* session).tasks[0]!.currentAttempt!;
    const child = yield* preparedChild(first.child!.threadId);
    const cwd = child.thread.worktreePath!;
    yield* run("-C", cwd, "commit", "--allow-empty", "-m", "first result");
    const resultSha = yield* head(cwd);
    const completed = child.runs[0]!;
    yield* (yield* EventSinkV2).write({
      events: [
        {
          type: "run.updated",
          threadId: child.thread.id,
          runId: completed.id,
          id: EventId.make("first-completed"),
          occurredAt: completed.requestedAt,
          payload: { ...completed, status: "completed", completedAt: completed.requestedAt },
        },
      ],
    });
    yield* execution.recover;
    const result = {
      planVersion: 1,
      taskId: first.taskId,
      attemptId: first.attemptId,
      resultSha,
    };
    yield* command(
      { _tag: "review", review: { result, verdict: "approved" } },
      { kind: "user", id: "human" },
    );
    yield* command({ _tag: "accept", result });
    assert.deepEqual((yield* session).tasks[0]!.acceptedResult, result);
    const next = (yield* session).tasks[1]!.currentAttempt!;
    const dependent = yield* preparedChild(next.child!.threadId);
    const contains = yield* git.execute({
      operation: "teamlead-test",
      cwd: dependent.thread.worktreePath!,
      args: ["merge-base", "--is-ancestor", resultSha, "HEAD"],
      allowNonZeroExit: true,
    });
    assert.equal(
      contains.exitCode,
      0,
      `dependent HEAD ${yield* head(dependent.thread.worktreePath!)} lacks accepted ${resultSha} (plan base ${baseSha})`,
    );
  }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped);
});
