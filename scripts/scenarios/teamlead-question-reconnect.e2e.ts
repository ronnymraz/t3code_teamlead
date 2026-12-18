import { CommandId, EnvironmentId, TeamleadPlan, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { selectTeamlead } from "../../packages/client-runtime/src/state/teamleadView.ts";
import * as Store from "../../apps/server/src/orchestration-v2/TeamleadProjectionStore.ts";
import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { environmentId, makeState, rpcClient, runPromise, signIn, test, WEB } from "./t3.ts";

const decodePlan = Schema.decodeEffect(TeamleadPlan);
const decodePairing = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

test(
  "A blocked Teamlead question keeps its owner across clients and reconnects",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("question-review");
    const lead = await t3.thread({ project, title: "Review the release", messages: ["Start"] });
    const origin = app.baseUrl;
    const { cli } = makeState(T3_HOME);
    const scope = await runPromise(
      Effect.gen(function* () {
        const threadId = ThreadId.make(lead.threadId);
        const scope = {
          environmentId: EnvironmentId.make(yield* environmentId(origin)),
          leadThreadId: threadId,
        };
        const baseSha = (yield* run("git", ["rev-parse", "HEAD"], { cwd: project })).stdout.trim();
        const plan = yield* decodePlan({
          version: 1,
          baseSha,
          brief: "Check release requirements",
          maxParallelism: 1,
          limits: {
            workers: [{ providerInstanceId: "devReplay", model: "question" }],
            reviewers: [],
            requireReview: false,
            maxTasks: 1,
          },
          tasks: [
            {
              taskId: "release",
              title: "Verify requirements",
              brief: "Ask about the release",
              dependsOn: [],
              worker: {
                environmentId: scope.environmentId,
                providerInstanceId: "devReplay",
                model: "question",
                role: "implementation",
              },
            },
          ],
        });
        // Replay cannot start as a lead or call MCP. Seed its role and proposal in the
        // disposable projections. The server owns approval, launch and all worker state.
        const filename = (yield* Path.Path).join(T3_HOME, "userdata", "statev2.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE orchestration_v2_projection_threads
            SET payload_json=json_set(payload_json, '$.teamleadRole', 'lead')
            WHERE thread_id=${threadId}`;
          const store = yield* Store.TeamleadProjectionStore;
          yield* store.commitCommand(
            {
              commandId: CommandId.make("proposal"),
              scope,
              expectedRevision: 0,
              action: { _tag: "propose", plan },
            },
            { kind: "agent", id: threadId },
          );
        }).pipe(
          Effect.provide(
            Store.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename }))),
          ),
        );
        return scope;
      }).pipe(Effect.scoped),
    );

    // The reusable dev token is intentionally ineligible for human approvals.
    const pairing = await runPromise(cli(["auth", "pairing", "create", "--json"]));
    const { credential } = decodePairing(pairing.stdout);
    await browser.setCookies(await runPromise(signIn(origin, credential)));
    await app.open(`/${scope.environmentId}/${scope.leadThreadId}`);
    const button = (name: string) => screen.getByRole("button", name, { exact: true });
    const open = button("Open TeamLead");
    await open.tap();
    await button("Approve and start").waitFor();
    await app.screenshot("proposal");
    await button("Approve and start").tap();
    const reserve = button("Reserve for me");
    const release = button("Release to lead");
    await expect(reserve).toBeVisible();
    const readQuestion = () =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, origin);
          const [snapshot] = yield* client["orchestration.subscribeTeamlead"](scope).pipe(
            Stream.take(1),
            Stream.runCollect,
          );
          if (snapshot?._tag !== "snapshot") throw new Error("Missing initial Teamlead snapshot");
          if (!snapshot.session) throw new Error("Missing Teamlead session");
          const { needsYou } = selectTeamlead(snapshot.session);
          expect(needsYou).toHaveLength(1);
          const [item] = needsYou;
          return item?.kind === "question" ? item.question : undefined;
        }).pipe(Effect.scoped),
      );
    const question = await readQuestion();
    if (!question) throw new Error("Second client did not receive the question");
    expect(question.blocking).toBe(true);
    expect(question.ownership).toBe("lead-answerable");
    const queue = button("Verify requirements · Question");
    await expect(queue).toBeVisible();
    expect(await queue.getAttribute("data-request-id")).toBe(question.requestId);
    await expect(screen.getByText("Verify requirements · Blocked")).toBeVisible();
    await app.screenshot("blocked");
    await browser.reload();
    await open.waitFor();
    await open.tap();
    await expect(queue).toBeVisible();
    expect(await queue.getAttribute("data-request-id")).toBe(question.requestId);
    await expect(screen.getByText("Verify requirements · Blocked")).toBeVisible();
    await app.screenshot("reconnected");
    await reserve.tap();
    await expect(release).toBeVisible();
    await expect(screen.getByText("Reserved for you")).toBeVisible();
    expect(await readQuestion()).toEqual({ ...question, ownership: "human-reserved" });
    await app.screenshot("reserved");
    await release.tap();
    await expect(reserve).toBeVisible();
    expect(await readQuestion()).toEqual(question);
    await app.screenshot("released");
  },
);
