import "~/index.css";

import { useState } from "react";
import type { TeamBoard } from "@t3tools/client-runtime/teamlead";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { TeamLeadSupervision } from "./TeamLeadSupervision";

const decodeProvider = Schema.decodeSync(ServerProvider);
const commit = "a".repeat(40);
const attempt = {
  key: "build-2",
  state: "completed",
  target: { model: "gpt-5", providerInstanceId: "codex" },
  why: "Implement the plan",
  commit,
  resultRev: 5,
};
const task = {
  id: "build",
  title: "Build the index",
  state: "completed",
  deps: [],
  commit,
  corrections: 0,
  rejections: 0,
  attempts: [attempt],
  checks: [],
  reviews: [],
};
const board: TeamBoard = {
  version: 2,
  environment: "local",
  project: "project",
  lead: ThreadId.make("lead"),
  goal: "Improve search",
  revision: 1,
  phase: "open",
  external: 0,
  cap: 4,
  limit: 2,
  teamLimit: null,
  tasks: [],
  history: [{ key: "start", at: "2026-12-28T00:00:00.000Z", payload: "{}" }],
};
const catalog = { environment: "local", providers: [] };

it("keeps current check failures and outstanding objections visible in Compact as results change", async () => {
  const failure = {
    key: "test",
    attempt: attempt.key,
    commit,
    rev: 6,
    pass: false,
    proof: "Search times out",
  };
  const rejection = {
    key: "review",
    attempt: "build-1",
    commit,
    rev: 3,
    reject: true,
    proof: "Missing migration",
  };
  const remoteChild = {
    threadId: ThreadId.make("worker"),
    environmentId: EnvironmentId.make("remote"),
  };
  const openThread = vi.fn();
  const tasks = [
    {
      ...task,
      id: "audit",
      title: "Audit ranking",
      stale: true,
      state: "stale",
      checks: [{ ...failure, proof: "Stale ranking" }],
    },
    {
      ...task,
      id: "sync",
      title: "Sync index",
      stale: true,
      state: "running",
      attempts: [{ ...attempt, state: "running", taskId: "sync-1" }],
    },
    {
      ...task,
      id: "docs",
      title: "Update docs",
      state: "accepted",
      checks: [failure, { ...failure, key: "pass", pass: true, rev: 7, proof: "Fixed" }],
      reviews: [rejection],
      resolved: [rejection.key],
    },
    {
      ...task,
      id: "query",
      title: "Tune queries",
      state: "waiting",
      question: "Which database?",
      attempts: [{ ...attempt, state: "waiting", remoteChild }],
    },
    {
      ...task,
      id: "api",
      title: "Update API",
      checks: [{ ...failure, rev: 4, proof: "Before new result" }],
      reviews: [{ ...rejection, commit: "b".repeat(40), proof: "Previous commit" }],
    },
  ];
  function view(compact: boolean, passed: boolean, withdrawn = false) {
    return (
      <TeamLeadSupervision
        board={{
          ...board,
          tasks: [
            ...tasks,
            {
              ...task,
              checks: passed
                ? [
                    failure,
                    { ...failure, key: "passed", pass: true, rev: 7, proof: "Rerun passed" },
                    { ...failure, key: "browser", pass: true, rev: 8, proof: "Browser passed" },
                  ]
                : [failure],
              reviews: [rejection],
              resolved: withdrawn ? [rejection.key] : [],
            },
          ],
        }}
        catalog={catalog}
        compact={compact}
        disabled={false}
        openThread={openThread}
        send={vi.fn()}
        feedback={{ changes: null, setChanges: vi.fn() }}
      />
    );
  }
  await using screen = await render(view(true, false));
  const visible = () => screen.container.innerText;
  expect(visible()).toContain("Search times out");
  expect(visible()).toContain("Missing migration");
  expect(visible()).toContain("Which database?");
  expect(visible()).toContain("Needs attention: 4");
  expect(visible()).toContain("Accepted locally: 1 of 6");
  expect(visible()).toContain("Delivery unverified");
  expect(visible()).toContain("Active: 2");
  const sync = screen.getByRole("article", { name: "Sync index" });
  await expect.element(sync.getByText("Stale", { exact: true })).toBeVisible();
  expect(visible()).toContain("Running");
  await expect.element(sync.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  const audit = screen.getByRole("article", { name: "Audit ranking" });
  await expect.element(audit.getByRole("button", { name: "Retry" })).toBeEnabled();
  expect(visible()).not.toMatch(/Before new result|Previous commit|Stale ranking/);
  await screen.getByRole("button", { name: "Open worker" }).click();
  expect(openThread).toHaveBeenCalledWith(remoteChild.threadId, remoteChild.environmentId);

  await screen.rerender(view(false, true));
  expect(visible()).not.toContain("Search times out");
  expect(visible()).toContain("Missing migration");
  expect(visible()).toContain("Needs attention: 4");
  await screen.rerender(view(true, true, true));
  expect(visible()).toContain("Needs attention: 3");
  expect(visible()).not.toMatch(
    /Search times out|Missing migration|Before new result|Previous commit/,
  );
  await screen
    .getByRole("article", { name: task.title })
    .getByText("Details", { exact: true })
    .click();
  expect(visible()).toContain("Rejection withdrawn");
  const evidence = (proof: string) =>
    screen
      .getByRole("article", { name: task.title })
      .getByText(proof, { exact: true })
      .element()
      .closest("li")?.innerText;
  expect(evidence("Rerun passed")).toContain("Passed");
  expect(evidence("Rerun passed")).not.toContain("Stale");
  expect(evidence("Browser passed")).toContain("Passed");
  expect(evidence("Search times out")).toContain("Stale");
});

it("shows local provider blockers only for work that can still be dispatched", async () => {
  const provider = decodeProvider({
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    checkedAt: board.history[0].at,
    auth: { status: "unauthenticated" },
    models: [],
  });
  const assignment = {
    id: task.id,
    title: task.title,
    role: "review",
    deps: [],
    host: "local",
    repository: "/repo",
    branch: "search",
    base: commit,
    target: attempt.target,
    scope: "Search results",
    checks: "Run API tests",
    why: "Verify changes",
  } as const;
  const planned = { ...task, assignment, state: "planned", attempts: [] };
  function view(providers: readonly ServerProvider[], compact: boolean) {
    return (
      <TeamLeadSupervision
        board={{
          ...board,
          tasks: [
            planned,
            {
              ...planned,
              id: "remote",
              title: "Remote",
              assignment: { ...assignment, host: "remote" },
            },
            { ...task, assignment, id: "done", title: "Done", state: "accepted" },
          ],
        }}
        catalog={{ ...catalog, providers }}
        compact={compact}
        disabled={false}
        feedback={{ changes: null, setChanges: vi.fn() }}
        openThread={vi.fn()}
        send={vi.fn()}
      />
    );
  }
  await using screen = await render(view([provider], true));

  expect(screen.container.innerText.match(/Sign-in required/g)).toHaveLength(1);
  await screen.rerender(view([{ ...provider, enabled: false }], false));
  expect(screen.container.innerText.match(/Provider disabled or missing/g)).toHaveLength(1);
  expect(screen.container.innerText).not.toContain("Unavailable");
  await screen.rerender(view([], true));
  expect(screen.container.innerText).not.toMatch(
    /Sign-in required|Provider disabled or missing|Unavailable/,
  );
});

it("keeps a proposal revision draft through a locked refresh without turning it into approval", async () => {
  const send = vi.fn();
  const proposal = {
    key: "work-1",
    digest: "digest-1",
    status: "pending",
    reason: "Split index work from query tuning",
    tasks: [
      {
        id: "api",
        title: "Tune the search API",
        role: "implementation",
        deps: [],
        host: "local",
        repository: "/repo",
        branch: "search",
        base: commit,
        target: attempt.target,
        scope: "Query planner",
        checks: "Run API tests",
        why: "Reduce latency",
      },
    ],
  } satisfies TeamBoard["proposal"];
  function Proposal({ disabled }: { disabled: boolean }) {
    const [changes, setChanges] = useState<string | null>(null);
    return (
      <TeamLeadSupervision
        board={{ ...board, proposal, tasks: [{ ...task, state: "planned", attempts: [] }] }}
        catalog={catalog}
        compact={disabled}
        disabled={disabled}
        feedback={{ changes, setChanges }}
        openThread={vi.fn()}
        send={send}
      />
    );
  }
  await using screen = await render(<Proposal disabled={false} />);
  await expect
    .element(screen.getByText("Approval removes these planned tasks: Build the index"))
    .toBeVisible();
  await screen.getByRole("button", { name: "Request changes" }).click();
  const draft = screen.getByRole("textbox", { name: "Request changes" });
  await draft.fill("Keep the index task");
  await screen.rerender(<Proposal disabled />);
  await expect.element(draft).toHaveValue("Keep the index task");
  const submit = screen.getByRole("button", { name: "Send" });
  await expect.element(submit).toBeDisabled();
  await screen.rerender(<Proposal disabled={false} />);
  await submit.click();
  expect(send).toHaveBeenCalledWith(
    expect.stringMatching(
      /"work-1".*not an approval.*"Keep the index task".*proposalDigest "digest-1"/,
    ),
    "Keep the index task",
  );
});
