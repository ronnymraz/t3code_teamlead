import {
  TEAMLEAD_CONFLICT_MAX_FILES,
  type TeamleadAttemptInputs,
  type TeamleadResultRef,
  type TeamleadScope,
  type TeamleadSha,
  type TeamleadTaskId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { type ExecuteGitInput, GitVcsDriver } from "../vcs/GitVcsDriver.ts";

const RejectionReason = Schema.Literals([
  "wrong-repository",
  "missing-commit",
  "unrelated-history",
  "incomplete-history",
  "conflict",
  "candidate-mismatch",
  "result-not-on-candidate",
  "landing-conflict",
  "landing-merges",
  "landing-empty",
]);
type RejectionReason = typeof RejectionReason.Type;

const messages: Record<RejectionReason, string> = {
  "wrong-repository": "The inputs were prepared for a different repository, scope or task.",
  "missing-commit": "A prerequisite commit is missing from the repository.",
  "unrelated-history": "A prerequisite shares no history with the base.",
  "incomplete-history":
    "The repository is a shallow clone, so a prerequisite's history with the base is incomplete.",
  conflict: "Accepted prerequisites conflict with each other or with the base.",
  "candidate-mismatch": "The recorded starting commit does not match its prerequisites.",
  "result-not-on-candidate": "The result does not contain its prerequisite results.",
  "landing-conflict": "The result does not apply cleanly to the destination.",
  "landing-merges": "The result's commits include a merge, which a cherry-pick cannot land.",
  "landing-empty": "The destination already has the result's changes.",
};

export class TeamleadDependencyInputRejected extends Schema.TaggedError<TeamleadDependencyInputRejected>()(
  "TeamleadDependencyInputRejected",
  {
    reason: RejectionReason,
    taskId: Schema.optionalKey(Schema.String),
    files: Schema.optionalKey(Schema.Array(Schema.String)),
    fileCount: Schema.optionalKey(Schema.Number),
  },
) {
  override get message(): string {
    return messages[this.reason];
  }
}

export class TeamleadDependencyGitError extends Schema.TaggedError<TeamleadDependencyGitError>()(
  "TeamleadDependencyGitError",
  { stage: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Git failed while ${this.stage}.`;
  }
}

export type TeamleadDependencyError = TeamleadDependencyInputRejected | TeamleadDependencyGitError;

/** Who the inputs are prepared for. The digest binds them with the local repository. */
export interface TeamleadInputBinding {
  readonly cwd: string;
  readonly scope: TeamleadScope;
  readonly taskId: TeamleadTaskId;
}

export interface TeamleadDependencyStep {
  readonly taskId: TeamleadTaskId;
  readonly resultSha: TeamleadSha;
  readonly outcome: "fast-forward" | "merged" | "contained";
}

export interface TeamleadPreparedInputs {
  readonly inputs: TeamleadAttemptInputs;
  readonly candidateSha: TeamleadSha;
  readonly steps: ReadonlyArray<TeamleadDependencyStep>;
}

export class TeamleadDependencyInputs extends Context.Service<
  TeamleadDependencyInputs,
  {
    /**
     * Builds the starting commit for a dependent from its plan base and its accepted prerequisite
     * results, in order. Writes only Git objects: no ref, index or checkout changes. Repeating it
     * yields the same commit.
     */
    readonly prepare: (
      input: TeamleadInputBinding & {
        readonly planBaseSha: TeamleadSha;
        readonly results: ReadonlyArray<TeamleadResultRef>;
      },
    ) => Effect.Effect<TeamleadPreparedInputs, TeamleadDependencyError>;
    /**
     * Checks recorded inputs against this repository, rebuilds a missing starting commit and,
     * given a result, checks that the result contains it.
     */
    readonly verify: (
      input: TeamleadInputBinding & {
        readonly inputs: TeamleadAttemptInputs;
        readonly candidateSha: TeamleadSha;
        readonly resultSha?: TeamleadSha | undefined;
      },
    ) => Effect.Effect<void, TeamleadDependencyError>;
    /**
     * The commit a local landing moves the destination from `tipSha` to. A merge is `resultSha`
     * itself when it contains the tip, else a merge commit of both. A cherry-pick replays the
     * commits of `baseSha..resultSha` onto the tip, dropping changes the tip already has. Writes
     * only Git objects.
     */
    readonly landing: (input: {
      readonly cwd: string;
      readonly taskId: TeamleadTaskId;
      readonly operation: "merge" | "cherry-pick";
      readonly tipSha: TeamleadSha;
      readonly resultSha: TeamleadSha;
      readonly baseSha: TeamleadSha;
    }) => Effect.Effect<TeamleadSha, TeamleadDependencyError>;
  }
>()("t3/orchestration-v2/TeamleadDependencyInputs") {}

const reject = (
  reason: RejectionReason,
  extra?: { taskId?: string; files?: ReadonlyArray<string>; fileCount?: number },
) => Effect.fail(new TeamleadDependencyInputRejected({ reason, ...extra }));

const PINNED_CONFIG = {
  "merge.renames": "true",
  "merge.directoryRenames": "conflict",
  "commit.gpgSign": "false",
  "i18n.commitEncoding": "UTF-8",
  "core.quotePath": "false",
};
const IDENTITY = { name: "TeamLead", email: "teamlead@t3code.invalid" };
const CONFLICT_OUTPUT_BYTES = 64 * 1024;

const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digester = yield* Digest.Digest;
  const digestOf = (
    repositoryId: string,
    { scope, taskId }: TeamleadInputBinding,
    planBaseSha: TeamleadSha,
    results: ReadonlyArray<TeamleadResultRef>,
  ) =>
    digester.digestHex(
      Digest.sha256,
      new TextEncoder().encode(
        JSON.stringify([
          "teamlead-inputs/1",
          repositoryId,
          scope.environmentId,
          scope.leadThreadId,
          taskId,
          planBaseSha,
          results.map((d) => [d.planVersion, d.taskId, d.attemptId, d.resultSha]),
        ]),
      ),
    );

  const gitError = (stage: string) => (cause: unknown) =>
    new TeamleadDependencyGitError({ stage, cause });

  const repository = Effect.fnUntraced(function* (cwd: string) {
    const result = yield* driver
      .execute({
        operation: "TeamleadDependencyInputs",
        cwd,
        args: ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-object-format"],
        env: { LC_ALL: "C" },
        allowNonZeroExit: true,
        timeoutMs: 60_000,
      })
      .pipe(Effect.mapError(gitError("reading the repository")));
    const [dir, objectFormat, ...extra] = result.stdout.replace(/\n$/u, "").split("\n");
    if (
      result.exitCode !== 0 ||
      result.stdoutTruncated ||
      !dir ||
      !/^[a-z0-9]+$/u.test(objectFormat ?? "") ||
      extra.length
    )
      return yield* gitError("reading the repository")(result.stderr);
    const common = yield* fs
      .realPath(dir)
      .pipe(Effect.mapError(gitError("reading the repository")));
    return { common, objectFormat };
  });

  /**
   * A Git directory of its own that reads and writes the project's objects. Without the project's
   * config, attributes, hooks or checkout, no merge driver, rerere or setting can resolve a
   * conflict, write to a checkout or change the commit a set of inputs produces.
   */
  const isolate = Effect.fnUntraced(function* (cwd: string) {
    const { common, objectFormat } = yield* repository(cwd);
    const dir = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-teamlead-inputs-" })
      .pipe(Effect.flatMap(fs.realPath), Effect.mapError(gitError("isolating the merge")));
    const shallow = path.join(common, "shallow");
    const isShallow = yield* fs
      .exists(shallow)
      .pipe(Effect.mapError(gitError("isolating the merge")));
    yield* Effect.all([
      fs.writeFileString(path.join(dir, "HEAD"), "ref: refs/heads/main\n"),
      // The objects are read and written in the project's hash, such as SHA-256.
      fs.writeFileString(
        path.join(dir, "config"),
        objectFormat === "sha1"
          ? "[core]\n\trepositoryformatversion = 0\n\tbare = true\n"
          : `[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectFormat = ${objectFormat}\n`,
      ),
      fs.makeDirectory(path.join(dir, "refs")),
      fs.makeDirectory(path.join(dir, "objects")),
      ...(isShallow ? [fs.copyFile(shallow, path.join(dir, "shallow"))] : []),
    ]).pipe(Effect.mapError(gitError("isolating the merge")));
    const missing = path.join(dir, "missing");
    const config = Object.entries({ ...PINNED_CONFIG, "core.attributesFile": missing });
    const exec = (
      stage: string,
      args: ReadonlyArray<string>,
      options: Partial<ExecuteGitInput> = {},
    ) =>
      driver
        .execute({
          operation: "TeamleadDependencyInputs",
          cwd: dir,
          args: [...config.flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...args],
          allowNonZeroExit: true,
          timeoutMs: 60_000,
          ...options,
          env: {
            GIT_DIR: dir,
            GIT_OBJECT_DIRECTORY: path.join(common, "objects"),
            GIT_WORK_TREE: undefined,
            GIT_INDEX_FILE: undefined,
            GIT_COMMON_DIR: undefined,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: missing,
            GIT_ATTR_NOSYSTEM: "1",
            GIT_ATTR_SOURCE: undefined,
            GIT_NO_REPLACE_OBJECTS: "1",
            LC_ALL: "C",
            ...options.env,
          },
        })
        .pipe(Effect.mapError(gitError(stage)));
    const git = (stage: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      exec(stage, args, env ? { env } : {}).pipe(
        Effect.filterOrFail(
          (result) => !result.stdoutTruncated,
          () => gitError(stage)("output truncated"),
        ),
      );
    const gitOk = (stage: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      git(stage, args, env).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout.replace(/\n$/u, ""))
            : Effect.fail(gitError(stage)(result.stderr)),
        ),
      );
    return { repositoryId: "local:" + common, isShallow, exec, git, gitOk };
  });
  type Git = Effect.Success<ReturnType<typeof isolate>>;

  const isAncestor = Effect.fnUntraced(function* (repo: Git, ancestor: string, descendant: string) {
    const result = yield* repo.git("checking ancestry", [
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ]);
    if (result.exitCode === 0 || result.exitCode === 1) return result.exitCode === 0;
    return yield* gitError("checking ancestry")(result.stderr);
  });

  const hasCommit = Effect.fnUntraced(function* (repo: Git, sha: string) {
    const result = yield* repo.git("resolving a pinned commit", [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${sha}^{commit}`,
    ]);
    return result.exitCode === 0 && result.stdout.trim() === sha;
  });
  const requireCommit = Effect.fnUntraced(function* (repo: Git, sha: string, taskId?: string) {
    if (!(yield* hasCommit(repo, sha)))
      return yield* reject("missing-commit", taskId ? { taskId } : undefined);
  });

  /** One merge in the isolated directory: the merged tree, or a rejection naming the conflicts. */
  const mergeTree = Effect.fnUntraced(function* (
    repo: Git,
    stage: string,
    args: ReadonlyArray<string>,
    conflict: "conflict" | "landing-conflict",
    taskId: string,
  ) {
    // Conflicted paths follow the tree, one per line and quoted if unusual. Only the first
    // ones are kept; every line is counted.
    let lines = 0;
    const merged = yield* repo.exec(
      stage,
      ["merge-tree", "--write-tree", "--no-messages", "--name-only", ...args],
      {
        maxOutputBytes: CONFLICT_OUTPUT_BYTES,
        appendTruncationMarker: true,
        keepLineCallbacksAfterTruncation: true,
        progress: { onStdoutLine: () => Effect.sync(() => void lines++) },
      },
    );
    const shown = merged.stdoutTruncated
      ? merged.stdout.slice(0, merged.stdout.lastIndexOf("\n\n")).split("\n").slice(0, -1)
      : merged.stdout.split("\n");
    const [tree, ...conflicted] = shown.filter(Boolean);
    if (merged.exitCode === 1)
      return yield* reject(conflict, {
        taskId,
        files: conflicted
          .filter((file) => file.length <= 1024)
          .slice(0, TEAMLEAD_CONFLICT_MAX_FILES),
        fileCount: Math.max(lines - 1, conflicted.length),
      });
    if (merged.exitCode !== 0 || merged.stdoutTruncated || !tree)
      return yield* new TeamleadDependencyGitError({ stage, cause: merged.stderr });
    return tree;
  });

  const build = Effect.fn("TeamleadDependencyInputs.build")(function* (
    repo: Git,
    planBaseSha: TeamleadSha,
    results: ReadonlyArray<TeamleadResultRef>,
  ) {
    yield* requireCommit(repo, planBaseSha);
    for (const d of results) yield* requireCommit(repo, d.resultSha, d.taskId);
    // A result already inside another input is applied by that input. This lets a reviewed
    // resolution that merged two conflicting results stand in for both, in any order.
    const independent =
      results.length > 1
        ? new Set(
            (yield* repo.gitOk("finding independent results", [
              "merge-base",
              "--independent",
              ...new Set(results.map((d) => d.resultSha)),
            ])).split("\n"),
          )
        : new Set(results.map((d) => d.resultSha));
    let candidate: string = planBaseSha;
    let mergedTree: string | undefined;
    const steps: TeamleadDependencyStep[] = [];
    for (const d of results) {
      const step = (outcome: TeamleadDependencyStep["outcome"]) =>
        steps.push({ taskId: d.taskId, resultSha: d.resultSha, outcome });
      if (!independent.has(d.resultSha) || (yield* isAncestor(repo, d.resultSha, candidate))) {
        step("contained");
        continue;
      }
      const mergeBase = yield* repo.git("finding a merge base", [
        "merge-base",
        candidate,
        d.resultSha,
      ]);
      // A shallow clone cuts history off, so a missing merge base proves nothing there.
      if (mergeBase.exitCode === 1)
        return yield* reject(repo.isShallow ? "incomplete-history" : "unrelated-history", {
          taskId: d.taskId,
        });
      if (mergeBase.exitCode !== 0)
        return yield* new TeamleadDependencyGitError({
          stage: "finding a merge base",
          cause: mergeBase.stderr,
        });
      if (yield* isAncestor(repo, candidate, d.resultSha)) {
        candidate = d.resultSha;
        mergedTree = undefined;
        step("fast-forward");
        continue;
      }
      const tree = yield* mergeTree(
        repo,
        "merging a prerequisite",
        [candidate, d.resultSha],
        "conflict",
        d.taskId,
      );
      // Dating the merge from its parents keeps the commit, and so its SHA, reproducible.
      const times = (yield* repo.gitOk("reading commit dates", [
        "show",
        "-s",
        "--format=%ct",
        candidate,
        d.resultSha,
      ]))
        .split("\n")
        .map(Number);
      const date = `@${Math.max(...times)} +0000`;
      candidate = yield* repo.gitOk(
        "writing the candidate",
        [
          "commit-tree",
          "--no-gpg-sign",
          "-p",
          candidate,
          "-p",
          d.resultSha,
          "-m",
          `TeamLead dependency input ${d.taskId}\n\nResult: ${d.resultSha}`,
          tree,
        ],
        {
          GIT_AUTHOR_NAME: IDENTITY.name,
          GIT_AUTHOR_EMAIL: IDENTITY.email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: IDENTITY.name,
          GIT_COMMITTER_EMAIL: IDENTITY.email,
          GIT_COMMITTER_DATE: date,
        },
      );
      mergedTree = tree;
      step("merged");
    }
    // Git writes no object that already exists, so a damaged object stored under the candidate's
    // id would go unnoticed. Read the stored commit back; Git checks its hash as it parses it.
    if (mergedTree !== undefined) {
      const stored = yield* repo.git("reading the candidate", [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${candidate}^{tree}`,
      ]);
      if (stored.exitCode !== 0 || stored.stdout.trim() !== mergedTree)
        return yield* reject("candidate-mismatch");
    }
    return { candidateSha: candidate as TeamleadSha, steps };
  });

  const prepare: TeamleadDependencyInputs["Service"]["prepare"] = Effect.fn(
    "TeamleadDependencyInputs.prepare",
  )(function* (input) {
    const { cwd, planBaseSha, results } = input;
    const repo = yield* isolate(cwd);
    const built = yield* build(repo, planBaseSha, results);
    return {
      ...built,
      inputs: {
        results: [...results],
        planBaseSha,
        digest: yield* digestOf(repo.repositoryId, input, planBaseSha, results),
      },
    };
  }, Effect.scoped);

  const verify: TeamleadDependencyInputs["Service"]["verify"] = Effect.fn(
    "TeamleadDependencyInputs.verify",
  )(function* (input) {
    const { cwd, inputs, candidateSha, resultSha } = input;
    const repo = yield* isolate(cwd);
    const digest = yield* digestOf(repo.repositoryId, input, inputs.planBaseSha, inputs.results);
    if (digest !== inputs.digest) return yield* reject("wrong-repository");
    // Rebuilding checks that the recorded starting commit is the one these inputs produce, and
    // restores it if garbage collection removed it before any worker used it.
    if ((yield* build(repo, inputs.planBaseSha, inputs.results)).candidateSha !== candidateSha)
      return yield* reject("candidate-mismatch");
    if (resultSha === undefined) return;
    yield* requireCommit(repo, resultSha);
    if (!(yield* isAncestor(repo, candidateSha, resultSha)))
      return yield* reject("result-not-on-candidate");
  }, Effect.scoped);

  const landing: TeamleadDependencyInputs["Service"]["landing"] = Effect.fn(
    "TeamleadDependencyInputs.landing",
  )(function* (input) {
    const { taskId, tipSha, resultSha, baseSha } = input;
    const repo = yield* isolate(input.cwd);
    for (const sha of [tipSha, resultSha, baseSha]) yield* requireCommit(repo, sha, taskId);
    const date = `@${Math.floor((yield* Clock.currentTimeMillis) / 1000)} +0000`;
    const committer = {
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
      GIT_COMMITTER_DATE: date,
    };
    if (input.operation === "merge") {
      if (yield* isAncestor(repo, tipSha, resultSha)) return resultSha;
      const tree = yield* mergeTree(
        repo,
        "merging the result",
        [tipSha, resultSha],
        "landing-conflict",
        taskId,
      );
      return (yield* repo.gitOk(
        "writing the merge",
        [
          "commit-tree",
          "--no-gpg-sign",
          "-p",
          tipSha,
          "-p",
          resultSha,
          "-m",
          `Merge TeamLead result of ${taskId}\n\nResult: ${resultSha}`,
          tree,
        ],
        {
          GIT_AUTHOR_NAME: IDENTITY.name,
          GIT_AUTHOR_EMAIL: IDENTITY.email,
          GIT_AUTHOR_DATE: date,
          ...committer,
        },
      )) as TeamleadSha;
    }
    if (!(yield* isAncestor(repo, baseSha, resultSha)))
      return yield* reject("result-not-on-candidate", { taskId });
    const commits = (yield* repo.gitOk("listing the result's commits", [
      "rev-list",
      "--reverse",
      "--topo-order",
      "--parents",
      `${baseSha}..${resultSha}`,
    ]))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" "));
    if (commits.some((line) => line.length !== 2))
      return yield* reject("landing-merges", { taskId });
    let current: string = tipSha;
    for (const [sha, parent] of commits) {
      const tree = yield* mergeTree(
        repo,
        "applying a result commit",
        [`--merge-base=${parent}`, current, sha!],
        "landing-conflict",
        taskId,
      );
      // A change the destination already has leaves its tree as it is and is dropped.
      if (tree === (yield* repo.gitOk("reading a tree", ["rev-parse", `${current}^{tree}`])))
        continue;
      const [name = "", email = "", when = "", message = ""] = (yield* repo.gitOk(
        "reading a result commit",
        ["show", "-s", "--date=raw", "--format=%an%x00%ae%x00%ad%x00%B", sha!],
      )).split("\0");
      current = yield* repo.gitOk(
        "writing a cherry-pick",
        ["commit-tree", "--no-gpg-sign", "-p", current, "-m", message, tree],
        { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: when, ...committer },
      );
    }
    if (current === tipSha) return yield* reject("landing-empty", { taskId });
    return current as TeamleadSha;
  }, Effect.scoped);

  return TeamleadDependencyInputs.of({ prepare, verify, landing });
});

export const layer = Layer.effect(TeamleadDependencyInputs, make);
