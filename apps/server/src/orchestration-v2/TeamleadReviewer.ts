import {
  CommandId,
  TeamleadChecksNotRun,
  TeamleadObservations,
  TeamleadAnalysis,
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
export function reviewerVerdictProblem(value: unknown) {
  if (!isVerdict(value))
    return "Check nonblank summary and missing check reasons (16384 chars), observations (16 lowercase slugs up to 128 chars) and analysis fields (320 chars).";
  if (!value.observations) return;
  const failed = value.observations.some((o) => o.outcome === "failed");
  if (value.verdict === "approved" && failed) return "Approval cannot include failed observations.";
  if (value.verdict === "changes-requested" && !failed && value.checksNotRun === null)
    return "Provide a failed observation or report the missing checks.";
}

export function verdictSchema(resultSha: string) {
  return decodeSchema({
    ...Schema.toJsonSchemaDocument(
      Schema.Struct({
        ...TeamleadVerdict.fields,
        resultSha: Schema.Literal(resultSha),
        checksNotRun: TeamleadChecksNotRun,
        observations: TeamleadObservations,
        analysis: Schema.NullOr(TeamleadAnalysis),
      }),
    ).schema,
    additionalProperties: false,
  });
}
