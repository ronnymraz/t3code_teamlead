import { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { expect, it } from "vite-plus/test";

import {
  acceptTeamVersion,
  decodeBoard,
  isTeamBoardBounded,
  lastTeamConfirmation,
  nativeRuns,
  pendingTeamRequest,
  proposalDecisionMessage,
  seatCount,
  teamControl,
  teamTaskOutcome,
  teamEvaluation,
  correctionLimit,
  reviewAssignments,
  teamFeedbackKey,
  teamLimitsDigest,
  teamProposalDigest,
  teamProviderStatus,
  readTeamDashboard,
  verifyTeamAction,
  verifyTeamProposal,
  type TeamVersion,
} from "./teamlead.ts";

const decodeServerProvider = Schema.decodeSync(ServerProvider);
const project = { environmentId: "host", id: "project", workspaceRoot: "/repo" };
const root = ".teamlead/v2/";
const index = root + "sessions.json";
const alpha = { id: "legacy", environment: "host", project: "project", lead: "alpha" };
const beta = {
  ...alpha,
  lead: "beta",
  id: "a21ca1d0251bfd1062d4039359b7ebdd691a3ca152f8f3abca34ff59b9f750da",
};
const dir = root + "sessions/" + beta.id + "/";
const started = "2026-12-28T00:00:00.000Z";
const board = {
  ...alpha,
  version: 2,
  goal: "Review",
  revision: 1,
  phase: "open",
  external: 0,
  cap: 4,
  limit: 2,
  teamLimit: null,
  tasks: [],
  history: [{ key: "start", at: started, payload: "{}" }],
};

function fixture() {
  const files = new Map([
    [root + "board.json", JSON.stringify(board)],
    [root + "revision.txt", started + "/1"],
  ]);
  const reads: string[] = [];
  const read = async (relativePath: string) => {
    reads.push(relativePath);
    const contents = files.get(relativePath) ?? "";
    const bytes = Buffer.from(contents);
    const truncated = bytes.length > 1024 * 1024;
    return {
      relativePath,
      exists: files.has(relativePath),
      contents: new TextDecoder().decode(bytes.subarray(0, 1024 * 1024), { stream: truncated }),
      byteLength: bytes.length,
      truncated,
    };
  };
  const list = (...sessions: unknown[]) =>
    files.set(index, JSON.stringify({ version: 2, sessions }));
  return { files, read, reads, list };
}

it("keeps a lead integration readable on refresh and reopen without relaxing worker checks", async () => {
  const { files, read } = fixture();
  const initial = await readTeamDashboard(read, project);
  const target = { providerInstanceId: "codex", model: "model" };
  const assignment = {
    id: "build",
    title: "Build",
    role: "implementation",
    leadIntegration: true,
    deps: [],
    target,
    host: "host",
    repository: "/repo",
    branch: "main",
    base: "a".repeat(40),
    scope: "index",
    checks: "test",
    why: "Combine approved changes",
  };
  const attempt = {
    key: "combined",
    lead: board.lead,
    state: "completed",
    target,
    commit: "b".repeat(40),
    result: "Combined",
  };
  function snapshot(taskFields: object = {}, attemptFields: object = {}) {
    const task = {
      id: assignment.id,
      title: assignment.title,
      assignment: { ...assignment, ...taskFields },
      deps: [],
      state: "completed",
      attempts: [{ ...attempt, ...attemptFields }],
      checks: [],
      reviews: [],
      corrections: 0,
      rejections: 0,
    };
    const history = [...board.history, { key: attempt.key, at: started, payload: "{}" }];
    return JSON.stringify({ ...board, revision: 2, history, tasks: [task] });
  }
  files.set(root + "board.json", snapshot());
  files.set(root + "revision.txt", started + "/2");
  const refresh = await readTeamDashboard(read, project, initial.selected, initial.snapshot);
  const reopen = await readTeamDashboard(read, project);
  for (const view of [refresh, reopen]) {
    expect(view.unavailable).toBe(false);
    expect(view.snapshot?.board.tasks[0]?.attempts[0]?.result).toBe("Combined");
  }
  expect(() => decodeBoard(snapshot({ leadIntegration: undefined }))).toThrow();
  expect(() => decodeBoard(snapshot({}, { lead: "another" }))).toThrow();
  expect(() => decodeBoard(snapshot({ why: undefined }))).toThrow();
  expect(() => decodeBoard(snapshot({}, { why: null }))).toThrow();
});

it("keeps a pre-index board usable while a second board is being published", async () => {
  const { files, read, reads, list } = fixture();
  const legacy = await readTeamDashboard(read, project);
  expect(legacy.selected).toEqual(alpha);
  list(alpha, beta);
  reads.length = 0;
  const choice = await readTeamDashboard(read, project);
  expect(choice.snapshot).toBeNull();
  expect(reads).toEqual([index]);
  const loading = await readTeamDashboard(read, project, choice.sessions[1]);
  expect(loading.unavailable).toBe(true);
  expect(loading.sessions).toEqual([alpha, beta]);
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta }));
  files.set(dir + "revision.txt", started + "/2");
  expect((await readTeamDashboard(read, project, loading.selected)).snapshot).toBeNull();
  reads.length = 0;
  const unchanged = await readTeamDashboard(read, project, legacy.selected, legacy.snapshot);
  expect(unchanged.snapshot).toBe(legacy.snapshot);
  expect(reads).toEqual([index, root + "revision.txt", root + "supervision.json"]);
});

