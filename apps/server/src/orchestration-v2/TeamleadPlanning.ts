import {
  type TeamleadPreferences,
  type TeamleadModelChoice,
  type TeamleadTaskSpec,
  type TeamleadLimits,
  type ServerProvider,
  type ServerProviderModel,
  teamleadModelAllowed,
  independenceAllows,
} from "@t3tools/contracts";
import { workerAccountUsage } from "../provider/WorkerAccountUsage.ts";
import {
  selectTeamleadCandidates,
  selectTeamleadWorker,
  teamleadEffortValues,
  type TeamleadSelectionInput,
} from "./TeamleadCandidateSelection.ts";

type Catalog = TeamleadSelectionInput["catalog"];
type Role = TeamleadSelectionInput["worker"];

export function subscriptionCapacity(
  provider: ServerProvider,
  model: ServerProviderModel,
  now: number,
) {
  const limits = provider.usageLimits;
  if (!limits?.subscriptionOnly || provider.auth.status !== "authenticated") return;
  const usage = workerAccountUsage(
    provider,
    model,
    { accountKey: provider.instanceId, observed: "full" },
    now,
  );
  if (
    !usage?.windows.length ||
    usage.windows.some(
      (w) => now - w.observedAtMs >= 300_000 || (w.resetsAtMs !== null && !(w.resetsAtMs > now)),
    )
  )
    return;
  return usage.windows.some((w) => w.usedPercent >= 100)
    ? ("exhausted" as const)
    : ("available" as const);
}

export function modelCapabilities(model: ServerProviderModel | undefined) {
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  return [
    ...(model?.supportsAudioInput ? ["audio"] : []),
    ...(descriptors.some((d) => teamleadEffortValues(d)?.length) ? ["reasoning"] : []),
    ...descriptors.map((d) => d.id),
  ];
}

function roleInput(
  catalog: Catalog,
  approved: readonly TeamleadModelChoice[],
  fit: TeamleadTaskSpec["workerFit"],
  choice: (TeamleadModelChoice & { manual?: boolean }) | undefined,
  preference: TeamleadPreferences["worker"],
  fixed: boolean,
): Role {
  const manual = choice && (choice.manual || fixed);
  const preferred =
    !manual && preference
      ? approved.filter(
          (c) =>
            c.providerInstanceId === preference.instanceId &&
            c.model === preference.model &&
            (!preference.effort || preference.effort === c.effort?.value),
        )
      : [];
  const exact = manual
    ? [choice]
    : preferred.length
      ? preferred
      : !fit && choice && choice.manual === undefined
        ? [choice]
        : approved;
  const fits: Role["fits"] =
    manual || !fit || fixed
      ? exact.map((c) => ({
          ...c,
          quality: "sufficient",
          evidence: manual
            ? "Assigned model and effort"
            : preferred.length
              ? "TeamLead settings"
              : "Compatible with task limits",
        }))
      : fit.fits;
  return {
    priority: fit?.priority ?? "quality",
    approved,
    ...(manual && { pin: choice }),
    ...(fit?.requiredCapabilities && { requiredCapabilities: fit.requiredCapabilities }),
    fits: fits
      .filter((f) => teamleadModelAllowed(exact, f))
      .map((f) => {
        const model = catalog.find(
          (c) => c.instanceId === f.providerInstanceId && c.model.slug === f.model,
        )?.model;
        return { ...f, capabilities: modelCapabilities(model) };
      }),
  };
}

export function planTeamleadTask(
  task: TeamleadTaskSpec,
  limits: TeamleadLimits,
  catalog: Catalog,
  preferences: TeamleadPreferences,
) {
  const { worker, reviewer, taskId } = task;
  // The configured account can be offline. The account service binds the actual
  // instance at launch and rechecks its resolved model against the reviewer.
  const pool = worker.accounts;
  const allowed = pool
    ? limits.workers.filter(
        (c) =>
          pool.instances.includes(c.providerInstanceId) &&
          teamleadModelAllowed([c], { ...worker, providerInstanceId: c.providerInstanceId }) &&
          catalog.some(
            (entry) => entry.instanceId === c.providerInstanceId && entry.driver === pool.driver,
          ),
      )
    : limits.workers;
  const minimum = preferences.reviewIndependence;
  const input = {
    taskId,
    catalog,
    reviewIndependence:
      minimum && !independenceAllows(minimum, limits.reviewIndependence) && !reviewer?.manual
        ? minimum
        : limits.reviewIndependence,
    worker: roleInput(
      catalog,
      allowed,
      task.workerFit,
      pool ? undefined : worker,
      pool ? null : preferences.worker,
      !!pool || (!task.workerFit && worker.manual === undefined && !!worker.effort),
    ),
    reviewer: roleInput(
      catalog,
      limits.reviewers,
      task.reviewerFit,
      reviewer,
      preferences.reviewer,
      !task.reviewerFit && reviewer?.manual === undefined && !!reviewer,
    ),
  };
  const review = !!reviewer || (worker.role === "implementation" && limits.reviewers.length > 0);
  const selected = review ? selectTeamleadCandidates(input) : selectTeamleadWorker(input);
  if (selected.status === "hold") return selected;
  const { explanation: why, ...work } = selected.worker;
  const { effort: _old, ...base } = worker;
  const next: TeamleadTaskSpec = {
    ...task,
    worker: pool ? worker : { ...base, ...work, why, manual: worker.manual ?? false },
  };
  if (selected.reviewer) {
    const { explanation, ...choice } = selected.reviewer;
    return {
      status: "selected",
      task: {
        ...next,
        reviewer: {
          ...choice,
          why: explanation,
          autoAccept: limits.autoAccept,
          manual: reviewer?.manual ?? false,
        },
      },
    } as const;
  }
  return { status: "selected", task: next } as const;
}
