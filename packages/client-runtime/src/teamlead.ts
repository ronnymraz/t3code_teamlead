import type { ServerProvider } from "@t3tools/contracts/server";
import { TeamLeadWorkflow, type ProjectReadFileResult } from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { isAbsolutePath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

const maybe = Schema.optional(Schema.String);
const evidence = Schema.Struct({
  rev: Schema.optional(Schema.Number),
  key: Schema.String,
  attempt: Schema.String,
  commit: Schema.String,
  proof: Schema.String,
  reviewer: maybe,
  reviewerAttempt: maybe,
  findings: Schema.optional(Schema.Array(Schema.Unknown)),
  reviewEvidence: Schema.optional(Schema.Unknown),
  reject: Schema.optional(Schema.Boolean),
  pass: Schema.optional(Schema.Boolean),
});
const options = Schema.optional(
  Schema.Union([
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ]),
);
const target = Schema.Struct({ model: Schema.String, providerInstanceId: Schema.String, options });
const textList = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const taskId = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const assignment = Schema.Struct({
  id: taskId,
  title: Schema.String,
  role: Schema.Literals(["implementation", "review", "evaluation"]),
  deps: Schema.Array(taskId),
  host: Schema.String,
  repository: Schema.String,
  branch: Schema.String,
  base: Schema.String,
  target,
  scope: textList,
  driverKind: maybe,
  writePaths: Schema.optional(Schema.Array(Schema.String)),
  deliveryGroup: maybe,
  leadIntegration: Schema.optional(Schema.Boolean),
  reviewWorkflow: Schema.optional(TeamLeadWorkflow),
  checks: textList,
  why: Schema.String,
});
const proposalLimits = Schema.StructWithRest(
  Schema.Struct({
    deadline: maybe,
    maxLaunches: Schema.optional(Schema.Number),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const proposal = Schema.Struct({
  digest: maybe,
  decisionKey: maybe,
  limits: Schema.optional(Schema.NullOr(proposalLimits)),
  limitsDigest: maybe,
  // Core hashes settings in JSON insertion order. Validate without rebuilding the digest input.
  settings: Schema.optional(Schema.Unknown),
  settingsDigest: maybe,
  key: Schema.String,
  status: Schema.Literals(["pending", "approved", "rejected"]),
  tasks: Schema.Array(assignment),
  reason: maybe,
});
const checkout = {
  repo: Schema.String,
  branch: Schema.NullOr(Schema.String),
  commit: Schema.String,
  head: Schema.String,
  clean: Schema.NullOr(Schema.Boolean),
  filesChanged: Schema.NullOr(Schema.Number),
};
const delivery = Schema.Struct({
  rev: Schema.optional(Schema.Number),
  op: maybe,
  id: maybe,
  attempt: Schema.String,
  commit: Schema.String,
  snapshot: Schema.Struct({
    commit: maybe,
    capturedAt: Schema.String,
    transfer: Schema.optional(Schema.Unknown),
    worker: Schema.NullOr(Schema.Struct(checkout)),
    integration: Schema.Struct({ ...checkout, containsWorker: Schema.NullOr(Schema.Boolean) }),
    destination: Schema.NullOr(
      Schema.Struct({
        repo: Schema.String,
        branch: Schema.String,
        head: Schema.optional(Schema.NullOr(Schema.String)),
        containsIntegration: Schema.NullOr(Schema.Boolean),
      }),
    ),
  }),
});
const nativeRun = {
  taskId: maybe,
  runId: maybe,
  cancellation: Schema.optional(Schema.Struct({ status: Schema.String })),
  outcome: Schema.optional(
    Schema.Struct({
      status: Schema.Literals(["completed", "failed", "interrupted", "cancelled"]),
      source: Schema.Literals(["wake", "recovery", "reply"]),
      key: Schema.NonEmptyString,
    }),
  ),
};
const attempt = Schema.Struct({
  ...nativeRun,
  followups: Schema.optional(Schema.Array(Schema.Struct(nativeRun))),
  host: maybe,
  driverKind: maybe,
  proposal: maybe,
  limitsDigest: maybe,
  launch: maybe,
  clientRequestId: maybe,
  resultRev: Schema.optional(Schema.Number),
  base: Schema.optional(Schema.NullOr(Schema.String)),
  key: Schema.String,
  state: Schema.String,
  why: maybe,
  lead: maybe,
  branch: maybe,
  executedModel: maybe,
  actualOptions: options,
  childThreadId: Schema.optional(ThreadId),
  remoteChild: Schema.optional(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  result: maybe,
  commit: maybe,
  target,
});
const limit = Schema.Union([Schema.Number, Schema.Literal("unlimited")]);
const identifier = Schema.String.check(Schema.isTrimmed(), Schema.isPattern(/^[^\x00-\x1f\x7f]+$/));
const binding = {
  environment: identifier,
  project: identifier,
  lead: identifier.pipe(Schema.decodeTo(ThreadId)),
};
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positiveCount = Schema.Int.check(Schema.isGreaterThan(0));
const seatCap = Schema.Union([positiveCount, Schema.Literal("unlimited")]);
const recoveryCounts = Schema.Struct({
  active: count,
  overdue: count,
  stalled: count,
  waiting: count,
  waitingAttempts: Schema.optional(count),
  unknown: count,
  missed: count,
});
const budgetSnapshot = Schema.Struct({
  deadline: Schema.NullOr(Schema.String),
  remainingMs: Schema.NullOr(count),
  expired: Schema.Boolean,
  maxLaunches: Schema.NullOr(count),
  launchesUsed: count,
  launchesReserved: count,
  launchesRemaining: Schema.NullOr(count),
  seatsOccupied: count,
  seatCap,
  seatsFree: Schema.NullOr(count),
  providerCapacity: Schema.Null,
  cost: Schema.Null,
});
const summary = Schema.Struct({
  version: Schema.Literal(1),
  ...binding,
  session: Schema.String,
  revision: count,
  capturedAt: Schema.String,
  incidents: Schema.Struct({ total: count, unresolved: count, missed: count }),
  tests: Schema.Struct({ passed: count, failed: count }),
  recovery: Schema.optional(recoveryCounts),
  budget: Schema.optional(budgetSnapshot),
  budgetUnavailable: Schema.optional(Schema.Boolean),
});
export type TeamSupervisionSummary = typeof summary.Type;
const parseSummary = Schema.decodeUnknownSync(Schema.fromJsonString(summary), {
  onExcessProperty: "error",
});
const boardBudget = Schema.StructWithRest(
  Schema.Struct({
    key: maybe,
    decisionKey: maybe,
    digest: maybe,
    limitsDigest: maybe,
    limits: Schema.optional(Schema.NullOr(proposalLimits)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const board = Schema.Struct({
  version: Schema.Literal(2),
  // The reader strips the exact verified prefix. Any remaining hash is malformed or duplicated.
  pageHash: Schema.optional(Schema.Never),
  ...binding,
  goal: Schema.String,
  proposal: Schema.optional(proposal),
  settingsDigest: maybe,
  budget: Schema.optional(Schema.NullOr(boardBudget)),
  revision: Schema.Number,
  phase: Schema.Literals(["open", "pause", "halt", "closed"]),
  external: count,
  cap: seatCap,
  limit,
  teamLimit: Schema.NullOr(limit),
  tasks: Schema.Array(
    Schema.Struct({
      id: taskId,
      assignment: Schema.optional(assignment),
      delivery: Schema.optional(delivery),
      increment: Schema.optional(Schema.Unknown),
      retirement: Schema.optional(Schema.Unknown),
      stale: Schema.optional(Schema.Boolean),
      resolved: Schema.optional(Schema.Array(Schema.String)),
      title: Schema.String,
      state: Schema.String,
      question: Schema.optional(Schema.NullOr(Schema.String)),
      deps: Schema.Array(Schema.String),
      commit: maybe,
      hold: Schema.optional(Schema.Boolean),
      allowance: Schema.optional(limit),
      pins: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      evaluation: Schema.optional(Schema.Unknown),
      corrections: Schema.Number,
      rejections: Schema.Number,
      attempts: Schema.Array(attempt),
      checks: Schema.Array(evidence),
      reviews: Schema.Array(evidence),
      clarifications: Schema.optional(Schema.Array(evidence)),
    }),
  ),
  history: Schema.NonEmptyArray(
    Schema.Struct({ at: Schema.String, key: Schema.String, payload: Schema.String }),
  ),
});
export type TeamBoard = typeof board.Type;
const digest = (value: string) => fileContentRevision(value).split(":")[1] ?? "";
const decodeBoardJson = Schema.decodeUnknownSync(Schema.fromJsonString(board));
// Schema decoding reorders struct keys; retain the raw JSON task array hash for Core digest checks.
const rawProposalTaskDigests = new WeakMap<readonly unknown[], string>();
export function decodeBoard(input: unknown): TeamBoard {
  const decoded = decodeBoardJson(input);
  // Core records a lead integration directly, without a worker reservation reason.
  for (const task of decoded.tasks) {
    for (const run of task.attempts) {
      if (
        run.why === undefined &&
        !(
          task.assignment?.leadIntegration &&
          task.assignment.role === "implementation" &&
          run.lead === decoded.lead
        )
      )
        throw new Error("Missing TeamLead worker attempt reason");
    }
  }
  if (decoded.proposal && typeof input === "string") {
    const raw = JSON.parse(input) as { proposal?: { tasks?: unknown } };
    if (Array.isArray(raw.proposal?.tasks))
      rawProposalTaskDigests.set(
        decoded.proposal.tasks,
        digest(JSON.stringify(raw.proposal.tasks)),
      );
  }
  return decoded;
}
const root = ".teamlead/v2/";
const indexPath = root + "sessions.json";
const session = Schema.Struct({
  id: Schema.String,
  ...binding,
  phase: Schema.optional(board.fields.phase),
});
export type TeamSession = typeof session.Type;
type Project = { environmentId: string; id: string; workspaceRoot: string };
type ReadFile = (path: string) => Promise<ProjectReadFileResult>;
const parseIndex = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(2), sessions: Schema.Array(Schema.Unknown) }),
  ),
);
const parseRow = Schema.decodeUnknownOption(session);
const bytes = (text: string) => new TextEncoder().encode(text).length;

function isUtcIsoMillis(value: string) {
  try {
    return (
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
      DateTime.formatIso(DateTime.makeUnsafe(value)) === value
    );
  } catch {
    return false;
  }
}

function matchesProject(p: Project, row: TeamSession) {
  return (
    row.environment === p.environmentId && (row.project === p.id || row.project === p.workspaceRoot)
  );
}
function sameSession(a: TeamSession, b: TeamSession) {
  return (
    a.id === b.id && a.lead === b.lead && a.environment === b.environment && a.project === b.project
  );
}

function bindingId({ environment, project, lead }: TeamSession) {
  return digest(JSON.stringify([environment, project, lead]));
}

function directory(row: TeamSession) {
  const { id } = row;
  if (id === "legacy") return root;
  if (id !== bindingId(row)) throw Error(indexPath);
  return root + "sessions/" + id + "/";
}

async function readSmall(read: ReadFile, path: string, max: number) {
  const file = await read(path);
  if (
    file.readOnly ||
    file.truncated ||
    file.byteLength > max ||
    file.byteLength !== bytes(file.contents)
  )
    throw Error(path);
  return file.exists === false ? null : file.contents;
}

async function readIndex(read: ReadFile, p: Project, cached?: TeamSnapshot | null) {
  const text = await readSmall(read, indexPath, 256 * 1024);
  if (text === null) return null;
  const rows = parseIndex(text).sessions;
  const ids = new Set<string>();
  const duplicateIds = new Set<string>();
  const blocked = new Set<string>();
  const byLead = new Map<string, TeamSession[]>();
  let invalid = false;
  for (const row of rows) {
    // An incomplete row can still make a location or lead ambiguous.
    if (typeof row === "object" && row && "id" in row && typeof row.id === "string") {
      if (ids.has(row.id)) duplicateIds.add(row.id);
      ids.add(row.id);
    }
    const entry = parseRow(row);
    if (
      entry._tag === "None" ||
      (entry.value.id !== "legacy" && entry.value.id !== bindingId(entry.value))
    ) {
      invalid = true;
      if (typeof row === "object" && row && "lead" in row && typeof row.lead === "string")
        blocked.add(row.lead);
      continue;
    }
    const item = entry.value;
    if (!matchesProject(p, item)) continue;
    const group = byLead.get(item.lead);
    if (group) group.push(item);
    else byLead.set(item.lead, [item]);
  }
  const sessions: TeamSession[] = [];
  for (const [lead, group] of byLead) {
    const [first, second] = group;
    if (!first || blocked.has(lead) || group.some((item) => duplicateIds.has(item.id))) {
      invalid = true;
    } else if (!second) {
      sessions.push(first);
    } else if (group.length === 2 && first.project !== second.project) {
      // A lead can move from a workspace path to a project ID. Only closed
      // boards may share the lead with another selectable board.
      const pair = await Promise.all(
        group.map(async (item) => {
          const snapshot = await loadBoard(read, p, item, cached);
          return snapshot?.board;
        }),
      ).catch(() => null);
      const [a, b] = pair ?? [];
      if (!a || !b || (a.phase !== "closed" && b.phase !== "closed")) invalid = true;
      else sessions.push({ ...first, phase: a.phase }, { ...second, phase: b.phase });
    } else invalid = true;
  }
  return { sessions, invalid };
}

async function defaultSession(read: ReadFile, p: Project, sessions: TeamSession[]) {
  if (sessions.length === 1) return sessions[0] ?? null;
  const candidates = sessions.filter((item) => item.phase !== "closed");
  const candidate = candidates[0];
  if (!candidate?.phase || candidates.length !== 1) return null;
  // Only on initial auto-selection: a stale closed hint could hide a second live team.
  // Check one peer at a time so we never retain a project full of historical boards.
  for (const [index, peer] of sessions.entries()) {
    if (peer === candidate) continue;
    const history = await loadBoard(read, p, peer).catch(() => null);
    if (!history) return null;
    if (history.board.phase !== "closed") {
      sessions[index] = { ...peer, phase: history.board.phase };
      return null;
    }
  }
  return candidate;
}

export interface TeamSnapshot {
  session: TeamSession;
  board: TeamBoard;
  hash: string;
}

export interface TeamVersion {
  started: string;
  revision: number;
  hash: string;
}

// Remember only the latest version per binding, never the full boards of inactive sessions.
export function acceptTeamVersion(seen: Map<string, TeamVersion>, snapshot: TeamSnapshot) {
  const { board, hash } = snapshot;
  const started = board.history[0].at;
  const previous = seen.get(snapshot.session.id);
  if (
    previous &&
    (started < previous.started ||
      (started === previous.started &&
        (board.revision < previous.revision ||
          (board.revision === previous.revision && hash !== previous.hash))))
  )
    return false;
  seen.set(snapshot.session.id, { started, revision: board.revision, hash });
  return true;
}

const teamMarker = (data: TeamBoard) => data.history[0].at + "/" + data.revision;
export async function teamMarkerMatches(read: ReadFile, snapshot: TeamSnapshot, fresh = false) {
  const marker = await readSmall(read, directory(snapshot.session) + "revision.txt", 64);
  if (marker !== null) return marker === teamMarker(snapshot.board);
  // Starting another team indexes the original board without rewriting it.
  // Only a fresh, stable, single-file legacy board can predate markers.
  if (!fresh || snapshot.session.id !== "legacy") return false;
  const body = await readSmall(read, root + "board.json", 1024 * 1024);
  return body !== null && fileContentRevision(body) === snapshot.hash;
}

async function readSnapshot(
  read: ReadFile,
  p: Project,
  selected: TeamSession | null,
): Promise<TeamSnapshot | null> {
  const dir = selected ? directory(selected) : root;
  const path = dir + "board.json";
  const file = await read(path);
  if (file.readOnly || file.byteLength > 8 * 1024 * 1024) throw Error(path);
  if (file.exists === false) return null;
  let text = file.contents;
  let length = bytes(text);
  const header = /^\{"pageHash":"([a-f0-9]{64})",/.exec(text);
  if (file.truncated) {
    if (!header) throw Error(path);
    for (let page = 1; length < file.byteLength && page <= 8; page++) {
      const part = await readSmall(read, dir + "board-" + page + ".txt", 1024 * 1024);
      if (!part) throw Error(path);
      length += bytes(part);
      text += part;
    }
  }
  if (length !== file.byteLength) throw Error(path);
  const body = header ? "{" + text.slice(header[0].length) : text;
  const hash = fileContentRevision(body);
  if (header && hash.split(":")[1] !== header[1]) throw Error(path);
  const board = decodeBoard(body);
  const { environment, project, lead, history, revision } = board;
  const row = { id: selected?.id ?? "legacy", environment, project, lead };
  if (
    !matchesProject(p, row) ||
    (selected && !sameSession(row, selected)) ||
    history.length !== revision ||
    !isUtcIsoMillis(history[0].at)
  )
    throw Error(path);
  return { session: row, board, hash };
}

function validSummaryBudget(
  data: TeamBoard,
  capturedAt: string,
  b: NonNullable<TeamSupervisionSummary["budget"]>,
) {
  if (b.deadline === null && b.maxLaunches === null) return false;
  if (b.deadline === null) {
    if (b.remainingMs !== null || b.expired) return false;
  } else {
    if (!isUtcIsoMillis(b.deadline)) return false;
    const expectedRemaining = Math.max(0, Date.parse(b.deadline) - Date.parse(capturedAt));
    if (b.remainingMs !== expectedRemaining || b.expired !== (expectedRemaining === 0))
      return false;
  }
  if (b.maxLaunches === null) {
    if (b.launchesRemaining !== null) return false;
  } else {
    const expectedLaunches = Math.max(0, b.maxLaunches - b.launchesUsed - b.launchesReserved);
    if (b.launchesRemaining !== expectedLaunches) return false;
  }
  if (b.seatCap !== data.cap || b.seatsOccupied !== seatCount(data)) return false;
  if (data.phase !== "open") return b.seatsFree === 0;
  const expectedFree = b.seatCap === "unlimited" ? null : Math.max(0, b.seatCap - b.seatsOccupied);
  return b.seatsFree === expectedFree;
}

async function readSummary(read: ReadFile, snapshot: TeamSnapshot | null) {
  if (!snapshot) return null;
  const { board, session } = snapshot;
  const text = await readSmall(read, directory(session) + "supervision.json", 4096);
  if (!text) return null;
  const data = parseSummary(text);
  if (
    data.environment !== board.environment ||
    data.project !== board.project ||
    data.lead !== board.lead ||
    data.session !== board.history[0].at ||
    data.revision !== board.revision ||
    data.incidents.unresolved > data.incidents.total ||
    data.incidents.missed > data.incidents.total ||
    data.capturedAt < data.session ||
    !isUtcIsoMillis(data.capturedAt) ||
    Boolean(data.budgetUnavailable && data.budget) ||
    (data.budget !== undefined && !validSummaryBudget(board, data.capturedAt, data.budget))
  )
    return null;
  return data;
}

export interface TeamDashboard {
  summary: TeamSupervisionSummary | null;
  sessions: readonly TeamSession[];
  selected: TeamSession | null;
  snapshot: TeamSnapshot | null;
  invalid: boolean;
  unavailable: boolean;
}

async function loadBoard(
  read: ReadFile,
  p: Project,
  row: TeamSession | null,
  cached?: TeamSnapshot | null,
) {
  if (
    cached &&
    matchesProject(p, cached.session) &&
    (row ? sameSession(row, cached.session) : cached.session.id === "legacy") &&
    (await teamMarkerMatches(read, cached))
  )
    return cached;
  const snapshot = await readSnapshot(read, p, row);
  if (snapshot && !(await teamMarkerMatches(read, snapshot, true))) throw Error(indexPath);
  return snapshot;
}

export async function readTeamDashboard(
  read: ReadFile,
  p: Project,
  selection?: TeamSession | null,
  cached?: TeamSnapshot | null,
): Promise<TeamDashboard> {
  const index = await readIndex(read, p, cached);
  if (!index) {
    const snapshot = await loadBoard(read, p, null, cached);
    const row =
      snapshot?.board.phase === "closed"
        ? { ...snapshot.session, phase: snapshot.board.phase }
        : snapshot?.session;
    const selected =
      row &&
      (selection === undefined ||
        (selection &&
          sameSession(selection, row) &&
          (selection.phase !== "closed" || row.phase === "closed")))
        ? row
        : null;
    return {
      sessions: row ? [row] : [],
      selected,
      snapshot: selected ? snapshot : null,
      summary: selected ? await readSummary(read, snapshot).catch(() => null) : null,
      invalid: false,
      unavailable: Boolean(selection && (!row || !sameSession(selection, row))),
    };
  }
  const { sessions, invalid } = index;
  const candidate =
    selection === undefined
      ? invalid
        ? null
        : await defaultSession(read, p, sessions)
      : (sessions.find((item) => selection && sameSession(item, selection)) ?? null);
  // The index and marker can be published before the board commit. Keep the other rows usable.
  const loaded = candidate ? await loadBoard(read, p, candidate, cached).catch(() => null) : null;
  const auto = selection === undefined && sessions.length > 1;
  // A stale history entry must never open controls for a replacement team.
  // Once the board confirms a live replacement, drop the old closed snapshot.
  // Return to the picker so the owner must select the new team explicitly.
  const replacement = selection?.phase === "closed" && loaded && loaded.board.phase !== "closed";
  const mismatch =
    (auto && loaded?.board.phase !== candidate?.phase) ||
    ((selection ?? candidate)?.phase === "closed" && loaded && loaded.board.phase !== "closed");
  const snapshot = mismatch ? null : loaded;
  const observed =
    loaded && candidate && (candidate.phase !== undefined || loaded.board.phase === "closed")
      ? { ...candidate, phase: loaded.board.phase }
      : candidate;
  if (candidate && observed) sessions[sessions.indexOf(candidate)] = observed;
  const selected = mismatch ? null : observed;
  sessions.sort((a, b) => Number(a.phase === "closed") - Number(b.phase === "closed"));
  return {
    ...index,
    summary: await readSummary(read, snapshot).catch(() => null),
    selected,
    snapshot,
    unavailable: Boolean((selected || selection) && !snapshot && !replacement),
  };
}

export async function verifyTeamAction(
  read: ReadFile,
  p: Project,
  shown: TeamSnapshot,
  restrict: boolean,
) {
  const latest = await readSnapshot(read, p, shown.session);
  if (
    !latest ||
    shown.board.phase === "closed" ||
    latest.board.phase === "closed" ||
    !sameTeam(shown.board, latest.board)
  )
    return null;
  if (shown.hash !== latest.hash && (!restrict || latest.board.revision <= shown.board.revision))
    return null;
  const index = await readIndex(read, p);
  if (
    index
      ? !index.sessions.some((item) => sameSession(item, shown.session))
      : shown.session.id !== "legacy"
  )
    return null;
  return (await teamMarkerMatches(read, latest, true)) ? latest.board : null;
}

const note = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
);
export function boardNotes(data: TeamBoard) {
  return data.history.flatMap((h) => {
    const parsed = note(h.payload);
    return parsed._tag === "Some" ? [{ key: h.key, reason: parsed.value.reason }] : [];
  });
}
type Attempt = typeof attempt.Type;
// Core compares the original reported ID with the approved model and effort.
// Keep the provider's raw ID for display even when the suffix is expected.
const effortKeys = new Set([
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
]);
const thoughtLevels = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function reportedEfforts(options: Attempt["actualOptions"]) {
  const entries = Array.isArray(options)
    ? options.map(({ id, value }) => [id, value] as const)
    : Object.entries(options ?? {});
  return entries.filter(([id]) => effortKeys.has(id)).map(([, value]) => value);
}

export function teamModelMatches({ driverKind, target, executedModel, actualOptions }: Attempt) {
  if (executedModel === target.model) return true;
  if (driverKind !== "antigravity") return false;
  const requested = reportedEfforts(target.options);
  const [level] = requested;
  return (
    typeof level === "string" &&
    thoughtLevels.has(level) &&
    executedModel === target.model + "-" + level &&
    requested.every((v) => v === level) &&
    reportedEfforts(actualOptions).every((v) => v === level)
  );
}

export const isTeamAttemptActive = (state: string) =>
  ["reserved", "running", "unknown", "stopping", "waiting"].includes(state);

export function nativeRuns(a: Attempt) {
  return [a, ...(a.followups ?? [])].map((run, index) => ({
    index,
    taskId: run.taskId,
    runId: run.runId,
    outcome: run.taskId ? run.outcome : undefined,
    cancellation: run.cancellation?.status,
    pending: isTeamAttemptActive(a.state) && !(run.taskId && run.outcome),
  }));
}

export function teamControl(board: TeamBoard) {
  if (board.phase === "closed") return { pending: 0, canResume: false };
  let pending = 0;
  let canResume = board.phase === "pause" || board.phase === "halt";
  for (const task of board.tasks) {
    const a = task.attempts.at(-1);
    if (!a || !isTeamAttemptActive(a.state)) continue;
    pending += nativeRuns(a).filter((r) => r.pending).length;
    const unused =
      a.state === "reserved" &&
      !a.taskId &&
      !a.launch &&
      a.clientRequestId ===
        digest(
          JSON.stringify([
            board.environment,
            board.project,
            board.lead,
            board.history[0].at,
            a.key,
          ]),
        );
    if (board.phase === "halt" || (!unused && a.state !== "running" && a.state !== "waiting"))
      canResume = false;
  }
  return { pending, canResume };
}

export type TeamRequest = { kind: "pause" | "halt" | "resume" | "update"; revision: number };

export function teamSessionKey(board: TeamBoard) {
  return JSON.stringify([
    board.environment,
    board.project,
    board.lead,
    board.history[0].at,
    board.history[0].key,
  ]);
}

export function teamFeedbackKey(board: TeamBoard) {
  const p = board.proposal;
  return JSON.stringify([
    teamSessionKey(board),
    p?.key,
    p && (p.digest ?? teamProposalDigest(p.tasks)),
    p?.settingsDigest,
    ...(p?.limitsDigest !== undefined || p?.limits !== undefined
      ? [p.limitsDigest ?? JSON.stringify(p.limits)]
      : []),
  ]);
}

export interface TeamLimits {
  readonly deadline?: string;
  readonly maxLaunches?: number;
}

function normalizeTeamLimits(input: unknown): TeamLimits | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  if (!keys.length || !keys.every((k) => k === "deadline" || k === "maxLaunches")) return null;
  const record = input as Record<string, unknown>;
  const limits: { deadline?: string; maxLaunches?: number } = {};
  if (Object.hasOwn(record, "deadline")) {
    const value = record.deadline;
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value))
      return null;
    const expected = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
    if (!isUtcIsoMillis(expected)) return null;
    limits.deadline = expected;
  }
  if (Object.hasOwn(record, "maxLaunches")) {
    const value = record.maxLaunches;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    limits.maxLaunches = value;
  }
  return limits;
}

export function teamProposalDigest(tasks: readonly unknown[]) {
  return rawProposalTaskDigests.get(tasks) ?? digest(JSON.stringify(tasks));
}

interface ProposalSession {
  readonly environment: string;
  readonly project: string;
  readonly lead: string;
  readonly history: ReadonlyArray<{ readonly at: string }>;
}

function proposalBindingDigest(
  data: ProposalSession,
  proposalInput: { key: string; digest?: string | undefined },
  value: unknown,
) {
  const session = data.history[0]?.at;
  if (
    !session ||
    !isUtcIsoMillis(session) ||
    !data.environment.trim() ||
    !data.project.trim() ||
    !data.lead.trim() ||
    !proposalInput.key.trim() ||
    !proposalInput.digest?.trim()
  )
    return null;
  return digest(
    JSON.stringify([
      data.environment,
      data.project,
      data.lead,
      session,
      proposalInput.key,
      proposalInput.digest,
      value,
    ]),
  );
}

export function teamLimitsDigest(
  data: ProposalSession,
  proposalInput: { key: string; digest?: string | undefined; limits?: unknown },
) {
  const limits = normalizeTeamLimits(proposalInput.limits);
  return limits && proposalBindingDigest(data, proposalInput, limits);
}

const approvedLimitsEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      op: Schema.Literal("approve"),
      limits: Schema.optional(Schema.Unknown),
      limitsDigest: Schema.optional(Schema.Unknown),
    }),
  ),
);