it("does not silently retarget a missing, ambiguous or mismatched session", async () => {
  const { files, read, list } = fixture();
  list(alpha, beta);
  const choice = await readTeamDashboard(read, project);
  list(alpha, beta, { id: beta.id }, { ...alpha, id: "../unsafe", lead: "other" });
  const safe = await readTeamDashboard(read, project, choice.sessions[1]);
  expect(safe.sessions).toEqual([alpha]);
  expect(safe.snapshot).toBeNull();
  list(alpha, beta, { ...beta, environment: "other-host", id: "other" });
  expect((await readTeamDashboard(read, project)).sessions).toEqual([alpha]);
  list(alpha, beta);
  files.set(
    dir + "board.json",
    JSON.stringify({ ...board, ...beta, project: project.workspaceRoot }),
  );
  files.set(dir + "revision.txt", started + "/1");
  expect((await readTeamDashboard(read, project, choice.sessions[1])).snapshot).toBeNull();
  files.set(index, " ".repeat(256 * 1024) + files.get(index));
  await expect(readTeamDashboard(read, project)).rejects.toThrow(index);
});

it("prefers one active binding but never replaces a manual choice or trusts a stale phase", async () => {
  const { files, read, list } = fixture();
  const history = { ...alpha, phase: "closed" };
  const paused = { ...beta, phase: "pause" };
  files.set(root + "board.json", JSON.stringify({ ...board, ...history }));
  files.set(dir + "board.json", JSON.stringify({ ...board, ...paused }));
  files.set(dir + "revision.txt", started + "/1");
  list(history, paused);
  const current = await readTeamDashboard(read, project);
  expect(current.sessions).toEqual([paused, history]);
  expect(current.snapshot?.board.lead).toBe(beta.lead);
  expect((await readTeamDashboard(read, project, null)).snapshot).toBeNull();
  const chosen = await readTeamDashboard(read, project, current.sessions[1]);
  if (!chosen.snapshot) throw Error("Missing history");
  expect(chosen.snapshot.board.phase).toBe("closed");
  expect(await verifyTeamAction(read, project, chosen.snapshot, true)).toBeNull();
  list(paused);
  expect((await readTeamDashboard(read, project, chosen.selected)).snapshot).toBeNull();
  list({ ...alpha, phase: "open" }, paused);
  expect((await readTeamDashboard(read, project)).snapshot).toBeNull();
  list(alpha, paused);
  expect((await readTeamDashboard(read, project)).snapshot).toBeNull();
  list(history, paused);
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta, phase: "closed" }));
  expect((await readTeamDashboard(read, project)).snapshot).toBeNull();
  files.set(root + "board.json", JSON.stringify(board));
  files.set(dir + "board.json", JSON.stringify({ ...board, ...paused }));
  const stale = await readTeamDashboard(read, project);
  expect(stale.snapshot).toBeNull();
  const replaced = await readTeamDashboard(read, project, chosen.selected);
  expect(replaced).toMatchObject({ selected: null, snapshot: null, unavailable: false });
  expect(replaced.sessions.find((s) => s.id === alpha.id)?.phase).toBe("open");
  const explicit = await readTeamDashboard(
    read,
    project,
    stale.sessions.find((s) => s.id === alpha.id),
  );
  expect(explicit.snapshot?.board.lead).toBe(alpha.lead);
  files.delete(index);
  expect(await readTeamDashboard(read, project, chosen.selected)).toMatchObject({
    selected: null,
    snapshot: null,
    unavailable: false,
  });
});

it("requires current Git evidence for delivery and binds cleanup and PR status to the result", () => {
  const commit = "a".repeat(40);
  const integrationCommit = "b".repeat(40);
  const base = "c".repeat(40);
  const attempt = {
    key: "run",
    state: "completed",
    why: "Build",
    base,
    commit,
    resultRev: 2,
    target: { model: "model", providerInstanceId: "provider" },
  };
  const binding = { attempt: attempt.key, commit };
  const integration = {
    commit: integrationCommit,
    head: integrationCommit,
    repo: "/checkout",
    branch: "main",
    clean: true,
    filesChanged: 0,
    containsWorker: true,
  };
  const destination = {
    repo: "/origin",
    branch: "main",
    head: integrationCommit,
    containsIntegration: true,
  };
  const snapshot = { commit, capturedAt: started, worker: null, integration, destination };
  const delivery = { ...binding, id: "build", op: "delivery", rev: 3, snapshot };
  const increment = {
    ...binding,
    resultRev: 2,
    status: "merged",
    group: null,
    integrationCommit,
    prUrl: "https://example.org/pull/1",
  };
  const retirement = { ...binding, id: "build", status: "removed", reason: "Clean" };
  function outcome(fields: object) {
    const task = {
      id: "build",
      title: "Build",
      state: "accepted",
      commit,
      attempts: [attempt],
      deps: [],
      checks: [],
      reviews: [],
      corrections: 0,
      rejections: 0,
      ...fields,
    };
    return teamTaskOutcome(decodeBoard(JSON.stringify({ ...board, tasks: [task] })).tasks[0]!);
  }
  expect(outcome({}).group).toBe("unverified");
  const review = {
    id: "build",
    title: "Review",
    role: "review",
    deps: [],
    host: "local",
    repository: "/checkout",
    branch: "main",
    base: commit,
    scope: "review",
    checks: "review",
    why: "Inspect",
    target: attempt.target,
  };
  expect(outcome({ assignment: review }).group).toBe("reviews");
  expect(outcome({ assignment: review, state: "planned" }).group).toBe("reviews");
  expect(outcome({ delivery, increment, retirement })).toMatchObject({
    group: "delivered",
    increment,
    retirement,
  });
  expect(outcome({ increment, retirement })).toMatchObject({
    group: "unverified",
    increment: null,
    retirement,
  });
  expect(outcome({ delivery: { ...delivery, rev: 2 } }).group).toBe("unverified");
  expect(
    outcome({ delivery: { ...delivery, snapshot: { ...snapshot, destination: null } } }).group,
  ).toBe("unverified");
  const unlinked = { ...snapshot, integration: { ...integration, containsWorker: false } };
  expect(outcome({ delivery: { ...delivery, snapshot: unlinked } }).group).toBe("unverified");
  const transfer = {
    base,
    expectedHead: base,
    commit: integrationCommit,
    tree: commit,
    actualTree: commit,
  };
  const transferred = {
    ...unlinked,
    worker: { ...integration, repo: "/worker", commit },
    transfer,
  };
  expect(outcome({ delivery: { ...delivery, snapshot: transferred } }).group).toBe("delivered");
  expect(
    outcome({
      delivery: {
        ...delivery,
        snapshot: { ...transferred, transfer: { ...transfer, actualTree: base } },
      },
    }).group,
  ).toBe("unverified");
  for (const fields of [{ attempt: "prior" }, { commit: base }]) {
    expect(
      outcome({
        delivery: { ...delivery, ...fields },
        increment: { ...increment, ...fields },
        retirement: { ...retirement, ...fields },
      }),
    ).toMatchObject({ group: "unverified", increment: null, retirement: null });
  }
  expect(outcome({ delivery, increment, retirement, stale: true })).toMatchObject({
    group: "deferred",
    increment: null,
    retirement: null,
  });
  expect(
    outcome({ delivery, increment: { ...increment, resultRev: 1 }, retirement: false }).increment,
  ).toBeNull();
  expect(
    outcome({
      delivery,
      increment: { ...increment, prUrl: "javascript:alert(1)" },
      retirement: { status: "removed" },
    }),
  ).toMatchObject({ increment: null, retirement: null });
});

