import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { expect, it } from "vite-plus/test";

import {
  acceptTeamVersion,
  readTeamDashboard,
  verifyTeamAction,
  type TeamVersion,
} from "./teamlead.ts";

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
  expect(reads).toEqual([index, root + "revision.txt"]);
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
  expect(sessions).toEqual([beta]);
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
});
