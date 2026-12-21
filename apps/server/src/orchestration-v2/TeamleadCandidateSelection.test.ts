import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  TeamleadTaskSpec,
  TeamleadPreferences,
  TeamleadLimits,
  ProviderInstanceId,
  TeamleadTaskId,
  type SelectProviderOptionDescriptor,
} from "@t3tools/contracts";
import {
  selectTeamleadCandidates as select,
  type TeamleadSelectionInput,
} from "./TeamleadCandidateSelection.ts";

import * as Schema from "effect/Schema";
import { planTeamleadTask } from "./TeamleadPlanning.ts";

const decodeTask = Schema.decodeUnknownSync(TeamleadTaskSpec);
const decodePreferences = Schema.decodeSync(TeamleadPreferences);
const decodeLimits = Schema.decodeSync(TeamleadLimits);

type Candidate = TeamleadSelectionInput["catalog"][number];
type Role = TeamleadSelectionInput["worker"];
type Fit = Role["fits"][number];

const effort: SelectProviderOptionDescriptor = {
  id: "depth",
  label: "Depth",
  type: "select",
  role: "reasoning",
  options: [
    { id: "deep", label: "Deep" },
    { id: "brief", label: "Brief" },
  ],
};

function candidate(id: string, descriptor = effort): Candidate {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(id),
    enabled: true,
    constraints: [],
    workload: 0,
    model: {
      slug: `model-${id}`,
      name: id,
      isCustom: false,
      capabilities: { optionDescriptors: [descriptor] },
    },
  };
}

const a = candidate("a");
const b = candidate("b");
const c = candidate("c");
const deep = { id: "depth", value: "deep" };
const brief = { id: "depth", value: "brief" };

function assessment(candidate: Candidate, overrides: Partial<Fit> = {}): Fit {
  return {
    providerInstanceId: candidate.instanceId,
    model: candidate.model.slug,
    quality: "strong",
    evidence: "Handles multi-file changes",
    ...overrides,
  };
}

function role(...fits: Fit[]): Role {
  return { priority: "quality", approved: fits, fits };
}

const input: TeamleadSelectionInput = {
  taskId: TeamleadTaskId.make("task"),
  catalog: [a, b, c],
  worker: role(assessment(a), assessment(b)),
  reviewer: role(assessment(c, { evidence: "Checks concurrency invariants" })),
  reviewIndependence: "cross-provider",
};

function selected(overrides: Partial<TeamleadSelectionInput>) {
  const result = select({ ...input, ...overrides });
  if (result.status === "hold") assert.fail(result.reason);
  return result;
}

