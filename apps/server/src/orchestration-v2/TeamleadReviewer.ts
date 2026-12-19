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
