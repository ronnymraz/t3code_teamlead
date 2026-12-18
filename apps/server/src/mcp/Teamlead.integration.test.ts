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
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as Ref from "effect/Ref";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import {
  teamleadLeadHold,
  teamleadOutcome,
  teamleadProgress,
} from "@t3tools/shared/teamleadProgress";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as QuietServer from "../../testkit/QuietServer.ts";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { SourceControlProviderKind, TeamleadError } from "@t3tools/contracts";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as GitManager from "../git/GitManager.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { AuthOrchestrationOperateScope, AuthSessionId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as QuestionReactor from "../orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as TeamleadRpc from "../orchestration-v2/TeamleadRpc.ts";
import * as TeamleadExecutionWorker from "../orchestration-v2/TeamleadExecutionWorker.ts";
import { continueRestartedRun } from "../orchestration-v2/RestartContinuation.ts";
import { ProviderRuntimeRecoveryService } from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestrationEffectWorkerV2 } from "../orchestration-v2/EffectWorker.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { McpSchema, McpServer } from "effect/ai";
import * as Store from "../orchestration-v2/TeamleadProjectionStore.ts";
import {
  answeringLead,
  layer as executionLayer,
  teamleadWakeAtStart,
  WorkerRuntime,
  TeamleadExecution,
} from "../orchestration-v2/TeamleadExecution.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { workerCommandId } from "../orchestration-v2/TeamleadExecution.ts";

import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  RunId,
  TurnItemId,
  RuntimeRequestId,
  type TeamleadActor,
  type TeamleadCommand,
  type TeamleadResultRef,
  type TeamleadScope,
  type TeamleadSnapshot,
  TeamleadTaskId,
  type TeamleadUpdate,
  TeamleadAttemptId,
  TeamleadPlan,
  type TeamleadLandingTarget,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpDelegateTaskInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeProviderSession } from "../../testkit/PersistenceFixtures.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";

const decodePlan = Schema.decodeUnknownSync(TeamleadPlan);
const decodeDelegateTask = Schema.decodeEffect(OrchestratorMcpDelegateTaskInput);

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

// The thread whose turn a provider is starting. A turn's hold runs in a fiber forked from its start.
const TurnThread = Context.Reference<ThreadId | undefined>("test/TeamleadTurnThread", {
  defaultValue: () => undefined,
});

// Providers in the wake rows: each turn runs until the test ends it through its provider, and a
// test can act just before a lead session opens or a lead turn starts.
const heldProvider = () => {
  const running = new Map<ThreadId, Deferred.Deferred<void | "dropped">[]>();
  const hooks = {
    beforeOpen: Effect.void as Effect.Effect<void>,
    beforeStart: Effect.void as Effect.Effect<void, ProviderAdapter.ProviderAdapterError>,
    /** An event the provider emitted that the server never reads, as when it stops first. */
    lose: (_event: ProviderAdapter.ProviderAdapterEvent) => false,
  };
  return {
    hooks,
    holdTurn: Effect.gen(function* () {
      const threadId = yield* TurnThread;
      if (threadId === undefined) return yield* Effect.die("A held turn has no thread.");
      const end = yield* Deferred.make<void | "dropped">();
      running.set(threadId, [...(running.get(threadId) ?? []), end]);
      return yield* Deferred.await(end);
    }),
    /** Ends the thread's oldest running turn, as its provider would, or as one that dropped it. */
    endTurn: (threadId: ThreadId, outcome?: "dropped") =>
      Effect.suspend(() => {
        const [end, ...rest] = running.get(threadId) ?? [];
        if (end === undefined) return Effect.die(`No turn is running on ${threadId}.`);
        running.set(threadId, rest);
        return Deferred.succeed(end, outcome).pipe(Effect.asVoid);
      }),
    /** The server stopped, and its provider processes with it. */
    stop: Effect.sync(() => running.clear()),
  };
};

