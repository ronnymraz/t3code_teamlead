import {
  independenceAllows,
  teamleadIndependence,
  teamleadModelAllowed,
  type OrchestratorMcpProviderCapability,
  type TeamleadEffort as Effort,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderModel,
  type TeamleadIndependence,
  type TeamleadModelChoice,
  type TeamleadTaskId,
} from "@t3tools/contracts";
import * as Hash from "effect/Hash";

type Choice = TeamleadModelChoice;

type Candidate = Pick<ServerProvider, "instanceId" | "driver" | "enabled"> &
  Pick<OrchestratorMcpProviderCapability, "constraints"> & {
    readonly model: ServerProviderModel;
    readonly workload: number;
    readonly capacity?: "available" | "exhausted";
  };

interface Role {
  readonly priority: "quality" | "routine";
  readonly requiredCapabilities?: readonly string[];
  readonly pin?: Partial<Choice>;
  // An approval without effort covers only the provider default.
  readonly approved: readonly Choice[];
  readonly fits: readonly (Choice & {
    readonly capabilities?: readonly string[];
    readonly quality: "strong" | "sufficient";
    readonly efficient?: boolean;
    readonly evidence: string;
  })[];
}

export interface TeamleadSelectionInput {
  readonly taskId: TeamleadTaskId;
  readonly catalog: readonly Candidate[];
  readonly worker: Role;
  readonly reviewer: Role;
  readonly reviewIndependence: TeamleadIndependence;
}

const sameEffort = (a?: Effort, b?: Effort) => a?.id === b?.id && a?.value === b?.value;

// Native controls predate the reasoning role. Keep these exact option IDs aligned with
// REASONING_EFFORT_OPTION_IDS in client-runtime, which the server cannot import.
const nativeEffortIds = new Set([
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
]);

export function teamleadEffortValues(option: ProviderOptionDescriptor) {
  if (
    option.type !== "select" ||
    !(option.role === "reasoning" || (option.role === undefined && nativeEffortIds.has(option.id)))
  )
    return undefined;
  return option.options
    .map(({ id }) => id)
    .filter((id) => !option.promptInjectedValues?.includes(id));
}

function supportsEffort(model: ServerProviderModel, effort: Effort) {
  const matches = model.capabilities?.optionDescriptors?.filter(
    (option) => option.id === effort.id,
  );
  return matches?.length === 1 && teamleadEffortValues(matches[0]!)?.includes(effort.value);
}

function eligible(catalog: readonly Candidate[], role: Role) {
  const { pin, requiredCapabilities = [] } = role;
  const pinned = role.fits.filter(
    (fit) =>
      (pin?.providerInstanceId === undefined ||
        pin.providerInstanceId === fit.providerInstanceId) &&
      (pin?.model === undefined || pin.model === fit.model) &&
      (pin?.effort === undefined || sameEffort(pin.effort, fit.effort)),
  );
  if (!pinned.length && pin) return { reason: "pin-unmatched" } as const;
  const qualified = pinned.filter(
    (fit) =>
      fit.evidence.trim() &&
      requiredCapabilities.every((capability) => fit.capabilities?.includes(capability)),
  );
  if (!qualified.length) return { reason: "insufficient-evidence" } as const;
  const approved = qualified.filter((fit) => teamleadModelAllowed(role.approved, fit));
  if (!approved.length) return { reason: "not-approved" } as const;
  const available = approved.flatMap((fit) => {
    const candidate = catalog.find(
      (c) => c.instanceId === fit.providerInstanceId && c.model.slug === fit.model,
    );
    return candidate?.enabled && !candidate.constraints.length ? [{ candidate, fit }] : [];
  });
  if (!available.length) return { reason: "unavailable" } as const;
  const supported = available.filter(
    ({ candidate, fit }) => !fit.effort || supportsEffort(candidate.model, fit.effort),
  );
  if (!supported.length) return { reason: "unsupported-effort" } as const;
  const ready = supported.filter(({ candidate }) => candidate.capacity !== "exhausted");
  if (!ready.length) return { reason: "exhausted" } as const;
  const choices = ready.map(({ candidate, fit }) => {
    const { providerInstanceId, model, effort, quality, efficient } = fit;
    const strong = quality === "strong";
    const routine = role.priority === "routine";
    const explanation = [
      ...(pin ? ["User pin"] : []),
      ...(routine && efficient ? ["Efficient for routine work"] : []),
      fit.evidence.trim().slice(0, 200),
    ].join(". ");
    return {
      driver: candidate.driver,
      model,
      workload: candidate.workload,
      strong: Number(strong),
      quality: Number(!routine && strong),
      efficient: Number(routine && efficient === true),
      key: [providerInstanceId, model, effort?.id, effort?.value],
      selection: { providerInstanceId, model, ...(effort ? { effort } : {}), explanation },
    };
  });
  return { choices } as const;
}

interface Score {
  quality: number;
  efficient: number;
  strong: number;
  workload: number;
  tie: number;
  key: string;
}
const compare = (a: Score, b: Score) =>
  b.quality - a.quality ||
  b.efficient - a.efficient ||
  b.strong - a.strong ||
  a.workload - b.workload ||
  a.tie - b.tie ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export function selectTeamleadWorker(
  input: Pick<TeamleadSelectionInput, "taskId" | "catalog" | "worker">,
) {
  const result = eligible(input.catalog, input.worker);
  if (!result.choices) return { status: "hold", reason: result.reason } as const;
  const best = result.choices
    .map((choice) => {
      const key = JSON.stringify([choice.key, input.taskId]);
      return { ...choice, key, tie: Hash.string(key) };
    })
    .sort(compare)[0]!;
  return { status: "selected", worker: best.selection, reviewer: undefined } as const;
}

export function selectTeamleadCandidates(input: TeamleadSelectionInput) {
  const workers = eligible(input.catalog, input.worker);
  if (!workers.choices) return { status: "hold", role: "worker", reason: workers.reason } as const;
  const reviewers = eligible(input.catalog, input.reviewer);
  if (!reviewers.choices)
    return { status: "hold", role: "reviewer", reason: reviewers.reason } as const;

  const pairs = workers.choices.flatMap((worker) =>
    reviewers.choices.flatMap((reviewer) => {
      const independence = teamleadIndependence(worker, reviewer);
      if (!independenceAllows(input.reviewIndependence, independence)) return [];
      const key = JSON.stringify([worker.key, reviewer.key, input.taskId]);
      return [
        {
          worker: worker.selection,
          reviewer: reviewer.selection,
          independence,
          quality: worker.quality + reviewer.quality,
          efficient: worker.efficient + reviewer.efficient,
          strong: worker.strong + reviewer.strong,
          workload: worker.workload + reviewer.workload,
          tie: Hash.string(key),
          key,
        },
      ];
    }),
  );
  const best = pairs.sort(compare)[0];
  if (!best) return { status: "hold", reason: "no-independent-pair" } as const;
  const { worker, reviewer, independence } = best;
  return { status: "selected", worker, reviewer, independence } as const;
}
