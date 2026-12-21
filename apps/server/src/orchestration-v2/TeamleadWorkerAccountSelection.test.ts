import * as SqlClient from "effect/sql/SqlClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  TeamleadAttempt,
  TeamleadAttemptId,
  type TeamleadCommand,
  TeamleadPlan,
  TeamleadTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { CURSOR_USAGE_WINDOWS } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import * as Store from "./TeamleadProjectionStore.ts";
import * as Selection from "./TeamleadWorkerAccountSelection.ts";

type Batch = Selection.WorkerBatch;
const decodePlan = Schema.decodeUnknownSync(TeamleadPlan);
const decodeAttempt = Schema.decodeEffect(TeamleadAttempt);
const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
const now = 1_800_000_000_000;
const checkedAt = iso(now);
const resetsAt = iso(now + 300_000);
const scope = { environmentId: EnvironmentId.make("owner"), leadThreadId: ThreadId.make("lead") };
const projectId = ProjectId.make("project");
const a = ProviderInstanceId.make("first");
const b = ProviderInstanceId.make("second");
const options = [{ id: "reasoningEffort", value: "high" }];
const memory = Selection.layer.pipe(Layer.provide(Sqlite.layerMemory));

function window(
  id: string,
  usedPercent: number,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow {
  return { id, label: id, kind: "session", usedPercent, resetsAt, ...extra };
}

function seat(usedPercent: number) {
  return codexRateLimitsToLimits({
    checkedAt,
    snapshot: {
      primary: { usedPercent, resetsAt: (now + 300_000) / 1000 },
      secondary: { usedPercent: 10, resetsAt: (now + 600_000) / 1000 },
      individualLimit: { remainingPercent: 0, resetsAt: (now + 3_600_000) / 1000 },
    },
  });
}

function claude(usedPercent: number) {
  const rate_limits = {
    five_hour: { utilization: 10, resets_at: resetsAt },
    seven_day: { utilization: 10, resets_at: resetsAt },
    model_scoped: [
      { display_name: "Fable", utilization: 100, resets_at: resetsAt },
      { display_name: "Sonnet", utilization: usedPercent, resets_at: resetsAt },
    ],
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  };
  return claudeUsageResponseToLimits({
    checkedAt,
    response: { rate_limits_available: true, rate_limits },
  }).limits;
}

function claudeWithSpend(plan: number | null, spend: number) {
  const limit = plan === null ? null : { utilization: plan, resets_at: resetsAt };
  return claudeUsageResponseToLimits({
    checkedAt,
    response: {
      rate_limits_available: true,
      rate_limits: {
        five_hour: limit,
        seven_day: limit,
        extra_usage: {
          is_enabled: true,
          monthly_limit: 100,
          used_credits: spend,
          utilization: spend,
        },
      },
    },
  }).limits;
}

function cursor(autoPercentUsed: number | null, apiPercentUsed: number | null, reset = resetsAt) {
  const planUsage = {
    totalPercentUsed: Math.max(autoPercentUsed ?? 0, apiPercentUsed ?? 0),
    autoPercentUsed,
    apiPercentUsed,
  };
  return {
    checkedAt,
    windows: CURSOR_USAGE_WINDOWS.flatMap(({ id, label }) => {
      const used = planUsage[id];
      return used === null ? [] : [window(id, used, { label, kind: "monthly", resetsAt: reset })];
    }),
  };
}

function capability(key: string) {
  return {
    authorized: true,
    accountKey: key,
    optedInAccountKey: key,
    canStartSession: true,
    subscriptionOnly: true,
    usage: { accountKey: key, observed: "full" as const },
    maxConcurrency: 1,
    lastAssignedAtMs: null,
  };
}

function fixture(
  kind = "codex",
  model = "gpt-test",
  limits: (used: number) => ServerProviderUsageLimits = seat,
): Batch {
  const driver = ProviderDriverKind.make(kind);
  const providers = [a, b].map((instanceId, index): ServerProvider => ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    checkedAt,
    auth: { status: "authenticated" },
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: model,
        name: model,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              type: "select",
              id: "reasoningEffort",
              label: "Effort",
              options: [{ id: "high", label: "High" }],
            },
          ],
        },
      },
    ],
    usageLimits: limits(index ? 45 : 20),
  }));
  const requests = ["one", "two", "three"].map((id) => ({
    planVersion: 1,
    taskId: TeamleadTaskId.make(id),
    attemptId: TeamleadAttemptId.make("attempt-" + id),
    assignment: "new" as const,
    driver,
    options,
    pinnedInstanceId: null,
  }));
  const plan = decodePlan({
    version: 1,
    brief: "Implement",
    baseSha: "a".repeat(40),
    maxParallelism: 3,
    limits: {
      workers: [a, b].map((providerInstanceId) => ({
        providerInstanceId,
        model,
        effort: options[0],
      })),
      reviewers: [],
      maxTasks: 3,
      requireReview: false,
    },
    tasks: requests.map(({ taskId }) => ({
      taskId,
      title: taskId,
      brief: "Implement",
      dependsOn: [],
      worker: {
        environmentId: scope.environmentId,
        providerInstanceId: a,
        model,
        effort: options[0],
        role: "implementation",
      },
    })),
  });
  return {
    scope,
    projectId,
    plan,
    providers,
    cwd: "/project",
    maxAgeMs: 60_000,
    requests,
    projectInstances: new Set([a, b]),
    assignments: [],
    capability: (provider) => capability("private-" + provider.instanceId),
  };
}

