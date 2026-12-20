import {
  teamleadModelAllowed,
  type ModelSelection,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import { createModelSelection, withLegacyUltracodeEffort } from "@t3tools/shared/model";
import {
  selectTeamleadCandidates,
  teamleadEffortValues,
  type TeamleadSelectionInput,
} from "./TeamleadCandidateSelection.ts";

type Approvals = TeamleadSelectionInput["worker"]["approved"];
type Choice = Approvals[number];
type Effort = NonNullable<Choice["effort"]>;

// Different adapters take the first or last occurrence. Never dispatch an ambiguous ID.
function uniqueById<T extends { readonly id: string }>(entries: readonly T[]) {
  const byId = new Map<string, T | undefined>();
  for (const entry of entries) byId.set(entry.id, byId.has(entry.id) ? undefined : entry);
  return byId;
}

export function resolveTeamleadEffort(input: {
  readonly catalog: TeamleadSelectionInput["catalog"];
  readonly choice: Choice;
  readonly approved: Approvals;
  readonly inherited?: ModelSelection | undefined;
  // Only an uncommitted proposal may inherit effort. An accepted choice without effort pins default.
  readonly inheritEffort?: boolean;
}) {
  const { choice, inherited } = input;
  const { providerInstanceId, model } = choice;
  const candidate = input.catalog.find(
    (entry) => entry.instanceId === providerInstanceId && entry.model.slug === model,
  );
  if (!candidate?.enabled || candidate.constraints.length)
    return { status: "hold", reason: "unavailable" } as const;
  if (candidate.capacity === "exhausted") return { status: "hold", reason: "exhausted" } as const;

  const descriptors = candidate.model.capabilities?.optionDescriptors ?? [];
  const original =
    inherited?.instanceId === providerInstanceId && inherited.model === model
      ? (inherited.options ?? [])
      : [];
  const normalized = withLegacyUltracodeEffort(descriptors, original);
  const previous = uniqueById(normalized);
  const options: ProviderOptionSelection[] = [];
  const inheritedEfforts: Effort[] = [];
  let available = false;
  let explicit: Effort | undefined;
  for (const [id, descriptor] of uniqueById(descriptors)) {
    if (!descriptor || descriptor.role === "mode") continue;
    const held = previous.get(id)?.value;
    if (descriptor.type === "boolean") {
      if (typeof held === "boolean") options.push({ id, value: held });
      continue;
    }
    const efforts = teamleadEffortValues(descriptor);
    const values =
      efforts ??
      descriptor.options
        .map(({ id }) => id)
        .filter((value) => !descriptor.promptInjectedValues?.includes(value));
    const saved =
      typeof held === "string" && values.includes(held) ? { id, value: held } : undefined;
    if (!efforts) {
      if (saved) options.push(saved);
      continue;
    }
    if (values.length) available = true;
    if (choice.effort?.id === id && values.includes(choice.effort.value))
      explicit = { id, value: choice.effort.value };
    if (saved) inheritedEfforts.push(saved);
  }
  if (choice.effort !== undefined && !explicit)
    return { status: "hold", reason: "unsupported-effort" } as const;

  const prior =
    input.inheritEffort && inheritedEfforts.length === 1 ? inheritedEfforts[0] : undefined;
  const effort =
    explicit ??
    (prior && teamleadModelAllowed(input.approved, { providerInstanceId, model, effort: prior })
      ? prior
      : undefined);
  if (
    !teamleadModelAllowed(input.approved, { providerInstanceId, model, ...(effort && { effort }) })
  )
    return { status: "hold", reason: "not-approved" } as const;
  // The legacy migration adds a toggle. Keep it only with the effort that produced it.
  const selections =
    original === normalized ||
    (effort?.id === "effort" && effort.value === previous.get("effort")?.value)
      ? options
      : options.filter(({ id }) => original.some((option) => option.id === id));
  if (effort) selections.push(effort);
  return {
    status: "resolved",
    source: explicit
      ? "explicit"
      : effort
        ? "inherited"
        : available
          ? "provider-default"
          : "unavailable",
    choice: { providerInstanceId, model, ...(effort ? { effort } : {}) },
    modelSelection: createModelSelection(providerInstanceId, model, selections),
  } as const;
}

export function resolveTeamleadPair(input: TeamleadSelectionInput, inherited?: ModelSelection) {
  const pair = selectTeamleadCandidates(input);
  if (pair.status === "hold") return pair;
  const resolve = (role: "worker" | "reviewer") =>
    resolveTeamleadEffort({
      catalog: input.catalog,
      choice: pair[role],
      approved: input[role].approved,
      inherited,
    });
  const worker = resolve("worker");
  if (worker.status === "hold") return { ...worker, role: "worker" } as const;
  const reviewer = resolve("reviewer");
  if (reviewer.status === "hold") return { ...reviewer, role: "reviewer" } as const;
  return {
    status: "selected",
    independence: pair.independence,
    worker: { ...worker, explanation: pair.worker.explanation },
    reviewer: { ...reviewer, explanation: pair.reviewer.explanation },
  } as const;
}
