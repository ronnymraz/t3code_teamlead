import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  TeamleadAttemptId,
  TeamleadSession,
  TeamleadTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  beginBackup,
  verifyBackupCommit,
  reconcileBackup,
  reviewedBackupPresent,
  type BackupInput,
  BackupRecord,
  planBackupWrite,
} from "./TeamleadBranchBackup.ts";

const layer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-teamlead-backup-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const scope = { environmentId: EnvironmentId.make("here"), leadThreadId: ThreadId.make("lead") };
const projectId = ProjectId.make("project");
const attempt = {
  taskId: TeamleadTaskId.make("task"),
  attemptId: TeamleadAttemptId.make("worker-1"),
  planVersion: 1,
};
const childThreadId = ThreadId.make("worker");
const branch = "t3/worker-1";
const ref = "refs/heads/" + branch;

const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(BackupRecord));
const decodeSession = Schema.decodeSync(TeamleadSession);

function fixture(
  baseSha = "a".repeat(40),
  sha = "b".repeat(40),
  worktree = "/worker",
  repositoryId = "github.com/acme/app",
  commonDir = "/lead/.git",
) {
  const destination = { scope, projectId, repositoryId };
  const assignment = {
    ...destination,
    attempt,
    childThreadId,
    worktree,
    commonDir,
    branch,
    baseSha,
    baseBranch: "main",
  };
  const session = decodeSession({
    scope,
    revision: 3,
    planVersion: 1,
    startApproval: { planVersion: 1, confirmedBaseSha: baseSha },
    tasks: [
      {
        taskId: attempt.taskId,
        currentAttempt: {
          ...attempt,
          baseSha,
          actualBaseSha: baseSha,
          delegationId: "worker",
          child: { environmentId: scope.environmentId, threadId: childThreadId },
          childRunId: "run",
          providerInstanceId: "codex",
          model: "model",
          status: "running",
          workState: "working",
          hasPendingChildRuns: true,
          pendingApproval: null,
          questions: [],
        },
        acceptedResult: null,
        review: null,
        landingCheck: null,
        landingAuthorization: null,
      },
    ],
  });
  return {
    session,
    spec: { taskId: attempt.taskId, worker: { role: "implementation" } },
    paused: false,
    grant: { ...destination, enabled: true, commandId: CommandId.make("backup-grant") },
    record: { assignment, confirmedSha: null, pending: null },
    checkout: {
      projectId,
      worktree,
      commonDir,
      clean: true,
      branch,
      baseBranch: "main",
      isolated: true,
      exclusive: true,
      sha,
      fetch: [repositoryId],
      push: [{ id: repositoryId, url: "https://" + repositoryId }],
    },
    remote: { repositoryId, ref, tip: null, defaultBranch: "main", protected: false },
    checkedSha: sha,
    fastForward: { from: baseSha, to: sha },
  } satisfies BackupInput;
}