export function isTeamBoardBounded(data: TeamBoard) {
  if (data.budget !== undefined) return true;
  if (
    data.proposal?.status === "approved" &&
    (data.proposal.limits !== undefined || data.proposal.limitsDigest !== undefined)
  )
    return true;
  if (data.tasks.some((t) => t.attempts.some((a) => a.limitsDigest !== undefined))) return true;
  return data.history.some((entry) => {
    const parsed = approvedLimitsEvent(entry.payload);
    return (
      parsed._tag === "Some" &&
      (parsed.value.limits !== undefined || parsed.value.limitsDigest !== undefined)
    );
  });
}

const policyTime = Schema.optional(Schema.String.check(Schema.makeFilter(isUtcIsoMillis)));
const excludedIds = Schema.optional(Schema.Array(Schema.String.check(Schema.isPattern(/\S/))));
const proposalSettings = Schema.Struct({
  policy: Schema.Struct({
    mode: Schema.Literals(["adaptive", "bounded", "supervised"]),
    concurrency: Schema.Union([Schema.Literal("auto"), positiveCount]),
    maxLaunches: Schema.optional(count),
    maxAssignments: Schema.optional(count),
    deadline: policyTime,
    drainBy: policyTime,
  }).check(
    Schema.makeFilter(
      (policy) =>
        policy.mode !== "bounded" ||
        policy.maxLaunches !== undefined ||
        policy.maxAssignments !== undefined ||
        policy.deadline !== undefined ||
        policy.drainBy !== undefined,
    ),
  ),
  unattended: Schema.Boolean,
  exclude: Schema.Struct({ models: excludedIds, providers: excludedIds }),
  deliveryMode: Schema.NullOr(
    Schema.Literals(["local", "pr-only", "iterative-reviewed-pr-landing"]),
  ),
  upgrade: Schema.Boolean,
});
const parseSettings = Schema.decodeUnknownOption(proposalSettings, { onExcessProperty: "error" });
const proposedSettingsEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      op: Schema.Literal("propose"),
      policy: Schema.optional(Schema.Unknown),
      unattended: Schema.optional(Schema.Unknown),
      exclude: Schema.optional(Schema.Unknown),
      deliveryMode: Schema.optional(Schema.Unknown),
      upgrade: Schema.optional(Schema.Unknown),
    }),
  ),
);