const teamleadLayer = (
  continueThreadsAfterServerUpdate = true,
  correction = false,
  held?: ReturnType<typeof heldProvider>,
) => {
  let branchNumber = 0;
  // Every turn a lead's provider was sent. Lead turns stay running until the test ends them.
  const leadTurns = Ref.makeUnsafe<readonly CapturedTurn[]>([]);
  const quiescence = Quiescence.makeController();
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
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
          [{ instanceId, driver }, reviewer, { ...alias, driver }, alternate, same].map(
            ({ instanceId, driver }) => ({
              instanceId,
              driver,
              getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
              planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
              openSession: (input) =>
                held !== undefined
                  ? Effect.gen(function* () {
                      // Workers' turns can run in their lead's session.
                      const lead = input.teamleadRole === "lead";
                      if (lead) yield* held.hooks.beforeOpen;
                      const session = yield* makeCapturingCodexAdapter(leadTurns, {
                        response: "Ready",
                        modelSelection: { instanceId, model },
                        holdTurn: held.holdTurn,
                      }).openSession(input);
                      return {
                        ...session,
                        events: session.events.pipe(
                          Stream.filter((event) => !held.hooks.lose(event)),
                        ),
                        startTurn: (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
                          (lead && turn.threadId === input.threadId
                            ? held.hooks.beforeStart
                            : Effect.void
                          ).pipe(
                            Effect.andThen(session.startTurn(turn)),
                            Effect.provideService(TurnThread, turn.threadId),
                          ),
                      };
                    })
                  : input.teamleadRole === "lead"
                    ? makeCapturingCodexAdapter(leadTurns, {
                        response: "Ready",
                        modelSelection: { instanceId, model },
                        holdTurn: Effect.never,
                      }).openSession(input)
                    : correction
                      ? Effect.flatMap(Ref.make<readonly CapturedTurn[]>([]), (turns) =>
                          makeCapturingCodexAdapter(turns, {
                            response: "Ready",
                            modelSelection: { instanceId, model },
                          }).openSession(input),
                        )
                      : Effect.die("Provider execution is disabled in this test."),
            }),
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
    layer: layer.pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker))),
    branchCount: () => branchNumber,
    leadTurns,
    quiescence,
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
  "review control",
  "worker restart",
  "halt restart",
  "takeover resend",
  "takeover follow-up",
  "restart disabled",
  "landing",
] as const)(
  "prepares %s in a real worktree and pins only Teamlead workers to the proposed commit",
  (scenario) => {
    const restarting =
      scenario === "worker restart" ||
      scenario === "halt restart" ||
      scenario === "takeover resend" ||
      scenario === "restart disabled";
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
    const { layer, branchCount } = teamleadLayer(
      scenario !== "restart disabled",
      scenario === "review correction",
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
          scenario === "implementation" || gated || restarting || scenario === "takeover follow-up"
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
        assert.deepInclude(yield* Queue.take(updates), {
          _tag: "snapshot",
          scope: owner,
          session: null,
          owed: [],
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
      if (!gated && !restarting && scenario !== "dependencies" && scenario !== "landing")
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
      assert.equal(child.runs[0]?.status, "starting");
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
      const startTurn = Effect.fn("Story.startTurn")(function* (run: typeof first) {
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
                ordinal: 1,
                status: "running",
                startedAt: run.requestedAt,
                completedAt: null,
                model: run.modelSelection.model,
              },
            },
          ],
        });
      });
      if (restarting) {
        const held = scenario === "halt restart";
        const resend = scenario === "takeover resend";
        const attempt = { taskId: worker.taskId, planVersion: 1, attemptId: worker.attemptId };
        const control = Effect.fn("Story.controlRestart")(function* (
          action: TeamleadCommand["action"],
        ) {
          return yield* rpc("administrative-bootstrap")({
            scope: owner,
            expectedRevision: (yield* store.getSession(owner))!.revision,
            commandId: CommandId.make(action._tag),
            action,
          });
        });
        if (held) yield* control({ _tag: "halt", planVersion: 1 });
        if (resend) yield* control({ _tag: "takeControl", attempt });
        const lead = yield* orchestrator.getThreadProjection(threadId);
        const sources = resend ? [lead] : [lead, child];
        for (const source of sources) {
          const run = source.runs[0]!;
          const sessionId = ProviderSessionId.make("session-" + run.id);
          yield* events.write({
            events: [
              {
                type: "provider-session.attached",
                threadId: run.threadId,
                id: EventId.make("session-" + run.id),
                occurredAt: run.requestedAt,
                payload: makeProviderSession(sessionId, run.requestedAt, {
                  driver,
                  providerInstanceId: instanceId,
                  cwd: source.thread.worktreePath ?? workspaceRoot,
                  model,
                }),
              },
              {
                type: "provider-thread.updated",
                threadId: run.threadId,
                id: EventId.make("native-" + run.id),
                occurredAt: run.requestedAt,
                payload: {
                  ...source.providerThreads[0]!,
                  providerSessionId: sessionId,
                  nativeThreadRef: { driver, nativeId: "native-" + run.id, strength: "strong" },
                  status: "active",
                },
              },
            ],
          });
          yield* startTurn(run);
        }
        if (held) {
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
          yield* recovery.prepareForShutdown;
          yield* recovery.reconcile("shutdown");
        }
        yield* recovery.reconcile("startup");
        if (scenario === "worker restart") yield* recovery.reconcile("startup");
        yield* execution.recover;
        const sql = yield* SqlClient.SqlClient;
        const starts = sql`SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${childThreadId} AND effect_type = 'provider-turn.start'
          AND status IN ('pending', 'running')`;
        if (scenario === "restart disabled") {
          assert.isEmpty(
            yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type='provider-runtime.continue'`,
          );
          assert.equal((yield* readAttempt(0)).status, "interrupted");
          yield* control({ _tag: "retry", attempt });
          assert.notEqual((yield* readAttempt(0)).attemptId, worker.attemptId);
          return;
        }
        if (resend) {
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.status,
            "queued",
          );
          assert.isEmpty(yield* starts);
        }
        yield* service.workers.validate(owner, plan, "admit");
        for (const source of sources) {
          const run = source.runs[0]!;
          assert.lengthOf(
            yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE effect_id = ${"effect:restart-continuation:" + run.id} AND status='pending'`,
            1,
          );
          const dispatch = continueRestartedRun({ threadId: run.threadId, sourceRunId: run.id });
          yield* dispatch;
          yield* dispatch;
          const projection = yield* orchestrator.getThreadProjection(run.threadId);
          const continuations = projection.runs.filter(
            (r) => r.restartContinuationOfRunId === run.id,
          );
          assert.lengthOf(continuations, 1);
          assert.equal(continuations[0]?.status, held ? "queued" : "starting");
          assert.equal(continuations[0]?.providerThreadId, run.providerThreadId);
          if (run.threadId === childThreadId)
            assert.equal(continuations[0]?.delegatedTaskId, worker.delegationId);
        }
        if (held || resend) {
          yield* recovery.reconcile("startup");
          yield* orchestrator.recoverDelegatedTasks;
          yield* execution.recover;
          yield* orchestrator.resumeQueuedRuns;
          assert.isEmpty(yield* starts);
          const release = resend
            ? control({ _tag: "releaseControl", attempt })
            : control({ _tag: "resume", planVersion: 1 });
          yield* release;
          if (held)
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs[1]?.status,
              "starting",
            );
        }
        const after = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(after.thread.worktreePath, cwd);
        if (held) assert.isTrue(after.runs.find((r) => r.userMessageId === "later")?.queueHeld);
        assert.lengthOf(after.runs, resend ? 1 : held ? 3 : 2);
        const started = after.runs.filter((r) => r.status === "starting");
        assert.lengthOf(started, 1);
        if (resend) assert.equal(started[0]?.id, first.id);
        else assert.equal(started[0]?.restartContinuationOfRunId, first.id);
        assert.equal(after.runs[0]?.activeAttemptId, first.activeAttemptId);
        yield* execution.recover;
        assert.equal((yield* readAttempt(0)).attemptId, worker.attemptId);
        assert.equal((yield* readAttempt(0)).status, "starting");
        assert.lengthOf(yield* starts, 1);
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
        // What the lead's next wake names: it waits unstarted behind the lead's running turn, and
        // its turn start names the decisions owed then.
        const leadWakes = Effect.gen(function* () {
          const wakes = (yield* orchestrator.getThreadProjection(threadId)).runs.filter((run) =>
            run.userMessageId.startsWith(Store.wakeMessageId(threadId, "")),
          );
          assert.isAtMost(wakes.filter((run) => run.status === "queued").length, 1);
          for (const run of wakes) assert.isNull(run.startedAt);
          const next = teamleadWakeAtStart({
            ...(yield* store.owedDecisions(owner)),
            planMode: false,
            stopped: false,
            paused: false,
            released: true,
            previous: null,
            resent: [],
          });
          return next._tag === "start" ? next.text.split("\n").slice(1) : [];
        });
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
          if (scenario === "review restart" || scenario === "review control") {
            yield* startTurn(reviewRun);
            const sql = yield* SqlClient.SqlClient;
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
              assert.include(rejection.message, "Taking control pauses");
            }
            for (const trigger of ["shutdown", "startup", "startup"] as const) {
              yield* recovery.reconcile(trigger);
              yield* execution.recover;
              yield* orchestrator.resumeQueuedRuns;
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
                    ordinal: scenario === "review restart" || scenario === "review control" ? 2 : 1,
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
          yield* execution.recover;
          // The lead's own first turn is still running, so every wake waits. The person's rejection
          // and the reviewer replaced the unreviewed result's question, and only a rejection
          // leaves the lead anything to decide.
          assert.deepEqual(
            yield* leadWakes,
            scenario === "review correction"
              ? [
                  `- ${settled.taskId}: changes were requested on attempt ${ref.attemptId}. Retry with notes, or revise.`,
                ]
              : [],
          );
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
            assert.deepEqual(yield* leadWakes, [
              `- ${settled.taskId}: attempt ${successor.attemptId} failed. Retry with notes, or revise.`,
            ]);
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
        const prerequisite = (yield* session).tasks[0]!.acceptedResult!;
        assert.deepEqual(next.inputs?.results, [prerequisite]);
        assert.equal(next.baseSha, prerequisite.resultSha);
        assert.equal(yield* head(dependent.thread.worktreePath!), prerequisite.resultSha);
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
        const revision = (yield* store.getSession(owner))!.revision;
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
        const answered = yield* answer;
        assert.isNotTrue(answered.isError, JSON.stringify(answered));
        yield* execution
          .command(
            { ...reserve, commandId: CommandId.make("late"), expectedRevision: revision },
            human,
          )
          .pipe(Effect.flip);
        yield* execution.recover;
        assert.equal((yield* readAttempt(0)).questions[0]?.status, "resolved");
        const resumed = yield* orchestrator.getThreadProjection(childThreadId);
        const continuation = resumed.runs.at(-1)!;
        assert.notEqual(continuation.id, first.id);
        assert.equal(continuation.delegatedTaskId, worker.delegationId);
        assert.equal(
          resumed.messages.find((m) => m.id === continuation.userMessageId)?.createdBy,
          "agent",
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
          current.questions.find((q) => q.status === "pending"),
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
        assert.isTrue((yield* readAttempt(0)).questions.every((q) => q.status === "resolved"));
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

// A stacked team in a real repository. Every task edits one file; workers finish by committing.
const stackedTeam = Effect.fn("Story.stackedTeam")(function* (
  tasks: ReadonlyArray<{
    readonly taskId: string;
    readonly dependsOn?: readonly string[];
  }>,
  maxParallelism: number,
  correctionCycles?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const store = yield* Store.TeamleadProjectionStore;
  const workspaceRoot = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-teamlead-stack-" }),
  );
  const git_ = (cwd: string, ...args: string[]) =>
    git.execute({ operation: "teamlead-test", cwd, args, allowNonZeroExit: true });
  const head = (cwd: string) =>
    git.resolveCommit({ cwd, revision: "HEAD" }).pipe(Effect.map((commit) => commit.commitSha));
  yield* git_(workspaceRoot, "init", "-b", "main");
  yield* git_(workspaceRoot, "config", "user.email", "worker@example.test");
  yield* git_(workspaceRoot, "config", "user.name", "Worker");
  yield* fs.writeFileString(`${workspaceRoot}/shared.txt`, "base\n");
  yield* git_(workspaceRoot, "add", "shared.txt");
  yield* git_(workspaceRoot, "commit", "-m", "base");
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
  const human = { kind: "user", id: "human" } as const;
  const worker = {
    environmentId: owner.environmentId,
    providerInstanceId: instanceId,
    model,
    role: "implementation",
  } as const;
  const review = {
    providerInstanceId: reviewer.instanceId,
    model: reviewer.model,
    autoAccept: true,
  } as const;
  const plan = decodePlan({
    version: 1,
    brief: "Stacked",
    limits: {
      workers: [worker],
      reviewers: [review],
      maxTasks: 5,
      requireReview: false,
      ...(correctionCycles === undefined ? {} : { correctionCycles }),
    },
    baseSha,
    maxParallelism,
    tasks: tasks.map(({ taskId, dependsOn = [] }) => ({
      taskId,
      title: taskId,
      brief: `Write ${taskId}.`,
      dependsOn,
      worker,
    })),
  });
  const session = store.getSession(owner).pipe(Effect.map((s) => s!));
  const task = (taskId: string) =>
    Effect.map(session, (s) => s.tasks.find((t) => t.taskId === taskId)!);
  let step = 0;
  const command = (
    execution: TeamleadExecution["Service"],
    action: TeamleadCommand["action"],
    actor: TeamleadActor = lead,
  ) =>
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
  const start = (execution: TeamleadExecution["Service"]) =>
    Effect.gen(function* () {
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
        execution,
        { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: baseSha },
        human,
      );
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
  const worktree = Effect.fn("Story.worktree")(function* (taskId: string) {
    const attempt = (yield* task(taskId)).currentAttempt!;
    return (yield* preparedChild(attempt.child!.threadId)).thread.worktreePath!;
  });
  const read = (cwd: string, file: string) => fs.readFileString(`${cwd}/${file}`);
  const prompt = Effect.fn("Story.prompt")(function* (threadId: ThreadId) {
    const child = yield* preparedChild(threadId);
    return child.messages.find((m) => m.id === child.runs[0]!.userMessageId)!.text;
  });
  // The worker commits in its own worktree, then its run completes.
  const finish = Effect.fn("Story.finish")(function* <E>(
    execution: TeamleadExecution["Service"],
    taskId: string,
    edit: (cwd: string) => Effect.Effect<void, E>,
  ) {
    const attempt = (yield* task(taskId)).currentAttempt!;
    const child = yield* preparedChild(attempt.child!.threadId);
    const cwd = child.thread.worktreePath!;
    yield* edit(cwd);
    const completed = child.runs[0]!;
    yield* (yield* EventSinkV2).write({
      events: [
        {
          type: "run.updated",
          threadId: child.thread.id,
          runId: completed.id,
          id: EventId.make(`${taskId}-completed`),
          occurredAt: completed.requestedAt,
          payload: { ...completed, status: "completed", completedAt: completed.requestedAt },
        },
      ],
    });
    yield* execution.recover;
    return {
      planVersion: attempt.planVersion,
      taskId: attempt.taskId,
      attemptId: attempt.attemptId,
      resultSha: yield* head(cwd),
    };
  });
  const put = (cwd: string, file: string, body: string) =>
    fs.writeFileString(`${cwd}/${file}`, body).pipe(Effect.andThen(git_(cwd, "add", file)));
  const write = (file: string, body: string) => (cwd: string) =>
    put(cwd, file, body).pipe(
      Effect.andThen(git_(cwd, "commit", "-m", `write ${file}`)),
      Effect.asVoid,
    );
  const accept = Effect.fn("Story.accept")(function* (
    execution: TeamleadExecution["Service"],
    result: TeamleadResultRef,
  ) {
    yield* command(execution, { _tag: "review", review: { result, verdict: "approved" } }, human);
    yield* command(execution, { _tag: "accept", result });
    assert.deepEqual((yield* task(result.taskId)).acceptedResult, result);
  });
  const contains = (cwd: string, sha: string) =>
    git_(cwd, "merge-base", "--is-ancestor", sha, "HEAD").pipe(Effect.map((r) => r.exitCode === 0));
  const launches = orchestrator
    .getThreadProjection(threadId)
    .pipe(Effect.map((lead) => lead.subagents.length));
  return {
    owner,
    plan,
    session,
    task,
    command,
    start,
    finish,
    put,
    write,
    accept,
    worktree,
    preparedChild,
    prompt,
    read,
    head,
    contains,
    launches,
    git: git_,
    workspaceRoot,
    threadId,
    review,
    worker,
  };
});

it.live(
  "starts a dependent worker from the merge of its accepted prerequisites, prepared and launched once across a restart",
  () =>
    Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b" }, { taskId: "next", dependsOn: ["b", "a"] }],
        2,
      );
      let prepared = 0;
      const counted = {
        ...service.workers,
        environmentId: team.owner.environmentId,
        prepare: (...args: Parameters<typeof service.workers.prepare>) =>
          service.workers.prepare(...args).pipe(Effect.tap(() => Effect.sync(() => prepared++))),
      };
      const runtime = (workers: WorkerRuntime["Service"]) =>
        Layer.build(
          Layer.fresh(executionLayer).pipe(Layer.provide(Layer.succeed(WorkerRuntime, workers))),
        ).pipe(Effect.map((context) => Context.get(context, TeamleadExecution)));
      // The first server stops after reserving the dependent, before dispatching its worker.
      const stopping = yield* runtime({
        ...counted,
        reconcile: (scope, plan, task, attempt, ...rest) =>
          task.taskId === "next" && !attempt.child
            ? Effect.succeed(attempt)
            : service.workers.reconcile(scope, plan, task, attempt, ...rest),
      });
      yield* team.start(stopping);
      const a = yield* team.finish(stopping, "a", team.write("a.txt", "from a\n"));
      const b = yield* team.finish(stopping, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(stopping, a);
      assert.isNull((yield* team.task("next")).currentAttempt);
      yield* team.accept(stopping, b);
      const reserved = (yield* team.task("next")).currentAttempt!;
      assert.isNull(reserved.child);
      assert.equal(prepared, 1);
      assert.deepEqual(reserved.inputs?.results, [b, a]);
      assert.equal(reserved.inputs?.planBaseSha, team.plan.baseSha);
      const candidate = reserved.baseSha!;
      const parents = yield* team.git(
        team.workspaceRoot,
        "rev-list",
        "--parents",
        "-n1",
        candidate,
      );
      assert.deepEqual(parents.stdout.trim().split(" ").slice(1), [b.resultSha, a.resultSha]);
      assert.equal(yield* team.launches, 2);
      // Restart drops the unreferenced starting commit; the next server rebuilds the same one.
      yield* team.git(team.workspaceRoot, "gc", "--prune=now", "--quiet");
      assert.notEqual(
        (yield* team.git(team.workspaceRoot, "cat-file", "-e", candidate)).exitCode,
        0,
      );
      const restarted = yield* runtime(counted);
      yield* restarted.recover;
      yield* restarted.recover;
      const next = (yield* team.task("next")).currentAttempt!;
      assert.equal(next.attemptId, reserved.attemptId);
      assert.equal(prepared, 1);
      assert.equal(yield* team.launches, 3);
      const cwd = yield* team.worktree("next");
      assert.equal(yield* team.head(cwd), candidate);
      assert.isTrue(yield* team.contains(cwd, a.resultSha));
      assert.isTrue(yield* team.contains(cwd, b.resultSha));
      assert.equal(yield* team.read(cwd, "a.txt"), "from a\n");
      assert.equal(yield* team.read(cwd, "b.txt"), "from b\n");
      assert.equal(yield* team.read(cwd, "shared.txt"), "base\n");
      assert.include(
        yield* team.prompt(next.child!.threadId),
        `accepted results of its prerequisites: b (${b.resultSha}), a (${a.resultSha})`,
      );
      // A result that dropped a prerequisite cannot be approved. Its correction restarts from
      // the prerequisites instead of the rejected commit.
      const dropped = yield* team.finish(restarted, "next", (cwd) =>
        team
          .git(cwd, "reset", "--hard", a.resultSha)
          .pipe(Effect.andThen(team.write("next.txt", "from next\n")(cwd))),
      );
      const human = { kind: "user", id: "human" } as const;
      const refused = yield* team
        .command(
          restarted,
          { _tag: "review", review: { result: dropped, verdict: "approved" } },
          human,
        )
        .pipe(Effect.flip);
      assert.deepInclude(refused, { code: "stale-result" });
      assert.include(refused.message, "prerequisite");
      yield* team.command(
        restarted,
        {
          _tag: "review",
          review: { result: dropped, verdict: "changes-requested", summary: "Keep b.txt." },
        },
        human,
      );
      yield* team.command(restarted, {
        _tag: "retry",
        attempt: { planVersion: 1, taskId: dropped.taskId, attemptId: dropped.attemptId },
      });
      const retried = (yield* team.task("next")).currentAttempt!;
      assert.equal(retried.baseSha, candidate);
      assert.deepEqual(retried.inputs, reserved.inputs);
      assert.isUndefined(retried.correction?.resultSha);
      assert.equal(retried.correction?.findings, "Keep b.txt.");
      assert.equal(prepared, 2);
      const again = yield* team.worktree("next");
      assert.notEqual(again, cwd);
      assert.equal(yield* team.head(again), candidate);
      assert.equal(yield* team.read(again, "b.txt"), "from b\n");
      const retryPrompt = yield* team.prompt(retried.child!.threadId);
      assert.include(retryPrompt, "Its result lost its prerequisite results");
      assert.include(retryPrompt, "Keep b.txt.");
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "holds a dependent whose prerequisites conflict until a reviewed resolution is accepted",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const server = yield* McpServer.McpServer;
      const store = yield* Store.TeamleadProjectionStore;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const team = yield* stackedTeam(
        [
          { taskId: "left" },
          { taskId: "right" },
          { taskId: "next", dependsOn: ["left", "right"] },
          { taskId: "sibling", dependsOn: ["right"] },
        ],
        1,
      );
      yield* team.start(execution);
      const left = yield* team.finish(execution, "left", team.write("shared.txt", "left\n"));
      yield* team.accept(execution, left);
      const right = yield* team.finish(execution, "right", team.write("shared.txt", "right\n"));
      assert.equal(yield* team.launches, 2);
      yield* team.accept(execution, right);
      // The held dependent takes no slot, so the sibling starts with the only one.
      const held = yield* team.task("next");
      assert.isNull(held.currentAttempt);
      assert.deepEqual(held.inputConflict, {
        inputs: [left, right],
        inputTaskId: right.taskId,
        reason: "conflict",
        files: ["shared.txt"],
        fileCount: 1,
      });
      assert.isNotNull((yield* team.task("sibling")).currentAttempt?.child);
      assert.equal(yield* team.launches, 3);
      const siblingCwd = yield* team.worktree("sibling");
      assert.equal(yield* team.read(siblingCwd, "shared.txt"), "right\n");
      yield* execution.recover;
      assert.equal(yield* team.launches, 3);
      const holds = (yield* store.history({ scope: team.owner, limit: 50 })).entries.filter(
        ({ change }) => change._tag === "inputConflict",
      );
      assert.lengthOf(holds, 1);
      // The lead adds a reviewed task that resolves the conflict and makes it an input.
      yield* team.command(execution, {
        _tag: "revise",
        edits: [
          {
            _tag: "add",
            before: TeamleadTaskId.make("next"),
            task: {
              taskId: TeamleadTaskId.make("resolve"),
              title: "Resolve",
              brief: `Merge ${right.resultSha} and resolve shared.txt.`,
              dependsOn: [TeamleadTaskId.make("left")],
              worker: team.worker,
              reviewer: team.review,
            },
          },
          {
            _tag: "update",
            taskId: TeamleadTaskId.make("next"),
            dependsOn: ["left", "right", "resolve"].map((id) => TeamleadTaskId.make(id)),
          },
        ],
      });
      assert.isUndefined((yield* team.task("next")).inputConflict);
      yield* team.finish(execution, "sibling", team.write("sibling.txt", "sibling\n"));
      const resolved = yield* team.finish(execution, "resolve", (cwd) =>
        Effect.gen(function* () {
          assert.equal(yield* team.read(cwd, "shared.txt"), "left\n");
          yield* team.git(cwd, "merge", "--no-edit", right.resultSha);
          yield* team.put(cwd, "shared.txt", "left and right\n");
          yield* team.git(cwd, "commit", "--no-edit");
        }),
      );
      assert.isNull((yield* team.task("next")).currentAttempt);
      const gate = (yield* team.task("resolve")).reviewGate!;
      assert.equal(gate.status, "running");
      const reviewId = gate.reviewer!.child!.threadId;
      assert.include(
        yield* team.prompt(reviewId),
        `builds on accepted prerequisite results left (${left.resultSha}). ${left.resultSha} already contains them`,
      );
      const reviewRun = (yield* team.preparedChild(reviewId)).runs[0]!;
      const verdict = yield* server
        .callTool({
          name: "t3_submit_output",
          arguments: {
            json: JSON.stringify({
              verdict: "approved",
              summary: "Both sides are kept.",
              resultSha: resolved.resultSha,
            }),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: team.owner.environmentId,
            requestNamespace: "session:review",
            thread: {
              threadId: reviewId,
              providerSessionId: "review",
              providerInstanceId: reviewer.instanceId,
              subagent: true,
            },
            client: undefined,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
          }),
          Effect.provideService(McpSchema.McpServerClient, stackedClient),
        );
      assert.isNotTrue(verdict.isError, JSON.stringify(verdict));
      const submitted = (yield* orchestrator.getThreadProjection(reviewId)).runs[0]!;
      yield* (yield* EventSinkV2).write({
        events: [
          {
            type: "provider-turn.updated",
            id: EventId.make("resolve-review-turn"),
            threadId: reviewId,
            occurredAt: reviewRun.requestedAt,
            payload: {
              id: ProviderTurnId.make("resolve-review-turn"),
              providerThreadId: submitted.providerThreadId!,
              nodeId: submitted.rootNodeId!,
              runAttemptId: submitted.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: reviewRun.requestedAt,
              completedAt: reviewRun.requestedAt,
              model: reviewer.model,
            },
          },
          {
            type: "run.updated",
            id: EventId.make("resolve-review-done"),
            threadId: reviewId,
            runId: submitted.id,
            occurredAt: reviewRun.requestedAt,
            payload: { ...submitted, status: "completed", completedAt: reviewRun.requestedAt },
          },
        ],
      });
      yield* execution.observe(reviewId)!;
      assert.deepEqual((yield* team.task("resolve")).acceptedResult, resolved);
      const next = (yield* team.task("next")).currentAttempt!;
      assert.deepEqual(next.inputs?.results, [left, right, resolved]);
      assert.equal(next.baseSha, resolved.resultSha);
      const cwd = yield* team.worktree("next");
      assert.isTrue(yield* team.contains(cwd, resolved.resultSha));
      assert.equal(yield* team.read(cwd, "shared.txt"), "left and right\n");
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

const stackedClient = McpSchema.McpServerClient.of({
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

// M3-01's person-first rule (task t33) starts a person's queued message before agent work on a
// TeamLead thread. The rows that need it are skipped until i4 is rebased onto that rule.
const personFirstRule = false;
const wakeHeader = "TeamLead needs your decision.";

/**
 * A team whose lead's first turn is running, served by a TeamLead runtime whose worker follows
 * the event stream as a server's does. Turns end through their provider, releases are the
 * ordinary commands, and only the server's own reactions start what is queued.
 */
const wakeStory = Effect.fn("Story.wake")(function* (
  setup: ReturnType<typeof teamleadLayer>,
  held: ReturnType<typeof heldProvider>,
  taskIds: readonly string[] = ["a"],
  /** The first server stops between committing a decision and queueing its wake. */
  stopsBeforeWake = false,
  correctionCycles?: number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const events = yield* EventSinkV2;
  const effects = yield* OrchestrationEffectWorkerV2;
  const recovery = yield* ProviderRuntimeRecoveryService;
  const quiet = QuietServer.make({ controller: setup.quiescence, events, effects });
  const team = yield* stackedTeam(
    taskIds.map((taskId) => ({ taskId })),
    taskIds.length,
    correctionCycles,
  );
  const service = (yield* OrchestratorMcpService.OrchestratorMcpService).workers;
  let stopping = stopsBeforeWake;
  const workers = {
    ...service,
    environmentId: team.owner.environmentId,
    wake: (owner: TeamleadScope, id: string) =>
      stopping
        ? Effect.fail(new TeamleadError({ code: "not-found", message: "The server stopped." }))
        : service.wake(owner, id),
  };
  const startup = ServerRuntimeStartup.of({
    awaitCommandReady: Effect.void,
    markHttpListening: Effect.void,
    enqueueCommand: (effect) => effect,
  });
  // While set, the runtime follows the lead thread's own events only once it opens.
  let leadEvents: Deferred.Deferred<void> | undefined;
  // One server's TeamLead runtime: its worker runs startup recovery, then follows the events.
  const serve = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const execution = Context.get(
      yield* Layer.buildWithScope(
        Layer.fresh(executionLayer).pipe(Layer.provide(Layer.succeed(WorkerRuntime, workers))),
        scope,
      ),
      TeamleadExecution,
    );
    const recovered = yield* Deferred.make<void>();
    yield* Layer.buildWithScope(TeamleadExecutionWorker.layer, scope).pipe(
      Effect.provideService(ServerRuntimeStartup, startup),
      Effect.provideService(TeamleadExecution, {
        ...execution,
        recover: execution.recover.pipe(Effect.ensuring(Deferred.succeed(recovered, undefined))),
        observe: (threadId) => {
          const observation = execution.observe(threadId);
          const gate = leadEvents;
          return observation && gate && threadId === team.threadId
            ? Deferred.await(gate).pipe(Effect.andThen(observation))
            : observation;
        },
      }),
      Effect.provideService(Quiescence.Quiescence, setup.quiescence.tracker),
    );
    yield* Deferred.await(recovered);
    return { scope, execution };
  });
  let server = yield* serve;
  yield* team.start(server.execution);
  yield* quiet;
  const lead = orchestrator.getThreadProjection(team.threadId);
  // What the lead's provider was sent, in order: a person's text, or the decisions of a wake,
  // without any context the turn start put before them.
  const sent = Ref.get(setup.leadTurns).pipe(
    Effect.map((turns) =>
      turns.flatMap(({ threadId, text }) => {
        if (threadId !== team.threadId) return [];
        const wake = text.indexOf(wakeHeader);
        return [wake < 0 ? text : text.slice(wake).split("\n").slice(1).join("\n")];
      }),
    ),
  );
  // Exactly what the lead's provider was sent, wake headers included.
  const rawSent = Ref.get(setup.leadTurns).pipe(
    Effect.map((turns) =>
      turns.flatMap(({ threadId, text }) => (threadId === team.threadId ? [text] : [])),
    ),
  );
  const wakeRuns = lead.pipe(
    Effect.map((projection) =>
      projection.runs.filter((run) =>
        run.userMessageId.startsWith(Store.wakeMessageId(team.threadId, "")),
      ),
    ),
  );
  // The server stops and starts again. The second recovery is what a second runtime would run.
  const sessions = yield* ProviderSessionManagerV2;
  // `upgrade` runs while no server runs, as a new build's migrations do.
  const restartWith = <E, R>(upgrade: Effect.Effect<void, E, R>) =>
    Effect.gen(function* () {
      yield* Scope.close(server.scope, Exit.void);
      stopping = false;
      yield* sessions.closeInstance(instanceId);
      yield* held.stop;
      yield* upgrade;
      yield* recovery.reconcile("startup");
      yield* orchestrator.recoverDelegatedTasks;
      server = yield* serve;
      yield* server.execution.recover;
      yield* quiet;
    });
  const restart = restartWith(Effect.void);
  // Delays the runtime's following of the lead thread's events until the returned release.
  const delayLeadEvents = Effect.map(Deferred.make<void>(), (gate) => {
    leadEvents = gate;
    return Effect.suspend(() => {
      leadEvents = undefined;
      return Deferred.succeed(gate, undefined);
    }).pipe(Effect.asVoid);
  });
  // A run's end as the server stored it, after the given sequence.
  const runEnd = (threadId: ThreadId, afterSequence: number, runId?: RunId) =>
    events.stream({ threadId, afterSequence, eventType: "run.updated" }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          (runId === undefined || event.payload.id === runId) &&
          ["completed", "interrupted", "failed", "cancelled"].includes(event.payload.status),
      ),
      Stream.runHead,
    );
  // Ends the lead's oldest running provider turn. Its provider reports the end from a fiber of its
  // own, which a drain does not wait for, so a running run's stored end is awaited; a turn a Stop
  // already ended has no run to wait for.
  const endTurnAs = (outcome?: "dropped") =>
    Effect.gen(function* () {
      const [running] = (yield* lead).runs.filter((run) => run.status === "running");
      const afterSequence = yield* events.latestSequence();
      yield* held.endTurn(team.threadId, outcome);
      if (running !== undefined) yield* runEnd(team.threadId, afterSequence, running.id);
      yield* quiet;
    });
  const endTurn = endTurnAs();
  // As `endTurn`, for a provider that dropped the prompt before keeping it.
  const dropTurn = endTurnAs("dropped");
  let step = 0;
  const dispatch = (command: Parameters<typeof orchestrator.dispatch>[0]) =>
    orchestrator.dispatch(command).pipe(Effect.andThen(quiet));
  const personSaysNow = (text: string) =>
    Effect.suspend(() =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`person-${++step}`),
        threadId: team.threadId,
        messageId: MessageId.make(`person-${step}`),
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      }),
    ).pipe(Effect.orDie, Effect.asVoid);
  const personSays = (text: string) => personSaysNow(text).pipe(Effect.andThen(quiet));
  const releaseQueueNow = Effect.suspend(() =>
    orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make(`resume-queue-${++step}`),
      threadId: team.threadId,
    }),
  ).pipe(Effect.orDie, Effect.asVoid);
  const releaseQueue = releaseQueueNow.pipe(Effect.andThen(quiet));
  // The composer's Resume of a cut lead: a turn that continues the cut run, then queue Resume
  // when the queue holds a run (useComposerResume, resumeThread).
  const resume = Effect.gen(function* () {
    const projection = yield* lead;
    const cut = latestExecutedRun(projection.runs);
    if (cut === null) return yield* Effect.die("The lead has no run to resume.");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`composer-resume-${++step}`),
      threadId: team.threadId,
      messageId: MessageId.make(`composer-resume-${step}`),
      manualContinuationOfRunId: cut.id,
      text: "",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    });
    if (projection.runs.some((run) => run.status === "queued" && run.queueHeld === true))
      yield* releaseQueueNow;
    yield* quiet;
  });
  const setModeNow = (interactionMode: "plan" | "default") =>
    Effect.suspend(() =>
      orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make(`lead-mode-${++step}`),
        threadId: team.threadId,
        interactionMode,
      }),
    ).pipe(Effect.orDie, Effect.asVoid);
  const setMode = (interactionMode: "plan" | "default") =>
    setModeNow(interactionMode).pipe(Effect.andThen(quiet));
  const stop = Effect.suspend(() =>
    dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`stop-${++step}`),
      threadId: team.threadId,
    }),
  );
  const human = { kind: "user", id: "human" } as const;
  // Commits now. A hook inside a turn start uses this, since the server settles after the start.
  const commandNow = (action: TeamleadCommand["action"], actor: TeamleadActor = human) =>
    Effect.suspend(() => team.command(server.execution, action, actor)).pipe(Effect.orDie);
  const command = (action: TeamleadCommand["action"], actor: TeamleadActor = human) =>
    commandNow(action, actor).pipe(Effect.andThen(quiet));
  // A worker commits its file and its turn ends; the TeamLead worker reads the result.
  const finish = Effect.fn("Story.finish")(function* (taskId: string, commit = true) {
    const attempt = (yield* team.task(taskId)).currentAttempt!;
    const child = yield* team.preparedChild(attempt.child!.threadId);
    // The worker's turn starts once its worktree is ready.
    yield* quiet;
    const cwd = child.thread.worktreePath!;
    if (commit) yield* team.write(`${taskId}.txt`, `from ${taskId}\n`)(cwd);
    // Its provider reports the end from a fiber of its own, which a drain does not wait for.
    const afterSequence = yield* events.latestSequence();
    yield* held.endTurn(child.thread.id);
    yield* runEnd(child.thread.id, afterSequence);
    yield* quiet;
    return {
      planVersion: attempt.planVersion,
      taskId: attempt.taskId,
      attemptId: attempt.attemptId,
      resultSha: yield* team.head(cwd),
    };
  });
  // The server stops as the lead's provider is about to take what `work` sends. The drains in
  // `work` run that start, which blocks in the provider, so `work` ends only if it never came.
  const cutAtProvider = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      held.hooks.beforeStart = Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Effect.never),
      );
      yield* Effect.raceFirst(
        Deferred.await(reached),
        work.pipe(Effect.andThen(Effect.die("The lead's provider was never asked to start."))),
      );
      held.hooks.beforeStart = Effect.void;
    });
  const review = (result: TeamleadResultRef) =>
    `- ${result.taskId}: attempt ${result.attemptId} settled at ${result.resultSha} without a review gate. Review it.`;
  const attempt = (result: TeamleadResultRef) => ({
    taskId: result.taskId,
    planVersion: result.planVersion,
    attemptId: result.attemptId,
  });
  return {
    team,
    sent,
    rawSent,
    wakeRuns,
    releaseQueueNow,
    resume,
    quiet,
    restart,
    restartWith,
    delayLeadEvents,
    endTurn,
    dropTurn,
    personSays,
    personSaysNow,
    releaseQueue,
    setMode,
    setModeNow,
    stop,
    human,
    command,
    commandNow,
    finish,
    cutAtProvider,
    review,
    attempt,
    events,
    held,
    server: () => server,
  };
});

