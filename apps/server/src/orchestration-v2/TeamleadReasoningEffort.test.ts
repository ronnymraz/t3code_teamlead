import { assert, describe, it } from "@effect/vitest";
import {
  ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  TeamleadTaskId,
  type ProviderOptionDescriptor,
  type SelectProviderOptionDescriptor,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { TeamleadSelectionInput } from "./TeamleadCandidateSelection.ts";
import {
  resolveTeamleadEffort as resolve,
  resolveTeamleadPair,
} from "./TeamleadReasoningEffort.ts";

type Candidate = TeamleadSelectionInput["catalog"][number];
type Role = TeamleadSelectionInput["worker"];
type Choice = Role["approved"][number];

const depth: SelectProviderOptionDescriptor = {
  type: "select",
  id: "depth",
  label: "Depth",
  role: "reasoning",
  currentValue: "low",
  options: [
    { id: "high", label: "High" },
    { id: "low", label: "Low", isDefault: true },
  ],
};
const native = { ...depth, id: "reasoningEffort", role: undefined };
const fast = { type: "boolean", id: "fastMode", label: "Fast" } as const;
const tier = { ...depth, id: "tier", role: undefined };
const mode = { ...depth, id: "session", role: "mode" as const };

function candidate(id: string, ...optionDescriptors: ProviderOptionDescriptor[]): Candidate {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(id),
    enabled: true,
    constraints: [],
    workload: 0,
    model: { slug: id, name: id, isCustom: false, capabilities: { optionDescriptors } },
  };
}

const builder = candidate("build", native, fast, tier, mode);
const critic = candidate("review", depth);
const catalog = [builder, critic];
const base = { providerInstanceId: builder.instanceId, model: builder.model.slug };
const high = { id: native.id, value: "high" };
const low = { id: native.id, value: "low" };
const worker = { ...base, effort: high };
const reviewer = {
  providerInstanceId: critic.instanceId,
  model: critic.model.slug,
  effort: { id: depth.id, value: "low" },
};
const inherited = Schema.decodeSync(ModelSelection)({
  provider: builder.instanceId,
  model: base.model,
  options: {
    reasoningEffort: "low",
    fastMode: false,
    tier: "high",
    session: "high",
    removed: true,
  },
});
const otherOptions = [
  { id: "fastMode", value: false },
  { id: "tier", value: "high" },
] as const;
const proposal = {
  catalog,
  choice: base,
  approved: [base, worker, { ...base, effort: low }],
  inherited,
  inheritEffort: true,
};

function role(...approved: Choice[]): Role {
  return {
    priority: "quality",
    approved,
    fits: approved.map((choice) => ({
      ...choice,
      quality: "strong",
      evidence: "Checks invariants",
    })),
  };
}

const pair: TeamleadSelectionInput = {
  taskId: TeamleadTaskId.make("build-and-review"),
  catalog,
  worker: role(worker),
  reviewer: role(reviewer),
  reviewIndependence: "cross-provider",
};

