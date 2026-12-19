// oxlint-disable effecttsgo/node-builtin-import -- a fresh review checkout has no dependencies, including Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const root = NodePath.dirname(import.meta.dirname);
const expected = process.argv[2];
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
const base = git(root, "rev-parse", "refs/remotes/origin/main");

function verify(cwd: string) {
  if (
    git(cwd, "rev-parse", "HEAD") !== expected ||
    git(cwd, "rev-parse", "origin/main") !== base ||
    git(cwd, "status", "--porcelain")
  ) {
    throw new Error(`Expected a clean checkout of ${expected} against origin/main at ${base}.`);
  }
}

verify(root);
// pnpm records its own executable in a separate first YAML document. The
// installed lock contains only the workspace document, even on a frozen install.
const lock = NodeFS.readFileSync(NodePath.join(root, "pnpm-lock.yaml"), "utf8")
  .split(/^---\r?\n/m)
  .at(-1);
const installation = git(root, "worktree", "list", "--porcelain", "-z")
  .split("\0\0")
  .filter((entry) => entry.split("\0").includes(`HEAD ${expected}`))
  .map((entry) => entry.slice("worktree ".length, entry.indexOf("\0")))
  .find((dir) => {
    const installed = NodePath.join(dir, "node_modules/.pnpm/lock.yaml");
    return NodeFS.existsSync(installed) && NodeFS.readFileSync(installed, "utf8") === lock;
  });
if (!installation)
  throw new Error(`No matching pnpm install at ${expected}. The check did not run.`);

const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-review-"));
try {
  const cwd = NodePath.join(scratch, "result");
  NodeFS.mkdirSync(cwd);
  // checkout-index needs no worktree registration. Git reads the original protected
  // index and refs through the gitfile, including in a linked review worktree.
  git(root, "checkout-index", "--all", `--prefix=${cwd}/`);
  NodeFS.writeFileSync(
    NodePath.join(cwd, ".git"),
    `gitdir: ${git(root, "rev-parse", "--absolute-git-dir")}\n`,
  );

  // Reviewers skip setup. Reuse only an installation at this exact result,
  // without its Vite, Vitest, Knip or check:changed caches.
  const manifests = git(root, "ls-files", "-z", "--", "package.json", "*/package.json", ":!.repos");
  for (const manifest of manifests.split("\0")) {
    if (!manifest) continue;
    const modules = NodePath.join(NodePath.dirname(manifest), "node_modules");
    const source = NodePath.join(installation, modules);
    if (!NodeFS.existsSync(source)) continue;
    const dest = NodePath.join(cwd, modules);
    NodeFS.mkdirSync(dest);
    for (const name of NodeFS.readdirSync(source)) {
      if (name === ".pnpm") {
        NodeFS.symlinkSync(NodePath.join(source, name), NodePath.join(dest, name));
      } else if (!name.startsWith(".") || name === ".bin") {
        // Keep pnpm's relative workspace links pointing into this copy.
        NodeFS.cpSync(NodePath.join(source, name), NodePath.join(dest, name), {
          recursive: true,
          verbatimSymlinks: true,
        });
      }
    }
  }
  verify(cwd);
  process.stdout.write(`Checking ${expected} against origin/main at ${base} in ${cwd}\n`);
  const check = NodeChildProcess.spawnSync("vp", ["run", "check:changed", "origin/main"], {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    stdio: "inherit",
  });
  if (check.error) throw check.error;
  process.stdout.write(`vp run check:changed origin/main exited ${check.status ?? check.signal}\n`);
  verify(cwd);
  verify(root);
  process.exitCode = check.status ?? 1;
} finally {
  NodeFS.rmSync(scratch, { recursive: true, force: true });
}