function hasProposalSettings(data: TeamBoard, p: NonNullable<TeamBoard["proposal"]>) {
  if (
    p.settings !== undefined ||
    p.settingsDigest !== undefined ||
    data.settingsDigest !== undefined
  )
    return true;
  const entry = data.history.findLast((h) => h.key === p.key);
  if (!entry) return false;
  // If both settings fields disappeared, the original proposal still requires confirmation.
  const parsed = proposedSettingsEvent(entry.payload);
  return parsed._tag === "Some" && Object.keys(parsed.value).some((key) => key !== "op");
}

type VerifiedSettings = {
  readonly settings: typeof proposalSettings.Type;
  readonly settingsDigest: string;
};
export type TeamProposalVerification =
  | { readonly kind: "unbounded"; readonly proposalDigest: string | undefined }
  | ({
      readonly session: string;
      readonly proposalDigest: string;
    } & (
      | {
          readonly kind: "bounded";
          readonly limitsDigest: string;
          readonly limits: TeamLimits;
          readonly configured?: VerifiedSettings;
        }
      | { readonly kind: "settings"; readonly configured: VerifiedSettings }
    ))
  | { readonly kind: "unverifiable" };

export function verifyTeamProposal(
  data: TeamBoard,
  summaryData?: Pick<TeamSupervisionSummary, "budget" | "budgetUnavailable"> | null,
): TeamProposalVerification | null {
  const p = data.proposal;
  if (!p) return null;
  const bounded =
    p.limits !== undefined ||
    p.limitsDigest !== undefined ||
    isTeamBoardBounded(data) ||
    Boolean(summaryData?.budget || summaryData?.budgetUnavailable);
  const hasSettings = hasProposalSettings(data, p);
  if (p.digest !== undefined && p.digest !== teamProposalDigest(p.tasks))
    return { kind: "unverifiable" };
  if (!bounded && !hasSettings) return { kind: "unbounded", proposalDigest: p.digest };
  if (!p.digest) return { kind: "unverifiable" };
  const binding = { session: data.history[0].at, proposalDigest: p.digest };
  let configured: VerifiedSettings | undefined;
  if (hasSettings) {
    const parsed = parseSettings(p.settings);
    if (
      parsed._tag === "None" ||
      !p.settingsDigest ||
      p.settingsDigest !== proposalBindingDigest(data, p, p.settings)
    )
      return { kind: "unverifiable" };
    const { exclude } = parsed.value;
    if (
      p.tasks.some(
        ({ target }) =>
          exclude.providers?.includes(target.providerInstanceId) ||
          exclude.models?.includes(target.model),
      )
    )
      return { kind: "unverifiable" };
    configured = { settings: parsed.value, settingsDigest: p.settingsDigest };
    if (!bounded) return { kind: "settings", ...binding, configured };
  }
  const limits = normalizeTeamLimits(p.limits);
  if (!limits || !p.limitsDigest || p.limitsDigest !== proposalBindingDigest(data, p, limits))
    return { kind: "unverifiable" };
  return {
    kind: "bounded",
    ...binding,
    ...(configured && { configured }),
    limitsDigest: p.limitsDigest,
    limits,
  };
}