it("requires a distinct current backup grant, a live implementation attempt and a fresh write claim", () => {
  const input = fixture();
  const { grant, session } = input;
  const { grant: _, ...legacy } = input;
  assert.equal(reconcileBackup(legacy, "settled").state, "disabled");
  const task = session.tasks[0]!;
  const worker = task.currentAttempt!;
  const ready = reconcileBackup(input, "settled");
  assert.equal(ready.state, "ready");
  const claimed = { ...input, record: ready.record };
  assert.isDefined(beginBackup(claimed));
  const waiting = {
    ...session,
    tasks: [{ ...task, currentAttempt: { ...worker, status: "waiting" as const } }],
  };
  assert.isDefined(beginBackup({ ...claimed, session: waiting }));
  const refreshed = reconcileBackup(
    { ...claimed, session: { ...session, revision: 4 } },
    "settled",
  );
  assert.equal(refreshed.state, "ready");
  assert.equal(refreshed.record.pending?.revision, 4);
  for (const changed of [
    { ...claimed, grant: { ...grant, enabled: false } },
    { ...claimed, grant: { ...grant, commandId: CommandId.make("replacement") } },
    { ...claimed, grant: { ...grant, projectId: ProjectId.make("other") } },
    { ...claimed, grant: { ...grant, scope: { ...scope, leadThreadId: ThreadId.make("other") } } },
    { ...claimed, session: { ...session, revision: 4 } },
    { ...claimed, session: { ...session, halted: true } },
    { ...claimed, spec: { ...input.spec, worker: { role: "review" } } },
    { ...claimed, paused: true },
    { ...claimed, checkedSha: null },
    { ...claimed, fastForward: null },
    { ...claimed, remote: { ...input.remote, tip: input.fastForward.from } },
    { ...claimed, checkout: { ...input.checkout, sha: "c".repeat(40) } },
  ] satisfies BackupInput[])
    assert.isUndefined(beginBackup(changed));
  for (const change of [
    { control: "user" },
    { attemptId: TeamleadAttemptId.make("replacement") },
    { status: "cancelled" },
    { status: "interrupted" },
  ] as const)
    assert.isUndefined(
      beginBackup({
        ...claimed,
        session: { ...session, tasks: [{ ...task, currentAttempt: { ...worker, ...change } }] },
      }),
    );
});

it("backs up a correction only from its confirmed checkout base", () => {
  const input = fixture();
  const task = input.session.tasks[0]!;
  const actualBaseSha = "c".repeat(40);
  const session = decodeSession({
    ...input.session,
    tasks: [
      {
        ...task,
        currentAttempt: {
          ...task.currentAttempt!,
          actualBaseSha,
          correction: {
            from: { ...attempt, attemptId: "rejected" },
            resultSha: actualBaseSha,
            branch: "t3/rejected",
            by: "lead",
          },
        },
      },
    ],
  });
  const correction = {
    ...input,
    session,
    fastForward: { from: actualBaseSha, to: input.checkout.sha },
  };
  assert.equal(reconcileBackup(correction, "settled").state, "paused");
  const assignment = { ...input.record.assignment, baseSha: actualBaseSha };
  const assigned = { ...correction, record: { ...input.record, assignment } };
  const ready = reconcileBackup(assigned, "settled");
  assert.equal(ready.state, "ready");
  assert.isDefined(planBackupWrite({ ...assigned, record: ready.record }));
});

it("never adopts a pre-existing branch, alternate origin, unsafe ref or unverified update", () => {
  const input = fixture();
  const { record, remote, checkout } = input;
  const blocked = (value: BackupInput) => {
    const result = reconcileBackup(value, "settled");
    if (result.state !== "blocked") assert.fail("Expected a blocked backup, got " + result.state);
    return result.reason;
  };
  assert.equal(blocked({ ...input, remote: { ...remote, tip: checkout.sha } }), "tip-changed");
  assert.equal(blocked({ ...input, remote: { ...remote, protected: true } }), "protected");
  for (const change of [
    { tip: checkout.sha },
    { tip: record.assignment.baseSha },
    { protected: true },
    { defaultBranch: branch },
    { ref: "refs/tags/v1" },
    { repositoryId: "github.com/other/app" },
  ])
    blocked({ ...input, remote: { ...remote, ...change } });
  for (const change of [
    { branch: "other" },
    { isolated: false },
    { exclusive: false },
    { worktree: "/other" },
    { commonDir: "/unrelated/.git" },
    { push: [{ id: "github.com/other/app", url: "https://github.com/other/app" }] },
    { fetch: [] },
    { push: [...checkout.push, ...checkout.push] },
  ])
    blocked({ ...input, checkout: { ...checkout, ...change } });
  for (const name of [
    "main",
    "master",
    "HEAD",
    "refs/tags/v1",
    "-d",
    "x:y",
    "+x:refs/heads/main",
    "a..b",
    "topic.lock",
    "feature/*",
    "shared",
  ]) {
    const baseBranch = "shared";
    blocked({
      ...input,
      record: { ...record, assignment: { ...record.assignment, branch: name, baseBranch } },
      checkout: { ...checkout, branch: name, baseBranch },
      remote: { ...remote, ref: "refs/heads/" + name },
    });
  }
  blocked({ ...input, fastForward: null });
  blocked({ ...input, record: { ...record, confirmedSha: checkout.sha } });
  blocked({
    ...input,
    record: { ...record, confirmedSha: "c".repeat(40) },
    remote: { ...remote, tip: "c".repeat(40) },
  });
  const prepared = reconcileBackup(input, "settled").record;
  blocked({ ...input, record: prepared, remote: { ...remote, tip: checkout.sha } });
});