const plan = "Plan stacked work";
const isTeamleadError = Schema.is(TeamleadError);
type WakeServices = Layer.Success<ReturnType<typeof teamleadLayer>["layer"]>;
const wakeRow = <E>(
  name: string,
  body: (
    story: Effect.Success<ReturnType<typeof wakeStory>>,
  ) => Effect.Effect<void, E, WakeServices>,
  options: {
    readonly continueThreads?: boolean;
    readonly tasks?: readonly string[];
    /** Sees every span the server opens, from its layers' first fiber on. */
    readonly tracer?: Tracer.Tracer;
    /** The first server stops before it queues any wake. */
    readonly stopsBeforeWake?: boolean;
    readonly correctionCycles?: number;
  } = {},
) =>
  it.live(name, () => {
    const held = heldProvider();
    const setup = teamleadLayer(options.continueThreads ?? false, false, held);
    const story = wakeStory(
      setup,
      held,
      options.tasks,
      options.stopsBeforeWake,
      options.correctionCycles,
    ).pipe(Effect.flatMap(body), Effect.provide(setup.layer), Effect.scoped);
    return options.tracer ? story.pipe(Effect.withTracer(options.tracer)) : story;
  });

describe("lead wakes, counted at the lead's provider", () => {
  wakeRow("starts one lead turn per decision and none while the team is idle", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      // The lead is busy, so the wake waits in its queue until the lead's turn ends.
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.endTurn;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      yield* story.endTurn;
      yield* story.restart;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
      yield* story.command({ _tag: "accept", result: a });
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  wakeRow("starts no lead turn for an implementation that finished without a commit", (story) =>
    Effect.gen(function* () {
      yield* story.finish("a", false);
      yield* story.endTurn;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan]);
      assert.isEmpty(yield* story.wakeRuns);
    }),
  );

  wakeRow("starts no lead turn for the lead's own review", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.command(
        { _tag: "review", review: { result: a, verdict: "changes-requested" } },
        { kind: "agent", id: story.team.threadId },
      );
      yield* story.endTurn;
      yield* story.restart;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan]);
    }),
  );

  wakeRow("retires a wake whose decision was taken before it started", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
      yield* story.endTurn;
      assert.deepEqual(yield* story.sent, [plan]);
      assert.deepEqual(
        (yield* story.wakeRuns).map((run) => run.status),
        ["cancelled"],
      );
    }),
  );

  wakeRow("retires a wake whose decision was taken while it was starting", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.restart;
      // The wake's turn start reads that a is owed, and then the review lands while the lead's
      // provider opens its session.
      story.held.hooks.beforeOpen = Effect.suspend(() => {
        story.held.hooks.beforeOpen = Effect.void;
        return story.commandNow({ _tag: "review", review: { result: a, verdict: "approved" } });
      });
      yield* story.releaseQueue;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan]);
      assert.deepEqual(
        (yield* story.wakeRuns).map((run) => run.status),
        ["cancelled"],
      );
    }),
  );

  wakeRow("retires a held wake at its release when its decision was taken meanwhile", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      // The setting is off: the lead's cut turn is not continued and its queue is held.
      yield* story.restart;
      assert.isTrue((yield* story.wakeRuns)[0]?.queueHeld);
      yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
      yield* story.restart;
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan]);
      assert.deepEqual(
        (yield* story.wakeRuns).map((run) => run.status),
        ["cancelled"],
      );
    }),
  );

  wakeRow("keeps a held wake held through takeover, release, halt and resume", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.restart;
      yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
      yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
      yield* story.command({ _tag: "halt", planVersion: 1 });
      yield* story.command({ _tag: "resume", planVersion: 1 });
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan]);
      assert.deepEqual(
        (yield* story.wakeRuns).map((run) => [run.status, run.queueHeld]),
        [["queued", true]],
      );
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      yield* story.endTurn;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  wakeRow("keeps the restart hold of a wake whose lead finished its turn in plan mode", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.setMode("plan");
      yield* story.endTurn;
      yield* story.restart;
      yield* story.setMode("default");
      yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
      yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
      yield* story.command({ _tag: "halt", planVersion: 1 });
      yield* story.command({ _tag: "resume", planVersion: 1 });
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  wakeRow("sends a wake that waited for plan mode once the lead leaves it", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.setMode("plan");
      yield* story.endTurn;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.setMode("default");
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  wakeRow("sends a decision made in plan mode once the lead leaves it", (story) =>
    Effect.gen(function* () {
      yield* story.setMode("plan");
      yield* story.endTurn;
      const a = yield* story.finish("a");
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.setMode("default");
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  wakeRow("waits with a wake that started as the lead entered plan mode", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.restart;
      story.held.hooks.beforeOpen = Effect.suspend(() => {
        story.held.hooks.beforeOpen = Effect.void;
        return story.setModeNow("plan");
      });
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.setMode("default");
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  wakeRow("sends a wake released in plan mode after a restart once the lead leaves it", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.restart;
      yield* story.setMode("plan");
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.setMode("default");
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  wakeRow(
    "names only what the lead owes when a takeover lands while the wake starts",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        const b = yield* story.finish("b");
        // After the restart the lead's provider opens a new session for the wake. A person takes
        // control of a after the turn start read what is owed and before it commits.
        yield* story.restart;
        story.held.hooks.beforeOpen = Effect.suspend(() => {
          story.held.hooks.beforeOpen = Effect.void;
          return story.commandNow({ _tag: "takeControl", attempt: story.attempt(a) });
        });
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, story.review(b)]);
        yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
        yield* story.endTurn;
        assert.deepEqual(yield* story.sent, [plan, story.review(b), story.review(a)]);
        yield* story.endTurn;
        yield* story.restart;
        assert.deepEqual(yield* story.sent, [plan, story.review(b), story.review(a)]);
      }),
    { tasks: ["a", "b"] },
  );

  wakeRow(
    "never sends an accepted wake's decisions again",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        const b = yield* story.finish("b");
        yield* story.endTurn;
        const both = `${story.review(a)}\n${story.review(b)}`;
        assert.deepEqual(yield* story.sent, [plan, both]);
        yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
        yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
        yield* story.endTurn;
        yield* story.restart;
        yield* story.restart;
        assert.deepEqual(yield* story.sent, [plan, both]);
      }),
    { tasks: ["a", "b"] },
  );

  wakeRow("sends a decision again after a restart cut its wake before the provider", (story) =>
    Effect.gen(function* () {
      yield* story.endTurn;
      // The lead's provider is about to take the wake when the server stops.
      yield* story.cutAtProvider(story.finish("a"));
      yield* story.restart;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan]);
      const a = (yield* story.team.task("a")).currentAttempt!;
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review({ ...a, resultSha: a.resultSha! })]);
    }),
  );

  wakeRow("waits for a release after the lead's provider refused a wake", (story) =>
    Effect.gen(function* () {
      yield* story.endTurn;
      story.held.hooks.beforeStart = Effect.suspend(() => {
        story.held.hooks.beforeStart = Effect.void;
        return Effect.fail(
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: story.team.threadId,
            providerThreadId: ProviderThreadId.make("refused"),
            runId: RunId.make("refused"),
            refusedBeforePrompt: true,
          }),
        );
      });
      const a = yield* story.finish("a");
      yield* story.restart;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.personSays("Check the tests first");
      yield* story.endTurn;
      assert.deepEqual(
        (yield* story.sent).filter((text) => text === story.review(a)),
        [story.review(a)],
      );
    }),
  );

  wakeRow("holds a wake from a lead a person stopped until a person's message", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.stop;
      yield* story.restart;
      // The lead cannot act after a Stop until a person messages it, so Resume does not send it.
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.personSays("Check the tests first");
      yield* story.endTurn;
      assert.deepEqual(
        (yield* story.sent).filter((text) => text === story.review(a)),
        [story.review(a)],
      );
    }),
  );

  wakeRow("holds a decision made after a person stopped the idle lead", (story) =>
    Effect.gen(function* () {
      yield* story.endTurn;
      // Stop also stops the lead's worker, which leaves the lead a retry to decide.
      yield* story.stop;
      const { attemptId, status } = (yield* story.team.task("a")).currentAttempt!;
      assert.equal(status, "interrupted");
      const retry = `- a: attempt ${attemptId} interrupted. Retry with notes, or revise.`;
      yield* story.restart;
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.personSays("Check the tests first");
      yield* story.endTurn;
      assert.deepEqual(
        (yield* story.sent).filter((text) => text === retry),
        [retry],
      );
    }),
  );

  wakeRow("sends a halted team's decision once after it resumes", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.command({ _tag: "halt", planVersion: 1 });
      yield* story.endTurn;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.command({ _tag: "resume", planVersion: 1 });
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      yield* story.endTurn;
      yield* story.restart;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
    }),
  );

  // t52-1: the composer's Resume of a lead whose wake a restart cut.
  const placeholder = "TeamLead needs your decision. Check teamlead_status, then act.";
  const cutWake = Effect.fn("Story.cutWake")(function* (
    story: Effect.Success<ReturnType<typeof wakeStory>>,
    at: "provider" | "running write",
  ) {
    if (at === "provider") {
      yield* story.endTurn;
      yield* story.cutAtProvider(story.finish("a"));
    } else {
      // The released wake is starting, its turn start not yet run, when the server stops.
      yield* story.finish("a");
      yield* story.restart;
      yield* story.releaseQueueNow;
    }
    yield* story.restart;
    const { attemptId, planVersion, resultSha } = (yield* story.team.task("a")).currentAttempt!;
    return { taskId: TeamleadTaskId.make("a"), attemptId, planVersion, resultSha: resultSha! };
  });
  for (const at of ["provider", "running write"] as const)
    wakeRow(
      `resumes a lead whose wake a restart cut before the ${at} without replaying it`,
      (story) =>
        Effect.gen(function* () {
          const a = yield* cutWake(story, at);
          assert.deepEqual(yield* story.sent, [plan]);
          yield* story.resume;
          yield* story.endTurn;
          const raw = yield* story.rawSent;
          assert.isFalse(raw.some((text) => text.includes(placeholder)));
          assert.lengthOf(
            raw.filter((text) => text.includes(story.review(a))),
            1,
          );
          assert.isTrue(raw.at(-1)!.startsWith(wakeHeader));
        }),
    );

  wakeRow("resumes a lead whose cut wake's decision was taken without sending it", (story) =>
    Effect.gen(function* () {
      const a = yield* cutWake(story, "provider");
      yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
      yield* story.resume;
      yield* story.endTurn;
      yield* story.restart;
      const raw = yield* story.rawSent;
      assert.isFalse(raw.some((text) => text.includes(story.review(a))));
      assert.isFalse(raw.some((text) => text.includes(placeholder)));
    }),
  );

  // t52-2: a refusal without a restart.
  const refuseOnce = (story: Effect.Success<ReturnType<typeof wakeStory>>) =>
    Effect.suspend(() => {
      story.held.hooks.beforeStart = Effect.void;
      return Effect.fail(
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver,
          threadId: story.team.threadId,
          providerThreadId: ProviderThreadId.make("refused"),
          runId: RunId.make("refused"),
          refusedBeforePrompt: true,
        }),
      );
    });
  for (const release of ["a person's message", "queue Resume"] as const)
    wakeRow(`sends a wake the lead's provider refused once after ${release}`, (story) =>
      Effect.gen(function* () {
        yield* story.endTurn;
        story.held.hooks.beforeStart = refuseOnce(story);
        const a = yield* story.finish("a");
        // No retry loop: the next wake waits for a release.
        assert.deepEqual(yield* story.sent, [plan]);
        assert.deepEqual(
          (yield* story.wakeRuns).map((run) => [run.status, run.queueHeld === true]),
          [
            ["failed", false],
            ["queued", true],
          ],
        );
        if (release === "queue Resume") {
          yield* story.releaseQueue;
        } else {
          yield* story.personSays("Check the tests first");
          yield* story.endTurn;
        }
        assert.deepEqual(
          (yield* story.sent).filter((text) => text === story.review(a)),
          [story.review(a)],
        );
      }),
    );

  // t52-4: a queue Resume while a person holds the task survives until the task is released.
  const releasedDuringTakeover = [
    "taken before Resume",
    "taken after Resume before its start",
    "taken while the wake's session opens",
    "taken after Resume in plan mode",
  ] as const;
  for (const variant of releasedDuringTakeover)
    wakeRow(`sends a wake released while a person held its task: ${variant}`, (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        yield* story.restart;
        const take = { _tag: "takeControl", attempt: story.attempt(a) } as const;
        if (variant === "taken before Resume") {
          yield* story.command(take);
          yield* story.releaseQueue;
        } else if (variant === "taken after Resume before its start") {
          yield* story.releaseQueueNow;
          yield* story.commandNow(take);
          yield* story.quiet;
        } else if (variant === "taken while the wake's session opens") {
          story.held.hooks.beforeOpen = Effect.suspend(() => {
            story.held.hooks.beforeOpen = Effect.void;
            return story.commandNow(take);
          });
          yield* story.releaseQueue;
        } else {
          yield* story.setMode("plan");
          yield* story.releaseQueue;
          yield* story.command(take);
          yield* story.setMode("default");
        }
        assert.deepEqual(yield* story.sent, [plan]);
        yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
        assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      }),
    );

  wakeRow(
    "sends the open half of a batch released while a person held the other task",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        const b = yield* story.finish("b");
        yield* story.restart;
        yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, story.review(b)]);
        yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
        yield* story.endTurn;
        assert.deepEqual(yield* story.sent, [plan, story.review(b), story.review(a)]);
      }),
    { tasks: ["a", "b"] },
  );

  wakeRow("retires a released wake whose decision a person took while holding the task", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.restart;
      yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
      yield* story.releaseQueue;
      yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
      yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
      assert.deepEqual(yield* story.sent, [plan]);
      assert.deepEqual(
        (yield* story.wakeRuns).map((run) => run.status),
        ["cancelled"],
      );
    }),
  );

  // t52-5: the contract counts a dropped prompt as undelivered.
  wakeRow("sends a decision again after the lead's provider dropped its wake", (story) =>
    Effect.gen(function* () {
      yield* story.endTurn;
      const a = yield* story.finish("a");
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      yield* story.dropTurn;
      yield* story.restart;
      yield* story.restart;
      // The next wake waits for a release, so a provider that keeps dropping it cannot loop.
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      yield* story.personSays("Check the tests first");
      yield* story.endTurn;
      assert.deepEqual(
        (yield* story.sent).filter((text) => text === story.review(a)),
        [story.review(a), story.review(a)],
      );
    }),
  );

  // t52-6: a restart between the provider taking a wake and the server recording its turn.
  wakeRow("resends a wake at most once when a restart cut it after its provider took it", (story) =>
    Effect.gen(function* () {
      yield* story.endTurn;
      story.held.hooks.lose = (event) =>
        event.type === "provider_turn.updated" && event.providerTurn.status === "running";
      const a = yield* story.finish("a");
      story.held.hooks.lose = () => false;
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      yield* story.restart;
      // The server cannot tell this from a wake the provider never took: one resend per cut.
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a), story.review(a)]);
      yield* story.endTurn;
      yield* story.restart;
      yield* story.restart;
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a), story.review(a)]);
      // The lead acts on both copies: the second request changes nothing and wakes no one.
      const lead = { kind: "agent", id: story.team.threadId } as const;
      const requestChanges = {
        _tag: "review",
        review: { result: a, verdict: "changes-requested" },
      } as const;
      yield* story.command(requestChanges, lead);
      const once = yield* story.team.task("a");
      yield* story.command(requestChanges, lead);
      const twice = yield* story.team.task("a");
      assert.equal(twice.rejectionCount, 1);
      assert.deepEqual(twice.review, once.review);
      // A person's second acceptance of the same commit is refused.
      yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
      yield* story.command({ _tag: "accept", result: a });
      const second = yield* Effect.flip(
        story.team.command(story.server().execution, { _tag: "accept", result: a }, story.human),
      );
      assert.isTrue(isTeamleadError(second) && second.code === "invalid-transition");
      yield* story.restart;
      assert.lengthOf(
        (yield* story.sent).filter((text) => text === story.review(a)),
        2,
      );
    }),
  );

  // t55-1: a wake the queue passed over while a person held another task.
  const passedOver = [
    "held task open",
    "plan mode ended first",
    "held task approved",
    "held task rejected",
  ] as const;
  for (const variant of passedOver)
    wakeRow(
      `sends a decision owed while a person held another task: ${variant}`,
      (story) =>
        Effect.gen(function* () {
          const a = yield* story.finish("a");
          if (variant === "plan mode ended first") yield* story.setMode("plan");
          yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
          yield* story.endTurn;
          if (variant === "plan mode ended first") yield* story.setMode("default");
          if (variant === "held task approved" || variant === "held task rejected")
            yield* story.command({
              _tag: "review",
              review: {
                result: a,
                verdict: variant === "held task approved" ? "approved" : "changes-requested",
              },
            });
          assert.deepEqual(yield* story.sent, [plan]);
          const b = yield* story.finish("b");
          assert.deepEqual(yield* story.sent, [plan, story.review(b)]);
        }),
      { tasks: ["a", "b"] },
    );

  wakeRow(
    "sends a correction a person asked for after Resume while they held another task",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        const b = yield* story.finish("b");
        yield* story.command({ _tag: "review", review: { result: b, verdict: "approved" } });
        yield* story.restart;
        yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan]);
        yield* story.command({
          _tag: "review",
          review: { result: b, verdict: "changes-requested" },
        });
        assert.deepEqual(yield* story.sent, [
          plan,
          `- b: changes were requested on attempt ${b.attemptId}. Retry with notes, or revise.`,
        ]);
      }),
    { tasks: ["a", "b"] },
  );

  // t55-2: a command that failed after its check committed a newer result.
  const staleCommands = [
    "a person approves",
    "a person accepts after approving",
    "the lead requests changes",
    "a person assigns a reviewer",
  ] as const;
  for (const variant of staleCommands)
    wakeRow(`sends the newer result a stale command found: ${variant}`, (story) =>
      Effect.gen(function* () {
        yield* story.endTurn;
        const a = yield* story.finish("a");
        yield* story.endTurn;
        assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
        if (variant === "a person accepts after approving")
          yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
        // The worker commits again after its run ended, which no event announces.
        const cwd = yield* story.team.worktree("a");
        yield* story.team.write("new.txt", "new result\n")(cwd);
        const newer = { ...a, resultSha: yield* story.team.head(cwd) };
        const action: TeamleadCommand["action"] =
          variant === "a person approves"
            ? { _tag: "review", review: { result: a, verdict: "approved" } }
            : variant === "a person accepts after approving"
              ? { _tag: "accept", result: a }
              : variant === "the lead requests changes"
                ? { _tag: "review", review: { result: a, verdict: "changes-requested" } }
                : { _tag: "attachReviewer", result: a, policy: story.team.review };
        const failure = yield* Effect.flip(
          story.team.command(
            story.server().execution,
            action,
            variant === "the lead requests changes"
              ? { kind: "agent", id: story.team.threadId }
              : story.human,
          ),
        );
        assert.isTrue(isTeamleadError(failure) && failure.code === "stale-result");
        yield* story.quiet;
        assert.deepEqual(yield* story.sent, [plan, story.review(a), story.review(newer)]);
      }),
    );

  // t55-3: a pending verdict leaves the review to a person.
  const pendingBy = ["the lead before its wake", "the lead after its wake", "a person"] as const;
  for (const by of pendingBy)
    wakeRow(`keeps a result with a pending verdict for a person: ${by}`, (story) =>
      Effect.gen(function* () {
        const told = by === "the lead after its wake";
        if (told) yield* story.endTurn;
        const a = yield* story.finish("a");
        yield* story.command(
          {
            _tag: "review",
            review: { result: a, verdict: "pending", summary: "Please check this result." },
          },
          by === "a person" ? story.human : { kind: "agent", id: story.team.threadId },
        );
        yield* story.endTurn;
        yield* story.restart;
        yield* story.restart;
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, told ? [plan, story.review(a)] : [plan]);
        const session = yield* story.team.session;
        const task = session.tasks.find((t) => t.taskId === a.taskId)!;
        const { plan: stored } = story.team;
        // Needs you shows the person's Review item; the lead is not asked again.
        assert.equal(teamleadOutcome(task, stored.tasks[0], stored.limits)?.kind, "review");
        assert.deepEqual(teamleadProgress(session, stored).tasks.get(task.taskId), {
          kind: "user",
        });
      }),
    );

  // A resent wake lists what the lead recorded since the wake was first sent.
  const resentHeader =
    "This repeats a message that may not have reached you. Since it was first sent, you recorded:";
  const resent = (decisions: string, ...actions: readonly string[]) =>
    [decisions, resentHeader, ...actions.map((action) => `- ${action}`)].join("\n");
  const correction = (result: TeamleadResultRef) =>
    `- ${result.taskId}: changes were requested on attempt ${result.attemptId}. Retry with notes, or revise.`;
  const lead = (story: Effect.Success<ReturnType<typeof wakeStory>>) =>
    ({ kind: "agent", id: story.team.threadId }) as const;
  const commandAs = (
    story: Effect.Success<ReturnType<typeof wakeStory>>,
    commandId: string,
    expectedRevision: number,
    action: TeamleadCommand["action"],
  ) =>
    story
      .server()
      .execution.command(
        { scope: story.team.owner, commandId: CommandId.make(commandId), expectedRevision, action },
        lead(story),
      );
  // The lead's provider takes the wakes this starts, and the server never records that.
  const losingAcceptance = <A, E, R>(
    story: Effect.Success<ReturnType<typeof wakeStory>>,
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.suspend(() => {
      story.held.hooks.lose = (event) =>
        event.type === "provider_turn.updated" && event.providerTurn.status === "running";
      return effect;
    }).pipe(Effect.ensuring(Effect.sync(() => (story.held.hooks.lose = () => false))));
  const rejected = Effect.fn("Story.rejected")(function* (
    story: Effect.Success<ReturnType<typeof wakeStory>>,
  ) {
    const a = yield* story.finish("a");
    yield* story.command({ _tag: "review", review: { result: a, verdict: "changes-requested" } });
    return a;
  });
  const reviseA = (brief: string) =>
    ({
      _tag: "revise",
      edits: [{ _tag: "update", taskId: TeamleadTaskId.make("a"), brief }],
    }) as const;

  // t59-1, t72-3: a repeated edit list is a new edit like any other. The resent wake lists what the
  // lead already recorded, so the lead can see it.
  wakeRow("applies an edit list the lead repeats for a resent wake as a new edit", (story) =>
    Effect.gen(function* () {
      const b = TeamleadTaskId.make("b");
      const c = TeamleadTaskId.make("c");
      const added = (taskId: TeamleadTaskId) =>
        ({
          _tag: "add",
          task: {
            taskId,
            title: taskId,
            brief: `Write ${taskId}.`,
            dependsOn: [TeamleadTaskId.make("a")],
            worker: story.team.worker,
          },
        }) as const;
      const additions = { _tag: "revise", edits: [added(b), added(c)] } as const;
      const moves = {
        _tag: "revise",
        edits: [
          { _tag: "update", taskId: c, before: b },
          { _tag: "update", taskId: b, before: TeamleadTaskId.make("a") },
        ],
      } as const;
      // The current plan version and its task order.
      const order = Effect.gen(function* () {
        const session = yield* story.team.session;
        const stored = yield* (yield* Store.TeamleadProjectionStore).getPlan(session);
        return `${session.planVersion}: ${stored?.tasks.map((t) => t.taskId).join(" ")}`;
      });
      const a = yield* rejected(story);
      // b and c wait for a, so neither starts.
      yield* story.command(additions, lead(story));
      yield* losingAcceptance(story, story.endTurn);
      yield* story.command(moves, lead(story));
      assert.equal(yield* order, "3: b a c");
      yield* story.restart;
      yield* story.releaseQueue;
      const listed = resent(correction(a), "revise to plan version 3: update c, update b");
      assert.deepEqual(yield* story.sent, [plan, correction(a), listed]);
      const { revision } = yield* story.team.session;
      const repeat = yield* commandAs(story, "moves-again", revision, moves);
      assert.equal(repeat.revision, revision + 1);
      assert.equal(yield* order, "4: c b a");
      // Adding a task the plan has fails as it does for any addition.
      const addedAgain = yield* Effect.flip(
        commandAs(story, "additions-again", repeat.revision, additions),
      );
      assert.isTrue(isTeamleadError(addedAgain) && addedAgain.code === "invalid-transition");
      assert.equal(yield* order, "4: c b a");
      // The repeat keeps its receipt, and its id stays bound to it.
      yield* story.restart;
      assert.deepEqual(yield* commandAs(story, "moves-again", revision, moves), repeat);
      const reused = yield* Effect.flip(
        commandAs(story, "moves-again", repeat.revision, reviseA("Fix the other test.")),
      );
      assert.isTrue(isTeamleadError(reused) && reused.code === "command-conflict");
    }),
  );

  // t61-2: the third delivery of a correction, after two cuts each after the provider took it.
  wakeRow("sends a correction once more for each of two cuts after the provider took it", (story) =>
    Effect.gen(function* () {
      const a = yield* rejected(story);
      yield* losingAcceptance(story, story.endTurn);
      yield* story.command(reviseA("Fix the array test."), lead(story));
      yield* story.restart;
      yield* losingAcceptance(story, story.releaseQueue);
      yield* story.restart;
      yield* story.releaseQueue;
      yield* story.command(reviseA("Fix the array test."), lead(story));
      assert.equal((yield* story.team.session).planVersion, 3);
      const listed = resent(correction(a), "revise to plan version 2: update a");
      assert.deepEqual(yield* story.sent, [plan, correction(a), listed, listed]);
      yield* story.endTurn;
      yield* story.restart;
      yield* story.releaseQueue;
      assert.lengthOf(yield* story.sent, 4);
    }),
  );

  // t61-2: a resend carries only what is still owed, with what the lead did since.
  wakeRow(
    "sends a resent wake only the decisions still owed, listing the lead's earlier actions",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        const b = yield* story.finish("b");
        yield* losingAcceptance(story, story.endTurn);
        const both = [story.review(a), story.review(b)].join("\n");
        assert.deepEqual(yield* story.sent, [plan, both]);
        yield* story.command(
          {
            _tag: "review",
            review: { result: a, verdict: "changes-requested", summary: "Fix the array tests." },
          },
          lead(story),
        );
        yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
        yield* story.restart;
        yield* losingAcceptance(story, story.releaseQueue);
        yield* story.restart;
        yield* story.releaseQueue;
        const listed = resent(
          story.review(b),
          `review a attempt ${a.attemptId} at ${a.resultSha}: changes-requested. Fix the array tests.`,
        );
        assert.deepEqual(yield* story.sent, [plan, both, listed, listed]);
        assert.equal((yield* story.team.task("a")).review?.verdict, "approved");
      }),
    { tasks: ["a", "b"] },
  );

  // t59-3: without repeat detection, a decide the lead repeats is a new entry with its own receipt.
  wakeRow("records a decision the lead repeats for a resent wake under its own receipt", (story) =>
    Effect.gen(function* () {
      const decide = {
        _tag: "decide",
        decision: {
          taskId: TeamleadTaskId.make("a"),
          summary: "Repair the tests",
          rationale: "Required.",
        },
      } as const;
      yield* story.endTurn;
      const a = yield* losingAcceptance(story, story.finish("a"));
      yield* story.command(decide, lead(story));
      yield* story.restart;
      yield* story.releaseQueue;
      const revision = (yield* story.team.session).revision;
      const repeat = yield* commandAs(story, "dup", revision, decide);
      assert.equal(repeat.revision, revision + 1);
      yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
      assert.deepEqual(yield* commandAs(story, "dup", revision, decide), repeat);
      const reused = yield* Effect.flip(
        commandAs(story, "dup", revision, {
          _tag: "review",
          review: { result: a, verdict: "changes-requested" },
        }),
      );
      assert.isTrue(isTeamleadError(reused) && reused.code === "command-conflict");
      const store = yield* Store.TeamleadProjectionStore;
      const decisions = (yield* store.history({
        scope: story.team.owner,
        limit: 50,
      })).entries.filter(
        ({ change }) => change._tag === "command" && change.action._tag === "decide",
      );
      assert.lengthOf(decisions, 2);
      assert.deepEqual(yield* story.sent, [
        plan,
        story.review(a),
        resent(story.review(a), "decide a: Repair the tests"),
      ]);
    }),
  );

  // t69-2: a review that changes nothing keeps its receipt, bound to its id alone.
  wakeRow("keeps the receipt of a review the lead repeats unchanged", (story) =>
    Effect.gen(function* () {
      yield* story.endTurn;
      const a = yield* losingAcceptance(story, story.finish("a"));
      yield* story.restart;
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a), story.review(a)]);
      const pending = {
        _tag: "review",
        review: { result: a, verdict: "pending", summary: "check this" },
      } as const;
      yield* story.command(pending, lead(story));
      const { revision } = yield* story.team.session;
      const repeat = yield* commandAs(story, "dup", revision, pending);
      assert.equal(repeat.revision, revision);
      yield* story.command(
        {
          _tag: "decide",
          decision: { taskId: TeamleadTaskId.make("a"), summary: "Wait", rationale: "Pending." },
        },
        lead(story),
      );
      yield* story.restart;
      assert.deepEqual(yield* commandAs(story, "dup", revision, pending), repeat);
      const approve = { _tag: "review", review: { result: a, verdict: "approved" } } as const;
      const { revision: current } = yield* story.team.session;
      const byPerson = yield* Effect.flip(
        story.server().execution.command(
          {
            scope: story.team.owner,
            commandId: CommandId.make("dup"),
            expectedRevision: current,
            action: approve,
          },
          story.human,
        ),
      );
      assert.isTrue(isTeamleadError(byPerson) && byPerson.code === "command-conflict");
      assert.equal((yield* story.team.task("a")).review?.verdict, "pending");
      assert.deepEqual(yield* commandAs(story, "dup", revision, pending), repeat);
      const reviews = (yield* (yield* Store.TeamleadProjectionStore).history({
        scope: story.team.owner,
        limit: 50,
      })).entries.filter(
        ({ change }) => change._tag === "command" && change.action._tag === "review",
      );
      assert.lengthOf(reviews, 1);
    }),
  );

  // t74-4: a person's approval repeated after acceptance is the recorded verdict, not a change.
  for (const restart of [false, true] as const)
    wakeRow(
      `keeps an accepted result when a person repeats its approval${restart ? " after a restart" : ""}`,
      (story) =>
        Effect.gen(function* () {
          const a = yield* story.finish("a");
          const approval = {
            _tag: "review",
            review: { result: a, verdict: "approved", summary: "review tested" },
          } as const;
          const asPerson = (commandId: string, expectedRevision: number) =>
            story.server().execution.command(
              {
                scope: story.team.owner,
                commandId: CommandId.make(commandId),
                expectedRevision,
                action: approval,
              },
              story.human,
            );
          yield* asPerson("first", (yield* story.team.session).revision);
          yield* story.command({ _tag: "accept", result: a });
          if (restart) yield* story.restart;
          const { revision } = yield* story.team.session;
          const repeat = yield* asPerson("rep", revision);
          assert.equal(repeat.revision, revision);
          assert.deepEqual(yield* asPerson("rep", revision), repeat);
          assert.deepEqual((yield* story.team.task("a")).acceptedResult, a);
          const reviews = (yield* (yield* Store.TeamleadProjectionStore).history({
            scope: story.team.owner,
            limit: 50,
          })).entries.filter(
            ({ change }) => change._tag === "command" && change.action._tag === "review",
          );
          assert.lengthOf(reviews, 1);
        }),
    );

  // t69-5: a resend lists only what the lead recorded after the wake was first sent.
  wakeRow("lists no action the lead recorded before a resent wake was first sent", (story) =>
    Effect.gen(function* () {
      const a = yield* story.finish("a");
      yield* story.command(
        {
          _tag: "decide",
          decision: {
            taskId: TeamleadTaskId.make("a"),
            summary: "Repair the tests",
            rationale: "Required.",
          },
        },
        lead(story),
      );
      yield* losingAcceptance(story, story.endTurn);
      yield* story.restart;
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a), story.review(a)]);
    }),
  );

  // The database as a server before TeamLead wakes left it, with a's completion sent to the lead.
  // What a server before TeamLead wakes queued for the lead when a's worker finished, as
  // ProviderContinuationService dispatches it. This server forms no completion cohort for a TeamLead
  // worker, so the 153 database below gets the message's delegated-completion link.
  const legacyMessage = MessageId.make("legacy-completion");
  const sendLegacyCompletion = (story: Effect.Success<ReturnType<typeof wakeStory>>) =>
    Effect.gen(function* () {
      const { delegationId } = (yield* story.team.task("a")).currentAttempt!;
      const text = `Delegated task ${delegationId} reached a terminal state. Use task_status with taskId ${delegationId} to read the result.`;
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("legacy-completion"),
        threadId: story.team.threadId,
        messageId: legacyMessage,
        text,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
      });
      return text;
    });
  // The database as a server before TeamLead wakes left it, with a's completion sent to the lead,
  // or still queued for it: then a's delivery is claimed and the plan run's cohort holds the message,
  // which can also name an ordinary task of the lead.
  const ordinaryTask = "ordinary-task";
  const upgradedFromBeforeWakes = (
    story: Effect.Success<ReturnType<typeof wakeStory>>,
    completion: "sent" | "queued" | "queued with an ordinary task" = "sent",
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { delegationId } = (yield* story.team.task("a")).currentAttempt!;
      const lead = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
        story.team.threadId,
      );
      const [planRun] = lead.runs.toSorted((x, y) => x.ordinal - y.ordinal);
      yield* story.restartWith(
        Effect.gen(function* () {
          yield* sql`DROP TABLE teamlead_wakes`;
          yield* sql`DROP TABLE IF EXISTS teamlead_receipts`;
          yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN owed_json`;
          yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN delivery_sequence`;
          yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN hold`;
          yield* sql`ALTER TABLE teamlead_sessions DROP COLUMN wake_release`;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 154`;
          yield* sql`UPDATE teamlead_sessions SET launchable = 0`;
          // Its flags say delivered whatever the lead's provider did, so they prove nothing.
          const state = completion === "sent" ? "delivered" : "claimed";
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET completion_delivery_state = ${state},
              payload_json = json_set(payload_json, '$.completionDelivery',
                json_object('state', ${state}, 'observedByRunId', NULL))
            WHERE subagent_id = ${delegationId}`;
          const taskIds = JSON.stringify(
            completion === "queued with an ordinary task"
              ? [delegationId, ordinaryTask]
              : [delegationId],
          );
          // A finished ordinary delegation of the lead, as a's but in a thread of its own.
          if (completion === "queued with an ordinary task")
            yield* sql`INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
                child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json,
                completion_delivery_state)
              SELECT ${ordinaryTask}, thread_id, run_id, parent_node_id, provider,
                provider_thread_id, 'ordinary-child', origin, status, started_at, completed_at,
                updated_at, json_set(payload_json, '$.id', ${ordinaryTask},
                  '$.childThreadId', 'ordinary-child', '$.title', 'Ordinary work'),
                completion_delivery_state
              FROM orchestration_v2_projection_subagents WHERE subagent_id = ${delegationId}`;
          if (completion !== "sent")
            yield* sql`UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(payload_json, '$.delegatedCompletion',
                json_object('disposition', 'open', 'nextGeneration', 2, 'delivery',
                  json_object('generation', 1, 'messageId', ${legacyMessage},
                    'taskIds', json(${taskIds}))))
              WHERE run_id = ${planRun!.id}`;
          yield* sql`UPDATE orchestration_v2_projection_messages
            SET payload_json = json_set(payload_json, '$.delegatedCompletion',
              json_object('parentRunId', ${planRun!.id}, 'generation', 1,
                'taskIds', json(${taskIds})))
            WHERE message_id = ${legacyMessage}`;
          assert.deepEqual((yield* runMigrations())[0], [154, "TeamleadWakes"]);
        }),
      );
    });
  // The worker commits again; a person's approval of the older commit finds the newer one.
  const committedAgain = Effect.fn("Story.committedAgain")(function* (
    story: Effect.Success<ReturnType<typeof wakeStory>>,
    a: TeamleadResultRef,
  ) {
    const cwd = yield* story.team.worktree("a");
    yield* story.team.write("new.txt", "new result\n")(cwd);
    const newer = { ...a, resultSha: yield* story.team.head(cwd) };
    const stale = yield* Effect.flip(
      story.team.command(
        story.server().execution,
        { _tag: "review", review: { result: a, verdict: "approved" } },
        story.human,
      ),
    );
    assert.isTrue(isTeamleadError(stale) && stale.code === "stale-result");
    yield* story.quiet;
    return newer;
  });

  // t69-1: an upgrade from before TeamLead wakes knew one result of a's attempt, and only that one.
  wakeRow(
    "sends a review of a later commit after an upgrade that knew an earlier one",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        yield* story.endTurn;
        const legacy = yield* sendLegacyCompletion(story);
        yield* story.quiet;
        yield* story.endTurn;
        assert.deepEqual(yield* story.sent, [plan, legacy]);
        yield* upgradedFromBeforeWakes(story);
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, legacy]);
        const newer = yield* committedAgain(story, a);
        yield* story.restart;
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, legacy, story.review(newer)]);
      }),
    { stopsBeforeWake: true },
  );

  // t72-1: the commit changed before the upgrade, so the completion the lead was sent named another.
  wakeRow(
    "sends a review of a commit made before an upgrade whose lead was sent an earlier one",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        yield* story.endTurn;
        const legacy = yield* sendLegacyCompletion(story);
        yield* story.quiet;
        yield* story.endTurn;
        const newer = yield* committedAgain(story, a);
        assert.deepEqual(yield* story.sent, [plan, legacy]);
        yield* upgradedFromBeforeWakes(story);
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, legacy, story.review(newer)]);
        yield* story.restart;
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, legacy, story.review(newer)]);
      }),
    { stopsBeforeWake: true },
  );

  // t74-1: a completion sent before the upgrade that the lead's provider refused, never got or
  // dropped told the lead nothing, whatever its delivery flags say.
  for (const outcome of ["refused", "cut", "dropped"] as const)
    wakeRow(
      `sends a review after an upgrade whose lead's provider ${outcome === "cut" ? "never got" : outcome} the completion`,
      (story) =>
        Effect.gen(function* () {
          const a = yield* story.finish("a");
          yield* story.endTurn;
          if (outcome === "refused") story.held.hooks.beforeStart = refuseOnce(story);
          let legacy: string | undefined;
          if (outcome === "cut") {
            // The server stops as the lead's provider is about to take it.
            yield* story.cutAtProvider(
              sendLegacyCompletion(story).pipe(Effect.andThen(story.quiet)),
            );
          } else {
            legacy = yield* sendLegacyCompletion(story);
            yield* story.quiet;
            if (outcome === "dropped") {
              yield* story.dropTurn;
            }
          }
          const before = outcome === "dropped" ? [plan, legacy!] : [plan];
          assert.deepEqual(yield* story.sent, before);
          yield* upgradedFromBeforeWakes(story);
          yield* story.releaseQueue;
          assert.deepEqual(yield* story.sent, [...before, story.review(a)]);
          yield* story.restart;
          yield* story.releaseQueue;
          assert.deepEqual(yield* story.sent, [...before, story.review(a)]);
        }),
      { stopsBeforeWake: true },
    );

  // t76-1: a completion a server before TeamLead wakes queued for the lead and never started is
  // withdrawn as the upgraded server starts. The lead is woken once for what is still owed.
  for (const result of ["accepted", "without a commit", "open in plan mode", "open"] as const)
    wakeRow(
      `withdraws a completion queued before an upgrade for a result ${result}`,
      (story) =>
        Effect.gen(function* () {
          yield* story.endTurn;
          const a = yield* story.finish("a", result !== "without a commit");
          if (result === "open in plan mode") yield* story.setMode("plan");
          // A person's message starts, and the completion queues behind it.
          yield* story.personSaysNow("Continue with this");
          const legacy = yield* sendLegacyCompletion(story);
          yield* story.quiet;
          if (result === "accepted") {
            yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
            yield* story.command({ _tag: "accept", result: a });
          }
          assert.lengthOf(yield* story.rawSent, 2);
          yield* upgradedFromBeforeWakes(story, "queued");
          assert.lengthOf(yield* story.rawSent, 2);
          if (result === "open in plan mode") yield* story.setMode("default");
          // The restart cut the person's turn, so a message releases what waits.
          yield* story.personSays("Check the tests");
          yield* story.endTurn;
          if (result.startsWith("open")) yield* story.endTurn;
          const raw = yield* story.rawSent;
          assert.isFalse(raw.some((text) => text.includes(legacy)));
          assert.lengthOf(
            raw.filter((text) => text.includes(story.review(a))),
            result.startsWith("open") ? 1 : 0,
          );
          assert.lengthOf(raw, result.startsWith("open") ? 4 : 3);
          const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
            story.team.threadId,
          );
          assert.equal(
            runs.find((run) => run.userMessageId === legacyMessage)?.status,
            "cancelled",
          );
        }),
      { stopsBeforeWake: true },
    );

  // t76-1: a queued completion that also named an ordinary task of the lead keeps naming that one.
  wakeRow(
    "keeps the ordinary task of a completion queued before an upgrade",
    (story) =>
      Effect.gen(function* () {
        yield* story.endTurn;
        const a = yield* story.finish("a");
        const { delegationId } = (yield* story.team.task("a")).currentAttempt!;
        yield* story.personSaysNow("Continue with this");
        yield* sendLegacyCompletion(story);
        yield* story.quiet;
        yield* upgradedFromBeforeWakes(story, "queued with an ordinary task");
        // The restart cut the person's turn; Resume lets what waits go, one turn at a time.
        yield* story.releaseQueue;
        const namesA = (text: string) =>
          text.includes("Delegated task") && text.includes(delegationId);
        assert.isFalse((yield* story.rawSent).some(namesA));
        yield* story.endTurn;
        yield* story.endTurn;
        const raw = (yield* story.rawSent).slice(2);
        assert.lengthOf(raw, 2);
        // The completion names only the ordinary task, and a's result is owed once, through a wake.
        const completion = raw.find((text) => text.includes("Delegated task")) ?? "";
        assert.include(completion, `Delegated task ${ordinaryTask} (Ordinary work)`);
        assert.isFalse(namesA(completion));
        assert.lengthOf(
          raw.filter((text) => text.includes(story.review(a))),
          1,
        );
      }),
    { stopsBeforeWake: true },
  );

  // t82-1: a completion a server before TeamLead wakes sent that the lead's provider never kept is
  // not replayed by the composer's Resume: the Resume is a prompted turn, and only a wake presents
  // what is still owed.
  for (const cut of ["starting", "running", "dropped"] as const)
    for (const result of ["accepted", "open"] as const)
      wakeRow(
        `resumes a lead whose pre-upgrade completion was cut ${cut} without replaying it: ${result}`,
        (story) =>
          Effect.gen(function* () {
            yield* story.endTurn;
            const a = yield* story.finish("a");
            if (cut === "starting") yield* sendLegacyCompletion(story);
            else if (cut === "running")
              yield* story.cutAtProvider(
                sendLegacyCompletion(story).pipe(Effect.andThen(story.quiet)),
              );
            else {
              yield* sendLegacyCompletion(story);
              yield* story.quiet;
              yield* story.dropTurn;
            }
            yield* upgradedFromBeforeWakes(story, cut === "dropped" ? "sent" : "queued");
            if (result === "accepted") {
              yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
              yield* story.command({ _tag: "accept", result: a });
              assert.deepEqual(yield* owedTasks(story), []);
            }
            const before = (yield* story.rawSent).length;
            yield* story.resume;
            yield* story.endTurn;
            if (result === "open") yield* story.endTurn;
            // What each new turn asks, after any context the turn start puts before it.
            const active = (yield* story.rawSent)
              .slice(before)
              .map((text) => text.split("User message:\n").at(-1)!);
            assert.isFalse(active.some((text) => text.includes("Delegated task")));
            assert.lengthOf(
              active.filter((text) => text.includes(story.review(a))),
              result === "open" ? 1 : 0,
            );
            assert.lengthOf(active, result === "open" ? 2 : 1);
          }),
        { stopsBeforeWake: true },
      );

  // t61-1: an edit the lead makes on a decision's first delivery is its own.
  wakeRow("applies an edit the lead makes on a decision's first delivery", (story) =>
    Effect.gen(function* () {
      const a = yield* rejected(story);
      // The correction's start is refused before its prompt; a person's message releases it.
      story.held.hooks.beforeStart = refuseOnce(story);
      yield* story.endTurn;
      assert.deepEqual(yield* story.sent, [plan]);
      yield* story.personSays("Update the brief");
      yield* story.command(reviseA("Check alpha"), lead(story));
      yield* story.command(reviseA("Check beta"), lead(story));
      yield* story.endTurn;
      yield* story.command(reviseA("Check alpha"), lead(story));
      const { planVersion } = yield* story.team.session;
      assert.equal(planVersion, 4);
      const store = yield* Store.TeamleadProjectionStore;
      const latest = yield* store.getPlan({ scope: story.team.owner, planVersion });
      assert.equal(latest?.tasks.find((task) => task.taskId === "a")?.brief, "Check alpha");
      // The refused start never reached the provider, so this first delivery lists nothing.
      const sent = yield* story.sent;
      assert.lengthOf(sent, 3);
      assert.include(sent[1], "Update the brief");
      assert.equal(sent[2], correction(a));
    }),
  );

  // t61-4: a correction answers one recorded rejection of one commit.
  wakeRow(
    "sends a correction for a rejection of a newer commit the lead had not rejected",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        // Before its wake starts, the lead rejects the commit itself and a person approves it.
        yield* story.command(
          { _tag: "review", review: { result: a, verdict: "changes-requested" } },
          lead(story),
        );
        yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
        yield* story.endTurn;
        assert.deepEqual(yield* story.sent, [plan]);
        // The worker commits again; a stale review finds the newer commit, which the lead reviews.
        const cwd = yield* story.team.worktree("a");
        yield* story.team.write("new.txt", "new result\n")(cwd);
        const newer = { ...a, resultSha: yield* story.team.head(cwd) };
        const stale = yield* Effect.flip(
          story.team.command(
            story.server().execution,
            { _tag: "review", review: { result: a, verdict: "approved" } },
            story.human,
          ),
        );
        assert.isTrue(isTeamleadError(stale) && stale.code === "stale-result");
        yield* story.quiet;
        assert.deepEqual(yield* story.sent, [plan, story.review(newer)]);
        yield* story.endTurn;
        yield* story.command({
          _tag: "review",
          review: { result: newer, verdict: "changes-requested", summary: "A different failure" },
        });
        yield* story.restart;
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, story.review(newer), correction(newer)]);
      }),
  );
  wakeRow(
    "sends a correction for a rejection that follows an approval of the same commit",
    (story) =>
      Effect.gen(function* () {
        yield* story.endTurn;
        const a = yield* story.finish("a");
        yield* story.command({
          _tag: "review",
          review: { result: a, verdict: "changes-requested" },
        });
        yield* story.endTurn;
        assert.deepEqual(yield* story.sent, [plan, story.review(a), correction(a)]);
        yield* story.endTurn;
        yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
        yield* story.command({
          _tag: "review",
          review: { result: a, verdict: "changes-requested" },
        });
        assert.deepEqual(yield* story.sent, [plan, story.review(a), correction(a), correction(a)]);
      }),
  );

  // t82-2: a person's fresh rejection at the correction limit is its own decision, which the lead
  // is sent once, though it already knew the limit its own rejection reached.
  wakeRow(
    "sends a fresh rejection at the correction limit once",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        yield* story.command(
          { _tag: "review", review: { result: a, verdict: "changes-requested" } },
          lead(story),
        );
        yield* story.endTurn;
        yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
        yield* story.command({
          _tag: "review",
          review: { result: a, verdict: "changes-requested", summary: "Still failing" },
        });
        yield* story.restart;
        yield* story.releaseQueue;
        const limit = `- a: attempt ${a.attemptId} reached the correction limit. Report it to the user and wait.`;
        assert.deepEqual(yield* story.sent, [plan, limit]);
      }),
    { correctionCycles: 0 },
  );

  // t59-2: a fresh verdict from the lead with new findings is its own.
  for (const verdict of ["changes-requested", "pending"] as const)
    wakeRow(`keeps the lead's updated ${verdict} findings`, (story) =>
      Effect.gen(function* () {
        yield* story.endTurn;
        const a = yield* story.finish("a");
        const review = (summary: string) =>
          ({ _tag: "review", review: { result: a, verdict, summary } }) as const;
        yield* story.command(review("Fix the first test."), lead(story));
        yield* story.endTurn;
        yield* story.personSays("Add the new failure to the review, too.");
        yield* story.command(review("Fix the first AND second tests."), lead(story));
        const task = yield* story.team.task("a");
        assert.equal(task.review?.summary, "Fix the first AND second tests.");
        if (verdict === "pending") return;
        yield* story.command(
          { _tag: "retry", attempt: story.attempt(a), notes: "Fix both." },
          lead(story),
        );
        assert.equal(
          (yield* story.team.task("a")).currentAttempt?.correction?.findings,
          "Fix the first AND second tests.",
        );
      }),
    );

  // t59-4: a wake nothing needs is retired, also in plan mode and across a restart.
  wakeRow(
    "starts a decision made after a restart once a resolved wake waited in plan mode",
    (story) =>
      Effect.gen(function* () {
        const a = yield* story.finish("a");
        yield* story.setMode("plan");
        yield* story.command({ _tag: "review", review: { result: a, verdict: "approved" } });
        yield* story.endTurn;
        yield* story.setMode("default");
        assert.deepEqual(
          (yield* story.wakeRuns).map((run) => run.status),
          ["cancelled"],
        );
        yield* story.restart;
        yield* story.command({
          _tag: "review",
          review: { result: a, verdict: "changes-requested" },
        });
        assert.deepEqual(yield* story.sent, [plan, correction(a)]);
      }),
  );

  // t59-5, t59-6, t61-6: Needs you holds only a decision the lead has not received.
  const holdOf = (story: Effect.Success<ReturnType<typeof wakeStory>>) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* Store.TeamleadProjectionStore;
      const session = yield* story.team.session;
      const projection = yield* orchestrator.getThreadProjection(story.team.threadId);
      const { owed } = yield* store.owedDecisions(story.team.owner);
      return teamleadLeadHold(
        teamleadProgress(session, story.team.plan),
        { ...projection, interactionMode: projection.thread.interactionMode },
        owed.map((decision) => decision.taskId),
      );
    });
  // What the panel reads: the snapshot names the tasks whose decision the lead has not received.
  const owedTasks = (story: Effect.Success<ReturnType<typeof wakeStory>>) =>
    Effect.flatMap(Store.TeamleadProjectionStore, (store) =>
      Effect.map(store.snapshot(story.team.owner), (snapshot) => snapshot.owed),
    );
  // t72-2: a subscription opened as a wake starts hears that a refusal left its decision owed, while
  // the runtime has not yet followed the lead's events, so Needs you offers the release.
  wakeRow("tells a subscription opened as a wake starts that its refusal left it owed", (story) =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* Store.TeamleadProjectionStore;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const effects = yield* OrchestrationEffectWorkerV2;
        const a = yield* story.finish("a");
        // The setting is off: the cut plan turn is not continued and the queue holds a's review.
        yield* story.restart;
        assert.deepEqual(yield* owedTasks(story), [a.taskId]);
        const received = yield* Ref.make<readonly TeamleadSnapshot[]>([]);
        const opened = yield* Deferred.make<void>();
        const scope = yield* Effect.scope;
        story.held.hooks.beforeStart = store.subscribe(story.team.owner).pipe(
          Stream.runForEach((update) =>
            update._tag === "snapshot"
              ? Ref.update(received, (all) => [...all, update]).pipe(
                  Effect.andThen(Deferred.succeed(opened, undefined)),
                )
              : Effect.void,
          ),
          Effect.forkIn(scope),
          Effect.andThen(Deferred.await(opened)),
          Effect.andThen(refuseOnce(story)),
        );
        const release = yield* story.delayLeadEvents;
        yield* story.releaseQueueNow;
        yield* effects.drain();
        yield* release;
        yield* story.quiet;
        // It heard the in-flight state, then the correction (and the replacement wake's hold).
        const snapshots = yield* Ref.get(received);
        assert.deepEqual(snapshots[0]?.owed, []);
        const latest = snapshots.at(-1)!;
        assert.deepEqual(latest.owed, [a.taskId]);
        for (const [index, snapshot] of snapshots.entries())
          if (index > 0)
            assert.isAbove(snapshot.sequence ?? 0, snapshots[index - 1]!.sequence ?? 0);
        const projection = yield* orchestrator.getThreadProjection(story.team.threadId);
        assert.equal(
          teamleadLeadHold(
            teamleadProgress(latest.session!, story.team.plan),
            { ...projection, interactionMode: projection.thread.interactionMode },
            latest.owed ?? [],
          ),
          "held",
        );
        yield* story.releaseQueue;
        assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      }),
    ),
  );
  // t76-3: the event that ends a wake without delivery makes its decision owed in its own commit,
  // so a snapshot read after it, before the runtime follows the event, already shows it.
  wakeRow("shows a dropped wake's decision as owed in the commit that ends it", (story) =>
    Effect.gen(function* () {
      const store = yield* Store.TeamleadProjectionStore;
      yield* story.endTurn;
      const a = yield* story.finish("a");
      assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
      const taken = yield* store.snapshot(story.team.owner);
      assert.deepEqual(taken.owed, []);
      const [wake] = yield* story.wakeRuns;
      const release = yield* story.delayLeadEvents;
      const afterSequence = yield* story.events.latestSequence();
      yield* story.held.endTurn(story.team.threadId, "dropped");
      yield* story.events
        .stream({ threadId: story.team.threadId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === wake!.id &&
              event.payload.status === "interrupted",
          ),
          Stream.runHead,
        );
      const dropped = yield* store.snapshot(story.team.owner);
      assert.deepEqual(dropped.owed, [a.taskId]);
      assert.isAbove(dropped.sequence ?? 0, taken.sequence ?? 0);
      yield* release;
      yield* story.quiet;
      // The provider dropped it before keeping it, so a release sends it once more.
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan, story.review(a), story.review(a)]);
    }),
  );
  wakeRow("names a message as the release of a lead's decisions held after a Stop", (story) =>
    Effect.gen(function* () {
      yield* story.endTurn;
      yield* story.stop;
      const { attemptId } = (yield* story.team.task("a")).currentAttempt!;
      const retry = `- a: attempt ${attemptId} interrupted. Retry with notes, or revise.`;
      assert.equal(yield* holdOf(story), "stopped");
      // Resume only lets the queue go: the Stop still holds the wake.
      yield* story.releaseQueue;
      assert.deepEqual(yield* story.sent, [plan]);
      assert.equal(yield* holdOf(story), "stopped");
      yield* story.personSays("Check the tests first");
      yield* story.endTurn;
      const sent = yield* story.sent;
      assert.lengthOf(sent, 3);
      assert.equal(sent[2], retry);
    }),
  );
  for (const hold of ["plan mode", "a restart"] as const)
    wakeRow(
      `shows no hold for a decision the provider already received: ${hold}`,
      (story) =>
        Effect.gen(function* () {
          yield* story.endTurn;
          const a = yield* story.finish("a");
          const b = yield* story.finish("b");
          if (hold === "plan mode") yield* story.setMode("plan");
          else yield* story.restart;
          yield* story.command({ _tag: "review", review: { result: b, verdict: "approved" } });
          assert.isUndefined(yield* holdOf(story));
          assert.deepEqual(
            (yield* story.wakeRuns).map((run) => run.status),
            [hold === "plan mode" ? "running" : "interrupted", "cancelled"],
          );
          if (hold === "plan mode") yield* story.setMode("default");
          else yield* story.releaseQueue;
          assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
        }),
      { tasks: ["a", "b"] },
    );
  for (const hold of ["plan mode", "a restart"] as const)
    wakeRow(
      `shows no hold for a received decision while a person holds another task: ${hold}`,
      (story) =>
        Effect.gen(function* () {
          yield* story.endTurn;
          const a = yield* story.finish("a");
          // The lead leaves a's review unanswered; b finishes during that turn and is taken.
          const b = yield* story.finish("b");
          yield* story.command({ _tag: "takeControl", attempt: story.attempt(b) });
          yield* story.endTurn;
          if (hold === "plan mode") yield* story.setMode("plan");
          else yield* story.restart;
          // b's wake stays queued for b's release, which is the person's own hold.
          assert.deepEqual(
            (yield* story.wakeRuns).map((run) => run.status),
            ["completed", "queued"],
          );
          assert.isUndefined(yield* holdOf(story));
          assert.deepEqual(yield* owedTasks(story), []);
          if (hold === "plan mode") yield* story.setMode("default");
          else yield* story.releaseQueue;
          assert.deepEqual(yield* story.sent, [plan, story.review(a)]);
          yield* story.command({ _tag: "releaseControl", attempt: story.attempt(b) });
          assert.deepEqual(yield* story.sent, [plan, story.review(a), story.review(b)]);
        }),
      { tasks: ["a", "b"] },
    );

  // t74-2, t76-2: a lead restored from the archive keeps what holds its wake and a person's pause
  // or release of it: it is held until released, waits for plan mode or a message after a Stop,
  // and a free or released lead is sent the decision once. A received one stays received, and
  // nothing starts while the lead is archived.
  const restored = [
    { state: "refused", hold: "held" },
    { state: "cut", hold: "held" },
    { state: "stopped", hold: "stopped" },
    { state: "plan mode", hold: "plan" },
    { state: "free", hold: undefined },
    { state: "received", hold: undefined },
    { state: "paused", hold: "held" },
    { state: "released", hold: "plan" },
  ] as const;
  // What the panel shows: the hold from the lead's thread and the snapshot's owed tasks.
  const panelHold = (story: Effect.Success<ReturnType<typeof wakeStory>>) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { session, owed } = yield* (yield* Store.TeamleadProjectionStore).snapshot(
        story.team.owner,
      );
      const projection = yield* orchestrator.getThreadProjection(story.team.threadId);
      return teamleadLeadHold(
        teamleadProgress(session!, story.team.plan),
        { ...projection, interactionMode: projection.thread.interactionMode },
        owed ?? [],
      );
    });
  // The client's archive and restore commands (`archiveThread`, `unarchiveThread`).
  const archiveCommand = (
    story: Effect.Success<ReturnType<typeof wakeStory>>,
    type: "thread.archive" | "thread.unarchive",
  ) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type,
        commandId: CommandId.make(`lead-${type}`),
        threadId: story.team.threadId,
      }),
    ).pipe(Effect.andThen(story.quiet));
  for (const { state, hold } of restored)
    wakeRow(
      `restores the hold and release of a lead restored from the archive: ${state}`,
      (story) =>
        Effect.gen(function* () {
          if (state === "refused") story.held.hooks.beforeStart = refuseOnce(story);
          if (state === "received") yield* story.endTurn;
          const a = yield* story.finish("a");
          if (state === "cut") yield* story.restart;
          else if (state === "stopped") {
            yield* story.stop;
            // The provider's turn the Stop interrupted ends too.
            yield* story.endTurn;
          } else if (state === "paused") {
            // The plan turn ends in plan mode; the restart pauses the queued wake, and leaving plan
            // mode leaves the pause.
            yield* story.setMode("plan");
            yield* story.endTurn;
            yield* story.restart;
            yield* story.setMode("default");
          } else if (state === "released") {
            // The restart cuts the plan turn, and Resume releases the wake, which waits for plan mode.
            yield* story.restart;
            yield* story.setMode("plan");
            yield* story.releaseQueue;
          } else {
            if (state === "plan mode") yield* story.setMode("plan");
            if (state !== "received") yield* story.endTurn;
          }
          const sent = yield* story.sent;
          assert.deepEqual(sent, state === "received" ? [plan, story.review(a)] : [plan]);
          assert.equal(yield* panelHold(story), hold);
          if (state === "received") yield* story.endTurn;
          yield* archiveCommand(story, "thread.archive");
          // A server that starts while the lead is archived starts nothing for it.
          if (state === "free" || state === "paused" || state === "released") yield* story.restart;
          assert.deepEqual(yield* story.sent, sent);
          yield* archiveCommand(story, "thread.unarchive");
          assert.equal(yield* panelHold(story), hold);
          // Only a free lead is sent its decision on restore.
          if (state !== "free") assert.deepEqual(yield* story.sent, sent);
          if (state === "refused" || state === "cut" || state === "paused")
            yield* story.releaseQueue;
          else if (state === "stopped") {
            yield* story.personSays("Check the tests first");
            yield* story.endTurn;
          } else if (state === "plan mode" || state === "released") yield* story.setMode("default");
          assert.deepEqual(
            (yield* story.sent).filter((text) => text === story.review(a)),
            [story.review(a)],
          );
        }),
      { stopsBeforeWake: state === "free" },
    );

  // t76-2: a pause stays the lead's through a restore while a person controls the task, until a
  // person releases it by Resume or by a message, which also releases a held queue.
  for (const release of ["Resume", "a message"] as const)
    wakeRow(
      `keeps a restored lead's pause while a person controls its task until ${release}`,
      (story) =>
        Effect.gen(function* () {
          const a = yield* story.finish("a");
          yield* story.setMode("plan");
          yield* story.endTurn;
          yield* story.restart;
          yield* story.setMode("default");
          yield* story.command({ _tag: "takeControl", attempt: story.attempt(a) });
          yield* archiveCommand(story, "thread.archive");
          yield* archiveCommand(story, "thread.unarchive");
          if (release === "a message") {
            yield* story.personSays("Check the tests first");
            yield* story.endTurn;
          }
          yield* story.command({ _tag: "releaseControl", attempt: story.attempt(a) });
          if (release === "Resume") {
            assert.deepEqual(yield* story.sent, [plan]);
            assert.equal(yield* panelHold(story), "held");
            yield* story.releaseQueue;
          }
          assert.deepEqual(
            (yield* story.sent).filter((text) => text === story.review(a)),
            [story.review(a)],
          );
        }),
    );

  // t74-3: a change of what holds the lead's decision moves the delivery sequence by itself.
  wakeRow("orders snapshots after each change of what holds the lead's decision", (story) =>
    Effect.gen(function* () {
      const store = yield* Store.TeamleadProjectionStore;
      const a = yield* story.finish("a");
      yield* story.setMode("plan");
      yield* story.endTurn;
      const read = Effect.all({
        hold: panelHold(story),
        snapshot: store.snapshot(story.team.owner),
      });
      const planned = yield* read;
      // The setting is off: the restart holds the lead's queue.
      yield* story.restart;
      const restarted = yield* read;
      // Resume lets the queue go, and the wake waits for plan mode again.
      yield* story.releaseQueue;
      const released = yield* read;
      const states = [planned, restarted, released];
      assert.deepEqual(
        states.map(({ hold }) => hold),
        ["plan", "held", "plan"],
      );
      for (const { snapshot } of states) {
        assert.equal(snapshot.session?.revision, planned.snapshot.session?.revision);
        assert.deepEqual(snapshot.owed, [a.taskId]);
      }
      assert.isAbove(restarted.snapshot.sequence ?? 0, planned.snapshot.sequence ?? 0);
      assert.isAbove(released.snapshot.sequence ?? 0, restarted.snapshot.sequence ?? 0);
      assert.deepEqual(yield* story.sent, [plan]);
    }),
  );

  // t55-5: the turn start of a wake reads earlier messages only after a Stop.
  const readsAtWakeStart: Tracer.AnySpan[] = [];
  const underWakeDecision = (span: Tracer.AnySpan | undefined): boolean =>
    span?._tag === "Span" &&
    (span.name === "ProviderTurnStartService.decideWake" ||
      underWakeDecision(Option.getOrUndefined(span.parent)));
  wakeRow(
    "reads no earlier messages to start a wake for a lead nobody stopped",
    (story) =>
      Effect.gen(function* () {
        yield* story.endTurn;
        for (const turn of [1, 2, 3, 4, 5, 6]) {
          yield* story.personSays(`Turn ${turn}`);
          yield* story.endTurn;
        }
        readsAtWakeStart.length = 0;
        const a = yield* story.finish("a");
        assert.deepEqual((yield* story.sent).slice(-2), ["Turn 6", story.review(a)]);
        assert.lengthOf(readsAtWakeStart, 0);
      }),
    {
      tracer: Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          if (
            options.name === "ProjectionStore.getMessagesById" &&
            underWakeDecision(Option.getOrUndefined(options.parent))
          )
            readsAtWakeStart.push(span);
          return span;
        },
      }),
    },
  );
});