export function proposalDecisionMessage(
  data: TeamBoard,
  op: "approve" | "reject",
  summaryData?: Pick<TeamSupervisionSummary, "budget" | "budgetUnavailable"> | null,
) {
  const p = data.proposal;
  if (!p || p.status !== "pending" || data.phase === "closed") return null;
  if (op === "approve" && data.phase !== "open") return null;
  const verified = verifyTeamProposal(data, summaryData);
  if (!verified || verified.kind === "unverifiable") return null;
  if (verified.kind !== "unbounded") {
    const limits = verified.kind === "bounded" ? JSON.stringify(verified.limits) : null;
    const action =
      op === "approve"
        ? `approve it exactly as recorded${limits ? " with confirmed limits " + limits : ""} and start its ready assignments within current grants.`
        : `reject it${limits ? " (proposed limits " + limits + ")" : ""} and start nothing from it.`;
    const fields = [
      `session ${JSON.stringify(verified.session)}`,
      `proposalDigest ${JSON.stringify(verified.proposalDigest)}`,
    ];
    if (verified.kind === "bounded")
      fields.push(`limitsDigest ${JSON.stringify(verified.limitsDigest)}`);
    if (verified.configured)
      fields.push(`settingsDigest ${JSON.stringify(verified.configured.settingsDigest)}`);
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Sent to the agent as an instruction.
    return `Owner decision for proposal ${JSON.stringify(p.key)} in session ${JSON.stringify(verified.session)} only: ${action} If the proposal, settings or limits changed or it is no longer pending, report it and do nothing. Include ${fields.join(", ")} unchanged in the ${op} decision event (do not set settings, limits or tasks on the decision event).`;
  }
  const action =
    op === "approve"
      ? "approve it exactly as recorded and start its ready assignments within current grants."
      : "reject it and start nothing from it.";
  const digestClause = verified.proposalDigest
    ? ` Include proposalDigest ${JSON.stringify(verified.proposalDigest)} unchanged in the decision event.`
    : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Sent to the agent as an instruction.
  return `Owner decision for proposal ${JSON.stringify(p.key)} only: ${action} If that exact proposal is no longer pending, report it and do nothing.${digestClause}`;
}