it("revalidates authority, allowing only restrictions across progress in the same session", async () => {
  const { files, read, list } = fixture();
  const { snapshot } = await readTeamDashboard(read, project);
  if (!snapshot) throw Error("Missing legacy board");
  expect(await verifyTeamAction(read, project, snapshot, false)).toEqual(snapshot.board);
  files.set(root + "revision.txt", started + "/2");
  expect(await verifyTeamAction(read, project, snapshot, true)).toBeNull();
  files.set(root + "revision.txt", started + "/1");
  list(alpha, { ...alpha, id: "other" });
  expect(await verifyTeamAction(read, project, snapshot, false)).toBeNull();
  list(alpha);
  files.set(root + "board.json", JSON.stringify({ ...board, goal: "Restored" }));
  expect(await verifyTeamAction(read, project, snapshot, false)).toBeNull();
  const advanced = {
    ...board,
    revision: 2,
    history: [...board.history, { key: "note", at: started, payload: "{}" }],
  };
  files.set(root + "board.json", JSON.stringify(advanced));
  files.set(root + "revision.txt", started + "/2");
  expect(await verifyTeamAction(read, project, snapshot, false)).toBeNull();
  expect((await verifyTeamAction(read, project, snapshot, true))?.revision).toBe(2);
  const later = "2026-12-29T00:00:00.000Z";
  files.set(
    root + "board.json",
    JSON.stringify({ ...board, history: [{ ...board.history[0], at: later }] }),
  );
  files.set(root + "revision.txt", later + "/1");
  expect(await verifyTeamAction(read, project, snapshot, true)).toBeNull();
  const replacement = (await readTeamDashboard(read, project)).snapshot;
  if (!replacement) throw Error("Missing replacement");
  const seen = new Map<string, TeamVersion>();
  expect(acceptTeamVersion(seen, replacement)).toBe(true);
  expect(acceptTeamVersion(seen, snapshot)).toBe(false);
});

it("reads only the selected session's UTF-8 pages and rejects a mixed commit", async () => {
  const { files, read, list } = fixture();
  list(alpha, beta);
  const body = JSON.stringify({ ...board, ...beta, goal: "🧩".repeat(270000) });
  const paged = '{"pageHash":"' + fileContentRevision(body).split(":")[1] + '",' + body.slice(1);
  files.set(dir + "board.json", paged);
  const page = paged.slice((await read(dir + "board.json")).contents.length);
  files.set(dir + "board-1.txt", page);
  files.set(dir + "revision.txt", started + "/1");
  const { sessions } = await readTeamDashboard(read, project);
  const { snapshot } = await readTeamDashboard(read, project, sessions[1]);
  expect(snapshot?.board.lead).toBe("beta");
  files.set(dir + "board-1.txt", page.replace("🧩", "🚀"));
  expect((await readTeamDashboard(read, project, sessions[1])).snapshot).toBeNull();
});

it("recovers a lead that switched from a path to a project ID only after closing the old board", async () => {
  const { files, read, list } = fixture();
  const previous = { ...alpha, project: project.workspaceRoot, lead: beta.lead };
  files.set(root + "board.json", JSON.stringify({ ...board, ...previous }));
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta }));
  files.set(dir + "revision.txt", started + "/1");
  list(previous, beta);
  expect((await readTeamDashboard(read, project)).sessions).toEqual([]);
  files.set(root + "board.json", JSON.stringify({ ...board, ...previous, phase: "closed" }));
  const { sessions, snapshot } = await readTeamDashboard(read, project);
  expect(sessions).toEqual([
    { ...beta, phase: "open" },
    { ...previous, phase: "closed" },
  ]);
  const history = await readTeamDashboard(read, project, sessions[1]);
  expect(history.snapshot?.board.phase).toBe("closed");
  if (!snapshot) throw Error("Missing active board");
  expect(await verifyTeamAction(read, project, snapshot, true)).toEqual(snapshot.board);
  files.set(root + "revision.txt", started + "/2");
  expect(await verifyTeamAction(read, project, snapshot, true)).toBeNull();
  files.set(root + "revision.txt", started + "/1");
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta, phase: "closed" }));
  const closed = await readTeamDashboard(read, project, snapshot.session);
  expect(closed.snapshot?.session.id).toBe(beta.id);
  expect(closed.snapshot?.board.phase).toBe("closed");
  expect(await verifyTeamAction(read, project, snapshot, true)).toBeNull();
});

