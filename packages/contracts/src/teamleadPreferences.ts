import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const TeamleadIndependence = Schema.Literals([
  "cross-provider",
  "same-provider",
  "same-model",
]);
export type TeamleadIndependence = typeof TeamleadIndependence.Type;

export const TeamleadRetryLimit = NonNegativeInt.check(Schema.isLessThanOrEqualTo(100));
export const TeamleadModelId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

// Effort IDs vary by provider. Resolve against the selected model's reasoning descriptor before use.
const RoleModel = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TeamleadModelId,
  effort: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});

const automatic = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.withDecodingDefault(Effect.succeed(null)));

export const TeamleadPreferences = Schema.Struct({
  maxWorkers: automatic(PositiveInt),
  lead: automatic(RoleModel),
  worker: automatic(RoleModel),
  reviewer: automatic(RoleModel),
  retries: automatic(TeamleadRetryLimit),
  reviewIndependence: automatic(TeamleadIndependence),
});
export type TeamleadPreferences = typeof TeamleadPreferences.Type;

export const TeamleadPreferencesPatch = Schema.Struct({
  maxWorkers: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  lead: Schema.optionalKey(Schema.NullOr(RoleModel)),
  worker: Schema.optionalKey(Schema.NullOr(RoleModel)),
  reviewer: Schema.optionalKey(Schema.NullOr(RoleModel)),
  retries: Schema.optionalKey(Schema.NullOr(TeamleadRetryLimit)),
  reviewIndependence: Schema.optionalKey(Schema.NullOr(TeamleadIndependence)),
});
