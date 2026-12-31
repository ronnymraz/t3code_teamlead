import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as TeamLeadReview from "./TeamLeadReview.ts";

const read = WS_METHODS.projectsReadTeamLeadReview;
const save = WS_METHODS.projectsSaveTeamLeadReview;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof read | typeof save
    > => tag !== read && tag !== save,
  ),
);

it.effect(
  "binds Git review preferences to the host project, scope, grant and displayed revision",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const runner = yield* ProcessRunner.make();
      const env = {
        HOME: home,
        GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        XDG_CONFIG_HOME: home,
        GIT_CONFIG_COUNT: "0",
        GIT_CONFIG_PARAMETERS: undefined,
      };
      const isolated = ProcessRunner.ProcessRunner.of({
        run: (input) => runner.run({ ...input, env: { ...input.env, ...env } }),
      });
      const projects = yield* ProjectStore.ProjectStoreV2;
      const create = Effect.fn("test.create")(function* (id: string) {
        const projectId = ProjectId.make(id);
        const at = "2026-03-24T00:00:00.000Z";
        const expectedRoot = path.join(home, id);
        const init = yield* isolated.run({
          command: "git",
          args: ["init", "-q", "--template=", expectedRoot],
        });
        assert.strictEqual(init.code, 0);
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make(id),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: id,
            workspaceRoot: expectedRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        return { projectId, expectedRoot };
      });
      const a = yield* create("a");
      const b = yield* create("b");
      const service = yield* TeamLeadReview.TeamLeadReview.pipe(
        Effect.provide(TeamLeadReview.layer),
        Effect.provideService(ProcessRunner.ProcessRunner, isolated),
      );
      const client = (write: boolean) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(read, service.read),
              group.toLayerHandler(save, service.save),
              RpcAuthorization.layer(
                write
                  ? [AuthFilesystemReadScope, AuthSettingsWriteScope, AuthSourceControlWriteScope]
                  : [AuthFilesystemReadScope],
              ),
            ),
          ),
        );
      const reader = yield* client(false);
      const writer = yield* client(true);
      const initial = yield* reader[read](a);
      assert.strictEqual(initial.effective, "project");
      assert.strictEqual(initial.source, "default");
      const global = {
        ...a,
        revision: initial.revision,
        scope: "global",
        value: "pull-request",
      } as const;
      assert.strictEqual(
        (yield* reader[save](global).pipe(Effect.flip))._tag,
        "EnvironmentAuthorizationError",
      );
      const personal = yield* writer[save](global);
      assert.strictEqual(personal.source, "global");
      const local = {
        ...a,
        revision: personal.revision,
        scope: "local",
        value: "teamlead",
      } as const;
      assert.deepInclude(yield* writer[save]({ ...local, ...b }).pipe(Effect.flip), {
        reason: "stale",
      });
      assert.deepInclude(
        yield* writer[save]({ ...local, expectedRoot: b.expectedRoot }).pipe(Effect.flip),
        { reason: "stale" },
      );
      const project = yield* writer[save](local);
      assert.strictEqual(project.effective, "teamlead");
      assert.strictEqual((yield* reader[read](b)).effective, "pull-request");
      assert.deepInclude(yield* writer[save]({ ...local, value: "project" }).pipe(Effect.flip), {
        reason: "stale",
      });
      const inherited = yield* writer[save]({ ...local, revision: project.revision, value: null });
      assert.strictEqual(inherited.effective, "pull-request");
      assert.strictEqual(inherited.source, "global");
      const reset = yield* writer[save]({ ...global, revision: inherited.revision, value: null });
      assert.strictEqual(reset.source, "default");
      const mutate = (value: string) =>
        isolated.run({
          command: "git",
          cwd: a.expectedRoot,
          args: ["config", "--local", "--add", "teamlead.reviewWorkflow", value],
        });
      yield* mutate("project");
      assert.deepInclude(
        yield* writer[save]({ ...local, revision: reset.revision }).pipe(Effect.flip),
        { reason: "stale" },
      );
      yield* mutate("teamlead");
      const multiple = yield* reader[read](a);
      assert.strictEqual(multiple.readOnly, true);
      assert.deepInclude(
        yield* writer[save]({ ...local, revision: multiple.revision, value: null }).pipe(
          Effect.flip,
        ),
        { reason: "read-only" },
      );
      yield* mutate("invalid");
      assert.deepInclude(yield* reader[read](a).pipe(Effect.flip), { reason: "unavailable" });
    }).pipe(
      Effect.provide(
        ProjectStore.layer.pipe(
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
