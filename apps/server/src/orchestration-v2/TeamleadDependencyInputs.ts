import {
  TEAMLEAD_CONFLICT_MAX_FILES,
  type TeamleadAttemptInputs,
  type TeamleadResultRef,
  type TeamleadScope,
  type TeamleadSha,
  type TeamleadTaskId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";

const RejectionReason = Schema.Literals([
  "wrong-repository",
  "missing-commit",
  "unrelated-history",
  "conflict",
  "candidate-mismatch",
  "result-not-on-candidate",
]);
type RejectionReason = typeof RejectionReason.Type;

const messages: Record<RejectionReason, string> = {
  "wrong-repository": "The inputs were prepared for a different repository, scope or task.",
  "missing-commit": "A prerequisite commit is missing from the repository.",
  "unrelated-history": "A prerequisite shares no history with the base.",
  conflict: "Accepted prerequisites conflict with each other or with the base.",
  "candidate-mismatch": "The recorded starting commit does not match its prerequisites.",
  "result-not-on-candidate": "The result does not contain its prerequisite results.",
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
  }
>()("t3/orchestration-v2/TeamleadDependencyInputs") {}

const reject = (
  reason: RejectionReason,
  extra?: { taskId?: string; files?: ReadonlyArray<string>; fileCount?: number },
) => Effect.fail(new TeamleadDependencyInputRejected({ reason, ...extra }));

// Repository config must not change the candidate a given set of inputs produces.
const PINNED_CONFIG = [
  "-c",
  "merge.renames=true",
  "-c",
  "merge.directoryRenames=conflict",
  "-c",
  "commit.gpgSign=false",
];
const IDENTITY = { name: "TeamLead", email: "teamlead@t3code.invalid" };

const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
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

  const git = (stage: string, cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    driver
      .execute({
        operation: "TeamleadDependencyInputs",
        cwd,
        args: [...PINNED_CONFIG, ...args],
        env: { GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C", ...env },
        allowNonZeroExit: true,
        timeoutMs: 60_000,
      })
      .pipe(
        Effect.mapError((cause) => new TeamleadDependencyGitError({ stage, cause })),
        Effect.filterOrFail(
          (result) => !result.stdoutTruncated,
          () => new TeamleadDependencyGitError({ stage, cause: "output truncated" }),
        ),
      );
  const gitOk = (
    stage: string,
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) =>
    git(stage, cwd, args, env).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout.replace(/\n$/u, ""))
          : Effect.fail(new TeamleadDependencyGitError({ stage, cause: result.stderr })),
      ),
    );
  const isAncestor = Effect.fn("TeamleadDependencyInputs.isAncestor")(function* (
    cwd: string,
    ancestor: string,
    descendant: string,
  ) {
    const result = yield* git("checking ancestry", cwd, [
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ]);
    if (result.exitCode === 0 || result.exitCode === 1) return result.exitCode === 0;
    return yield* new TeamleadDependencyGitError({
      stage: "checking ancestry",
      cause: result.stderr,
    });
  });

  const repositoryOf = Effect.fnUntraced(function* (cwd: string) {
    const common = yield* gitOk("reading the repository", cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const real = yield* fs
      .realPath(common)
      .pipe(
        Effect.mapError(
          (cause) => new TeamleadDependencyGitError({ stage: "reading the repository", cause }),
        ),
      );
    return "local:" + real;
  });

  const hasCommit = Effect.fnUntraced(function* (cwd: string, sha: string) {
    const result = yield* git("resolving a pinned commit", cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${sha}^{commit}`,
    ]);
    return result.exitCode === 0 && result.stdout.trim() === sha;
  });
  const requireCommit = Effect.fnUntraced(function* (cwd: string, sha: string, taskId?: string) {
    if (!(yield* hasCommit(cwd, sha)))
      return yield* reject("missing-commit", taskId ? { taskId } : undefined);
  });

  const build = Effect.fn("TeamleadDependencyInputs.build")(function* (
    cwd: string,
    planBaseSha: TeamleadSha,
    results: ReadonlyArray<TeamleadResultRef>,
  ) {
    yield* requireCommit(cwd, planBaseSha);
    for (const d of results) yield* requireCommit(cwd, d.resultSha, d.taskId);
    // A result already inside another input is applied by that input. This lets a reviewed
    // resolution that merged two conflicting results stand in for both, in any order.
    const independent =
      results.length > 1
        ? new Set(
            (yield* gitOk("finding independent results", cwd, [
              "merge-base",
              "--independent",
              ...new Set(results.map((d) => d.resultSha)),
            ])).split("\n"),
          )
        : new Set(results.map((d) => d.resultSha));
    let candidate: string = planBaseSha;
    const steps: TeamleadDependencyStep[] = [];
    for (const d of results) {
      const step = (outcome: TeamleadDependencyStep["outcome"]) =>
        steps.push({ taskId: d.taskId, resultSha: d.resultSha, outcome });
      if (!independent.has(d.resultSha) || (yield* isAncestor(cwd, d.resultSha, candidate))) {
        step("contained");
        continue;
      }
      const mergeBase = yield* git("finding a merge base", cwd, [
        "merge-base",
        candidate,
        d.resultSha,
      ]);
      if (mergeBase.exitCode === 1) return yield* reject("unrelated-history", { taskId: d.taskId });
      if (mergeBase.exitCode !== 0)
        return yield* new TeamleadDependencyGitError({
          stage: "finding a merge base",
          cause: mergeBase.stderr,
        });
      if (yield* isAncestor(cwd, candidate, d.resultSha)) {
        candidate = d.resultSha;
        step("fast-forward");
        continue;
      }
      const merged = yield* git("merging a prerequisite", cwd, [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        "--name-only",
        "-z",
        candidate,
        d.resultSha,
      ]);
      const [tree, ...conflicted] = merged.stdout.split("\0").filter(Boolean);
      if (merged.exitCode === 1)
        return yield* reject("conflict", {
          taskId: d.taskId,
          files: conflicted
            .filter((file) => file.length <= 1024)
            .slice(0, TEAMLEAD_CONFLICT_MAX_FILES),
          fileCount: conflicted.length,
        });
      if (merged.exitCode !== 0 || !tree)
        return yield* new TeamleadDependencyGitError({
          stage: "merging a prerequisite",
          cause: merged.stderr,
        });
      // Dating the merge from its parents keeps the commit, and so its SHA, reproducible.
      const times = (yield* gitOk("reading commit dates", cwd, [
        "show",
        "-s",
        "--format=%ct",
        candidate,
        d.resultSha,
      ]))
        .split("\n")
        .map(Number);
      const date = `@${Math.max(...times)} +0000`;
      candidate = yield* gitOk(
        "writing the candidate",
        cwd,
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
      step("merged");
    }
    return { candidateSha: candidate as TeamleadSha, steps };
  });

  const prepare: TeamleadDependencyInputs["Service"]["prepare"] = Effect.fn(
    "TeamleadDependencyInputs.prepare",
  )(function* (input) {
    const { cwd, planBaseSha, results } = input;
    const repositoryId = yield* repositoryOf(cwd);
    const built = yield* build(cwd, planBaseSha, results);
    return {
      ...built,
      inputs: {
        results: [...results],
        planBaseSha,
        digest: yield* digestOf(repositoryId, input, planBaseSha, results),
      },
    };
  });

  const verify: TeamleadDependencyInputs["Service"]["verify"] = Effect.fn(
    "TeamleadDependencyInputs.verify",
  )(function* (input) {
    const { cwd, inputs, candidateSha, resultSha } = input;
    const repositoryId = yield* repositoryOf(cwd);
    const digest = yield* digestOf(repositoryId, input, inputs.planBaseSha, inputs.results);
    if (digest !== inputs.digest) return yield* reject("wrong-repository");
    // Recomputing restores a candidate that garbage collection removed before any worker used it.
    if (
      !(yield* hasCommit(cwd, candidateSha)) &&
      (yield* build(cwd, inputs.planBaseSha, inputs.results)).candidateSha !== candidateSha
    )
      return yield* reject("candidate-mismatch");
    if (resultSha === undefined) return;
    yield* requireCommit(cwd, resultSha);
    if (!(yield* isAncestor(cwd, candidateSha, resultSha)))
      return yield* reject("result-not-on-candidate");
  });

  return TeamleadDependencyInputs.of({ prepare, verify });
});

export const layer = Layer.effect(TeamleadDependencyInputs, make);
