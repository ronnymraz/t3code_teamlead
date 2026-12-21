import {
  independenceAllows,
  isProviderAvailable,
  isProviderWorkspaceSnapshotCurrent,
  teamleadIndependence,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type TeamleadAttempt,
  type TeamleadAttemptRef,
  type TeamleadError,
  type TeamleadPlan,
  type TeamleadScope,
} from "@t3tools/contracts";
import { createModelSelection, modelSelectionsEqual } from "@t3tools/shared/model";
import { matchesAttempt } from "@t3tools/shared/teamleadProgress";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { modelCapabilities } from "./TeamleadPlanning.ts";
import { workerAccountUsage, type WorkerUsageEvidence } from "../provider/WorkerAccountUsage.ts";
import {
  rankWorkerAccount,
  type WorkerAccount,
  type WorkerAccountRankingInput,
} from "./TeamleadWorkerAccountRanking.ts";

interface Request extends TeamleadAttemptRef {
  readonly assignment: WorkerAccountRankingInput["assignment"];
  readonly driver: ProviderDriverKind;
  readonly pinnedInstanceId: ProviderInstanceId | null;
  readonly options?: ModelSelection["options"];
}

type Capability =
  | "unsupported"
  | (Pick<
      WorkerAccount,
      | "authorized"
      | "accountKey"
      | "optedInAccountKey"
      | "canStartSession"
      | "subscriptionOnly"
      | "maxConcurrency"
    > & {
      readonly usage: WorkerUsageEvidence | null;
      readonly lastAssignedAtMs: number | null;
    });

export const Binding = Schema.Struct({
  projectId: ProjectId,
  driver: ProviderDriverKind,
  accountKey: Schema.NonEmptyString,
  slug: Schema.NonEmptyString,
  selection: ModelSelection,
});
export type Binding = typeof Binding.Type;

interface Assignment {
  readonly scope: TeamleadScope;
  readonly attempt: TeamleadAttempt;
  readonly cancelRequested: boolean;
  // The login at reservation time, never inferred from a later sign-in.
  readonly binding: Binding | null;
}

export interface WorkerBatch {
  readonly scope: TeamleadScope;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly plan: TeamleadPlan;
  readonly projectInstances: ReadonlySet<ProviderInstanceId>;
  readonly providers: readonly ServerProvider[];
  readonly maxAgeMs: number;
  readonly requests: readonly Request[];
  // All active and starting assignments in this environment, including other leads.
  readonly assignments: readonly Assignment[];
  readonly capability: (provider: ServerProvider, request: Request) => Capability;
}

const messages = {
  "not-new": "Keep the existing worker account for this session or retry.",
  "stale-attempt": "Reload the current plan and queued attempts before starting this worker.",
  cancelled: "This worker was cancelled. Check the task before starting new work.",
  scope: "Check the approved plan and project access for this worker.",
  review: "Choose a reviewer that meets the approved independence requirement.",
  denied: "Check account access and subscription consent for this worker.",
  unsupported: "Choose a provider that supports subscription-only worker starts.",
  incompatible: "Check the provider, model and effort against the current catalog.",
  unavailable: "Refresh provider status and check that the account is ready.",
  identity: "Confirm the current login and its account consent before starting.",
  assignments: "Reconcile active worker accounts before starting more workers.",
  "no-eligible-account": "Check the approved worker accounts and any pinned instance.",
  "usage-access": "Allow usage access for this account before starting.",
  "usage-unavailable": "Refresh subscription limits for this model before starting.",
  busy: "Wait for an active worker to release account capacity.",
  exhausted: "Wait for subscription quota to reset and refresh usage.",
  pinned: "Using the approved pinned account.",
  "subscription-headroom": "Using available subscription capacity for this model.",
} as const;

type HoldReason = Exclude<keyof typeof messages, "pinned" | "subscription-headroom">;

function hold(reason: HoldReason, retryAtMs?: number) {
  return {
    _tag: "hold",
    reason,
    message: messages[reason],
    ...(retryAtMs !== undefined && { retryAtMs }),
  } as const;
}

interface Reservation {
  readonly ref: TeamleadAttemptRef;
  readonly binding: Binding;
  readonly reason: "pinned" | "subscription-headroom";
}

