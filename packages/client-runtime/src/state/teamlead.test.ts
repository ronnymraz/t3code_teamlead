import { describe, expect, it } from "@effect/vitest";
import {
  ORCHESTRATION_V2_WS_METHODS as methods,
  CommandId,
  EnvironmentId,
  MessageId,
  TEAMLEAD_HISTORY_MAX_ROWS,
  TeamleadHistoryPage,
  TeamleadPermissions,
  TeamleadStoredPlan,
  TeamleadScope,
  TeamleadTask,
  TeamleadTaskId,
  ThreadId,
  type TeamleadCommand,
  type TeamleadHistoryInput,
  type TeamleadSnapshot,
  type TeamleadUpdate,
} from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { teamleadProgress, teamleadWakePrefix } from "@t3tools/shared/teamleadProgress";
import { Atom, AtomRegistry } from "effect/reactivity";
import {
  createTeamleadAtoms,
  createTeamleadEnvironmentAtoms,
  selectTeamlead,
  type TeamleadLeadThread,
  type TeamleadReader,
  type TeamleadRegistration,
  type TeamleadState,
} from "./teamlead.ts";

const scope = Schema.decodeSync(TeamleadScope)({
  environmentId: "owner",
  leadThreadId: "lead",
});
const baseSha = "a".repeat(40);
const decodePermissions = Schema.decodeSync(TeamleadPermissions);
const decodePlan = Schema.decodeSync(TeamleadStoredPlan);
const plan = decodePlan({
  version: 1,
  brief: "Plan",
  baseSha,
  maxParallelism: 1,
  tasks: [
    {
      taskId: "task",
      title: "Task",
      brief: "Brief",
      dependsOn: [],
      worker: {
        environmentId: "remote",
        providerInstanceId: "codex",
        model: "model",
        role: "implementation",
      },
    },
  ],
});
const snapshot = (revision: number, planVersion = 1, owner = scope): TeamleadSnapshot => ({
  _tag: "snapshot",
  scope: owner,
  session:
    revision === 0 ? null : { scope: owner, revision, planVersion, startApproval: null, tasks: [] },
});
const changed = (revision: number): TeamleadUpdate => ({ _tag: "changed", scope, revision });
const command: TeamleadCommand = {
  scope,
  commandId: CommandId.make("start"),
  expectedRevision: 1,
  action: { _tag: "approveAndStart", planVersion: 1, confirmedBaseSha: baseSha },
};

const fixture = Effect.fn("fixture")(function* () {
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const updates = yield* Queue.unbounded<TeamleadUpdate>();
  const closed = yield* Deferred.make<void>();
  const reads = yield* Queue.unbounded<Deferred.Deferred<TeamleadSnapshot>>();
  const started = yield* Deferred.make<void>();
  const finish = yield* Deferred.make<void>();
  const calls: TeamleadCommand[] = [];
  const plans: string[] = [];
  const pages: TeamleadHistoryInput[] = [];
  const reader: TeamleadReader<never> = {
    subscribe: () =>
      Stream.fromQueue(updates).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
    snapshot: () =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<TeamleadSnapshot>();
        yield* Queue.offer(reads, reply);
        return yield* Deferred.await(reply);
      }),
    plan: (input) =>
      Effect.sync(() => {
        plans.push(JSON.stringify(input));
        return { ...plan, version: input.planVersion, brief: input.scope.environmentId };
      }),
    history: (input) =>
      Effect.sync(() => {
        pages.push(input);
        return {
          scope: input.scope,
          entries: [],
          nextBeforeRevision: input.beforeRevision ?? null,
        };
      }),
  };
  const readerAtom = Atom.make<TeamleadReader<never> | null>(reader);
  const registration = Atom.make<TeamleadRegistration<never> | null>({ readerAtom });
  const permission = Atom.make(true);
  const atoms = createTeamleadAtoms({
    registrationAtom: () => registration,
    command: {
      label: "fixture",
      permissionAtom: () => permission,
      run: Effect.fn("fixture.command")(function* (_, { input }) {
        calls.push(input);
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(finish);
        return {
          scope: input.scope,
          commandId: input.commandId,
          revision: input.expectedRevision + 1,
        };
      }),
    },
  });
  const state = atoms.stateAtom(scope);
  const unmount = registry.mount(state);
  const until = (predicate: (s: TeamleadState) => boolean) =>
    AtomRegistry.toStream(registry, state).pipe(Stream.filter(predicate), Stream.runHead);
  const live = (revision: number) =>
    until((s) => s.status === "live" && s.requiredRevision === revision);
  return {
    registry,
    unmount,
    closed,
    atoms,
    updates,
    reads,
    readerAtom,
    registration,
    reader,
    permission,
    started,
    finish,
    calls,
    plans,
    pages,
    live,
    until,
    read: () => registry.get(state),
  };
});