const reserve = Effect.fn("test.reserve")(function* (batch: Batch) {
  const service = yield* Selection.TeamleadWorkerAccountSelection;
  yield* TestClock.setTime(now);
  return yield* service.reserveBatch(Effect.succeed(batch), () => Effect.void);
});

it.effect.each([
  { kind: "codex", model: "gpt-test", limits: seat },
  { kind: "claudeAgent", model: "claude-sonnet-test", limits: claude },
  ...["composer-2", "auto", "default", "grok-4"].map((model) => ({
    kind: "cursor",
    model,
    limits: (used: number) => cursor(used, used),
  })),
  {
    kind: "cursor",
    model: "gpt-5",
    limits: (used: number) => cursor(used === 20 ? 100 : 0, used),
  },
  {
    kind: "antigravity",
    model: "gemini-test",
    limits: (used: number) => ({
      checkedAt,
      windows: [window("3p-5h", 100), window("gemini-weekly", used, { kind: "weekly" })],
    }),
  },
  {
    kind: "antigravity",
    model: "claude-test",
    limits: (used: number) => ({
      checkedAt,
      windows: [window("gemini-5h", used === 20 ? 99 : 0), window("3p-5h", used)],
    }),
  },
  {
    kind: "opencode",
    model: "opencode/model",
    limits: (used: number) => ({
      checkedAt,
      windows: [
        window("go_weekly", 100),
        window("budget_model", 100, { modelIds: ["opencode/other"] }),
        window("budget_all", used, { providerIds: ["opencode", "console-custom"] }),
      ],
    }),
  },
  {
    kind: "opencode",
    model: "anthropic/direct",
    limits: (used: number) => ({
      checkedAt,
      windows: [
        window("budget_all", 100, { providerIds: ["opencode", "console-custom"] }),
        window("budget_direct", used, { modelIds: ["anthropic/direct"] }),
      ],
    }),
  },
] as const)(
  "ranks two $kind logins using only $model limits and reserves in order",
  ({ kind, model, limits }) =>
    Effect.gen(function* () {
      const batch = fixture(kind, model, limits);
      const outcomes = yield* reserve(batch);
      assert.deepEqual(
        outcomes.map((r) => (r._tag === "selected" ? r.selection : r.reason)),
        [createModelSelection(a, model, options), createModelSelection(b, model, options), "busy"],
      );
      assert.notInclude(JSON.stringify(outcomes), "private-");
      const pinned = { ...batch.requests[0]!, pinnedInstanceId: a };
      const [hold] = yield* reserve({
        ...batch,
        requests: [pinned],
        providers: [{ ...batch.providers[0]!, usageLimits: limits(100) }, batch.providers[1]!],
      });
      assert.deepInclude(hold, {
        _tag: "hold",
        reason: "exhausted",
        retryAtMs: Date.parse(resetsAt),
      });
    }).pipe(Effect.provide(memory)),
);

