// oxlint-disable effecttsgo/node-builtin-import -- seeds and expires an upload file synchronously, as the upload sweep does
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { createPendingAttachmentId, sweepStalePendingAttachments } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { EVENT_LOG_PRUNE_MARK } from "../persistence/OrchestrationEventStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

const noMcpInstanceId = ProviderInstanceId.make("no-mcp");
const noMcpAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  ...codexAdapter,
  instanceId: noMcpInstanceId,
  getCapabilities: () =>
    Effect.succeed({
      ...CodexProviderCapabilities,
      tools: { ...CodexProviderCapabilities.tools, supportsMcpTools: false },
    }),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  /** Runs as a launch starts, before it reads its receipt. */
  readonly onProjectRead?: Effect.Effect<void>;
  /** Runs after a new root launch reads its receipt and before it claims a thread. */
  readonly onFolderForThread?: Effect.Effect<void>;
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
      options.adapters ?? [codexAdapter, noMcpAdapter],
    ),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) =>
            Effect.andThen(
              options.onProjectRead ?? Effect.void,
              Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
            ),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () =>
            Effect.andThen(options.onFolderForThread ?? Effect.void, Effect.succeedNone),
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.mergeAll(
      layerLaunch,
      EffectOutbox.layer.pipe(Layer.provide(overrides)),
      ProjectionMaintenance.layer.pipe(Layer.provide(overrides)),
    ),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const request = launchInput({
          command: "command:launch:concurrent",
          message: "Race me",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        // A retry that overlaps the first attempt, with no thread id of its own, gets its thread.
        const threadIds = results.map((result) => {
          if (Exit.isFailure(result)) throw Cause.squash(result.cause);
          return result.value.threadId;
        });
        const threadId = threadIds[0]!;
        assert.deepEqual(threadIds, [threadId, threadId]);

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("overlapping retries of a launch without a thread id both return its one thread", () =>
  withGitRepo("launch-overlap-", ({ repo }) =>
    Effect.gen(function* () {
      // The first attempt holds after reading no receipt until the retry has started.
      const arrivals = yield* Ref.make(0);
      const retryStarted = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        onProjectRead: Ref.updateAndGet(arrivals, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 2 ? Deferred.succeed(retryStarted, undefined) : Effect.void,
          ),
        ),
        onFolderForThread: Deferred.await(retryStarted),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const request = launchInput({ command: "command:launch:overlap", message: "Once" });
        const results = yield* Effect.all([launches.launch(request), launches.launch(request)], {
          concurrency: "unbounded",
        });
        assert.equal(results[0].threadId, results[1].threadId);
        assert.deepEqual(results.map((result) => result.resumed).toSorted(), [false, true]);
        const projection = yield* threads.getThreadProjection(results[0].threadId);
        assert.equal(projection.runs.length, 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("a lead launch keeps its role on retry and starts only as a person's new thread", () =>
  withGitRepo("launch-lead-role-", ({ repo }) => {
    let codexUsesMcp = true;
    const countingCodex: ProviderAdapter.ProviderAdapter["Service"] = {
      ...codexAdapter,
      getCapabilities: () =>
        Effect.sync(() => ({
          ...CodexProviderCapabilities,
          tools: { ...CodexProviderCapabilities.tools, supportsMcpTools: codexUsesMcp },
        })),
    };
    const fixture = makeLaunchFixture({
      workspaceRoot: repo,
      adapters: [countingCodex, noMcpAdapter],
      serverSettings: {
        providerInstances: { [noMcpInstanceId]: { driver: noMcpAdapter.driver, enabled: true } },
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const lead: ThreadLaunch.ThreadLaunchInput = {
        ...launchInput({ command: "command:launch:lead", thread: "thread:lead", message: "Plan" }),
        teamleadRole: "lead",
      };
      const created = yield* launches.launch(lead);
      assert.equal(created.projection.thread.teamleadRole, "lead");
      assert.equal(created.projection.runs.length, 1);
      // A lost response is retried with the same command and returns the same lead and run,
      // even once the provider no longer qualifies: the accepted launch is not checked again.
      codexUsesMcp = false;
      const retried = yield* launches.launch(lead);
      assert.equal(retried.threadId, created.threadId);
      assert.isTrue(retried.resumed);
      assert.deepEqual(
        retried.projection.runs.map((run) => run.id),
        created.projection.runs.map((run) => run.id),
      );
      assert.equal((yield* threads.getThreadShell(created.threadId))?.teamleadRole, "lead");
      codexUsesMcp = true;

      const ordinary = yield* launches.launch({
        ...launchInput({ command: "command:launch:ordinary", thread: "thread:ordinary" }),
        title: "Teamlead",
      });
      assert.notProperty(ordinary.projection.thread, "teamleadRole");

      const refusal = (overrides: Partial<ThreadLaunch.ThreadLaunchInput>, command: string) =>
        launches
          .launch({
            ...lead,
            commandId: CommandId.make(command),
            threadId: ThreadId.make(`thread:${command}`),
            ...overrides,
          })
          .pipe(
            Effect.flip,
            Effect.map((error) =>
              error._tag === "ThreadLaunchLeadRoleError" ? error.reason : error._tag,
            ),
          );
      assert.deepEqual(
        [
          yield* refusal({ threadId: ordinary.threadId, reuseExistingThread: true }, "reuse"),
          yield* refusal({ createdBy: "agent", creationSource: "mcp" }, "agent"),
          yield* refusal({ creationSource: "server" }, "server"),
          yield* refusal({ modelSelection: { instanceId: noMcpInstanceId, model: "m" } }, "no-mcp"),
          // Converting an existing thread by naming it is refused like any taken thread id.
          yield* refusal({ threadId: ordinary.threadId }, "existing"),
          // So is repeating the ordinary thread's accepted launch as a lead with a first message.
          yield* refusal(
            {
              commandId: CommandId.make("command:launch:ordinary"),
              threadId: ordinary.threadId,
              title: "Teamlead",
            },
            "repeat-ordinary",
          ),
          // Or as a lead reuse of that empty thread under its accepted command.
          yield* refusal(
            {
              commandId: CommandId.make("command:launch:ordinary"),
              threadId: ordinary.threadId,
              reuseExistingThread: true,
            },
            "reuse-ordinary",
          ),
        ],
        [
          "existing-thread",
          "creation-source",
          "creation-source",
          "provider",
          "ThreadLaunchError",
          "changed-launch",
          "existing-thread",
        ],
      );
      const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      assert.deepEqual(listed.map((thread) => thread.id).toSorted(), [
        created.threadId,
        ordinary.threadId,
      ]);
      const ordinaryAfter = yield* threads.getThreadProjection(ordinary.threadId);
      assert.notProperty(ordinaryAfter.thread, "teamleadRole");
      assert.equal(ordinaryAfter.runs.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a lead needs a Git project, while an ordinary launch there still starts", () =>
  withGitRepo("launch-lead-plain-", ({ tmp }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: tmp });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const refused = yield* launches
        .launch({ ...launchInput({ command: "command:plain:lead" }), teamleadRole: "lead" })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "ThreadLaunchLeadRoleError");
      if (refused._tag === "ThreadLaunchLeadRoleError") assert.equal(refused.reason, "non-git");
      const ordinary = yield* launches.launch(launchInput({ command: "command:plain:ordinary" }));
      assert.notProperty(ordinary.projection.thread, "teamleadRole");
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a retry after the event log is pruned returns the accepted launch's run", () =>
  withGitRepo("launch-pruned-retry-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const withoutMessageId = (input: ThreadLaunch.ThreadLaunchInput) => {
        const { messageId: _messageId, ...message } = input.initialMessage!;
        return { ...input, initialMessage: message };
      };
      const requests = [
        launchInput({ command: "command:pruned:explicit", thread: "thread:a", message: "One" }),
        withoutMessageId(
          launchInput({ command: "command:pruned:omitted", thread: "thread:b", message: "Two" }),
        ),
        // A launch accepted without a message, then repeated with one, adds that first message.
        launchInput({ command: "command:pruned:empty", thread: "thread:c" }),
      ];
      const first = yield* Effect.forEach(requests, (request) => launches.launch(request));
      assert.deepEqual(
        first.map((result) => result.projection.runs.length),
        [1, 1, 0],
      );
      const filled = yield* launches.launch(
        launchInput({ command: "command:pruned:empty", thread: "thread:c", message: "Three" }),
      );
      assert.isFalse(filled.resumed);
      assert.equal(filled.projection.runs.length, 1);
      const accepted = [first[0]!, first[1]!, filled];
      // The empty launch's own preparation can still hold the command when its message lands.
      for (const result of first.slice(0, 2)) yield* preparationSettled(result.threadId);

      yield* maintenance.pruneEventStore();
      yield* sql`
        UPDATE orchestration_v2_projection_metadata SET updated_at = '2000-01-01T00:00:00.000Z'
        WHERE projection_name = ${EVENT_LOG_PRUNE_MARK}
      `;
      assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
      const retried = yield* Effect.forEach(
        [
          requests[0]!,
          requests[1]!,
          launchInput({ command: "command:pruned:empty", thread: "thread:c", message: "Three" }),
        ],
        (request) => launches.launch(request),
      );
      assert.deepEqual(
        retried.map((result) => [result.resumed, result.projection.runs.map((run) => run.id)]),
        accepted.map((result) => [true, result.projection.runs.map((run) => run.id)]),
      );
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a retry of an accepted launch uses its stored files once the upload expired", () =>
  withGitRepo("launch-expired-upload-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const pendingId = ChatAttachmentId.make(createPendingAttachmentId());
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${pendingId}.png`), new Uint8Array([1]));
      const request: ThreadLaunch.ThreadLaunchInput = {
        ...launchInput({ command: "command:upload", thread: "thread:upload", message: "Look" }),
        initialMessage: {
          messageId: MessageId.make("command:upload:message"),
          text: "Look",
          attachments: [
            { type: "image", id: pendingId, name: "one.png", mimeType: "image/png", sizeBytes: 1 },
          ],
        },
      };
      const first = yield* ThreadMessageIntake.launchThread(request);
      yield* preparationSettled(first.threadId);
      sweepStalePendingAttachments({ attachmentsDir, nowMs: Number.MAX_SAFE_INTEGER });
      assert.isFalse(NodeFS.existsSync(NodePath.join(attachmentsDir, `${pendingId}.png`)));

      const retried = yield* ThreadMessageIntake.launchThread(request);
      assert.isTrue(retried.resumed);
      assert.deepEqual(
        retried.projection.runs.map((run) => run.id),
        first.projection.runs.map((run) => run.id),
      );
      assert.deepEqual(retried.projection.messages, first.projection.messages);
    }).pipe(Effect.provide(Layer.provideMerge(DocumentText.layer, fixture.layer)));
  }),
);