it("checks a markerless legacy board afresh even after another team creates an index", async () => {
  const { files, read, list } = fixture();
  files.delete(root + "revision.txt");
  const { snapshot } = await readTeamDashboard(read, project);
  if (!snapshot) throw Error("Missing pre-index board");
  files.set(root + "board.json", JSON.stringify({ ...board, goal: "Updated" }));
  expect(
    (await readTeamDashboard(read, project, snapshot.session, snapshot)).snapshot?.board.goal,
  ).toBe("Updated");
  expect(await verifyTeamAction(read, project, snapshot, false)).toBeNull();
  list(alpha, beta);
  const indexed = await readTeamDashboard(read, project, snapshot.session, snapshot);
  expect(indexed.snapshot?.board.goal).toBe("Updated");
  if (!indexed.snapshot) throw Error("Legacy board disappeared");
  expect(await verifyTeamAction(read, project, indexed.snapshot, false)).toEqual(
    indexed.snapshot.board,
  );
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta }));
  expect((await readTeamDashboard(read, project, indexed.sessions[1])).snapshot).toBeNull();
  let calls = 0;
  const changing = async (path: string) => {
    if (path === root + "board.json" && ++calls === 2) files.set(path, JSON.stringify(board));
    return read(path);
  };
  expect(await verifyTeamAction(changing, project, indexed.snapshot, false)).toBeNull();

  const legacyTasks = [
    {
      id: "a",
      title: "Draft report",
      deps: [],
      state: "planned",
      attempts: [],
      reviews: [],
      checks: [],
      corrections: 0,
      rejections: 0,
      stale: false,
    },
    {
      id: "b",
      title: "Publish report",
      deps: ["a"],
      state: "planned",
      attempts: [],
      reviews: [],
      checks: [],
      corrections: 0,
      rejections: 0,
      stale: false,
    },
  ];
  const legacyHistory = [
    { key: "old-init1", at: started, payload: JSON.stringify({ op: "init", goal: "Legacy" }) },
    { key: "old-plan2", at: started, payload: JSON.stringify({ op: "plan", tasks: legacyTasks }) },
  ];
  files.set(
    root + "board.json",
    JSON.stringify({ ...board, revision: 2, tasks: legacyTasks, history: legacyHistory }),
  );
  files.set(root + "revision.txt", started + "/2");
  const legacyPlanned = await readTeamDashboard(read, project, indexed.snapshot.session);
  expect(legacyPlanned.snapshot?.board.proposal).toBeUndefined();
  expect(legacyPlanned.snapshot && verifyTeamProposal(legacyPlanned.snapshot.board)).toBeNull();

  const approvedTasks = [
    {
      id: "a",
      title: "Draft report",
      deps: [] as string[],
      role: "implementation" as const,
      scope: "a",
      checks: "vp test",
      base: "a".repeat(40),
      repository: "/repo",
      branch: "main",
      host: "host",
      target: { providerInstanceId: "work", model: "gpt-5", options: {} },
      why: "Prepare draft",
      driverKind: "codex",
      writePaths: ["a"],
      reviewWorkflow: "pull-request" as const,
    },
    {
      id: "b",
      title: "Publish report",
      deps: ["a"],
      role: "implementation" as const,
      scope: "b",
      checks: "vp test",
      base: "a".repeat(40),
      repository: "/repo",
      branch: "main",
      host: "host",
      target: { providerInstanceId: "work", model: "gpt-5", options: {} },
      why: "Publish draft",
      driverKind: "codex",
      writePaths: ["b"],
    },
  ];
  const approvedDigest = teamProposalDigest(approvedTasks);
  files.set(
    root + "board.json",
    JSON.stringify({
      ...board,
      revision: 4,
      tasks: legacyTasks.map((t, index) => ({ ...t, assignment: approvedTasks[index] })),
      proposal: {
        key: "propose-3",
        status: "approved",
        tasks: approvedTasks,
        digest: approvedDigest,
        decisionKey: "approve-4",
        reason: "Owner approved",
      },
      history: [
        ...legacyHistory,
        { key: "propose-3", at: started, payload: JSON.stringify({ op: "propose" }) },
        {
          key: "approve-4",
          at: started,
          payload: JSON.stringify({ op: "approve", proposal: "propose-3" }),
        },
      ],
    }),
  );
  files.set(root + "revision.txt", started + "/4");
  const reapproved = await readTeamDashboard(read, project, indexed.snapshot.session);
  expect(reapproved.snapshot?.board.proposal?.status).toBe("approved");
  expect(reapproved.snapshot?.board.proposal?.tasks[0]?.reviewWorkflow).toBe("pull-request");
  expect(reapproved.snapshot && verifyTeamProposal(reapproved.snapshot.board)).toEqual({
    kind: "unbounded",
    proposalDigest: approvedDigest,
  });
});

it("keeps halt pending until the original and every follow-up settle", () => {
  const target = { providerInstanceId: "work", model: "grok-4.7" };
  const original = {
    key: "try",
    state: "stopping",
    why: "run",
    target,
    taskId: "one",
    cancellation: { status: "acknowledged" },
  };
  const followup = { taskId: "two", runId: "follow", cancellation: { status: "failed" } };
  const outcome = { status: "cancelled", source: "recovery", key: "verified" };
  function halted(state: string, first: object, second: object) {
    return decodeBoard(
      JSON.stringify({
        ...board,
        phase: "halt",
        tasks: [
          {
            id: "T",
            title: "Test",
            state,
            deps: [],
            corrections: 0,
            rejections: 0,
            checks: [],
            reviews: [],
            attempts: [{ ...original, state, ...first, followups: [{ ...followup, ...second }] }],
          },
        ],
      }),
    );
  }
  const stopping = halted("stopping", {}, {});
  expect(teamControl(stopping)).toEqual({ pending: 2, canResume: false });
  const partial = halted("stopping", {}, { outcome });
  expect(teamControl(partial)).toEqual({ pending: 1, canResume: false });
  expect(seatCount(partial)).toBe(2);
  expect(nativeRuns(partial.tasks[0]!.attempts[0]!)).toMatchObject([
    { pending: true, cancellation: "acknowledged" },
    { pending: false, outcome },
  ]);
  const done = halted("cancelled", { outcome: { ...outcome, source: "wake" } }, { outcome });
  expect(teamControl(done)).toEqual({ pending: 0, canResume: true });
  expect(seatCount(done)).toBe(1);
  const closed = { ...partial, phase: "closed" as const, external: 2 };
  expect(seatCount(closed)).toBe(0);
  expect(teamControl(closed)).toEqual({ pending: 0, canResume: false });
  expect(teamControl({ ...partial, phase: "pause" }).canResume).toBe(false);
});

