import type { GitCommandError, OrchestrationV2Run } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "../vcs/VcsProcess.ts";

/**
 * The commit a TeamLead worker or reviewer checkout must hold when its provider starts: the pinned
 * base of its first run, until that run has started. Later content is the run's own work.
 */
export const pinnedStart = (
  run: Pick<OrchestrationV2Run, "ordinal" | "startedAt" | "workspacePreparation">,
) => {
  const preparation = run.workspacePreparation;
  return run.ordinal === 1 &&
    run.startedAt == null &&
    preparation?.type === "worktree" &&
    preparation.verifyBaseCommit === true
    ? preparation.baseRef
    : undefined;
};

/** TeamLead refused a pinned start before its provider got the prompt. */
export class TeamleadStartRefusedError extends Schema.TaggedError<TeamleadStartRefusedError>()(
  "TeamleadStartRefusedError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** What a checkout must show: a pinned start on its branch, or clean evidence of a result. */
export interface CheckoutExpectation {
  readonly sha: string;
  /** The branch HEAD must name. */
  readonly branch?: string;
  /** Setup output in a start's checkout is allowed. */
  readonly untracked: "allowed" | "refused";
}

export type CheckoutMismatch =
  | { readonly _tag: "head"; readonly head: string | undefined }
  | { readonly _tag: "branch"; readonly branch: string | undefined }
  | { readonly _tag: "tracked" }
  | { readonly _tag: "untracked" }
  | { readonly _tag: "hidden"; readonly count: number; readonly first: string };

/**
 * How a checkout differs from what TeamLead expects, or undefined when it matches: HEAD, the
 * branch, every tracked file in the index and the worktree, untracked files, and entries a sparse
 * checkout, skip-worktree or assume-unchanged hides from Git status. Both Git reads use stored
 * objects and no fsmonitor. Nothing in the checkout is changed.
 */
export const checkoutMismatch = Effect.fn("TeamleadCheckout.checkoutMismatch")(
  function* (
    git: GitVcsDriver.GitVcsDriver["Service"],
    cwd: string,
    expected: CheckoutExpectation,
  ): Effect.fn.Return<CheckoutMismatch | undefined, GitCommandError> {
    const status = yield* git.execute({
      operation: "TeamleadCheckout.verify",
      cwd,
      args: [
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        expected.untracked === "allowed" ? "--untracked-files=no" : "--untracked-files=normal",
        "--ignore-submodules=none",
      ],
      maxOutputBytes: 8192,
    });
    const lines = status.stdout.trimEnd().split("\n");
    const field = (name: string) =>
      lines.find((line) => line.startsWith(`# branch.${name} `))?.slice(name.length + 10);
    const head = field("oid");
    if (head !== expected.sha.toLowerCase()) return { _tag: "head", head };
    const branch = field("head");
    if (
      expected.branch !== undefined &&
      (branch !== expected.branch || expected.branch === "(detached)")
    )
      return { _tag: "branch", branch };
    const changes = lines.filter((line) => !line.startsWith("# "));
    if (status.stdoutTruncated || changes.some((line) => !line.startsWith("? ")))
      return { _tag: "tracked" };
    if (changes.length) return { _tag: "untracked" };
    // Git status skips files a sparse checkout leaves out or marked skip-worktree or
    // assume-unchanged, so they could be missing or changed. Every entry is read line by line.
    let count = 0;
    let first = "";
    yield* git.execute({
      operation: "TeamleadCheckout.verify",
      cwd,
      args: [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "-c", "core.quotePath=false", "ls-files", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const tag = line[0];
            if (line[1] !== " " || tag === undefined || !(tag === "S" || /[a-z]/u.test(tag)))
              return;
            if (count++ === 0) first = line.slice(2);
          }),
      },
    });
    return count > 0 ? { _tag: "hidden", count, first } : undefined;
  },
  Effect.provideService(GitVcsDriver.ObjectsAsStored, true),
);

/** A mismatch in a pinned start's checkout, as its failed run shows it. */
export const startMismatchMessage = (mismatch: CheckoutMismatch, sha: string, branch: string) => {
  switch (mismatch._tag) {
    case "head":
      return `The checkout's HEAD ${mismatch.head ?? "unknown"} is not its pinned commit ${sha}.`;
    case "branch":
      return `The checkout is on ${mismatch.branch === undefined || mismatch.branch === "(detached)" ? "a detached HEAD" : `branch ${mismatch.branch}`}, not its branch ${branch}.`;
    case "tracked":
    case "untracked":
      return `A tracked file in the checkout differs from its pinned commit ${sha}.`;
    case "hidden":
      return `The checkout hides ${mismatch.count === 1 ? "a tracked file" : `${mismatch.count} tracked files`} from Git status, such as ${mismatch.first}, with a sparse checkout, skip-worktree or assume-unchanged. TeamLead starts work only in a full checkout and changes nothing in it.`;
  }
};