describe("Teamlead projection", () => {
  it.effect("converges across session replacement without loading a plan for the queue", () =>
    Effect.gen(function* () {
      let revision = 1;
      let planReads = 0;
      const read = (): TeamleadSnapshot =>
        revision === 1
          ? snapshot(1)
          : {
              _tag: "snapshot",
              scope,
              session: view(
                {
                  currentAttempt: {
                    ...attempt,
                    status: "waiting",
                    workState: "working",
                    questions: [
                      {
                        ...question,
                        ownership: revision === 4 ? "human-reserved" : "lead-answerable",
                      },
                    ],
                  },
                },
                revision,
              ).session,
            };
      const connect = Effect.fnUntraced(function* () {
        const updates = yield* Queue.unbounded<TeamleadUpdate>();
        const client = {
          [methods.subscribeTeamlead]: () =>
            Stream.concat(Stream.make(read()), Stream.fromQueue(updates)),
          [methods.teamleadSnapshot]: () => Effect.sync(read),
          [methods.teamleadPlan]: () =>
            Effect.sync(() => {
              planReads++;
              return plan;
            }),
        };
        return { updates, transport: Option.some({ client } as unknown as RpcSession) };
      });
      const mount = Effect.fnUntraced(function* () {
        const socket = yield* connect();
        const session = yield* SubscriptionRef.make(socket.transport);
        const supervisor = {
          session,
          target: { environmentId: scope.environmentId, label: "owner" },
        } as unknown as EnvironmentSupervisor["Service"];
        const followStream: EnvironmentRegistry["Service"]["followStream"] = (id, stream) => {
          expect(id).toBe(scope.environmentId);
          return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
        };
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry, { followStream } as EnvironmentRegistry["Service"]),
        );
        const atoms = createTeamleadEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const queue = atoms.needsYouAtom(scope);
        yield* AtomRegistry.mount(registry, queue);
        const wait = (status: TeamleadState["status"], requiredRevision: number) =>
          AtomRegistry.toStream(registry, atoms.stateAtom(scope)).pipe(
            Stream.filter((s) => s.status === status && s.requiredRevision === requiredRevision),
            Stream.runHead,
          );
        yield* wait("live", 1);
        return { session, wait, socket, queue: () => registry.get(queue), registry, atoms };
      });
      const a = yield* mount();
      const b = yield* mount();
      yield* SubscriptionRef.set(b.session, Option.none());
      yield* b.wait("offline", 1);
      revision = 4;
      yield* Queue.offerAll(a.socket.updates, [changed(3), changed(3), changed(2)]);
      yield* a.wait("live", 4);
      expect(b.queue()[0]?.expectedRevision).toBe(1);
      const replacement = yield* connect();
      yield* SubscriptionRef.set(b.session, replacement.transport);
      yield* b.wait("live", 4);
      expect(b.queue()).toEqual(a.queue());
      expect(b.queue().find((item) => item.kind === "question")?.ownershipAction?._tag).toBe(
        "releaseQuestion",
      );
      expect(planReads).toBe(0);
      yield* AtomRegistry.mount(b.registry, b.atoms.teamAtom(scope));
      yield* AtomRegistry.getResult(b.registry, b.atoms.planAtom({ scope, planVersion: 1 }));
      yield* SubscriptionRef.set(b.session, (yield* connect()).transport);
      revision = 5;
      yield* Queue.offer(a.socket.updates, changed(5));
      yield* a.wait("live", 5);
      yield* SubscriptionRef.set(b.session, (yield* connect()).transport);
      yield* b.wait("live", 5);
      expect(b.queue()).toEqual(a.queue());
      expect(b.queue().find((item) => item.kind === "question")?.ownershipAction?._tag).toBe(
        "reserveQuestion",
      );
      expect(planReads).toBe(1);
    }),
  );
  it.effect("requires a fresh snapshot before a remounted lead can send commands", () =>
    Effect.gen(function* () {
      const { registry, atoms, updates, live, unmount, closed, calls, read, finish } =
        yield* fixture();
      yield* Queue.offer(updates, snapshot(1));
      yield* live(1);
      unmount();
      yield* Deferred.await(closed);
      yield* Deferred.succeed(finish, undefined);
      expect(yield* Effect.flip(atoms.command.run(registry, command))).toBe("unavailable");
      yield* AtomRegistry.mount(registry, atoms.stateAtom(scope));
      expect(read()).toMatchObject({ status: "syncing", snapshot: snapshot(1) });
      expect(calls).toEqual([]);
      yield* Queue.offer(updates, snapshot(2));
      yield* live(2);
    }),
  );
  it.effect("applies a snapshot of the same revision that changes what the lead is owed", () =>
    Effect.gen(function* () {
      const { updates, live, until, read } = yield* fixture();
      yield* Queue.offer(updates, snapshot(1));
      yield* live(1);
      const owed = [TeamleadTaskId.make("task")];
      yield* Queue.offer(updates, { ...snapshot(1), owed, sequence: 1 });
      yield* until((state) => state.snapshot?.owed?.length === 1);
      expect(read()).toMatchObject({
        status: "live",
        snapshot: { ...snapshot(1), owed, sequence: 1 },
      });
    }),
  );
  // t69-3: a refresh read while a wake was in flight returns after the server sent newer state.
  it.effect("keeps the newer of two snapshots of one revision in any order", () =>
    Effect.gen(function* () {
      const { session } = view({});
      const inFlight: TeamleadSnapshot = {
        _tag: "snapshot",
        scope,
        session,
        owed: [],
        sequence: 10,
      };
      const refused: TeamleadSnapshot = {
        ...inFlight,
        owed: [TeamleadTaskId.make("task")],
        sequence: 11,
      };
      const held: TeamleadLeadThread = {
        interactionMode: "default",
        runs: [
          {
            status: "queued",
            queueHeld: true,
            userMessageId: MessageId.make(`${teamleadWakePrefix}lead:1`),
            requestedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 1)),
            startedAt: null,
          },
        ],
        messages: [],
        turnItems: [],
      };
      // Which reply arrives first, and whether it is the newer one. t72-4: the subscription sends
      // the in-flight state, then the outstanding refresh returns the refused one.
      for (const [first, newer] of [
        ["refresh", "refresh"],
        ["subscription", "subscription"],
        ["subscription", "refresh"],
      ] as const) {
        yield* Effect.gen(function* () {
          const { updates, reads, live, read } = yield* fixture();
          yield* Queue.offer(updates, snapshot(1));
          yield* live(1);
          yield* Queue.offer(updates, changed(2));
          const refresh = yield* Queue.take(reads);
          const byRefresh = newer === "refresh" ? refused : inFlight;
          const bySubscription = newer === "refresh" ? inFlight : refused;
          if (first === "refresh") {
            yield* Deferred.succeed(refresh, byRefresh);
            yield* live(2);
            yield* Queue.offer(updates, bySubscription);
          } else {
            yield* Queue.offer(updates, bySubscription);
            yield* live(2);
            yield* Deferred.succeed(refresh, byRefresh);
          }
          // The next refresh starts only after the earlier reply and update were applied.
          yield* Queue.offer(updates, changed(3));
          yield* Queue.take(reads);
          const kept = read().snapshot!;
          expect(kept).toEqual(refused);
          const team = selectTeamlead(kept.session!, plan, held, kept.owed);
          expect(team.needsYou.map(({ kind }) => kind)).toEqual(["lead", "review"]);
        }).pipe(Effect.scoped);
      }
    }),
  );
  it.effect("coalesces invalidations without publishing stale or foreign snapshots", () =>
    Effect.gen(function* () {
      const { updates, reads, live, read } = yield* fixture();
      yield* Queue.offer(updates, snapshot(1));
      yield* live(1);
      yield* Queue.offerAll(updates, [
        changed(2),
        changed(2),
        changed(1),
        changed(4),
        snapshot(3),
        snapshot(99, 1, { ...scope, leadThreadId: ThreadId.make("other") }),
        snapshot(99, 1, { ...scope, environmentId: EnvironmentId.make("other") }),
      ]);
      yield* Deferred.succeed(yield* Queue.take(reads), snapshot(2));
      const second = yield* Queue.take(reads);
      expect(read()).toMatchObject({
        status: "syncing",
        requiredRevision: 4,
        snapshot: snapshot(1),
      });
      yield* Queue.offer(updates, snapshot(5, 2));
      yield* live(5);
      yield* Deferred.succeed(second, snapshot(4));
      yield* Queue.offerAll(updates, [snapshot(0), changed(4), changed(6)]);
      const last = yield* Queue.take(reads);
      expect(read().snapshot).toEqual(snapshot(5, 2));
      yield* Deferred.succeed(last, snapshot(6, 2));
      yield* live(6);
    }),
  );

  it.effect(
    "separates missing, cached offline and live sessions and never replays a mutation",
    () =>
      Effect.gen(function* () {
        const {
          registry,
          atoms,
          readerAtom,
          reader,
          updates,
          live,
          read,
          permission,
          calls,
          started,
          finish,
          registration,
        } = yield* fixture();
        const run = () => atoms.command.run(registry, command);
        yield* Queue.offer(updates, snapshot(0));
        yield* live(0);
        expect(read().snapshot?.session).toBeNull();
        yield* Queue.offer(updates, snapshot(1));
        yield* live(1);
        registry.set(permission, false);
        expect(yield* Effect.flip(run())).toBe("forbidden");
        registry.set(permission, true);
        const first = yield* run().pipe(Effect.forkChild);
        yield* Deferred.await(started);
        expect(yield* Effect.flip(run())).toBe("unavailable");
        registry.set(readerAtom, null);
        expect(read()).toMatchObject({ status: "offline", snapshot: snapshot(1) });
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(first);
        expect(read().requiredRevision).toBe(2);
        expect(yield* Effect.flip(run())).toBe("unavailable");
        registry.set(readerAtom, {
          ...reader,
          subscribe: () => Stream.concat(Stream.make(snapshot(3)), Stream.never),
        });
        yield* live(3);
        expect(yield* Effect.flip(run())).toBe("unavailable");
        expect(calls).toEqual([command]);
        registry.set(registration, null);
        expect(read().snapshot).toBeNull();
      }),
  );

  it.effect(
    "keeps the queue independent of plan reads and replaces proposal details by version",
    () =>
      Effect.gen(function* () {
        const { registry, atoms, updates, plans, live } = yield* fixture();
        const queue = atoms.needsYouAtom(scope);
        yield* AtomRegistry.mount(registry, queue);
        yield* Queue.offer(updates, snapshot(1));
        yield* live(1);
        const before = registry.get(queue);
        expect(before).toMatchObject([{ kind: "plan", planVersion: 1 }]);
        expect(plans).toHaveLength(0);
        const team = atoms.teamAtom(scope);
        yield* AtomRegistry.mount(registry, team);
        yield* AtomRegistry.getResult(registry, atoms.planAtom({ scope, planVersion: 1 }));
        expect(registry.get(team)?.plan?.version).toBe(1);
        yield* Queue.offer(updates, snapshot(2, 2));
        yield* live(2);
        yield* AtomRegistry.getResult(registry, atoms.planAtom({ scope, planVersion: 2 }));
        expect(registry.get(team)?.plan?.version).toBe(2);
        expect(registry.get(queue)[0]?.key).not.toBe(before[0]?.key);
        expect(plans).toHaveLength(2);
      }),
  );

  it.effect(
    "rejects an obsolete refresh after session replacement and reports a stale read without replaying it",
    () =>
      Effect.gen(function* () {
        const { registry, readerAtom, reader, updates, reads, live, read, until } =
          yield* fixture();
        yield* Queue.offer(updates, snapshot(1));
        yield* live(1);
        yield* Queue.offer(updates, changed(3));
        const old = yield* Queue.take(reads);
        registry.set(readerAtom, {
          ...reader,
          subscribe: () => Stream.concat(Stream.make(snapshot(2)), Stream.never),
        });
        const fresh = yield* Queue.take(reads);
        yield* Deferred.succeed(old, snapshot(9));
        yield* Deferred.succeed(fresh, snapshot(2));
        yield* until((s) => s.status === "failed");
        expect(read()).toMatchObject({
          snapshot: snapshot(1),
          requiredRevision: 3,
          error: "stale-snapshot",
        });
        registry.set(readerAtom, {
          ...reader,
          subscribe: () => Stream.concat(Stream.make(snapshot(4)), Stream.never),
        });
        yield* live(4);
        expect(read().snapshot).toEqual(snapshot(4));
      }),
  );

  it.effect("pages decisions and prior attempts independently of the live team", () =>
    Effect.gen(function* () {
      const { registry, atoms, readerAtom, reader, updates, live, read } = yield* fixture();
      const at = "2026-12-16T00:00:00Z";
      const head = decodePage({
        scope,
        entries: [
          {
            revision: 4,
            at,
            change: {
              _tag: "command",
              actor: { kind: "user", id: "actor" },
              commandId: "decision",
              action: { _tag: "decide", decision: { summary: "Summary", rationale: "Reason" } },
            },
          },
        ],
        nextBeforeRevision: 4,
      });
      const previous = decodePage({
        scope,
        entries: [{ revision: 3, at, change: { _tag: "attempt", attempt } }],
        nextBeforeRevision: null,
      });
      registry.set(readerAtom, {
        ...reader,
        history: (input) => Effect.succeed(input.beforeRevision === 4 ? previous : head),
      });
      yield* Queue.offer(updates, snapshot(4));
      yield* live(4);
      const page = yield* AtomRegistry.getResult(registry, atoms.historyAtom(scope));
      expect(page).toEqual(head);
      expect(
        yield* AtomRegistry.getResult(
          registry,
          atoms.historyAtom(scope, page.nextBeforeRevision ?? undefined),
        ),
      ).toEqual(previous);
      expect(read().snapshot).toEqual(snapshot(4));
    }),
  );

  it.effect("isolates immutable plans by owner and version and rejects non-advancing history", () =>
    Effect.gen(function* () {
      const { registry, atoms, plans, pages } = yield* fixture();
      const getPlan = (owner: TeamleadScope, planVersion: number) =>
        AtomRegistry.getResult(registry, atoms.planAtom({ scope: owner, planVersion }));
      const first = yield* getPlan(scope, 1);
      expect((yield* getPlan(scope, 2)).version).toBe(2);
      expect(yield* getPlan(scope, 1)).toBe(first);
      expect(
        (yield* getPlan({ ...scope, environmentId: EnvironmentId.make("second") }, 1)).brief,
      ).toBe("second");
      yield* getPlan({ ...scope, leadThreadId: ThreadId.make("other") }, 1);
      expect(plans).toHaveLength(4);
      expect(
        yield* Effect.flip(AtomRegistry.getResult(registry, atoms.historyAtom(scope, 5))),
      ).toBe("wrong-page");
      expect(pages).toEqual([{ scope, beforeRevision: 5, limit: TEAMLEAD_HISTORY_MAX_ROWS }]);
    }),
  );
});

