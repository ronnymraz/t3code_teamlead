import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A handoff gate refused its call before the call started, so the provider received nothing. */
export class ProviderHandoffRefused extends Schema.TaggedError<ProviderHandoffRefused>()(
  "ProviderHandoffRefused",
  { cause: Schema.Defect() },
) {}

const isProviderHandoffRefused = Schema.is(ProviderHandoffRefused);

/**
 * Wraps an adapter call that hands new content to a provider. The session manager runs the
 * caller's gate after its own preparation, so the gate's check is the last step before the call.
 */
export type ProviderHandoffGate = <A>(
  call: Effect.Effect<A, ProviderAdapter.ProviderAdapterError>,
) => Effect.Effect<A, ProviderAdapter.ProviderAdapterError | ProviderHandoffRefused>;

export const ProviderHandoff = Context.Reference<ProviderHandoffGate | undefined>(
  "t3/orchestration-v2/ProviderHandoff",
  { defaultValue: () => undefined },
);

/** The gate's refusal behind an adapter error the session manager raised for it. */
export const handoffRefusal = (error: unknown): ProviderHandoffRefused | undefined => {
  const cause =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return isProviderHandoffRefused(cause) ? cause : undefined;
};
