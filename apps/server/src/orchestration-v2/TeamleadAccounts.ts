import {
  type ProviderInstanceId,
  type TeamleadScope,
  type TeamleadStoredPlan,
  type TeamleadAttempt,
  TeamleadError,
  teamleadModelAllowed,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Equal from "effect/Equal";
import { TeamleadProjectionStore } from "./TeamleadProjectionStore.ts";
import {
  TeamleadWorkerAccountSelection,
  type WorkerBatch,
} from "./TeamleadWorkerAccountSelection.ts";

export type Catalog = (
  scope: TeamleadScope,
) => Effect.Effect<
  Pick<WorkerBatch, "projectId" | "cwd" | "providers" | "projectInstances">,
  TeamleadError
>;

const denied = (message: string) => new TeamleadError({ code: "forbidden", message });
export const make = Effect.fn("TeamleadAccounts.make")(function* (catalog?: Catalog) {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const store = yield* TeamleadProjectionStore;
  const selection = yield* TeamleadWorkerAccountSelection;
  const snapshot = Effect.fn("TeamleadAccounts.snapshot")(function* (
    scope: TeamleadScope,
    version: number,
  ) {
    if (!catalog) return yield* denied("Worker accounts unavailable.");
    const current = yield* catalog(scope);
    const { projectId, providers, projectInstances } = current;
    const keys = new Map<ProviderInstanceId, string>();
    for (const p of providers) {
      if (
        !projectInstances.has(p.instanceId) ||
        !p.isolatedWorkerAccount ||
        !p.auth.email ||
        p.auth.status !== "authenticated" ||
        p.auth.endpoint
      )
        continue;
      const login = [p.driver, p.auth.email.trim().toLowerCase(), p.auth.workspaceId ?? ""]
        .map(encodeURIComponent)
        .join(":");
      keys.set(
        p.instanceId,
        Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(login))),
      );
    }
    const rows = yield* sql<{
      instance_id: ProviderInstanceId;
      account_key: string;
    }>`SELECT instance_id,account_key FROM teamlead_account_consent WHERE environment_id=${scope.environmentId} AND lead_id=${scope.leadThreadId} AND project_id=${projectId} AND plan_version=${version}`;
    const consent = new Map(rows.map((row) => [row.instance_id, row.account_key]));
    return { ...current, keys, consent };
  });
  const authorize = Effect.fn("TeamleadAccounts.authorize")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    previous: TeamleadStoredPlan | undefined,
    user: boolean,
  ) {
    if (!plan.tasks.some((t) => t.worker.accounts)) return;
    const { projectId, keys, consent, providers } = yield* snapshot(scope, previous?.version ?? 0);
    const entries = new Map<ProviderInstanceId, string>();
    for (const task of plan.tasks) {
      const { worker } = task;
      const pool = worker.accounts;
      if (!pool) continue;
      const old = previous?.tasks.find((t) => t.taskId === task.taskId)?.worker;
      const carried =
        old && Equal.equals(old.accounts, pool) && teamleadModelAllowed([old], worker);
      if (worker.manual || pool.projectId !== projectId || (!carried && !user))
        return yield* denied(
          "Select worker accounts for this project in the plan before approval.",
        );
      for (const id of pool.instances) {
        const p = providers.find((p) => p.instanceId === id);
        // Editing another account must not silently renew permission for a changed login.
        const retained = old?.accounts?.instances.includes(id);
        const key = retained ? consent.get(id) : keys.get(id);
        if (
          !key ||
          (!carried && (p?.driver !== pool.driver || !p.usageLimits?.subscriptionOnly)) ||
          !teamleadModelAllowed(plan.limits?.workers ?? [], { ...worker, providerInstanceId: id })
        )
          return yield* denied(
            "Check project access, login and subscription limits before allowing this account.",
          );
        if (entries.has(id) && entries.get(id) !== key)
          return yield* denied("Account changed. Review all affected assignments.");
        entries.set(id, key);
      }
    }
    for (const [id, key] of entries)
      yield* sql`INSERT INTO teamlead_account_consent(environment_id,lead_id,plan_version,project_id,instance_id,account_key) VALUES(${scope.environmentId},${scope.leadThreadId},${plan.version},${projectId},${id},${key})`;
  });
  const read = Effect.fn("TeamleadAccounts.read")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    attempt: TeamleadAttempt,
    revalidate: boolean,
  ) {
    const worker = plan.tasks.find((t) => t.taskId === attempt.taskId)?.worker;
    if (!worker?.accounts || !plan.limits) return yield* denied("No approved worker accounts.");
    const { keys, consent, ...current } = yield* snapshot(scope, plan.version);
    const prior = attempt.correction
      ? yield* store.getAttempt(scope, attempt.correction.from)
      : null;
    const batch: WorkerBatch = {
      ...current,
      scope,
      plan: { ...plan, limits: plan.limits },
      maxAgeMs: 300_000,
      requests: [
        {
          taskId: attempt.taskId,
          attemptId: attempt.attemptId,
          planVersion: attempt.planVersion,
          assignment: "new",
          driver: worker.accounts.driver,
          pinnedInstanceId: revalidate
            ? attempt.providerInstanceId
            : (prior?.providerInstanceId ?? null),
          options: worker.effort ? [worker.effort] : [],
        },
      ],
      assignments: (yield* store.listActive(scope.environmentId)).map((row) => ({
        ...row,
        binding: row.binding ?? null,
      })),
      capability: (p) => {
        const key = keys.get(p.instanceId);
        if (!key) return "unsupported";
        return {
          accountKey: key,
          optedInAccountKey: consent.get(p.instanceId) ?? null,
          authorized: current.projectInstances.has(p.instanceId),
          canStartSession: true,
          subscriptionOnly: p.usageLimits?.subscriptionOnly === true,
          usage: { accountKey: key, observed: "full" },
          maxConcurrency: Number.MAX_SAFE_INTEGER,
          lastAssignedAtMs: null,
        };
      },
    };
    return batch;
  });
  const reserve = Effect.fn("TeamleadAccounts.reserve")(function* (
    scope: TeamleadScope,
    plan: TeamleadStoredPlan,
    attempt: TeamleadAttempt,
    revision: number,
  ) {
    const [outcome] = yield* selection.reserveBatch(
      read(scope, plan, attempt, false),
      ([reservation]) =>
        Effect.gen(function* () {
          if (!reservation) return;
          const { binding } = reservation;
          yield* store.reserveLaunch(
            scope,
            revision,
            { ...attempt, providerInstanceId: binding.selection.instanceId },
            binding,
          );
        }),
    );
    return outcome!;
  });
  const confirm = Effect.fn("TeamleadAccounts.confirm")(function* (
    scope: TeamleadScope,
    attempt: TeamleadAttempt,
  ) {
    const plan = yield* store.getPlan({ scope, planVersion: attempt.planVersion });
    if (!plan) return false;
    const [outcome] = yield* selection.revalidateBatch(read(scope, plan, attempt, true));
    if (outcome?._tag === "hold") return yield* denied(outcome.message);
    return !!outcome;
  });
  return { authorize, reserve, confirm };
});