it.effect.each([80, 100])(
  "ignores Claude extra usage at %i percent when ranking subscriptions",
  (spend) =>
    Effect.gen(function* () {
      const batch = fixture("claudeAgent", "claude-sonnet-test", (used) =>
        used === 20 ? claudeWithSpend(10, spend) : claudeWithSpend(used, 0),
      );
      const results = yield* reserve(batch);
      assert.deepEqual(
        results.map((r) => (r._tag === "selected" ? r.selection.instanceId : r.reason)),
        [a, b, "busy"],
      );
    }).pipe(Effect.provide(memory)),
);

it.effect("never substitutes Claude extra usage for missing or exhausted subscription limits", () =>
  Effect.gen(function* () {
    const batch = fixture("claudeAgent", "claude-sonnet-test", () => claudeWithSpend(null, 10));
    const [result] = yield* reserve(batch);
    assert.equal(result?.reason, "usage-unavailable");
    const [exhausted] = yield* reserve({
      ...batch,
      providers: [{ ...batch.providers[0]!, usageLimits: claudeWithSpend(100, 10) }],
    });
    assert.deepInclude(exhausted, { reason: "exhausted", retryAtMs: Date.parse(resetsAt) });
  }).pipe(Effect.provide(memory)),
);

it.effect("uses either Cursor allowance only with fresh evidence for both pools", () =>
  Effect.gen(function* () {
    const batch = fixture("cursor", "composer-2", () => cursor(45, 45));
    for (const usageLimits of [cursor(100, 10), cursor(10, 100)]) {
      const [best] = yield* reserve({
        ...batch,
        providers: [{ ...batch.providers[0]!, usageLimits }, batch.providers[1]!],
      });
      assert.deepInclude(best, { selection: createModelSelection(a, "composer-2", options) });
    }
    const stale = now - batch.maxAgeMs;
    const observed = (auto: number, api: number) =>
      new Map([
        ["autoPercentUsed", auto],
        ["apiPercentUsed", api],
      ]);
    for (const [usageLimits, evidence, reason] of [
      [cursor(null, 10), "full", "usage-unavailable"],
      [cursor(10, null), "full", "usage-unavailable"],
      [cursor(10, 100), observed(now, stale), "usage-unavailable"],
      [cursor(100, 10), observed(stale, now), "usage-unavailable"],
      [cursor(10, 10), new Map([["apiPercentUsed", now]]), "usage-unavailable"],
      [cursor(100, 100, checkedAt), "full", "usage-unavailable"],
      [cursor(10, 10), observed(now, now), "subscription-headroom"],
    ] as const) {
      const [result] = yield* reserve({
        ...batch,
        providers: [{ ...batch.providers[0]!, usageLimits }],
        capability: () => ({
          ...capability("one"),
          usage: { accountKey: "one", observed: evidence },
        }),
      });
      assert.equal(result?.reason, reason);
    }
  }).pipe(Effect.provide(memory)),
);