const confirmedDirective = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      op: Schema.Literals(["approve", "reject", "pause", "halt", "resume"]),
    }),
  ),
);

export function lastTeamConfirmation(data: TeamBoard) {
  const latest = data.history.at(-1) ?? data.history[0];
  const at = isUtcIsoMillis(latest.at) ? latest.at : data.history[0].at;
  for (let index = data.history.length - 1; index >= 0; index--) {
    const entry = data.history[index]!;
    const parsed = confirmedDirective(entry.payload);
    if (parsed._tag === "Some") {
      return {
        revision: data.revision,
        at,
        directive: {
          op: parsed.value.op,
          revision: index + 1,
          at: isUtcIsoMillis(entry.at) ? entry.at : data.history[0].at,
        },
      };
    }
  }
  return { revision: data.revision, at, directive: null };
}

const phaseEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ op: Schema.Literals(["pause", "halt", "resume"]) })),
);
export function pendingTeamRequest(board: TeamBoard, request?: TeamRequest) {
  if (!request || board.phase === "closed") return null;

  // A progress event does not acknowledge a scheduling directive.
  if (request.kind === "pause" && board.phase !== "open") return null;
  if (request.kind === "halt" && board.phase === "halt") return null;
  if (request.kind === "resume" && board.phase === "open") return null;
  if (request.revision === board.revision) return request.kind;
  // Resume and proposal decisions only apply to the displayed revision.
  if (request.kind === "update" || request.kind === "resume") return null;
  if (request.revision > board.revision) return request.kind;
  // The board might already have resumed after a stop while this dialog was offline.
  for (let i = request.revision; i < board.history.length; i++) {
    const event = phaseEvent(board.history[i]!.payload);
    if (
      event._tag === "Some" &&
      (event.value.op === request.kind || (event.value.op === "halt" && request.kind !== "halt"))
    )
      return null;
  }
  return request.kind;
}

