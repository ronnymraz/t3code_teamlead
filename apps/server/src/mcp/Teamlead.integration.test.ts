import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as Landing from "../orchestration-v2/TeamleadLanding.ts";
import * as TeamleadDependencyInputs from "../orchestration-v2/TeamleadDependencyInputs.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ChildProcessSpawner } from "effect/process";
import {
  beforeMerge,
  beforePush,
  type PushGuard,
} from "../orchestration-v2/TeamleadLandingHooks.ts";
import { CommandReceiptStoreV2 } from "../orchestration-v2/CommandReceiptStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { SourceControlProviderKind } from "@t3tools/contracts";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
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
import * as Fiber from "effect/Fiber";
import * as QuestionReactor from "../orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as TeamleadRpc from "../orchestration-v2/TeamleadRpc.ts";
import * as TeamleadExecutionWorker from "../orchestration-v2/TeamleadExecutionWorker.ts";
import { continueRestartedRun } from "../orchestration-v2/RestartContinuation.ts";
import { ProviderRuntimeRecoveryService } from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as SqlClient from "effect/sql/SqlClient";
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
  layerWithoutLanding,
  WorkerRuntime,
  TeamleadExecution,
  type Workers,
} from "../orchestration-v2/TeamleadExecution.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { workerCommandId } from "../orchestration-v2/TeamleadExecution.ts";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  RunId,
  TurnItemId,
  RuntimeRequestId,
  type PullRequestMergeMethod,
  type TeamleadActor,
  type TeamleadCommand,
  type TeamleadResultRef,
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
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeProviderSession } from "../../testkit/PersistenceFixtures.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { checkoutMismatch } from "../orchestration-v2/TeamleadCheckout.ts";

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

interface TeamleadHooks {
  /** Wraps the worker runtime TeamLead execution uses. */
  readonly workers?: (workers: Omit<Workers, "environmentId">) => Omit<Workers, "environmentId">;
  /** Wraps the Git driver TeamLead execution's landing service reads workers with. */
  readonly landingGit?: (
    git: GitVcsDriver.GitVcsDriver["Service"],
  ) => GitVcsDriver.GitVcsDriver["Service"];
  /** Runs after each worktree is created, before its launch continues. */
  readonly afterCreateWorktree?: (path: string) => Effect.Effect<void>;
  /** Runs as a provider gets each turn. With it, every provider turn runs and completes at once. */
  readonly startTurn?: (threadId: ThreadId) => Effect.Effect<void>;
  /** Wraps the projection reads of the orchestration runtime. */
  readonly projections?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape;
}

