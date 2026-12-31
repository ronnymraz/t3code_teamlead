import "~/index.css";

import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { useState } from "react";
import {
  readTeamDashboard,
  teamLimitsDigest,
  teamProposalDigest,
  type TeamBoard,
  type TeamSupervisionSummary,
} from "@t3tools/client-runtime/teamlead";
import { ProjectId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { TeamLeadReviewError, type TeamLeadReviewSettings } from "@t3tools/contracts/project";
import { evaluatorKey, teamLeadDraft } from "~/lib/teamLeadDraft";
import { TeamLeadReviewPreferences } from "./TeamLeadReviewPreferences";
import { TeamLeadSupervision } from "./TeamLeadSupervision";

const decodeProvider = Schema.decodeSync(ServerProvider);
const commit = "a".repeat(40);
const attempt = {
  key: "build-2",
  state: "completed",
  target: { model: "gpt-5", providerInstanceId: "codex" },
  why: "Implement the plan",
  result: "SHA 93531ab9 files=16",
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
    findings: [{ id: "F-104", detail: "add migration up.sql" }],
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
  expect(visible()).toContain("2 tasks are currently in progress.");
  expect(visible()).toContain("1 task is waiting on an open question shown below.");
  expect(visible()).toContain("Verification check failed.");
  expect(visible()).toContain("Review requested changes (1 finding in Details).");
  expect(visible()).toContain("Open question");
  expect(visible()).toContain("Which database?");
  expect(visible()).toContain("Needs attention: 4");
  expect(visible()).toContain("Accepted locally: 1 of 6");
  expect(visible()).toContain("Delivery unverified");
  expect(visible()).toContain("Active: 2");
  expect(visible()).not.toMatch(
    /SHA 93531ab9|F-104|Search times out|Missing migration|Before new result|Previous commit|Stale ranking/,
  );
  const sync = screen.getByRole("article", { name: "Sync index" });
  await expect.element(sync.getByText("Outdated", { exact: true })).toBeVisible();
  expect(visible()).toContain("Running");
  await expect.element(sync.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  const audit = screen.getByRole("article", { name: "Audit ranking" });
  await expect.element(audit.getByRole("button", { name: "Retry" })).toBeEnabled();
  await screen.getByRole("button", { name: "Open worker" }).click();
  expect(openThread).toHaveBeenCalledWith(remoteChild.threadId, remoteChild.environmentId);

  await screen.rerender(view(false, true));
  expect(visible()).not.toContain("Verification check failed.");
  expect(visible()).toContain("Review requested changes (1 finding in Details).");
  expect(visible()).not.toMatch(/SHA 93531ab9|F-104|Search times out|Missing migration/);
  expect(visible()).toContain("Needs attention: 4");
  await screen.rerender(view(true, true, true));
  expect(visible()).toContain("Needs attention: 3");
  expect(visible()).not.toMatch(
    /Verification check failed|Review requested changes|SHA 93531ab9|F-104|Search times out|Missing migration|Before new result|Previous commit/,
  );
  await screen
    .getByRole("article", { name: task.title })
    .getByText("Details", { exact: true })
    .click();
  expect(visible()).toContain("SHA 93531ab9");
  expect(visible()).toContain("F-104");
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
        reviewWorkflow: "pull-request",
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
  await expect.element(screen.getByText("Pull requests")).toBeVisible();
  await expect
    .element(screen.getByText("Approval removes these planned tasks: Build the index"))
    .toBeVisible();
  await screen.getByRole("button", { name: "Request changes" }).click();
  const draft = screen.getByRole("textbox", { name: "Request changes" });
  await draft.fill("Keep the index task");
  await screen.rerender(<Proposal disabled />);
  await expect.element(screen.getByText("Pull requests")).toBeVisible();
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

it("requires fresh confirmation when proposed limits or settings change and blocks unverifiable decisions", async () => {
  const send = vi.fn();
  const tasks = [
    {
      id: "api",
      title: "Tune the search API",
      role: "implementation" as const,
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
  ];
  const digest = teamProposalDigest(tasks);
  const limits = { deadline: "2026-12-30T08:00:00.000Z", maxLaunches: 3 };
  const limitsDigest = teamLimitsDigest(board, { key: "bounded-1", digest, limits });
  if (!limitsDigest) throw Error("Missing limitsDigest");
  const proposal = {
    key: "bounded-1",
    digest,
    limits,
    limitsDigest,
    status: "pending",
    tasks,
  } satisfies TeamBoard["proposal"];

  function View({ current }: { current: TeamBoard["proposal"] }) {
    const [changes, setChanges] = useState<string | null>(null);
    return (
      <TeamLeadSupervision
        board={{ ...board, proposal: current }}
        catalog={catalog}
        compact={false}
        disabled={false}
        feedback={{ changes, setChanges }}
        openThread={vi.fn()}
        send={send}
      />
    );
  }

  await using screen = await render(<View current={proposal} />);
  const visible = () => screen.container.innerText;
  expect(visible()).toContain("Proposed session limits");
  expect(visible()).toContain("2026-12-30T08:00:00.000Z");
  expect(visible()).toContain("3");
  expect(visible()).toContain(limitsDigest);

  const approve = screen.getByRole("button", { name: "Approve and start" });
  const reject = screen.getByRole("button", { name: "Reject" });
  const confirm = screen.getByRole("checkbox", {
    name: "Confirm exact proposed limits before deciding",
  });
  await expect.element(approve).toBeDisabled();
  await expect.element(reject).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Request changes" })).toBeEnabled();

  (confirm.element() as HTMLElement).focus();
  await userEvent.keyboard(" ");
  await expect.element(approve).toBeEnabled();
  await expect.element(reject).toBeEnabled();
  (approve.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(send).toHaveBeenLastCalledWith(
    expect.stringMatching(
      new RegExp(
        `session "${board.history[0].at}".*proposalDigest "${digest}".*limitsDigest "${limitsDigest}"`,
      ),
    ),
  );

  // Changing limits resets confirmation; tampered digests fail closed.
  const updatedLimits = { ...limits, maxLaunches: 2 };
  const updatedDigest = teamLimitsDigest(board, {
    key: "bounded-2",
    digest,
    limits: updatedLimits,
  })!;
  await screen.rerender(
    <View
      current={{
        ...proposal,
        key: "bounded-2",
        limits: updatedLimits,
        limitsDigest: updatedDigest,
      }}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Approve and start" })).toBeDisabled();
  await screen
    .getByRole("checkbox", { name: "Confirm exact proposed limits before deciding" })
    .click();
  await screen.getByRole("button", { name: "Reject" }).click();
  expect(send).toHaveBeenLastCalledWith(
    expect.stringMatching(
      new RegExp(
        `session "${board.history[0].at}".*proposalDigest "${digest}".*limitsDigest "${updatedDigest}".*reject`,
      ),
    ),
  );

  function withSettings(unattended: boolean) {
    const settings = {
      policy: { mode: "supervised", concurrency: 2, maxAssignments: 4 },
      exclude: { models: ["excluded-model"] },
      deliveryMode: "pr-only",
      unattended,
      upgrade: false,
    };
    const settingsDigest = fileContentRevision(
      JSON.stringify([
        board.environment,
        board.project,
        board.lead,
        board.history[0].at,
        proposal.key,
        digest,
        settings,
      ]),
    ).split(":")[1]!;
    return { ...proposal, settings, settingsDigest };
  }
  const attended = withSettings(false);
  await screen.rerender(<View current={attended} />);
  expect(visible()).toContain("excluded-model");
  expect(visible()).toContain("pr-only");
  expect(visible()).toContain("supervised");
  expect(visible()).toContain(attended.settingsDigest);
  await screen.getByRole("checkbox", { name: /reviewed the proposed settings/ }).click();
  await expect.element(approve).toBeEnabled();
  const unattended = withSettings(true);
  await screen.rerender(<View current={unattended} />);
  await expect.element(approve).toBeDisabled();
  await expect.element(reject).toBeDisabled();
  await screen.getByRole("checkbox", { name: /reviewed the proposed settings/ }).click();
  await approve.click();
  expect(send).toHaveBeenLastCalledWith(
    expect.stringContaining(`settingsDigest "${unattended.settingsDigest}"`),
  );

  send.mockClear();
  await screen.rerender(<View current={{ ...proposal, limitsDigest: "tampered" }} />);
  expect(visible()).toContain("Proposed session limits could not be verified");
  await expect.element(screen.getByRole("button", { name: "Approve and start" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
  expect(send).not.toHaveBeenCalled();
});

it("surfaces blocked dependencies, advisory recovery snapshots, and unknown limits instead of unlimited", async () => {
  const runningApi = {
    ...task,
    id: "api",
    title: "Run API migration",
    state: "running",
    attempts: [{ ...attempt, state: "running", taskId: "api-1" }],
  };
  const dependent = {
    ...task,
    id: "ui",
    title: "Wire dashboard UI",
    state: "planned",
    deps: ["api"],
    attempts: [],
  };
  const blockedSeed = {
    ...task,
    id: "seed",
    title: "Seed fixture rows",
    state: "blocked",
    attempts: [{ ...attempt, state: "blocked" }],
  };
  const boundedBoard: TeamBoard = {
    ...board,
    budget: {
      key: "p1",
      limits: { maxLaunches: 4, deadline: "2026-12-28T02:00:00.000Z" },
      limitsDigest: "d1",
    },
    tasks: [runningApi, dependent, blockedSeed],
  };
  const baseSummary: TeamSupervisionSummary = {
    version: 1,
    environment: board.environment,
    project: board.project,
    lead: board.lead,
    session: board.history[0].at,
    revision: board.revision,
    capturedAt: "2026-12-28T00:30:00.000Z",
    incidents: { total: 0, unresolved: 0, missed: 0 },
    tests: { passed: 0, failed: 0 },
    recovery: { active: 1, overdue: 1, stalled: 2, waiting: 0, unknown: 1, missed: 1 },
    budget: {
      deadline: "2026-12-28T02:00:00.000Z",
      remainingMs: 5_400_000,
      expired: false,
      maxLaunches: 4,
      launchesUsed: 1,
      launchesReserved: 1,
      launchesRemaining: 2,
      seatsOccupied: 2,
      seatCap: 4,
      seatsFree: 2,
      providerCapacity: null,
      cost: null,
    },
  };

  function View({ summary }: { summary: TeamSupervisionSummary | null }) {
    return (
      <TeamLeadSupervision
        board={{ ...boundedBoard, cap: summary?.budget?.seatCap ?? boundedBoard.cap }}
        summary={summary}
        catalog={catalog}
        compact
        disabled={false}
        feedback={{ changes: null, setChanges: vi.fn() }}
        openThread={vi.fn()}
        send={vi.fn()}
      />
    );
  }

  await page.viewport(360, 780);
  await using _restoreViewport = {
    async [Symbol.asyncDispose]() {
      await page.viewport(1280, 800);
    },
  };
  await using screen = await render(<View summary={baseSummary} />);
  const visible = () => screen.container.innerText;
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
  expect(visible()).toContain("1 task is currently in progress.");
  expect(visible()).toContain("1 task is waiting for earlier tasks to be accepted first.");
  expect(visible()).toContain("Waiting on earlier tasks: 1");
  expect(visible()).toContain("Waiting on earlier tasks:");
  expect(visible()).toContain("Run API migration (Running)");
  expect(visible()).not.toContain("api (Running)");
  expect(visible()).toContain("Recorded as blocked. No owner action is assumed");
  expect(visible()).not.toMatch(/Waiting on you|Action required/i);
  expect(visible()).toContain("Launches: 1 used, 1 reserved, 2 remaining of 4");
  expect(visible()).toContain("90 min left at snapshot");
  expect(visible()).toContain("Cost: Unknown");
  expect(visible()).toContain("Provider quota: Unknown");
  expect(visible()).toContain("Advisory");
  expect(visible()).toContain("Stalled: 2");
  expect(visible()).toContain("Overdue: 1");
  expect(visible()).toContain("Missed signals: 1");
  expect(visible()).not.toContain("Unattributed waits");
  expect(visible()).toContain("not live worker status");

  await screen
    .getByRole("article", { name: "Wire dashboard UI" })
    .getByText("Details", { exact: true })
    .click();
  expect(visible()).toContain("Run API migration (api: running)");

  // Unattributed attempt waits render alongside run waits without double-counting or implying operator action.
  await page.viewport(1280, 800);
  await screen.rerender(
    <View
      summary={{
        ...baseSummary,
        recovery: {
          active: 2,
          overdue: 0,
          stalled: 0,
          waiting: 1,
          waitingAttempts: 1,
          unknown: 0,
          missed: 0,
        },
      }}
    />,
  );
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
  expect(visible()).toContain("Waiting: 1");
  expect(visible()).toContain("Unattributed waits: 1");
  expect(visible()).toContain("Active: 2");
  expect(visible()).not.toMatch(/Waiting: 2|Active: 3/);
  const recoveryCard = screen
    .getByText("Unattributed waits: 1", { exact: true })
    .element()
    .closest("div.rounded-xl");
  expect(recoveryCard?.className).not.toContain("border-warning");
  expect(recoveryCard?.querySelectorAll("button").length ?? 0).toBe(0);

  await page.viewport(360, 780);
  await screen.rerender(
    <View
      summary={{
        ...baseSummary,
        recovery: {
          active: 0,
          overdue: 0,
          stalled: 0,
          waiting: 0,
          waitingAttempts: 2,
          unknown: 0,
          missed: 0,
        },
      }}
    />,
  );
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
  expect(visible()).toContain("Unattributed waits: 2");
  expect(visible()).not.toContain("Waiting: ");

  await screen.rerender(
    <View
      summary={{
        ...baseSummary,
        budget: { ...baseSummary.budget!, seatCap: "unlimited", seatsFree: null },
      }}
    />,
  );
  expect(visible()).toContain("Seats in use: 2 (no cap)");
  expect(visible()).not.toContain(" free)");
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);

  // Absent or unverifiable budget summary on a bounded board shows Unknown, never unlimited.
  for (const degraded of [
    null,
    { ...baseSummary, budget: undefined, budgetUnavailable: true },
  ] satisfies Array<TeamSupervisionSummary | null>) {
    await screen.rerender(<View summary={degraded} />);
    expect(visible()).toContain("Session limits: Unknown");
    expect(visible()).not.toMatch(/unlimited/i);
  }
});

it("announces planned tasks as ready only under an explicitly approved plan within open session limits", async () => {
  const assignmentA = {
    id: "a",
    title: "Migrate schema",
    role: "implementation" as const,
    deps: [] as string[],
    host: "local",
    repository: "/repo",
    branch: "main",
    base: commit,
    target: attempt.target,
    scope: "db",
    checks: "vp test",
    why: "Add columns",
    driverKind: "codex",
    writePaths: ["db"],
  };
  const assignmentB = {
    ...assignmentA,
    id: "b",
    title: "Backfill rows",
    deps: ["a"],
    scope: "jobs",
    why: "Populate columns",
    writePaths: ["jobs"],
  };
  const assignmentC = {
    ...assignmentA,
    id: "c",
    title: "Drop legacy table",
    scope: "cleanup",
    why: "Remove old schema",
    writePaths: ["cleanup"],
  };
  const legacyA = {
    ...task,
    id: "a",
    title: assignmentA.title,
    state: "planned",
    deps: [],
    commit: undefined,
    attempts: [],
  };
  const legacyB = {
    ...task,
    id: "b",
    title: assignmentB.title,
    state: "planned",
    deps: ["a"],
    commit: undefined,
    attempts: [],
  };
  const plannedA = { ...legacyA, assignment: assignmentA };
  const plannedB = { ...legacyB, assignment: assignmentB };
  const approvedDigest = teamProposalDigest([assignmentA, assignmentB]);
  const approvedProposal = {
    key: "propose-3",
    status: "approved" as const,
    tasks: [assignmentA, assignmentB],
    digest: approvedDigest,
    decisionKey: "approve-4",
    reason: "Owner approved",
  };
  const amendmentTasks = [assignmentA, assignmentB, assignmentC];
  const amendmentDigest = teamProposalDigest(amendmentTasks);
  const readyOverview = "Next: 1 ready task is queued for the lead to start within session limits.";
  const readyCard = "Ready for the lead to start next within session limits.";
  const unproposedOverview =
    "No approved plan is on this board yet. Next: the lead needs to submit the plan for your approval before work can start.";
  const unproposedCard =
    "No approved plan yet. The lead needs to submit the plan for your approval before work can start.";
  const declinedOverview =
    "The proposed plan was declined. Next: the lead needs to revise the plan for your approval before starting tasks.";
  const declinedCard =
    "Plan was declined. Waiting for the lead to revise the plan for your approval before starting.";

  const startedAt = board.history[0].at;
  const legacyHistory = [
    { key: "old-init1", at: startedAt, payload: JSON.stringify({ op: "init", goal: board.goal }) },
    {
      key: "old-plan2",
      at: startedAt,
      payload: JSON.stringify({
        op: "plan",
        tasks: [
          { id: "a", title: assignmentA.title },
          { id: "b", title: assignmentB.title, deps: ["a"] },
        ],
      }),
    },
  ] as const;
  const loadFixture = (rawBoard: object, revision: number) => {
    const files = new Map<string, string>([
      [".teamlead/v2/board.json", JSON.stringify(rawBoard)],
      [".teamlead/v2/revision.txt", `${startedAt}/${revision}`],
    ]);
    return readTeamDashboard(
      async (relativePath) => {
        const contents = files.get(relativePath) ?? "";
        return {
          relativePath,
          exists: files.has(relativePath),
          readOnly: false,
          truncated: false,
          contents,
          byteLength: new TextEncoder().encode(contents).length,
        };
      },
      { environmentId: board.environment, id: board.project, workspaceRoot: "/repo" },
    );
  };
  const legacyDashboard = await loadFixture(
    { ...board, revision: 2, tasks: [legacyA, legacyB], history: legacyHistory },
    2,
  );
  const approvedDashboard = await loadFixture(
    {
      ...board,
      revision: 4,
      tasks: [plannedA, plannedB],
      proposal: approvedProposal,
      history: [
        ...legacyHistory,
        { key: "propose-3", at: startedAt, payload: JSON.stringify({ op: "propose" }) },
        {
          key: "approve-4",
          at: startedAt,
          payload: JSON.stringify({
            op: "approve",
            proposal: "propose-3",
            proposalDigest: approvedDigest,
          }),
        },
      ],
    },
    4,
  );
  if (!legacyDashboard.snapshot || !approvedDashboard.snapshot) {
    throw Error("Expected decoded legacy and approved fixtures");
  }
  expect(legacyDashboard.snapshot.board.proposal).toBeUndefined();
  expect(approvedDashboard.snapshot.board.proposal?.status).toBe("approved");

  function View({
    currentBoard,
    summary = null,
  }: {
    currentBoard: TeamBoard;
    summary?: TeamSupervisionSummary | null;
  }) {
    return (
      <TeamLeadSupervision
        board={currentBoard}
        summary={summary}
        catalog={catalog}
        compact={false}
        disabled={false}
        feedback={{ changes: null, setChanges: vi.fn() }}
        openThread={vi.fn()}
        send={vi.fn()}
      />
    );
  }

  await page.viewport(360, 780);
  await using _restoreViewport = {
    async [Symbol.asyncDispose]() {
      await page.viewport(1280, 800);
    },
  };

  // Legacy f8a9cc1 board without a proposal explains that the lead must submit the plan for approval.
  await using screen = await render(<View currentBoard={legacyDashboard.snapshot.board} />);
  const visible = () => screen.container.innerText;
  const cardText = (title: string) => {
    const el = screen.getByRole("article", { name: title }).element();
    return el instanceof HTMLElement ? el.innerText : "";
  };

  expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
  expect(visible()).toContain(unproposedOverview);
  expect(visible()).toContain("1 task is waiting for earlier tasks to be accepted first.");
  expect(visible()).not.toMatch(/ready tasks? (is|are) queued|Ready for the lead to start/);
  expect(cardText(plannedA.title)).toContain(unproposedCard);
  expect(cardText(plannedB.title)).toContain("Waiting on earlier tasks:");
  expect(cardText(plannedB.title)).toContain(`${plannedA.title} (Planned)`);
  expect(cardText(plannedB.title)).toContain(unproposedCard);
  expect(cardText(plannedB.title)).not.toContain("Queued to start");

  const detailsSummary = screen
    .getByRole("article", { name: plannedA.title })
    .getByText("Details", { exact: true })
    .element()
    .closest("summary");
  if (!detailsSummary) throw Error("Missing task Details summary");
  detailsSummary.focus();
  await userEvent.keyboard("{Enter}");
  expect(detailsSummary.closest("details")?.open).toBe(true);

  await page.viewport(1280, 800);
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);

  // Positive control: genuinely approved board announces ready work while preserving prerequisite wait.
  await screen.rerender(<View currentBoard={approvedDashboard.snapshot.board} />);
  expect(document.activeElement).toBe(detailsSummary);
  expect(detailsSummary.closest("details")?.open).toBe(true);
  expect(visible()).toContain(readyOverview);
  expect(visible()).not.toContain(unproposedOverview);
  expect(cardText(plannedA.title)).toContain(readyCard);
  expect(cardText(plannedB.title)).toContain("Waiting on earlier tasks:");
  expect(cardText(plannedB.title)).toContain(
    "Queued to start after those earlier tasks are accepted locally.",
  );

  // Legacy board with running, paused, and halted states preserves those states without promising readiness.
  const runningA = {
    ...plannedA,
    state: "running",
    attempts: [{ ...attempt, state: "running", taskId: "run-a" }],
  };
  await screen.rerender(<View currentBoard={{ ...board, tasks: [runningA, legacyB] }} />);
  expect(visible()).toContain("1 task is currently in progress.");
  expect(visible()).toContain(unproposedOverview);
  expect(visible()).not.toContain(readyOverview);
  expect(cardText(plannedA.title)).toContain(
    "Worker is running. Next: verification checks when it finishes.",
  );
  expect(cardText(plannedB.title)).toContain(unproposedCard);

  await screen.rerender(
    <View currentBoard={{ ...legacyDashboard.snapshot.board, phase: "pause" }} />,
  );
  expect(visible()).toContain("New task starts are paused. No tasks are running right now.");
  expect(visible()).toContain(unproposedOverview);
  expect(cardText(plannedA.title)).toContain(unproposedCard);
  expect(cardText(plannedA.title)).not.toContain("Ready, but waiting");

  await screen.rerender(
    <View currentBoard={{ ...approvedDashboard.snapshot.board, phase: "pause" }} />,
  );
  expect(visible()).toContain("New task starts are paused. No tasks are running right now.");
  expect(visible()).not.toContain(unproposedOverview);
  expect(cardText(plannedA.title)).toContain(
    "Ready, but waiting because new task starts are paused.",
  );

  await screen.rerender(
    <View currentBoard={{ ...legacyDashboard.snapshot.board, phase: "halt" }} />,
  );
  expect(visible()).toContain("Team is stopped. No worker runs are active.");
  expect(visible()).not.toContain(unproposedOverview);
  expect(cardText(plannedA.title)).toContain("Not started because the team is stopped.");

  // Declined amended plan: neither overview nor cards promise a ready start; both explain revision + approval.
  await screen.rerender(
    <View
      currentBoard={{
        ...board,
        tasks: [plannedA, plannedB],
        proposal: {
          key: "propose-4",
          status: "rejected",
          tasks: amendmentTasks,
          digest: amendmentDigest,
          reason: "Keep cleanup separate",
        },
      }}
    />,
  );
  expect(visible()).toContain(declinedOverview);
  expect(visible()).not.toContain(readyOverview);
  expect(visible()).not.toContain(readyCard);
  expect(cardText(plannedA.title)).toContain(declinedCard);
  expect(cardText(plannedB.title)).toContain(declinedCard);

  // Declined amendment while an earlier task is already running keeps active count and suppresses ready queue.
  const independentC = {
    ...plannedA,
    id: "c",
    title: assignmentC.title,
    assignment: assignmentC,
  };
  await screen.rerender(
    <View
      currentBoard={{
        ...board,
        tasks: [runningA, independentC],
        proposal: {
          key: "propose-4",
          status: "rejected",
          tasks: amendmentTasks,
          digest: amendmentDigest,
        },
      }}
    />,
  );
  expect(visible()).toContain("1 task is currently in progress.");
  expect(visible()).toContain(declinedOverview);
  expect(visible()).not.toContain(readyOverview);
  expect(cardText(independentC.title)).toContain(declinedCard);

  // Pending amendment, closed session, exhausted launch budget, and expired deadline never claim cards are Ready.
  await screen.rerender(
    <View
      currentBoard={{
        ...board,
        tasks: [plannedA, plannedB],
        proposal: {
          key: "propose-4",
          status: "pending",
          tasks: amendmentTasks,
          digest: amendmentDigest,
        },
      }}
    />,
  );
  expect(visible()).toContain(
    "Waiting on your review of the proposed plan below before its tasks can start.",
  );
  expect(visible()).not.toContain(readyOverview);
  expect(visible()).not.toContain(readyCard);
  expect(cardText(plannedA.title)).toContain(
    "Waiting for your review of the proposed plan before starting.",
  );

  await screen.rerender(
    <View
      currentBoard={{
        ...board,
        phase: "closed",
        tasks: [plannedA, plannedB],
        proposal: approvedProposal,
      }}
    />,
  );
  expect(visible()).toContain("This session is closed.");
  expect(visible()).not.toContain(readyCard);
  expect(cardText(plannedA.title)).toContain("Not started");
  expect(cardText(plannedB.title)).toContain("Not started");

  const summaryBase: TeamSupervisionSummary = {
    version: 1,
    environment: board.environment,
    project: board.project,
    lead: board.lead,
    session: board.history[0].at,
    revision: board.revision,
    capturedAt: "2026-12-28T00:30:00.000Z",
    incidents: { total: 0, unresolved: 0, missed: 0 },
    tests: { passed: 0, failed: 0 },
  };
  await screen.rerender(
    <View
      currentBoard={{
        ...board,
        tasks: [runningA, independentC],
        proposal: approvedProposal,
      }}
      summary={{
        ...summaryBase,
        budget: {
          deadline: null,
          remainingMs: null,
          expired: false,
          maxLaunches: 1,
          launchesUsed: 1,
          launchesReserved: 0,
          launchesRemaining: 0,
          seatsOccupied: 2,
          seatCap: 4,
          seatsFree: 2,
          providerCapacity: null,
          cost: null,
        },
      }}
    />,
  );
  expect(visible()).toContain(
    "No new launches can start because all approved launches have been used.",
  );
  expect(visible()).not.toContain(readyCard);
  expect(cardText(independentC.title)).toContain(
    "Cannot start because all approved launches have been used.",
  );

  await screen.rerender(
    <View
      currentBoard={{
        ...board,
        tasks: [plannedA],
        proposal: approvedProposal,
      }}
      summary={{
        ...summaryBase,
        budget: {
          deadline: "2026-12-28T00:30:00.000Z",
          remainingMs: 0,
          expired: true,
          maxLaunches: null,
          launchesUsed: 0,
          launchesReserved: 0,
          launchesRemaining: null,
          seatsOccupied: 1,
          seatCap: 4,
          seatsFree: 3,
          providerCapacity: null,
          cost: null,
        },
      }}
    />,
  );
  expect(visible()).toContain(
    "No new launches can start because the approved session deadline has passed.",
  );
  expect(visible()).not.toContain(readyCard);
  expect(cardText(plannedA.title)).toContain(
    "Cannot start because the approved session deadline has passed.",
  );

  await page.viewport(360, 780);
  await using localizedScreen = await render(
    <View currentBoard={legacyDashboard.snapshot.board} />,
    { locale: "de" },
  );
  expect(localizedScreen.container.scrollWidth).toBeLessThanOrEqual(
    localizedScreen.container.clientWidth,
  );
  expect(localizedScreen.container.innerText).toContain(
    "Auf diesem Board liegt noch kein genehmigter Plan vor.",
  );
  expect(localizedScreen.container.innerText).toContain(
    "Noch kein genehmigter Plan. Der Lead muss den Plan zur Genehmigung vorlegen, bevor die Arbeit beginnen kann.",
  );
  expect(localizedScreen.container.innerText).not.toMatch(
    /No approved plan|ready task|Ready for the lead/,
  );
});

it("keeps closed assignments readable without offering actions or claiming local acceptance is delivery", async () => {
  const binding = { attempt: attempt.key, commit };
  const integration = {
    commit,
    head: commit,
    repo: "/checkout",
    branch: "main",
    clean: true,
    filesChanged: 0,
    containsWorker: true,
  };
  const delivery = {
    ...binding,
    id: "search",
    op: "delivery",
    rev: 6,
    snapshot: {
      commit,
      capturedAt: board.history[0].at,
      worker: null,
      integration,
      destination: { repo: "/origin", branch: "main", head: commit, containsIntegration: true },
    },
  };
  const increment = {
    ...binding,
    status: "merged",
    reason: "Verified on main",
    group: "search-ui",
    prUrl: "https://example.org/pull/7",
    integrationCommit: commit,
  };
  const retirement = { ...binding, status: "removed", reason: "Branch preserved" };
  const data = {
    ...board,
    phase: "closed",
    proposal: { key: "P", status: "pending", tasks: [] },
    tasks: [
      {
        ...task,
        state: "accepted",
        retirement: { ...retirement, status: "retained", reason: "Local changes" },
      },
      {
        ...task,
        id: "audit",
        title: "Audit ranking",
        state: "stale",
        stale: true,
        retirement,
        increment,
      },
      { ...task, id: "sync", title: "Sync index", state: "blocked", question: "Which dataset?" },
      { ...task, id: "docs", title: "Update docs", state: "planned", attempts: [] },
      {
        ...task,
        id: "search",
        title: "Publish search",
        state: "accepted",
        delivery,
        increment,
        retirement,
      },
    ],
  } as const;
  const other = {
    id: "a21ca1d0251bfd1062d4039359b7ebdd691a3ca152f8f3abca34ff59b9f750da",
    environment: "host",
    project: "project",
    lead: "beta",
    phase: "open",
  };
  const history = { ...other, id: "legacy", lead: "alpha", phase: "closed" };
  const root = ".teamlead/v2/";
  const dir = root + "sessions/" + other.id + "/";
  const files = new Map([
    [root + "board.json", JSON.stringify({ ...data, ...history })],
    [root + "revision.txt", board.history[0].at + "/1"],
    [
      dir + "board.json",
      JSON.stringify({ ...board, ...other, tasks: [{ ...task, state: "blocked" }] }),
    ],
    [dir + "revision.txt", board.history[0].at + "/1"],
  ]);
  async function read(relativePath: string) {
    const contents = files.get(relativePath) ?? "";
    return {
      relativePath,
      exists: files.has(relativePath),
      truncated: false,
      contents,
      byteLength: new TextEncoder().encode(contents).length,
    };
  }
  const project = { environmentId: "host", id: "project", workspaceRoot: "/repo" };
  const legacy = await readTeamDashboard(read, project);
  const send = vi.fn();
  function view(current: typeof legacy, compact: boolean) {
    if (!current.snapshot) throw Error("Missing board");
    return (
      <TeamLeadSupervision
        board={current.snapshot.board}
        catalog={catalog}
        compact={compact}
        disabled={false}
        openThread={vi.fn()}
        send={send}
        feedback={{ changes: null, setChanges: vi.fn() }}
      />
    );
  }
  await using screen = await render(view(legacy, false));
  const visible = () => screen.container.innerText;
  const noPrompts = () =>
    expect(visible()).not.toMatch(
      /Needs attention|Retry|Planned|Open question|can retry|Active:|Waiting for|Approve and start/,
    );
  noPrompts();
  const delivered = screen.getByRole("article", { name: "Publish search" });
  await expect.element(delivered.getByText("Merged")).toBeVisible();
  await expect.element(delivered.getByText("Worktree removed")).toBeVisible();
  await delivered.getByText("Details", { exact: true }).click();
  expect(visible()).toContain("Branch preserved");
  expect(visible()).toContain(increment.prUrl);
  expect(visible()).toContain("search-ui");
  expect(visible()).toContain("Worktree retained");
  expect(visible().match(/Worktree removed/g)).toHaveLength(1);
  await screen.getByText("No decision", { exact: true }).click();
  noPrompts();
  expect(send).not.toHaveBeenCalled();
  files.set(root + "sessions.json", JSON.stringify({ version: 2, sessions: [history, other] }));
  const mixed = await readTeamDashboard(read, project);
  await screen.rerender(view(mixed, true));
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(send).toHaveBeenCalledOnce();
  const selected = await readTeamDashboard(read, project, mixed.sessions[1]);
  await screen.rerender(view(selected, true));
  noPrompts();
  expect(visible()).toContain("Session history");
  await screen
    .getByRole("article", { name: "Sync index" })
    .getByText("Details", { exact: true })
    .click();
  expect(visible()).toContain("Which dataset?");
  await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  files.set(dir + "revision.txt", board.history[0].at + "/2");
  expect((await readTeamDashboard(read, project)).snapshot).toBeNull();
});

it("requires explicit host saves without a board and scopes evaluator suggestions to new drafts", async () => {
  const project = scopeProjectRef(EnvironmentId.make("host-a"), ProjectId.make("app"));
  const other = scopeProjectRef(EnvironmentId.make("host-b"), project.projectId);
  const initial: TeamLeadReviewSettings = {
    revision: "1",
    source: "global",
    effective: "pull-request",
    global: "pull-request",
    local: null,
    readOnly: false,
  };
  const request = vi.fn(async (change?: unknown) => {
    if (change) throw new TeamLeadReviewError({ reason: "stale" });
    return initial;
  });
  const props = { project, root: "/repo", host: "Laptop", canSave: true, request };
  await using screen = await render(<TeamLeadReviewPreferences {...props} />);
  expect(request).not.toHaveBeenCalled();
  await screen.getByText("Review settings").click();
  const local = screen.getByRole("radiogroup", { name: "Project", exact: true });
  await expect.element(local.getByRole("radio", { name: "Inherit" })).toBeChecked();
  await local.getByRole("radio", { name: "TeamLead (cross-provider review)" }).click();
  expect(request).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Save for project" }).click();
  expect(request).toHaveBeenLastCalledWith({ revision: "1", scope: "local", value: "teamlead" });
  await expect.element(screen.getByText("Settings changed. Reload before saving.")).toBeVisible();
  await screen.getByRole("button", { name: "Reload" }).click();
  await expect.element(local.getByRole("radio", { name: "Inherit" })).toBeChecked();
  await screen.rerender(<TeamLeadReviewPreferences {...props} canSave={false} />);
  await expect.element(local.getByRole("radio", { name: "Inherit" })).toBeDisabled();
  await screen.getByRole("radio", { name: "Prefer Gemini via Antigravity" }).click();
  expect(teamLeadDraft(project).prompt).toContain("third provider");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(teamLeadDraft(project).prompt).toContain("Prefer Gemini via Antigravity");
  expect(teamLeadDraft(project).prompt).toContain("grants no approval");
  expect(teamLeadDraft(other).prompt).toContain("third provider");
  await screen.rerender(
    <TeamLeadReviewPreferences {...props} project={other} host="Other" request={null} />,
  );
  await expect.element(screen.getByText("Review settings unavailable on this host.")).toBeVisible();
  await expect
    .element(screen.getByRole("radio", { name: "Automatic (third provider)" }))
    .toBeChecked();
  expect(screen.container.innerText).not.toContain("Effective workflow");
  localStorage.removeItem(evaluatorKey(project));
});

it("compares reported Antigravity model names with the requested thought level in Compact", async () => {
  const view = (executedModel: string, level = "high", driverKind = "antigravity") => {
    const run = {
      ...attempt,
      driverKind,
      target: {
        providerInstanceId: driverKind,
        model: "gemini-4-neon",
        options: { thought_level: "high" },
      },
      executedModel,
      actualOptions: [{ id: "thought_level", value: level }],
    };
    return (
      <TeamLeadSupervision
        board={{ ...board, tasks: [{ ...task, attempts: [run] }] }}
        catalog={catalog}
        compact
        disabled={false}
        openThread={vi.fn()}
        send={vi.fn()}
        feedback={{ changes: null, setChanges: vi.fn() }}
      />
    );
  };
  await using screen = await render(view("gemini-4-neon-high"));
  const visible = () => screen.container.innerText;
  expect(visible()).not.toContain("Actual");
  await screen.rerender(view("gemini-4-neon"));
  expect(visible()).not.toContain("Actual");
  for (const mismatch of [
    view("gemini-4-neon-low"),
    view("gemini-4-neon-high", "low"),
    view("gemini-4-pro-high"),
    view("gemini-4-neon-high", "high", "other"),
  ]) {
    await screen.rerender(mismatch);
    expect(visible()).toContain("Actual");
  }
});
