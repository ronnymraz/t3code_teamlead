import * as Schema from "effect/Schema";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const maybe = Schema.optional(Schema.String);
const evidence = Schema.Struct({
  key: Schema.String,
  attempt: Schema.String,
  commit: Schema.String,
  proof: Schema.String,
  reject: Schema.optional(Schema.Boolean),
  pass: Schema.optional(Schema.Boolean),
});
const attempt = Schema.Struct({
  key: Schema.String,
  state: Schema.String,
  why: Schema.String,
  branch: maybe,
  executedModel: maybe,
  childThreadId: Schema.optional(ThreadId),
  result: maybe,
  target: Schema.Struct({
    model: Schema.String,
    providerInstanceId: Schema.String,
    options: Schema.optional(
      Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
    ),
  }),
});
const limit = Schema.Union([Schema.Number, Schema.Literal("unlimited")]);
const board = Schema.Struct({
  version: Schema.Literal(2),
  environment: Schema.String,
  project: Schema.String,
  lead: ThreadId,
  goal: Schema.String,
  revision: Schema.Number,
  phase: Schema.String,
  external: Schema.Number,
  cap: Schema.Number,
  limit,
  teamLimit: Schema.NullOr(limit),
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isPattern(/^[\w-]+$/)),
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
  history: Schema.Array(Schema.Struct({ key: Schema.String, payload: Schema.String })),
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
export function controlMessage(data: TeamBoard, action: string) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Sent to the agent as an instruction.
  return `$teamlead-v2 Owner request for this lead only at board revision ${data.revision}. Reconcile first. If the revision or target changed, report it before acting. ${action} Report the actual outcome and update the board. No publication.`;
}
