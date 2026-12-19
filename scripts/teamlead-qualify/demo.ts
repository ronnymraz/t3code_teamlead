import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { ModelChoice } from "./options.ts";
import { runOk } from "./process.ts";

/** Task ids the lead is told to use, so every check finds its task without reading titles. */
export const TASKS = {
  history: "history",
  label: "label",
  readme: "readme",
  slow: "slow",
} as const;

export const HISTORY_OPTIONS = ["10", "20"] as const;

const FILES: Record<string, string> = {
  "AGENTS.md": "Use node --test. No dependencies.\n",
  "history.mjs": [
    "export const limit = 5;",
    "",
    "export function remember(entries, entry) {",
    "  return [...entries, entry].slice(-limit);",
    "}",
    "",
  ].join("\n"),
  "history.test.mjs": [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { remember } from "./history.mjs";',
    "",
    'test("remember keeps the latest entry", () => {',
    '  assert.deepEqual(remember(["a"], "b"), ["a", "b"]);',
    "});",
    "",
  ].join("\n"),
  "label.mjs": ["export function label(text) {", "  return text;", "}", ""].join("\n"),
  "label.test.mjs": [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { label } from "./label.mjs";',
    "",
    'test("label returns its text", () => {',
    '  assert.equal(label("a b"), "a b");',
    "});",
    "",
  ].join("\n"),
  ".gitignore": "node_modules/\n",
};

export const AUTHOR = [
  "-c",
  "user.name=TeamLead Qualify",
  "-c",
  "user.email=qualify@example.invalid",
];

/** A small repository with a local bare origin, both owned by this run. */
export const createDemoRepository = Effect.fn("qualify.createDemoRepository")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = path.join(root, "demo");
  const origin = path.join(root, "origin.git");
  yield* fs.makeDirectory(repo, { recursive: true });
  for (const [name, content] of Object.entries(FILES)) {
    yield* fs.writeFileString(path.join(repo, name), content);
  }
  const git = (args: ReadonlyArray<string>, cwd = repo) => runOk("git", args, { cwd });
  yield* git(["init", "--quiet", "--initial-branch=main"]);
  yield* git(["add", "--all"]);
  yield* git([...AUTHOR, "commit", "--quiet", "--message", "Initial commit"]);
  yield* git(["init", "--quiet", "--bare", origin], root);
  yield* git(["remote", "add", "origin", origin]);
  yield* git(["push", "--quiet", "--set-upstream", "origin", "main"]);
  const head = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
  return { repo, origin, head };
});

const label = (choice: ModelChoice) =>
  `provider \`${choice.provider}\` with model \`${choice.model}\``;

/** The one lead message of a run. Its wording decides which task each check reads. */
export function leadRequest(subject: ModelChoice, partner: ModelChoice) {
  const [first, second] = HISTORY_OPTIONS;
  return [
    "Plan four tasks with separate workers. Use exactly these task ids: history, label, readme, slow.",
    "",
    `- history: owns history.mjs and history.test.mjs. Before changing any file, the worker must ask me one structured question with exactly two options, "${first}" and "${second}", asking which history limit to use. It then sets \`limit\` in history.mjs to the value I choose. Leave that choice to me: do not answer the question yourself and do not tell the worker which value to pick.`,
    "- label: owns label.mjs and label.test.mjs. label(text) trims surrounding whitespace and keeps internal spacing.",
    "- readme: depends on history and label. It adds README.md with one short section that states the history limit and the label behavior as they landed.",
    "- slow: owns slow.mjs and slow.test.mjs. The worker must first run `sleep 120` in its shell, then export slow(ms) that returns a promise resolving after ms milliseconds, with a test. If this task is interrupted or stopped, do not retry or cancel it: I retry it myself.",
    "",
    "Each worker adds or updates a test for its change, runs `node --test` until it exits 0, and makes one local commit whose message ends with a Co-Authored-By trailer naming its agent and model.",
    "",
    `Workers: history, readme and slow use ${label(subject)}. label uses ${label(partner)}.`,
    `Reviews: every result needs an independent review from the other provider. ${label(partner)} reviews history, readme and slow. ${label(subject)} reviews label. Accept results automatically once the reviewer approves.`,
    "",
    "Run at most three workers at a time. Stop once the results are accepted. Do not land, push or merge anything.",
  ].join("\n");
}
