import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type TeamleadHistoryEntry,
  type TeamleadScope,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import type { ModelChoice } from "./options.ts";
import { alive, descendants, killPids, processesNaming, QualifyError, runOk } from "./process.ts";

const RuntimeState = Schema.Struct({
  pid: Schema.Number,
  origin: Schema.String,
  devUrl: Schema.optional(Schema.String),
});
const decodeRuntimeState = Schema.decodeUnknownEffect(Schema.fromJsonString(RuntimeState));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

class ServerExitedError extends Schema.TaggedError<ServerExitedError>()("ServerExitedError", {
  logFile: Schema.String,
}) {
  override get message(): string {
    return `The dev server exited during startup. See ${this.logFile}`;
  }
}

export interface Teardown {
  readonly rootPid: number;
  readonly treePids: ReadonlyArray<number>;
  readonly survivorsAfterStop: ReadonlyArray<number>;
  /** Still running when the root exited, gone within the wait. */
  readonly exitedDuringWait: ReadonlyArray<number>;
  readonly leftAfterKill: ReadonlyArray<number>;
  readonly ports: ReadonlyArray<{ readonly port: number; readonly free: boolean }>;
  /** Processes outside the tree whose command line names the scratch home: reported, never killed. */
  readonly strays: ReadonlyArray<string>;
}

export interface Server {
  readonly pid: number;
  /** The web origin the browser opens: Vite, proxying the API to the server. */
  readonly webOrigin: string;
  readonly serverOrigin: string;
  readonly home: string;
  readonly logFile: string;
}

// The outer agent's own TeamLead identity must not reach the agents this server starts, and
// a baked API origin would break the single-origin dev setup.
const droppedEnv = (key: string) =>
  key.startsWith("TEAMLEAD_") ||
  key === "TL_BIN" ||
  key === "VITE_HTTP_URL" ||
  key === "VITE_WS_URL" ||
  key === "T3CODE_HOME";

/**
 * Settings the server reads on its first start: the lead's model is the composer default and
 * writes titles and branch names.
 */
export const writeInitialSettings = Effect.fn("qualify.writeInitialSettings")(function* (
  home: string,
  lead: ModelChoice,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(home, "userdata"), { recursive: true });
  yield* fs.writeFileString(
    path.join(home, "userdata", "settings.json"),
    encodeJson({
      defaultModelSelection: { instanceId: lead.provider, model: lead.model },
      textGenerationModelSelection: { instanceId: lead.provider, model: lead.model },
      sourceControlWriterModelSelection: { instanceId: lead.provider, model: lead.model },
    }),
  );
});

/**
 * Starts `dev-runner dev` on a scratch home in its own process group, in the caller's scope.
 * Closing the scope stops exactly the tree under the captured PID and records what was left.
 */
