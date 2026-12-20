import {
  CommandId,
  TeamleadChecksNotRun,
  TeamleadVerdict,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Schema from "effect/Schema";

const prefix = IdAllocator.derive.delegatedTaskThread({
  commandId: CommandId.make("teamlead:review:"),
});
export const isReviewer = (id: ThreadId) => id.startsWith(prefix);

const decodeSchema = Schema.decodeSync(Schema.Record(Schema.String, Schema.Json));
// The JSON Schema leaves out the stored verdict's text limits. Checked before the reviewer's one
// submission is spent, so a blank or overlong reason is refused instead of losing the verdict.
const isVerdict = Schema.is(TeamleadVerdict);
export const reviewerVerdictProblem = (value: unknown) =>
  isVerdict(value)
    ? undefined
    : "Provide a nonblank summary and a reason for each missing check. Limit each to 16384 characters.";

export function verdictSchema(resultSha: string) {
  return decodeSchema({
    ...Schema.toJsonSchemaDocument(
      Schema.Struct({
        ...TeamleadVerdict.fields,
        resultSha: Schema.Literal(resultSha),
        checksNotRun: TeamleadChecksNotRun,
      }),
    ).schema,
    additionalProperties: false,
  });
}