const teamleadLayer = (
  continueThreadsAfterServerUpdate = true,
  correction = false,
  hooks: TeamleadHooks = {},
) => {
  let branchNumber = 0;
  const { workers: wrapWorkers = (workers) => workers, landingGit } = hooks;
  const execution =
    hooks.workers || landingGit
      ? layerWithoutLanding.pipe(
          Layer.provide(
            landingGit
              ? Layer.fresh(Landing.layer).pipe(
                  Layer.provide(
                    Layer.effect(
                      GitVcsDriver.GitVcsDriver,
                      Effect.map(GitVcsDriver.GitVcsDriver, landingGit),
                    ),
                  ),
                )
              : Landing.layer,
          ),
          Layer.provide(
            Layer.effect(
              WorkerRuntime,
              Effect.gen(function* () {
                const service = yield* OrchestratorMcpService.OrchestratorMcpService;
                const environment = yield* ServerEnvironment.ServerEnvironment;
                return WorkerRuntime.of({
                  ...wrapWorkers(service.workers),
                  environmentId: yield* environment.getEnvironmentId,
                });
              }),
            ),
          ),
          Layer.provide([Store.layer, OrchestratorMcpService.layer]),
        )
      : OrchestratorMcpService.layerTeamlead;
  const layer = Layer.mergeAll(
    OrchestratorMcpService.layer,
    execution,
    Store.layer,
    ThreadCommandExecutor.layer,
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
            git.createWorktree(input, options).pipe(
              Effect.provide(TestClock.layer()),
              Effect.tap(
                (created) => hooks.afterCreateWorktree?.(created.worktree.path) ?? Effect.void,
              ),
            ),
        })),
      ),
    ),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "teamlead-delegation",
        ...(hooks.projections && { wrapProjectionStore: hooks.projections }),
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
                correction || hooks.startTurn
                  ? Effect.flatMap(Ref.make<readonly CapturedTurn[]>([]), (turns) =>
                      makeCapturingCodexAdapter(turns, {
                        response: "Ready",
                        modelSelection: { instanceId, model },
                      }).openSession(input),
                    ).pipe(
                      Effect.map((session) => {
                        const started = hooks.startTurn;
                        return started === undefined
                          ? session
                          : {
                              ...session,
                              startTurn: (turn: Parameters<typeof session.startTurn>[0]) =>
                                Effect.andThen(started(turn.threadId), session.startTurn(turn)),
                            };
                      }),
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
  return { layer, branchCount: () => branchNumber };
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
            // The reviewer's own diff reads stored objects and runs no fsmonitor, as TeamLead does.
            assert.include(
              prompt,
              `git --no-replace-objects -c core.fsmonitor=false diff --no-ext-diff --no-textconv ${expectedBaseSha} HEAD --`,
            );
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
          // A push is only checked; the push itself goes through the guarded push.
          const pushCheck = yield* call("teamlead_check_landing", { target: push });
          assert.isNotTrue(pushCheck.isError);
          assert.notInclude(JSON.stringify(pushCheck), "landedSha");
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
          // Two pushes under one authorization: the first claim uses it, and the other write never
          // runs.
          let creations = 0;
          const claim = guard(cwd, "origin", firstPush.destinationRef).pipe(
            Effect.flatMap((pin) => pin!.land!(Effect.sync(() => void creations++))),
            Effect.result,
          );
          const claims = yield* Effect.all([claim, claim], { concurrency: 2 });
          assert.lengthOf(claims.filter(Result.isSuccess), 1);
          assert.equal(creations, 1);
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
          // A merge's use reads origin's identity but not its tip, so a change during its
          // verification is made at its first read of origin's URL, once.
          let onIdentity = Effect.void;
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
                        Effect.tap(() =>
                          Effect.suspend(() => {
                            const once = onIdentity;
                            onIdentity = Effect.void;
                            return once;
                          }),
                        ),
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
          assert.equal((yield* enforce(forge))?.sha, result.resultSha);
          let headBranch = child.thread.branch!;
          let headSha = proposed;
          let baseBranch = "main";
          let headRepositoryNameWithOwner: string | null = "acme/app";
          // GitLab identifies a merge request from the same project by its ids, without a name.
          let sourceIsRepository = false;
          // The host replies to a merge with the merged pull request, as GitHub does, or, set
          // here, replies with nothing or with GitCafe's acknowledgement and shows this on the next
          // read, which can also fail.
          let afterMerge:
            | {
                state: "open" | "merged";
                headSha: string | null;
                autoMergeEnabled?: boolean;
                acknowledged?: "accepted" | "completed";
                unreadable?: boolean;
                stall?: Deferred.Deferred<void>;
              }
            | undefined;
          let shown: typeof afterMerge;
          const writes: number[] = [];
          const merges: Array<{
            readonly mergeMethod: string | undefined;
            readonly expectedHeadSha: string | undefined;
          }> = [];
          // GitHub pins every method; a host that cannot pin rebase is set below.
          const pinnedMergeMethods: PullRequestMergeMethod[] = ["merge", "squash", "rebase"];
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
                  shown?.stall
                    ? Deferred.succeed(shown.stall, undefined).pipe(Effect.andThen(Effect.never))
                    : shown?.unreadable
                      ? Effect.fail(
                          new PullRequestProviderError({
                            provider: SourceControlProviderKind.make("github"),
                            operation: "getChangeRequest",
                            reason: "failed",
                            detail: "The host did not answer.",
                          }),
                        )
                      : Effect.succeed({
                          number,
                          title: "Work",
                          body: "",
                          url: "https://github.com/acme/app/pull/" + number,
                          author: null,
                          headBranch,
                          headSha: shown === undefined ? headSha : shown.headSha,
                          headRepositoryNameWithOwner,
                          ...(sourceIsRepository ? { sourceIsRepository } : {}),
                          ...(shown?.autoMergeEnabled ? { autoMergeEnabled: true } : {}),
                          baseBranch,
                          state: shown?.state ?? "open",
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
                runAction: ({ number, mergeMethod, expectedHeadSha }) =>
                  Effect.sync(() => {
                    writes.push(number);
                    merges.push({ mergeMethod, expectedHeadSha });
                    if (afterMerge !== undefined) {
                      shown = afterMerge;
                      return afterMerge.acknowledged === undefined
                        ? undefined
                        : { supervisedMerge: afterMerge.acknowledged };
                    }
                    return {
                      number,
                      title: "Work",
                      url: "https://github.com/acme/app/pull/" + number,
                      headBranch,
                      baseBranch,
                      state: "merged" as const,
                      headSha,
                      updatedAt: date,
                      mergedAt: date,
                    };
                  }),
                pinnedMergeMethods,
              }),
            ].map((provider) => ({
              ...provider,
              capabilities: {
                ...provider.capabilities,
                mergeMethods: ["merge", "squash", "rebase"],
              },
            })),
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
          const wsMerge = (number: number, mergeMethod?: PullRequestMergeMethod) =>
            TeamleadRpc.pullRequestsRunAction(fake, prs, {
              projectId,
              number,
              repository: "acme/app",
              action: "merge",
              ...(mergeMethod && { mergeMethod }),
            });
          const workflow = yield* WorkflowForge.WorkflowForge.pipe(
            Effect.provide(
              WorkflowForge.layer.pipe(
                Layer.provide([
                  Layer.succeed(Landing.TeamleadLanding, {
                    ...fake.landing,
                    inspect: () => Effect.die("Unexpected landing inspection"),
                    prepareLanding: () => Effect.die("Unexpected landing preparation"),
                    resolveLandings: () => Effect.die("Unexpected landing recovery"),
                    observe: () => Effect.die("Unexpected prerequisite read"),
                  }),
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
          // t70.4: a stopped team merges nothing, from the lead or from the user, and its
          // authorization waits for the team to resume.
          const steer = Effect.fn("Story.steer")(function* (action: TeamleadCommand["action"]) {
            const expectedRevision = (yield* session).revision;
            return yield* human({
              ...approval,
              commandId: CommandId.make(`${action._tag}-${expectedRevision}`),
              expectedRevision,
              action,
            });
          });
          yield* steer({ _tag: "halt", planVersion: 3 });
          assert.isTrue((yield* session).halted);
          const merged = writes.length;
          const stoppedLead = yield* leadMerge(42);
          const stoppedWs = yield* wsMerge(42).pipe(Effect.result);
          assert.equal(writes.length, merged, "a stopped team's merge reached the forge");
          assert.include(JSON.stringify(stoppedLead), "Resume the team first.");
          assert.include(
            Result.isFailure(stoppedWs) ? stoppedWs.failure.message : "",
            "Resume the team first.",
          );
          assert.deepEqual((yield* session).tasks[0]!.landingAuthorization, destination);
          yield* steer({ _tag: "resume", planVersion: 3 });
          // A revocation after the guard, before the host is asked, stops the merge at its claim.
          const revokedFirst = yield* command("revokeLanding", destination);
          const revokedAfterGuard = yield* prs
            .runAction({ projectId, number: 42, repository: "acme/app", action: "merge" })
            .pipe(
              Effect.provideService(beforeMerge, (input) =>
                fake.landing
                  .merge()(input)
                  .pipe(Effect.tap(() => human(revokedFirst).pipe(Effect.orDie))),
              ),
              Effect.result,
            );
          assert.isTrue(Result.isFailure(revokedAfterGuard));
          assert.equal(writes.length, merged, "a revoked merge reached the forge");
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          // A stop committed after the claim does not stop the merge under way, and its outcome
          // is recorded.
          yield* fake.command(yield* command("authorizeLanding", destination), fakeHuman);
          yield* prs
            .runAction({ projectId, number: 42, repository: "acme/app", action: "merge" })
            .pipe(
              Effect.provideService(beforeMerge, (input) =>
                fake.landing
                  .merge()(input)
                  .pipe(
                    Effect.map(
                      (pin) =>
                        pin && {
                          ...pin,
                          land: <A, E, R>(write: Effect.Effect<A, E, R>) =>
                            pin.land!(
                              steer({ _tag: "halt", planVersion: 3 }).pipe(
                                Effect.orDie,
                                Effect.andThen(write),
                              ),
                            ),
                        },
                    ),
                  ),
              ),
            );
          assert.equal(writes.length, merged + 1);
          assert.equal(writes.at(-1), 42);
          assert.isTrue((yield* session).halted);
          assert.deepEqual((yield* session).tasks[0]!.landingCheck?.landing, {
            sha: result.resultSha,
            state: "landed",
          });
          assert.equal(
            (yield* session).tasks[0]!.landingCheck?.reason,
            `The host merged pull request #42 with head ${result.resultSha}.`,
          );
          yield* steer({ _tag: "resume", planVersion: 3 });
          // t75.1-2: a merge counts as landed only when the host shows the pull request merged
          // with the reviewed head. A merge the host accepted to finish later is submitted, one it
          // does not show merged is not landed, and a pull request merged with another head is
          // refused.
          const hostShows = Effect.fn("Story.hostShows")(function* (
            after: NonNullable<typeof afterMerge>,
          ) {
            yield* signMerge;
            afterMerge = after;
            const merged = yield* wsMerge(42).pipe(Effect.result);
            afterMerge = undefined;
            shown = undefined;
            return { merged, task: (yield* session).tasks[0]! };
          });
          const submitted = yield* hostShows({
            state: "open",
            headSha: result.resultSha,
            autoMergeEnabled: true,
          });
          assert.isTrue(Result.isSuccess(submitted.merged));
          assert.deepEqual(submitted.task.landingCheck?.landing, {
            sha: result.resultSha,
            state: "submitted",
          });
          assert.include(submitted.task.landingCheck?.reason ?? "", "finishes it later");
          assert.isNull(submitted.task.landingAuthorization);
          const otherHead = "0123456789abcdef0123456789abcdef01234567";
          const elsewhere = yield* hostShows({ state: "merged", headSha: otherHead });
          assert.include(
            Result.isFailure(elsewhere.merged) ? elsewhere.merged.failure.message : "",
            `Pull request #42 was merged with head ${otherHead}, not the reviewed head ${result.resultSha}.`,
          );
          assert.isUndefined(elsewhere.task.landingCheck?.landing);
          assert.isNull(elsewhere.task.landingAuthorization);
          const unshown = yield* hostShows({ state: "open", headSha: result.resultSha });
          assert.isTrue(Result.isSuccess(unshown.merged));
          assert.isUndefined(unshown.task.landingCheck?.landing);
          assert.include(
            unshown.task.landingCheck?.reason ?? "",
            `did not show it merged with head ${result.resultSha}: the pull request is still open.`,
          );
          const confirmed = yield* hostShows({ state: "merged", headSha: result.resultSha });
          assert.isTrue(Result.isSuccess(confirmed.merged));
          assert.deepEqual(confirmed.task.landingCheck?.landing, {
            sha: result.resultSha,
            state: "landed",
          });
          // t80.3: GitCafe's own acknowledgement of the pinned merge decides while its reads lag or
          // fail: accepted is submitted, and a read that shows it merged lands it. A read alone
          // counts as submitted only for the reviewed head in flight.
          for (const [after, state] of [
            [{ state: "open", headSha: result.resultSha, acknowledged: "accepted" }, "submitted"],
            [
              {
                state: "open",
                headSha: result.resultSha,
                acknowledged: "accepted",
                unreadable: true,
              },
              "submitted",
            ],
            [{ state: "merged", headSha: result.resultSha, acknowledged: "accepted" }, "landed"],
            [
              {
                state: "open",
                headSha: result.resultSha,
                acknowledged: "completed",
                unreadable: true,
              },
              "landed",
            ],
            [{ state: "open", headSha: otherHead, autoMergeEnabled: true }, undefined],
            // t81.2: a merged read without a head keeps the acknowledgement and never lands.
            [{ state: "merged", headSha: null, acknowledged: "accepted" }, "submitted"],
            [{ state: "merged", headSha: null }, undefined],
          ] as const) {
            const acknowledged = yield* hostShows(after);
            assert.isTrue(Result.isSuccess(acknowledged.merged), JSON.stringify(after));
            assert.deepEqual(
              acknowledged.task.landingCheck?.landing,
              state === undefined ? undefined : { sha: result.resultSha, state },
              JSON.stringify(after),
            );
          }
          // t81.3: cancelling the read after GitCafe's acknowledgement keeps Merge submitted.
          yield* signMerge;
          const entered = yield* Deferred.make<void>();
          afterMerge = {
            state: "open",
            headSha: result.resultSha,
            acknowledged: "accepted",
            stall: entered,
          };
          const pending = yield* wsMerge(42).pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(pending);
          afterMerge = undefined;
          shown = undefined;
          assert.deepEqual((yield* session).tasks[0]!.landingCheck?.landing, {
            sha: result.resultSha,
            state: "submitted",
          });
          // t75.3, t80.1: using an approved pull request merge does not need main at the authorized
          // tip; the host's own checks apply. The lead's check before the merge follows the same
          // rule and keeps the approval. Authorizing one still reads the tip (t53.2).
          const moveMain = Effect.gen(function* () {
            const movedMain = (yield* run(
              "--git-dir=" + bare,
              "commit-tree",
              "refs/heads/main^{tree}",
              "-p",
              "refs/heads/main",
              "-m",
              "moved",
            )).stdout.trim();
            yield* run("--git-dir=" + bare, "update-ref", "refs/heads/main", movedMain);
          });
          yield* signMerge;
          yield* moveMain;
          yield* wsMerge(42);
          assert.deepEqual((yield* session).tasks[0]!.landingCheck?.landing, {
            sha: result.resultSha,
            state: "landed",
          });
          yield* run("--git-dir=" + bare, "update-ref", "refs/heads/main", expectedBaseSha);
          yield* signMerge;
          yield* moveMain;
          const leadCheck = yield* call("teamlead_check_landing", { target: destination }).pipe(
            Effect.provideService(TeamleadExecution, fake),
          );
          assert.isNotTrue(leadCheck.isError, JSON.stringify(leadCheck));
          assert.deepEqual((yield* session).tasks[0]!.landingAuthorization, destination);
          const checkedMerge = yield* leadMerge(42);
          assert.isNotTrue(checkedMerge.isError, JSON.stringify(checkedMerge));
          assert.equal(writes.at(-1), 42);
          assert.deepEqual((yield* session).tasks[0]!.landingCheck?.landing, {
            sha: result.resultSha,
            state: "landed",
          });
          yield* run("--git-dir=" + bare, "update-ref", "refs/heads/main", expectedBaseSha);
          // Later steps count only their own merges.
          writes.splice(0);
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
          onIdentity = followUp("running").pipe(Effect.orDie, Effect.asVoid);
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
          // The merge used the authorization.
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          assert.deepEqual((yield* session).tasks[0]!.landingCheck?.landing, {
            sha: result.resultSha,
            state: "landed",
          });
          yield* signMerge;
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
          // A supervised merge runs only by a method whose request carries the reviewed head.
          pinnedMergeMethods.splice(0, Infinity, "merge", "squash");
          const rebase = yield* wsMerge(42, "rebase").pipe(Effect.result);
          assert.deepEqual(
            writes,
            [43, 43, 44, 44, 44],
            "a supervised rebase merge reached the forge",
          );
          assert.include(
            Result.isFailure(rebase) ? rebase.failure.message : "",
            "cannot tie a rebase merge to the reviewed commit",
          );
          assert.deepEqual((yield* session).tasks[0]!.landingAuthorization, destination);
          // t66.9: a host that pins no merge refuses a TeamLead pull request with that reason, one
          // that names no source repository refuses it, and one that identifies the source as this
          // repository merges it.
          pinnedMergeMethods.splice(0, Infinity);
          const unpinned = yield* wsMerge(42, "squash").pipe(Effect.result);
          assert.include(
            Result.isFailure(unpinned) ? unpinned.failure.message : "",
            "This host cannot tie a merge to the reviewed commit, so TeamLead does not run it. Land the result with an authorized push instead.",
          );
          assert.deepEqual((yield* session).tasks[0]!.landingAuthorization, destination);
          headRepositoryNameWithOwner = null;
          pinnedMergeMethods.splice(0, Infinity, "merge", "squash");
          const unnamed = yield* wsMerge(42, "squash").pipe(Effect.result);
          assert.include(
            Result.isFailure(unnamed) ? unnamed.failure.message : "",
            "did not identify the pull request source",
          );
          assert.deepEqual(
            writes,
            [43, 43, 44, 44, 44],
            "an unidentified source reached the forge",
          );
          sourceIsRepository = true;
          yield* wsMerge(42, "squash");
          sourceIsRepository = false;
          headRepositoryNameWithOwner = "acme/app";
          assert.deepEqual(writes, [43, 43, 44, 44, 44, 42]);
          assert.deepEqual(merges.at(-1), { mergeMethod: "squash", expectedHeadSha: headSha });
          // An unsupervised pull request still merges by rebase.
          headBranch = "ordinary";
          headSha = expectedBaseSha;
          yield* wsMerge(44, "rebase");
          assert.deepEqual(merges.at(-1), { mergeMethod: "rebase", expectedHeadSha: undefined });
          // t70.3: on a host that pins no merge, an ordinary pull request from a fork, at another
          // commit, on a branch named like the worker's, reaches the host as before, from the user
          // and from the lead.
          pinnedMergeMethods.splice(0, Infinity);
          headRepositoryNameWithOwner = "fork/app";
          headBranch = child.thread.branch!;
          yield* wsMerge(43);
          assert.isNotTrue((yield* leadMerge(43)).isError);
          assert.deepEqual(writes.slice(-2), [43, 43]);
          assert.deepEqual(merges.at(-2), { mergeMethod: undefined, expectedHeadSha: undefined });
          pinnedMergeMethods.splice(0, Infinity, "merge", "squash");
          headRepositoryNameWithOwner = "acme/app";
          headSha = result.resultSha;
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
          yield* signMerge;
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
          onIdentity = human(revoke).pipe(Effect.orDie, Effect.asVoid);
          yield* wsMerge(46).pipe(Effect.flip);
          assert.isNull((yield* session).tasks[0]!.landingAuthorization);
          yield* fake.command(yield* command("authorizeLanding", destination), fakeHuman);
          onIdentity = run("-C", cwd, "commit", "--allow-empty", "-m", "drift").pipe(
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
    readonly reviewed?: boolean;
  }>,
  maxParallelism: number,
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
    limits: { workers: [worker], reviewers: [review], maxTasks: 5, requireReview: false },
    baseSha,
    maxParallelism,
    tasks: tasks.map(({ taskId, dependsOn = [], reviewed }) => ({
      taskId,
      title: taskId,
      brief: `Write ${taskId}.`,
      dependsOn,
      worker,
      ...(reviewed && { reviewer: review }),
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
        {
          _tag: "approveAndStart",
          planVersion: 1,
          confirmedBaseSha: baseSha,
          ...(tasks.some((t) => t.reviewed) && { confirmReviewers: true }),
        },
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
  // The running reviewer submits its verdict on the task's result, then its run completes.
  const settleReview = Effect.fn("Story.settleReview")(function* (
    execution: TeamleadExecution["Service"],
    taskId: string,
    resultSha: string,
    verdict: "approved" | "changes-requested",
    summary: string,
  ) {
    const server = yield* McpServer.McpServer;
    const reviewId = (yield* task(taskId)).reviewGate!.reviewer!.child!.threadId;
    const reviewRun = (yield* preparedChild(reviewId)).runs[0]!;
    const submittedVerdict = yield* server
      .callTool({
        name: "t3_submit_output",
        arguments: { json: JSON.stringify({ verdict, summary, resultSha }) },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: owner.environmentId,
          requestNamespace: `session:review-${taskId}`,
          thread: {
            threadId: reviewId,
            providerSessionId: `review-${taskId}`,
            providerInstanceId: reviewer.instanceId,
            subagent: true,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        }),
        Effect.provideService(McpSchema.McpServerClient, stackedClient),
      );
    assert.isNotTrue(submittedVerdict.isError, JSON.stringify(submittedVerdict));
    const submitted = (yield* orchestrator.getThreadProjection(reviewId)).runs[0]!;
    yield* (yield* EventSinkV2).write({
      events: [
        {
          type: "provider-turn.updated",
          id: EventId.make(`${taskId}-review-turn`),
          threadId: reviewId,
          occurredAt: reviewRun.requestedAt,
          payload: {
            id: ProviderTurnId.make(`${taskId}-review-turn`),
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
          id: EventId.make(`${taskId}-review-done`),
          threadId: reviewId,
          runId: submitted.id,
          occurredAt: reviewRun.requestedAt,
          payload: { ...submitted, status: "completed", completedAt: reviewRun.requestedAt },
        },
      ],
    });
    yield* execution.observe(reviewId)!;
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
    settleReview,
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
      const store = yield* Store.TeamleadProjectionStore;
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
        planBaseSha: team.plan.baseSha,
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
      yield* team.settleReview(
        execution,
        "resolve",
        resolved.resultSha,
        "approved",
        "Both sides are kept.",
      );
      assert.deepEqual((yield* team.task("resolve")).acceptedResult, resolved);
      const next = (yield* team.task("next")).currentAttempt!;
      assert.deepEqual(next.inputs?.results, [left, right, resolved]);
      assert.equal(next.baseSha, resolved.resultSha);
      const cwd = yield* team.worktree("next");
      assert.isTrue(yield* team.contains(cwd, resolved.resultSha));
      assert.equal(yield* team.read(cwd, "shared.txt"), "left and right\n");
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "refuses to land a dependent's result once a prerequisite's worker moves, at every landing step",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(execution, b);
      const target = {
        result: b,
        operation: "cherry-pick",
        repositoryId: "local:" + team.workspaceRoot + "/.git",
        destinationRef: "refs/heads/main",
        destinationTipSha: team.plan.baseSha,
      } as const;
      yield* team.command(execution, { _tag: "checkLanding", target }, human);
      assert.equal((yield* team.task("b")).landingCheck?.status, "ready");
      yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
      yield* execution.landing.verify(team.owner, target);
      // The prerequisite's worker commits again; nothing has reconciled it yet.
      const aCwd = yield* team.worktree("a");
      yield* team.write("later.txt", "later\n")(aCwd);
      // A push or merge guard runs its own landing service, without TeamLead's reconciliation.
      const landing = yield* Landing.TeamleadLanding.pipe(Effect.provide(Landing.layer));
      const refused = yield* landing.verify(team.owner, target).pipe(Effect.flip);
      assert.deepInclude(refused, { code: "landing-blocked" });
      assert.include(refused.message, "prerequisite a");
      const invalidated = yield* team.task("b");
      assert.isNull(invalidated.landingAuthorization);
      assert.equal(invalidated.landingCheck?.status, "stale");
      // TeamLead records the moved prerequisite before any landing step, which withdraws b.
      yield* team.command(execution, { _tag: "checkLanding", target }, human).pipe(Effect.flip);
      const stale = yield* team.task("b");
      assert.isTrue(stale.inputsChanged);
      assert.isNull(stale.acceptedResult);
      assert.isNull((yield* team.task("a")).acceptedResult);
      yield* execution.landing.verify(team.owner, target).pipe(Effect.flip);
      yield* team.command(execution, { _tag: "authorizeLanding", target }, human).pipe(Effect.flip);
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "restarts a rejected dependent from the plan base after its last dependency is removed",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const rejected = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.command(
        execution,
        {
          _tag: "review",
          review: { result: rejected, verdict: "changes-requested", summary: "Work without a." },
        },
        human,
      );
      yield* team.command(execution, {
        _tag: "revise",
        edits: [{ _tag: "update", taskId: TeamleadTaskId.make("b"), dependsOn: [] }],
      });
      assert.isTrue((yield* team.task("b")).inputsChanged);
      yield* team.command(execution, {
        _tag: "retry",
        attempt: { planVersion: 1, taskId: rejected.taskId, attemptId: rejected.attemptId },
      });
      const retried = (yield* team.task("b")).currentAttempt!;
      assert.equal(retried.baseSha, team.plan.baseSha);
      assert.isUndefined(retried.inputs);
      assert.isUndefined(retried.correction?.resultSha);
      assert.equal(retried.correction?.findings, "Work without a.");
      const cwd = yield* team.worktree("b");
      assert.equal(yield* team.head(cwd), team.plan.baseSha);
      assert.isFalse(yield* team.contains(cwd, a.resultSha));
      const prompt = yield* team.prompt(retried.child!.threadId);
      assert.include(
        prompt,
        "Its prerequisites changed, so your worktree starts from the plan base",
      );
      assert.include(prompt, "Work without a.");
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live("blocks an automatic review approval when a prerequisite moves before the verdict", () =>
  Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const team = yield* stackedTeam(
      [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: true }],
      1,
    );
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    assert.equal((yield* team.task("b")).reviewGate?.status, "running");
    const reviewId = (yield* team.task("b")).reviewGate!.reviewer!.child!.threadId;
    assert.equal((yield* team.preparedChild(reviewId)).runs[0]?.status, "starting");
    yield* team.write("later.txt", "later\n")(yield* team.worktree("a"));
    yield* team.settleReview(execution, "b", b.resultSha, "approved", "Looks right.");
    const stale = yield* team.task("b");
    assert.isNull(stale.acceptedResult);
    assert.isNull(stale.review);
    assert.isTrue(stale.inputsChanged);
    assert.deepInclude(stale.reviewGate, { status: "blocked", reasonCode: "prerequisites" });
    assert.equal(stale.reviewGate?.reviewer?.verdict?.summary, "Looks right.");
    assert.isNull((yield* team.task("a")).acceptedResult);
  }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

const landingTarget = (
  team: Effect.Success<ReturnType<typeof stackedTeam>>,
  result: TeamleadResultRef,
) =>
  ({
    result,
    operation: "cherry-pick",
    repositoryId: "local:" + team.workspaceRoot + "/.git",
    destinationRef: "refs/heads/main",
    destinationTipSha: team.plan.baseSha,
  }) as const;

it.live(
  "withdraws results recorded without the prerequisite results they require, at both landing verifiers and on startup",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const sql = yield* SqlClient.SqlClient;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }, { taskId: "c", dependsOn: ["b"] }],
        1,
      );
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(execution, b);
      const c = yield* team.finish(execution, "c", team.write("c.txt", "from c\n"));
      yield* team.accept(execution, c);
      const target = landingTarget(team, b);
      yield* team.command(execution, { _tag: "checkLanding", target }, human);
      yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
      // A server from before pinning recorded b without the results it was built on.
      yield* sql`UPDATE teamlead_attempts SET attempt_json=json_remove(attempt_json,'$.inputs')
        WHERE lead_id=${team.threadId} AND attempt_id=${b.attemptId}`;
      const landing = yield* Landing.TeamleadLanding.pipe(Effect.provide(Landing.layer));
      assert.deepInclude(yield* landing.verify(team.owner, target).pipe(Effect.flip), {
        code: "landing-blocked",
      });
      assert.deepInclude(yield* execution.landing.verify(team.owner, target).pipe(Effect.flip), {
        code: "landing-blocked",
      });
      // Startup records the withdrawal of b and of c built on it, and keeps their work.
      yield* execution.recover;
      const [row] = yield* sql<{ state_json: string }>`SELECT state_json FROM teamlead_sessions
        WHERE lead_id=${team.threadId}`;
      const stored = JSON.parse(row!.state_json) as {
        tasks: ReadonlyArray<{ taskId: string; inputsChanged?: boolean; acceptedResult: unknown }>;
      };
      assert.deepEqual(
        stored.tasks.map((t) => [t.taskId, !!t.inputsChanged, t.acceptedResult !== null]),
        [
          ["a", false, true],
          ["b", true, false],
          ["c", true, false],
        ],
      );
      assert.isNull((yield* team.task("b")).landingAuthorization);
      assert.equal((yield* team.task("b")).currentAttempt?.resultSha, b.resultSha);
      const history = (yield* store.history({ scope: team.owner, limit: 5 })).entries;
      assert.deepEqual(history[0]?.change, {
        _tag: "inputsChanged",
        taskIds: ["b", "c"].map((id) => TeamleadTaskId.make(id)),
      });
      yield* execution.recover;
      assert.equal((yield* store.history({ scope: team.owner, limit: 5 })).entries.length, 5);
      assert.deepEqual((yield* store.history({ scope: team.owner, limit: 1 })).entries, [
        history[0]!,
      ]);
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live.each(["commit", "blob"] as const)(
  "checks out a dependent's stored files when a Git %s replacement exists",
  (replaced) =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b" }, { taskId: "c", dependsOn: ["a", "b"] }],
        1,
      );
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const object = (revision: string) =>
        Effect.map(team.git(team.workspaceRoot, "rev-parse", "--verify", revision), (r) =>
          r.stdout.trim(),
        );
      const inputs = yield* TeamleadDependencyInputs.TeamleadDependencyInputs.pipe(
        Effect.provide(TeamleadDependencyInputs.layer),
      );
      const { candidateSha } = yield* inputs.prepare({
        cwd: team.workspaceRoot,
        scope: team.owner,
        taskId: TeamleadTaskId.make("c"),
        planBaseSha: team.plan.baseSha,
        results: [a, b],
      });
      // The user's repository replaces c's starting commit, or b's file, with a's.
      const [original, replacement] =
        replaced === "commit"
          ? [candidateSha, a.resultSha]
          : [yield* object(`${b.resultSha}:b.txt`), yield* object(`${a.resultSha}:a.txt`)];
      const replacing = yield* team.git(team.workspaceRoot, "replace", original, replacement);
      assert.equal(replacing.exitCode, 0);
      yield* team.accept(execution, b);
      const attempt = (yield* team.task("c")).currentAttempt!;
      assert.equal(attempt.baseSha, candidateSha);
      const child = yield* team.preparedChild(attempt.child!.threadId);
      assert.equal(child.runs[0]?.status, "starting");
      const cwd = child.thread.worktreePath!;
      assert.equal(yield* team.head(cwd), candidateSha);
      assert.equal(yield* team.read(cwd, "a.txt"), "from a\n");
      assert.equal(yield* team.read(cwd, "b.txt"), "from b\n");
      assert.equal(
        (yield* team.git(team.workspaceRoot, "rev-parse", "--verify", "refs/replace/" + original))
          .exitCode,
        0,
      );
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live("checks out the stored files of a result for its reviewer when a blob is replaced", () =>
  Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", reviewed: true }], 1);
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    const object = (cwd: string, revision: string) =>
      Effect.map(team.git(cwd, "rev-parse", "--verify", revision), (r) => r.stdout.trim());
    // The replacement exists before b's result is observed and its reviewer starts.
    const b = yield* team.finish(execution, "b", (cwd) =>
      team
        .write(
          "b.txt",
          "from b\n",
        )(cwd)
        .pipe(
          Effect.andThen(
            Effect.all([object(cwd, "HEAD:b.txt"), object(cwd, `${a.resultSha}:a.txt`)]),
          ),
          Effect.flatMap(([blob, replacement]) => team.git(cwd, "replace", blob, replacement)),
          Effect.map((replaced) => assert.equal(replaced.exitCode, 0)),
        ),
    );
    const gate = (yield* team.task("b")).reviewGate!;
    assert.equal(gate.status, "running");
    const reviewerChild = yield* team.preparedChild(gate.reviewer!.child!.threadId);
    assert.equal(reviewerChild.runs[0]?.status, "starting");
    const cwd = reviewerChild.thread.worktreePath!;
    assert.equal(yield* team.head(cwd), b.resultSha);
    assert.equal(yield* team.read(cwd, "b.txt"), "from b\n");
  }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "refuses to land a dependent's result when a prerequisite moves while the destination is read, or has uncommitted files",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(execution, b);
      const target = landingTarget(team, b);
      const authorize = Effect.gen(function* () {
        yield* team.command(execution, { _tag: "checkLanding", target }, human);
        assert.equal((yield* team.task("b")).landingCheck?.status, "ready");
        yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
      });
      const aCwd = yield* team.worktree("a");
      // An untracked file in the prerequisite's worker fails the same check TeamLead uses.
      yield* authorize;
      yield* fs.writeFileString(`${aCwd}/scratch.txt`, "scratch\n");
      const standalone = yield* Landing.TeamleadLanding.pipe(Effect.provide(Landing.layer));
      const untracked = yield* standalone.verify(team.owner, target).pipe(Effect.flip);
      assert.include(untracked.message, "prerequisite a");
      yield* fs.remove(`${aCwd}/scratch.txt`);
      // The prerequisite's worker commits while a guard reads the destination.
      yield* authorize;
      let moved = false;
      const moving = Layer.succeed(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          !moved && input.operation === "TeamleadLanding" && input.args.includes("--show-toplevel")
            ? Effect.suspend(() => {
                moved = true;
                return team.write("later.txt", "later\n")(aCwd).pipe(Effect.orDie);
              }).pipe(Effect.andThen(git.execute(input)))
            : git.execute(input),
      });
      const guard = yield* Landing.TeamleadLanding.pipe(
        Effect.provide(Layer.fresh(Landing.layer).pipe(Layer.provide(moving))),
      );
      const refused = yield* guard.verify(team.owner, target).pipe(Effect.flip);
      assert.isTrue(moved);
      assert.include(refused.message, "prerequisite a");
      assert.equal((yield* team.task("b")).landingCheck?.status, "stale");
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "defers approval, acceptance and dependents while a prerequisite's worker cannot show its accepted result",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam(
        [
          { taskId: "a" },
          { taskId: "b", dependsOn: ["a"] },
          { taskId: "x", dependsOn: ["a"] },
          { taskId: "c", dependsOn: ["b"] },
        ],
        1,
      );
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      assert.isNotNull((yield* team.task("x")).currentAttempt);
      yield* team.worktree("x");
      const aCwd = yield* team.worktree("a");
      const away = `${aCwd}-moved`;
      yield* fs.rename(aCwd, away);
      const review = { _tag: "review", review: { result: b, verdict: "approved" } } as const;
      assert.include(
        (yield* team.command(execution, review, human).pipe(Effect.flip)).message,
        "prerequisite a",
      );
      yield* fs.rename(away, aCwd);
      yield* team.command(execution, review, human);
      yield* fs.rename(aCwd, away);
      assert.include(
        (yield* team.command(execution, { _tag: "accept", result: b }).pipe(Effect.flip)).message,
        "prerequisite a",
      );
      yield* fs.rename(away, aCwd);
      yield* team.command(execution, { _tag: "accept", result: b });
      // The dependent of b waits for a slot; meanwhile a's worker goes away again.
      assert.isNull((yield* team.task("c")).currentAttempt);
      yield* fs.rename(aCwd, away);
      yield* team.finish(execution, "x", team.write("x.txt", "from x\n"));
      assert.isNull((yield* team.task("c")).currentAttempt);
      assert.deepEqual((yield* team.task("a")).acceptedResult, a);
      yield* fs.rename(away, aCwd);
      yield* execution.recover;
      const c = (yield* team.task("c")).currentAttempt!;
      assert.deepEqual(c.inputs?.results, [b]);
      assert.isTrue(yield* team.contains(yield* team.worktree("c"), b.resultSha));
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

// t41.5, t66.7: neither the evidence read nor the checkout check runs the worker's fsmonitor, also
// outside a launch, where the check runs right before a prompt is sent.
it.live(
  "does not run the worker's repository commands while verifying a prerequisite or checking a checkout",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const marker = `${team.workspaceRoot}.fsmonitor-ran`;
      const hook = `${team.workspaceRoot}.fsmonitor`;
      yield* fs.writeFileString(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
      yield* fs.chmod(hook, 0o755);
      yield* team.git(team.workspaceRoot, "config", "core.fsmonitor", hook);
      yield* team.command(
        execution,
        { _tag: "review", review: { result: b, verdict: "approved" } },
        human,
      );
      yield* team.command(execution, { _tag: "accept", result: b });
      const aCwd = yield* team.worktree("a");
      const mismatch = yield* checkoutMismatch(git, aCwd, {
        sha: a.resultSha,
        untracked: "allowed",
      });
      assert.isUndefined(mismatch);
      assert.isFalse(yield* fs.exists(marker));
      // An ordinary read of the same checkout runs the monitor.
      yield* team.git(aCwd, "ls-files", "-v");
      assert.isTrue(yield* fs.exists(marker));
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

// Commits in a's worker once, when the armed boundary is reached.
const movingTeamlead = () => {
  const armed: { point: string | undefined; move: Effect.Effect<void> } = {
    point: undefined,
    move: Effect.void,
  };
  const at = (point: string) =>
    Effect.suspend(() => {
      if (armed.point !== point) return Effect.void;
      armed.point = undefined;
      return armed.move;
    });
  const { layer } = teamleadLayer(true, false, {
    workers: (workers) => ({
      ...workers,
      verifyResult: (scope, attempt) =>
        workers
          .verifyResult(scope, attempt)
          .pipe(Effect.tap(() => at(`verifyResult ${attempt.taskId}`))),
      validate: (...args) => workers.validate(...args).pipe(Effect.tap(() => at("validate"))),
      reconcile: (scope, plan, task, ...rest) =>
        at(`reconcile ${task.taskId}`).pipe(
          Effect.andThen(workers.reconcile(scope, plan, task, ...rest)),
        ),
    }),
    afterCreateWorktree: () => at("createWorktree"),
  });
  return { armed, layer };
};

// A decision whose final observation follows the move refuses it (safety). A run that starts after
// the move is detected on the next observation and its result is never accepted (liveness).
it.live.each([
  "approval verification",
  "acceptance validation",
  "auto-accept validation",
  "reviewer verification",
  "dependent dispatch",
  "dependent checkout",
] as const)("accepts nothing built on a prerequisite that moves during %s", (boundary) => {
  const { armed, layer } = movingTeamlead();
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const reviewed = boundary === "reviewer verification" || boundary === "auto-accept validation";
    const team = yield* stackedTeam(
      [
        { taskId: "a" },
        { taskId: "b", dependsOn: ["a"], reviewed },
        { taskId: "c", dependsOn: ["b"] },
      ],
      1,
    );
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    const aCwd = yield* team.worktree("a");
    const arm = (point: string) => {
      armed.point = point;
      armed.move = team.write("later.txt", "later\n")(aCwd).pipe(Effect.orDie);
    };
    // The reviewer's checkout waits until the pass that admitted it has finished.
    const checkout = yield* Deferred.make<void>();
    if (boundary === "reviewer verification") {
      arm("verifyResult b");
      const move = armed.move;
      armed.move = move.pipe(
        Effect.andThen(
          Effect.sync(() => {
            armed.point = "createWorktree";
            armed.move = Deferred.await(checkout);
          }),
        ),
      );
    }
    const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    const approve = { _tag: "review", review: { result: b, verdict: "approved" } } as const;
    const stale = (refused: { readonly message: string; readonly code?: unknown }) => {
      assert.equal(refused.code, "stale-result");
      assert.include(refused.message, "prerequisite results changed");
    };
    switch (boundary) {
      case "approval verification": {
        arm("verifyResult b");
        stale(yield* team.command(execution, approve, human).pipe(Effect.flip));
        assert.isNull((yield* team.task("b")).review);
        break;
      }
      case "acceptance validation": {
        yield* team.command(execution, approve, human);
        arm("validate");
        stale(yield* team.command(execution, { _tag: "accept", result: b }).pipe(Effect.flip));
        break;
      }
      case "auto-accept validation":
        arm("validate");
        yield* team.settleReview(execution, "b", b.resultSha, "approved", "Looks right.");
        assert.deepInclude((yield* team.task("b")).reviewGate, {
          status: "blocked",
          reasonCode: "prerequisites",
        });
        break;
      case "reviewer verification": {
        // The reviewer was admitted before the move. The pass that admitted it then records the
        // move, so its run fails before its provider starts, and its gate settles nothing.
        assert.equal(armed.point, "createWorktree");
        yield* Deferred.succeed(checkout, undefined);
        const reviewer = (yield* team.task("b")).reviewGate!.reviewer!.child!.threadId;
        assert.equal((yield* team.preparedChild(reviewer)).runs[0]?.status, "failed");
        yield* execution.reconcile(team.owner);
        assert.deepInclude((yield* team.task("b")).reviewGate, {
          status: "blocked",
          reasonCode: "prerequisites",
        });
        break;
      }
      case "dependent dispatch":
      case "dependent checkout": {
        yield* team.command(execution, approve, human);
        arm(boundary === "dependent dispatch" ? "reconcile c" : "createWorktree");
        yield* team.command(execution, { _tag: "accept", result: b });
        // c was admitted before the move and starts from b's accepted result.
        const started = (yield* team.task("c")).currentAttempt!;
        assert.equal(
          (yield* team.preparedChild(started.child!.threadId)).runs[0]?.status,
          "starting",
        );
        yield* execution.reconcile(team.owner);
        assert.isTrue((yield* team.task("c")).inputsChanged);
        const c = yield* team.finish(execution, "c", team.write("c.txt", "from c\n"));
        stale(
          yield* team
            .command(
              execution,
              { _tag: "review", review: { result: c, verdict: "approved" } },
              human,
            )
            .pipe(Effect.flip),
        );
        break;
      }
    }
    assert.isUndefined(armed.point);
    // The next observation records the move, which withdraws a and whatever was built on it.
    yield* execution.reconcile(team.owner);
    assert.isNull((yield* team.task("a")).acceptedResult);
    assert.isNull((yield* team.task("b")).acceptedResult);
    assert.isTrue((yield* team.task("b")).inputsChanged);
    const before = boundary === "dependent dispatch" || boundary === "dependent checkout";
    const history = (yield* store.history({ scope: team.owner, limit: 50 })).entries;
    assert.isFalse(
      history.some(
        ({ change }) =>
          (change._tag === "reviewGate" &&
            change.taskId === "b" &&
            change.gate.status === "settled") ||
          (change._tag === "command" &&
            change.action._tag === "accept" &&
            change.action.result.taskId === (before ? "c" : "b")),
      ),
    );
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// Ordinary changes to an accepted prerequisite's worker (t48.2), applied in a's worktree.
const changes = ["commit", "branch switch", "edit", "untracked file", "removal"] as const;
const changeWorker = (
  team: Effect.Success<ReturnType<typeof stackedTeam>>,
  fs: FileSystem.FileSystem,
  kind: (typeof changes)[number],
  cwd: string,
) =>
  Effect.gen(function* () {
    if (kind === "branch switch") yield* team.git(cwd, "switch", "-c", "elsewhere");
    if (kind === "commit" || kind === "branch switch")
      yield* team.write("later.txt", "later\n")(cwd);
    if (kind === "edit") yield* fs.writeFileString(`${cwd}/a.txt`, "edited\n");
    if (kind === "untracked file") yield* fs.writeFileString(`${cwd}/scratch.txt`, "scratch\n");
    if (kind === "removal") yield* fs.rename(cwd, `${cwd}-moved`);
  }).pipe(Effect.orDie);

// Runs `move` after a's worker is read and before b's is, inside one final observation, or before
// the final observation starts, at the first Git command of the decision's slow part.
const timedMove = (
  git: GitVcsDriver.GitVcsDriver["Service"],
  timing: "before" | "inside",
  workers: { readonly a: string; readonly b: string },
  move: Effect.Effect<void>,
) =>
  Effect.map(Deferred.make<void>(), (aRead) => {
    let moved = false;
    const once = Effect.suspend(() => {
      if (moved) return Effect.void;
      moved = true;
      return move;
    });
    // A worker's check is its status, then its index entries once the status is clean.
    const read = (input: Parameters<typeof git.execute>[0], step: "status" | "ls-files") =>
      input.operation === "TeamleadCheckout.verify" && input.args.includes(step);
    return {
      moved: () => moved,
      git: {
        ...git,
        execute: (input) =>
          timing === "before"
            ? (input.operation === "TeamleadLanding" && input.args.includes("--show-toplevel")) ||
              read(input, "status")
              ? Effect.andThen(once, git.execute(input))
              : git.execute(input)
            : read(input, "ls-files") && input.cwd === workers.a
              ? git.execute(input).pipe(Effect.tap(() => Deferred.succeed(aRead, undefined)))
              : read(input, "status") && input.cwd === workers.b
                ? Deferred.await(aRead).pipe(
                    Effect.andThen(once),
                    Effect.andThen(git.execute(input)),
                  )
                : git.execute(input),
      } satisfies GitVcsDriver.GitVcsDriver["Service"],
    };
  });

it.live.each(
  changes.flatMap((kind) => (["before", "inside"] as const).map((t) => [kind, t] as const)),
)(
  "lands only the verified commits when a prerequisite's worker has a %s %s the final landing observation",
  ([kind, timing]) =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b" }, { taskId: "c", dependsOn: ["a", "b"] }],
        1,
      );
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(execution, b);
      const c = yield* team.finish(execution, "c", team.write("c.txt", "from c\n"));
      yield* team.accept(execution, c);
      const target = landingTarget(team, c);
      yield* team.command(execution, { _tag: "checkLanding", target }, human);
      yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
      const aCwd = yield* team.worktree("a");
      const bCwd = yield* team.worktree("b");
      const moving = yield* timedMove(
        git,
        timing,
        { a: aCwd, b: bCwd },
        changeWorker(team, yield* FileSystem.FileSystem, kind, aCwd),
      );
      const guard = yield* Landing.TeamleadLanding.pipe(
        Effect.provide(
          Layer.fresh(Landing.layer).pipe(
            Layer.provide(Layer.succeed(GitVcsDriver.GitVcsDriver, moving.git)),
          ),
        ),
      );
      if (timing === "before") {
        // The final observation follows the move, so nothing is vouched for.
        const refused = yield* guard.verify(team.owner, target).pipe(Effect.flip);
        assert.isTrue(moving.moved());
        assert.include(refused.message, "prerequisite a");
        assert.equal((yield* team.task("c")).landingCheck?.status, "stale");
        assert.isNull((yield* team.task("c")).landingAuthorization);
        return;
      }
      // Inside the bounded interval the guard vouches for the exact commits it was given: c, which
      // carries a's accepted commit and nothing a's worker did after it.
      yield* guard.verify(team.owner, target);
      assert.isTrue(moving.moved());
      const carried = yield* team.git(
        team.workspaceRoot,
        "merge-base",
        "--is-ancestor",
        a.resultSha,
        c.resultSha,
      );
      assert.equal(carried.exitCode, 0);
      if (kind === "commit" || kind === "branch switch") {
        const later = (yield* team.git(aCwd, "rev-parse", "HEAD")).stdout.trim();
        const leaked = yield* team.git(
          team.workspaceRoot,
          "merge-base",
          "--is-ancestor",
          later,
          c.resultSha,
        );
        assert.equal(leaked.exitCode, 1);
      }
      // The next observation catches the change and the next use refuses.
      yield* execution.reconcile(team.owner);
      const refused = yield* guard.verify(team.owner, target).pipe(Effect.flip);
      assert.equal(refused.code, "landing-blocked");
      assert.isNull((yield* team.task("c")).landingAuthorization);
      if (kind === "removal") assert.deepEqual((yield* team.task("a")).acceptedResult, a);
      else {
        assert.isNull((yield* team.task("a")).acceptedResult);
        assert.isTrue((yield* team.task("c")).inputsChanged);
      }
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

// Lets a row act when a dependent's result is verified, or replace how TeamLead execution's
// landing service runs Git, once the team's workers exist.
const tappedTeamlead = () => {
  const tap: {
    verified?: Effect.Effect<void> | undefined;
    execute?: GitVcsDriver.GitVcsDriver["Service"]["execute"] | undefined;
  } = {};
  const { layer } = teamleadLayer(true, false, {
    workers: (workers) => ({
      ...workers,
      verifyResult: (scope, attempt) =>
        workers.verifyResult(scope, attempt).pipe(
          Effect.tap(() =>
            Effect.suspend(() => {
              const once = tap.verified ?? Effect.void;
              tap.verified = undefined;
              return once;
            }),
          ),
        ),
    }),
    landingGit: (git) => ({
      ...git,
      execute: (input) => (tap.execute ?? git.execute)(input),
    }),
  });
  return { tap, layer };
};

it.live.each(
  changes.flatMap((kind) => (["before", "inside"] as const).map((t) => [kind, t] as const)),
)(
  "approves only the verified commits when a prerequisite's worker has a %s %s the final observation",
  ([kind, timing]) => {
    const { tap, layer } = tappedTeamlead();
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b" }, { taskId: "c", dependsOn: ["a", "b"] }],
        1,
      );
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(execution, b);
      const c = yield* team.finish(execution, "c", team.write("c.txt", "from c\n"));
      const aCwd = yield* team.worktree("a");
      const move = changeWorker(team, fs, kind, aCwd);
      const approve = { _tag: "review", review: { result: c, verdict: "approved" } } as const;
      if (timing === "before") {
        // The change lands after c's result is verified, before the locks and the final observation.
        tap.verified = move;
        const refused = yield* team.command(execution, approve, human).pipe(Effect.flip);
        assert.isUndefined(tap.verified);
        assert.include(
          refused.message,
          kind === "removal" ? "prerequisite a" : "prerequisite results changed",
        );
        assert.isNull((yield* team.task("c")).review);
        return;
      }
      const moving = yield* timedMove(
        git,
        "inside",
        { a: aCwd, b: yield* team.worktree("b") },
        move,
      );
      tap.execute = moving.git.execute;
      yield* team.command(execution, approve, human);
      assert.isTrue(moving.moved());
      tap.execute = undefined;
      // The approval names c's exact commit, which carries a's accepted commit only.
      assert.deepEqual((yield* team.task("c")).review?.result, c);
      const carried = yield* team.git(
        team.workspaceRoot,
        "merge-base",
        "--is-ancestor",
        a.resultSha,
        c.resultSha,
      );
      assert.equal(carried.exitCode, 0);
      // The next observation withdraws the approval, or with a's worker gone, accepting waits.
      yield* execution.reconcile(team.owner);
      const accept = team.command(execution, { _tag: "accept", result: c }).pipe(Effect.flip);
      if (kind === "removal") {
        assert.deepEqual((yield* team.task("c")).review?.result, c);
        assert.include((yield* accept).message, "prerequisite a");
      } else {
        assert.isNull((yield* team.task("c")).review);
        assert.isTrue((yield* team.task("c")).inputsChanged);
        assert.deepInclude(yield* accept, { code: "stale-result" });
      }
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.live.each(
  (["target", "destination"] as const).flatMap((moved) =>
    (["before", "inside"] as const).map((t) => [moved, t] as const),
  ),
)(
  "lands only the verified commits when the %s moves %s the final landing observation",
  ([moved, timing]) =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(execution, b);
      const target = landingTarget(team, b);
      yield* team.command(execution, { _tag: "checkLanding", target }, human);
      yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
      const bCwd = yield* team.worktree("b");
      // A commit in b's own worker, or on the local destination branch.
      const move =
        moved === "target"
          ? team.write("later.txt", "later\n")(bCwd)
          : team.write("main.txt", "main\n")(team.workspaceRoot);
      let done = false;
      const once = Effect.suspend(() => {
        if (done) return Effect.void;
        done = true;
        return move.pipe(Effect.orDie);
      });
      // The final observation reads b's worker with status and the destination with for-each-ref.
      const finalRead = (input: Parameters<typeof git.execute>[0]) =>
        moved === "target"
          ? input.cwd === bCwd && input.args.includes("status")
          : input.args.includes("for-each-ref");
      const moving = Layer.succeed(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          input.operation !== "TeamleadLanding" && input.operation !== "TeamleadCheckout.verify"
            ? git.execute(input)
            : timing === "before" && input.args.includes("--show-toplevel")
              ? Effect.andThen(once, git.execute(input))
              : timing === "inside" && finalRead(input)
                ? git.execute(input).pipe(Effect.tap(() => once))
                : git.execute(input),
      });
      const guard = yield* Landing.TeamleadLanding.pipe(
        Effect.provide(Layer.fresh(Landing.layer).pipe(Layer.provide(moving))),
      );
      const reason = moved === "target" ? "Worker commit changed." : "Destination tip changed";
      if (timing === "before") {
        assert.include((yield* guard.verify(team.owner, target).pipe(Effect.flip)).message, reason);
        assert.isTrue(done);
        assert.equal((yield* team.task("b")).landingCheck?.status, "stale");
        assert.isNull((yield* team.task("b")).landingAuthorization);
        return;
      }
      // Inside the bounded interval the guard vouches only for b's exact commit on main's old tip.
      yield* guard.verify(team.owner, target);
      assert.isTrue(done);
      assert.deepEqual((yield* team.task("b")).landingAuthorization, target);
      // The next use reads the move and refuses.
      assert.include((yield* guard.verify(team.owner, target).pipe(Effect.flip)).message, reason);
      assert.isNull((yield* team.task("b")).landingAuthorization);
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

// t48.4: a decision waits for every lock before its final observation, never after it.
it.live.each([
  "approval",
  "acceptance",
  "reviewer attachment",
  "waiver",
  "landing authorization",
] as const)("refuses %s when a prerequisite commits while it waits for the lead's lock", (kind) => {
  const { tap, layer } = tappedTeamlead();
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const store = yield* Store.TeamleadProjectionStore;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const team = yield* stackedTeam(
      [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: kind === "waiver" }],
      1,
    );
    const human = { kind: "user", id: "human" } as const;
    const lead = { kind: "agent", id: team.threadId } as const;
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    const approve = { _tag: "review", review: { result: b, verdict: "approved" } } as const;
    const target = landingTarget(team, b);
    let action: TeamleadCommand["action"] = approve;
    let actor: TeamleadActor = human;
    if (kind === "acceptance" || kind === "landing authorization") {
      yield* team.command(execution, approve, human);
      action = { _tag: "accept", result: b };
      actor = lead;
    }
    if (kind === "landing authorization") {
      yield* team.command(execution, action, lead);
      yield* team.command(execution, { _tag: "checkLanding", target }, human);
      action = { _tag: "authorizeLanding", target };
      actor = human;
    }
    if (kind === "reviewer attachment")
      action = { _tag: "attachReviewer", result: b, policy: team.review };
    if (kind === "waiver") {
      const current = (yield* team.task("b")).currentAttempt!;
      const { planVersion, taskId, attemptId } = current;
      yield* team.command(
        execution,
        { _tag: "revokeReviewer", attempt: { planVersion, taskId, attemptId } },
        human,
      );
      action = { _tag: "acceptWithoutReview", result: b };
    }
    const aCwd = yield* team.worktree("a");
    const reached = yield* Deferred.make<void>();
    if (kind === "landing authorization")
      tap.execute = (input) =>
        input.args.includes("--show-toplevel")
          ? git.execute(input).pipe(Effect.tap(() => Deferred.succeed(reached, undefined)))
          : git.execute(input);
    else tap.verified = Deferred.succeed(reached, undefined).pipe(Effect.asVoid);
    const holding = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* executor
      .withLock(
        team.threadId,
        Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(holding);
    const pending = yield* team
      .command(execution, action, actor)
      .pipe(Effect.flip, Effect.forkScoped);
    // The command has done its slow work and waits for the lock while a's worker commits.
    yield* Deferred.await(reached);
    yield* team.write("later.txt", "later\n")(aCwd);
    yield* Deferred.succeed(release, undefined);
    const refused = yield* Fiber.join(pending);
    assert.include(
      refused.message,
      kind === "landing authorization" ? "prerequisite a" : "prerequisite results changed",
    );
    // No success receipt was recorded for b, and the next observation withdraws b.
    const history = (yield* store.history({ scope: team.owner, limit: 50 })).entries;
    assert.isFalse(
      history.some(
        ({ change }) =>
          change._tag === "command" &&
          change.action._tag === action._tag &&
          JSON.stringify(change.action).includes(b.resultSha),
      ),
    );
    assert.isNull((yield* team.task("b")).landingAuthorization);
    yield* execution.reconcile(team.owner);
    assert.isTrue((yield* team.task("b")).inputsChanged);
    assert.isNull((yield* team.task("b")).acceptedResult);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// Pauses the next worktree checkout after it is created, until the row releases it.
const pausedTeamlead = () => {
  const pause: {
    reached?: Deferred.Deferred<void> | undefined;
    release?: Deferred.Deferred<void> | undefined;
  } = {};
  const { layer } = teamleadLayer(true, false, {
    afterCreateWorktree: () => {
      const { reached, release } = pause;
      if (!reached || !release) return Effect.void;
      pause.reached = undefined;
      return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
    },
  });
  return { pause, layer };
};

// t48.1: a run a halt queued at release starts on resume only while TeamLead's records allow it.
it.live.each(
  (["dependent", "reviewer"] as const).flatMap((worker) =>
    (["recorded move", "missing worktree"] as const).map((change) => [worker, change] as const),
  ),
)("resumes a %s queued by a halt only on current inputs after a %s", ([worker, change]) => {
  const { pause, layer } = pausedTeamlead();
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam(
      [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
      1,
    );
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const arm = () => {
      pause.reached = reached;
      pause.release = release;
    };
    if (worker === "dependent") arm();
    yield* team.accept(execution, a);
    // b's own checkout finishes before the reviewer's checkout is paused.
    if (worker === "reviewer") yield* team.worktree("b");
    const b =
      worker === "reviewer"
        ? yield* Effect.suspend(() => {
            arm();
            return team.finish(execution, "b", team.write("b.txt", "from b\n"));
          })
        : undefined;
    // The checkout pauses, the team halts, and the released run is queued by the hold.
    yield* Deferred.await(reached);
    yield* team.command(execution, { _tag: "halt", planVersion: 1 }, human);
    yield* Deferred.succeed(release, undefined);
    const task = yield* team.task("b");
    const paused = worker === "dependent" ? task.currentAttempt : task.reviewGate!.reviewer!;
    const child = paused!.child!.threadId;
    assert.equal((yield* team.preparedChild(child)).runs[0]?.status, "queued");
    yield* execution.recover;
    const aCwd = yield* team.worktree("a");
    if (change === "recorded move") yield* team.write("later.txt", "later\n")(aCwd);
    else yield* fs.rename(aCwd, `${aCwd}-moved`);
    yield* team.command(execution, { _tag: "resume", planVersion: 1 }, human);
    const first = (yield* orchestrator.getThreadProjection(child)).runs[0]!;
    if (change === "recorded move") {
      // Resume records the move before it resumes queues, so the queued run never starts.
      assert.isTrue((yield* team.task("b")).inputsChanged);
      assert.notInclude(["queued", "starting", "running"], first.status);
      if (worker === "reviewer") {
        assert.deepInclude((yield* team.task("b")).reviewGate, {
          status: "blocked",
          reasonCode: "prerequisites",
        });
        return;
      }
      assert.equal((yield* team.task("b")).currentAttempt?.status, "cancelled");
      // Retried on current inputs: a's new result is accepted, then b starts from it.
      const moved = (yield* team.task("a")).currentAttempt!;
      const a2 = { ...a, resultSha: moved.resultSha! };
      assert.notEqual(a2.resultSha, a.resultSha);
      yield* team.accept(execution, a2);
      const stale = (yield* team.task("b")).currentAttempt!;
      yield* team.command(execution, {
        _tag: "retry",
        attempt: {
          planVersion: stale.planVersion,
          taskId: stale.taskId,
          attemptId: stale.attemptId,
        },
      });
      assert.deepEqual((yield* team.task("b")).currentAttempt?.inputs?.results, [a2]);
      assert.isTrue(yield* team.contains(yield* team.worktree("b"), a2.resultSha));
      return;
    }
    // A missing worktree withdraws nothing, so the confirmed checkout resumes. Nothing built on a
    // is approved or accepted until a's worker shows its result again.
    assert.notInclude(["queued", "cancelled"], first.status);
    assert.deepEqual((yield* team.task("a")).acceptedResult, a);
    if (worker === "reviewer") {
      // Settling the approval waits for a's worker, and the pass is retried later.
      const waiting = yield* team
        .settleReview(execution, "b", b!.resultSha, "approved", "Looks right.")
        .pipe(Effect.flip);
      assert.include(waiting.message, "prerequisite a");
      assert.isNull((yield* team.task("b")).acceptedResult);
      assert.notEqual((yield* team.task("b")).reviewGate?.status, "settled");
      return;
    }
    const result = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    const approve = { _tag: "review", review: { result, verdict: "approved" } } as const;
    assert.include(
      (yield* team.command(execution, approve, human).pipe(Effect.flip)).message,
      "prerequisite a",
    );
    yield* fs.rename(`${aCwd}-moved`, aCwd);
    yield* team.command(execution, approve, human);
    yield* team.command(execution, { _tag: "accept", result });
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// t48.5: a run that passes its release check and then waits starts after a prerequisite moves.
// Starting is liveness: the move is detected on the next observation, the result is never
// accepted, and the task is retried on current inputs with its history kept.
it.live.each(["dependent", "reviewer"] as const)(
  "detects and retries a %s that starts after a prerequisite moves during its release",
  (worker) => {
    const tap: { released?: Effect.Effect<void> | undefined } = {};
    const { layer } = teamleadLayer(true, false, {
      workers: (workers) => ({
        ...workers,
        reconcile: (scope, plan, task, attempt, canLaunch, cancel, review, previous, canRelease) =>
          workers.reconcile(
            scope,
            plan,
            task,
            attempt,
            canLaunch,
            cancel,
            review,
            previous,
            canRelease?.pipe(
              Effect.tap((allowed) =>
                Effect.suspend(() => {
                  const once = allowed ? tap.released : undefined;
                  if (once) tap.released = undefined;
                  return once ?? Effect.void;
                }),
              ),
            ),
          ),
      }),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
        1,
      );
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      const aCwd = yield* team.worktree("a");
      const checked = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const arm = () => {
        tap.released = Deferred.succeed(checked, undefined).pipe(
          Effect.andThen(Deferred.await(go)),
        );
      };
      if (worker === "dependent") arm();
      yield* team.accept(execution, a);
      if (worker === "reviewer") {
        yield* team.worktree("b");
        arm();
        yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      }
      // The release check passed; a's worker commits before the run is released.
      yield* Deferred.await(checked);
      yield* team.write("later.txt", "later\n")(aCwd);
      yield* Deferred.succeed(go, undefined);
      const task = yield* team.task("b");
      const started = worker === "dependent" ? task.currentAttempt : task.reviewGate!.reviewer!;
      assert.equal(
        (yield* team.preparedChild(started!.child!.threadId)).runs[0]?.status,
        "starting",
      );
      // The next observation records the move.
      yield* execution.reconcile(team.owner);
      assert.isTrue((yield* team.task("b")).inputsChanged);
      assert.isNull((yield* team.task("a")).acceptedResult);
      if (worker === "reviewer") {
        // The started reviewer finishes; its approval settles nothing.
        const result = (yield* team.task("b")).currentAttempt!.resultSha!;
        yield* team.settleReview(execution, "b", result, "approved", "Looks right.");
        assert.deepInclude((yield* team.task("b")).reviewGate, {
          status: "blocked",
          reasonCode: "prerequisites",
        });
        assert.isNull((yield* team.task("b")).acceptedResult);
        return;
      }
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const approve = { _tag: "review", review: { result: b, verdict: "approved" } } as const;
      assert.deepInclude(yield* team.command(execution, approve, human).pipe(Effect.flip), {
        code: "stale-result",
      });
      // Retried on a's current result; the stale attempt stays in history.
      const a2 = { ...a, resultSha: (yield* team.task("a")).currentAttempt!.resultSha! };
      yield* team.accept(execution, a2);
      const stale = (yield* team.task("b")).currentAttempt!;
      const ref = {
        planVersion: stale.planVersion,
        taskId: stale.taskId,
        attemptId: stale.attemptId,
      };
      yield* team.command(execution, { _tag: "retry", attempt: ref });
      assert.deepEqual((yield* team.task("b")).currentAttempt?.inputs?.results, [a2]);
      assert.isTrue(yield* team.contains(yield* team.worktree("b"), a2.resultSha));
      assert.equal((yield* store.getAttempt(team.owner, ref))?.resultSha, b.resultSha);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// t48.6: a worker or reviewer starts only from a checkout whose tracked files match its commit.
it.live.each(["dependent", "reviewer"] as const)(
  "fails a %s before its provider starts when a tracked file in its new checkout is edited",
  (worker) => {
    const edit: { apply?: ((path: string) => Effect.Effect<void>) | undefined } = {};
    const { layer } = teamleadLayer(true, false, {
      afterCreateWorktree: (path) =>
        Effect.suspend(() => {
          const apply = edit.apply;
          edit.apply = undefined;
          return apply ? apply(path) : Effect.void;
        }),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
        1,
      );
      // An unstaged edit to a tracked file, right after the checkout is created.
      const arm = (file: string) => {
        edit.apply = (path) => fs.writeFileString(`${path}/${file}`, "edited\n").pipe(Effect.orDie);
      };
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      if (worker === "dependent") arm("a.txt");
      yield* team.accept(execution, a);
      if (worker === "reviewer") {
        yield* team.worktree("b");
        arm("b.txt");
        yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      }
      const task = yield* team.task("b");
      const started = worker === "dependent" ? task.currentAttempt : task.reviewGate!.reviewer!;
      const first = (yield* team.preparedChild(started!.child!.threadId)).runs[0]!;
      assert.isUndefined(edit.apply);
      assert.equal(first.status, "failed");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// t53.1: a pinned checkout is read again right before its provider starts, after every wait.
it.live.each([
  ["dependent", "tracked edit", "its release"],
  ["reviewer", "commit", "its release"],
  ["dependent", "commit", "a halt queued it"],
  ["reviewer", "tracked edit", "a halt queued it"],
] as const)("starts no %s whose pinned checkout gets a %s after %s", ([worker, change, timing]) => {
  const started: ThreadId[] = [];
  const { layer } = teamleadLayer(true, false, {
    startTurn: (threadId) => Effect.sync(() => void started.push(threadId)),
  });
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const effects = yield* OrchestrationEffectWorkerV2;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam(
      [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
      1,
    );
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    if (worker === "reviewer") yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    const task = yield* team.task("b");
    const pinned = worker === "dependent" ? task.currentAttempt! : task.reviewGate!.reviewer!;
    const child = pinned.child!.threadId;
    const cwd = (yield* team.preparedChild(child)).thread.worktreePath!;
    const firstRun = orchestrator.getThreadProjection(child).pipe(Effect.map((p) => p.runs[0]!));
    const halted = timing === "a halt queued it";
    if (halted) {
      // The outbox takes the released start and the hold queues it again.
      yield* team.command(execution, { _tag: "halt", planVersion: 1 }, human);
      yield* effects.drain();
      assert.equal((yield* firstRun).status, "queued");
    }
    if (change === "commit") yield* team.write("later.txt", "later\n")(cwd);
    else yield* fs.writeFileString(`${cwd}/shared.txt`, "edited\n");
    if (halted) yield* team.command(execution, { _tag: "resume", planVersion: 1 }, human);
    yield* effects.drain();
    // The start is refused before the provider gets a turn.
    assert.equal((yield* firstRun).status, "failed");
    assert.notInclude(started, child);
    yield* execution.reconcile(team.owner);
    if (worker === "reviewer") {
      // Restoring the file changes nothing: the review failed and b is not accepted.
      if (change === "tracked edit") yield* fs.writeFileString(`${cwd}/shared.txt`, "base\n");
      yield* execution.reconcile(team.owner);
      assert.deepInclude((yield* team.task("b")).reviewGate, {
        status: "blocked",
        reasonCode: "review-failed",
      });
      assert.isNull((yield* team.task("b")).acceptedResult);
      return;
    }
    const failed = (yield* team.task("b")).currentAttempt!;
    assert.equal(failed.status, "failed");
    // A retry starts from a new checkout of a's accepted result.
    const { planVersion, taskId, attemptId } = failed;
    yield* team.command(execution, { _tag: "retry", attempt: { planVersion, taskId, attemptId } });
    const retried = (yield* team.task("b")).currentAttempt!;
    assert.notEqual(retried.attemptId, attemptId);
    assert.isTrue(yield* team.contains(yield* team.worktree("b"), a.resultSha));
    yield* effects.drain();
    assert.include(started, retried.child!.threadId);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// t60.1: the checkout is read again right before the prompt is sent, after the run is marked
// running and after the checkpoint baseline, context and ownership reads.
it.live.each(["dependent", "reviewer"] as const)(
  "starts no %s whose pinned checkout gets a tracked edit after its run is marked running",
  (worker) => {
    const started: ThreadId[] = [];
    const armed: { child?: ThreadId | undefined; edit?: Effect.Effect<void> | undefined } = {};
    const { layer } = teamleadLayer(true, false, {
      startTurn: (threadId) => Effect.sync(() => void started.push(threadId)),
      // The first read that finds the child's run running comes after the running write.
      projections: (store) => ({
        ...store,
        getRun: (threadId, runId) =>
          store.getRun(threadId, runId).pipe(
            Effect.tap((run) =>
              Effect.suspend(() => {
                const edit =
                  run?.status === "running" && threadId === armed.child ? armed.edit : undefined;
                if (edit) armed.edit = undefined;
                return edit ?? Effect.void;
              }),
            ),
          ),
      }),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const effects = yield* OrchestrationEffectWorkerV2;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
        1,
      );
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      if (worker === "reviewer")
        yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const task = yield* team.task("b");
      const pinned = worker === "dependent" ? task.currentAttempt! : task.reviewGate!.reviewer!;
      const child = pinned.child!.threadId;
      const cwd = (yield* team.preparedChild(child)).thread.worktreePath!;
      armed.child = child;
      armed.edit = fs.writeFileString(`${cwd}/a.txt`, "during start\n").pipe(Effect.orDie);
      yield* effects.drain();
      assert.isUndefined(armed.edit, "the edit did not run inside the start");
      const projection = yield* orchestrator.getThreadProjection(child);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.notInclude(started, child);
      assert.include(
        JSON.stringify(projection.turnItems),
        "A tracked file in the checkout differs",
      );
      yield* fs.writeFileString(`${cwd}/a.txt`, "from a\n");
      yield* execution.reconcile(team.owner);
      if (worker === "reviewer") {
        assert.deepInclude((yield* team.task("b")).reviewGate, {
          status: "blocked",
          reasonCode: "review-failed",
        });
        assert.isNull((yield* team.task("b")).acceptedResult);
        return;
      }
      assert.equal((yield* team.task("b")).currentAttempt?.status, "failed");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// t60.2: a checkout that hides tracked files from Git status is refused and left as it is.
it.live.each([
  ["dependent", "sparse checkout"],
  ["reviewer", "skip-worktree"],
  ["dependent", "assume-unchanged"],
] as const)("starts no %s whose checkout hides tracked files with %s", ([worker, hide]) => {
  const started: ThreadId[] = [];
  const { layer } = teamleadLayer(true, false, {
    startTurn: (threadId) => Effect.sync(() => void started.push(threadId)),
  });
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const effects = yield* OrchestrationEffectWorkerV2;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam(
      [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
      1,
    );
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    if (worker === "reviewer") yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    const task = yield* team.task("b");
    const pinned = worker === "dependent" ? task.currentAttempt! : task.reviewGate!.reviewer!;
    const child = pinned.child!.threadId;
    const cwd = (yield* team.preparedChild(child)).thread.worktreePath!;
    if (hide === "sparse checkout")
      yield* team.git(cwd, "sparse-checkout", "set", "--no-cone", "/shared.txt");
    else if (hide === "skip-worktree") {
      yield* team.git(cwd, "update-index", "--skip-worktree", "a.txt");
      yield* fs.remove(`${cwd}/a.txt`);
    } else {
      yield* team.git(cwd, "update-index", "--assume-unchanged", "shared.txt");
      yield* fs.writeFileString(`${cwd}/shared.txt`, "edited\n");
    }
    // Git status shows a clean checkout at the pinned commit.
    assert.equal((yield* team.git(cwd, "status", "--porcelain")).stdout, "");
    yield* effects.drain();
    const projection = yield* orchestrator.getThreadProjection(child);
    assert.equal(projection.runs[0]?.status, "failed");
    assert.notInclude(started, child);
    assert.include(JSON.stringify(projection.turnItems), "from Git status");
    // Nothing in the checkout was changed.
    if (hide === "assume-unchanged") assert.equal(yield* team.read(cwd, "shared.txt"), "edited\n");
    else assert.isFalse(yield* fs.exists(`${cwd}/a.txt`));
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// t84.1: a new checkout that fails its first check keeps the work in it, and the failure names it.
it.live("keeps a new dependent checkout that fails its first check, and names it", () => {
  const armed: { edit?: ((path: string) => Effect.Effect<void>) | undefined } = {};
  const { layer } = teamleadLayer(true, false, {
    afterCreateWorktree: (path) =>
      Effect.suspend(() => {
        const edit = armed.edit;
        armed.edit = undefined;
        return edit ? edit(path) : Effect.void;
      }),
  });
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    let kept = "";
    armed.edit = (path) =>
      fs
        .writeFileString(`${path}/a.txt`, "mine\n")
        .pipe(
          Effect.andThen(fs.writeFileString(`${path}/scratch.txt`, "scratch\n")),
          Effect.andThen(Effect.sync(() => void (kept = path))),
          Effect.orDie,
        );
    yield* team.accept(execution, a);
    // The dependent's preparation fails its first check of the new checkout.
    const child = (yield* team.task("b")).currentAttempt!.child!.threadId;
    const prepared = yield* team.preparedChild(child);
    assert.equal(prepared.runs[0]?.status, "failed");
    assert.notEqual(kept, "", "b's checkout was never created");
    assert.equal(yield* team.read(kept, "a.txt"), "mine\n");
    assert.equal(yield* team.read(kept, "scratch.txt"), "scratch\n");
    assert.include(
      JSON.stringify(yield* orchestrator.getThreadProjection(child)),
      `TeamLead left the checkout at ${kept} as it is.`,
    );
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// t60.7: a pending start whose inputs TeamLead already withdrew is retired before delivery.
it.live.each(["dependent", "reviewer"] as const)(
  "retires a pending %s start whose prerequisites TeamLead withdrew before delivery",
  (worker) => {
    const started: ThreadId[] = [];
    const { layer } = teamleadLayer(true, false, {
      startTurn: (threadId) => Effect.sync(() => void started.push(threadId)),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const effects = yield* OrchestrationEffectWorkerV2;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
        1,
      );
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      if (worker === "reviewer")
        yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const task = yield* team.task("b");
      const pinned = worker === "dependent" ? task.currentAttempt! : task.reviewGate!.reviewer!;
      const child = pinned.child!.threadId;
      assert.equal((yield* team.preparedChild(child)).runs[0]?.status, "starting");
      // a's worker commits; TeamLead records the move while the start waits in the outbox.
      yield* team.write("later.txt", "later\n")(yield* team.worktree("a"));
      yield* execution.reconcile(team.owner);
      assert.isTrue((yield* team.task("b")).inputsChanged);
      yield* effects.drain();
      const projection = yield* orchestrator.getThreadProjection(child);
      assert.equal(projection.runs[0]?.status, "cancelled");
      assert.notInclude(started, child);
      assert.include(JSON.stringify(projection.turnItems), "TeamLead withdrew this work");
      yield* execution.reconcile(team.owner);
      if (worker === "reviewer") {
        assert.deepInclude((yield* team.task("b")).reviewGate, {
          status: "blocked",
          reasonCode: "prerequisites",
        });
        return;
      }
      const stale = (yield* team.task("b")).currentAttempt!;
      assert.equal(stale.status, "cancelled");
      // Retried on a's current result once it is accepted again.
      const a2 = { ...a, resultSha: (yield* team.task("a")).currentAttempt!.resultSha! };
      yield* team.accept(execution, a2);
      const { planVersion, taskId, attemptId } = stale;
      yield* team.command(execution, {
        _tag: "retry",
        attempt: { planVersion, taskId, attemptId },
      });
      assert.deepEqual((yield* team.task("b")).currentAttempt?.inputs?.results, [a2]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// t66.8: TeamLead reads its record of the work at the same last point before the prompt as the
// checkout. A start whose prerequisites it withdrew while the start waited is retired unsent.
it.live.each(["dependent", "reviewer"] as const)(
  "sends no prompt to a %s whose prerequisites TeamLead withdraws while its start waits for the checkpoint",
  (worker) => {
    const started: ThreadId[] = [];
    const armed: {
      child?: ThreadId | undefined;
      wait?: Effect.Effect<void> | undefined;
    } = {};
    const { layer } = teamleadLayer(true, false, {
      startTurn: (threadId) => Effect.sync(() => void started.push(threadId)),
      // The first read that finds the child's run running follows the running write and its
      // checkpoint, and comes before the prompt is sent.
      projections: (store) => ({
        ...store,
        getRun: (threadId, runId) =>
          store.getRun(threadId, runId).pipe(
            Effect.tap((run) =>
              Effect.suspend(() => {
                const wait =
                  run?.status === "running" && threadId === armed.child ? armed.wait : undefined;
                if (wait) armed.wait = undefined;
                return wait ?? Effect.void;
              }),
            ),
          ),
      }),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const effects = yield* OrchestrationEffectWorkerV2;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
        1,
      );
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      if (worker === "reviewer")
        yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const task = yield* team.task("b");
      const pinned = worker === "dependent" ? task.currentAttempt! : task.reviewGate!.reviewer!;
      const child = pinned.child!.threadId;
      assert.equal((yield* team.preparedChild(child)).runs[0]?.status, "starting");
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      armed.child = child;
      armed.wait = Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const drained = yield* effects.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(reached);
      // a's worker commits and TeamLead records it while the start is running and unsent.
      yield* team.write("later.txt", "later\n")(yield* team.worktree("a"));
      yield* execution.reconcile(team.owner);
      assert.isTrue((yield* team.task("b")).inputsChanged);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drained);
      const projection = yield* orchestrator.getThreadProjection(child);
      assert.notInclude(started, child, "the withdrawn start reached the provider");
      assert.equal(projection.runs[0]?.status, "failed");
      assert.include(JSON.stringify(projection.turnItems), "TeamLead withdrew it");
      yield* execution.reconcile(team.owner);
      if (worker === "reviewer") {
        assert.deepInclude((yield* team.task("b")).reviewGate, {
          status: "blocked",
          reasonCode: "prerequisites",
        });
        assert.isNull((yield* team.task("b")).acceptedResult);
        return;
      }
      const stale = (yield* team.task("b")).currentAttempt!;
      assert.equal(stale.status, "failed");
      // Retried on a's current result once it is accepted again.
      const a2 = { ...a, resultSha: (yield* team.task("a")).currentAttempt!.resultSha! };
      yield* team.accept(execution, a2);
      const { planVersion, taskId, attemptId } = stale;
      yield* team.command(execution, {
        _tag: "retry",
        attempt: { planVersion, taskId, attemptId },
      });
      assert.deepEqual((yield* team.task("b")).currentAttempt?.inputs?.results, [a2]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// t70.5: right before the prompt is sent, a pinned start's checkout must hold its pinned commit on
// its recorded branch, for both roles.
it.live.each([
  ["dependent", "another branch"],
  ["dependent", "a detached HEAD"],
  ["reviewer", "another branch"],
  ["reviewer", "a detached HEAD"],
] as const)(
  "sends no prompt to a %s whose checkout switches to %s at its pinned commit while its start waits for the checkpoint",
  ([worker, change]) => {
    const started: ThreadId[] = [];
    const armed: {
      child?: ThreadId | undefined;
      wait?: Effect.Effect<void> | undefined;
    } = {};
    const { layer } = teamleadLayer(true, false, {
      startTurn: (threadId) => Effect.sync(() => void started.push(threadId)),
      // The first read that finds the child's run running follows the running write and its
      // checkpoint, and comes before the prompt is sent.
      projections: (store) => ({
        ...store,
        getRun: (threadId, runId) =>
          store.getRun(threadId, runId).pipe(
            Effect.tap((run) =>
              Effect.suspend(() => {
                const wait =
                  run?.status === "running" && threadId === armed.child ? armed.wait : undefined;
                if (wait) armed.wait = undefined;
                return wait ?? Effect.void;
              }),
            ),
          ),
      }),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const effects = yield* OrchestrationEffectWorkerV2;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: worker === "reviewer" }],
        1,
      );
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      if (worker === "reviewer")
        yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const task = yield* team.task("b");
      const pinned = worker === "dependent" ? task.currentAttempt! : task.reviewGate!.reviewer!;
      const child = pinned.child!.threadId;
      const prepared = yield* team.preparedChild(child);
      assert.equal(prepared.runs[0]?.status, "starting");
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      armed.child = child;
      armed.wait = Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const drained = yield* effects.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(reached);
      // The checkout leaves its branch at the same commit while the start is running and unsent.
      const cwd = prepared.thread.worktreePath!;
      const before = yield* team.head(cwd);
      yield* change === "another branch"
        ? team.git(cwd, "switch", "-c", "elsewhere")
        : team.git(cwd, "switch", "--detach");
      assert.equal(yield* team.head(cwd), before);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drained);
      const projection = yield* orchestrator.getThreadProjection(child);
      assert.notInclude(started, child, "the start on another branch reached the provider");
      assert.equal(projection.runs[0]?.status, "failed");
      assert.include(
        JSON.stringify(projection.turnItems),
        `The checkout is on ${change === "another branch" ? "branch elsewhere" : "a detached HEAD"}, not its branch ${projection.thread.branch}.`,
      );
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// t60.3, t66.5: an automatic signoff reads the reviewer's run and checkout in its final observation.
it.live.each(["commit", "tracked edit", "hidden edit"] as const)(
  "settles no automatic review whose reviewer checkout gets a %s during auto-accept validation",
  (change) => {
    const armed: { edit?: Effect.Effect<void> | undefined } = {};
    const { layer } = teamleadLayer(true, false, {
      workers: (workers) => ({
        ...workers,
        validate: (scope, plan, review) =>
          workers.validate(scope, plan, review).pipe(
            Effect.tap(() =>
              Effect.suspend(() => {
                const edit = review === "accept" ? armed.edit : undefined;
                if (edit) armed.edit = undefined;
                return edit ?? Effect.void;
              }),
            ),
          ),
      }),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: true }],
        1,
      );
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      yield* team.worktree("b");
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const reviewer = (yield* team.task("b")).reviewGate!.reviewer!.child!.threadId;
      const cwd = (yield* team.preparedChild(reviewer)).thread.worktreePath!;
      // The review is clean when its verdict is read; the reviewer's checkout changes after that.
      armed.edit = (
        change === "commit"
          ? team.write("later.txt", "later\n")(cwd)
          : change === "tracked edit"
            ? fs.writeFileString(`${cwd}/b.txt`, "edited\n")
            : // Git status shows no change to a file marked assume-unchanged.
              Effect.andThen(
                team.git(cwd, "update-index", "--assume-unchanged", "b.txt"),
                fs.writeFileString(`${cwd}/b.txt`, "edited\n"),
              )
      ).pipe(Effect.orDie);
      yield* team.settleReview(execution, "b", b.resultSha, "approved", "Looks right.");
      assert.isUndefined(armed.edit, "auto-accept validation did not run");
      yield* execution.reconcile(team.owner);
      assert.deepInclude((yield* team.task("b")).reviewGate, {
        status: "blocked",
        reasonCode: "review-checkout",
      });
      assert.isNull((yield* team.task("b")).acceptedResult);
      const history = (yield* store.history({ scope: team.owner, limit: 50 })).entries;
      assert.isFalse(
        history.some(
          ({ change }) => change._tag === "reviewGate" && change.gate.status === "settled",
        ),
      );
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// The lead lands an authorized local target with its MCP tool.
const landByLead = (
  team: Effect.Success<ReturnType<typeof stackedTeam>>,
  target: TeamleadLandingTarget,
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server.callTool({ name: "teamlead_check_landing", arguments: { target } }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: team.owner.environmentId,
        requestNamespace: "session:lead",
        thread: {
          threadId: team.threadId,
          providerSessionId: "lead",
          providerInstanceId: instanceId,
          subagent: false,
        },
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, stackedClient),
    ),
  );

// t66.5-6: an automatic signoff needs the same full, clean checkouts of the result and of every
// result it was built on as any other decision, in its final observation.
it.live.each([
  ["a's checkout", "hides a.txt with a sparse checkout"],
  ["b's checkout", "gets a tracked edit"],
  ["b's checkout", "switches to another branch"],
] as const)(
  "settles no automatic review when %s %s during auto-accept validation",
  ([, change]) => {
    const armed: { edit?: Effect.Effect<void> | undefined } = {};
    const { layer } = teamleadLayer(true, false, {
      workers: (workers) => ({
        ...workers,
        validate: (scope, plan, review) =>
          workers.validate(scope, plan, review).pipe(
            Effect.tap(() =>
              Effect.suspend(() => {
                const edit = review === "accept" ? armed.edit : undefined;
                if (edit) armed.edit = undefined;
                return edit ?? Effect.void;
              }),
            ),
          ),
      }),
    });
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const store = yield* Store.TeamleadProjectionStore;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam(
        [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: true }],
        1,
      );
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const aCwd = yield* team.worktree("a");
      const bCwd = yield* team.worktree("b");
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      armed.edit =
        change === "hides a.txt with a sparse checkout"
          ? team
              .git(aCwd, "sparse-checkout", "set", "--no-cone", "/shared.txt")
              .pipe(Effect.asVoid, Effect.orDie)
          : change === "gets a tracked edit"
            ? fs.writeFileString(`${bCwd}/b.txt`, "edited\n").pipe(Effect.orDie)
            : team.git(bCwd, "switch", "-c", "alt").pipe(Effect.asVoid, Effect.orDie);
      // A pass that finds b's own checkout changed defers to the next one, which records it.
      yield* team
        .settleReview(execution, "b", b.resultSha, "approved", "Looks right.")
        .pipe(Effect.catchTags({ TeamleadError: () => Effect.void }));
      assert.isUndefined(armed.edit, "auto-accept validation did not run");
      yield* execution.reconcile(team.owner);
      assert.notEqual((yield* team.task("b")).reviewGate?.status, "settled");
      assert.isNull((yield* team.task("b")).acceptedResult);
      const history = (yield* store.history({ scope: team.owner, limit: 50 })).entries;
      assert.isFalse(
        history.some(
          ({ change }) => change._tag === "reviewGate" && change.gate.status === "settled",
        ),
        "a settled review reached history",
      );
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// t66.5: a prerequisite whose checkout hides an edited file with assume-unchanged shows no clean
// result, so nothing built on it is approved or landed.
it.live.each(["approval", "landing"] as const)(
  "refuses the %s of a result whose prerequisite hides an edited file from Git status",
  (decision) =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      const root = team.workspaceRoot;
      const tip = yield* team.head(root);
      const target = {
        ...landingTarget(team, b),
        operation: "merge",
        destinationTipSha: tip,
      } as const;
      if (decision === "landing") {
        yield* team.accept(execution, b);
        yield* team.command(execution, { _tag: "checkLanding", target }, human);
        yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
        yield* team.git(root, "switch", "-c", "work");
      }
      // Git status shows a's checkout clean at its accepted commit.
      const aCwd = yield* team.worktree("a");
      yield* team.git(aCwd, "update-index", "--assume-unchanged", "a.txt");
      yield* fs.writeFileString(`${aCwd}/a.txt`, "edited\n");
      assert.equal((yield* team.git(aCwd, "status", "--porcelain")).stdout, "");
      if (decision === "approval") {
        const refused = yield* team
          .command(execution, { _tag: "review", review: { result: b, verdict: "approved" } }, human)
          .pipe(Effect.flip);
        assert.include(refused.message, "prerequisite results changed");
        assert.isNull((yield* team.task("b")).review);
        return;
      }
      const landed = yield* landByLead(team, target);
      assert.isTrue(landed.isError, JSON.stringify(landed));
      assert.equal((yield* team.git(root, "rev-parse", "refs/heads/main")).stdout.trim(), tip);
      assert.isNull((yield* team.task("b")).landingAuthorization);
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

// t60.5, t70.1-2, t80.4: TeamLead lands a local merge or cherry-pick itself, from the authorized tip
// to the exact result, onto a branch no worktree holds. It refuses a branch a worktree has checked
// out or is rebasing, and changes nothing then. A main already at the result is reported as already
// landed, without a claim or a write.
it.live.each([
  ["cherry-pick", "moves main"],
  ["merge", "moves main"],
  ["cherry-pick", "refuses a main that moved"],
  ["merge", "refuses a main a worktree has checked out"],
  ["merge", "refuses a main a worktree is rebasing"],
  ["merge", "reports a main already at the result"],
  ["merge", "refuses a main that moved away from the result"],
  ["merge", "refuses a main checked out as Main"],
  ["merge", "refuses a main that is a symbolic ref"],
  ["cherry-pick", "refuses a main that reverted the result"],
  ["cherry-pick", "reports a main already at a result that adds and removes a file"],
  ["cherry-pick", "refuses a shallow repository"],
  ["merge", "refuses a branch held under a final sigma"],
] as const)("lands a local %s itself: it %s", ([operation, situation]) =>
  Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam([{ taskId: "a" }], 1);
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    // t84.5: a result whose second commit removes the file its first one added.
    const addsAndRemoves =
      situation === "reports a main already at a result that adds and removes a file";
    const a = yield* team.finish(execution, "a", (cwd) =>
      team
        .write(
          "a.txt",
          "from a\n",
        )(cwd)
        .pipe(
          Effect.andThen(
            addsAndRemoves
              ? team
                  .git(cwd, "rm", "-q", "a.txt")
                  .pipe(Effect.andThen(team.git(cwd, "commit", "-q", "-m", "remove a.txt")))
              : Effect.void,
          ),
          Effect.asVoid,
        ),
    );
    yield* team.accept(execution, a);
    // The lead's checkout has main checked out. For a merge, main has moved on since the base, or
    // another writer has already moved it to a's result.
    const root = team.workspaceRoot;
    const current =
      situation === "reports a main already at the result" ||
      situation === "refuses a main that moved away from the result" ||
      situation === "refuses a main that reverted the result" ||
      addsAndRemoves;
    if (current) {
      yield* team.git(root, "switch", "-c", "work");
      yield* team.git(root, "update-ref", "refs/heads/main", a.resultSha);
    } else if (operation === "merge") yield* team.write("main.txt", "main\n")(root);
    const tip = (yield* team.git(root, "rev-parse", "refs/heads/main")).stdout.trim();
    // t89.2: the destination σ is held as ς, which Unicode case folding treats as the same name.
    const sigma = situation === "refuses a branch held under a final sigma";
    if (sigma) yield* team.git(root, "branch", "σ", tip);
    const target = {
      ...landingTarget(team, a),
      operation,
      destinationTipSha: tip,
      ...(sigma ? { destinationRef: "refs/heads/σ" } : {}),
    } as const;
    yield* team.command(execution, { _tag: "checkLanding", target }, human);
    yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
    // An unfinished rebase of main leaves HEAD detached, as it stops at its failing exec step.
    if (situation === "refuses a main a worktree is rebasing")
      yield* team.git(root, "rebase", "--exec", "false", "HEAD~1");
    // The user works on another branch there, so no worktree has main checked out.
    else if (situation !== "refuses a main a worktree has checked out" && !current)
      yield* team.git(root, "switch", "-c", "work");
    if (situation === "refuses a main that moved") {
      yield* team.write("later.txt", "later\n")(root);
      yield* team.git(root, "branch", "-f", "main", "HEAD");
    }
    // t81.1: main loses the result after the authorization, before the lead lands it.
    if (situation === "refuses a main that moved away from the result")
      yield* team.git(root, "update-ref", "refs/heads/main", team.plan.baseSha);
    // t84.2: the root holds main under another spelling, which a case-insensitive filesystem
    // resolves to the same branch.
    if (situation === "refuses a main checked out as Main")
      yield* team.git(root, "symbolic-ref", "HEAD", "refs/heads/Main");
    if (sigma) yield* team.git(root, "symbolic-ref", "HEAD", "refs/heads/ς");
    // t89.1: a shallow clone cannot confirm what main already has.
    if (situation === "refuses a shallow repository")
      yield* fs.writeFileString(`${root}/.git/shallow`, `${team.plan.baseSha}\n`);
    // t84.3: main becomes an alias of the branch the root has checked out.
    if (situation === "refuses a main that is a symbolic ref")
      yield* team.git(root, "symbolic-ref", "refs/heads/main", "refs/heads/work");
    // t84.4: another writer reverts the result on main after the authorization.
    if (situation === "refuses a main that reverted the result") {
      const reverted = (yield* team.git(
        root,
        "commit-tree",
        `${team.plan.baseSha}^{tree}`,
        "-p",
        a.resultSha,
        "-m",
        "revert",
      )).stdout.trim();
      yield* team.git(root, "update-ref", "refs/heads/main", reverted);
    }
    const branches = () =>
      team
        .git(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")
        .pipe(Effect.map((r) => r.stdout));
    const before = yield* branches();
    const reflog = () =>
      team.git(root, "reflog", "show", "refs/heads/main").pipe(Effect.map((r) => r.stdout));
    const logged = yield* reflog();
    const landed = yield* landByLead(team, target);
    const text = JSON.stringify(landed);
    if (situation !== "moves main") {
      assert.isTrue(landed.isError, text);
      // main and every other branch stay where they were.
      assert.equal(yield* branches(), before);
      if (situation === "reports a main already at the result" || addsAndRemoves) {
        assert.include(
          text,
          `refs/heads/main is already at ${a.resultSha}, so this result is already landed. TeamLead wrote nothing.`,
        );
        assert.notInclude(text, "landedSha");
        assert.equal(yield* reflog(), logged);
        assert.isUndefined((yield* team.task("a")).landingCheck?.landing);
        assert.deepEqual((yield* team.task("a")).landingAuthorization, target);
        return;
      }
      if (situation === "refuses a shallow repository") {
        assert.include(text, "The repository is a shallow clone");
        assert.deepEqual((yield* team.task("a")).landingAuthorization, target);
        return;
      }
      if (sigma) {
        assert.include(text, `σ is checked out in the worktree at ${root}.`);
        assert.deepEqual((yield* team.task("a")).landingAuthorization, target);
        return;
      }
      if (situation === "refuses a main that is a symbolic ref") {
        assert.include(text, "main is a symbolic ref to refs/heads/work");
        assert.equal(
          (yield* team.git(root, "symbolic-ref", "refs/heads/main")).stdout.trim(),
          "refs/heads/work",
        );
        assert.deepEqual((yield* team.task("a")).landingAuthorization, target);
        return;
      }
      if (
        situation === "refuses a main that moved" ||
        situation === "refuses a main that moved away from the result" ||
        situation === "refuses a main that reverted the result"
      ) {
        assert.include(text, "Destination tip changed");
        assert.notInclude(text, "already landed");
        assert.isNull((yield* team.task("a")).landingAuthorization);
        return;
      }
      assert.include(
        text,
        situation === "refuses a main a worktree has checked out" ||
          situation === "refuses a main checked out as Main"
          ? `main is checked out in the worktree at ${root}. Check out another branch there and land again`
          : `main is being rebased in the worktree at ${root}. Finish or abort the rebase there and land again`,
      );
      assert.include(text, "or land the result by push or pull request.");
      assert.isFalse(yield* fs.exists(`${root}/a.txt`));
      assert.deepEqual((yield* team.task("a")).landingAuthorization, target);
      return;
    }
    assert.isNotTrue(landed.isError, text);
    const main = (yield* team.git(root, "rev-parse", "refs/heads/main")).stdout.trim();
    assert.include(text, main);
    if (operation === "merge") {
      // A merge commit of the authorized tip and the exact result.
      const parents = (yield* team.git(root, "rev-list", "--parents", "-n", "1", main)).stdout;
      assert.equal(parents.trim(), `${main} ${tip} ${a.resultSha}`);
    } else {
      // The result's own commit, replayed onto the authorized tip.
      assert.equal((yield* team.git(root, "rev-parse", `${main}^`)).stdout.trim(), tip);
      assert.equal(
        (yield* team.git(root, "show", "-s", "--format=%s", main)).stdout.trim(),
        "write a.txt",
      );
    }
    // Only main moved. The user's checkout on the other branch is as the user left it.
    assert.equal(
      yield* branches(),
      before.replace(`refs/heads/main ${tip}`, `refs/heads/main ${main}`),
    );
    assert.equal(
      (yield* team.git(root, "status", "--porcelain", "--branch")).stdout.trim(),
      "## work",
    );
    assert.isFalse(yield* fs.exists(`${root}/a.txt`));
    const used = (yield* team.task("a")).landingCheck;
    assert.deepEqual(used?.landing, { sha: main, state: "landed" });
    assert.equal(used?.reason, `Landed as ${main}.`);
    assert.isNull((yield* team.task("a")).landingAuthorization);
  }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

// t66.1-4, t70.1-2, t70.6-7: a local landing is claimed in one revision-checked step after its final
// observation, before Git is written, and moves only a branch no worktree holds, by Git's own
// compare-and-swap from the authorized tip. Nothing the claim does not cover reaches main, no other
// branch moves, TeamLead writes nothing in a checkout, and no receipt names a tip that moved.
it.live.each([
  "a stopped team",
  "an authorization revoked while it prepares",
  "a prerequisite withdrawn while it prepares",
  "a prerequisite that moves unrecorded while it prepares",
  "main moved to a's result just before the write",
  "main moved to b's result just before the write",
  "main moved to a commit on top of b's result just before the write",
  "a checked-out main fast-forwarded to a's result just before the write",
  "a checked-out main whose checkout switches to another branch just before the write",
  "a checked-out main whose checkout detaches just before the write",
  "a checkout that switches to main just before the write",
  "main made a symbolic ref to the checkout's branch just before the write",
  "a checked-out main where a filter fails for b.txt and a.txt is a link",
  "a checked-out main that a sparse checkout narrows to shared.txt",
] as const)("lands nothing its claim does not cover: %s", (situation) => {
  const { tap, layer } = tappedTeamlead();
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const link =
      situation === "a checked-out main where a filter fails for b.txt and a.txt is a link";
    const a = yield* team.finish(
      execution,
      "a",
      link
        ? (cwd) =>
            fs
              .symlink("shared.txt", `${cwd}/a.txt`)
              .pipe(
                Effect.andThen(team.git(cwd, "add", "a.txt")),
                Effect.andThen(team.git(cwd, "commit", "-m", "link a.txt")),
                Effect.asVoid,
              )
        : team.write("a.txt", "from a\n"),
    );
    yield* team.accept(execution, a);
    const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    yield* team.accept(execution, b);
    // main is at the base, so b lands as itself: a fast-forward adding a.txt and b.txt.
    const root = team.workspaceRoot;
    const tip = yield* team.head(root);
    const target = {
      ...landingTarget(team, b),
      operation: "merge",
      destinationTipSha: tip,
    } as const;
    yield* team.command(execution, { _tag: "checkLanding", target }, human);
    yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
    const checkedOut = situation.startsWith("a checked-out main");
    // The user works on another branch there, so no worktree has main checked out.
    if (!checkedOut) yield* team.git(root, "switch", "-c", "work");
    // Acts once, when the landing first runs a matching Git command.
    let armed = false;
    const at = <E>(
      match: (input: Parameters<typeof git.execute>[0]) => boolean,
      act: Effect.Effect<unknown, E>,
      when: "before" | "after",
    ) => {
      const run = Effect.orDie(act);
      armed = true;
      tap.execute = (input) => {
        if (!armed || !match(input)) return git.execute(input);
        armed = false;
        return when === "before"
          ? Effect.andThen(run, git.execute(input))
          : git.execute(input).pipe(Effect.tap(() => run));
      };
    };
    const prepared = (input: Parameters<typeof git.execute>[0]) =>
      input.args.includes("worktree") && input.args.includes("list");
    const write = (input: Parameters<typeof git.execute>[0]) =>
      input.operation === "TeamleadLanding.land";
    switch (situation) {
      case "a stopped team":
        yield* team.command(execution, { _tag: "halt", planVersion: 1 }, human);
        break;
      case "an authorization revoked while it prepares":
        at(prepared, team.command(execution, { _tag: "revokeLanding", target }, human), "after");
        break;
      case "a prerequisite withdrawn while it prepares": {
        const aCwd = yield* team.worktree("a");
        at(
          prepared,
          Effect.andThen(team.write("later.txt", "later\n")(aCwd), execution.reconcile(team.owner)),
          "after",
        );
        break;
      }
      // a's worker commits and no pass records it: the final observation reads it.
      case "a prerequisite that moves unrecorded while it prepares":
        at(prepared, team.write("later.txt", "later\n")(yield* team.worktree("a")), "after");
        break;
      // After every check and the claim: main moves to the start of what TeamLead lands.
      case "main moved to a's result just before the write":
        at(write, team.git(root, "update-ref", "refs/heads/main", a.resultSha), "before");
        break;
      case "main moved to b's result just before the write":
        at(write, team.git(root, "update-ref", "refs/heads/main", b.resultSha), "before");
        break;
      // Another writer's commit on top of b that reverts both files.
      case "main moved to a commit on top of b's result just before the write":
        at(
          write,
          team
            .git(root, "commit-tree", `${tip}^{tree}`, "-p", b.resultSha, "-m", "concurrent")
            .pipe(
              Effect.flatMap((made) =>
                team.git(root, "update-ref", "refs/heads/main", made.stdout.trim()),
              ),
            ),
          "before",
        );
        break;
      case "a checked-out main fast-forwarded to a's result just before the write":
        at(write, team.git(root, "merge", "--ff-only", a.resultSha), "before");
        break;
      case "a checked-out main whose checkout switches to another branch just before the write":
        at(write, team.git(root, "switch", "-c", "unrelated"), "before");
        break;
      case "a checked-out main whose checkout detaches just before the write":
        at(write, team.git(root, "switch", "--detach"), "before");
        break;
      case "a checkout that switches to main just before the write":
        at(write, team.git(root, "switch", "main"), "before");
        break;
      // t89.3: the write must not follow it to work, which the root has checked out.
      case "main made a symbolic ref to the checkout's branch just before the write":
        at(write, team.git(root, "symbolic-ref", "refs/heads/main", "refs/heads/work"), "before");
        break;
      case "a checked-out main where a filter fails for b.txt and a.txt is a link":
        yield* fs.writeFileString(`${root}/.git/info/attributes`, "b.txt filter=simulated\n");
        yield* team.git(root, "config", "filter.simulated.clean", "cat");
        yield* team.git(root, "config", "filter.simulated.smudge", "false");
        yield* team.git(root, "config", "filter.simulated.required", "true");
        break;
      case "a checked-out main that a sparse checkout narrows to shared.txt":
        yield* team.git(root, "sparse-checkout", "set", "--no-cone", "/shared.txt");
        break;
    }
    const branches = () =>
      team
        .git(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")
        .pipe(Effect.map((r) => r.stdout));
    const before = yield* branches();
    const status = (yield* team.git(root, "status", "--porcelain", "--branch")).stdout;
    const landed = yield* landByLead(team, target);
    const text = JSON.stringify(landed);
    const main = (yield* team.git(root, "rev-parse", "refs/heads/main")).stdout.trim();
    const task = yield* team.task("b");
    if (situation === "main made a symbolic ref to the checkout's branch just before the write") {
      const work = (yield* team.git(root, "rev-parse", "refs/heads/work")).stdout.trim();
      assert.equal(work, tip, "the write followed the symbolic ref to work");
      assert.isFalse(yield* fs.exists(`${root}/a.txt`));
      return;
    }
    if (situation === "a checkout that switches to main just before the write") {
      // main still held the authorized tip at the write, so it moved, and only main moved. The
      // checkout switched after TeamLead's last check of the worktrees, and TeamLead wrote nothing
      // in it: its files are the old tip's.
      assert.isNotTrue(landed.isError, text);
      assert.equal(main, b.resultSha);
      assert.include(text, b.resultSha);
      assert.equal(
        yield* branches(),
        before.replace(`refs/heads/main ${tip}`, `refs/heads/main ${b.resultSha}`),
      );
      assert.isFalse(yield* fs.exists(`${root}/a.txt`));
      assert.deepEqual(task.landingCheck?.landing, { sha: b.resultSha, state: "landed" });
      return;
    }
    assert.isTrue(landed.isError, text);
    // TeamLead never put b's result in main; in the last two rows another writer did.
    const carried = yield* team.git(root, "merge-base", "--is-ancestor", b.resultSha, main);
    if (!situation.startsWith("main moved to") || situation.startsWith("main moved to a's"))
      assert.equal(carried.exitCode, 1, "b's result reached main");
    if (checkedOut) {
      // Refused before any write: no branch moved and the checkout is as the user left it.
      assert.include(
        text,
        `TeamLead did not land this result because main is checked out in the worktree at ${root}. Check out another branch there and land again, or land the result by push or pull request.`,
      );
      assert.equal(yield* branches(), before);
      assert.equal((yield* team.git(root, "status", "--porcelain", "--branch")).stdout, status);
      assert.isUndefined(task.landingCheck?.landing);
      assert.deepEqual(task.landingAuthorization, target);
      return;
    }
    assert.isFalse(armed, "the landing never reached the barrier");
    switch (situation) {
      case "a stopped team":
        assert.include(text, "Resume the team first.");
        assert.equal(main, tip);
        assert.isTrue((yield* team.session).halted);
        assert.deepEqual(task.landingAuthorization, target);
        return;
      case "an authorization revoked while it prepares":
      case "a prerequisite withdrawn while it prepares":
      case "a prerequisite that moves unrecorded while it prepares":
        assert.equal(main, tip);
        assert.isNull(task.landingAuthorization);
        if (situation === "a prerequisite withdrawn while it prepares")
          assert.isTrue(task.inputsChanged);
        return;
      case "main moved to a's result just before the write":
      case "main moved to b's result just before the write":
      case "main moved to a commit on top of b's result just before the write": {
        // Git's compare-and-swap refused it, so TeamLead landed nothing, also where main already
        // contains b's result. main keeps the other writer's move, and the claim used the
        // authorization.
        const contains = situation !== "main moved to a's result just before the write";
        assert.include(
          text,
          `Git did not move refs/heads/main: it is at ${main}, not ${tip}${contains ? `, and ${b.resultSha} is already in its history` : ""}. TeamLead landed nothing.`,
        );
        assert.notInclude(text, "landedSha");
        assert.equal(
          yield* branches(),
          before.replace(`refs/heads/main ${tip}`, `refs/heads/main ${main}`),
        );
        assert.isUndefined(task.landingCheck?.landing);
        assert.isNull(task.landingAuthorization);
        return;
      }
    }
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// t66.1-2, t80.2: a claim records the exact transition before Git is written. TeamLead records
// Git's refusal before it reads the branch again, and after a lost outcome it records a landing
// only where the branch's reflog shows its own move for that claim, never from the branch
// containing the result alone. It never moves another writer's tip.
it.live.each([
  "could not record the outcome",
  "stopped before the write",
  "stopped before the write while another writer moved main onto the result",
  "saw Git refuse the move and could not read main again",
  "saw Git refuse the move and could not record it",
] as const)("records a claimed landing from its destination when TeamLead %s", (situation) => {
  const { tap, layer } = tappedTeamlead();
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const sql = yield* SqlClient.SqlClient;
    const team = yield* stackedTeam([{ taskId: "a" }], 1);
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    const root = team.workspaceRoot;
    const tip = yield* team.head(root);
    const target = {
      ...landingTarget(team, a),
      operation: "merge",
      destinationTipSha: tip,
    } as const;
    yield* team.command(execution, { _tag: "checkLanding", target }, human);
    yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
    // The user works on another branch there, so no worktree has main checked out.
    yield* team.git(root, "switch", "-c", "work");
    const write = (input: Parameters<typeof git.execute>[0]) =>
      input.operation === "TeamleadLanding.land";
    const main = team
      .git(root, "rev-parse", "refs/heads/main")
      .pipe(Effect.map((r) => r.stdout.trim()));
    // Another writer's commit on top of a's result that keeps the base's files, moved onto main.
    const onto = team
      .git(root, "commit-tree", `${tip}^{tree}`, "-p", a.resultSha, "-m", "concurrent")
      .pipe(
        Effect.map((made) => made.stdout.trim()),
        Effect.tap((made) => team.git(root, "update-ref", "refs/heads/main", made)),
        Effect.orDie,
      );
    const refuseStorage = sql`CREATE TEMP TRIGGER refuse_teamlead BEFORE UPDATE ON teamlead_sessions
      BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`.pipe(Effect.orDie);
    const check = () => team.task("a").pipe(Effect.map((task) => task.landingCheck));
    if (situation === "could not record the outcome") {
      // Storage refuses every TeamLead write once Git has landed.
      tap.execute = (input) =>
        write(input)
          ? git.execute(input).pipe(Effect.tap(() => refuseStorage))
          : git.execute(input);
      const landed = yield* landByLead(team, target);
      const moved = yield* main;
      assert.notEqual(moved, tip);
      // Reported as a landing, not a refusal.
      assert.isTrue(landed.isError);
      assert.include(JSON.stringify(landed), `Landed as ${moved}, but TeamLead could not record`);
      yield* sql`DROP TRIGGER refuse_teamlead`;
      assert.equal((yield* check())?.landing?.state, "claimed");
      yield* execution.recover;
      // main's reflog shows TeamLead's own move for this claim.
      assert.deepEqual((yield* check())?.landing, { sha: moved, state: "landed" });
      assert.equal((yield* check())?.reason, `Landed as ${moved}.`);
      return;
    }
    if (situation.startsWith("stopped before the write")) {
      // The server stops after the claim, before Git is written.
      let concurrent: string | undefined;
      tap.execute = (input) =>
        write(input)
          ? situation === "stopped before the write"
            ? Effect.interrupt
            : onto.pipe(
                Effect.tap((made) => Effect.sync(() => void (concurrent = made))),
                Effect.andThen(Effect.interrupt),
              )
          : git.execute(input);
      const stopped = yield* execution.landing.land(team.owner, target).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(stopped));
      assert.equal((yield* check())?.landing?.state, "claimed");
      yield* execution.recover;
      const recovered = yield* check();
      assert.isUndefined(recovered?.landing);
      assert.include(recovered?.reason, "TeamLead stopped before it recorded this landing.");
      if (concurrent === undefined) {
        assert.include(recovered?.reason, "refs/heads/main was not moved. Nothing was landed.");
        assert.equal(yield* main, tip);
        return;
      }
      // main contains a's result, but only by the other writer, whose tip stays.
      assert.include(
        recovered?.reason,
        `refs/heads/main is at ${concurrent}, which contains ${a.resultSha}, but its history does not show TeamLead's own move, so TeamLead records no landing.`,
      );
      assert.equal(yield* main, concurrent);
      return;
    }
    // Another writer moves main onto the result just before TeamLead's move, which Git refuses.
    let concurrent = "";
    let refusedWrite = false;
    tap.execute = (input) => {
      if (write(input))
        return onto.pipe(
          Effect.tap((made) => Effect.sync(() => void (concurrent = made))),
          Effect.andThen(git.execute(input)),
          Effect.tap(() =>
            Effect.suspend(() => {
              refusedWrite = true;
              return situation === "saw Git refuse the move and could not record it"
                ? refuseStorage
                : Effect.void;
            }),
          ),
        );
      // The first read of main after the refusal fails.
      if (
        refusedWrite &&
        situation === "saw Git refuse the move and could not read main again" &&
        input.args[0] === "for-each-ref"
      ) {
        refusedWrite = false;
        return git.execute({ ...input, args: ["rev-parse", "--verify", "refs/heads/unavailable"] });
      }
      return git.execute(input);
    };
    const landed = yield* landByLead(team, target);
    const text = JSON.stringify(landed);
    assert.isTrue(landed.isError, text);
    assert.notInclude(text, "landedSha");
    assert.include(text, `Git did not move refs/heads/main`);
    assert.include(text, "TeamLead landed nothing.");
    assert.equal(yield* main, concurrent);
    if (situation === "saw Git refuse the move and could not read main again") {
      // The refusal was recorded before the read that failed; only the detail is missing.
      const refusal = yield* check();
      assert.isUndefined(refusal?.landing);
      assert.include(refusal?.reason, `Git did not move refs/heads/main from ${tip}`);
      yield* execution.recover;
      assert.deepEqual(yield* check(), refusal);
      assert.equal(yield* main, concurrent);
      return;
    }
    assert.include(text, "TeamLead could not record this outcome");
    yield* sql`DROP TRIGGER refuse_teamlead`;
    assert.equal((yield* check())?.landing?.state, "claimed");
    yield* execution.recover;
    const recovered = yield* check();
    assert.isUndefined(recovered?.landing);
    assert.include(
      recovered?.reason,
      `refs/heads/main is at ${concurrent}, which contains ${a.resultSha}, but its history does not show TeamLead's own move, so TeamLead records no landing.`,
    );
    assert.equal(yield* main, concurrent);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

// t70.4, t75.4: a push takes the same revision-checked claim as a local landing, right before Git
// pushes. A stopped team or an authorization revoked after the guard pushes nothing; a stop
// committed after the claim does not stop the push under way, and its outcome is recorded. A push
// Git reports up to date, because another writer pushed the same commit first, is not TeamLead's.
it.live.each([
  "a stopped team",
  "an authorization revoked after the guard",
  "a stop after the claim",
  "another writer that pushes the same commit first",
] as const)("pushes a supervised result only under its claim: %s", (situation) =>
  Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam([{ taskId: "a" }], 1);
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    // origin is a bare repository whose copy of the worker's branch is at the base.
    const bare = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-teamlead-origin-" }),
    );
    yield* team.git(team.workspaceRoot, "init", "--bare", bare);
    const aCwd = yield* team.worktree("a");
    const ref = (yield* team.git(aCwd, "symbolic-ref", "HEAD")).stdout.trim();
    yield* team.git(team.workspaceRoot, "remote", "add", "origin", bare);
    yield* team.git(team.workspaceRoot, "push", bare, `${team.plan.baseSha}:${ref}`);
    const target = {
      result: a,
      operation: "push",
      repositoryId: "file:" + bare,
      destinationRef: ref,
      destinationTipSha: team.plan.baseSha,
    } as const;
    yield* team.command(execution, { _tag: "checkLanding", target }, human);
    assert.equal((yield* team.task("a")).landingCheck?.status, "ready");
    yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
    const guard = execution.landing.push();
    const halt = team.command(execution, { _tag: "halt", planVersion: 1 }, human);
    let pushGuard: PushGuard = guard;
    if (situation === "a stopped team") yield* halt;
    if (situation === "an authorization revoked after the guard")
      pushGuard = (...args) =>
        guard(...args).pipe(
          Effect.tap(() =>
            team.command(execution, { _tag: "revokeLanding", target }, human).pipe(Effect.orDie),
          ),
        );
    const before =
      <E>(act: Effect.Effect<unknown, E>): PushGuard =>
      (...args) =>
        guard(...args).pipe(
          Effect.map(
            (pin) =>
              pin && {
                ...pin,
                land: <A, E, R>(write: Effect.Effect<A, E, R>) =>
                  pin.land!(act.pipe(Effect.orDie, Effect.andThen(write))),
              },
          ),
        );
    if (situation === "a stop after the claim") pushGuard = before(halt);
    if (situation === "another writer that pushes the same commit first")
      pushGuard = before(team.git(team.workspaceRoot, "push", bare, `${a.resultSha}:${ref}`));
    const pushed = yield* git
      .pushCurrentBranch(aCwd, null, { remoteName: "origin" })
      .pipe(Effect.provideService(beforePush, pushGuard), Effect.result);
    const remote = (yield* team.git(
      team.workspaceRoot,
      "--git-dir=" + bare,
      "rev-parse",
      ref,
    )).stdout.trim();
    const task = yield* team.task("a");
    if (situation === "a stop after the claim") {
      assert.isTrue(Result.isSuccess(pushed), JSON.stringify(pushed));
      assert.equal(remote, a.resultSha);
      assert.isTrue((yield* team.session).halted);
      assert.deepEqual(task.landingCheck?.landing, { sha: a.resultSha, state: "landed" });
      assert.equal(task.landingCheck?.reason, `Pushed ${a.resultSha} to ${ref} on origin.`);
      assert.isNull(task.landingAuthorization);
      return;
    }
    assert.isTrue(Result.isFailure(pushed));
    assert.isUndefined(task.landingCheck?.landing);
    if (situation === "another writer that pushes the same commit first") {
      // origin has the result, but this push did not move it, so TeamLead records no push.
      assert.equal(remote, a.resultSha);
      assert.include(
        task.landingCheck?.reason ?? "",
        `The remote ${ref} was already at ${a.resultSha}, so this push did not move it.`,
      );
      assert.notInclude(task.landingCheck?.reason ?? "", "Pushed");
      assert.isNull(task.landingAuthorization);
      return;
    }
    assert.equal(remote, team.plan.baseSha, "the push reached origin");
    if (situation === "a stopped team") {
      assert.include(
        Result.isFailure(pushed) ? pushed.failure.message : "",
        "Resume the team first.",
      );
      assert.deepEqual(task.landingAuthorization, target);
      return;
    }
    assert.include(
      Result.isFailure(pushed) ? pushed.failure.message : "",
      "TeamLead changed while it checked this landing, so nothing was landed.",
    );
    assert.isNull(task.landingAuthorization);
  }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

// t53.2: a landing authorization reads origin's destination after it takes the lead's lock.
it.live.each(["push", "merge"] as const)(
  "refuses a remote %s authorization when origin's destination moves while it waits for the lead's lock",
  (operation) => {
    const { tap, layer } = tappedTeamlead();
    return Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const store = yield* Store.TeamleadProjectionStore;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam([{ taskId: "a" }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const origin = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-teamlead-origin-" }),
      );
      yield* team.git(team.workspaceRoot, "init", "--bare", origin);
      yield* team.git(
        team.workspaceRoot,
        "--git-dir=" + origin,
        "fetch",
        team.workspaceRoot,
        "main:refs/heads/main",
      );
      yield* team.git(team.workspaceRoot, "remote", "add", "origin", origin);
      const target = {
        result: a,
        operation,
        repositoryId: "file:" + origin,
        destinationRef: "refs/heads/main",
        destinationTipSha: team.plan.baseSha,
      } as const;
      yield* team.command(execution, { _tag: "checkLanding", target }, human);
      const check = (yield* team.task("a")).landingCheck;
      assert.equal(check?.status, "ready", check?.reason);
      // Signals after the last read before the lock: push ancestry, or the merge's push URL.
      const reached = yield* Deferred.make<void>();
      tap.execute = (input) =>
        input.args.includes(operation === "push" ? "merge-base" : "--push")
          ? git.execute(input).pipe(Effect.tap(() => Deferred.succeed(reached, undefined)))
          : git.execute(input);
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* executor
        .withLock(
          team.threadId,
          Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(holding);
      const pending = yield* team
        .command(execution, { _tag: "authorizeLanding", target }, human)
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(reached);
      // Another commit reaches origin's main while the authorization waits for the lock.
      const other = (yield* team.git(
        team.workspaceRoot,
        "commit-tree",
        `${team.plan.baseSha}^{tree}`,
        "-p",
        team.plan.baseSha,
        "-m",
        "other",
      )).stdout.trim();
      yield* team.git(team.workspaceRoot, "push", origin, `${other}:refs/heads/main`);
      yield* Deferred.succeed(release, undefined);
      const authorized = yield* Fiber.join(pending);
      tap.execute = undefined;
      assert.isTrue(Result.isFailure(authorized), "authorized a moved destination");
      if (Result.isFailure(authorized))
        assert.include(authorized.failure.message, "Destination tip changed");
      assert.isNull((yield* team.task("a")).landingAuthorization);
      assert.equal((yield* team.task("a")).landingCheck?.status, "stale");
      const history = (yield* store.history({ scope: team.owner, limit: 50 })).entries;
      assert.isFalse(
        history.some(
          ({ change }) => change._tag === "command" && change.action._tag === "authorizeLanding",
        ),
      );
      // The next check reads origin's current tip.
      const moved = { ...target, destinationTipSha: other };
      yield* team.command(execution, { _tag: "checkLanding", target: moved }, human);
      if (operation === "push") {
        assert.include((yield* team.task("a")).landingCheck?.reason ?? "", "fast-forward");
        return;
      }
      yield* team.command(execution, { _tag: "authorizeLanding", target: moved }, human);
      assert.deepEqual((yield* team.task("a")).landingAuthorization, moved);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.live("refuses to land a result when a replacement hides a prerequisite's staged change", () =>
  Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    yield* team.accept(execution, b);
    const target = landingTarget(team, b);
    yield* team.command(execution, { _tag: "checkLanding", target }, human);
    yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
    // a's commit is replaced with the plan base, and its index and files follow the replacement.
    const aCwd = yield* team.worktree("a");
    yield* team.git(team.workspaceRoot, "replace", a.resultSha, team.plan.baseSha);
    yield* team.git(aCwd, "read-tree", "--reset", "-u", "HEAD");
    assert.equal(yield* team.head(aCwd), a.resultSha);
    const standalone = yield* Landing.TeamleadLanding.pipe(Effect.provide(Landing.layer));
    assert.deepInclude(yield* standalone.verify(team.owner, target).pipe(Effect.flip), {
      code: "landing-blocked",
    });
    assert.deepInclude(yield* execution.landing.verify(team.owner, target).pipe(Effect.flip), {
      code: "landing-blocked",
    });
  }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "grants nothing on a prerequisite that never showed a clean result, and withdraws one that loses it",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const fs = yield* FileSystem.FileSystem;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      yield* team.start(execution);
      // a's worker commits and leaves an untracked file before its run completes.
      const a = yield* team.finish(execution, "a", (cwd) =>
        team
          .write(
            "a.txt",
            "from a\n",
          )(cwd)
          .pipe(Effect.andThen(fs.writeFileString(`${cwd}/scratch.txt`, "scratch\n"))),
      );
      assert.isUndefined((yield* team.task("a")).currentAttempt?.resultIdentity);
      yield* team.accept(execution, a);
      assert.isNull((yield* team.task("b")).currentAttempt);
      const aCwd = yield* team.worktree("a");
      yield* fs.remove(`${aCwd}/scratch.txt`);
      yield* execution.recover;
      assert.deepEqual((yield* team.task("a")).acceptedResult, a);
      assert.isTrue(yield* team.contains(yield* team.worktree("b"), a.resultSha));
      // Uncommitted changes after acceptance withdraw it, as a new commit would.
      yield* fs.writeFileString(`${aCwd}/scratch.txt`, "scratch\n");
      yield* execution.recover;
      assert.isNull((yield* team.task("a")).acceptedResult);
      assert.isTrue((yield* team.task("b")).inputsChanged);
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live("does not start a recovered reviewer while a prerequisite's worker is missing", () => {
  const state = { stopAtPrepare: true, checks: 0, allowedWhileMissing: 0, missing: false };
  const { layer } = teamleadLayer(true, false, {
    workers: (workers) => ({
      ...workers,
      reconcile: (scope, plan, task, attempt, canLaunch, cancel, review, ...rest) =>
        workers.reconcile(
          scope,
          plan,
          task,
          attempt,
          review
            ? canLaunch.pipe(
                // The first check dispatches the reviewer; the second, before preparation, stops.
                Effect.map((allowed) => allowed && !(state.stopAtPrepare && ++state.checks === 2)),
                Effect.tap((allowed) =>
                  Effect.sync(() => {
                    if (allowed && state.missing) state.allowedWhileMissing++;
                  }),
                ),
              )
            : canLaunch,
          cancel,
          review,
          ...rest,
        ),
    }),
  });
  return Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const fs = yield* FileSystem.FileSystem;
    const team = yield* stackedTeam(
      [{ taskId: "a" }, { taskId: "b", dependsOn: ["a"], reviewed: true }],
      1,
    );
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    const reviewId = (yield* team.task("b")).reviewGate!.reviewer!.child!.threadId;
    const reviewRun = Effect.map(
      (yield* Orchestrator.OrchestratorV2).getThreadProjection(reviewId),
      (child) => child.runs[0]?.status,
    );
    assert.equal(yield* reviewRun, "preparing");
    state.stopAtPrepare = false;
    const aCwd = yield* team.worktree("a");
    yield* fs.rename(aCwd, `${aCwd}-moved`);
    state.missing = true;
    yield* execution.recover.pipe(Effect.ignore);
    assert.equal(state.allowedWhileMissing, 0);
    assert.equal(yield* reviewRun, "preparing");
    yield* fs.rename(`${aCwd}-moved`, aCwd);
    state.missing = false;
    yield* execution.recover;
    assert.equal((yield* team.preparedChild(reviewId)).runs[0]?.status, "starting");
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.live(
  "keeps a reviewer attached to a rejected result, and its findings, across corrections that restart from new prerequisites or fail",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const rejected = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.command(
        execution,
        { _tag: "attachReviewer", result: rejected, policy: team.review },
        human,
      );
      yield* team.settleReview(
        execution,
        "b",
        rejected.resultSha,
        "changes-requested",
        "Must fix.",
      );
      yield* team.command(execution, {
        _tag: "revise",
        edits: [{ _tag: "update", taskId: TeamleadTaskId.make("b"), dependsOn: [] }],
      });
      yield* team.command(execution, {
        _tag: "retry",
        attempt: { planVersion: 1, taskId: rejected.taskId, attemptId: rejected.attemptId },
      });
      const retried = yield* team.task("b");
      assert.isUndefined(retried.currentAttempt?.correction?.resultSha);
      assert.equal(retried.currentAttempt?.correction?.findings, "Must fix.");
      assert.deepInclude(retried.reviewGate, { status: "pending", policy: team.review });
      // The correction launches and its run fails. A human retry keeps the reviewer and findings.
      const correction = retried.currentAttempt!;
      const child = yield* team.preparedChild(correction.child!.threadId);
      const run = child.runs[0]!;
      yield* (yield* EventSinkV2).write({
        events: [
          {
            type: "run.updated",
            threadId: child.thread.id,
            runId: run.id,
            id: EventId.make("b-correction-failed"),
            occurredAt: run.requestedAt,
            payload: { ...run, status: "failed", completedAt: run.requestedAt },
          },
        ],
      });
      yield* execution.recover;
      assert.equal((yield* team.task("b")).currentAttempt?.status, "failed");
      const { planVersion, taskId, attemptId } = correction;
      yield* team.command(
        execution,
        { _tag: "retry", attempt: { planVersion, taskId, attemptId } },
        human,
      );
      const again = yield* team.task("b");
      assert.equal(again.currentAttempt?.correction?.findings, "Must fix.");
      assert.deepInclude(again.reviewGate, { status: "pending", policy: team.review });
      assert.include(yield* team.prompt(again.currentAttempt!.child!.threadId), "Must fix.");
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "prepares, checks out and verifies dependents in a repository with clean and smudge filters",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const team = yield* stackedTeam([{ taskId: "a" }, { taskId: "b", dependsOn: ["a"] }], 1);
      const human = { kind: "user", id: "human" } as const;
      // Like Git LFS, the repository stores a pointer and the filter checks out the content.
      yield* team.git(team.workspaceRoot, "config", "filter.pointer.clean", "sed 's/^/pointer:/'");
      yield* team.git(team.workspaceRoot, "config", "filter.pointer.smudge", "sed 's/^pointer://'");
      yield* team.git(team.workspaceRoot, "config", "filter.pointer.required", "true");
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", (cwd) =>
        team
          .put(cwd, ".gitattributes", "*.bin filter=pointer\n")
          .pipe(
            Effect.andThen(team.put(cwd, "data.bin", "content\n")),
            Effect.andThen(team.git(cwd, "commit", "-m", "add data")),
          ),
      );
      const stored = yield* team.git(
        team.workspaceRoot,
        "cat-file",
        "-p",
        `${a.resultSha}:data.bin`,
      );
      assert.equal(stored.stdout, "pointer:content\n");
      assert.isDefined((yield* team.task("a")).currentAttempt?.resultIdentity);
      yield* team.accept(execution, a);
      const cwd = yield* team.worktree("b");
      assert.equal(yield* team.head(cwd), a.resultSha);
      assert.equal(yield* team.read(cwd, "data.bin"), "content\n");
      assert.equal((yield* team.git(cwd, "status", "--porcelain")).stdout, "");
      const b = yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
      yield* team.accept(execution, b);
      const target = landingTarget(team, b);
      yield* team.command(execution, { _tag: "checkLanding", target }, human);
      assert.equal((yield* team.task("b")).landingCheck?.status, "ready");
      yield* team.command(execution, { _tag: "authorizeLanding", target }, human);
      const standalone = yield* Landing.TeamleadLanding.pipe(Effect.provide(Landing.layer));
      yield* standalone.verify(team.owner, target);
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live("gives a freed slot to the first ready task in plan order, dependents included", () =>
  Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const team = yield* stackedTeam(
      [{ taskId: "a" }, { taskId: "b" }, { taskId: "d", dependsOn: ["a"] }, { taskId: "c" }],
      1,
    );
    yield* team.start(execution);
    const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
    yield* team.accept(execution, a);
    assert.isNull((yield* team.task("d")).currentAttempt);
    yield* team.finish(execution, "b", team.write("b.txt", "from b\n"));
    assert.isNotNull((yield* team.task("d")).currentAttempt);
    assert.isNull((yield* team.task("c")).currentAttempt);
  }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live(
  "gives the slots of a newly approved plan to ready tasks in plan order, dependents included",
  () =>
    Effect.gen(function* () {
      const execution = yield* TeamleadExecution;
      const team = yield* stackedTeam([{ taskId: "a" }], 1);
      const human = { kind: "user", id: "human" } as const;
      yield* team.start(execution);
      const a = yield* team.finish(execution, "a", team.write("a.txt", "from a\n"));
      yield* team.accept(execution, a);
      const task = (taskId: string, dependsOn: string[]) => ({
        taskId,
        title: taskId,
        brief: `Write ${taskId}.`,
        dependsOn,
        worker: team.worker,
      });
      const plan = decodePlan({
        ...team.plan,
        version: 2,
        tasks: [...team.plan.tasks, task("first", ["a"]), task("last", [])],
      });
      yield* team.command(execution, { _tag: "propose", plan });
      yield* team.command(
        execution,
        { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: team.plan.baseSha },
        human,
      );
      assert.deepEqual((yield* team.task("first")).currentAttempt?.inputs?.results, [a]);
      assert.isNull((yield* team.task("last")).currentAttempt);
    }).pipe(Effect.provide(teamleadLayer().layer), Effect.scoped),
);

it.live("rechecks a conflict hold when an approved plan moves to a new base", () =>
  Effect.gen(function* () {
    const execution = yield* TeamleadExecution;
    const store = yield* Store.TeamleadProjectionStore;
    const team = yield* stackedTeam(
      [{ taskId: "left" }, { taskId: "right" }, { taskId: "next", dependsOn: ["left", "right"] }],
      1,
    );
    const human = { kind: "user", id: "human" } as const;
    yield* team.start(execution);
    const left = yield* team.finish(execution, "left", team.write("shared.txt", "left\n"));
    yield* team.accept(execution, left);
    const right = yield* team.finish(execution, "right", team.write("shared.txt", "right\n"));
    yield* team.accept(execution, right);
    assert.isDefined((yield* team.task("next")).inputConflict);
    yield* team.write("main.txt", "main\n")(team.workspaceRoot);
    const baseSha = yield* team.head(team.workspaceRoot);
    yield* team.command(execution, {
      _tag: "propose",
      plan: TeamleadPlan.make({ ...team.plan, version: 2, baseSha }),
    });
    yield* team.command(
      execution,
      { _tag: "approveAndStart", planVersion: 2, confirmedBaseSha: baseSha },
      human,
    );
    const holds = (yield* store.history({ scope: team.owner, limit: 50 })).entries.flatMap(
      ({ change }) => (change._tag === "inputConflict" ? [change.conflict] : []),
    );
    assert.lengthOf(holds, 2);
    assert.deepEqual(
      holds.map((hold) => hold.planBaseSha),
      [baseSha, team.plan.baseSha],
    );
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
