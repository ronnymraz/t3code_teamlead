import type { OrchestrationV2Run } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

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

/**
 * Why a checkout does not hold exactly `commitSha` at HEAD, in its index and in every tracked
 * file, or undefined when it does. Untracked files, such as setup output, are allowed.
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
  return undefined;
});