export function seatCount(data: TeamBoard) {
  if (data.phase === "closed") return 0;
  return (
    1 +
    data.external +
    data.tasks.filter((t) => {
      const a = t.attempts.at(-1);
      return a && isTeamAttemptActive(a.state);
    }).length
  );
}
function isGrokBuildModel(slug: string) {
  return /^grok(?:$|[-_.]|\d)/i.test(slug.slice(slug.lastIndexOf("/") + 1));
}

export function teamProviderStatus(
  providers: readonly ServerProvider[],
  requested: typeof target.Type,
  driver?: string,
) {
  const matches = providers.filter((p) => p.instanceId === requested.providerInstanceId);
  const provider = matches[0];
  if (!provider || matches.length !== 1 || (driver && provider.driver !== driver))
    return "unavailable";
  if (!provider.enabled || !provider.installed || provider.status === "disabled") return "disabled";
  if (provider.auth.status === "unauthenticated") return "signedOut";
  if (
    provider.status !== "ready" ||
    provider.modelsRetained ||
    provider.modelsIncomplete ||
    provider.availability === "unavailable"
  )
    return "unavailable";
  const models = provider.models.filter((m) => m.slug === requested.model);
  const model = models[0];
  if (
    !model ||
    models.length !== 1 ||
    model.isLegacy ||
    model.isCustom ||
    provider.driver === "grok"
  )
    return "unverified";
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const entries = Array.isArray(requested.options)
    ? requested.options
    : Object.entries(requested.options ?? {}).map(([id, value]) => ({ id, value }));
  const seen = new Set<string>();
  for (const { id, value } of entries) {
    const options = descriptors.filter((o) => o.id === id);
    const option = options[0];
    if (
      !option ||
      options.length !== 1 ||
      seen.has(id) ||
      (option.type === "boolean"
        ? typeof value !== "boolean"
        : !option.options.some((o) => o.id === value))
    )
      return "unverified";
    seen.add(id);
  }
  const grok = provider.driver === "cursor" && isGrokBuildModel(model.slug);
  if (provider.auth.status !== "authenticated") return grok ? "grokUnknownAuth" : "unknownAuth";
  return grok ? "grokBuild" : "listed";
}

