import { expect, it } from "vite-plus/test";
import { readRun, readRunIndex, selectRun } from "./teamlead.ts";

it("opens the newest unfinished run and keeps an explicit choice through index updates", () => {
  const index = readRunIndex(
    JSON.stringify([
      { id: "../outside" },
      { id: "latest", phase: "done" },
      { id: "paused", phase: "stopped" },
      { id: "old", phase: "active" },
    ]),
  );
  expect(selectRun(index)).toMatchObject({ id: "paused", label: "stopped" });
  expect(selectRun(index, "latest")?.id).toBe("latest");
  expect(selectRun(index.filter((r) => r.phase === "done"))?.id).toBe("latest");
});

it("keeps the open landing and delegated thread visible alongside unfamiliar changes", () => {
  const thread = "thread:delegated-task:command%3Amcp%3Achange%3Abuild.1";
  const pr = "https://github.com/acme/app/pull/1";
  const run = readRun(
    JSON.stringify({
      version: 3,
      phase: "experiment",
      changes: [
        null,
        {
          id: "other",
          state: "testing",
          label: "Testing",
          reviewers: [null],
          pr: "https://user@host/path",
          thread: "cursor:123",
        },
        { id: "landed", state: "landed", pr: "http://host/path" },
        { id: "discount", title: "Show yearly discount", label: "Needs the lead", state: "stuck" },
        {
          id: "theme",
          state: "passed",
          label: "Waiting for you",
          thread,
          next: pr,
          builder: { model: "gpt-6.3-astra", options: { reasoningEffort: "high" } },
          after: ["discount"],
          judge: { agent: { model: "gemini-4-neon", options: { thought_level: "high" } } },
        },
      ],
      landings: [
        { state: "closed", members: [{ id: "other" }], pr },
        { state: "open", members: [{ id: "theme" }], pr },
      ],
    }),
    "example",
  );
  expect(run?.phase).toBe("experiment");
  expect(run?.landed).toBe(1);
  expect(run?.groups.flatMap((g) => g.changes)).toMatchObject([
    {
      id: "theme",
      worker: thread,
      next: "",
      pr,
      builder: "gpt-6.3-astra high",
      judge: "gemini-4-neon high",
      after: ["Show yearly discount"],
    },
    { id: "discount" },
    { label: "Testing", pr: null, worker: null },
    { id: "landed", pr: null },
  ]);
});