type Outcome = { readonly ref: TeamleadAttemptRef } & (
  | ReturnType<typeof hold>
  | {
      readonly _tag: "selected";
      readonly selection: ModelSelection;
      readonly reason: Reservation["reason"];
      readonly message: string;
    }
);

function resolveModel(provider: ServerProvider, model: string, cwd: string, now: number) {
  const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  if (
    workspace &&
    (workspace.modelsPending ||
      !isProviderWorkspaceSnapshotCurrent(workspace, now) ||
      Date.parse(workspace.checkedAt) > now)
  )
    return "unavailable";
  const models = workspace?.models ?? provider.models;
  const matches = models.filter((entry) => entry.slug === model || entry.aliases?.includes(model));
  return matches.length === 1 ? matches[0] : undefined;
}

function candidate(
  batch: WorkerBatch,
  provider: ServerProvider | null,
  request: Request,
  model: string,
  nowMs: number,
  required: readonly string[] | undefined,
) {
  if (!provider || provider.driver !== request.driver) return "incompatible";
  const age = nowMs - Date.parse(provider.checkedAt);
  if (
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.status !== "ready" ||
    provider.auth.status !== "authenticated" ||
    provider.modelsRetained ||
    !(age >= 0 && age < batch.maxAgeMs)
  )
    return "unavailable";

  const entry = resolveModel(provider, model, batch.cwd, nowMs);
  if (entry === "unavailable") return entry;
  if (!entry || entry.slug === "Default") return "incompatible";
  if (required?.some((id) => !modelCapabilities(entry).includes(id))) return "incompatible";
  for (const { id, value } of request.options ?? []) {
    const descriptor = entry.capabilities?.optionDescriptors?.find((d) => d.id === id);
    if (
      !descriptor ||
      (descriptor.type === "boolean"
        ? typeof value !== "boolean"
        : !descriptor.options.some((choice) => choice.id === value))
    )
      return "incompatible";
  }

  const decision = batch.capability(provider, request);
  if (decision === "unsupported") return decision;
  const { accountKey } = decision;
  if (!decision.authorized || !accountKey?.trim() || accountKey !== decision.optedInAccountKey)
    return "denied";
  if (
    !decision.subscriptionOnly ||
    !decision.canStartSession ||
    provider.usageLimits?.unavailable?.reason === "unsupported"
  )
    return "unsupported";
  if (provider.usageLimits?.needsUsageAccess) return "usage-access";
  return {
    ...decision,
    accountKey,
    providerInstanceId: provider.instanceId,
    driver: provider.driver,
    slug: entry.slug,
    models: [model],
    usage: workerAccountUsage(provider, entry, decision.usage, nowMs),
  };
}

