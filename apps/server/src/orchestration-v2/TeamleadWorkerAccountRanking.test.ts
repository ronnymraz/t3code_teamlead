import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import {
  rankWorkerAccount,
  type WorkerAccount,
  type WorkerAccountRankingInput,
} from "./TeamleadWorkerAccountRanking.ts";

const nowMs = 1_800_000_000_000;
const maxAgeMs = 60_000;
const model = "test-model";
const codex = ProviderDriverKind.make("codex");
const antigravity = ProviderDriverKind.make("antigravity");
const claude = ProviderDriverKind.make("claudeAgent");
const personal = ProviderInstanceId.make("codex");
const work = ProviderInstanceId.make("codexWork");
const idle: { activeReservations: number; lastAssignedAtMs: number | null } = {
  activeReservations: 0,
  lastAssignedAtMs: null,
};
const window = (usedPercent: number, resetsAtMs: number | null = nowMs + 3_600_000) => ({
  usedPercent,
  observedAtMs: nowMs,
  resetsAtMs,
});

function account(
  providerInstanceId: ProviderInstanceId,
  used: number,
  driver = codex,
  accountKey: string = providerInstanceId,
) {
  return {
    providerInstanceId,
    driver,
    models: [model],
    authorized: true,
    canStartSession: true,
    subscriptionOnly: true,
    accountKey,
    optedInAccountKey: accountKey,
    maxConcurrency: 2,
    usage: { accountKey, windows: [window(used)] },
  } satisfies WorkerAccount;
}

function request(
  accounts: readonly WorkerAccount[],
  overrides: Partial<WorkerAccountRankingInput> = {},
): WorkerAccountRankingInput {
  return {
    assignment: "new",
    driver: codex,
    model,
    pinnedInstanceId: null,
    accounts,
    nowMs,
    maxAgeMs,
    projectInstances: new Set(accounts.map((a) => a.providerInstanceId)),
    planWorkers: accounts.map(({ providerInstanceId }) => ({ providerInstanceId, model })),
    loadByAccount: new Map(
      accounts.flatMap((a) => (a.accountKey ? [[a.accountKey, idle] as const] : [])),
    ),
    ...overrides,
  };
}

function selected(providerInstanceId: ProviderInstanceId) {
  return { _tag: "selected", providerInstanceId, reason: "subscription-headroom" } as const;
}

it("ranks a new worker independently of list order and re-evaluates changed quotas", () => {
  const accounts = [account(personal, 100), account(work, 20)];
  const first = request(accounts);
  assert.deepEqual(rankWorkerAccount(first), selected(work));
  assert.deepEqual(rankWorkerAccount(request(accounts.toReversed())), selected(work));
  assert.deepEqual(
    rankWorkerAccount({ ...first, accounts: [account(personal, 10), account(work, 20)] }),
    selected(personal),
  );
  assert.deepEqual(rankWorkerAccount(first), selected(work));
});

it("intersects project and plan choices with the exact model, driver and account consent", () => {
  const a = account(personal, 0);
  const b = account(work, 90);
  const base = request([a, b]);
  assert.deepEqual(
    rankWorkerAccount({ ...base, projectInstances: new Set([work]) }),
    selected(work),
  );
  assert.deepEqual(
    rankWorkerAccount({
      ...base,
      planWorkers: [
        { providerInstanceId: personal, model: "other" },
        { providerInstanceId: work, model },
      ],
    }),
    selected(work),
  );
  assert.deepEqual(
    rankWorkerAccount({
      ...base,
      projectInstances: new Set([personal]),
      planWorkers: [{ providerInstanceId: work, model }],
    }),
    { _tag: "hold", reason: "no-eligible-account" },
  );
  for (const change of [
    { driver: claude },
    { authorized: false },
    { canStartSession: false },
    { subscriptionOnly: false },
    { models: ["other"] },
    { optedInAccountKey: null },
    { accountKey: null, optedInAccountKey: null },
    { optedInAccountKey: "previous-login" },
    { usage: { ...a.usage, accountKey: "previous-login" } },
  ]) {
    assert.deepEqual(rankWorkerAccount(request([{ ...a, ...change }, b])), selected(work));
  }
});

it("honors pins without falling through, including on exhaustion, and never reroutes a session or retry", () => {
  const pinned = request([account(personal, 98), account(work, 0)], { pinnedInstanceId: personal });
  assert.deepEqual(rankWorkerAccount(pinned), {
    _tag: "selected",
    providerInstanceId: personal,
    reason: "pinned",
  });
  assert.deepEqual(rankWorkerAccount({ ...pinned, projectInstances: new Set([work]) }), {
    _tag: "hold",
    reason: "no-eligible-account",
  });
  assert.equal(
    rankWorkerAccount({ ...pinned, accounts: [account(personal, 100), account(work, 0)] }).reason,
    "exhausted",
  );
  for (const assignment of ["running", "resume", "retry"] as const) {
    assert.deepEqual(rankWorkerAccount({ ...pinned, assignment, pinnedInstanceId: null }), {
      _tag: "hold",
      reason: "not-new",
    });
  }
});