export function sameTeam(a: TeamBoard, b: TeamBoard) {
  return (
    a.lead === b.lead &&
    a.environment === b.environment &&
    a.project === b.project &&
    a.history[0].at === b.history[0].at &&
    a.history[0].key === b.history[0].key
  );
}
const sha = (s: string | null | undefined) => s != null && /^[a-f0-9]{40}$/.test(s);
type TeamTask = TeamBoard["tasks"][number];
const resultBinding = {
  id: maybe,
  attempt: Schema.NonEmptyString,
  commit: Schema.String,
  rev: Schema.optional(count),
  reason: maybe,
};
const parseIncrement = Schema.decodeUnknownOption(
  Schema.Struct({
    ...resultBinding,
    status: Schema.Literals([
      "ready",
      "intent",
      "pr-open",
      "merged",
      "published",
      "integrated",
      "blocked",
      "recheck",
      "unknown",
    ]),
    resultRev: Schema.optional(Schema.NullOr(count)),
    group: Schema.optional(Schema.NullOr(Schema.String)),
    prUrl: Schema.optional(Schema.NullOr(Schema.String)),
    integrationCommit: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const parseRetirement = Schema.decodeUnknownOption(
  Schema.Struct({
    ...resultBinding,
    status: Schema.Literals(["authorized", "ready", "pending", "retained", "removed"]),
  }),
);

function matchesResult(
  task: TeamTask,
  value: { id?: string | undefined; attempt: string; commit: string; rev?: number | undefined },
) {
  return !task.stale && task.state !== "stale" && matchesAttempt(task, value);
}

function matchesAttempt(
  task: TeamTask,
  value: { id?: string | undefined; attempt: string; commit: string; rev?: number | undefined },
) {
  const a = task.attempts.at(-1);
  return (
    a?.state === "completed" &&
    (value.id === undefined || value.id === task.id) &&
    value.attempt === a.key &&
    sha(value.commit) &&
    value.commit === a.commit &&
    value.commit === task.commit &&
    (value.rev === undefined || a.resultRev === undefined || value.rev > a.resultRev)
  );
}

function currentDelivery(task: TeamTask) {
  const d = task.delivery;
  if (
    !d ||
    d.op !== "delivery" ||
    d.id !== task.id ||
    !matchesResult(task, d) ||
    (task.attempts.at(-1)?.resultRev !== undefined && d.rev === undefined)
  )
    return null;
  const { worker, integration, destination, capturedAt, commit } = d.snapshot;
  const local = (path: string) => isAbsolutePath(path) && !/[\x00-\x1f]|^[\\/]{2}|:\/\//.test(path);
  const valid = (c: typeof integration | NonNullable<typeof worker>) =>
    local(c.repo) && sha(c.head) && sha(c.commit);
  if (
    !sha(commit) ||
    commit !== d.commit ||
    !Number.isFinite(Date.parse(capturedAt)) ||
    !valid(integration) ||
    (worker && (!valid(worker) || worker.commit !== commit)) ||
    (destination &&
      (!local(destination.repo) ||
        !destination.branch ||
        (destination.containsIntegration && !sha(destination.head))))
  )
    return null;
  return d.snapshot;
}

const parseTransfer = Schema.decodeUnknownOption(
  Schema.Struct({
    base: Schema.String,
    expectedHead: Schema.String,
    commit: Schema.String,
    tree: Schema.String,
    actualTree: Schema.String,
  }),
);

function linkedTransfer(task: TeamTask, snapshot: typeof delivery.Type.snapshot) {
  const parsed = parseTransfer(snapshot.transfer);
  if (
    parsed._tag === "None" ||
    !snapshot.worker ||
    snapshot.worker.repo === snapshot.integration.repo
  )
    return false;
  const transfer = parsed.value;
  return (
    transfer.commit === snapshot.integration.commit &&
    sha(transfer.base) &&
    transfer.base === task.attempts.at(-1)?.base &&
    (!task.assignment || task.assignment.base === transfer.base) &&
    sha(transfer.expectedHead) &&
    sha(transfer.tree) &&
    transfer.tree === transfer.actualTree
  );
}

function currentIncrement(task: TeamTask, integrationCommit: string | null, published: boolean) {
  const parsed = parseIncrement(task.increment);
  if (parsed._tag === "None") return null;
  const change = parsed.value;
  if (
    !matchesResult(task, change) ||
    (change.resultRev !== undefined &&
      change.resultRev !== (task.attempts.at(-1)?.resultRev ?? null)) ||
    (change.integrationCommit != null && change.integrationCommit !== integrationCommit)
  )
    return null;
  if (change.prUrl != null) {
    const url = URL.parse(change.prUrl);
    if (
      !url ||
      !/^https:\/\//.test(change.prUrl) ||
      /[\\\s?#]/.test(change.prUrl) ||
      url.username ||
      url.password ||
      url.pathname === "/"
    )
      return null;
  }
  if ((change.status === "pr-open" || change.status === "merged") && !change.prUrl) return null;
  if (change.status === "merged" || change.status === "published") {
    if (!published || !change.integrationCommit) return null;
  }
  if (change.status === "integrated" && !change.integrationCommit) return null;
  return change;
}

export function teamTaskOutcome(task: TeamTask) {
  const snapshot = currentDelivery(task);
  const integrated =
    !!snapshot && (snapshot.integration.containsWorker === true || linkedTransfer(task, snapshot));
  const published =
    integrated &&
    snapshot.destination?.containsIntegration === true &&
    (!task.assignment || task.assignment.branch === snapshot.destination.branch);
  const increment = currentIncrement(
    task,
    integrated ? snapshot.integration.commit : null,
    published,
  );
  const cleanup = parseRetirement(task.retirement);
  const retirement =
    cleanup._tag === "Some" && matchesResult(task, cleanup.value) ? cleanup.value : null;
  const deferred =
    task.stale ||
    ["planned", "blocked", "cancelled", "failed", "stale"].includes(task.state) ||
    increment?.status === "blocked";
  const group =
    task.assignment?.role === "review" || task.assignment?.role === "evaluation"
      ? "reviews"
      : published
        ? "delivered"
        : deferred
          ? "deferred"
          : "unverified";
  return { group, snapshot, integrated, published, increment, retirement } as const;
}

export function controlMessage(data: TeamBoard, action: string, restrict: boolean) {
  const started = data.history[0].at;
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(started)) throw Error("TeamLead: " + started);
  if (restrict) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Sent to the agent as a steer.
    return `TeamLead V2 owner directive for this lead only. Verify environment, project, lead thread and board history[0].at ${started}. Only if this same session is still open, ${action} Use its latest revision even after progress updates. Persist the scheduling restriction first. Do not weaken an existing halt. Report unresolved work. No publication.`;
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Sent to the agent as an instruction.
  return `$teamlead-v2 Owner request for this lead only for session ${started} at board revision ${data.revision}. Reconcile first. If the revision or target changed, report it before acting. ${action} Report the actual outcome and update the board. No publication.`;
}

export function correctionLimit(
  board: Pick<TeamBoard, "limit" | "teamLimit">,
  allowance = board.limit,
) {
  const ceiling = board.teamLimit ?? board.limit;
  return allowance === "unlimited"
    ? ceiling
    : ceiling === "unlimited"
      ? allowance
      : Math.min(allowance, ceiling);
}

export const evaluatorPreference = Schema.Literals(["automatic", "gemini"]);
export function teamLeadPrompt(model: string, preference: typeof evaluatorPreference.Type) {
  const evaluator =
    preference === "gemini"
      ? "Prefer Gemini via Antigravity for independent evaluation."
      : "Automatically choose an independent third provider for evaluation.";
  return (
    "$teamlead-v2 " +
    (model ? "Preferred worker model and effort: " + model + ". " : "") +
    evaluator +
    " Advisory only. Resolve and record approved catalog targets distinct from the author and reviewer. Follow the host Git review workflow and repository rules unless I explicitly override the workflow. This preference grants no approval. "
  );
}

type Assignment = typeof assignment.Type;
export function reviewAssignments(implementation: Assignment, assignments: readonly Assignment[]) {
  return assignments
    .filter((a) => a.role === "review" && a.deps.includes(implementation.id))
    .map((review) => ({
      review,
      evaluators: assignments.filter(
        (a) => a.role === "evaluation" && a.deps.length === 1 && a.deps[0] === review.id,
      ),
    }));
}

const decision = Schema.Struct({
  id: identifier,
  decision: Schema.Literals(["fix-now", "investigate", "defer", "dismiss"]),
  reason: Schema.NonEmptyString,
});
const parseEvaluation = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literals(["pending", "complete", "unavailable"]),
    commit: Schema.String,
    reviewerAttempt: identifier,
    worker: maybe,
    attempt: maybe,
    resultRev: Schema.optional(Schema.Number),
    reviewerRev: Schema.optional(Schema.Number),
    review: maybe,
    task: maybe,
    evaluatorAttempt: Schema.optional(identifier),
    decisions: Schema.optional(Schema.Array(decision)),
  }),
);
const finding = Schema.is(Schema.Struct({ id: identifier }));
function findingId(item: unknown) {
  return typeof item === "string" ? item : finding(item) ? item.id : "";
}
const reviewItems = Schema.is(
  Schema.Struct({ version: Schema.Literal(1), items: Schema.Array(Schema.Unknown) }),
);