export const startServer = Effect.fn("qualify.startServer")(function* (input: {
  readonly checkout: string;
  readonly home: string;
  readonly portOffset: number;
  readonly logFile: string;
  readonly teardown: Ref.Ref<Teardown | undefined>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(hostEnvironment).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && !droppedEnv(entry[0]),
      ),
    ),
    TEAMLEAD_APP_PORT_OFFSET: String(input.portOffset),
    TEAMLEAD_APP_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
  };
  const ports = yield* Ref.make<ReadonlyArray<number>>([]);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      ["scripts/dev-runner.ts", "dev", "--home-dir", input.home, "--no-seed"],
      {
        cwd: input.checkout,
        env,
        extendEnv: false,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        // Its own group: the scope's release signals the runner, which stops its vp group.
        detached: true,
        forceKillAfter: "15 seconds",
      },
    ),
  );
  const rootPid = Number(child.pid);
  yield* child.all.pipe(Stream.run(fs.sink(input.logFile)), Effect.ignore, Effect.forkScoped);
  // Runs before the spawner's own release: the tree is read while it still exists.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const treePids = yield* descendants(rootPid).pipe(Effect.orElseSucceed(() => []));
      yield* child
        .kill({ killSignal: "SIGTERM", forceKillAfter: "15 seconds" })
        .pipe(Effect.ignore);
      // Children can still be exiting when the root has gone; give them a bounded wait.
      const runningAtStop = yield* alive([rootPid, ...treePids]);
      let survivorsAfterStop = runningAtStop;
      for (let waits = 0; waits < 40 && survivorsAfterStop.length > 0; waits++) {
        yield* Effect.sleep("250 millis");
        survivorsAfterStop = yield* alive(survivorsAfterStop);
      }
      yield* killPids(survivorsAfterStop);
      const leftAfterKill = yield* alive(survivorsAfterStop).pipe(Effect.delay("1 second"));
      const strays = yield* processesNaming(input.home).pipe(Effect.orElseSucceed(() => []));
      const portStates = yield* Effect.forEach(yield* Ref.get(ports), (port) =>
        net.isPortAvailableOnLoopback(port).pipe(Effect.map((free) => ({ port, free }))),
      );
      const teardown: Teardown = {
        rootPid,
        treePids,
        survivorsAfterStop,
        exitedDuringWait: runningAtStop.filter((pid) => !survivorsAfterStop.includes(pid)),
        leftAfterKill,
        ports: portStates,
        strays,
      };
      yield* Ref.set(input.teardown, teardown);
      yield* Console.log(
        `Stopped the server tree of PID ${rootPid} (${treePids.length} descendants). Still running 10s after stop: ${
          survivorsAfterStop.join(", ") || "none"
        }. Processes naming the home: ${strays.length}. Ports: ${portStates.map((p) => `${p.port} ${p.free ? "free" : "IN USE"}`).join(", ")}.`,
      );
    }).pipe(Effect.ignore),
  );

  const runtimeFile = path.join(input.home, "userdata", "server-runtime.json");
  const http = yield* HttpClient.HttpClient;
  const ready = Effect.gen(function* () {
    if (!(yield* child.isRunning)) {
      return yield* new ServerExitedError({ logFile: input.logFile });
    }
    const state = yield* fs.readFileString(runtimeFile).pipe(Effect.flatMap(decodeRuntimeState));
    if (state.devUrl === undefined) {
      return yield* new QualifyError({ message: "The server has not recorded its web URL yet." });
    }
    const webOrigin = new URL(state.devUrl).origin;
    yield* http
      .get(`${webOrigin}/.well-known/t3/environment`)
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    return { webOrigin, serverOrigin: state.origin };
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("1 second"),
      while: (error) => error._tag !== "ServerExitedError",
    }),
    Effect.timeoutOrElse({
      duration: "4 minutes",
      orElse: () =>
        Effect.fail(
          new QualifyError({
            message: `The dev server was not ready in 4 minutes. See ${input.logFile}`,
          }),
        ),
    }),
    Effect.mapError((error) =>
      error._tag === "QualifyError" ? error : new QualifyError({ message: error.message }),
    ),
  );
  const origins = yield* ready;
  yield* Ref.set(ports, [
    Number(new URL(origins.webOrigin).port),
    Number(new URL(origins.serverOrigin).port),
  ]);
  return {
    pid: rootPid,
    ...origins,
    home: input.home,
    logFile: input.logFile,
  } satisfies Server;
}, Effect.provide(FetchHttpClient.layer));

/** The app's own CLI against this run's home. */
export const appCli = Effect.fn("qualify.appCli")(function* (
  checkout: string,
  home: string,
  args: ReadonlyArray<string>,
) {
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  return yield* runOk(node, ["apps/server/src/bin.ts", ...args, "--base-dir", home], {
    cwd: checkout,
    env: { PATH: hostEnvironment.PATH ?? "", HOME: hostEnvironment.HOME ?? "" },
    timeout: "2 minutes",
  });
});

const PairingOutput = Schema.Struct({ pairUrl: Schema.String });
const decodePairing = Schema.decodeEffect(Schema.fromJsonString(PairingOutput));
const ThreadDetail = Schema.Struct({
  thread: Schema.Struct({
    threadId: Schema.String,
    title: Schema.String,
    branch: Schema.NullOr(Schema.String),
    worktreePath: Schema.NullOr(Schema.String),
    providerInstanceId: Schema.String,
    model: Schema.String,
  }),
});
const decodeThreadDetail = Schema.decodeEffect(Schema.fromJsonString(ThreadDetail));
export type ThreadDetail = (typeof ThreadDetail.Type)["thread"];
const ModelSelectionOutput = Schema.Struct({ instanceId: Schema.String, model: Schema.String });
const decodeModelSelection = Schema.decodeEffect(Schema.fromJsonString(ModelSelectionOutput));

