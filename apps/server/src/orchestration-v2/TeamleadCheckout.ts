import type { OrchestrationV2Run } from "@t3tools/contracts";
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

/** A pinned checkout changed before its provider got the prompt. */
export class TeamleadCheckoutChangedError extends Schema.TaggedError<TeamleadCheckoutChangedError>()(
  "TeamleadCheckoutChangedError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Why a checkout does not hold exactly `commitSha` at HEAD, in its index and in every tracked
 * file, or undefined when it does. Untracked files, such as setup output, are allowed. Nothing in
 * the checkout is changed.
 */
export const checkoutMismatch = Effect.fn("TeamleadCheckout.checkoutMismatch")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  commitSha: string,
) {
  const expected = commitSha.toLowerCase();
  const status = yield* git
    .execute({
      operation: "TeamleadCheckout.verify",
      cwd,
      args: [
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=no",
        "--ignore-submodules=none",
      ],
      maxOutputBytes: 8192,
    })
    .pipe(Effect.provideService(GitVcsDriver.ObjectsAsStored, true));
  const lines = status.stdout.trimEnd().split("\n");
  const head = lines.find((line) => line.startsWith("# branch.oid "))?.slice(13);
  if (head !== expected)
    return `The checkout's HEAD ${head ?? "unknown"} is not its pinned commit ${expected}.`;
  if (status.stdoutTruncated || lines.some((line) => !line.startsWith("# ")))
    return `A tracked file in the checkout differs from its pinned commit ${expected}.`;
  // Git status skips files a sparse checkout leaves out or marked skip-worktree or
  // assume-unchanged, so they could be missing or changed. Every entry is read line by line.
  let hidden = 0;
  let first: string | undefined;
  yield* git.execute({
    operation: "TeamleadCheckout.verify",
    cwd,
    args: ["-c", "core.quotePath=false", "ls-files", "-v"],
    maxOutputBytes: 64 * 1024,
    appendTruncationMarker: true,
    keepLineCallbacksAfterTruncation: true,
    progress: {
      onStdoutLine: (line) =>
        Effect.sync(() => {
          const tag = line[0];
          if (line[1] !== " " || tag === undefined || !(tag === "S" || /[a-z]/u.test(tag))) return;
          hidden++;
          first ??= line.slice(2);
        }),
    },
  });
  if (hidden > 0)
    return `The checkout hides ${hidden === 1 ? "a tracked file" : `${hidden} tracked files`} from Git status, such as ${first}, with a sparse checkout, skip-worktree or assume-unchanged. TeamLead starts work only in a full checkout and changes nothing in it.`;
  return undefined;
});
