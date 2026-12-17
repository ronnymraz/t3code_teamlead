import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Files from "./TeamleadProjectFiles.ts";

const dependencies = Layer.mergeAll(
  ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  ServerConfig.layerTest("/repo", { prefix: "teamlead-files-state-" }),
).pipe(Layer.provideMerge([NodeServices.layer, NodeCrypto.layer]));

const memory = ".teamlead/memory/MEMORY.md";
const reference = ".teamlead/memory/REFERENCE.md";
const topic = ".teamlead/memory/topics/build notes.md";
const rules = ".teamlead/rules.md";
const config = ".teamlead/config.toml";
const digest = ".teamlead/memory/sessions/day-1.md";
const at = "2026-10-15T00:00:00.000Z";

const fixture = Effect.fn("TeamleadProjectFiles.fixture")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const files = yield* Files.TeamleadProjectFiles;
  const projectId = ProjectId.make(name);
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "teamlead-files-" }));
  const root = path.join(base, "repo");
  yield* fs.makeDirectory(root);
  const event = {
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
  } as const;
  yield* projects.apply({
    ...event,
    sequence: 1,
    eventId: EventId.make(`${name}-created`),
    type: "project.created",
    payload: {
      projectId,
      title: name,
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const removeProject = projects.apply({
    ...event,
    sequence: 2,
    eventId: EventId.make(`${name}-deleted`),
    type: "project.deleted",
    payload: { projectId, deletedAt: at },
  });
  const file = (relative: string) => path.join(root, relative);
  const seed = Effect.fn("TeamleadProjectFiles.seed")(function* (
    relative: string,
    contents: string,
  ) {
    yield* fs.makeDirectory(path.dirname(file(relative)), { recursive: true });
    yield* fs.writeFileString(file(relative), contents);
  });
  const read = (relativePath: string) => files.read({ projectId, relativePath });
  const write = (relativePath: string, text: string, expectedSha256: string | null) =>
    files.write({ projectId, relativePath, text, expectedSha256 });
  return { fs, path, root, base, projectId, files, file, seed, read, write, removeProject };
});

it.layer(Files.layer.pipe(Layer.provideMerge(dependencies)))("TeamleadProjectFiles", (it) => {
  it.effect(
    "edits source bytes in place and never touches digests, runtime state or teamlead.json",
    () =>
      Effect.gen(function* () {
        const { fs, files, projectId, file, seed, read, write } = yield* fixture("source");
        const toml =
          '\uFEFF# Keep this\r\nworkers = 2  # inline\r\ncustom = "✓ #1" # note\r\nauto_trust = true';
        const summary = "# Session 1\r\nUTF-8 ✓\r\n";
        const sha256 = "e8b257cbc8b427993fa571e9184e10954dc70ae2c9e9856e5168326d2c63cadb";
        yield* seed("teamlead.json", "{}");
        yield* seed(".teamlead/sessions/active/state.md", "runtime");
        yield* seed(".teamlead/memory/sessions/raw.jsonl", "raw");
        yield* seed(digest, summary);
        yield* seed(config, toml);
        const original = yield* read(config);
        assert.isNotNull(original);
        assert.strictEqual(original.text, toml);
        assert.deepStrictEqual(yield* read(digest), { text: summary, sha256, readOnly: true });
        const refused = yield* Effect.flip(write(digest, "overwrite", sha256));
        assert.strictEqual(refused.reason, "read-only");
        assert.strictEqual(refused.relativePath, digest);
        const edited = yield* write(
          config,
          original.text.replace("workers = 2", "workers = 3"),
          original.sha256,
        );
        assert.deepStrictEqual(
          yield* fs.readFile(file(config)),
          Buffer.from(toml.replace("2", "3")),
        );
        assert.deepStrictEqual(yield* read(config), edited);
        for (const relative of [memory, reference, topic, rules]) {
          assert.isNull(yield* read(relative));
          const text = `\uFEFF# ${relative}\r\n✓  \r\n`;
          const saved = yield* write(relative, text, null);
          assert.deepStrictEqual(yield* read(relative), saved);
          assert.deepStrictEqual(yield* fs.readFile(file(relative)), Buffer.from(text));
        }
        const prior = yield* read(reference);
        assert.isNotNull(prior);
        yield* seed(reference, "v1 edit");
        const conflict = yield* Effect.flip(write(reference, "stale", prior.sha256));
        assert.strictEqual(conflict.reason, "conflict");
        assert.strictEqual((yield* read(reference))?.text, "v1 edit");
        assert.deepStrictEqual(
          yield* files.list(projectId),
          [memory, reference, topic, rules, config, digest].sort(),
        );
        assert.strictEqual((yield* read(digest))?.sha256, sha256);
        assert.strictEqual(
          yield* fs.readFileString(file(".teamlead/sessions/active/state.md")),
          "runtime",
        );
        assert.strictEqual(yield* fs.readFileString(file("teamlead.json")), "{}");
      }),
  );

  it.effect(
    "publishes one whole replacement per revision and rejects stale saves, deletion and recreation",
    () =>
      Effect.gen(function* () {
        const { fs, file, read, write } = yield* fixture("conflict");
        const first = yield* write(memory, "original", null);
        const original = yield* fs.open(file(memory));
        const results = yield* Effect.forEach(
          ["left", "right"],
          (text) => Effect.result(write(memory, text, first.sha256)),
          { concurrency: "unbounded" },
        );
        const successes = results.filter(Result.isSuccess);
        assert.lengthOf(successes, 1);
        assert.deepStrictEqual(
          results.filter(Result.isFailure).map((r) => r.failure.reason),
          ["conflict"],
        );
        const saved = yield* read(memory);
        assert.isNotNull(saved);
        assert.deepStrictEqual(saved, successes[0]?.success);
        assert.strictEqual(
          new TextDecoder().decode(Option.getOrThrow(yield* original.readAlloc(64))),
          "original",
        );
        assert.strictEqual(
          (yield* Effect.flip(write(memory, "overwrite", null))).reason,
          "conflict",
        );
        yield* fs.writeFileString(file(memory), "external");
        assert.strictEqual(
          (yield* Effect.flip(write(memory, "stale", saved.sha256))).reason,
          "conflict",
        );
        assert.strictEqual(yield* fs.readFileString(file(memory)), "external");
        yield* fs.remove(file(memory));
        assert.strictEqual(
          (yield* Effect.flip(write(memory, "stale", saved.sha256))).reason,
          "conflict",
        );
        assert.isNull(yield* read(memory));
      }),
  );

  it.effect(
    "keeps the original on rename failure and rejects an external edit during staging",
    () =>
      Effect.gen(function* () {
        const { fs, file, projectId, write } = yield* fixture("staging");
        const first = yield* write(rules, "original", null);
        const attempt = (adapter: FileSystem.FileSystem) =>
          Files.TeamleadProjectFiles.pipe(
            Effect.flatMap((files) =>
              files.write({
                projectId,
                relativePath: rules,
                text: "stale",
                expectedSha256: first.sha256,
              }),
            ),
            Effect.flip,
            Effect.provide(Layer.fresh(Files.layer)),
            Effect.provideService(FileSystem.FileSystem, adapter),
          );
        const failed = yield* attempt({
          ...fs,
          rename: (temp) => fs.rename(temp, file("missing/rules.md")),
        });
        assert.strictEqual(failed.reason, "io");
        assert.strictEqual(yield* fs.readFileString(file(rules)), "original");
        assert.deepStrictEqual(yield* fs.readDirectory(file(".teamlead")), ["rules.md"]);
        const error = yield* attempt({
          ...fs,
          open: (target, options) =>
            fs
              .open(target, options)
              .pipe(
                Effect.tap(() =>
                  options?.flag === "wx" ? fs.writeFileString(file(rules), "edited") : Effect.void,
                ),
              ),
        });
        assert.strictEqual(error.reason, "conflict");
        assert.strictEqual(yield* fs.readFileString(file(rules)), "edited");
        assert.deepStrictEqual(yield* fs.readDirectory(file(".teamlead")), ["rules.md"]);
      }),
  );

  it.effect("refuses config syntax that v1 skips or reads differently", () =>
    Effect.gen(function* () {
      const { read, write } = yield* fixture("flat-config");
      const original = yield* write(config, "workers = 2", null);
      for (const text of [
        "workers = 2\n[future]\nworkers = 9",
        "hosts = [1, 2]",
        "custom = { x = 1 }",
        'name = "a\\"b"',
        'name = "a\\nb"',
        "name = 'text'",
        "worker.count = 9",
        "workers = 1_000",
      ]) {
        const error = yield* Effect.flip(write(config, text, original.sha256));
        assert.strictEqual(error.reason, "invalid-toml", text);
      }
      assert.deepStrictEqual(yield* read(config), original);
    }),
  );

  it.effect("refuses malformed or oversized text without rewriting the original", () =>
    Effect.gen(function* () {
      const { fs, file, seed, read, write } = yield* fixture("invalid");
      const original = yield* write(config, "workers = 2", null);
      assert.strictEqual(
        (yield* Effect.flip(write(config, "[broken", original.sha256))).reason,
        "invalid-toml",
      );
      assert.strictEqual(
        (yield* Effect.flip(write(config, "\ud800", original.sha256))).reason,
        "invalid-text",
      );
      assert.strictEqual(
        (yield* Effect.flip(write(config, "✓".repeat(400_000), original.sha256))).reason,
        "too-large",
      );
      assert.deepStrictEqual(yield* read(config), original);
      yield* seed(memory, "");
      yield* fs.writeFile(file(memory), new Uint8Array([0xc3, 0x28]));
      assert.strictEqual((yield* Effect.flip(read(memory))).reason, "invalid-text");
      assert.strictEqual((yield* Effect.flip(write(memory, "new", null))).reason, "invalid-text");
      assert.deepStrictEqual(Array.from(yield* fs.readFile(file(memory))), [0xc3, 0x28]);
    }),
  );

  it.effect("rejects non-allowlisted paths and missing or deleted project authority", () =>
    Effect.gen(function* () {
      const { files, file, seed, read, write, removeProject } = yield* fixture("paths");
      yield* seed("teamlead.json", "{}");
      assert.isNull(yield* read(config));
      for (const relative of [
        "teamlead.json",
        ".teamlead/secrets.json",
        ".teamlead/sessions/current.md",
        ".teamlead/memory/sessions/day-1.jsonl",
        ".teamlead/memory/topics/../sessions/day-1.md",
        ".teamlead/memory/topics/sub/file.md",
        ".teamlead/memory/topics/..\\rules.md",
        ".teamlead/memory/topics/name:stream.md",
        ".teamlead/memory/topics/x\0.md",
        ".teamlead/memory/topics/.hidden.md",
        "./.teamlead/rules.md",
        file(rules),
      ]) {
        assert.strictEqual((yield* Effect.flip(read(relative))).reason, "denied");
        assert.strictEqual((yield* Effect.flip(write(relative, "unsafe", null))).reason, "denied");
      }
      const missing = ProjectId.make("missing");
      const error = yield* Effect.flip(files.list(missing));
      assert.strictEqual(error.reason, "denied");
      assert.instanceOf(error, Files.TeamleadProjectFileError);
      assert.isTrue(Files.isTeamleadProjectFileError(error));
      assert.strictEqual(error.projectId, missing);
      assert.strictEqual(error.operation, "list");
      assert.isNull(error.relativePath);
      yield* removeProject;
      assert.strictEqual((yield* Effect.flip(read(config))).reason, "denied");
      assert.strictEqual((yield* Effect.flip(write(rules, "unsafe", null))).reason, "denied");
    }),
  );

  it.effect("skips unsafe entries without hiding the rest of the project", () =>
    Effect.gen(function* () {
      const { fs, files, projectId, file, seed, read } = yield* fixture("list");
      yield* seed(memory, "index");
      yield* seed(topic, "topic");
      yield* fs.makeDirectory(file(".teamlead/memory/topics/folder.md"));
      yield* fs.link(file(memory), file(".teamlead/memory/topics/hard.md"));
      if (symlinksSupported) {
        yield* fs.symlink(file(topic), file(rules));
        yield* fs.symlink(file(topic), file(".teamlead/memory/topics/alias.md"));
        yield* fs.symlink(file(".teamlead/memory/topics"), file(".teamlead/memory/sessions"));
      }
      assert.deepStrictEqual(yield* files.list(projectId), [topic]);
      assert.strictEqual((yield* Effect.flip(read(memory))).reason, "denied");
    }),
  );

  it.effect("reports a failed create cleanup and recovers the published file on read", () =>
    Effect.gen(function* () {
      const { fs, projectId, file, read, write, seed } = yield* fixture("unlink");
      yield* seed(memory, "unaffected");
      const error = yield* Effect.gen(function* () {
        const files = yield* Files.TeamleadProjectFiles;
        const failed = yield* Effect.flip(
          files.write({ projectId, relativePath: topic, text: "published", expectedSha256: null }),
        );
        assert.deepStrictEqual(yield* files.list(projectId), [memory]);
        return failed;
      }).pipe(
        Effect.provide(Layer.fresh(Files.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: () => fs.remove(file("missing")),
        }),
      );
      assert.strictEqual(error.reason, "io");
      assert.strictEqual(error.operation, "write");
      assert.strictEqual(error.projectId, projectId);
      assert.strictEqual(error.relativePath, topic);
      const saved = yield* read(topic);
      assert.isNotNull(saved);
      assert.strictEqual(saved.text, "published");
      assert.deepStrictEqual(yield* fs.readDirectory(file(".teamlead/memory/topics")), [
        "build notes.md",
      ]);
      yield* write(topic, "updated", saved.sha256);
    }),
  );

  it.effect("recovers interrupted creates and prunes only stale, private stage files", () =>
    Effect.gen(function* () {
      const { fs, files, projectId, file, seed, read } = yield* fixture("crash");
      const stage = ".teamlead/.teamlead-11111111-1111-4111-8111-111111111111.tmp";
      const old = ".teamlead/.teamlead-22222222-2222-4222-8222-222222222222.tmp";
      const fresh = ".teamlead/.teamlead-33333333-3333-4333-8333-333333333333.tmp";
      const linked = ".teamlead/.teamlead-44444444-4444-4444-8444-444444444444.tmp";
      const alias = ".teamlead/.teamlead-55555555-5555-4555-8555-555555555555.tmp";
      const unrelated = ".teamlead/.teamlead-notes.tmp";
      yield* seed(rules, "published");
      yield* fs.link(file(rules), file(stage));
      yield* seed(fresh, "in progress");
      const nowSeconds = 2 * 24 * 60 * 60;
      yield* TestClock.setTime(nowSeconds * 1000);
      yield* fs.utimes(file(fresh), nowSeconds - 1, nowSeconds - 1);
      for (const name of [old, unrelated, "other"]) {
        yield* seed(name, "old");
        yield* fs.utimes(file(name), 0, 0);
      }
      yield* fs.link(file("other"), file(linked));
      if (symlinksSupported) yield* fs.symlink(file(unrelated), file(alias));
      assert.deepStrictEqual(yield* files.list(projectId), [rules]);
      assert.strictEqual((yield* read(rules))?.text, "published");
      assert.isFalse(yield* fs.exists(file(stage)));
      assert.isFalse(yield* fs.exists(file(old)));
      assert.isTrue(yield* fs.exists(file(fresh)));
      assert.isTrue(yield* fs.exists(file(unrelated)));
      assert.isTrue(yield* fs.exists(file(linked)));
      if (symlinksSupported)
        assert.strictEqual((yield* fs.lstat(file(alias))).type, "SymbolicLink");
    }),
  );

  it.effect("creates files with the normal umask", () =>
    Effect.gen(function* () {
      const { fs, file, seed, write } = yield* fixture("create-mode");
      yield* seed(rules, "default");
      yield* write(config, "workers = 3", null);
      assert.strictEqual((yield* fs.stat(file(config))).mode, (yield* fs.stat(file(rules))).mode);
    }),
  );

  it.effect("preserves group write permission on replacement", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const { fs, file, seed, read, write } = yield* fixture("edit-mode");
      yield* seed(rules, "original");
      yield* fs.chmod(file(rules), 0o664);
      const original = yield* read(rules);
      assert.isNotNull(original);
      yield* write(rules, "updated", original.sha256);
      assert.strictEqual((yield* fs.stat(file(rules))).mode & 0o777, 0o664);
    }),
  );

  it.effect("anchors operations at the registered root's real path", () =>
    Effect.gen(function* () {
      if (!symlinksSupported) return;
      const { fs, path, root, base, files, projectId, read, write, seed } = yield* fixture("root");
      yield* seed(rules, "original");
      const real = path.join(base, "real");
      yield* fs.rename(root, real);
      yield* fs.symlink(real, root);
      assert.deepStrictEqual(yield* files.list(projectId), [rules]);
      const original = yield* read(rules);
      assert.isNotNull(original);
      yield* write(rules, "updated", original.sha256);
      assert.strictEqual(yield* fs.readFileString(path.join(real, rules)), "updated");
      yield* fs.symlink(base, path.join(real, ".teamlead/memory"));
      assert.strictEqual((yield* Effect.flip(write(memory, "unsafe", null))).reason, "denied");
    }),
  );

  it.effect("rejects hard links and symlinks inside the project", () =>
    Effect.gen(function* () {
      const { fs, path, base, file, seed, read, write } = yield* fixture("links");
      const other = path.join(base, "other");
      yield* fs.makeDirectory(other);
      const outside = path.join(other, "rules.md");
      yield* fs.writeFileString(outside, "outside");
      yield* seed(digest, "digest");
      yield* fs.link(file(digest), file(rules));
      const refused = Effect.fn("TeamleadProjectFiles.refused")(function* () {
        assert.strictEqual((yield* Effect.flip(read(rules))).reason, "denied");
        assert.strictEqual((yield* Effect.flip(write(rules, "unsafe", null))).reason, "denied");
      });
      yield* refused();
      yield* fs.remove(file(rules));
      if (symlinksSupported) {
        yield* fs.symlink(outside, file(rules));
        yield* refused();
        yield* fs.rename(file(".teamlead"), file("saved"));
        yield* fs.symlink(other, file(".teamlead"));
        yield* refused();
      }
      assert.strictEqual(yield* fs.readFileString(outside), "outside");
    }),
  );
});