function reviewDriver(task: TeamTask) {
  const latest = task.attempts.at(-1);
  const driver = latest?.driverKind?.trim().toLowerCase();
  if (
    !driver ||
    !latest ||
    !task.assignment ||
    task.assignment.id !== task.id ||
    !latest.target.providerInstanceId.trim() ||
    latest.target.providerInstanceId !== task.assignment.target.providerInstanceId ||
    latest.target.model !== task.assignment.target.model ||
    (latest.host && latest.host !== task.assignment.host) ||
    (task.assignment.driverKind && task.assignment.driverKind !== latest.driverKind)
  )
    return null;
  // Core considers Cursor and its legacy Grok adapters the same review provider.
  return /^(?:cursor|grok(?:[ _-]?build)?(?: \(legacy acp\))?)$/.test(driver) ? "cursor" : driver;
}

function independent(tasks: readonly TeamTask[]) {
  const drivers = new Set(tasks.map(reviewDriver));
  const instances = new Set(tasks.map((t) => t.assignment?.target.providerInstanceId));
  return !drivers.has(null) && drivers.size === tasks.length && instances.size === tasks.length;
}

export function teamEvaluation(review: TeamTask, tasks: readonly TeamTask[]) {
  if (review.assignment?.role !== "review") return null;
  const candidates = tasks.filter(
    (t) => t.assignment?.role === "evaluation" && t.deps.length === 1 && t.deps[0] === review.id,
  );
  const evaluator = candidates.length === 1 ? candidates[0] : undefined;
  const incomplete = { status: "unavailable", decisions: [], evaluator } as const;
  if (review.hold || evaluator?.hold) return incomplete;
  const staleReview = review.stale || review.state === "stale";
  const staleEvaluator = evaluator?.stale || evaluator?.state === "stale";
  if (review.evaluation === undefined && (staleReview || staleEvaluator)) return incomplete;
  if (review.evaluation === undefined)
    return evaluator ? { ...incomplete, status: "pending" as const } : incomplete;
  const parsed = parseEvaluation(review.evaluation);
  if (parsed._tag === "None") return incomplete;
  const { commit, reviewerAttempt, evaluatorAttempt, decisions, status } = parsed.value;
  const reviewer = review.attempts.at(-1);
  // A rejection blocks the worker and invalidates the reviewer for scheduling.
  // Its evaluation still describes this exact objection until the worker changes.
  const q = parsed.value;
  const worker = tasks.find((t) => t.id === q.worker);
  const blockedReport =
    worker?.state === "blocked" &&
    q.attempt !== undefined &&
    matchesResult(worker, { attempt: q.attempt, commit }) &&
    worker.attempts.at(-1)?.resultRev === q.resultRev &&
    reviewer?.resultRev === q.reviewerRev &&
    review.pins?.[worker.id] === commit &&
    review.deps.includes(worker.id) &&
    worker.reviews.some(
      (v) =>
        v.key === q.review &&
        v.reject &&
        v.reviewerAttempt === reviewerAttempt &&
        matchesResult(worker, v),
    );
  if (
    !matchesAttempt(review, { commit, attempt: reviewerAttempt }) ||
    !reviewer ||
    (staleReview ? !blockedReport : !["completed", "accepted"].includes(review.state))
  )
    return incomplete;
  if (q.task !== undefined && q.task !== evaluator?.id) return incomplete;
  if (staleEvaluator && !(status === "pending" && !evaluatorAttempt && q.task === evaluator?.id))
    return incomplete;
  if (status !== "complete") return { ...incomplete, status };
  const evaluated = evaluator?.attempts.at(-1);
  if (
    !evaluator ||
    !evaluatorAttempt ||
    !decisions ||
    !matchesResult(evaluator, { commit, attempt: evaluatorAttempt }) ||
    !["accepted", "completed"].includes(evaluator.state) ||
    evaluator.pins?.[review.id] !== commit ||
    evaluator.assignment?.deps.length !== 1 ||
    evaluator.assignment.deps[0] !== review.id ||
    evaluatorAttempt === reviewerAttempt ||
    evaluated?.resultRev === undefined ||
    reviewer.resultRev === undefined ||
    evaluated.resultRev <= reviewer.resultRev ||
    decisions.some((item) => !item.reason.trim())
  )
    return incomplete;
  const reviewRevision = reviewer.resultRev;
  const verdicts = tasks.flatMap((task) => {
    if (
      task.assignment?.role !== "implementation" ||
      (task.attempts.at(-1)?.resultRev ?? Infinity) >= reviewRevision ||
      !review.deps.includes(task.id) ||
      !review.assignment?.deps.includes(task.id) ||
      review.pins?.[task.id] !== commit ||
      !independent([task, review, evaluator])
    )
      return [];
    const verdict = [...task.reviews, ...(task.clarifications ?? [])]
      .filter(
        (item) =>
          item.reviewerAttempt === reviewerAttempt &&
          item.commit === commit &&
          matchesResult(task, item),
      )
      .sort((a, b) => (b.rev ?? 0) - (a.rev ?? 0))[0];
    return verdict && (q.review === undefined || q.review === verdict.key) ? [verdict] : [];
  });
  if (!verdicts.length) return incomplete;
  const ids = new Set(decisions.map((item) => item.id));
  if (ids.size !== decisions.length) return incomplete;
  for (const verdict of verdicts) {
    if (
      !verdict.proof.trim() ||
      verdict.rev === undefined ||
      verdict.rev <= reviewer.resultRev ||
      verdict.rev >= evaluated.resultRev ||
      !verdict.findings ||
      typeof verdict.reject !== "boolean" ||
      (verdict.reject && !verdict.findings.length) ||
      (verdict.reviewEvidence !== undefined && !reviewItems(verdict.reviewEvidence))
    )
      return incomplete;
    const items = reviewItems(verdict.reviewEvidence)
      ? verdict.reviewEvidence.items
      : verdict.findings;
    if (verdict.findings.some((item) => !ids.has(findingId(item)))) return incomplete;
    for (const item of items) {
      if (!ids.delete(findingId(item))) return incomplete;
    }
  }
  if (ids.size) return incomplete;
  return { status, decisions, evaluator };
}
