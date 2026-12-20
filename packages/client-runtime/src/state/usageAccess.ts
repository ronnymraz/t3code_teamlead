import {
  AuthDiagnosticsReadScope,
  defaultInstanceIdForDriver,
  resolveProviderInstanceEnabled,
  type EnvironmentId,
  sessionGrantsScope,
  type ServerConfig,
  type SessionGrantInput,
  type UsageAccessRequest,
  type UsageSummary,
} from "@t3tools/contracts";

import { providerClients } from "../providerClients.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export function resolveUsageAccess(
  input: {
    readonly connectionPhase: EnvironmentConnectionPhase;
    readonly session: SessionGrantInput | null;
    readonly hasSessionError: boolean;
  },
  resolve: M = mSource,
) {
  if (input.hasSessionError) {
    return {
      canReadDiagnostics: false,
      isPending: false,
      error: resolve(msg("Could not check this connection's access to diagnostics and usage.")),
    };
  }
  if (input.session === null) {
    // An unprepared offline connection cannot finish its session check. Keep
    // it out of pending totals until the connection starts another attempt.
    const isPending =
      input.connectionPhase === "connected" ||
      input.connectionPhase === "connecting" ||
      input.connectionPhase === "reconnecting";
    return {
      canReadDiagnostics: false,
      isPending,
      error: isPending ? null : resolve(msg("This environment is not connected.")),
    };
  }
  const canReadDiagnostics = sessionGrantsScope(input.session, AuthDiagnosticsReadScope);
  return {
    canReadDiagnostics,
    isPending: false,
    error: canReadDiagnostics
      ? null
      : resolve(msg("This connection does not have access to diagnostics and usage.")),
  };
}

/**
 * The agents a session can still answer for. A summary lists who was unanswered when its scan
 * began, and a first scan can run long, so it is checked against the live settings.
 */
export function unansweredUsageAccessRequests(input: {
  readonly canAnswer: boolean;
  readonly summary: Pick<UsageSummary, "accessRequests"> | null;
  /** Null until the environment's settings and provider list have loaded. */
  readonly config: Pick<ServerConfig, "settings" | "providers"> | null;
}): readonly UsageAccessRequest[] {
  const { config } = input;
  // An answer is saved by rewriting the instance from live settings, so nothing is asked before they load.
  if (!input.canAnswer || config === null) return [];
  return (input.summary?.accessRequests ?? []).filter((request) =>
    canAnswerUsageRequest(config, request),
  );
}

type UsageAgent = Pick<UsageAccessRequest, "instanceId" | "driver">;

export function canAnswerUsageRequest(
  config: Pick<ServerConfig, "settings" | "providers">,
  { instanceId, driver }: UsageAgent,
  allowChangingDenial = false,
) {
  const instance = config.settings.providerInstances[instanceId];
  if (instance ? instance.driver !== driver : instanceId !== defaultInstanceIdForDriver(driver)) {
    return false;
  }
  return (
    (instance?.usageAccess === undefined ||
      (allowChangingDenial && instance.usageAccess === "denied")) &&
    resolveProviderInstanceEnabled(instance ?? { driver }) &&
    config.providers.some(
      (provider) =>
        provider.instanceId === instanceId && provider.driver === driver && provider.enabled,
    )
  );
}

export function usagePromptKey(prompt: UsageAgent & { readonly environmentId: EnvironmentId }) {
  return JSON.stringify([prompt.environmentId, prompt.instanceId, prompt.driver]);
}

export function usagePromptSelected(
  choices: ReadonlyMap<string, boolean>,
  prompt: Parameters<typeof usagePromptKey>[0],
) {
  return (
    choices.get(usagePromptKey(prompt)) ??
    !providerClients.get(prompt.driver)?.usageLimitsRequireAccess
  );
}

/** What usage access lets T3 Code read for an agent, as the short note beside its switch. */
export function usageAccessReadsLabel(driver: string, resolve: M = mSource): string {
  switch (driver) {
    case "claudeAgent":
    case "grok":
    case "antigravity":
      return resolve(msg("Session history and sign-in"));
    case "opencode":
      return resolve(msg("Usage database and Go key"));
    case "cursor":
      return resolve(
        msg(
          "T3 Code uses your browser sign-in or API key to request account usage from Grok Build.",
        ),
      );
    default:
      return resolve(msg("Session history"));
  }
}