it("keeps feedback scoped to the proposal and distinguishes progress from control confirmation", () => {
  const proposal = { key: "p", status: "pending", tasks: [], digest: "one" };
  const shown = decodeBoard(JSON.stringify({ ...board, proposal }));
  const progress = { ...shown, revision: 2 };
  expect(teamFeedbackKey(shown)).toBe(teamFeedbackKey(progress));
  expect(teamFeedbackKey(shown)).not.toBe(teamFeedbackKey({ ...shown, environment: "other" }));
  expect(teamFeedbackKey(shown)).not.toBe(
    teamFeedbackKey({ ...shown, proposal: { ...shown.proposal!, digest: "two" } }),
  );
  const paused = { ...progress, phase: "pause" as const };
  expect(pendingTeamRequest(paused, { kind: "pause", revision: 2 })).toBeNull();
  expect(
    pendingTeamRequest({ ...progress, phase: "halt" }, { kind: "halt", revision: 2 }),
  ).toBeNull();
  expect(pendingTeamRequest(paused, { kind: "resume", revision: 2 })).toBe("resume");
  expect(
    pendingTeamRequest({ ...paused, revision: 4 }, { kind: "resume", revision: 2 }),
  ).toBeNull();
  const request = { kind: "halt", revision: 1 } as const;
  expect(pendingTeamRequest(progress, request)).toBe("halt");
  expect(pendingTeamRequest({ ...progress, phase: "pause" }, request)).toBe("halt");
  expect(pendingTeamRequest({ ...progress, phase: "halt" }, request)).toBeNull();
  const resumed = decodeBoard(
    JSON.stringify({
      ...board,
      revision: 3,
      history: [
        ...shown.history,
        { at: started, key: "stop", payload: JSON.stringify({ op: "halt" }) },
        { at: started, key: "resume", payload: JSON.stringify({ op: "resume" }) },
      ],
    }),
  );
  expect(pendingTeamRequest(resumed, request)).toBeNull();
});