it("retains an uncertain write until the writer stops and a fresh read permits retry", () => {
  const input = fixture();
  const prepared = reconcileBackup(input, "settled").record;
  const started = beginBackup({ ...input, record: prepared })!;
  const outstanding = { ...input, record: started };
  assert.deepEqual(decodeRecord(JSON.stringify(started)), started);
  assert.throws(() =>
    decodeRecord(
      JSON.stringify({ ...started, pending: { ...started.pending, ref: "refs/tags/v1" } }),
    ),
  );
  assert.isUndefined(
    planBackupWrite({ ...input, record: prepared, checkout: { ...input.checkout, push: [] } }),
  );
  for (const remote of [
    { ...input.remote, tip: input.checkout.sha, ref: "refs/heads/other" },
    { ...input.remote, tip: input.checkout.sha, repositoryId: "github.com/other/repo" },
  ]) {
    const refused = reconcileBackup({ ...outstanding, paused: true, remote }, "settled");
    assert.equal(refused.state, "blocked");
    assert.isNull(refused.record.confirmedSha);
    assert.deepEqual(refused.record.pending, started.pending);
  }
  assert.isUndefined(beginBackup(outstanding));
  assert.equal(reconcileBackup(outstanding, "active").state, "pending");
  for (const remote of ["offline", "error"] as const) {
    const lost = reconcileBackup({ ...outstanding, remote }, "settled");
    assert.equal(lost.state, remote);
    assert.deepEqual(lost.record, started);
  }
  const retry = reconcileBackup(outstanding, "settled");
  assert.equal(retry.state, "error");
  assert.isNull(retry.record.pending);
  assert.equal(reconcileBackup({ ...input, record: retry.record }, "settled").state, "ready");
  assert.equal(
    reconcileBackup({ ...outstanding, remote: { ...input.remote, tip: "c".repeat(40) } }, "settled")
      .state,
    "blocked",
  );
});

