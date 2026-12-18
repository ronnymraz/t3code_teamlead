import {
  type EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS as methods,
  TeamleadError,
  type TeamleadHistoryInput,
  type TeamleadPlanInput,
  type TeamleadScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { TeamleadProjectionStore } from "./TeamleadProjectionStore.ts";

const unavailable = () =>
  new TeamleadError({ code: "invalid-transition", message: "TeamLead storage unavailable." });
const denied = () => new TeamleadError({ code: "forbidden", message: "Wrong environment." });

export function handlers(owner: EnvironmentId, store: TeamleadProjectionStore["Service"]) {
  const read = <A, E>(scope: TeamleadScope, query: Effect.Effect<A, E>) =>
    scope.environmentId === owner
      ? query.pipe(Effect.tapError(Effect.logError), Effect.mapError(unavailable))
      : Effect.fail(denied());
  return {
    [methods.teamleadSnapshot]: (scope: TeamleadScope) =>
      read(scope, store.getSession(scope)).pipe(
        Effect.map((session) => ({ _tag: "snapshot" as const, scope, session })),
      ),
    [methods.subscribeTeamlead]: (scope: TeamleadScope) =>
      scope.environmentId === owner
        ? store
            .subscribe(scope)
            .pipe(Stream.tapError(Effect.logError), Stream.mapError(unavailable))
        : Stream.fail(denied()),
    [methods.teamleadHistory]: (input: TeamleadHistoryInput) =>
      read(input.scope, store.history(input)),
    [methods.teamleadPlan]: (input: TeamleadPlanInput) =>
      read(input.scope, store.getPlan(input)).pipe(
        Effect.filterOrFail(
          (plan) => plan !== null,
          () => new TeamleadError({ code: "not-found", message: "Plan does not exist." }),
        ),
      ),
  };
}
