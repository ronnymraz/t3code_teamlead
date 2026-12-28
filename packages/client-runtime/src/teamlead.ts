import { isAbsolutePath } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

const maybe = Schema.optional(Schema.String);
const evidence = Schema.Struct({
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
const attempt = Schema.Struct({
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
const board = Schema.Struct({
  version: Schema.Literal(2),
  environment: Schema.String,
  project: Schema.String,
  lead: ThreadId,
  goal: Schema.String,
  proposal: Schema.optional(proposal),
  revision: Schema.Number,
  phase: Schema.String,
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
const note = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
);
export function boardNotes(data: TeamBoard) {
  return data.history.flatMap((h) => {
    const parsed = note(h.payload);
    return parsed._tag === "Some" ? [{ key: h.key, reason: parsed.value.reason }] : [];
  });
}
export function seatCount(data: TeamBoard) {
  return (
    1 +
    data.external +
    data.tasks.filter((t) =>
      ["reserved", "running", "unknown", "stopping", "waiting"].includes(
        t.attempts.at(-1)?.state ?? "",
      ),
    ).length
  );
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