it.live(
  "backs up incremental commits to a disposable bare origin and verifies one reviewed delivery without another write",
  () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "teamlead-backup-" }),
      );
      const origin = path.join(root, "origin.git");
      const cwd = path.join(root, "worker");
      const execute = (dir: string, ...args: string[]) =>
        git.execute({
          operation: "TeamleadBranchBackup.test",
          cwd: dir,
          allowNonZeroExit: true,
          args: dir === origin ? ["--git-dir=" + origin, ...args] : args,
          env: {
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_ALLOW_PROTOCOL: "file",
            // The fixture must observe the replacement before checking that backup ignores it.
            GIT_NO_REPLACE_OBJECTS: undefined,
          },
        });
      const run = Effect.fn("BackupTest.git")(function* (dir: string, ...args: string[]) {
        const result = yield* execute(dir, ...args);
        assert.equal(result.exitCode, 0, result.stderr);
        return result.stdout.trim();
      });
      yield* run(root, "init", "-q", "-b", "main");
      yield* run(root, "config", "user.email", "test@test.invalid");
      yield* run(root, "config", "user.name", "Test");
      yield* run(root, "commit", "--allow-empty", "-qm", "base");
      const base = yield* run(root, "rev-parse", "HEAD");
      yield* run(root, "clone", "--bare", "-q", root, origin);
      yield* run(root, "remote", "add", "origin", origin);
      yield* run(root, "config", "push.followTags", "true");
      yield* run(root, "tag", "-a", "local-only", "-m", "local");
      yield* run(root, "worktree", "add", "-q", "-b", branch, cwd);
      const repositoryId = "file:" + origin;
      const commonDir = yield* run(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const spec = fixture(base, base, cwd, repositoryId, commonDir);
      let record: BackupRecord = spec.record;
      const read = Effect.fn("BackupTest.read")(function* () {
        const sha = yield* run(cwd, "rev-parse", "HEAD^{commit}");
        const from = record.confirmedSha ?? base;
        const proof = yield* verifyBackupCommit(git, cwd, from, sha);
        const current = yield* run(cwd, "ls-remote", "origin", ref);
        const tip = current ? current.split("\t")[0]! : null;
        const url = yield* run(cwd, "remote", "get-url", "--push", "--all", "origin");
        const checkout = {
          ...spec.checkout,
          commonDir: yield* run(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
          clean: !(yield* run(cwd, "status", "--porcelain")),
          sha,
          branch: yield* run(cwd, "branch", "--show-current"),
          fetch: ["file:" + (yield* run(cwd, "remote", "get-url", "--all", "origin"))],
          push: [{ id: "file:" + url, url }],
        };
        return {
          ...spec,
          checkout,
          record,
          remote: { ...spec.remote, tip },
          ...proof,
        };
      });
      assert.equal(reconcileBackup(yield* read(), "settled").state, "idle");
      const file = path.join(cwd, "work.txt");
      for (const body of ["first", "second"]) {
        yield* fs.writeFileString(file, body);
        yield* run(cwd, "add", "work.txt");
        yield* run(cwd, "commit", "-qm", body);
        yield* fs.writeFileString(file, "uncommitted");
        const ready = reconcileBackup(yield* read(), "settled");
        assert.equal(ready.state, "ready");
        record = ready.record;
        const before = yield* read();
        assert.isUndefined(beginBackup({ ...before, grant: { ...spec.grant, enabled: false } }));
        yield* run(cwd, "remote", "set-url", "--push", "origin", root);
        assert.isUndefined(beginBackup(yield* read()));
        yield* run(cwd, "remote", "set-url", "--push", "origin", origin);
        const plan = planBackupWrite(yield* read())!;
        record = plan.record;
        const claim = record.pending!;
        assert.include(plan.args, "--force-with-lease=" + ref + ":" + (claim.expectedTip ?? ""));
        assert.equal(plan.args.at(-2), origin);
        assert.equal(plan.args.at(-1), claim.sha + ":" + ref);
        assert.equal(claim.ref, ref);
        if (claim.expectedTip) {
          // The branch was absent when the competing creator checked it.
          const stale = {
            ...before,
            record: spec.record,
            remote: spec.remote,
            fastForward: { from: base, to: claim.sha },
          };
          const prepared = reconcileBackup(stale, "settled").record;
          const race = planBackupWrite({ ...stale, record: prepared })!;
          assert.equal(race.args.at(-2), origin);
          const rejected = yield* execute(cwd, ...race.args);
          assert.notEqual(rejected.exitCode, 0);
          assert.include(rejected.stdout, "!\t" + claim.sha + ":" + ref);
          assert.equal(yield* run(origin, "rev-parse", ref), claim.expectedTip);
        }
        yield* run(cwd, ...plan.args);
        const lost = reconcileBackup({ ...spec, record, remote: "offline" }, "settled");
        assert.equal(lost.state, "offline");
        record = decodeRecord(JSON.stringify(lost.record));
        const after = yield* read();
        assert.isUndefined(planBackupWrite(after));
        const workerTask = spec.session.tasks[0]!;
        const worker = workerTask.currentAttempt!;
        for (const stopped of [
          { ...after, paused: true },
          { ...after, session: { ...after.session, halted: true } },
          { ...after, grant: { ...spec.grant, enabled: false } },
          ...(
            [
              { status: "failed" },
              { status: "interrupted" },
              { control: "user" },
              { attemptId: TeamleadAttemptId.make("replacement") },
            ] as const
          ).map((change) => ({
            ...after,
            session: {
              ...after.session,
              tasks: [{ ...workerTask, currentAttempt: { ...worker, ...change } }],
            },
          })),
        ]) {
          const confirmed = reconcileBackup(stopped, "settled");
          assert.equal(confirmed.record.confirmedSha, claim.sha);
          assert.isNull(confirmed.record.pending);
          assert.notEqual(confirmed.state, "ready");
        }
        const recovered = reconcileBackup(after, "settled");
        assert.equal(recovered.state, "current");
        record = recovered.record;
        assert.equal(record.confirmedSha, claim.sha);
        const foreign = { ...(yield* read()), record: spec.record };
        assert.equal(reconcileBackup(foreign, "settled").state, "blocked");
        assert.equal(reconcileBackup(yield* read(), "settled").state, "current");
        assert.equal(yield* run(origin, "show", ref + ":work.txt"), body);
        assert.equal(yield* fs.readFileString(file), "uncommitted");
        assert.isNull(spec.session.tasks[0]!.review);
        assert.isFalse(reviewedBackupPresent(yield* read()));
      }
      yield* run(cwd, "restore", "work.txt");
      const tree = yield* run(cwd, "rev-parse", "HEAD^{tree}");
      const rewritten = yield* run(cwd, "commit-tree", tree, "-p", base, "-m", "rewrite");
      const fake = yield* run(cwd, "commit-tree", tree, "-p", record.confirmedSha!, "-m", "fake");
      yield* run(cwd, "replace", rewritten, fake);
      yield* run(cwd, "merge-base", "--is-ancestor", record.confirmedSha!, rewritten);
      assert.deepEqual(yield* verifyBackupCommit(git, cwd, record.confirmedSha!, rewritten), {
        checkedSha: null,
        fastForward: null,
      });
      const result = { ...attempt, resultSha: record.confirmedSha! };
      const target = {
        operation: "push" as const,
        result,
        repositoryId,
        destinationRef: ref,
        destinationTipSha: result.resultSha,
      };
      const task = spec.session.tasks[0]!;
      const session = decodeSession({
        ...spec.session,
        revision: 6,
        tasks: [
          {
            ...task,
            currentAttempt: {
              ...task.currentAttempt!,
              ...result,
              status: "completed",
              workState: "result_available",
              hasPendingChildRuns: false,
              resultIdentity: { branch, driver: "codex", runId: "run" },
            },
            review: { result, verdict: "approved" },
            acceptedResult: result,
            landingAuthorization: target,
            landingCheck: { status: "ready", target, checkedAt: "2026-01-01T00:00:00.000Z" },
          },
        ],
      });
      const delivery = { ...(yield* read()), session };
      assert.isTrue(reviewedBackupPresent(delivery));
      assert.equal(reconcileBackup(delivery, "settled").state, "current");
      assert.isUndefined(planBackupWrite(delivery));
      assert.isFalse(
        reviewedBackupPresent({ ...delivery, checkout: { ...delivery.checkout, clean: false } }),
      );
      assert.isFalse(
        reviewedBackupPresent({
          ...delivery,
          session: { ...session, tasks: [{ ...session.tasks[0]!, landingAuthorization: null }] },
        }),
      );
      assert.isFalse(
        reviewedBackupPresent({ ...delivery, remote: { ...delivery.remote, tip: base } }),
      );
      assert.equal(yield* run(origin, "rev-parse", "main"), base);
      assert.equal(yield* run(origin, "rev-list", "--count", "main.." + ref), "2");
      assert.deepEqual(
        (yield* run(origin, "for-each-ref", "--format=%(refname)")).split("\n").toSorted(),
        ["refs/heads/main", ref],
      );
    }).pipe(Effect.provide(layer)),
);
