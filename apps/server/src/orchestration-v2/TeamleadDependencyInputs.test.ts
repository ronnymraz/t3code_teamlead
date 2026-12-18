import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  TeamleadAttemptId,
  TeamleadTaskId,
  ThreadId,
  type TeamleadResultRef,
  type TeamleadSha,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TeamleadDependencyInputs from "./TeamleadDependencyInputs.ts";

const testLayer = TeamleadDependencyInputs.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-teamlead-deps-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const gitWith = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, stdin?: string) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "TeamleadDependencyInputs.test",
      cwd,
      args,
      allowNonZeroExit: true,
      env: {
        GIT_AUTHOR_DATE: "@1700000000 +0000",
        GIT_COMMITTER_DATE: "@1700000000 +0000",
        ...env,
      },
      ...(stdin !== undefined && { stdin }),
    });
    return { exitCode: result.exitCode, out: result.stdout.trim() };
  });
const git = (cwd: string, ...args: string[]) => gitWith(cwd, args);
const sha = (cwd: string, rev: string) =>
  git(cwd, "rev-parse", rev).pipe(Effect.map((r) => r.out as TeamleadSha));

const repository = Effect.fn(function* (objectFormat: "sha1" | "sha256") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-teamlead-deps-" }),
  );
  yield* git(cwd, "init", "-q", "-b", "main", `--object-format=${objectFormat}`);
  yield* git(cwd, "config", "user.email", "test@test.invalid");
  yield* git(cwd, "config", "user.name", "Test");
  const commit = Effect.fn(function* (from: string, branch: string, file: string, body: string) {
    yield* git(cwd, "checkout", "-q", "-B", branch, from);
    yield* fs.writeFileString(path.join(cwd, file), body);
    yield* git(cwd, "add", file);
    yield* git(cwd, "commit", "-q", "-m", `${branch}: ${file}`);
    return yield* sha(cwd, "HEAD");
  });
  yield* fs.writeFileString(path.join(cwd, "base.txt"), "base\n");
  yield* git(cwd, "add", "base.txt");
  yield* git(cwd, "commit", "-q", "-m", "base");
  const base = yield* sha(cwd, "HEAD");
  const refs = git(cwd, "for-each-ref", "--format=%(refname) %(objectname)").pipe(
    Effect.map((r) => r.out),
  );
  // Commits many files in one tree without writing them to the checkout.
  const bulkCommit = Effect.fn(function* (from: string, body: string, paths: string[]) {
    const index = { GIT_INDEX_FILE: path.join(cwd, ".git", "bulk-index") };
    const blob = (yield* gitWith(cwd, ["hash-object", "-w", "--stdin"], {}, body)).out;
    yield* gitWith(cwd, ["read-tree", from], index);
    yield* gitWith(
      cwd,
      ["update-index", "--index-info"],
      index,
      paths.map((file) => `100644 ${blob}\t${file}\n`).join(""),
    );
    const tree = (yield* gitWith(cwd, ["write-tree"], index)).out;
    yield* fs.remove(index.GIT_INDEX_FILE);
    return (yield* git(cwd, "commit-tree", "-p", from, "-m", body, tree)).out as TeamleadSha;
  });
  return { cwd, base, commit, bulkCommit, refs, fs, path };
});
const fixture = repository("sha1");

const ref = (taskId: string, resultSha: TeamleadSha, attempt = "1"): TeamleadResultRef => ({
  planVersion: 1,
  taskId: TeamleadTaskId.make(taskId),
  attemptId: TeamleadAttemptId.make(`${taskId}-${attempt}`),
  resultSha,
});
const binding = (cwd: string, taskId = "dependent") => ({
  cwd,
  scope: { environmentId: EnvironmentId.make("env"), leadThreadId: ThreadId.make("lead") },
  taskId: TeamleadTaskId.make(taskId),
});
const service = TeamleadDependencyInputs.TeamleadDependencyInputs;
const prepare = (cwd: string, planBaseSha: TeamleadSha, results: TeamleadResultRef[]) =>
  Effect.flatMap(service, (inputs) => inputs.prepare({ ...binding(cwd), planBaseSha, results }));
const rejection = <A, R>(
  effect: Effect.Effect<
    A,
    | TeamleadDependencyInputs.TeamleadDependencyInputRejected
    | TeamleadDependencyInputs.TeamleadDependencyGitError,
    R
  >,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((e) => (e._tag === "TeamleadDependencyInputRejected" ? e.reason : e._tag)),
  );