// The server stops between committing a decision and queueing its wake, or the wake waits with
// a person's message. A person's message reaches the lead before the decision.
const personFirstRows = [
  { cut: "none", first: "decision" },
  { cut: "before the wake", first: "person" },
  { cut: "before the wake", first: "decision" },
] as const;
const personFirst = ({ cut, first }: { readonly cut: string; readonly first: string }) => {
  const held = heldProvider();
  const setup = teamleadLayer(false, false, held);
  return Effect.gen(function* () {
    const story = yield* wakeStory(setup, held, ["a"], cut === "before the wake");
    if (first === "person") yield* story.personSays("Check the tests first");
    const a = yield* story.finish("a");
    if (first === "decision") yield* story.personSays("Check the tests first");
    // The setting is off: the lead's cut turn is not continued and its queue is held.
    yield* story.restart;
    assert.deepEqual(yield* story.sent, [plan]);
    yield* story.releaseQueue;
    yield* story.endTurn;
    assert.deepEqual(yield* story.sent, [plan, "Check the tests first", story.review(a)]);
  }).pipe(Effect.provide(setup.layer), Effect.scoped);
};
const personFirstName =
  "sends a person's queued message before a lead wake: cut $cut, $first first";
it.live.each([{ cut: "none", first: "person" }] as const)(personFirstName, personFirst);
describe.skipIf(!personFirstRule)("with the person-first rule", () => {
  it.live.each(personFirstRows)(personFirstName, personFirst);
});
