import { T3_PROJECT_FILE_NAMES } from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";

export const readGitProjectFile = Effect.fn("readGitProjectFile")(function* <E>(
  ref: string,
  git: (args: readonly string[]) => Effect.Effect<
    {
      readonly exitCode: number;
      readonly stdout: string;
      readonly stdoutTruncated: boolean;
    },
    E
  >,
) {
  // Select from one tree, then read by object ID so a moving branch cannot change the winner.
  const tree = yield* git(["ls-tree", "-z", "--full-tree", ref, "--", ...T3_PROJECT_FILE_NAMES]);
  if (tree.exitCode !== 0 || tree.stdoutTruncated) return null;
  const entries = tree.stdout.split("\0");
  // Keep precedence in sync with T3ProjectFileLoader and the client's projectConfig atom.
  for (const fileName of T3_PROJECT_FILE_NAMES) {
    const entry = entries.find((line) => line.endsWith(`\t${fileName}`));
    if (!entry) continue;
    const objectId = /^\d+ blob ([a-f0-9]+)\t/.exec(entry)?.[1];
    if (!objectId) return null;
    const result = yield* git(["cat-file", "blob", objectId]);
    if (result.exitCode !== 0 || result.stdoutTruncated) return null;
    const file = parseT3ProjectFile(result.stdout);
    if (file === null) {
      yield* Effect.logWarning(`${fileName} is invalid. Using worktree defaults.`, { ref });
      return null;
    }
    return { ...file, fileName };
  }
  return null;
});