it("accepts only bounded counts from the selected session at the displayed revision", async () => {
  const { files, read, reads, list } = fixture();
  list(alpha, beta);
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta, external: 1 }));
  files.set(dir + "revision.txt", started + "/1");
  const { sessions } = await readTeamDashboard(read, project);
  const counts = {
    version: 1,
    environment: beta.environment,
    project: beta.project,
    lead: beta.lead,
    session: started,
    revision: 1,
    capturedAt: started,
    incidents: { total: 3, unresolved: 2, missed: 1 },
    tests: { passed: 1, failed: 1 },
  };
  files.set(dir + "supervision.json", JSON.stringify(counts));
  const selected = await readTeamDashboard(read, project, sessions[1]);
  expect(selected.summary).toEqual(counts);
  const legacyRecovery = { active: 1, overdue: 1, stalled: 1, waiting: 1, unknown: 1, missed: 0 };
  const recovery = { ...legacyRecovery, waitingAttempts: 2 };
  const budget = {
    deadline: "2026-12-28T01:00:00.000Z",
    remainingMs: 3_600_000,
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
  };
  for (const [cap, phase, seatsFree, valid] of [
    ["unlimited", "open", null, true],
    ["unlimited", "open", 0, false],
    ["unlimited", "pause", 0, true],
    ["unlimited", "halt", null, false],
    ["unlimited", "closed", 0, true],
    [25, "open", 23, true],
    [4, "open", null, false],
  ] as const) {
    const current = { ...board, ...beta, cap, phase, external: 1 };
    const seats = { ...budget, seatCap: cap, seatsOccupied: phase === "closed" ? 0 : 2, seatsFree };
    files.set(dir + "board.json", JSON.stringify(current));
    files.set(dir + "supervision.json", JSON.stringify({ ...counts, budget: seats }));
    const next = await readTeamDashboard(read, project, sessions[1]);
    expect(next.snapshot?.board.cap).toBe(cap);
    expect(next.summary).toEqual(valid ? { ...counts, budget: seats } : null);
  }
  for (const cap of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "10", "auto", null]) {
    files.set(dir + "board.json", JSON.stringify({ ...board, ...beta, cap }));
    const next = await readTeamDashboard(read, project, sessions[1]);
    expect(next.unavailable).toBe(true);
    expect(next.snapshot).toBeNull();
  }
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta, external: 1 }));
  files.set(
    dir + "supervision.json",
    JSON.stringify({ ...counts, recovery: legacyRecovery, budget }),
  );
  expect(
    (await readTeamDashboard(read, project, selected.selected, selected.snapshot)).summary,
  ).toEqual({
    ...counts,
    recovery: legacyRecovery,
    budget,
  });
  files.set(
    dir + "supervision.json",
    JSON.stringify({ ...counts, recovery: { ...legacyRecovery, waitingAttempts: 0 }, budget }),
  );
  expect(
    (await readTeamDashboard(read, project, selected.selected, selected.snapshot)).summary,
  ).toEqual({
    ...counts,
    recovery: { ...legacyRecovery, waitingAttempts: 0 },
    budget,
  });
  files.set(dir + "supervision.json", JSON.stringify({ ...counts, recovery, budget }));
  expect(
    (await readTeamDashboard(read, project, selected.selected, selected.snapshot)).summary,
  ).toEqual({
    ...counts,
    recovery,
    budget,
  });
  files.set(
    dir + "supervision.json",
    JSON.stringify({ ...counts, recovery, budgetUnavailable: true }),
  );
  expect(
    (await readTeamDashboard(read, project, selected.selected, selected.snapshot)).summary,
  ).toEqual({
    ...counts,
    recovery,
    budgetUnavailable: true,
  });
  for (const change of [
    { environment: "other" },
    { lead: "alpha" },
    { project: "/repo" },
    { session: "old" },
    { revision: 2 },
    { capturedAt: "invalid" },
    { incidents: { total: 1, unresolved: 0, missed: 2 } },
    { tests: { passed: 0, failed: -1 } },
    { tests: { passed: Number.MAX_SAFE_INTEGER + 1, failed: 0 } },
    { recovery: { ...recovery, stalled: -1 } },
    { recovery: { ...recovery, waitingAttempts: -1 } },
    { recovery: { ...recovery, waitingAttempts: 1.5 } },
    { recovery: { ...recovery, waitingAttempts: null } },
    { recovery: { ...recovery, waitingAttempts: "1" } },
    { recovery: { ...recovery, waitingAttempts: [{ id: "u", attempt: "try" }] } },
    { recovery: { ...recovery, waitingAttempts: Number.MAX_SAFE_INTEGER + 1 } },
    { recovery: { ...recovery, extra: 0 } },
    { budget: { ...budget, cost: 0 } },
    { budget: { ...budget, providerCapacity: 4 } },
    { budget: { ...budget, remainingMs: 1000 } },
    { budget: { ...budget, expired: true } },
    {
      budget: {
        ...budget,
        deadline: null,
        remainingMs: null,
        maxLaunches: null,
        launchesRemaining: null,
      },
    },
    { budget: { ...budget, launchesRemaining: 3 } },
    { budget: { ...budget, seatCap: 5, seatsFree: 3 } },
    { budget: { ...budget, seatsOccupied: 1, seatsFree: 3 } },
    { budget, budgetUnavailable: true },
    { private: "hidden" },
  ]) {
    files.set(dir + "supervision.json", JSON.stringify({ ...counts, ...change }));
    const next = await readTeamDashboard(read, project, selected.selected, selected.snapshot);
    expect(next.summary).toBeNull();
    expect(next.snapshot).toBe(selected.snapshot);
  }
  files.set(dir + "supervision.json", JSON.stringify({ ...counts, recovery, budget }));
  files.set(
    dir + "board.json",
    JSON.stringify({
      ...board,
      ...beta,
      revision: 2,
      history: [...board.history, { key: "progress", at: started, payload: "{}" }],
    }),
  );
  files.set(dir + "revision.txt", started + "/2");
  const advanced = await readTeamDashboard(read, project, selected.selected, selected.snapshot);
  expect(advanced.snapshot?.board.revision).toBe(2);
  expect(advanced.summary).toBeNull();
  files.set(dir + "board.json", JSON.stringify({ ...board, ...beta }));
  files.set(dir + "revision.txt", started + "/1");
  files.set(dir + "supervision.json", " ".repeat(4096) + JSON.stringify(counts));
  expect((await readTeamDashboard(read, project, selected.selected)).summary).toBeNull();
  expect(new Set(reads)).toEqual(
    new Set([index, dir + "board.json", dir + "revision.txt", dir + "supervision.json"]),
  );
});

it("requires the exact advertised Cursor instance, model and typed options for Grok Build", () => {
  const provider = decodeServerProvider({
    instanceId: "work",
    driver: "cursor",
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    checkedAt: started,
    auth: { status: "authenticated" },
    models: [
      {
        slug: "grok-4.7",
        name: "Grok",
        isCustom: false,
        aliases: ["grok"],
        capabilities: {
          optionDescriptors: [{ type: "boolean", id: "fast", label: "Fast" }],
        },
      },
    ],
  });
  const target = { providerInstanceId: "work", model: "grok-4.7", options: { fast: false } };
  expect(teamProviderStatus([provider], target)).toBe("grokBuild");
  expect(teamProviderStatus([provider], target, "grok")).toBe("unavailable");
  expect(teamProviderStatus([provider, provider], target)).toBe("unavailable");
  expect(teamProviderStatus([{ ...provider, auth: { status: "unknown" } }], target)).toBe(
    "grokUnknownAuth",
  );
  expect(teamProviderStatus([{ ...provider, modelsRetained: true }], target)).toBe("unavailable");
  expect(teamProviderStatus([provider], { ...target, model: "grok" })).toBe("unverified");
  expect(teamProviderStatus([provider], { ...target, options: { fast: "false" } })).toBe(
    "unverified",
  );
  expect(teamProviderStatus([provider], { ...target, providerInstanceId: "other" })).toBe(
    "unavailable",
  );
});

