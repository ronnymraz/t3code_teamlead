import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts";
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

  // A window belongs in headroom iff exhausting it alone would block this
  // model. Preserve the seat-plan context and let ranking validate real resets.
  const plan =
    provider.driver === "codex"
      ? limits.windows.find((w) => w.id === "primary" || w.id === "secondary")
      : undefined;
  const windows = [];
  for (const window of limits.windows) {
    if (provider.driver === "claudeAgent" && !windowLimitsModel(window, slug)) continue;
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

    const observedAtMs = evidence.observed === "full" ? checked : evidence.observed.get(window.id);
    if (observedAtMs === undefined || observedAtMs > checked) return null;
    windows.push({
      usedPercent: window.usedPercent,
      observedAtMs,
      resetsAtMs: window.resetsAt === undefined ? null : Date.parse(window.resetsAt),
    });
  }
  return { accountKey: evidence.accountKey, windows };
}