describe("TeamLead reasoning effort", () => {
  it("uses the selected pair's own keys and replaces only the lead's reasoning selection", () => {
    const result = resolveTeamleadPair(pair, inherited);
    if (result.status === "hold") assert.fail(result.reason);
    assert.equal(result.independence, "cross-provider");
    assert.equal(result.worker.source, "explicit");
    assert.deepEqual(result.worker.modelSelection, {
      instanceId: builder.instanceId,
      model: base.model,
      options: [...otherOptions, high],
    });
    assert.deepEqual(result.reviewer.modelSelection, {
      instanceId: critic.instanceId,
      model: reviewer.model,
      options: [reviewer.effort],
    });
    assert.deepEqual(inherited.options?.[0], low);
  });

  it("inherits a legacy selection only for the exact approved instance, model, key and value", () => {
    const result = resolve(proposal);
    if (result.status === "hold") assert.fail(result.reason);
    assert.equal(result.source, "inherited");
    assert.deepEqual(result.choice, { ...base, effort: low });
    assert.deepEqual(result.modelSelection.options, [...otherOptions, low]);
    for (const prior of [
      { ...inherited, instanceId: critic.instanceId },
      { ...inherited, model: "other" },
    ]) {
      const current = resolve({ ...proposal, inherited: prior });
      if (current.status === "hold") assert.fail(current.reason);
      assert.equal(current.source, "provider-default");
      assert.isUndefined(current.modelSelection.options);
    }
    const defaultOnly = resolve({ ...proposal, approved: [base, worker] });
    if (defaultOnly.status === "hold") assert.fail(defaultOnly.reason);
    assert.deepEqual(defaultOnly.modelSelection.options, otherOptions);
    assert.equal(defaultOnly.source, "provider-default");
  });

  it("keeps the legacy effort toggle only when its migrated level is authorized", () => {
    const effort = { id: "effort", value: "xhigh" };
    const legacy = {
      ...proposal,
      catalog: [
        candidate(
          "build",
          { ...native, id: effort.id, options: [{ id: "xhigh", label: "Extra high" }] },
          { type: "boolean", id: "ultracode", label: "Ultracode" },
        ),
      ],
      inherited: { ...inherited, options: [{ id: "effort", value: "ultracode" }] },
    };
    const allowed = resolve({ ...legacy, approved: [{ ...base, effort }] });
    if (allowed.status === "hold") assert.fail(allowed.reason);
    assert.deepEqual(allowed.modelSelection.options, [{ id: "ultracode", value: true }, effort]);
    const denied = resolve({ ...legacy, approved: [base] });
    if (denied.status === "hold") assert.fail(denied.reason);
    assert.isUndefined(denied.modelSelection.options);
  });

  it("replaces all inherited reasoning controls with the explicit approved key", () => {
    const result = resolve({
      ...proposal,
      catalog: [candidate("build", native, depth, fast)],
      inherited: { ...inherited, options: [low, reviewer.effort, otherOptions[0]] },
      choice: worker,
    });
    if (result.status === "hold") assert.fail(result.reason);
    assert.deepEqual(result.modelSelection.options, [otherOptions[0], high]);
  });

  it("never uses inherited effort, a different account, or default to rescue a rejected request", () => {
    const account = { ...builder, instanceId: ProviderInstanceId.make("second") };
    for (const approved of [
      [base],
      [{ ...base, effort: low }],
      [{ ...worker, providerInstanceId: account.instanceId }],
      [{ ...worker, model: "other" }],
      [{ ...base, effort: { id: "depth", value: "high" } }],
    ]) {
      assert.deepEqual(resolve({ ...proposal, choice: worker, approved }), {
        status: "hold",
        reason: "not-approved",
      });
    }
    assert.deepEqual(resolve({ ...proposal, choice: worker, catalog: [account] }), {
      status: "hold",
      reason: "unavailable",
    });
  });

  it("refuses non-reasoning, ambiguous, prompt-only and unadvertised pins even if approved", () => {
    for (const [id, ...descriptors] of [
      [tier.id, tier],
      [native.id, { ...native, role: "mode" }],
      [native.id, { ...fast, id: native.id }],
      [native.id, native, { ...native, role: "mode" }],
      [native.id, { ...native, options: native.options.slice(1) }],
      [native.id, { ...native, promptInjectedValues: ["high"] }],
      [native.id],
    ] as const) {
      const choice = { ...base, effort: { id, value: "high" } };
      assert.deepEqual(
        resolve({
          ...proposal,
          choice,
          approved: [choice, ...proposal.approved],
          catalog: [candidate("build", ...descriptors)],
        }),
        { status: "hold", reason: "unsupported-effort" },
      );
    }
  });

  it("distinguishes no usable control from provider default and discards stale or duplicate options", () => {
    const result = resolve({
      ...proposal,
      catalog: [candidate("build", { ...native, promptInjectedValues: ["high", "low"] }, fast)],
    });
    if (result.status === "hold") assert.fail(result.reason);
    assert.equal(result.source, "unavailable");
    assert.deepEqual(result.modelSelection.options, [otherOptions[0]]);
    const stale = resolve({
      ...proposal,
      inherited: {
        ...inherited,
        options: [low, high, { id: "tier", value: "removed" }, { id: "fastMode", value: "true" }],
      },
    });
    if (stale.status === "hold") assert.fail(stale.reason);
    assert.equal(stale.source, "provider-default");
    assert.isUndefined(stale.modelSelection.options);
  });

  it("rechecks the frozen effort on retry after lead changes, catalog refresh or revoked approval", () => {
    const initial = resolve(proposal);
    if (initial.status === "hold") assert.fail(initial.reason);
    const retry = {
      catalog,
      choice: initial.choice,
      approved: proposal.approved,
      inherited: { ...inherited, options: [high] },
    };
    const resolved = resolve(retry);
    if (resolved.status === "hold") assert.fail(resolved.reason);
    assert.deepEqual(resolved.modelSelection.options, [low]);
    const pinnedDefault = resolve({ ...retry, choice: base });
    if (pinnedDefault.status === "hold") assert.fail(pinnedDefault.reason);
    assert.equal(pinnedDefault.source, "provider-default");
    assert.isUndefined(pinnedDefault.modelSelection.options);
    assert.deepEqual(resolve({ ...retry, catalog: [candidate("build", depth)] }), {
      status: "hold",
      reason: "unsupported-effort",
    });
    for (const changed of [
      { ...builder, enabled: false },
      { ...builder, constraints: ["Unavailable for this project"] },
      { ...builder, model: { ...builder.model, slug: "replacement", aliases: [base.model] } },
    ]) {
      assert.deepEqual(resolve({ ...retry, catalog: [changed] }), {
        status: "hold",
        reason: "unavailable",
      });
    }
    assert.deepEqual(resolve({ ...retry, approved: [base, worker] }), {
      status: "hold",
      reason: "not-approved",
    });
  });

  it("holds incompatible reviewer pins without selecting another fit or relaxing independence", () => {
    const wrongKey = { ...reviewer, effort: low };
    const pinned = { ...role(wrongKey, reviewer), pin: wrongKey };
    assert.deepEqual(resolveTeamleadPair({ ...pair, reviewer: pinned }), {
      status: "hold",
      role: "reviewer",
      reason: "unsupported-effort",
    });
    assert.deepEqual(
      resolveTeamleadPair({ ...pair, reviewer: { ...pair.reviewer, approved: [worker] } }),
      {
        status: "hold",
        role: "reviewer",
        reason: "not-approved",
      },
    );
    assert.deepEqual(
      resolveTeamleadPair({ ...pair, catalog: [builder, { ...critic, driver: builder.driver }] }),
      {
        status: "hold",
        reason: "no-independent-pair",
      },
    );
  });
});
