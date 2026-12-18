#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { catalogKeys } from "./catalogs.ts";
import { catalogPath, fork, inScope, sourcePatterns, transform, upstream } from "./transform.ts";

class RebrandError extends Schema.TaggedError<RebrandError>()("RebrandError", {
  message: Schema.String,
}) {}

function decodeText(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const git = Effect.fn("rebrand.git")(function* (args: string[], input?: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("git", args, {
      stderr: "inherit",
      stdin: input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(input)),
    }),
  );
  const [output, code] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: 2 },
  );
  if (
    code !== 0 &&
    !(args[0] === "grep" && code === 1) &&
    !(args[0] === "config" && args.includes("--unset-all") && code === 5)
  ) {
    return yield* new RebrandError({ message: `git ${args[0]} exited with ${code}` });
  }
  return output;
}, Effect.scoped);

const requireRoot = Effect.fn("rebrand.requireRoot")(function* () {
  if ((yield* git(["rev-parse", "--show-prefix"])).trim()) {
    return yield* new RebrandError({ message: "Run rebrand from the repository root." });
  }
});

const generatedFiles = Effect.fn("rebrand.generatedFiles")(function* (paths: readonly string[]) {
  const attributes = yield* git(
    ["check-attr", "-z", "--stdin", "linguist-generated"],
    paths.join("\0") + "\0",
  );
  const parts = attributes.split("\0");
  const generated = new Set<string>();
  for (let i = 0; i < parts.length - 1; i += 3) {
    if (parts[i + 2] === "set" || parts[i + 2] === "true") generated.add(parts[i]!);
  }
  return generated;
});

export const scan = Effect.fn("rebrand.scan")(function* (
  mode: "apply" | "reverse" | "check",
  paths: readonly string[],
  dryRun: boolean,
) {
  yield* requireRoot();
  const fs = yield* FileSystem.FileSystem;
  const reverse = mode === "reverse";
  const path = yield* Path.Path;
  const targets = paths.map((file) => path.relative(".", file).replaceAll("\\", "/") || ".");
  const matches = yield* git([
    "grep",
    "--untracked",
    "-IlzF",
    "-e",
    reverse ? fork : upstream,
    "--",
    ...targets.map((file) => `:(literal)${file}`),
    ":(exclude)**/.repos/**",
    ":(exclude)**/.teamlead/**",
  ]);
  // A translation can omit the name and still need the new English message key.
  const locales = (yield* git([
    "grep",
    "--untracked",
    "-IlzF",
    "-e",
    "",
    "--",
    ":(glob)apps/*/src/i18n/translations/*.json",
  ]))
    .split("\0")
    .filter(
      (file) =>
        catalogPath.test(file) &&
        (!targets.length ||
          targets.some(
            (target) => target === "." || file === target || file.startsWith(target + "/"),
          )),
    );
  const files = [
    ...new Set(
      [...matches.split("\0"), ...locales].filter((file) => inScope(file, mode === "check")),
    ),
  ].sort();
  const keys = new Map<string, string | null>();
  for (const dir of new Set(locales.map((file) => path.dirname(file)))) {
    for (const [from, to] of yield* catalogKeys(path.join(dir, "en.json"), reverse))
      keys.set(from, to);
  }
  const generated = files.length ? yield* generatedFiles(files) : new Set<string>();
  let changed = 0;
  for (const file of files) {
    if (generated.has(file)) continue;
    const text = decodeText(yield* fs.readFile(file));
    if (text === undefined) continue;
    const result = transform(file, text, reverse, keys, mode === "check");
    if (file.endsWith(".svg") && result.hits.length) {
      yield* Console.log(
        result.hits.map((line) => `${file}:${line}: SVG review only: ${upstream}`).join("\n"),
      );
      continue;
    }
    if (result.text === text) continue;
    changed++;
    if (mode === "check") {
      if (!result.hits.length) {
        yield* Console.log(`${file}: stale GT keys`);
        continue;
      }
      yield* Console.log(result.hits.map((line) => `${file}:${line}: ${upstream}`).join("\n"));
    } else {
      if (!dryRun) yield* fs.writeFileString(file, result.text);
      yield* Console.log(`${result.hits.length}\t${file}`);
    }
  }
  return changed;
});