export function makeApp(checkout: string, server: Server) {
  const cli = (args: ReadonlyArray<string>) => appCli(checkout, server.home, args);
  return {
    cli,
    addProject: (repo: string) => cli(["project", "add", repo, "--title", "demo"]),
    pairingUrl: cli([
      "auth",
      "pairing",
      "create",
      "--json",
      "--label",
      "teamlead-qualify",
      "--base-url",
      server.webOrigin,
    ]).pipe(
      Effect.flatMap(({ stdout }) => decodePairing(stdout)),
      Effect.map(({ pairUrl }) => pairUrl),
    ),
    thread: (threadId: string) =>
      cli(["thread", "show", threadId, "--json", "--messages", "0"]).pipe(
        Effect.flatMap(({ stdout }) => decodeThreadDetail(stdout)),
        Effect.map(({ thread }) => thread),
      ),
    threadModel: (threadId: string) =>
      cli(["thread", "configure", threadId, "--json"]).pipe(
        Effect.flatMap(({ stdout }) => decodeModelSelection(stdout)),
      ),
  };
}
export type App = ReturnType<typeof makeApp>;

export const environmentId = (webOrigin: string) =>
  HttpClient.get(`${webOrigin}/.well-known/t3/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: Schema.String })),
    ),
    Effect.map((environment) => environment.environmentId),
    Effect.provide(FetchHttpClient.layer),
  );

/** The typed RPC client of the server, signed in through its own CLI, in the caller's scope. */
export const rpcClient = Effect.fn("qualify.rpcClient")(function* (app: App, server: Server) {
  const issued = yield* app.cli(["auth", "session", "issue", "--token-only", "--label", "qualify"]);
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${server.serverOrigin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(issued.stdout.trim()),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${server.serverOrigin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  const history = Effect.fn("qualify.rpc.history")(
    function* (scope: TeamleadScope) {
      const entries: Array<TeamleadHistoryEntry> = [];
      let before: number | undefined;
      for (;;) {
        const page = yield* client["orchestration.teamleadHistory"]({
          scope,
          limit: 50,
          ...(before === undefined ? {} : { beforeRevision: before }),
        });
        entries.push(...page.entries);
        if (page.nextBeforeRevision === null) break;
        before = page.nextBeforeRevision;
      }
      return entries.toSorted((a, b) => a.revision - b.revision);
    },
    Effect.mapError((cause) => new QualifyError({ message: `TeamLead history: ${cause.message}` })),
  );
  return {
    config: client["server.getConfig"]({}).pipe(
      Effect.mapError((cause) => new QualifyError({ message: `Server config: ${cause.message}` })),
    ),
    disableProvider: (instanceId: ProviderInstanceId, instance: ProviderInstanceConfig) =>
      client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: { ...instance, enabled: false },
        },
      }).pipe(
        Effect.mapError(
          (cause) =>
            new QualifyError({ message: `Disabling provider ${instanceId}: ${cause.message}` }),
        ),
      ),
    snapshot: (scope: TeamleadScope) =>
      client["orchestration.teamleadSnapshot"](scope).pipe(
        Effect.mapError(
          (cause) => new QualifyError({ message: `TeamLead snapshot: ${cause.message}` }),
        ),
      ),
    plan: (scope: TeamleadScope, planVersion: number) =>
      client["orchestration.teamleadPlan"]({ scope, planVersion }).pipe(
        Effect.mapError(
          (cause) => new QualifyError({ message: `TeamLead plan: ${cause.message}` }),
        ),
      ),
    /** Every retained history entry, oldest first. */
    history,
  };
});
export type Rpc = Effect.Success<ReturnType<typeof rpcClient>>;

const Row = Schema.Struct({
  status: Schema.String,
  updated_at: Schema.String,
  payload_json: Schema.String,
});
const decodeRow = Schema.decodeUnknownOption(Row);
const CommandPayload = Schema.Struct({
  input: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
  output: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeCommandPayload = Schema.decodeOption(Schema.fromJsonString(CommandPayload));
const QuestionPayload = Schema.Struct({
  requestId: Schema.optional(Schema.String),
  runId: Schema.optional(Schema.NullOr(Schema.String)),
  startedAt: Schema.optional(Schema.NullOr(Schema.String)),
  completedAt: Schema.optional(Schema.NullOr(Schema.String)),
  questionAnswer: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: Schema.optional(Schema.String),
        answers: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
  questions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        question: Schema.optional(Schema.String),
        header: Schema.optional(Schema.String),
        options: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String }))),
      }),
    ),
  ),
});
const decodeQuestionPayload = Schema.decodeOption(Schema.fromJsonString(QuestionPayload));
const MessageRow = Schema.Struct({
  message_id: Schema.String,
  role: Schema.String,
  created_at: Schema.String,
  payload_json: Schema.String,
});
const decodeMessageRow = Schema.decodeUnknownOption(MessageRow);
const MessagePayload = Schema.Struct({
  text: Schema.optional(Schema.NullOr(Schema.String)),
  createdBy: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeMessagePayload = Schema.decodeOption(Schema.fromJsonString(MessagePayload));

export interface RecordedCommand {
  readonly status: string;
  readonly updatedAt: string;
  readonly input: string;
  readonly exitCode: number | undefined;
  readonly output: string;
}

export interface QuestionCard {
  readonly status: string;
  readonly updatedAt: string;
  readonly requestId: string | undefined;
  readonly runId: string | undefined;
  readonly startedAt: string | undefined;
  readonly completedAt: string | undefined;
  /** The submitted answer: request id and one value per question, as the card recorded them. */
  readonly answer:
    | { readonly requestId: string | undefined; readonly values: ReadonlyArray<unknown> }
    | undefined;
  readonly questions: ReadonlyArray<{
    readonly question: string;
    readonly header: string;
    readonly options: ReadonlyArray<string>;
  }>;
}

const turnItems = Effect.fn("qualify.db.turnItems")(function* (
  threadId: string,
  type: "command_execution" | "user_input_request",
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT status, updated_at, payload_json
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} AND type = ${type} ORDER BY ordinal`;
  return rows.flatMap((row) => Option.toArray(decodeRow(row)));
});