it.effect("holds on unknown or stale applicable limits, even after sparse updates or reset", () =>
  Effect.gen(function* () {
    const batch = fixture("antigravity", "antigravity-default");
    const provider = batch.providers[0]!;
    const models = [
      { ...provider.models[0]!, slug: "gemini-test", aliases: ["antigravity-default"] },
    ];
    const gemini = window("gemini-5h", 30);
    const other = window("3p-5h", 100);
    const check = (
      usageLimits: ServerProviderUsageLimits,
      observed: ReadonlyMap<string, number> | "full" = "full",
    ) =>
      reserve({
        ...batch,
        requests: [batch.requests[0]!],
        providers: [{ ...provider, models, usageLimits }],
        capability: () => ({ ...capability("one"), usage: { accountKey: "one", observed } }),
      });
    for (const limits of [
      { checkedAt, windows: [other] },
      { checkedAt, windows: [other, { ...gemini, resetsAt: checkedAt }] },

      {
        checkedAt,
        windows: [gemini],
        unavailable: { reason: "probeFailed" as const, message: "private-error" },
      },
      { checkedAt: iso(now - batch.maxAgeMs), windows: [gemini] },
    ]) {
      const [result] = yield* check(limits);
      assert.equal(result?.reason, "usage-unavailable");
      assert.notInclude(JSON.stringify(result), "private-error");
    }
    const usage = { checkedAt, windows: [other, gemini] };
    assert.equal(
      (yield* check({
        checkedAt,
        windows: [gemini, window("scoped", 100, { modelIds: ["antigravity-default"] })],
      }))[0]?.reason,
      "exhausted",
    );
    assert.equal((yield* check({ ...usage, needsUsageAccess: true }))[0]?.reason, "usage-access");
    assert.equal(
      (yield* check({ ...usage, unavailable: { reason: "unsupported" } }))[0]?.reason,
      "unsupported",
    );
    assert.equal((yield* check(usage, new Map([[other.id, now]])))[0]?.reason, "usage-unavailable");
    assert.equal(
      (yield* check(usage, new Map([[gemini.id, now - batch.maxAgeMs]])))[0]?.reason,
      "usage-unavailable",
    );
    assert.equal((yield* check(usage, new Map([[gemini.id, now]])))[0]?._tag, "selected");
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "refuses denied, unsupported, stale or incompatible pins without relaxing project or plan scope",
  () =>
    Effect.gen(function* () {
      const batch = fixture();
      const first = batch.providers[0]!;
      const request = { ...batch.requests[0]!, pinnedInstanceId: a };
      const cases: Array<[Partial<Batch>, string]> = [
        [{ projectInstances: new Set([b]) }, "scope"],
        [{ capability: () => "unsupported" }, "unsupported"],
        [{ capability: () => ({ ...capability("one"), authorized: false }) }, "denied"],
        [{ capability: () => ({ ...capability("one"), subscriptionOnly: false }) }, "unsupported"],
        [{ capability: () => ({ ...capability("one"), optedInAccountKey: "old" }) }, "denied"],
        [
          { capability: () => ({ ...capability("one"), usage: capability("old").usage }) },
          "usage-unavailable",
        ],
        [{ providers: [...batch.providers, first] }, "incompatible"],
        [{ providers: [{ ...first, auth: { status: "unknown" } }] }, "unavailable"],
        [{ providers: [{ ...first, checkedAt: iso(now - batch.maxAgeMs) }] }, "unavailable"],
        [
          {
            providers: [
              {
                ...first,
                workspaceSnapshots: [
                  { cwd: batch.cwd, checkedAt, models: [], skills: [], slashCommands: [] },
                ],
              },
            ],
          },
          "incompatible",
        ],
        [
          { requests: [{ ...request, options: [{ id: "reasoningEffort", value: "other" }] }] },
          "incompatible",
        ],
        [{ requests: [{ ...request, assignment: "retry" }] }, "not-new"],
        [{ requests: [{ ...request, planVersion: 2 }] }, "scope"],
        [{ requests: [request, request] }, "stale-attempt"],
        [
          {
            plan: {
              ...batch.plan,
              tasks: batch.plan.tasks.map((t) => ({
                ...t,
                reviewer: { providerInstanceId: b, model: t.worker.model, autoAccept: true },
              })),
            },
          },
          "review",
        ],
      ];
      for (const [change, reason] of cases) {
        const [result] = yield* reserve({ ...batch, requests: [request], ...change });
        assert.equal(result?.reason, reason);
      }
      const plan = {
        ...batch.plan,
        limits: { ...batch.plan.limits, workers: batch.plan.limits.workers.slice(0, 1) },
      };
      assert.equal(
        (yield* reserve({ ...batch, plan, requests: [{ ...request, pinnedInstanceId: b }] }))[0]
          ?.reason,
        "scope",
      );
    }).pipe(Effect.provide(memory)),
);

it.effect("selects a ready alternate even when the configured catalog is unavailable", () =>
  Effect.gen(function* () {
    const batch = fixture();
    const first = batch.providers[0]!;
    const second = batch.providers[1]!;
    const request = batch.requests[0]!;
    const stale = {
      cwd: batch.cwd,
      checkedAt: iso(now - 301_000),
      skills: [],
      slashCommands: [],
    };
    const cases: Batch["providers"][] = [
      [{ ...first, enabled: false }, second],
      [{ ...first, auth: { status: "unauthenticated" }, models: [] }, second],
      [second],
      [{ ...first, workspaceSnapshots: [stale] }, second],
    ];
    for (const providers of cases) {
      const [pinned] = yield* reserve({
        ...batch,
        providers,
        requests: [{ ...request, pinnedInstanceId: a }],
      });
      assert.equal(pinned?.reason, "unavailable");
      for (const pinnedInstanceId of [null, b]) {
        const [result] = yield* reserve({
          ...batch,
          providers,
          requests: [{ ...request, pinnedInstanceId }],
        });
        assert.deepInclude(result, {
          _tag: "selected",
          selection: createModelSelection(b, "gpt-test", options),
        });
      }
    }
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "resolves an ambiguous alias only with an eligible catalog and checks reviewer independence",
  () =>
    Effect.gen(function* () {
      const batch = fixture();
      const request = batch.requests[0]!;
      const model = batch.plan.tasks[0]!.worker.model;
      const providers = batch.providers.map((provider) => ({
        ...provider,
        models: [
          { ...provider.models[0]!, aliases: [model], slug: provider.instanceId + "-model" },
        ],
      }));
      const third = ProviderInstanceId.make("missing");
      const plan = decodePlan({
        ...batch.plan,
        limits: {
          ...batch.plan.limits,
          workers: [
            ...batch.plan.limits.workers,
            { providerInstanceId: third, model, effort: options[0] },
          ],
        },
        tasks: batch.plan.tasks.map((task) => ({
          ...task,
          worker: { ...task.worker, providerInstanceId: third },
        })),
      });
      const ambiguous = { ...batch, providers, plan, requests: [request] };
      assert.equal((yield* reserve(ambiguous))[0]?.reason, "incompatible");
      const pinned = { ...ambiguous, requests: [{ ...request, pinnedInstanceId: b }] };
      assert.deepInclude((yield* reserve(pinned))[0], {
        selection: createModelSelection(b, model, options),
      });
      const reviewer = { providerInstanceId: a, model: "second-model", autoAccept: true };
      const reviewed = decodePlan({
        ...plan,
        limits: { ...plan.limits, reviewers: [reviewer], reviewIndependence: "same-provider" },
        tasks: plan.tasks.map((task) => ({ ...task, reviewer })),
      });
      const review = { ...providers[0]!, models: providers[1]!.models };
      assert.equal(
        (yield* reserve({ ...pinned, plan: reviewed, providers: [review, providers[1]!] }))[0]
          ?.reason,
        "review",
      );
    }).pipe(Effect.provide(memory)),
);

it.effect("shares the tighter limits and concurrency of login aliases, including on a pin", () =>
  Effect.gen(function* () {
    const batch = { ...fixture(), capability: () => capability("one") };
    const requests = [{ ...batch.requests[0]!, pinnedInstanceId: b }, batch.requests[1]!];
    const results = yield* reserve({ ...batch, requests });
    assert.deepEqual(
      results.map((r) => r.reason),
      ["pinned", "busy"],
    );
    const providers = [{ ...batch.providers[0]!, usageLimits: seat(100) }, batch.providers[1]!];
    assert.equal((yield* reserve({ ...batch, requests, providers }))[0]?.reason, "exhausted");
  }).pipe(Effect.provide(memory)),
);

it.effect("counts running work by its reserved login across leads without moving a session", () =>
  Effect.gen(function* () {
    const batch = fixture();
    const request = batch.requests[0]!;
    const alias = ProviderInstanceId.make("alias");
    const model = batch.plan.tasks[0]!.worker.model;
    const attempt = yield* decodeAttempt({
      ...request,
      delegationId: "delegate-active",
      child: { environmentId: scope.environmentId, threadId: "active" },
      childRunId: "run",
      providerInstanceId: alias,
      model,
      status: "running",
      workState: "working",
      hasPendingChildRuns: false,
      pendingApproval: null,
      questions: [],
    });
    const row = {
      scope: { ...scope, leadThreadId: ThreadId.make("other") },
      attempt,
      cancelRequested: false,
      binding: {
        driver: request.driver,
        projectId,
        accountKey: "private-" + a,
        slug: model,
        selection: createModelSelection(alias, model, options),
      },
    };
    const [result] = yield* reserve({ ...batch, assignments: [row] });
    assert.deepInclude(result, {
      _tag: "selected",
      selection: createModelSelection(b, model, options),
    });
    const [legacy] = yield* reserve({
      ...batch,
      assignments: [{ ...row, attempt: { ...attempt, providerInstanceId: a }, binding: null }],
    });
    assert.deepInclude(legacy, {
      _tag: "selected",
      selection: createModelSelection(b, model, options),
    });
    const [existing] = yield* reserve({ ...batch, assignments: [{ ...row, scope }] });
    assert.equal(existing?.reason, "stale-attempt");
    assert.equal(attempt.providerInstanceId, alias);
  }).pipe(Effect.provide(memory)),
);

const command = (expectedRevision: number, action: TeamleadCommand["action"]): TeamleadCommand => ({
  scope,
  commandId: CommandId.make("cmd-" + expectedRevision),
  expectedRevision,
  action,
});
const actor = { kind: "user", id: "owner" } as const;

const allow = Effect.fn("test.allow")(function* (id: ProviderInstanceId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO teamlead_account_consent(environment_id,lead_id,project_id,plan_version,instance_id,account_key)
 VALUES(${scope.environmentId},${scope.leadThreadId},${projectId},1,${id},${"private-" + id})`;
});

const scheduler = Effect.fn("test.scheduler")(function* (batch: Batch) {
  const service = yield* Selection.TeamleadWorkerAccountSelection;
  const store = yield* Store.TeamleadProjectionStore;
  const read = Effect.fn("test.read")(function* (
    requests: Batch["requests"],
    change: Partial<Batch> = {},
  ) {
    const rows = yield* store.listActive(scope.environmentId);
    return {
      ...batch,
      ...change,
      requests,
      assignments: rows.map((row) => ({ ...row, binding: row.binding ?? null })),
    };
  });
  const start = (requests: Batch["requests"], denySecond = false) =>
    service.reserveBatch(read(requests), (selected) =>
      Effect.gen(function* () {
        let revision = (yield* store.getSession(scope))!.revision;
        for (const { ref, binding } of selected) {
          const queued = yield* decodeAttempt({
            ...ref,
            baseSha: batch.plan.baseSha,
            delegationId: "delegate-" + ref.attemptId,
            child: null,
            childRunId: null,
            providerInstanceId: binding.selection.instanceId,
            model: binding.selection.model,
            requestedEffort:
              denySecond && ref === selected[1]?.ref ? { id: "effort", value: "low" } : options[0]!,
            status: "queued",
            workState: "working",
            hasPendingChildRuns: false,
            pendingApproval: null,
            questions: [],
          });
          revision = yield* store.reserveLaunch(scope, revision, queued, binding);
        }
      }),
    );
  const validate = (requests: Batch["requests"], change?: Partial<Batch>) =>
    service.revalidateBatch(read(requests, change));
  return { store, start, validate };
});

it.effect(
  "persists a two-account batch from one configured instance and reloads private bindings",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const original = fixture();
      const { requests } = original;
      const plan = decodePlan({
        ...original.plan,
        tasks: original.plan.tasks.map((task, index) => ({
          ...task,
          worker:
            index === 2
              ? { ...task.worker, manual: true }
              : {
                  ...task.worker,
                  accounts: { projectId, driver: requests[0]!.driver, instances: [a, b] },
                },
        })),
      });
      const batch = { ...original, plan };
      const { store, start, validate } = yield* scheduler(batch);
      yield* store.commitCommand(command(0, { _tag: "propose", plan }), actor);
      yield* store.commitCommand(
        command(1, { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: plan.baseSha }),
        actor,
      );
      const pair = requests.slice(0, 2);
      yield* Effect.flip(start(pair));
      assert.deepEqual(yield* store.listActive(scope.environmentId), []);
      yield* allow(a);
      const denied = yield* Effect.flip(start(pair));
      assert.equal(denied.message, "The current login is not approved for this plan.");
      assert.deepEqual(yield* store.listActive(scope.environmentId), []);
      yield* allow(b);
      const failure = yield* Effect.flip(start(pair, true));
      assert.equal(failure.message, "Attempt does not match the approved task.");
      assert.deepEqual(yield* store.listActive(scope.environmentId), []);
      assert.equal((yield* store.getSession(scope))?.revision, 2);
      yield* start(pair);
      const active = yield* store.listActive(scope.environmentId);
      assert.deepEqual(
        pair.map(
          (r) =>
            active.find(({ attempt }) => attempt.attemptId === r.attemptId)?.attempt
              .providerInstanceId,
        ),
        [a, b],
      );
      assert.deepEqual(
        (yield* validate(pair)).map((r) => r._tag),
        ["selected", "selected"],
      );
      assert.equal((yield* start([requests[2]!]))[0]?.reason, "busy");
      const first = active.find(({ attempt }) => attempt.providerInstanceId === a)!;
      const pinned = yield* decodeAttempt({
        ...first.attempt,
        taskId: requests[2]!.taskId,
        attemptId: requests[2]!.attemptId,
        delegationId: "delegate-pinned",
      });
      yield* Effect.flip(store.reserveLaunch(scope, 4, { ...pinned, providerInstanceId: b }));
      yield* Effect.flip(
        store.reserveLaunch(scope, 4, {
          ...pinned,
          requestedEffort: { id: "reasoningEffort", value: "low" },
        }),
      );
      yield* Effect.flip(store.reserveLaunch(scope, 4, pinned, first.binding!));
      yield* store.reserveLaunch(scope, 4, pinned);
    }).pipe(
      Effect.provide(
        Layer.merge(Store.layer, Selection.layer).pipe(Layer.provideMerge(Sqlite.layerMemory)),
      ),
    ),
);

it.effect(
  "serializes competing starts, revalidates after restart and refills only after cancellation settles",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite");
      const database = Layer.merge(Store.layer, Selection.layer).pipe(
        Layer.provideMerge(Sqlite.layerFromPath(filename)),
      );
      const original = fixture();
      const batch = {
        ...original,
        projectInstances: new Set([a]),
        plan: decodePlan({
          ...original.plan,
          tasks: original.plan.tasks.map((task) => ({
            ...task,
            worker: {
              ...task.worker,
              accounts: { projectId, driver: original.requests[0]!.driver, instances: [a, b] },
            },
          })),
        }),
      };
      const { plan, requests } = batch;
      const contenders = requests.slice(0, 2);
      const winner = yield* Effect.gen(function* () {
        const { store, start } = yield* scheduler(batch);
        yield* store.commitCommand(command(0, { _tag: "propose", plan }), actor);
        yield* store.commitCommand(
          command(1, { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: plan.baseSha }),
          actor,
        );
        yield* allow(a);
        const outcomes = yield* Effect.forEach(contenders, (request) => start([request]), {
          concurrency: "unbounded",
        });
        assert.deepEqual(
          outcomes
            .flat()
            .map((result) => result.reason)
            .sort(),
          ["busy", "subscription-headroom"],
        );
        const active = yield* store.listActive(scope.environmentId);
        assert.lengthOf(active, 1);
        return contenders.find((request) => request.attemptId === active[0]!.attempt.attemptId)!;
      }).pipe(Effect.provide(database));

      yield* Effect.gen(function* () {
        const { store, start, validate } = yield* scheduler(batch);
        const next = [requests[2]!];
        assert.equal((yield* start(next))[0]?.reason, "busy");
        assert.equal((yield* validate([winner]))[0]?._tag, "selected");
        assert.equal(
          (yield* validate([winner], { capability: () => capability("changed-login") }))[0]?.reason,
          "identity",
        );
        assert.equal(
          (yield* validate([winner], { projectId: ProjectId.make("another") }))[0]?.reason,
          "stale-attempt",
        );
        assert.equal((yield* validate([{ ...winner, options: [] }]))[0]?.reason, "stale-attempt");
        assert.equal(
          (yield* validate([winner], { projectInstances: new Set([b]) }))[0]?.reason,
          "scope",
        );
        assert.equal(
          (yield* validate([winner], {
            projectInstances: original.projectInstances,
            providers: [{ ...batch.providers[0]!, usageLimits: seat(100) }, batch.providers[1]!],
          }))[0]?.reason,
          "exhausted",
        );
        const { attempt } = (yield* store.listActive(scope.environmentId))[0]!;
        yield* store.commitCommand(command(3, { _tag: "cancel", attempt: winner }), actor);
        assert.equal((yield* validate([winner]))[0]?.reason, "cancelled");
        assert.equal((yield* start(next))[0]?.reason, "busy");
        yield* store.recordAttempt(scope, 4, {
          ...attempt,
          status: "cancelled",
          workState: "result_available",
        });
        assert.equal((yield* validate([winner]))[0]?.reason, "stale-attempt");
        assert.equal((yield* start(next))[0]?._tag, "selected");
        assert.equal(
          (yield* store.listActive(scope.environmentId))[0]?.attempt.taskId,
          next[0]!.taskId,
        );
      }).pipe(Effect.provide(database));
    }).pipe(Effect.provide(NodeServices.layer)),
);
