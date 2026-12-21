import {
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderUsageWindow,
  type TeamleadModelChoice,
  teamleadModelAllowed,
} from "@t3tools/contracts";

type SubscriptionWindow = Pick<ServerProviderUsageWindow, "modelIds" | "usedPercent"> & {
  readonly observedAtMs: number;
  readonly resetsAtMs: number | null;
};

export interface WorkerAccount {
  readonly providerInstanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly models: readonly string[];
  readonly authorized: boolean;
  readonly canStartSession: boolean;
  // True only if the requested session cannot incur metered charges or fall back to paid usage.
  readonly subscriptionOnly: boolean;
  // Consent is bound to the login, not just the configured instance.
  readonly accountKey: string | null;
  readonly optedInAccountKey: string | null;
  readonly maxConcurrency: number;
  readonly usage: {
    readonly accountKey: string;
    readonly windows: readonly SubscriptionWindow[];
  } | null;
}

export interface WorkerAccountRankingInput {
  readonly assignment: "new" | "running" | "resume" | "retry";
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly effort?: TeamleadModelChoice["effort"];
  readonly pinnedInstanceId: ProviderInstanceId | null;
  readonly projectInstances: ReadonlySet<ProviderInstanceId>;
  readonly planWorkers: readonly TeamleadModelChoice[];
  readonly accounts: readonly WorkerAccount[];
  readonly nowMs: number;
  readonly maxAgeMs: number;
  // Scoped to the requested driver in the owning environment. Include idle logins explicitly.
  readonly loadByAccount: ReadonlyMap<
    string,
    { readonly activeReservations: number; readonly lastAssignedAtMs: number | null }
  >;
}

type Decision =
  | {
      readonly _tag: "selected";
      readonly providerInstanceId: ProviderInstanceId;
      readonly reason: "pinned" | "subscription-headroom";
    }
  | {
      readonly _tag: "hold";
      readonly reason:
        | "not-new"
        | "no-eligible-account"
        | "usage-unavailable"
        | "busy"
        | "exhausted";
      readonly retryAtMs?: number;
    };

interface Candidate {
  readonly providerInstanceId: ProviderInstanceId;
  readonly headroom: number;
  readonly reset: number;
  readonly lastAssigned: number;
}

function prefer(a: Candidate, b: Candidate) {
  if (a.headroom !== b.headroom) return a.headroom > b.headroom;
  if (a.reset !== b.reset) return a.reset < b.reset;
  if (a.lastAssigned !== b.lastAssigned) return a.lastAssigned < b.lastAssigned;
  return a.providerInstanceId < b.providerInstanceId;
}

function eligibleLogins(input: WorkerAccountRankingInput) {
  const logins = new Map<string, WorkerAccount[]>();
  const byInstance = Map.groupBy(input.accounts, (account) => account.providerInstanceId);
  for (const [providerInstanceId, instances] of byInstance) {
    // Dispatch can address only an instance, so conflicting login snapshots are ambiguous.
    if (instances.length !== 1) continue;
    const account = instances[0]!;
    const { accountKey } = account;
    if (
      account.driver !== input.driver ||
      !account.authorized ||
      !account.canStartSession ||
      !account.subscriptionOnly ||
      !accountKey?.trim() ||
      accountKey !== account.optedInAccountKey ||
      !account.models.includes(input.model) ||
      !input.projectInstances.has(providerInstanceId) ||
      !teamleadModelAllowed(input.planWorkers, {
        providerInstanceId,
        model: input.model,
        ...(input.effort && { effort: input.effort }),
      })
    )
      continue;
    const aliases = logins.get(accountKey);
    if (aliases) aliases.push(account);
    else logins.set(accountKey, [account]);
  }
  return logins;
}

function capacity(input: WorkerAccountRankingInput, aliases: readonly WorkerAccount[]) {
  const { nowMs, maxAgeMs, model } = input;
  let remaining = Infinity;
  let reset = Infinity;
  // One login has one budget. A second eligible alias cannot mask a tighter limit.
  for (const { accountKey, usage } of aliases) {
    if (!usage || usage.accountKey !== accountKey) return null;
    const applicable = usage.windows.filter((w) => !w.modelIds || w.modelIds.includes(model));
    if (!applicable.length) return null;
    for (const { usedPercent, observedAtMs, resetsAtMs } of applicable) {
      const age = nowMs - observedAtMs;
      if (
        !Number.isFinite(observedAtMs) ||
        age < 0 ||
        age >= maxAgeMs ||
        !Number.isFinite(usedPercent) ||
        usedPercent < 0 ||
        usedPercent > 100 ||
        (resetsAtMs !== null && (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs))
      )
        return null;
      const available = 100 - usedPercent;
      const at = resetsAtMs ?? Infinity;
      if (available < remaining) {
        remaining = available;
        reset = at;
      } else if (available === remaining) {
        reset = Math.max(reset, at);
      }
    }
  }
  return { remaining, reset };
}

export function rankWorkerAccount(input: WorkerAccountRankingInput): Decision {
  if (input.assignment !== "new") return { _tag: "hold", reason: "not-new" };
  if (!input.model.trim() || input.model === "Default")
    return { _tag: "hold", reason: "no-eligible-account" };
  const { pinnedInstanceId, nowMs, maxAgeMs } = input;
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0)
    return { _tag: "hold", reason: "usage-unavailable" };

  let best: Candidate | undefined;
  let unavailable = false;
  let busy = false;
  let retryAtMs: number | undefined;
  for (const [key, aliases] of eligibleLogins(input)) {
    const providerInstanceId = aliases
      .map((a) => a.providerInstanceId)
      .filter((id) => pinnedInstanceId === null || id === pinnedInstanceId)
      .sort()[0];
    if (!providerInstanceId) continue;
    const load = input.loadByAccount.get(key);
    const quota = capacity(input, aliases);
    if (
      !quota ||
      !load ||
      aliases.some((a) => !Number.isSafeInteger(a.maxConcurrency) || a.maxConcurrency < 1) ||
      !Number.isSafeInteger(load.activeReservations) ||
      load.activeReservations < 0 ||
      (load.lastAssignedAtMs !== null && !Number.isFinite(load.lastAssignedAtMs))
    ) {
      unavailable = true;
      continue;
    }
    if (quota.remaining === 0) {
      retryAtMs = Math.min(retryAtMs ?? Infinity, quota.reset);
      continue;
    }
    if (aliases.some((a) => load.activeReservations >= a.maxConcurrency)) {
      busy = true;
      continue;
    }
    const candidate = {
      providerInstanceId,
      headroom: quota.remaining / (load.activeReservations + 1),
      reset: quota.reset,
      lastAssigned: load.lastAssignedAtMs ?? -Infinity,
    };
    if (!best || prefer(candidate, best)) best = candidate;
  }
  if (best)
    return {
      _tag: "selected",
      providerInstanceId: best.providerInstanceId,
      reason: pinnedInstanceId === null ? "subscription-headroom" : "pinned",
    };
  if (busy) return { _tag: "hold", reason: "busy" };
  if (retryAtMs !== undefined)
    return {
      _tag: "hold",
      reason: "exhausted",
      ...(Number.isFinite(retryAtMs) && { retryAtMs }),
    };
  return { _tag: "hold", reason: unavailable ? "usage-unavailable" : "no-eligible-account" };
}