describe("TeamLead candidate selection", () => {
  it("applies actual capability evidence, role defaults and overrides only inside the approved limits", () => {
    const fits = [
      assessment(a, { effort: deep }),
      assessment(b, { effort: brief, quality: "sufficient", efficient: true }),
    ];
    const task = decodeTask({
      taskId: input.taskId,
      title: "Inspect the recording",
      brief: "Review recorded output.",
      dependsOn: [],
      worker: { ...fits[0], role: "implementation", environmentId: EnvironmentId.make("local") },
      workerFit: { priority: "quality", requiredCapabilities: ["audio", "reasoning"], fits },
      reviewerFit: input.reviewer,
    });
    const limits = decodeLimits({
      workers: fits,
      reviewers: input.reviewer.approved,
      maxTasks: 2,
      requireReview: true,
    });
    const audio = (p: Candidate) => ({ ...p, model: { ...p.model, supportsAudioInput: true } });
    const defaults = decodePreferences({});
    const preferred = {
      ...defaults,
      worker: { instanceId: b.instanceId, model: b.model.slug, effort: brief.value },
    };
    const choose = (
      catalog: Candidate[],
      preferences: TeamleadPreferences = defaults,
      manual = false,
    ) => {
      const result = planTeamleadTask(
        { ...task, worker: { ...task.worker, manual } },
        limits,
        catalog,
        preferences,
      );
      if (result.status === "hold") assert.fail(result.reason);
      assert.equal(result.task.reviewer?.providerInstanceId, c.instanceId);
      return result.task.worker.providerInstanceId;
    };
    assert.equal(choose([b, audio(a), c]), a.instanceId);
    assert.equal(choose([audio(b), a, c]), b.instanceId);
    assert.equal(choose([audio(b), audio(a), c]), a.instanceId);
    assert.equal(choose([audio(a), audio(b), c], preferred), b.instanceId);
    assert.equal(choose([audio(b), audio(a), c], preferred, true), a.instanceId);
    for (const blocked of [
      { ...audio(b), enabled: false },
      { ...audio(b), capacity: "exhausted" as const },
      b,
    ]) {
      assert.equal(
        planTeamleadTask(task, limits, [audio(a), blocked, c], preferred).status,
        "hold",
      );
    }
  });

  it("keeps ties stable when another lead's provider is listed first or marked default", () => {
    const withLead = (lead: Candidate, other: Candidate) => ({
      inheritedProviderInstanceId: lead.instanceId,
      inheritedModel: lead.model.slug,
      catalog: [{ ...lead, model: { ...lead.model, isDefault: true } }, other, c],
      worker: role(assessment(lead), assessment(other)),
    });
    assert.deepEqual(selected(withLead(a, b)), selected(withLead(b, a)));
    const winners = new Set(
      Array.from(
        { length: 24 },
        (_, n) => selected({ taskId: TeamleadTaskId.make(`task-${n}`) }).worker.providerInstanceId,
      ),
    );
    assert.deepEqual(winners, new Set([a.instanceId, b.instanceId]));
  });

  it("follows required capabilities when the same models swap strengths", () => {
    const choose = (capable: Candidate, other: Candidate) =>
      selected({
        worker: {
          ...role(
            assessment(other),
            assessment(capable, {
              quality: "sufficient",
              capabilities: ["vision"],
              evidence: "Can inspect the mockup",
            }),
          ),
          requiredCapabilities: ["vision"],
        },
      }).worker;
    assert.equal(choose(a, b).providerInstanceId, a.instanceId);
    assert.equal(choose(b, a).providerInstanceId, b.instanceId);
    assert.include(choose(b, a).explanation, "Can inspect the mockup");
    assert.deepEqual(select({ ...input, worker: role(assessment(a, { evidence: " " })) }), {
      status: "hold",
      role: "worker",
      reason: "insufficient-evidence",
    });
  });

  it("prioritizes quality over load and uses efficient effort for routine work", () => {
    const worker = role(
      assessment(a, { effort: deep }),
      assessment(b, { effort: brief, quality: "sufficient", efficient: true }),
    );
    const catalog = [{ ...a, workload: 4 }, { ...b, capacity: "available" as const }, c];
    const result = selected({ worker, catalog });
    assert.deepEqual(result.worker.effort, deep);
    assert.equal(result.reviewer.explanation, "Checks concurrency invariants");
    const routine = selected({ worker: { ...worker, priority: "routine" }, catalog });
    assert.deepEqual(routine.worker.effort, brief);
    assert.include(routine.worker.explanation, "Efficient");
    assert.equal(selected({ catalog }).worker.providerInstanceId, b.instanceId);
  });

  it("chooses among approved efforts on one model and preserves reviewer quality", () => {
    const worker = {
      ...role(
        assessment(a, { effort: deep }),
        assessment(a, { effort: brief, efficient: true, quality: "sufficient" }),
      ),
      priority: "routine" as const,
    };
    const reviewer = role(
      assessment(b, { quality: "sufficient", efficient: true }),
      assessment(c, { effort: deep }),
    );
    const result = selected({ worker, reviewer, catalog: [a, b, { ...c, workload: 3 }] });
    assert.deepEqual(result.worker.effort, brief);
    assert.deepEqual(result.reviewer.effort, deep);
    assert.deepEqual(
      selected({ worker: { ...worker, pin: { effort: deep } } }).worker.effort,
      deep,
    );
  });

  it("neither penalizes nor rewards missing quota and skips only known exhaustion", () => {
    const winner = selected({}).worker.providerInstanceId;
    const other = winner === a.instanceId ? b : a;
    for (const known of [winner, other.instanceId]) {
      const catalog = input.catalog.map((entry) =>
        entry.instanceId === known ? { ...entry, capacity: "available" as const } : entry,
      );
      assert.equal(selected({ catalog }).worker.providerInstanceId, winner);
    }
    assert.equal(
      selected({ catalog: [{ ...a, capacity: "exhausted" }, b, c] }).worker.providerInstanceId,
      b.instanceId,
    );
    assert.deepEqual(select({ ...input, catalog: [a, b, { ...c, capacity: "exhausted" }] }), {
      status: "hold",
      role: "reviewer",
      reason: "exhausted",
    });
  });

  it("honors a user pin only within approved models and efforts for that role", () => {
    const worker = {
      ...role(assessment(a), assessment(b, { effort: brief, quality: "sufficient" })),
      pin: { providerInstanceId: b.instanceId, effort: brief },
    };
    assert.equal(selected({ worker }).worker.providerInstanceId, b.instanceId);
    for (const approved of [
      [assessment(a, { effort: brief })],
      [assessment(b, { effort: deep })],
      [assessment(b)],
    ]) {
      assert.deepEqual(select({ ...input, worker: { ...worker, approved } }), {
        status: "hold",
        role: "worker",
        reason: "not-approved",
      });
    }
    assert.deepEqual(select({ ...input, worker: { ...worker, pin: { model: c.model.slug } } }), {
      status: "hold",
      role: "worker",
      reason: "pin-unmatched",
    });
  });

  it("rejects disabled or constrained instances even when pinned", () => {
    for (const blocked of [
      { ...a, enabled: false },
      { ...a, constraints: ["Adapter unavailable"] },
    ]) {
      const catalog = [blocked, b, c];
      assert.equal(selected({ catalog }).worker.providerInstanceId, b.instanceId);
      const worker = { ...input.worker, pin: { providerInstanceId: a.instanceId } };
      assert.deepEqual(select({ ...input, catalog, worker }), {
        status: "hold",
        role: "worker",
        reason: "unavailable",
      });
    }
  });

  it("validates the advertised reasoning control and value without silently dropping effort", () => {
    const reviewer = role(assessment(c, { effort: deep }));
    for (const descriptor of [
      { ...effort, options: [{ id: "brief", label: "Brief" }] },
      { ...effort, role: "mode" as const },
      { ...effort, promptInjectedValues: ["deep"] },
    ]) {
      assert.deepEqual(select({ ...input, reviewer, catalog: [a, candidate("c", descriptor)] }), {
        status: "hold",
        role: "reviewer",
        reason: "unsupported-effort",
      });
    }
    const native = candidate("c", { ...effort, id: "reasoningEffort", role: undefined });
    const nativeEffort = { id: "reasoningEffort", value: "deep" };
    assert.deepEqual(
      selected({
        catalog: [a, native],
        reviewer: role(assessment(native, { effort: nativeEffort })),
      }).reviewer.effort,
      nativeEffort,
    );
  });

  it("finds a feasible pair before ranking and never relaxes independence to satisfy a pin", () => {
    const catalog = [a, b, { ...c, driver: a.driver }];
    const worker = role(assessment(a), assessment(b, { quality: "sufficient" }));
    assert.equal(selected({ worker, catalog }).worker.providerInstanceId, b.instanceId);
    const pinned = { ...worker, pin: { model: a.model.slug } };
    assert.deepEqual(select({ ...input, worker: pinned, catalog }), {
      status: "hold",
      reason: "no-independent-pair",
    });
    assert.equal(
      selected({ worker: pinned, catalog, reviewIndependence: "same-provider" }).independence,
      "same-provider",
    );
    const alias = { ...c, model: a.model };
    assert.deepEqual(
      select({
        ...input,
        catalog: [a, alias],
        worker: pinned,
        reviewer: role(assessment(alias)),
        reviewIndependence: "same-provider",
      }),
      { status: "hold", reason: "no-independent-pair" },
    );
  });
});
