import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";

const encodePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const binding = Schema.Struct({
  version: Schema.Literal(2),
  environment: Schema.String,
  project: Schema.String,
  lead: Schema.String,
  revision: Schema.Number,
  phase: Schema.Literals(["open", "pause", "halt", "closed"]),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(binding));

export const make = Effect.fn("TeamLeadContext.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const directory = (yield* HostProcess.Environment).TEAMLEAD_V2_DIR;
  const enabled = directory && path.isAbsolute(directory) && !/[\r\n]/.test(directory);
  const environment = yield* Effect.cached(fs.readFileString(config.environmentIdPath));
  return Effect.fn("TeamLeadContext.forTurn")(function* (input: {
    cwd: string | null;
    threadId: string;
    projectId: string;
    launch: boolean;
  }) {
    if (!enabled || !input.cwd) return "";
    const cwd = input.cwd;
    const inspect = Effect.gen(function* () {
      let root = yield* fs.realPath(cwd);
      while (!(yield* fs.exists(path.join(root, ".git")))) {
        if (path.dirname(root) === root) return "";
        root = path.dirname(root);
      }
      const file = path.join(root, ".teamlead", "v2", "board.json");
      if (!(yield* fs.exists(file))) return input.launch ? "Start only the requested team." : "";
      if ((yield* fs.realPath(file)) !== path.join(root, ".teamlead", "v2", "board.json"))
        return "";
      const info = yield* fs.stat(file);
      if (info.type !== "File" || info.size > 8388608n) return "";
      const parsed = decode(yield* fs.readFileString(file));
      if (parsed._tag === "None") return "";
      const board = parsed.value;
      if (board.phase === "closed")
        return input.launch ? "Previous session closed. Use a new session key." : "";
      if (
        board.lead !== input.threadId ||
        (board.project !== input.projectId && board.project !== cwd && board.project !== root) ||
        board.environment !== (yield* environment).trim()
      )
        return "";
      return (
        "You are the existing TeamLead V2 integrating lead. Board revision " +
        board.revision +
        ", phase " +
        board.phase +
        ". Reconcile active attempts before acting. Never duplicate a launch or infer approval. Preserve halt or pause until explicit owner resume."
      );
    });
    const role = yield* inspect.pipe(Effect.orElseSucceed(() => ""));
    if (!role) return "";
    // Project data never supplies instructions, executable paths or the text of a prior prompt.
    return (
      role +
      " Load " +
      encodePath(path.join(directory, "SKILL.md")) +
      " and follow its recovery protocol before responding. Check the current project, environment and thread. This context grants no additional authority."
    );
  });
});