it.each([antigravity, claude])(
  "uses the tightest shared or model-specific window for %s",
  (driver) => {
    const a = account(ProviderInstanceId.make("first"), 10, driver);
    const b = account(ProviderInstanceId.make("second"), 40, driver);
    const usage = {
      accountKey: a.accountKey,
      windows: [
        window(10),
        { ...window(100), modelIds: ["other"] },
        { ...window(60), modelIds: [model] },
      ],
    };
    assert.deepEqual(
      rankWorkerAccount(request([{ ...a, usage }, b], { driver })),
      selected(b.providerInstanceId),
    );
    const reversed = { ...usage, windows: usage.windows.toReversed() };
    assert.deepEqual(
      rankWorkerAccount(request([b, { ...a, usage: reversed }], { driver })),
      selected(b.providerInstanceId),
    );
    const otherModel = {
      ...a.usage,
      windows: [window(10), { ...window(100), modelIds: ["other"] }],
    };
    assert.deepEqual(
      rankWorkerAccount(request([{ ...a, usage: otherModel }, b], { driver })),
      selected(a.providerInstanceId),
    );
  },
);

it("requires fresh evidence for every applicable window, including after a reset", () => {
  const a = account(personal, 0);
  for (const usage of [
    null,
    { ...a.usage, windows: [] },
    { ...a.usage, windows: [{ ...window(0), modelIds: ["other"] }] },
    ...[
      { ...window(0), observedAtMs: nowMs - maxAgeMs },
      { ...window(0), observedAtMs: nowMs + 1 },
      window(100, nowMs),
      window(0, nowMs - 1),
      window(NaN),
      window(-1),
    ].map((w) => ({ ...a.usage, windows: [window(10), w] })),
  ]) {
    assert.deepEqual(rankWorkerAccount(request([{ ...a, usage }])), {
      _tag: "hold",
      reason: "usage-unavailable",
    });
  }
});

it("waits for all blocking windows on one login and reports the earliest possible refresh across logins", () => {
  const a = account(personal, 100);
  const b = account(work, 100);
  const exhausted = [
    { ...a, usage: { ...a.usage, windows: [window(100, nowMs + 10), window(100, nowMs + 30)] } },
    { ...b, usage: { ...b.usage, windows: [window(100, nowMs + 20)] } },
  ];
  assert.deepEqual(rankWorkerAccount(request(exhausted)), {
    _tag: "hold",
    reason: "exhausted",
    retryAtMs: nowMs + 20,
  });
  assert.deepEqual(
    rankWorkerAccount(request([{ ...a, usage: { ...a.usage, windows: [window(100, null)] } }])),
    { _tag: "hold", reason: "exhausted" },
  );
});

it("holds an ambiguous instance even when one of its logins appears eligible", () => {
  const accounts = [account(personal, 0), account(personal, 100, codex, "another-login")];
  assert.deepEqual(rankWorkerAccount(request(accounts)), {
    _tag: "hold",
    reason: "no-eligible-account",
  });
});

it("shares reservations, concurrency and limits across aliases of one login", () => {
  const a = account(personal, 0);
  const alias = account(ProviderInstanceId.make("alias"), 0, codex, personal);
  const b = account(work, 40);
  const busy = { activeReservations: 1, lastAssignedAtMs: nowMs };
  const base = request([a, alias, b], {
    loadByAccount: new Map([
      [personal, busy],
      [work, idle],
    ]),
  });
  assert.deepEqual(rankWorkerAccount(base), selected(work));
  assert.deepEqual(rankWorkerAccount({ ...base, accounts: [alias, { ...a, maxConcurrency: 1 }] }), {
    _tag: "hold",
    reason: "busy",
  });
  assert.deepEqual(rankWorkerAccount(request([alias, account(personal, 100), b])), selected(work));
  assert.deepEqual(rankWorkerAccount(request([a], { loadByAccount: new Map() })), {
    _tag: "hold",
    reason: "usage-unavailable",
  });
});

it("breaks equal headroom by sooner reset, least recent assignment, then stable instance id", () => {
  const a = account(personal, 20);
  const b = account(work, 20);
  const base = request([b, a]);
  assert.deepEqual(rankWorkerAccount(base), selected(personal));
  assert.deepEqual(rankWorkerAccount(request([a, b])), selected(personal));
  const recentlyAssigned = { ...idle, lastAssignedAtMs: nowMs };
  const next = {
    ...base,
    loadByAccount: new Map([
      [personal, recentlyAssigned],
      [work, idle],
    ]),
  };
  assert.deepEqual(rankWorkerAccount(next), selected(work));
  assert.deepEqual(
    rankWorkerAccount({
      ...next,
      accounts: [b, { ...a, usage: { ...a.usage, windows: [window(20, nowMs + 1)] } }],
    }),
    selected(personal),
  );
});