const driverName = "teamlead-rebrand";
const driverKey = `merge.${driverName}.driver`;
const driverLines = new Set(sourcePatterns.map((pattern) => `${pattern} merge=${driverName}`));

const attributesFile = Effect.fn("rebrand.attributesFile")(function* () {
  yield* requireRoot();
  const [dir, common] = (yield* git([
    "rev-parse",
    "--absolute-git-dir",
    "--path-format=absolute",
    "--git-common-dir",
  ]))
    .trimEnd()
    .split("\n");
  if (dir !== common) {
    return yield* new RebrandError({
      message: "Run install or uninstall in the main checkout. Linked worktrees share its driver.",
    });
  }
  return (yield* git(["rev-parse", "--git-path", "info/attributes"])).trimEnd();
});

export const install = Effect.fn("rebrand.install")(function* () {
  const attributes = yield* attributesFile();
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const script = yield* path.fromFileUrl(new URL(import.meta.url));
  const quoted = "'" + script.replaceAll("'", "'\\''").replaceAll("%", "%%") + "'";
  // Git shell-quotes %P. A real conflict and a missing script both exit 1,
  // so only retry when the driver did not report a completed merge.
  const driver = [
    `result=$(node ${quoted} merge -- %O %A %B %P)`,
    'if [ "$result" = clean ]; then exit 0; fi',
    'if [ "$result" = conflict ]; then exit 1; fi',
    'echo "TeamLead driver unavailable, using plain git merge-file" >&2',
    "git merge-file -L ours -L base -L theirs -- %A %O %B || exit 1",
  ].join("; ");
  yield* git(["config", "--local", driverKey, driver]);
  yield* fs.makeDirectory(path.dirname(attributes), { recursive: true });
  const existing = (yield* fs.exists(attributes)) ? yield* fs.readFileString(attributes) : "";
  const lines = new Set(existing.split(/\r?\n/));
  const additions = [...driverLines].filter((line) => !lines.has(line));
  if (additions.length) {
    const tracked = (yield* fs.exists(".gitattributes"))
      ? yield* fs.readFileString(".gitattributes")
      : "";
    const rules = [...lines, ...tracked.split(/\r?\n/)];
    if (rules.some((line) => !driverLines.has(line) && /\s[-!]?merge(?:=|$|\s)/.test(line))) {
      yield* Console.warn(
        "The TeamLead driver can override existing merge rules. Review git check-attr merge for affected files.",
      );
    }
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    yield* fs.writeFileString(attributes, prefix + additions.join("\n") + "\n", { flag: "a" });
  }
});

export const uninstall = Effect.fn("rebrand.uninstall")(function* () {
  const attributes = yield* attributesFile();
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(attributes)) {
    const existing = yield* fs.readFileString(attributes);
    const kept = existing
      .split(/(?<=\n)/)
      .filter((line) => !driverLines.has(line.trimEnd()))
      .join("");
    if (kept !== existing) yield* fs.writeFileString(attributes, kept);
  }
  yield* git(["config", "--local", "--unset-all", driverKey]);
});

export const merge = Effect.fn("rebrand.merge")(function* (
  base: string,
  ours: string,
  theirs: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if (inScope(file) && !(yield* generatedFiles([file])).has(file)) {
    const keys = catalogPath.test(file)
      ? yield* catalogKeys(path.join(path.dirname(file), "en.json"), false)
      : undefined;
    const temp = yield* fs.makeTempDirectoryScoped();
    for (const side of ["base", "theirs"]) {
      const text = decodeText(yield* fs.readFile(side === "base" ? base : theirs));
      if (text === undefined) continue;
      const result = transform(file, text, false, keys);
      if (result.text === text) continue;
      const normalized = path.join(temp, side);
      yield* fs.writeFileString(normalized, result.text);
      if (side === "base") base = normalized;
      else theirs = normalized;
    }
  }
  return yield* spawner.exitCode(
    ChildProcess.make(
      "git",
      ["merge-file", "-L", "ours", "-L", "base", "-L", "theirs", "--", ours, base, theirs],
      { stderr: "inherit" },
    ),
  );
}, Effect.scoped);