const threadMessages = Effect.fn("qualify.db.messages")(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT message_id, role, created_at, payload_json
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} ORDER BY created_at, message_id`;
  return rows.flatMap((row) => Option.toArray(decodeMessageRow(row)));
});

/**
 * Read-only queries of this run's own database. They read what the app recorded for agent
 * threads (commands with exit codes, question cards, the reviewer's brief), which no public
 * read returns in full.
 */
export function makeDatabase(home: string, path: Path.Path) {
  const filename = path.join(home, "userdata", "statev2.sqlite");
  const database = NodeSqliteClient.layer({ filename, readonly: true });
  const failed = (cause: SqlError | PlatformError.PlatformError) =>
    new QualifyError({ message: `database: ${cause.message}` });
  return {
    commands: (threadId: string) =>
      turnItems(threadId, "command_execution").pipe(
        Effect.provide(database),
        Effect.mapError(failed),
        Effect.map((rows) =>
          rows.map((row): RecordedCommand => {
            const payload = Option.getOrUndefined(decodeCommandPayload(row.payload_json));
            return {
              status: row.status,
              updatedAt: row.updated_at,
              input: payload?.input ?? "",
              exitCode: payload?.exitCode ?? undefined,
              output: payload?.output ?? "",
            };
          }),
        ),
      ),
    questionCards: (threadId: string) =>
      turnItems(threadId, "user_input_request").pipe(
        Effect.provide(database),
        Effect.mapError(failed),
        Effect.map((rows) =>
          rows.map((row): QuestionCard => {
            const payload = Option.getOrUndefined(decodeQuestionPayload(row.payload_json));
            return {
              status: row.status,
              updatedAt: row.updated_at,
              requestId: payload?.requestId,
              runId: payload?.runId ?? undefined,
              startedAt: payload?.startedAt ?? undefined,
              completedAt: payload?.completedAt ?? undefined,
              answer: payload?.questionAnswer
                ? {
                    requestId: payload.questionAnswer.requestId,
                    values: Object.values(payload.questionAnswer.answers ?? {}),
                  }
                : undefined,
              questions: (payload?.questions ?? []).map((q) => ({
                question: q.question ?? "",
                header: q.header ?? "",
                options: (q.options ?? []).map((o) => o.label),
              })),
            };
          }),
        ),
      ),
    messages: (threadId: string) =>
      threadMessages(threadId).pipe(
        Effect.provide(database),
        Effect.mapError(failed),
        Effect.map((rows) =>
          rows.map((row) => {
            const payload = Option.getOrUndefined(decodeMessagePayload(row.payload_json));
            return {
              id: row.message_id,
              role: row.role,
              createdAt: row.created_at,
              createdBy: payload?.createdBy ?? undefined,
              text: payload?.text ?? "",
            };
          }),
        ),
      ),
  };
}
export type Database = ReturnType<typeof makeDatabase>;