function decide(
  batch: WorkerBatch,
  request: Request,
  providers: ReadonlyMap<ProviderInstanceId, ServerProvider | null>,
  reservations: readonly Reservation[],
  revalidate: boolean,
  nowMs: number,
): ReturnType<typeof hold> | Reservation {
  const { scope, plan, projectId, projectInstances, cwd, maxAgeMs } = batch;
  const { driver, options = [], taskId, attemptId, planVersion, pinnedInstanceId } = request;
  const ref = { taskId, attemptId, planVersion };
  if (request.assignment !== "new") return hold("not-new");
  const task = plan.tasks.find((spec) => spec.taskId === taskId);
  if (!task || plan.version !== planVersion || task.worker.environmentId !== scope.environmentId)
    return hold("scope");
  if (task.cancelled) return hold("cancelled");
  const { worker, reviewer } = task;
  const { model } = worker;
  const original = providers.get(worker.providerInstanceId);
  if (
    (original && original.driver !== driver) ||
    model === "Default" ||
    new Set(options.map((option) => option.id)).size !== options.length
  )
    return hold("incompatible");

  const owned = batch.assignments.filter(
    (row) =>
      row.scope.leadThreadId === scope.leadThreadId &&
      row.scope.environmentId === scope.environmentId &&
      (row.attempt.attemptId === attemptId || row.attempt.taskId === taskId),
  );
  const current = owned[0];
  if (
    owned.length !== (revalidate ? 1 : 0) ||
    batch.requests.filter((other) => other.taskId === taskId || other.attemptId === attemptId)
      .length !== 1
  )
    return hold("stale-attempt");
  if (current) {
    if (current.cancelRequested) return hold("cancelled");
    const { attempt, binding } = current;
    if (
      !matchesAttempt(attempt, ref) ||
      attempt.child ||
      attempt.childRunId ||
      attempt.status !== "queued" ||
      attempt.control === "user" ||
      attempt.model !== model ||
      !binding ||
      binding.driver !== driver ||
      binding.projectId !== projectId ||
      !modelSelectionsEqual(
        binding.selection,
        createModelSelection(attempt.providerInstanceId, model, options),
      ) ||
      (pinnedInstanceId !== null && pinnedInstanceId !== attempt.providerInstanceId)
    )
      return hold("stale-attempt");
  }
  const expected = worker.effort ? [worker.effort] : [];
  if (
    !modelSelectionsEqual(
      createModelSelection(worker.providerInstanceId, model, expected),
      createModelSelection(worker.providerInstanceId, model, options),
    )
  )
    return hold("incompatible");
  if (
    worker.accounts &&
    (worker.accounts.driver !== driver || worker.accounts.projectId !== projectId)
  )
    return hold("scope");
  const pin = current?.attempt.providerInstanceId ?? pinnedInstanceId;
  const candidates = [];
  const rejected = new Set<HoldReason>();
  const instances = new Set(
    plan.limits.workers
      .filter(
        (choice) =>
          choice.model === model &&
          choice.effort?.id === worker.effort?.id &&
          choice.effort?.value === worker.effort?.value &&
          (!worker.accounts || worker.accounts.instances.includes(choice.providerInstanceId)) &&
          projectInstances.has(choice.providerInstanceId),
      )
      .map((choice) => choice.providerInstanceId),
  );
  if (!instances.size || (pin !== null && !instances.has(pin))) return hold("scope");
  for (const instanceId of instances) {
    const provider = providers.get(instanceId);
    if (provider === undefined) continue;
    const account = candidate(
      batch,
      provider,
      request,
      model,
      nowMs,
      task.workerFit?.requiredCapabilities,
    );
    if (typeof account === "string") {
      if (pin === null || instanceId === pin) rejected.add(account);
      continue;
    }
    candidates.push(account);
  }
  const target = candidates.find(
    (account) => account.providerInstanceId === (pin ?? worker.providerInstanceId),
  );
  if ((pin !== null && !target) || !candidates.length) {
    if (!rejected.size) return hold("unavailable");
    return hold(rejected.size === 1 ? [...rejected][0]! : "no-eligible-account");
  }
  // A model alias can resolve differently per login. Without a trusted catalog
  // to disambiguate it, never let discovery order choose the executed model.
  const slug = target?.slug ?? candidates[0]!.slug;
  if (!target && candidates.some((account) => account.slug !== slug)) return hold("incompatible");
  if (current && current.binding?.slug !== slug) return hold("stale-attempt");
  if (current && target?.accountKey !== current.binding?.accountKey) return hold("identity");
  if (reviewer) {
    const review = providers.get(reviewer.providerInstanceId);
    const reviewModel = review && resolveModel(review, reviewer.model, cwd, nowMs);
    if (
      !review ||
      !reviewModel ||
      reviewModel === "unavailable" ||
      !independenceAllows(
        plan.limits.reviewIndependence,
        teamleadIndependence(
          { driver, model, executedModel: slug },
          { driver: review.driver, model: reviewer.model, executedModel: reviewModel.slug },
        ),
      )
    )
      return hold("review");
  }

  const load = new Map<string, { activeReservations: number; lastAssignedAtMs: number | null }>();
  const accounts = candidates.filter((account) => account.slug === slug);
  for (const { accountKey, lastAssignedAtMs } of accounts) {
    const previous = load.get(accountKey)?.lastAssignedAtMs;
    load.set(accountKey, {
      activeReservations: 0,
      lastAssignedAtMs:
        previous != null && lastAssignedAtMs !== null
          ? Math.max(previous, lastAssignedAtMs)
          : (previous ?? lastAssignedAtMs),
    });
  }

  const count = (binding: Binding, justReserved: boolean) => {
    const row = load.get(binding.accountKey);
    if (binding.driver !== driver || !row) return;
    row.activeReservations++;
    if (justReserved) row.lastAssignedAtMs = nowMs;
  };
  for (const assignment of batch.assignments) {
    if (assignment === current || assignment.scope.environmentId !== scope.environmentId) continue;
    if (!assignment.binding) {
      // A legacy assignment can occupy its own instance. Its login cannot be reconstructed.
      const index = accounts.findIndex(
        (a) => a.providerInstanceId === assignment.attempt.providerInstanceId,
      );
      if (index >= 0) accounts.splice(index, 1);
      continue;
    }
    if (
      !assignment.binding.accountKey.trim() ||
      assignment.binding.selection.instanceId !== assignment.attempt.providerInstanceId
    )
      return hold("assignments");
    count(assignment.binding, false);
  }
  for (const { binding } of reservations) count(binding, true);
  const ranked = rankWorkerAccount({
    assignment: request.assignment,
    driver,
    model,
    ...(worker.effort && { effort: worker.effort }),
    pinnedInstanceId: pin,
    projectInstances,
    planWorkers: plan.limits.workers,
    accounts,
    nowMs,
    maxAgeMs,
    loadByAccount: load,
  });
  if (ranked._tag === "hold") return hold(ranked.reason, ranked.retryAtMs);
  const selected = accounts.find((a) => a.providerInstanceId === ranked.providerInstanceId)!;
  return {
    ref,
    reason: pinnedInstanceId === null ? "subscription-headroom" : "pinned",
    binding: {
      projectId,
      driver,
      accountKey: selected.accountKey,
      slug,
      selection: createModelSelection(ranked.providerInstanceId, model, options),
    },
  };
}

