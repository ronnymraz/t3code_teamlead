import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Files from "./TeamleadProjectFiles.ts";

const dependencies = Layer.mergeAll(
  ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  ServerConfig.layerTest("/repo", { prefix: "teamlead-files-state-" }),
).pipe(Layer.provideMerge([NodeServices.layer, NodeCrypto.layer]));

const memory = ".teamlead/memory/MEMORY.md";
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
          "\uFEFF# Keep this\r\nworkers = 2  # inline\r\n[future]\r\ncustom = { x = '✓' }";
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
        assert.strictEqual(
          (yield* Effect.flip(write(digest, "overwrite", sha256))).reason,
          "read-only",
        );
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
        for (const relative of [memory, topic, rules]) {
          assert.isNull(yield* read(relative));
          const text = `\uFEFF# ${relative}\r\n✓  \r\n`;
          const saved = yield* write(relative, text, null);
          assert.deepStrictEqual(yield* read(relative), saved);
          assert.deepStrictEqual(yield* fs.readFile(file(relative)), Buffer.from(text));
        }
        assert.deepStrictEqual(
          yield* files.list(projectId),
          [memory, topic, rules, config, digest].sort(),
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
      assert.strictEqual(
        (yield* Effect.flip(files.list(ProjectId.make("missing")))).reason,
        "denied",
      );
      yield* removeProject;
      assert.strictEqual((yield* Effect.flip(read(config))).reason, "denied");
      assert.strictEqual((yield* Effect.flip(write(rules, "unsafe", null))).reason, "denied");
    }),
  );

  it.effect("rejects hard links, file and directory symlinks and linked project roots", () =>
    Effect.gen(function* () {
      const { fs, path, root, base, file, seed, read, write } = yield* fixture("links");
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
        yield* fs.rename(root, path.join(base, "saved-repo"));
        yield* fs.symlink(other, root);
        yield* refused();
      }
      assert.strictEqual(yield* fs.readFileString(outside), "outside");
    }),
  );
});
