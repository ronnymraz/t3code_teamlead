import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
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
  findings: Schema.optional(Schema.Array(Schema.Unknown)),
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
  role: Schema.Literals(["implementation", "review"]),
  deps: Schema.Array(taskId),
  host: Schema.String,
  repository: Schema.String,
  branch: Schema.String,
  base: Schema.String,
  target,
  scope: textList,
  writePaths: Schema.optional(Schema.Array(Schema.String)),
  checks: textList,
  why: Schema.String,
});
const proposal = Schema.Struct({
  digest: maybe,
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
  op: maybe,
  id: maybe,
  attempt: Schema.String,
  commit: Schema.String,
  snapshot: Schema.Struct({
    commit: maybe,
    capturedAt: Schema.String,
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
  launch: maybe,
  clientRequestId: maybe,
  resultRev: Schema.optional(Schema.Number),
  key: Schema.String,
  state: Schema.String,
  why: Schema.String,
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
const summary = Schema.Struct({
  version: Schema.Literal(1),
  ...binding,
  session: Schema.String,
  revision: count,
  capturedAt: Schema.String,
  incidents: Schema.Struct({ total: count, unresolved: count, missed: count }),
  tests: Schema.Struct({ passed: count, failed: count }),
});
const parseSummary = Schema.decodeUnknownSync(Schema.fromJsonString(summary), {
  onExcessProperty: "error",
});
const board = Schema.Struct({
  version: Schema.Literal(2),
  // The reader strips the exact verified prefix. Any remaining hash is malformed or duplicated.
  pageHash: Schema.optional(Schema.Never),
  ...binding,
  goal: Schema.String,
  proposal: Schema.optional(proposal),
  revision: Schema.Number,
  phase: Schema.Literals(["open", "pause", "halt", "closed"]),
  external: Schema.Number,
  cap: Schema.Number,
  limit,
  teamLimit: Schema.NullOr(limit),
  tasks: Schema.Array(
    Schema.Struct({
      id: taskId,
      assignment: Schema.optional(assignment),
      delivery: Schema.optional(delivery),
      stale: Schema.optional(Schema.Boolean),
      resolved: Schema.optional(Schema.Array(Schema.String)),
      title: Schema.String,
      state: Schema.String,
      question: Schema.optional(Schema.NullOr(Schema.String)),
      deps: Schema.Array(Schema.String),
      commit: maybe,
      hold: Schema.optional(Schema.Boolean),
      corrections: Schema.Number,
      rejections: Schema.Number,
      attempts: Schema.Array(attempt),
      checks: Schema.Array(evidence),
      reviews: Schema.Array(evidence),
    }),
  ),
  history: Schema.NonEmptyArray(
    Schema.Struct({ at: Schema.String, key: Schema.String, payload: Schema.String }),
  ),
});
export type TeamBoard = typeof board.Type;
export const decodeBoard = Schema.decodeUnknownSync(Schema.fromJsonString(board));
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
const digest = (value: string) => fileContentRevision(value).split(":")[1];
const bytes = (text: string) => new TextEncoder().encode(text).length;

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

async function readIndex(
  read: ReadFile,
  p: Project,
  selection?: TeamSession | null,
  cached?: TeamSnapshot | null,
) {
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
      // boards may be disambiguated by selection or start time.
      const pair = await Promise.all(
        group.map(async (item) => {
          const snapshot = await loadBoard(read, p, item, cached);
          return snapshot?.board;
        }),
      ).catch(() => null);
      const [a, b] = pair ?? [];
      if (!a || !b || (a.phase !== "closed" && b.phase !== "closed")) invalid = true;
      else if (a.phase !== "closed") sessions.push(first);
      else if (b.phase !== "closed") sessions.push(second);
      else if (selection && group.some((item) => sameSession(item, selection)))
        sessions.push(sameSession(first, selection) ? first : second);
      else sessions.push(a.history[0].at > b.history[0].at ? first : second);
    } else invalid = true;
  }
  return { sessions, invalid };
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

export const teamMarker = (data: TeamBoard) => data.history[0].at + "/" + data.revision;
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
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(history[0].at) ||
    DateTime.formatIso(DateTime.makeUnsafe(history[0].at)) !== history[0].at
  )
    throw Error(path);
  return { session: row, board, hash };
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
    data.capturedAt < data.session ||
    DateTime.formatIso(DateTime.makeUnsafe(data.capturedAt)) !== data.capturedAt
  )
    return null;
  return data;
}

export interface TeamDashboard {
  summary: typeof summary.Type | null;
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
  const index = await readIndex(read, p, selection, cached);
  if (!index) {
    const snapshot = await loadBoard(read, p, null, cached);
    const row = snapshot?.session;
    const selected =
      row && (selection === undefined || (selection && sameSession(selection, row))) ? row : null;
    return {
      sessions: row ? [row] : [],
      selected,
      snapshot: selected ? snapshot : null,
      summary: selected ? await readSummary(read, snapshot).catch(() => null) : null,
      invalid: false,
      unavailable: Boolean(selection && !selected),
    };
  }
  const selected =
    selection === undefined && index.sessions.length === 1
      ? (index.sessions[0] ?? null)
      : (index.sessions.find((item) => selection && sameSession(item, selection)) ?? null);
  // The index and marker can be published before the board commit. Keep the other rows usable.
  const snapshot = selected ? await loadBoard(read, p, selected, cached).catch(() => null) : null;
  return {
    ...index,
    summary: await readSummary(read, snapshot).catch(() => null),
    selected,
    snapshot,
    unavailable: Boolean((selected || selection) && !snapshot),
  };
}

export async function verifyTeamAction(
  read: ReadFile,
  p: Project,
  shown: TeamSnapshot,
  restrict: boolean,
) {
  const latest = await readSnapshot(read, p, shown.session);
  if (!latest || latest.board.phase === "closed" || !sameTeam(shown.board, latest.board))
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
    p && (p.digest ?? digest(JSON.stringify(p.tasks))),
  ]);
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

export function displayOptions(options: typeof attempt.Type.target.options) {
  return (
    Array.isArray(options) ? options.map((item) => item.value) : Object.values(options ?? {})
  ).join(" / ");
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
export function currentDelivery(task: TeamBoard["tasks"][number]) {
  const a = task.attempts.at(-1);
  const d = task.delivery;
  if (
    !d ||
    d.op !== "delivery" ||
    d.id !== task.id ||
    task.stale ||
    task.state === "stale" ||
    a?.state !== "completed" ||
    d.attempt !== a.key ||
    d.commit !== a.commit ||
    d.commit !== task.commit
  )
    return null;
  const { worker, integration, destination, capturedAt, commit } = d.snapshot;
  const sha = (s: string | null | undefined) => s != null && /^[a-f0-9]{40}$/.test(s);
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