type Operation<A> = Effect.Effect<A, TeamleadError | SqlError.SqlError | Schema.SchemaError>;
type Persist = (selected: readonly Reservation[]) => Operation<void>;

export class TeamleadWorkerAccountSelection extends Context.Service<
  TeamleadWorkerAccountSelection,
  {
    readonly reserveBatch: (
      read: Operation<WorkerBatch>,
      persist: Persist,
    ) => Operation<readonly Outcome[]>;
    readonly revalidateBatch: (read: Operation<WorkerBatch>) => Operation<readonly Outcome[]>;
  }
>()("t3/orchestration-v2/TeamleadWorkerAccountSelection") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Both callbacks run in the scheduler's transaction. Only read cached discovery
  // and current scheduling state here. Dispatch happens after commit.
  const run = Effect.fn("TeamleadWorkerAccountSelection.run")(function* (
    read: Operation<WorkerBatch>,
    persist?: Persist,
  ) {
    const batch = yield* read;
    const now = yield* Clock.currentTimeMillis;
    const providers = new Map<ProviderInstanceId, ServerProvider | null>();
    for (const [id, rows] of Map.groupBy(batch.providers, (provider) => provider.instanceId)) {
      providers.set(id, rows.length === 1 ? rows[0]! : null);
    }
    const reservations: Reservation[] = [];
    const outcomes = batch.requests.map((request): Outcome => {
      const result = decide(batch, request, providers, reservations, !persist, now);
      if (!("binding" in result)) {
        const { taskId, attemptId, planVersion } = request;
        return { ref: { taskId, attemptId, planVersion }, ...result };
      }
      if (persist) reservations.push(result);
      const { ref, reason, binding } = result;
      return {
        ref,
        _tag: "selected",
        reason,
        message: messages[reason],
        selection: binding.selection,
      };
    });
    if (persist && reservations.length) yield* persist(reservations);
    return outcomes;
  }, sql.withTransaction);
  return TeamleadWorkerAccountSelection.of({
    reserveBatch: Effect.fn("TeamleadWorkerAccountSelection.reserveBatch")((read, persist) =>
      run(read, persist),
    ),
    revalidateBatch: Effect.fn("TeamleadWorkerAccountSelection.revalidateBatch")((read) =>
      run(read),
    ),
  });
});

export const layer = Layer.effect(TeamleadWorkerAccountSelection, make);