const result = { planVersion: 1, taskId: "task", attemptId: "try", resultSha: "b".repeat(40) };
const target = {
  result,
  operation: "merge",
  repositoryId: "repo",
  destinationRef: "refs/heads/main",
  destinationTipSha: baseSha,
};
const check = { target, status: "ready", checkedAt: "2026-12-16T00:00:00Z" };
const child = { environmentId: "remote", threadId: "child" };
const question = {
  child,
  requestId: "ask",
  runId: "run",
  ownership: "lead-answerable",
  blocking: true,
  status: "pending",
};
const attempt = {
  ...result,
  delegationId: "node",
  child,
  childRunId: "run",
  providerInstanceId: "codex",
  model: null,
  setup: { status: "not-configured", actionName: "setup", next: "configure" },
  status: "completed",
  workState: "result_available",
  hasPendingChildRuns: false,
  pendingApproval: null,
  questions: [],
};
const decodePage = Schema.decodeUnknownSync(TeamleadHistoryPage);
const decodeTask = Schema.decodeUnknownSync(TeamleadTask);
function view(changes: Partial<Record<keyof TeamleadTask, unknown>>, revision = 2) {
  const task = decodeTask({
    taskId: "task",
    currentAttempt: attempt,
    review: null,
    acceptedResult: null,
    landingCheck: null,
    landingAuthorization: null,
    ...changes,
  });
  return selectTeamlead(
    {
      scope,
      revision,
      planVersion: 1,
      startApproval: { planVersion: 1, confirmedBaseSha: baseSha },
      tasks: [task],
    },
    plan,
  );
}
describe("Teamlead attention", () => {
  it("replaces only the current exhausted failure or rejection with a single correction limit item", () => {
    const bounded = decodePlan({
      ...plan,
      limits: {
        workers: [plan.tasks[0]!.worker],
        reviewers: [],
        maxTasks: 1,
        requireReview: false,
        correctionCycles: 1,
      },
    });
    const permissions = decodePermissions({
      level: "team",
      projectId: "project",
      mode: "autonomous",
      retries: 2,
      grantedBy: "owner",
      commandId: "grant",
      leadThreadId: scope.leadThreadId,
      limits: bounded.limits!,
      maxParallelism: bounded.maxParallelism,
    });
    const automatic = (failureCount: number, retryHeld?: string) =>
      selectTeamlead(
        {
          ...view({
            currentAttempt: { ...attempt, status: "failed" },
            failureCount,
            ...(retryHeld && { retryHeld }),
          }).session,
          permissions,
        },
        bounded,
      ).needsYou.map((i) => i.kind);
    expect(automatic(2)).toEqual([]);
    expect(automatic(3)).toEqual(["limit"]);
    expect(automatic(1, "Worker unavailable")).toEqual(["failure"]);
    const kinds = (changes: Parameters<typeof view>[0]) =>
      selectTeamlead(view(changes).session, bounded).needsYou.map((i) => i.kind);
    for (const status of ["failed", "interrupted", "cancelled"]) {
      const currentAttempt = { ...attempt, status };
      expect(kinds({ currentAttempt, failureCount: 2 })).toEqual(["limit"]);
      expect(kinds({ currentAttempt, failureCount: 1, rejectionCount: 2 })).toEqual(
        status === "cancelled" ? ["stopped"] : ["failure"],
      );
    }
    const review = { result, verdict: "changes-requested" };
    expect(kinds({ review, rejectionCount: 2 })).toEqual(["limit"]);
    const cancelled = decodePlan({
      ...bounded,
      tasks: [{ ...bounded.tasks[0]!, cancelled: true }],
    });
    expect(selectTeamlead(view({ review, rejectionCount: 2 }).session, cancelled).needsYou).toEqual(
      [],
    );
    expect(selectTeamlead(view({}).session, cancelled).needsYou).toEqual([]);
    expect(kinds({ review, rejectionCount: 1, failureCount: 2 })).toEqual(["changes-requested"]);
    expect(
      kinds({ review: { ...review, result: { ...result, attemptId: "old" } }, rejectionCount: 2 }),
    ).toEqual(["review"]);
    expect(view({ review, rejectionCount: 2 }).needsYou.map((i) => i.kind)).toEqual([
      "changes-requested",
    ]);
  });
  it("lists each decision that wakes the lead, and each stop nobody else moves, in Needs you", () => {
    const bounded = decodePlan({
      ...plan,
      limits: {
        workers: [plan.tasks[0]!.worker],
        reviewers: [],
        maxTasks: 1,
        requireReview: false,
        correctionCycles: 1,
      },
    });
    const conflict = {
      planBaseSha: baseSha,
      inputs: [result],
      inputTaskId: "task",
      reason: "conflict",
      files: ["shared.txt"],
      fileCount: 1,
    };
    const failed = { ...attempt, status: "failed" };
    const cases = [
      { currentAttempt: failed, failureCount: 1 },
      { currentAttempt: failed, failureCount: 2 },
      { review: { result, verdict: "changes-requested" }, rejectionCount: 1 },
      {},
      { inputsChanged: true },
      { currentAttempt: null, inputConflict: conflict },
    ];
    const decided = cases.map((changes) => {
      const { session, needsYou } = selectTeamlead(view(changes).session, bounded);
      const [decision, ...rest] = teamleadProgress(session, bounded).decisions;
      expect(rest).toEqual([]);
      // While the lead's wake waits behind a hold, the same decision waits here for a person.
      expect(needsYou.map(({ kind }) => kind)).toHaveLength(1);
      return [decision?.kind, needsYou[0]?.kind];
    });
    expect(decided).toEqual([
      ["retry", "failure"],
      ["limit", "limit"],
      ["correct", "changes-requested"],
      ["review", "review"],
      ["inputs-changed", "inputs-changed"],
      ["conflict", "conflict"],
    ]);
    const stopped = (changes: Parameters<typeof view>[0]) =>
      selectTeamlead(view(changes).session, bounded);
    const { resultSha: _none, ...noResult } = attempt;
    for (const changes of [
      { currentAttempt: { ...attempt, status: "cancelled" } },
      { currentAttempt: noResult },
      // An implementation that left its starting commit unchanged has nothing to review.
      { currentAttempt: { ...attempt, actualBaseSha: attempt.resultSha } },
    ]) {
      const team = stopped(changes);
      expect(team.needsYou.map(({ kind }) => kind)).toEqual(["stopped"]);
      expect(team.progress?.status).toBe("user");
    }
    // A pending verdict, the lead's or a person's, leaves the review to a person.
    const pending = stopped({ review: { result, verdict: "pending", summary: "Check it." } });
    expect(pending.needsYou.map(({ kind }) => kind)).toEqual(["review"]);
    expect(pending.progress?.status).toBe("user");
    expect(pending.progress?.decisions).toEqual([]);
    // A reached limit is the person's alone; changed prerequisites do not add a second item.
    for (const changes of [
      { currentAttempt: failed, failureCount: 2, inputsChanged: true },
      {
        review: { result, verdict: "changes-requested" },
        rejectionCount: 2,
        inputsChanged: true,
      },
    ]) {
      const team = stopped(changes);
      expect(team.needsYou.map(({ kind }) => kind)).toEqual(["limit"]);
      expect(teamleadProgress(team.session, bounded).decisions.map(({ kind }) => kind)).toEqual([
        "limit",
      ]);
    }
  });
  it("names what holds the lead's owed decisions and how a person releases them", () => {
    const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 0, minute));
    const wake = {
      status: "queued",
      queueHeld: true,
      userMessageId: MessageId.make(`${teamleadWakePrefix}lead:1`),
      requestedAt: at(1),
      startedAt: null,
    } as const;
    const stop = {
      type: "run_interrupt_request",
      status: "completed",
      startedAt: at(2),
      updatedAt: at(2),
    } as const;
    const message = {
      ...wake,
      queueHeld: false,
      status: "completed",
      userMessageId: MessageId.make("message:person"),
      requestedAt: at(3),
      startedAt: at(3),
    } as const;
    const owed = [TeamleadTaskId.make("task")];
    const select = (
      changes: Parameters<typeof view>[0],
      lead: Partial<TeamleadLeadThread>,
      received = false,
    ) =>
      selectTeamlead(
        view(changes).session,
        plan,
        { interactionMode: "default", runs: [wake], messages: [], turnItems: [], ...lead },
        received ? [] : owed,
      );
    const shown = (changes: Parameters<typeof view>[0], lead: Partial<TeamleadLeadThread>) => {
      const team = select(changes, lead);
      return [team.hold, team.needsYou.map(({ kind }) => kind)];
    };
    // t61-6: a queued wake does not hold a decision the lead already received.
    const received = select({}, {}, true);
    expect([received.hold, received.needsYou.map(({ kind }) => kind)]).toEqual([
      undefined,
      ["review"],
    ]);
    expect(received.tasks.map(({ leadHeld }) => leadHeld)).toEqual([false]);
    expect(shown({}, {})).toEqual(["held", ["lead", "review"]]);
    expect(select({}, {}).tasks.map(({ leadHeld }) => leadHeld)).toEqual([true]);
    // After a Stop only a person's message releases the lead, until one is sent.
    expect(shown({}, { turnItems: [stop] })).toEqual(["stopped", ["lead", "review"]]);
    const person = { id: message.userMessageId, createdBy: "user" } as const;
    expect(shown({}, { turnItems: [stop], runs: [wake, message], messages: [person] })).toEqual([
      "held",
      ["lead", "review"],
    ]);
    const released = { ...wake, queueHeld: false } as const;
    // Resume lets the queue go, but the Stop still holds the wake until a person's message.
    expect(shown({}, { turnItems: [stop], runs: [released] })).toEqual([
      "stopped",
      ["lead", "review"],
    ]);
    expect(shown({}, { runs: [released], interactionMode: "plan" })).toEqual([
      "plan",
      ["lead", "review"],
    ]);
    // A wake the queue will start, and a person's held message, hold nothing of the lead's.
    expect(shown({}, { runs: [released] })).toEqual([undefined, ["review"]]);
    const queuedByPerson = { ...wake, userMessageId: message.userMessageId };
    expect(shown({}, { runs: [queuedByPerson], interactionMode: "plan" })).toEqual([
      undefined,
      ["review"],
    ]);
    // With nothing left for the lead, a leftover wake holds nothing either.
    const pending = { review: { result, verdict: "pending" } };
    expect(shown(pending, {})).toEqual([undefined, ["review"]]);
  });
  it("asks for a person on held prerequisites and on results built from changed ones", () => {
    const conflict = {
      inputs: [
        { ...result, taskId: "left" },
        { ...result, taskId: "right", resultSha: baseSha },
      ],
      planBaseSha: baseSha,
      inputTaskId: "right",
      reason: "conflict",
      files: ["shared.txt"],
      fileCount: 1,
    };
    const held = view({ currentAttempt: null, inputConflict: conflict }).needsYou;
    expect(held.map(({ kind }) => kind)).toEqual(["conflict"]);
    expect(held[0]).toMatchObject({ taskId: "task", conflict });
    const changed = (changes: Parameters<typeof view>[0]) =>
      view({
        inputsChanged: true,
        review: { result, verdict: "approved" },
        ...changes,
      });
    const approved = changed({ acceptedResult: result });
    expect(approved.needsYou.map(({ kind }) => kind)).toEqual(["inputs-changed"]);
    expect(approved.tasks[0]).toMatchObject({ accepted: false, acceptance: "stale", review: null });
    const review = { result, verdict: "changes-requested", summary: "Missing coverage." };
    const gate = {
      status: "settled",
      policy: { providerInstanceId: "other", model: "reviewer", autoAccept: false },
    };
    for (const rejected of [{ review }, { review, reviewGate: gate }]) {
      expect(changed(rejected).tasks[0]).toMatchObject({
        acceptance: "stale",
        accepted: false,
        review,
        summary: review.summary,
      });
    }
    const replacement = changed({ review, currentAttempt: { ...attempt, attemptId: "next" } });
    expect(replacement.tasks[0]).toMatchObject({ review: null, summary: undefined });
    // A running attempt keeps working; the item appears once it ends.
    const running = changed({ currentAttempt: { ...attempt, status: "running" } });
    expect(running.needsYou.map(({ kind }) => kind)).toEqual(["setup"]);
  });
  it("keeps earlier attempts and their verdicts, but only requests attention for a newer proposal", () => {
    const policy = { providerInstanceId: "other", model: "reviewer", autoAccept: true };
    const old = view({
      review: { result, verdict: "approved" },
      acceptedResult: result,
      landingCheck: check,
      reviewGate: { status: "settled", policy, independence: "same-provider" },
    });
    const session = {
      ...old.session,
      planVersion: 3,
      proposedPlanVersion: 4,
      startApproval: { planVersion: 3, confirmedBaseSha: baseSha },
    };
    const current = decodePlan({
      ...plan,
      version: 3,
      limits: {
        workers: [plan.tasks[0]!.worker],
        reviewers: [policy],
        requireReview: false,
        reviewIndependence: "same-provider",
        maxTasks: 3,
      },
    });
    const next = selectTeamlead(session, current);
    expect(next.limits).toEqual(current.limits);
    expect(next.proposal).toEqual({ planVersion: 4, stale: false });
    expect(next.tasks[0]).toMatchObject({
      accepted: true,
      acceptance: "unknown",
      result,
      independence: "same-provider",
      signoff: "requested",
    });
    expect(next.needsYou).toMatchObject([
      { kind: "plan", planVersion: 4 },
      { kind: "requested", target },
    ]);
    const stale = selectTeamlead({ ...session, proposedPlanVersion: 2 }, current);
    expect(stale.proposal).toEqual({ planVersion: 2, stale: true });
    expect(stale.needsYou).toMatchObject([{ kind: "requested", target }]);
    const waiting = view({ currentAttempt: { ...attempt, questions: [question] } });
    expect(selectTeamlead({ ...session, tasks: waiting.session.tasks }).needsYou).toContainEqual(
      expect.objectContaining({
        kind: "question",
        ownershipAction: expect.objectContaining({
          attempt: expect.objectContaining({ planVersion: 1 }),
        }),
      }),
    );
  });
  it("lists a reviewer's approval under Review for a person when required checks did not run or went unreported", () => {
    const policy = { providerInstanceId: "other", model: "reviewer", autoAccept: true };
    const approved = (checks: { checksNotRun?: string | null }) => {
      const reviewer = {
        ...attempt,
        attemptId: "review",
        delegationId: "reviewer",
        verdict: { resultSha: result.resultSha, verdict: "approved", summary: "Good.", ...checks },
      };
      return view({
        review: { result, verdict: "approved", reviewerDelegationId: "reviewer" },
        reviewGate: { status: "settled", policy, independence: "cross-provider", reviewer },
      });
    };
    const reported = approved({ checksNotRun: "vp run check:changed exited 1." });
    expect(reported.tasks[0]?.unchecked).toEqual({ reason: "vp run check:changed exited 1." });
    expect(reported.needsYou).toMatchObject([
      { kind: "review", result, unchecked: { reason: "vp run check:changed exited 1." } },
    ]);
    expect(approved({}).needsYou).toMatchObject([
      { kind: "review", result, unchecked: { reason: undefined } },
    ]);
    // With every required check run, only manual acceptance would leave it to a person.
    const ran = approved({ checksNotRun: null });
    expect(ran.tasks[0]?.unchecked).toBeUndefined();
    expect(ran.needsYou.map(({ kind }) => kind)).toEqual(["accept"]);
    const task = ran.session.tasks[0]!;
    const gate = task.reviewGate!;
    const target = { ...result, runId: "run", branch: "feature", driver: "codex" };
    const settled = { ...task, reviewGate: { ...gate, target } };
    expect(view(settled).tasks[0]?.acceptance).toBe("pending");
    expect(view(settled).needsYou).toEqual([]);
    const accepted = { ...settled, acceptedResult: result };
    expect(view(accepted).tasks[0]?.acceptance).toBe("unknown");
    for (const source of ["manual", "automatic"] as const)
      expect(view({ ...accepted, acceptance: { result, source } }).tasks[0]?.acceptance).toBe(
        source,
      );
    for (const change of [
      { review: { ...task.review, reviewerDelegationId: "other" } },
      { currentAttempt: { ...attempt, resultIdentity: { ...target, runId: "other" } } },
      { reviewGate: { ...gate, target: { ...target, planVersion: 2 } } },
      { acceptedResult: { ...result, attemptId: "previous" } },
    ]) {
      const stale = view({ ...accepted, ...change });
      expect(stale.complete).toBe(false);
      expect(stale.needsYou.map(({ kind }) => kind)).toEqual(["review"]);
      expect(stale.tasks[0]).toMatchObject({
        acceptance: "stale",
        accepted: false,
        review: null,
        checksNotRun: undefined,
      });
    }
  });
  it("warns about an unimported worktree setup action only while a plan waits for approval", () => {
    const setup = { actionName: "Setup Worktree", fileName: "teamlead.json" } as const;
    const session = view({ currentAttempt: null }).session;
    const kinds = (changes: Partial<typeof session>) =>
      selectTeamlead({ ...session, ...changes }, plan, undefined, [], setup).needsYou.map(
        ({ kind }) => kind,
      );
    expect(kinds({ startApproval: null })).toEqual(["plan", "unimported-setup"]);
    expect(kinds({ proposedPlanVersion: 2 })).toEqual(["plan", "unimported-setup"]);
    expect(kinds({})).toEqual([]);
    expect(
      selectTeamlead({ ...session, startApproval: null }, plan).needsYou.map(({ kind }) => kind),
    ).toEqual(["plan"]);
  });
  it("lists a lead's question in Needs you once the worker finished without its answer", () => {
    const leads = { ...question, blocking: false };
    const questions = (status: string) =>
      view({
        currentAttempt: { ...attempt, status, workState: "working", questions: [leads] },
      }).needsYou.filter((item) => item.kind === "question").length;
    expect(questions("running")).toBe(0);
    expect(questions("waiting")).toBe(0);
    expect(questions("completed")).toBe(1);
  });
  it("keeps native permission and question ownership separate, deduplicates requests and clears resolved items", () => {
    const currentAttempt = {
      ...attempt,
      status: "waiting",
      workState: "working",
      branchProvenance: "base",
      pendingApproval: { requestId: "ask", runId: "run", kind: "permission" },
      questions: [
        question,
        question,
        { ...question, requestId: "other", blocking: false, ownership: "human-reserved" },
      ],
    };
    const first = view({ currentAttempt });
    expect(first.needsYou.map((item) => item.kind)).toEqual([
      "permission",
      "question",
      "question",
      "setup",
    ]);
    expect(first.tasks[0]?.attempt?.branchProvenance).toBe("base");
    const reserved = view(
      {
        currentAttempt: {
          ...currentAttempt,
          questions: [
            { ...question, ownership: "human-reserved" },
            { ...question, blocking: false },
          ],
        },
      },
      3,
    );
    expect(first.needsYou.find((item) => item.kind === "question")?.ownershipAction?._tag).toBe(
      "reserveQuestion",
    );
    expect(reserved.needsYou.find((item) => item.kind === "question")?.ownershipAction?._tag).toBe(
      "releaseQuestion",
    );
    expect(reserved.needsYou.find((item) => item.kind === "question")?.key).toBe(
      first.needsYou.find((item) => item.kind === "question")?.key,
    );
    for (const status of ["failed", "interrupted", "cancelled"]) {
      const terminal = view({
        currentAttempt: { ...attempt, status, questions: [{ ...question, status: "resolved" }] },
      });
      expect(terminal.needsYou.map((item) => item.kind)).toEqual(
        status === "cancelled" ? ["stopped"] : ["failure"],
      );
    }
  });
  it("requires settled descendants, review and acceptance of this attempt and a fresh exact landing target", () => {
    const review = { result, verdict: "approved" };
    const ready = { review, acceptedResult: result, landingCheck: check };
    const authorized = view({ ...ready, landingAuthorization: target });
    expect(authorized.tasks[0]?.signoff).toBe("authorized");
    expect(authorized.tasks[0]?.attempt?.setup).toEqual(attempt.setup);
    expect(authorized.needsYou).toEqual([]);
    const kinds = (changes: Parameters<typeof view>[0]) =>
      view(changes).needsYou.map((item) => item.kind);
    expect(kinds({ currentAttempt: { ...attempt, hasPendingChildRuns: true } })).toEqual([]);
    expect(kinds({ currentAttempt: { ...attempt, workState: "waiting_for_children" } })).toEqual(
      [],
    );
    expect(kinds({ review: { ...review, result: { ...result, attemptId: "old" } } })).toEqual([
      "review",
    ]);
    expect(kinds({ review: { ...review, verdict: "changes-requested" } })).toEqual([
      "changes-requested",
    ]);
    expect(kinds({ review })).toEqual(["accept"]);
    expect(kinds(ready)).toEqual(["requested"]);
    expect(view(ready).tasks[0]?.authorize).toEqual({ _tag: "authorizeLanding", target });
    expect(authorized.tasks[0]?.revoke).toEqual({
      _tag: "revokeLanding",
      target,
    });
    expect(
      kinds({
        ...ready,
        landingAuthorization: target,
        landingCheck: { ...check, status: "stale" },
      }),
    ).toEqual(["stale"]);
    for (const change of [
      { operation: "push" },
      { repositoryId: "other" },
      { destinationRef: "refs/heads/other" },
      { destinationTipSha: result.resultSha },
      { result: { ...result, resultSha: baseSha } },
    ]) {
      expect(kinds({ ...ready, landingAuthorization: { ...target, ...change } })).toEqual([
        "stale",
      ]);
    }
    // TeamLead's own landing, underway, done or left with the host, needs no one.
    const landing = (state: string) => ({
      ...ready,
      landingCheck: { ...check, status: "stale", landing: { sha: baseSha, state } },
    });
    expect(view(landing("landed")).tasks[0]?.signoff).toBe("landed");
    // Only TeamLead's recorded landing of the accepted result itself counts as landed.
    expect(view(landing("landed")).tasks[0]?.landed).toBe(true);
    for (const changes of [
      landing("claimed"),
      landing("submitted"),
      ready,
      { ...ready, landingCheck: { ...check, status: "stale" } },
      { ...ready, landingCheck: { ...check, status: "blocked" } },
      { ...landing("landed"), acceptedResult: null },
      {
        ...landing("landed"),
        landingCheck: {
          ...check,
          target: { ...target, result: { ...result, attemptId: "old" } },
          landing: { sha: baseSha, state: "landed" },
        },
      },
    ])
      expect(view(changes).tasks[0]?.landed).toBe(false);
    expect(view(landing("claimed")).tasks[0]?.signoff).toBe("landing");
    expect(view(landing("submitted")).tasks[0]?.signoff).toBe("submitted");
    expect(kinds(landing("landed"))).toEqual([]);
    expect(kinds(landing("claimed"))).toEqual([]);
    expect(kinds(landing("submitted"))).toEqual([]);
  });
  it("keeps a claimed landing in progress when the server clears acceptance", () => {
    const landingCheck = { ...check, landing: { sha: baseSha, state: "claimed" } };
    const reset = view({ landingCheck, currentAttempt: null });
    const changed = view({ landingCheck, inputsChanged: true });
    for (const snapshot of [reset, changed]) {
      expect(snapshot.tasks[0]).toMatchObject({
        signoff: "landing",
        accepted: false,
        landed: false,
      });
    }
    expect(reset.needsYou).toEqual([]);
    expect(changed.needsYou.map(({ kind }) => kind)).toEqual(["inputs-changed"]);
  });
});
