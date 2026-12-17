import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { workerCommandId } from "../src/orchestration-v2/TeamleadExecution.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  TeamleadAttemptId,
  TeamleadPlan,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestratorMcpDelegateTaskInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { McpInvocationScope } from "../src/mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../src/mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../src/provider/testUtils/providerRegistryMock.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as McpToolkitSupport from "../testkit/McpToolkitSupport.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const decodePlan = Schema.decodeUnknownSync(TeamleadPlan);
const decodeDelegateTask = Schema.decodeEffect(OrchestratorMcpDelegateTaskInput);

it.live.each(["implementation", "review", "ordinary review"] as const)(
  "prepares %s in a real worktree and pins only Teamlead workers to the proposed commit",
  (scenario) => {
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const model = "test-model";
    const runtimeMode = scenario === "implementation" ? "approval-required" : "full-access";
    let branchNumber = 0;
    const layer = OrchestratorMcpService.layer.pipe(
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
          adapterRegistry: ProviderAdapterRegistry.layerSingle({
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
            openSession: () => Effect.die("Provider execution is disabled in this test."),
          }),
          providerRegistry: ProviderRegistryMock.layer([
            {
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
            },
          ]),
        }),
      ),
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
          `${workspaceRoot}/t3.json`,
          `{"scripts":[
            {"name":"Dev server","command":"echo dev"},
            {"name":"Setup Worktree","command":"touch setup-ran","runOnWorktreeCreate":true}
          ]}`,
        );
        yield* run("add", "t3.json");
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
        role: scenario === "implementation" ? "implementation" : "review",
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
      if (scenario === "review") {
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
      const launch = Effect.fn("Story.launchReserved")(function* (base: string, id: string) {
        const plan = planAt(base);
        const task = plan.tasks[0]!;
        const attemptId = TeamleadAttemptId.make(id);
        const delegationId = IdAllocator.derive.delegatedTaskNode({
          commandId: workerCommandId(attemptId),
        });
        const attempt = yield* service.workers.reconcile(owner, plan, task, {
          taskId: task.taskId,
          planVersion: 1,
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
        });
        assert.isNotNull(attempt.childRunId);
        return { ...attempt, childThreadId: attempt.child?.threadId ?? null };
      });
      yield* fs.writeFileString(`${workspaceRoot}/uncommitted`, "local edits");
      const parentStatus = (yield* run("status", "--porcelain", "--branch")).stdout;
      const worker = yield* launch(expectedBaseSha, "worker");
      const childThreadId = worker.childThreadId;
      if (childThreadId === null) return assert.fail("Missing local worker");
      const sibling =
        scenario === "implementation" ? yield* launch(expectedBaseSha, "sibling") : undefined;
      assert.equal(yield* head(workspaceRoot), expectedBaseSha);
      yield* run("commit", "--allow-empty", "-m", "after acceptance");
      const retry = yield* launch(expectedBaseSha, "worker");
      assert.equal(retry.delegationId, worker.delegationId);
      assert.equal(retry.childThreadId, childThreadId);
      assert.equal(retry.childRunId, worker.childRunId);
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).subagents,
        sibling ? 2 : 1,
      );
      const child = yield* preparedChild(childThreadId);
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
        "T3 creates the worker's initial branch and may rename it during setup. The worker does not create it.",
      );
      const detail = yield* service.readThread(scope, { threadId: childThreadId });
      assert.equal(detail.thread.branch, child.thread.branch);
      assert.equal(detail.thread.branchProvenance, worker.branchProvenance);
      if (cwd === null) return assert.fail("Missing worker worktree");
      assert.notEqual(cwd, workspaceRoot);
      assert.equal(yield* head(cwd), expectedBaseSha);
      assert.equal((yield* launch(expectedBaseSha, "worker")).actualBaseSha, expectedBaseSha);
      assert.match(child.thread.branch ?? "", /^t3\/worker-\d+$/);
      assert.equal(
        (yield* run("-C", cwd, "branch", "--show-current")).stdout.trim(),
        child.thread.branch,
      );
      assert.isFalse(yield* fs.exists(`${cwd}/uncommitted`));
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
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const completed = other.runs[0]!;
        yield* projections.apply({
          type: "run.updated",
          threadId: other.thread.id,
          runId: completed.id,
          id: EventId.make("worker-completed"),
          occurredAt: completed.requestedAt,
          payload: { ...completed, status: "completed", completedAt: completed.requestedAt },
        });
        const observed = yield* launch(expectedBaseSha, "sibling");
        assert.equal(observed.actualBaseSha, expectedBaseSha);
        assert.equal(observed.resultSha, resultSha);
        assert.notEqual(observed.resultSha, expectedBaseSha);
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
        assert.equal(worker.setup?.status, "not-configured");
        assert.equal(worker.setup?.actionName, "Setup Worktree");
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

        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt-worker"),
          threadId: childThreadId,
          runId: child.runs[0]!.id,
        });
        const resume = yield* service
          .sendToThread(scope, {
            threadId: childThreadId,
            message: "Resume the work.",
          })
          .pipe(Effect.flip);
        assert.include(resume.message, "Teamlead retry");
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
      assert.isNull(failed.thread.worktreePath, "Wrong checkout was recorded before verification");
      const error = failed.turnItems.find((item) => item.type === "error");
      assert.include(error?.failure.message, latest);
      assert.include(error?.failure.message, expectedBaseSha);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