it("binds decisions to the exact session, assignments, settings and limits", () => {
  // Core serializes assignment keys with providerInstanceId before model; preserve raw digest across decodeBoard.
  const coreAssignment = {
    id: "u",
    title: "Supervision UI",
    deps: [],
    role: "implementation" as const,
    scope: ["apps/web"],
    checks: ["vp test"],
    base: "a".repeat(40),
    repository: "/repo",
    branch: "main",
    host: "host",
    target: { providerInstanceId: "work", model: "gpt-5", options: { fast: true } },
    why: "Implement dashboard limits",
    driverKind: "codex",
  };
  const tasks = [coreAssignment];
  const proposalDigest = teamProposalDigest(tasks);
  const rawLimits = { deadline: "2028-02-29T06:00:00Z", maxLaunches: 3 };
  const normalizedLimits = { deadline: "2028-02-29T06:00:00.000Z", maxLaunches: 3 };
  const limitsDigest = teamLimitsDigest(board, {
    key: "p1",
    digest: proposalDigest,
    limits: rawLimits,
  });
  if (!limitsDigest) throw Error("Expected limitsDigest");
  const bounded = decodeBoard(
    JSON.stringify({
      ...board,
      revision: 2,
      proposal: {
        key: "p1",
        status: "pending",
        tasks,
        digest: proposalDigest,
        limits: rawLimits,
        limitsDigest,
      },
      history: [
        ...board.history,
        { key: "p1", at: "2026-12-28T00:05:00.000Z", payload: JSON.stringify({ op: "propose" }) },
      ],
    }),
  );
  expect(isTeamBoardBounded(bounded)).toBe(false);
  expect(verifyTeamProposal(bounded)).toEqual({
    kind: "bounded",
    session: started,
    proposalDigest,
    limitsDigest,
    limits: normalizedLimits,
  });
  for (const op of ["approve", "reject"] as const) {
    const message = proposalDecisionMessage(bounded, op);
    expect(message).toContain(`session ${JSON.stringify(started)}`);
    expect(message).toContain(`proposalDigest ${JSON.stringify(proposalDigest)}`);
    expect(message).toContain(`limitsDigest ${JSON.stringify(limitsDigest)}`);
  }
  const settings = {
    policy: { mode: "adaptive", concurrency: "auto" },
    unattended: true,
    exclude: { providers: ["other"], models: ["unused"] },
    deliveryMode: "pr-only",
    upgrade: false,
  };
  const settingsHash = (value: unknown) =>
    fileContentRevision(
      JSON.stringify([
        board.environment,
        board.project,
        board.lead,
        started,
        "p1",
        proposalDigest,
        value,
      ]),
    ).split(":")[1]!;
  const settingsDigest = settingsHash(settings);
  const configured = {
    key: "p1",
    status: "pending",
    tasks,
    digest: proposalDigest,
    settings,
    settingsDigest,
  };
  const readProposal = (proposal: unknown) => decodeBoard(JSON.stringify({ ...board, proposal }));
  const settingsOnly = readProposal(configured);
  const both = readProposal({ ...configured, limits: rawLimits, limitsDigest });
  expect(teamFeedbackKey(both)).not.toBe(teamFeedbackKey(bounded));
  for (const op of ["approve", "reject"] as const) {
    for (const current of [settingsOnly, both]) {
      const message = proposalDecisionMessage(current, op);
      expect(message).toContain(`session "${started}"`);
      expect(message).toContain(`proposalDigest "${proposalDigest}"`);
      expect(message).toContain(`settingsDigest "${settingsDigest}"`);
      if (current === both) expect(message).toContain(`limitsDigest "${limitsDigest}"`);
      else expect(message).not.toContain("limitsDigest");
    }
  }
  const missing = { ...configured, settings: undefined, settingsDigest: undefined };
  const unknown = { ...settings, policy: { ...settings.policy, maxCost: 0 } };
  const invalid = { ...settings, policy: { mode: "bounded", concurrency: 1 } };
  for (const changed of [
    { ...settingsOnly, environment: "different" },
    {
      ...settingsOnly,
      history: [{ ...board.history[0]!, at: "2026-12-29T00:00:00.000Z" }] as const,
    },
    { ...readProposal(missing), settingsDigest },
    decodeBoard(
      JSON.stringify({
        ...board,
        proposal: missing,
        history: [
          ...board.history,
          { key: "p1", at: started, payload: JSON.stringify({ op: "propose", unattended: true }) },
        ],
      }),
    ),
    readProposal({ ...configured, key: "p2" }),
    readProposal({ ...configured, tasks: [] }),
    readProposal({ ...configured, settings: undefined }),
    readProposal({ ...configured, settingsDigest: undefined }),
    readProposal({ ...configured, settings: { ...settings, unattended: false } }),
    readProposal({ ...configured, settings: unknown, settingsDigest: settingsHash(unknown) }),
    readProposal({ ...configured, settings: invalid, settingsDigest: settingsHash(invalid) }),
    readProposal({ ...configured, limits: rawLimits, limitsDigest: "stale" }),
    readProposal({ ...configured, limits: rawLimits, limitsDigest, settingsDigest: "stale" }),
  ]) {
    expect(proposalDecisionMessage(changed, "approve")).toBeNull();
    expect(proposalDecisionMessage(changed, "reject")).toBeNull();
  }
  expect(proposalDecisionMessage(readProposal(missing), "approve")).toContain(proposalDigest);
  expect(proposalDecisionMessage({ ...bounded, phase: "pause" }, "approve")).toBeNull();
  expect(proposalDecisionMessage({ ...bounded, phase: "pause" }, "reject")).toContain(limitsDigest);

  for (const invalid of [
    { ...bounded, environment: "other" },
    { ...bounded, proposal: { ...bounded.proposal!, limitsDigest: undefined } },
    { ...bounded, proposal: { ...bounded.proposal!, limits: undefined } },
    { ...bounded, proposal: { ...bounded.proposal!, limitsDigest: "tampered" } },
    { ...bounded, proposal: { ...bounded.proposal!, limits: { maxLaunches: 4 } } },
    { ...bounded, proposal: { ...bounded.proposal!, limits: { maxLaunches: 3, extra: 1 } } },
    { ...bounded, proposal: { ...bounded.proposal!, tasks: [] } },
    decodeBoard(
      JSON.stringify({
        ...board,
        budget: { key: "p0", limits: normalizedLimits, limitsDigest },
        proposal: { key: "p2", status: "pending", tasks, digest: proposalDigest },
      }),
    ),
  ]) {
    expect(verifyTeamProposal(invalid)).toEqual({ kind: "unverifiable" });
    expect(proposalDecisionMessage(invalid, "approve")).toBeNull();
    expect(proposalDecisionMessage(invalid, "reject")).toBeNull();
  }

  const unfundedUnbounded = decodeBoard(
    JSON.stringify({
      ...board,
      proposal: { key: "p3", status: "pending", tasks, digest: proposalDigest },
    }),
  );
  expect(
    proposalDecisionMessage(unfundedUnbounded, "approve", { budgetUnavailable: true }),
  ).toBeNull();

  const approvedBoard = decodeBoard(
    JSON.stringify({
      ...board,
      revision: 3,
      proposal: { ...bounded.proposal, status: "approved", decisionKey: "d1" },
      history: [
        ...bounded.history,
        {
          key: "d1",
          at: "2026-12-28T00:06:00.000Z",
          payload: JSON.stringify({ op: "approve", proposal: "p1", limitsDigest }),
        },
      ],
    }),
  );
  expect(isTeamBoardBounded(approvedBoard)).toBe(true);
  expect(lastTeamConfirmation(approvedBoard)).toEqual({
    revision: 3,
    at: "2026-12-28T00:06:00.000Z",
    directive: { op: "approve", revision: 3, at: "2026-12-28T00:06:00.000Z" },
  });
});