it.effect.each(["sha1", "sha256"] as const)(
  "builds one starting commit with both accepted prerequisites the original base lacks, writing no refs (%s)",
  (objectFormat) =>
    Effect.gen(function* () {
      const { cwd, base, commit, refs } = yield* repository(objectFormat);
      const a = yield* commit(base, "task-a", "a.txt", "a\n");
      const b = yield* commit(base, "task-b", "b.txt", "b\n");
      yield* git(cwd, "checkout", "-q", "main");

      const before = yield* refs;
      const prepared = yield* prepare(cwd, base, [ref("a", a), ref("b", b)]);
      assert.deepEqual(
        prepared.steps.map((s) => s.outcome),
        ["fast-forward", "merged"],
      );
      const tree = yield* git(cwd, "ls-tree", "--name-only", prepared.candidateSha);
      assert.deepEqual(tree.out.split("\n"), ["a.txt", "b.txt", "base.txt"]);
      const parents = yield* git(cwd, "rev-list", "--parents", "-n1", prepared.candidateSha);
      assert.deepEqual(parents.out.split(" ").slice(1), [a, b]);
      assert.equal(yield* refs, before);
      assert.equal((yield* git(cwd, "status", "--porcelain")).out, "");

      // A restart after garbage collection reproduces the same starting commit.
      yield* git(cwd, "reflog", "expire", "--expire=now", "--all");
      yield* git(cwd, "gc", "-q", "--prune=now");
      assert.notEqual((yield* git(cwd, "cat-file", "-e", prepared.candidateSha)).exitCode, 0);
      const inputs = yield* service;
      yield* inputs.verify({ ...binding(cwd), ...prepared });
      assert.equal((yield* git(cwd, "cat-file", "-e", prepared.candidateSha)).exitCode, 0);
      assert.deepEqual(yield* prepare(cwd, base, [ref("a", a), ref("b", b)]), prepared);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect(
  "skips contained results, uses a reviewed resolution for a conflict and holds on conflicts",
  () =>
    Effect.gen(function* () {
      const { cwd, base, commit, refs, fs, path } = yield* fixture;
      const a = yield* commit(base, "task-a", "a.txt", "a\n");
      const c = yield* commit(a, "task-c", "c.txt", "c\n");
      const prepared = yield* prepare(cwd, base, [ref("a", a), ref("same-as-a", a), ref("c", c)]);
      assert.deepEqual(
        prepared.steps.map((s) => s.outcome),
        ["contained", "contained", "fast-forward"],
      );
      assert.equal(prepared.candidateSha, c);

      const left = yield* commit(base, "left", "base.txt", "left\n");
      const right = yield* commit(base, "right", "base.txt", "right\n");
      yield* git(cwd, "checkout", "-q", "main");
      const before = yield* refs;
      const conflict = yield* prepare(cwd, base, [ref("left", left), ref("right", right)]).pipe(
        Effect.flip,
      );
      assert.deepInclude(conflict, {
        reason: "conflict",
        taskId: "right",
        files: ["base.txt"],
        fileCount: 1,
      });
      assert.equal(yield* refs, before);

      // A resolution task starts from one side and merges the other.
      yield* git(cwd, "checkout", "-q", "-B", "resolve", left);
      yield* git(cwd, "merge", "-q", "--no-edit", right);
      yield* fs.writeFileString(path.join(cwd, "base.txt"), "both\n");
      yield* git(cwd, "commit", "-qam", "resolve");
      const resolved = yield* sha(cwd, "HEAD");
      const resolution = yield* prepare(cwd, base, [
        ref("left", left),
        ref("right", right),
        ref("resolve", resolved),
      ]);
      assert.equal(resolution.candidateSha, resolved);
      assert.deepEqual(
        resolution.steps.map((s) => s.outcome),
        ["contained", "contained", "fast-forward"],
      );

      yield* git(cwd, "checkout", "-q", "--orphan", "island");
      yield* fs.writeFileString(path.join(cwd, "island.txt"), "x\n");
      yield* git(cwd, "add", "island.txt");
      yield* git(cwd, "commit", "-q", "-m", "island");
      const island = yield* sha(cwd, "HEAD");
      assert.deepEqual(
        {
          unrelated: yield* rejection(prepare(cwd, base, [ref("i", island)])),
          missingCommit: yield* rejection(
            prepare(cwd, base, [ref("o", "f".repeat(40) as TeamleadSha)]),
          ),
        },
        { unrelated: "unrelated-history", missingCommit: "missing-commit" },
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("verifies the binding, the starting commit and that a result contains it", () =>
  Effect.gen(function* () {
    const { cwd, base, commit, fs, path } = yield* fixture;
    const a = yield* commit(base, "task-a", "a.txt", "a\n");
    const b = yield* commit(base, "task-b", "b.txt", "b\n");
    const prepared = yield* prepare(cwd, base, [ref("a", a), ref("b", b)]);
    const result = yield* commit(prepared.candidateSha, "worker", "work.txt", "work\n");
    const outside = yield* commit(a, "outside", "x.txt", "x\n");
    const other = yield* fixture;
    const inputs = yield* service;
    const verify = (overrides: Partial<Parameters<typeof inputs.verify>[0]> = {}) =>
      inputs.verify({ ...binding(cwd), ...prepared, resultSha: result, ...overrides });

    yield* verify();
    yield* verify({ resultSha: undefined });
    assert.deepEqual(
      {
        otherTask: yield* rejection(verify(binding(cwd, "other"))),
        otherRepository: yield* rejection(verify({ cwd: other.cwd })),
        tampered: yield* rejection(verify({ candidateSha: "e".repeat(40) as TeamleadSha })),
        substituted: yield* rejection(verify({ candidateSha: a, resultSha: a })),
        offCandidate: yield* rejection(verify({ resultSha: outside })),
      },
      {
        otherTask: "wrong-repository",
        otherRepository: "wrong-repository",
        tampered: "candidate-mismatch",
        substituted: "candidate-mismatch",
        offCandidate: "result-not-on-candidate",
      },
    );

    // Git keeps an existing object when it writes the same id again, so a damaged starting
    // commit stays damaged however often it is rebuilt.
    const object = (id: string) => path.join(cwd, ".git", "objects", id.slice(0, 2), id.slice(2));
    yield* fs.remove(object(prepared.candidateSha));
    yield* fs.copyFile(object(a), object(prepared.candidateSha));
    assert.equal(yield* rejection(verify({ resultSha: undefined })), "candidate-mismatch");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("merges without the project's Git config, attributes, merge drivers or checkout", () =>
  Effect.gen(function* () {
    const { cwd, base, commit, fs, path } = yield* fixture;
    const a = yield* commit(base, "task-a", "a.txt", "a\n");
    const b = yield* commit(base, "task-b", "b.txt", "b\n");
    const left = yield* commit(base, "left", "base.txt", "left\n");
    const right = yield* commit(base, "right", "base.txt", "right\n");
    yield* git(cwd, "checkout", "-q", "main");
    const clean = yield* prepare(cwd, base, [ref("a", a), ref("b", b)]);

    // Uncommitted attributes, info attributes and local config that could resolve a conflict,
    // run a driver in the checkout or change the commit encoding.
    const marker = path.join(cwd, "driver-ran");
    yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "* merge=union\n");
    yield* fs.writeFileString(path.join(cwd, ".git", "info", "attributes"), "* merge=mark\n");
    yield* git(cwd, "config", "merge.mark.driver", `touch '${marker}'; exit 0`);
    yield* git(cwd, "config", "i18n.commitEncoding", "ISO-8859-1");
    yield* git(cwd, "config", "merge.renames", "false");

    assert.deepEqual(yield* prepare(cwd, base, [ref("a", a), ref("b", b)]), clean);
    assert.deepInclude(
      yield* prepare(cwd, base, [ref("left", left), ref("right", right)]).pipe(Effect.flip),
      { reason: "conflict", files: ["base.txt"], fileCount: 1 },
    );
    assert.isFalse(yield* fs.exists(marker));
    assert.equal((yield* git(cwd, "status", "--porcelain")).out, "?? .gitattributes");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("bounds the conflicting files it reports and counts every one", () =>
  Effect.gen(function* () {
    const { cwd, base, bulkCommit } = yield* fixture;
    const paths = (count: number) =>
      Array.from(
        { length: count },
        (_, i) => `${"d".repeat(100)}/${String(i).padStart(5, "0")}${"f".repeat(110)}.txt`,
      );
    for (const count of [25, 5_000]) {
      const left = yield* bulkCommit(base, `left ${count}\n`, paths(count));
      const right = yield* bulkCommit(base, `right ${count}\n`, paths(count));
      const conflict = yield* prepare(cwd, base, [ref("left", left), ref("right", right)]).pipe(
        Effect.flip,
      );
      assert.deepInclude(conflict, {
        reason: "conflict",
        files: paths(count).slice(0, 20),
        fileCount: count,
      });
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect(
  "reports incomplete history in a shallow clone and prepares once the history is fetched",
  () =>
    Effect.gen(function* () {
      const { cwd, base, commit, fs, path } = yield* fixture;
      const a = yield* commit(base, "task-a", "a.txt", "a\n");
      const b = yield* commit(base, "task-b", "b.txt", "b\n");
      yield* git(cwd, "checkout", "-q", "main");
      const full = yield* prepare(cwd, base, [ref("a", a), ref("b", b)]);

      const clone = path.join(
        yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-teamlead-shallow-" })),
        "clone",
      );
      yield* git(cwd, "clone", "-q", "--depth", "1", "--no-local", `file://${cwd}`, clone);
      yield* git(clone, "fetch", "-q", "--depth", "1", "origin", "task-a", "task-b");
      assert.equal((yield* git(clone, "cat-file", "-t", b)).out, "commit");
      assert.deepInclude(
        yield* prepare(clone, base, [ref("a", a), ref("b", b)]).pipe(Effect.flip),
        { reason: "incomplete-history", taskId: "a" },
      );

      yield* git(clone, "fetch", "-q", "--unshallow", "origin");
      assert.equal(
        (yield* prepare(clone, base, [ref("a", a), ref("b", b)])).candidateSha,
        full.candidateSha,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