// Git bypasses content drivers for modify/delete. Only stages 1 (base) and
// 2 (ours) can be present, and both the staged mode and working copy must agree.
export const resolveDeletes = Effect.fn("rebrand.resolveDeletes")(function* () {
  yield* requireRoot();
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const mergeHead = (yield* git(["rev-parse", "--git-path", "MERGE_HEAD"])).trimEnd();
  if (!(yield* fs.exists(mergeHead))) {
    return yield* new RebrandError({
      message: "resolve-deletes requires a merge in progress (no MERGE_HEAD).",
    });
  }
  type Stage = { mode: string; hash: string };
  const entries = new Map<string, Map<string, Stage>>();
  for (const row of (yield* git(["ls-files", "--unmerged", "-z"])).split("\0")) {
    const match = /^(\d+) ([a-f0-9]+) ([123])\t(.*)$/s.exec(row);
    if (!match) continue;
    const [, mode, hash, stage, file] = match;
    if (!file || !mode || !hash || !stage || !inScope(file)) continue;
    const stages = entries.get(file) ?? new Map<string, Stage>();
    stages.set(stage, { mode, hash });
    entries.set(file, stages);
  }
  if (!entries.size) return;
  const baseCommit = (yield* git(["merge-base", "HEAD", "MERGE_HEAD"])).trim();
  const generated = yield* generatedFiles([...entries.keys()]);
  for (const [file, stages] of entries) {
    const base = stages.get("1");
    const ours = stages.get("2");
    if (
      !base ||
      !ours ||
      stages.has("3") ||
      generated.has(file) ||
      base.mode !== ours.mode ||
      !base.mode.startsWith("100")
    )
      continue;
    const target = `:(literal)${file}`;
    // A rename/delete can have the same index stages but a different original path.
    if (
      !(yield* git(["ls-tree", "-z", baseCommit, "--", target])).startsWith(
        `${base.mode} blob ${base.hash}\t`,
      )
    )
      continue;
    const original = yield* git(["cat-file", "blob", base.hash]);
    // Skip a blob if decoding as UTF-8 changed its bytes.
    if ((yield* git(["hash-object", "--stdin"], original)).trim() !== base.hash) continue;
    const keys = catalogPath.test(file)
      ? yield* catalogKeys(path.join(path.dirname(file), "en.json"), false)
      : undefined;
    const result = transform(file, original, false, keys);
    if (
      result.text === original ||
      (yield* git(["hash-object", "--stdin"], result.text)).trim() !== ours.hash
    )
      continue;
    if (yield* git(["diff", "--ours", "--diff-filter=u", "--name-only", "-z", "--", target]))
      continue;
    yield* git(["rm", "--", target]);
    yield* Console.log(`Accepted upstream deletion of ${file}`);
  }
});

const scanCommand = <T extends "apply" | "reverse" | "check">(mode: T) =>
  Command.make(
    mode,
    {
      paths: Argument.String("paths").pipe(Argument.variadic()),
      dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    },
    Effect.fn(function* ({ paths, dryRun }) {
      const count = yield* scan(mode, paths, dryRun);
      if (mode === "check" && count > 0) process.exitCode = 1;
    }),
  );

const command = Command.make("rebrand").pipe(
  Command.withSubcommands([
    scanCommand("apply"),
    scanCommand("check"),
    scanCommand("reverse"),
    Command.make("resolve-deletes", {}, () => resolveDeletes()),
    Command.make("install", {}, () => install()),
    Command.make("uninstall", {}, () => uninstall()),
    Command.make(
      "merge",
      {
        base: Argument.String("base"),
        ours: Argument.String("ours"),
        theirs: Argument.String("theirs"),
        file: Argument.String("path"),
      },
      Effect.fn(function* ({ base, ours, theirs, file }) {
        const code = yield* merge(base, ours, theirs, file);
        // The installed driver expects exactly clean or conflict on stdout. Anything else triggers its fallback.
        yield* Console.log(code === 0 ? "clean" : "conflict");
        if (code !== 0) process.exitCode = 1;
      }),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