it("displays only complete evaluation decisions for the current independent attempts and findings", () => {
  const adaptive = { limit: "unlimited", teamLimit: null } as const;
  expect(correctionLimit(adaptive)).toBe("unlimited");
  expect(correctionLimit({ ...adaptive, teamLimit: 0 })).toBe(0);
  expect(correctionLimit({ limit: 2, teamLimit: "unlimited" })).toBe(2);
  expect(correctionLimit({ limit: 2, teamLimit: "unlimited" }, 5)).toBe(5);
  const commit = "e".repeat(40);
  const task = (
    id: string,
    role: string,
    driverKind: string,
    deps: string[],
    resultRev: number,
  ) => {
    const target = { providerInstanceId: driverKind, model: "model" };
    const assignment = {
      id,
      title: id,
      role,
      driverKind,
      target,
      deps,
      host: "host",
      repository: "/repo",
      branch: "main",
      base: commit,
      scope: "index",
      checks: "test",
      why: "index",
    };
    return {
      id,
      title: id,
      assignment,
      deps,
      commit,
      state: "accepted",
      checks: [],
      reviews: [],
      corrections: 0,
      rejections: 0,
      pins: Object.fromEntries(deps.map((dep) => [dep, commit])),
      attempts: [
        { state: "completed", key: id + "-1", target, driverKind, commit, resultRev, why: "index" },
      ],
    };
  };
  const author = {
    ...task("build", "implementation", "codex", [], 2),
    reviews: [
      {
        key: "verdict",
        commit,
        rev: 5,
        attempt: "build-1",
        reviewerAttempt: "check-1",
        reject: true,
        proof: "Reproduced",
        findings: ["a"],
        reviewEvidence: { version: 1, items: [{ id: "a" }, { id: "b" }] },
      },
    ],
  };
  const review = task("check", "review", "claudeAgent", ["build"], 4);
  const evaluator = task("weigh", "evaluation", "antigravity", ["check"], 6);
  const decisions = [
    { id: "a", decision: "fix-now", reason: "No recovery" },
    { id: "b", decision: "dismiss", reason: "No impact" },
  ];
  const complete = {
    commit,
    status: "complete",
    reviewerAttempt: "check-1",
    evaluatorAttempt: "weigh-1",
    decisions,
  };
  function result(evaluation: unknown, overrides: object = {}) {
    const data = decodeBoard(
      JSON.stringify({
        ...board,
        revision: 7,
        tasks: [author, { ...review, evaluation }, { ...evaluator, ...overrides }],
      }),
    );
    const assignments = data.tasks.map((t) => t.assignment!);
    expect(reviewAssignments(assignments[0]!, assignments)[0]?.evaluators).toEqual([
      assignments[2],
    ]);
    expect(teamTaskOutcome(data.tasks[2]!).group).toBe("reviews");
    return teamEvaluation(data.tasks[1]!, data.tasks);
  }
  expect(result(complete)).toMatchObject({ status: "complete", decisions });
  expect(result({ ...complete, status: "pending" })).toMatchObject({
    status: "pending",
    decisions: [],
  });
  for (const invalid of [
    { commit: "a".repeat(40) },
    { reviewerAttempt: "old" },
    { evaluatorAttempt: "old" },
    { decisions: decisions.slice(0, 1) },
    { decisions: [decisions[0], decisions[0]] },
    { decisions: [decisions[0], { ...decisions[1], reason: " " }] },
  ])
    expect(result({ ...complete, ...invalid })).toMatchObject({
      status: "unavailable",
      decisions: [],
    });
  // Core invalidates the review for scheduling as soon as the worker is blocked.
  const blocked = (changes: object = {}) => {
    const data = decodeBoard(
      JSON.stringify({
        ...board,
        revision: 7,
        tasks: [
          { ...author, state: "blocked" },
          {
            ...review,
            state: "stale",
            stale: true,
            evaluation: {
              ...complete,
              worker: "build",
              attempt: "build-1",
              resultRev: 2,
              review: "verdict",
              reviewerRev: 4,
              task: "weigh",
              ...changes,
            },
          },
          evaluator,
        ],
      }),
    );
    return teamEvaluation(data.tasks[1]!, data.tasks);
  };
  expect(blocked()).toMatchObject({ status: "complete", decisions });
  expect(blocked({ status: "pending" })).toMatchObject({ status: "pending", decisions: [] });
  for (const changed of [
    { review: "prior" },
    { attempt: "old" },
    { resultRev: 1 },
    { reviewerRev: 3 },
    { task: "other" },
  ])
    expect(blocked(changed)?.status).toBe("unavailable");
  expect(result(complete, { stale: true })?.status).toBe("unavailable");
  expect(result(complete, { pins: { check: "b".repeat(40) } })?.status).toBe("unavailable");
  expect(
    result(complete, { attempts: [{ ...evaluator.attempts[0], driverKind: "codex" }] })?.status,
  ).toBe("unavailable");
});
