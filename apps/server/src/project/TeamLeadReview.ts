import {
  type ReadTeamLeadReview,
  type SaveTeamLeadReview,
  TeamLeadReviewError,
  TeamLeadReviewSettings,
  TeamLeadWorkflow,
} from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

const key = "teamlead.reviewWorkflow";
const validWorkflow = Schema.is(TeamLeadWorkflow);
const encodeRevision = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const validSource = Schema.is(TeamLeadReviewSettings.fields.source);

export class TeamLeadReview extends Context.Service<
  TeamLeadReview,
  {
    readonly read: (
      input: ReadTeamLeadReview,
    ) => Effect.Effect<TeamLeadReviewSettings, TeamLeadReviewError>;
    readonly save: (
      input: SaveTeamLeadReview,
    ) => Effect.Effect<TeamLeadReviewSettings, TeamLeadReviewError>;
  }
>()("t3/project/TeamLeadReview") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const inherited = yield* HostProcess.Environment;
  const env = unsetInheritedRepositoryEnv(inherited, yield* HostProcess.Platform);
  const unavailable = () => new TeamLeadReviewError({ reason: "unavailable" });
  // Even different checkouts share a personal setting. Serialize the read/compare/write across sockets.
  const lock = yield* Semaphore.make(1);
  const git = Effect.fn("TeamLeadReview.git")(function* (
    cwd: string,
    args: string[],
    optional = false,
  ) {
    const result = yield* runner
      .run({ command: "git", cwd, args, env, timeout: "5 seconds", maxOutputBytes: 8192 })
      .pipe(Effect.mapError(unavailable));
    if (optional && result.code === 1 && !result.stderr && !result.stdout) return "";
    if (result.code !== 0 || result.stderr || result.stdoutInvalidUtf8) return yield* unavailable();
    return result.stdout;
  });

  const inspect = Effect.fn("TeamLeadReview.inspect")(function* (input: ReadTeamLeadReview) {
    const row = yield* projects.get(input.projectId).pipe(Effect.mapError(unavailable));
    if (
      row._tag === "None" ||
      row.value.workspaceRoot !== input.expectedRoot ||
      row.value.archivedAt !== null
    )
      return yield* new TeamLeadReviewError({ reason: "stale" });
    if (
      Object.keys(inherited).some((name) => name.toUpperCase() === "GIT_CONFIG" && inherited[name])
    )
      return yield* unavailable();
    const root = yield* fs.realPath(row.value.workspaceRoot).pipe(Effect.mapError(unavailable));
    const identity = yield* git(root, [
      "rev-parse",
      "--show-toplevel",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const [top, common, end, ...rest] = identity.split(/\r?\n/);
    if (
      !top ||
      !common ||
      end !== "" ||
      rest.length ||
      (yield* fs.realPath(top).pipe(Effect.mapError(unavailable))) !== root
    )
      return yield* unavailable();
    const stat = yield* fs.stat(common).pipe(Effect.mapError(unavailable));
    const read = (scope?: "--global" | "--local") =>
      git(
        root,
        [
          "config",
          ...(scope ? [scope, "--no-includes"] : ["--show-scope"]),
          "--null",
          "--show-origin",
          "--get-all",
          key,
        ],
        true,
      );
    const [all, personal, project] = yield* Effect.all(
      [read(), read("--global"), read("--local")],
      { concurrency: 3 },
    );
    const values = all.split("\0");
    if (values.pop() !== "" || values.length % 3) return yield* unavailable();
    let source: TeamLeadReviewSettings["source"] = "default";
    let effective: TeamLeadWorkflow = "project";
    let local: TeamLeadWorkflow | null = null;
    let global: TeamLeadWorkflow | null = null;
    let readOnly = false;
    for (let i = 0; i < values.length; i += 3) {
      const scope = values[i];
      const value = values[i + 2];
      if (!validSource(scope) || !validWorkflow(value)) return yield* unavailable();
      source = scope;
      effective = value;
      // Included files, multiple values and worktree/command overrides cannot safely be edited here.
      const entry = values[i + 1] + "\0" + value + "\0";
      if (scope === "local") {
        readOnly ||= local !== null || project !== entry;
        local = value;
      } else if (scope === "global") {
        readOnly ||= global !== null || personal !== entry;
        global = value;
      } else if (scope !== "system") readOnly = true;
    }
    if (Boolean(personal) !== Boolean(global) || Boolean(project) !== Boolean(local))
      return yield* unavailable();
    const revision = fileContentRevision(
      yield* encodeRevision([
        input.projectId,
        root,
        common,
        String(stat.dev),
        String(stat.ino),
        all,
        personal,
        project,
      ]).pipe(Effect.mapError(unavailable)),
    );
    return { root, settings: { revision, source, effective, local, global, readOnly } };
  });

  const read: TeamLeadReview["Service"]["read"] = Effect.fn("TeamLeadReview.read")(function* (
    input,
  ) {
    return (yield* inspect(input)).settings;
  }, lock.withPermits(1));

  const save: TeamLeadReview["Service"]["save"] = Effect.fn("TeamLeadReview.save")(function* (
    input,
  ) {
    const { root, settings } = yield* inspect(input);
    if (input.revision !== settings.revision)
      return yield* new TeamLeadReviewError({ reason: "stale" });
    if (settings.readOnly) return yield* new TeamLeadReviewError({ reason: "read-only" });
    const current = settings[input.scope];
    if (current === input.value) return settings;
    const scope = input.scope === "local" ? "--local" : "--global";
    yield* git(root, [
      "config",
      scope,
      ...(input.value === null ? ["--fixed-value", "--unset", key, current!] : [key, input.value]),
    ]);
    const updated = (yield* inspect(input)).settings;
    if (updated[input.scope] !== input.value)
      return yield* new TeamLeadReviewError({ reason: "stale" });
    return updated;
  }, lock.withPermits(1));
  return TeamLeadReview.of({ read, save });
});

export const layer = Layer.effect(TeamLeadReview, make);
