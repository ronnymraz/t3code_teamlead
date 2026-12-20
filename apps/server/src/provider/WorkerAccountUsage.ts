import type {
  ServerProvider,
  ServerProviderModel,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { windowLimitsModel } from "./claudeUsageLimits.ts";

// Sparse updates advance checkedAt even for retained windows. Only a known full
// observation can vouch for every window with the same timestamp.
export interface WorkerUsageEvidence {
  readonly accountKey: string;
  readonly observed: "full" | ReadonlyMap<string, number>;
}

export function workerAccountUsage(
  provider: ServerProvider,
  model: ServerProviderModel,
  evidence: WorkerUsageEvidence | null,
  nowMs: number,
) {
  const limits = provider.usageLimits;
  if (!limits || !evidence || limits.unavailable || limits.needsUsageAccess) return null;
  const checked = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checked) || checked > nowMs) return null;
  const { slug, aliases } = model;
  if (
    provider.driver === "antigravity" &&
    !/^(gemini|claude|gpt)-/.test(slug) &&
    limits.windows.some((window) => /^(gemini|3p)-/.test(window.id))
  )
    return null;

  const normalize = (window: ServerProviderUsageWindow) => {
    const observedAtMs = evidence.observed === "full" ? checked : evidence.observed.get(window.id);
    if (observedAtMs === undefined || observedAtMs > checked || window.usedPercent > 100)
      return null;
    return {
      usedPercent: window.usedPercent,
      observedAtMs,
      resetsAtMs: window.resetsAt === undefined ? null : Date.parse(window.resetsAt),
    };
  };

  if (provider.driver === "cursor") {
    const pool = (id: string) => {
      const matches = limits.windows.filter(
        (w) =>
          w.id === id &&
          (!w.modelIds || w.modelIds.some((m) => m === slug || aliases?.includes(m))) &&
          (!w.providerIds || w.providerIds.includes(slug.split("/")[0]!)),
      );
      return matches.length === 1 ? normalize(matches[0]!) : null;
    };
    const api = pool("apiPercentUsed");
    if (!api) return null;
    const { accountKey } = evidence;
    if (!/^(auto|default|grok|composer)/.test(slug)) return { accountKey, windows: [api] };
    const auto = pool("autoPercentUsed");
    if (!auto) return null;
    // Either allowance suffices, but the combined observation expires as soon as
    // either pool goes stale or resets. Cursor reports one shared billing cycle.
    const combined = {
      usedPercent: Math.min(auto.usedPercent, api.usedPercent),
      observedAtMs: Math.min(auto.observedAtMs, api.observedAtMs),
      resetsAtMs:
        auto.resetsAtMs === null || api.resetsAtMs === null
          ? (auto.resetsAtMs ?? api.resetsAtMs)
          : Math.min(auto.resetsAtMs, api.resetsAtMs),
    };
    return { accountKey, windows: [combined] };
  }

  // Independent limits can block on their own. Keep the seat-plan context
  // when checking whether a Codex credit window applies.
  const plan =
    provider.driver === "codex"
      ? limits.windows.find((w) => w.id === "primary" || w.id === "secondary")
      : undefined;
  const windows = [];
  for (const window of limits.windows) {
    if (
      provider.driver === "claudeAgent" &&
      (window.id === "monthly_spend" || !windowLimitsModel(window, slug))
    )
      continue;
    const full = {
      ...window,
      ...(window.modelIds?.some((id) => aliases?.includes(id)) && { modelIds: [slug] }),
      usedPercent: 100,
      resetsAt: undefined,
    };
    const snapshot = {
      ...provider,
      usageLimits: { ...limits, windows: plan ? [full, plan] : [full] },
    };
    if (exhaustedUsageWindow(snapshot, checked, slug) !== full) continue;

    const normalized = normalize(window);
    if (!normalized) return null;
    windows.push(normalized);
  }
  return { accountKey: evidence.accountKey, windows };
}