// Adjusting TestClock once disables Effect's "not advancing" warning, which server
// background timers can trigger after one real second even when no step waits on time.
const runningParent = (parent: ThreadId, prompt: string) => [
  ...Story.runningTurn(parent, prompt),
  Story.advance("1 second"),
];

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  it.effect("waits for an unread child steer before waking the parent", () => {
    const parent = Thread.ref("steer-parent");
    const child = Thread.ref("steer-child");
    return story(
      runningParent(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /DIFF_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "review the follow-up")),
      Story.turnStarts(child, "review the follow-up"),
      Story.when(Thread.steer(child, "check the tests too")),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(child, { status: "pending" })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, "check the tests too"),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isNull(p.subagents[1]?.result);
      }),
      Story.emit(Provider.assistantMessage(child, "TESTS_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /TESTS_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "wakes an idle parent when an async delegated child finishes and marks delivery delivered",
    () => {
      const parent = Thread.ref("wake-parent");
      const child = Thread.ref("wake-child");
      return story(
        runningParent(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),

        // Parent finishes its own turn while the child is still running.
        Story.emit(Provider.turnCompleted(parent)),

        // Child produces its answer and completes -> continuation worker automatically wakes parent.
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /FOUND_BUG_42/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "completed");
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "batches sibling completions into one queued wake, rewrites on partial ack, and cancels once all are acked",
    () => {
      const parent = Thread.ref("batch-parent");
      const first = Thread.ref("batch-first");
      const second = Thread.ref("batch-second");
      return story(
        runningParent(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),

        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // First child finishes while parent is running; provider declines live steer -> queues wake.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Second child finishes while wake is queued -> batched into the same queued wake.
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),

        Story.runs(parent, ["running", "queued"]),

        // Acknowledging the first child rewrites the queued wake to contain only the second child.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.projection(parent, (p) => {
          const queuedWake = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queuedWake);
          const wakeMessage = p.messages.find((m) => m.id === queuedWake.userMessageId);
          assert.isDefined(wakeMessage);
          assert.notInclude(wakeMessage.text, "RESULT_ONE");
          assert.include(wakeMessage.text, "RESULT_TWO");
        }),

        // Acknowledging the second child cancels the queued wake completely.
        Story.when(Thread.acknowledgeDelegated(parent, second)),
        Story.runs(parent, ["running", "cancelled"]),
        Story.projection(parent, (p) => {
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as idempotent no-ops and never revives disposed",
    () => {
      const parent = Thread.ref("idempotent-parent");
      const child = Thread.ref("idempotent-child");
      return story(
        runningParent(parent, "start task"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "DONE_JOB")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /DONE_JOB/),
        Story.emit(Provider.turnCompleted(parent)),

        // Repeated acknowledge stays acknowledged.
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
        }),

        // Repeated dispose stays disposed, and a stale acknowledge after dispose never revives it.
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect(
    "interrupting a completion wake disposes both cohorts and ignores late child results",
    () => {
      const parent = Thread.ref("interrupt-wake-parent");
      const round1 = Thread.ref("interrupt-wake-round1");
      const round2 = Thread.ref("interrupt-wake-round2");
      return story(
        runningParent(parent, "kick off round 1"),
        Story.when(Thread.delegate(parent, "round 1", { as: round1, completionWake: "always" })),
        Story.turnStarts(round1, /round 1/),
        Story.emit(Provider.turnCompleted(parent)),

        // Round 1 finishes -> wake run starts on parent and delegates round 2.
        Story.emit(Provider.assistantMessage(round1, "ROUND_1_DONE")),
        Story.emit(Provider.turnCompleted(round1)),
        Story.turnStarts(parent, /ROUND_1_DONE/),
        Story.when(Thread.delegate(parent, "round 2", { as: round2, completionWake: "always" })),
        Story.turnStarts(round2, /round 2/),

        // User interrupts the wake run -> both cohorts are stopped and both tasks are disposed.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.runs[1]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
          assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
        }),

        // Round 2 finishes later -> records result while staying disposed and never wakes parent.
        Story.emit(Provider.assistantMessage(round2, "LATE_ROUND_2")),
        Story.emit(Provider.turnCompleted(round2)),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          const late = p.subagents[1];
          assert.equal(late?.status, "completed");
          assert.equal(late?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect("waits for a child's self-queued run before settling and waking the parent", () => {
    const parent = Thread.ref("self-queued-parent");
    const child = Thread.ref("self-queued-child");
    return story(
      runningParent(parent, "delegate multi-step child"),
      Story.when(Thread.delegate(parent, "step 1", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /step 1/),
      Story.emit(Provider.turnCompleted(parent)),

      // Child queues a follow-up on its own thread before finishing step 1.
      Story.when(Thread.queue(child, "step 2")),
      Story.emit(Provider.assistantMessage(child, "INTERMEDIATE_STEP_1")),
      Story.emit(Provider.turnCompleted(child)),

      // Step 2 starts on child; parent's delegated task is still running (not settled on step 1).
      Story.turnStarts(child, "step 2"),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "completed");
      }),

      // Once step 2 finishes, child settles and wakes parent with step 2's final answer.
      Story.emit(Provider.assistantMessage(child, "FINAL_STEP_2")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FINAL_STEP_2/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });
});

describe("Spec: Teamlead workers", () => {
  const story = Story.make({ name: "teamlead-stop", continueThreadsAfterServerUpdate: true });
  const separateSessions = Story.make({
    name: "teamlead-separate-sessions",
    providers: {
      codex: { capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } } },
    },
  });
  const lead = Thread.ref("lead");
  const worker = Thread.ref("worker");
  const second = Thread.ref("second");
  const delegate = [
    Story.when(Thread.create(lead, { teamleadRole: "lead" }), Thread.send(lead, "delegate")),
    Story.turnStarts(lead),
    Story.advance("1 second"),
    Story.when(Thread.delegate(lead, "first task", { as: worker })),
  ];
  const startTeam = [...delegate, Story.turnStarts(worker)];

  it.effect(
    "delivers one answer to the blocked worker while its sibling finishes independently",
    () =>
      separateSessions(
        ...startTeam,
        Story.when(Thread.delegate(lead, "second task", { as: second })),
        Story.turnStarts(second),
        Story.emit(Provider.userInputRequest(worker, { id: "history" })),
        Story.emit(Provider.turnCompleted(second)),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.succeed(Provider.steerTurn),
        Story.runs(second, ["completed"]),
        Story.projection(worker, (p) => assert.equal(p.runtimeRequests[0]?.status, "pending")),
        Story.when(Thread.respond(worker, "history", { answers: { limit: "10" } })),
        Story.call(Provider.respondToRuntimeRequest, {
          threadId: worker,
          answers: { limit: "10" },
        }),
        Story.succeed(Provider.respondToRuntimeRequest),
        Story.when(Thread.respond(worker, "history", { answers: { limit: "20" } })),
        Story.rejected("OrchestratorDispatchError", /is resolved/),
        Story.emit(Provider.turnCompleted(worker)),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.succeed(Provider.steerTurn),
        Story.runs(worker, ["completed"]),
      ),
  );

  it.effect("interrupts both local workers and closes their live requests", () =>
    story(
      ...startTeam,
      Story.emit(Provider.userInputRequest(worker, { id: "question" })),
      Story.when(Thread.delegate(lead, "second task", { as: second })),
      Story.turnStarts(second),
      Story.emit(Provider.approvalRequest(second, { id: "approval" })),
      Story.when(Thread.stop(lead)),
      Story.turnInterrupts(lead),
      Story.turnInterrupts(worker),
      Story.turnInterrupts(second),
      ...[worker, second].flatMap((child) => [
        Story.runs(child, ["interrupted"]),
        Story.projection(child, (p) => {
          assert.lengthOf(p.runtimeRequests, 1);
          assert.equal(p.runtimeRequests[0]?.status, "cancelled");
        }),
      ]),
      Story.runs(lead, ["interrupted"]),
      Story.projection(lead, (p) => {
        assert.deepEqual(
          p.subagents.map((task) => task.status),
          ["interrupted", "interrupted"],
        );
        for (const task of p.subagents) assert.equal(task.completionDelivery?.state, "disposed");
      }),
    ),
  );

  it.effect("leaves a lead's worker running on plain run interrupt", () =>
    story(
      ...startTeam,
      Story.when(Thread.interrupt(lead)),
      Story.turnInterrupts(lead),
      Story.runs(worker, ["running"]),
      Story.emit(Provider.turnCompleted(worker)),
      Story.projection(lead, (p) => assert.equal(p.subagents[0]?.status, "completed")),
    ),
  );

  it.effect("stops only the selected team and keeps a result that beats cancellation", () => {
    const nested = Thread.ref("nested");
    const other = Thread.ref("other-lead");
    const sibling = Thread.ref("other-worker");
    return story(
      ...startTeam,
      Story.when(Thread.delegate(worker, "nested task", { as: nested })),
      Story.turnStarts(nested),
      Story.when(Thread.delegate(lead, "second task", { as: second })),
      Story.turnStarts(second),
      Story.when(Thread.create(other, { teamleadRole: "lead" }), Thread.send(other, "delegate")),
      Story.turnStarts(other),
      Story.when(Thread.delegate(other, "unrelated task", { as: sibling })),
      Story.turnStarts(sibling),

      // The worker finishes after Stop commits but before the cascade reaches it.
      Story.when(Thread.stop(lead)),
      Story.call(Provider.interruptTurn, { threadId: lead }),
      Story.emit(Provider.assistantMessage(second, "FINISHED")),
      Story.emit(Provider.turnCompleted(second)),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(lead)),
      Story.turnInterrupts(worker),
      Story.turnInterrupts(nested),

      Story.runs(worker, ["interrupted"]),
      Story.runs(second, ["completed"]),
      Story.runs(nested, ["interrupted"]),
      Story.runs(other, ["running"]),
      Story.runs(sibling, ["running"]),
      Story.projection(lead, (p) => {
        assert.equal(p.subagents[0]?.status, "interrupted");
        assert.equal(p.subagents[1]?.status, "completed");
        assert.equal(p.subagents[1]?.result, "FINISHED");
        assert.isUndefined(p.subagents[1]?.cancelledRunId);
      }),
    );
  });

  it.effect("shares an in-flight worker interrupt across two Stops and ignores late success", () =>
    story(
      ...startTeam,
      Story.when(Thread.stop(lead)),
      Story.turnInterrupts(lead),
      Story.call(Provider.interruptTurn, { threadId: worker }),
      Story.when(Thread.stop(lead)),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(worker)),
      Story.projection(lead, (p) => {
        assert.equal(p.subagents[0]?.status, "interrupted");
        assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
      }),
      Story.runs(lead, ["interrupted"]),
      Story.when(Thread.send(lead, "new assignment")),
      Story.turnStarts(lead),
      Story.when(Thread.delegate(lead, "new task", { as: second })),
      Story.turnStarts(second),
      Story.runs(second, ["running"]),
    ),
  );

  it.effect("stops a worker before the provider accepts its first turn", () =>
    story(
      ...delegate,
      Story.call(Provider.startTurn, { threadId: worker }),
      Story.when(Thread.stop(lead)),
      Story.turnInterrupts(lead),
      Story.runs(worker, ["interrupted"]),
      Story.projection(lead, (p) => assert.equal(p.subagents[0]?.status, "interrupted")),
    ),
  );

  it.effect("delivers a worker result after the lead turn fails on a live provider stream", () =>
    story(
      ...startTeam,
      Story.emit(Provider.turnFailed(lead, { message: "invalid response" })),
      Story.runs(lead, ["failed"]),
      Story.runs(worker, ["running"]),
      Story.emit(Provider.assistantMessage(worker, "SURVIVED")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.turnStarts(lead, /SURVIVED/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.projection(lead, (p) => assert.equal(p.subagents[0]?.status, "completed")),
    ),
  );

  it.effect("keeps worker history and reports failure when the shared provider process exits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const worktreePath = yield* fs.makeTempDirectoryScoped({ prefix: "teamlead-shared-" });
      const progress = `${worktreePath}/progress.txt`;
      yield* fs.writeFileString(progress, "saved changes");
      yield* story(
        Story.when(Thread.create(lead, { teamleadRole: "lead", branch: "team", worktreePath })),
        Story.when(Thread.send(lead, "delegate")),
        Story.turnStarts(lead),
        Story.advance("1 second"),
        Story.when(Thread.delegate(lead, "first task", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.assistantMessage(worker, "WORK_IN_PROGRESS")),
        Story.emit(Provider.streamFailed(lead, { cause: "provider process exited" })),
        // Both stream consumers try to clean up their lost turns on the dead session.
        ...[lead, worker].flatMap((threadId) => [
          Story.call(Provider.interruptTurn, { threadId }),
          Story.fail(Provider.interruptTurn, Provider.interruptError("provider already exited")),
        ]),
        Story.runs(worker, ["failed"]),
        Story.projection(worker, (p) => {
          assert.equal(p.thread.worktreePath, worktreePath);
          assert.equal(p.thread.branch, "team");
          assert.isTrue(p.messages.some((message) => message.text === "WORK_IN_PROGRESS"));
          assert.isFalse(p.turnItems.some((item) => item.type === "run_interrupt_request"));
        }),
        Story.turnStarts(lead, /failed/i),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["failed", "completed"]),
        Story.projection(lead, (p) => {
          assert.equal(p.subagents[0]?.status, "failed");
          assert.isUndefined(p.subagents[0]?.cancelledRunId);
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
      assert.equal(yield* fs.readFileString(progress), "saved changes");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a worker on a separate session finishes and wakes the lead after process loss", () =>
    separateSessions(
      ...startTeam,
      Story.emit(Provider.streamFailed(lead, { cause: "provider process exited" })),
      Story.call(Provider.interruptTurn, { threadId: lead }),
      Story.fail(Provider.interruptTurn, Provider.interruptError("provider already exited")),
      Story.runs(lead, ["failed"]),
      Story.runs(worker, ["running"]),
      Story.emit(Provider.assistantMessage(worker, "SURVIVED_PROCESS_LOSS")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.turnStarts(lead, /SURVIVED_PROCESS_LOSS/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.projection(lead, (p) => assert.equal(p.subagents[0]?.status, "completed")),
    ),
  );

  it.effect("continues both active turns after server restart and returns the worker result", () =>
    story(
      ...startTeam,
      Story.reconcile("startup"),
      Story.turnStarts(lead),
      Story.turnStarts(worker),
      Story.runs(lead, ["cancelled", "running"]),
      Story.runs(worker, ["cancelled", "running"]),
      Story.projection(lead, (p) => {
        assert.equal(p.thread.teamleadRole, "lead");
        assert.lengthOf(p.subagents, 1);
        assert.equal(p.subagents[0]?.status, "running");
        assert.isUndefined(p.subagents[0]?.cancelledRunId);
      }),
      Story.emit(Provider.turnCompleted(lead)),
      Story.emit(Provider.assistantMessage(worker, "RESUMED")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.turnStarts(lead, /RESUMED/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.runs(lead, ["cancelled", "completed", "completed"]),
      Story.runs(worker, ["cancelled", "completed"]),
    ),
  );
});

/**
 * High-consequence regression guards migrated from DelegatedCompletionDelivery & RestartContinuation.
 */
describe("Regressions: Delegated Completion & Restart Recovery", () => {
  const autoContinueStory = Story.make({
    name: "delegated-restart-regressions-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "delegated-restart-regressions-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "[PR #15323] holds a restart-cancelled child for its continuation's result before waking the parent",
    () => {
      const parent = Thread.ref("hold-child-parent");
      const child = Thread.ref("hold-child-worker");
      return autoContinueStory(
        runningParent(parent, "delegate resilient worker"),
        Story.when(Thread.delegate(parent, "deep audit", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /deep audit/),
        Story.emit(Provider.turnCompleted(parent)),

        // Server restarts while child is running -> child continues; parent does NOT prematurely settle it.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.runs.length, 1);
        }),

        // Continuation finishes -> parent wakes with the continuation's result.
        Story.emit(Provider.assistantMessage(child, "RESUMED_AUDIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /RESUMED_AUDIT_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect("[PR #15323] settles a restart-cancelled child when continuation is disabled", () => {
    const parent = Thread.ref("no-cont-child-parent");
    const child = Thread.ref("no-cont-child-worker");
    return noContinueStory(
      runningParent(parent, "delegate worker"),
      Story.when(Thread.delegate(parent, "work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /work/),
      Story.emit(Provider.turnCompleted(parent)),

      // Restart with continuation disabled cancels child -> child settles and wakes parent.
      Story.reconcile("startup"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stopping a delegated child with a queued message does not report the task ended until discarded",
    () => {
      const parent = Thread.ref("stop-race-parent");
      const child = Thread.ref("stop-race-child");
      return noContinueStory(
        runningParent(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // User queues a follow-up in the child pane, then presses Stop there.
        Story.when(
          Thread.queue(child, "Actually, do it this way"),
          Thread.interrupt(child, { holdQueue: true }),
        ),
        Story.turnInterrupts(child),
        Story.runs(child, ["interrupted", "queued:held"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.notInclude(["completed", "failed", "cancelled", "interrupted"], task.status);
          assert.isFalse(
            p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
          );
        }),

        // Discarding the held message leaves the stopped run as the task's result.
        Story.when(Thread.cancelQueued(child)),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
        }),
      );
    },
  );

  it.effect("a delegated child that fails to start reaches its parent after a failed read", () => {
    const parent = Thread.ref("terminal-retry-parent");
    const child = Thread.ref("terminal-retry-child");
    const childError = "Failed to initialize session: No space left on device";
    let failNextRead = false;
    const retryStory = Story.make({
      name: "delegated-terminal-retry",
      providers: { codex: { driver: "codex", scriptEnsureThread: true } },
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: Effect.fn("test.getThreadRecords")(function* (threadId, fields, filter) {
          if (failNextRead && filter?.subagentChildThreadIds !== undefined) {
            failNextRead = false;
            return yield* new ProjectionStore.ProjectionStoreReadError({ threadId });
          }
          return yield* store.getThreadRecords(threadId, fields, filter);
        }),
      }),
    });
    return retryStory(
      Story.when(Thread.create(parent), Thread.send(parent, "Delegate a review")),
      Story.call(Provider.ensureThread, { threadId: parent }),
      Story.succeed(Provider.ensureThread),
      Story.turnStarts(parent, "Delegate a review"),
      Story.advance("1 second"),

      Story.when(
        Thread.delegate(parent, "Review the change", { as: child, completionWake: "always" }),
      ),
      Story.call(Provider.ensureThread, { threadId: child }),
      Story.projection(parent, () => {
        failNextRead = true;
      }),
      // Child startup attempts fail until retries exhaust, and the first parent lookup fails once.
      Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ...[1, 2, 4, 8].flatMap((seconds) => [
        Story.advance(`${seconds} seconds`),
        Story.call(Provider.ensureThread, { threadId: child }),
        Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ]),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("30 seconds"),

      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.isFalse(failNextRead, "the injected read failed once");
        const task = p.subagents[0];
        assert.isDefined(task);
        assert.equal(task.status, "failed");
        assert.equal(task.result, childError);
        assert.isTrue(
          p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
        );
      }),
    );
  });
});
