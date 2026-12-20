import {
  ORCHESTRATION_V2_WS_METHODS,
  TEAMLEAD_HISTORY_MAX_ROWS,
  type EnvironmentId,
  TeamleadError,
  type TeamleadCommand,
  type TeamleadHistoryInput,
  type TeamleadHistoryPage,
  type TeamleadStoredPlan,
  type TeamleadPlanInput,
  type TeamleadReceipt,
  type TeamleadScope,
  type TeamleadSnapshot,
  type TeamleadUpdate,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { isAuthorizationFailure, subscriptionRetryDelay } from "../rpc/client.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { teamleadReaders } from "../rpc/teamlead.ts";
import {
  type AtomCommand,
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
} from "./runtime.ts";
import { parseThreadKey, threadKey } from "./entities.ts";

import { selectTeamlead } from "./teamleadView.ts";
export * from "./teamleadView.ts";

// One adapter per connected session. A dropped socket keeps its registration, removal drops it.
export interface TeamleadReader<E> {
  readonly subscribe: (scope: TeamleadScope) => Stream.Stream<TeamleadUpdate, E>;
  readonly snapshot: (scope: TeamleadScope) => Effect.Effect<TeamleadSnapshot, E>;
  readonly plan: (input: TeamleadPlanInput) => Effect.Effect<TeamleadStoredPlan, E>;
  readonly history: (input: TeamleadHistoryInput) => Effect.Effect<TeamleadHistoryPage, E>;
}
export interface TeamleadRegistration<E> {
  readonly readerAtom: Atom.Atom<TeamleadReader<E> | null>;
}

export interface TeamleadBoundary<E> {
  readonly registrationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<TeamleadRegistration<E> | null>;
  readonly command: AtomCommand<
    { environmentId: EnvironmentId; input: TeamleadCommand },
    TeamleadReceipt,
    E
  > & {
    readonly permissionAtom: (
      environmentId: EnvironmentId,
      input: TeamleadCommand,
    ) => Atom.Atom<boolean>;
  };
}

export interface TeamleadState {
  readonly status: "offline" | "syncing" | "live" | "failed";
  readonly snapshot: TeamleadSnapshot | null;
  readonly requiredRevision: number;
  readonly pending: boolean;
  readonly error?: unknown;
}
const isTeamleadError = Schema.is(TeamleadError);
const initial: TeamleadState = {
  status: "offline",
  snapshot: null,
  requiredRevision: 0,
  pending: false,
};
const ttl = 5 * 60_000;
const matches = (a: TeamleadScope, b: TeamleadScope) =>
  a.environmentId === b.environmentId && a.leadThreadId === b.leadThreadId;
// By session revision, then by the server's delivery sequence, which also advances when only what
// the lead is owed changes. Older servers send no sequence.
const snapshotOrder = (a: TeamleadSnapshot, b: TeamleadSnapshot) =>
  (a.session?.revision ?? 0) - (b.session?.revision ?? 0) || (a.sequence ?? 0) - (b.sequence ?? 0);
const scopeKey = (scope: TeamleadScope) =>
  threadKey({ environmentId: scope.environmentId, threadId: scope.leadThreadId });

function leadAtoms<E>(scope: TeamleadScope, registration: TeamleadRegistration<E> | null) {
  const cache = Atom.make(initial).pipe(Atom.setIdleTTL(ttl));
  let retries = 0;
  const live = Atom.make((get) => {
    const reader = registration && get(registration.readerAtom);
    const registry = get.registry;
    // Derive the initial status without writing to a dependency while the atom builds.
    let initialized = false;
    const current = (state: TeamleadState): TeamleadState =>
      initialized ? state : { ...state, status: reader ? "syncing" : "offline", error: undefined };
    const read = () => current(registry.get(cache));
    const patch = (change: Partial<TeamleadState>) => {
      const next = { ...read(), ...change };
      initialized = true;
      registry.set(cache, next);
    };
    get.mount(cache);
    if (!reader) {
      return {
        current,
        invalidate: (revision: number) => {
          if (revision > read().requiredRevision) patch({ requiredRevision: revision });
        },
      };
    }
    let active = true;
    let refreshing: Fiber.Fiber<void> | undefined;
    let retry: Fiber.Fiber<void> | undefined;
    const fail = (error: unknown) => {
      if (!active) return;
      patch({ status: "failed", error });
      if (
        Cause.isCause(error) &&
        (isAuthorizationFailure(error) ||
          error.reasons.some(
            (reason) =>
              reason._tag === "Fail" &&
              isTeamleadError(reason.error) &&
              reason.error.code === "forbidden",
          ))
      ) {
        retry?.interruptUnsafe();
        return;
      }
      if (retry) return;
      retry = Effect.runFork(
        Effect.sleep(subscriptionRetryDelay("1 second", retries++)).pipe(
          Effect.andThen(() => Effect.sync(() => get.refreshSelf())),
        ),
      );
    };
    function apply(snapshot: TeamleadSnapshot) {
      const state = read();
      const revision = snapshot.session?.revision ?? 0;
      if (
        !active ||
        !matches(scope, snapshot.scope) ||
        (snapshot.session && !matches(scope, snapshot.session.scope)) ||
        revision < state.requiredRevision
      )
        return;
      const previous = state.snapshot;
      // An older reply never replaces newer state, even of the same revision.
      const order = previous ? snapshotOrder(snapshot, previous) : 1;
      if (order < 0 || (order === 0 && state.status === "live")) return;
      retries = 0;
      retry?.interruptUnsafe();
      retry = undefined;
      patch({ snapshot, requiredRevision: revision, status: "live", error: undefined });
    }
    function invalidate(revision: number) {
      if (revision <= read().requiredRevision) return;
      if (!active) {
        patch({ requiredRevision: revision });
        return;
      }
      patch({ requiredRevision: revision, status: "syncing", error: undefined });
      refresh();
    }
    function refresh() {
      if (!reader || refreshing || !active) return;
      const requested = read().requiredRevision;
      // runFork starts synchronously. Install the handle before a fast reply can clear it.
      refreshing = Effect.runFork(
        Effect.yieldNow.pipe(
          Effect.andThen(() => reader.snapshot(scope)),
          Effect.matchCause({
            onFailure: (error) => {
              if (active && read().status === "syncing" && requested === read().requiredRevision)
                fail(error);
            },
            onSuccess: (snapshot) => {
              apply(snapshot);
              if (active && read().status === "syncing" && requested === read().requiredRevision)
                fail("stale-snapshot");
            },
          }),
          Effect.andThen(() =>
            Effect.sync(() => {
              refreshing = undefined;
              if (
                active &&
                read().requiredRevision > requested &&
                (read().snapshot?.session?.revision ?? 0) < read().requiredRevision
              )
                refresh();
            }),
          ),
        ),
      );
    }
    const subscription = Effect.runFork(
      Stream.unwrap(Effect.map(Effect.yieldNow, () => reader.subscribe(scope))).pipe(
        Stream.runForEach((update) =>
          Effect.sync(() => {
            if (!active || !matches(scope, update.scope)) return;
            if (update._tag === "changed") invalidate(update.revision);
            else {
              apply(update);
              if (read().status === "syncing") refresh();
            }
          }),
        ),
        Effect.matchCause({ onFailure: fail, onSuccess: () => fail("subscription-ended") }),
        Effect.andThen(() =>
          Effect.sync(() => {
            active = false;
            refreshing?.interruptUnsafe();
          }),
        ),
      ),
    );
    get.addFinalizer(() => {
      active = false;
      retry?.interruptUnsafe();
      subscription.interruptUnsafe();
      refreshing?.interruptUnsafe();
    });
    return { current, invalidate };
  }).pipe(Atom.setIdleTTL(0));
  const state = Atom.make((get) => {
    return get(live).current(get(cache));
  }).pipe(Atom.setIdleTTL(0));
  const plans = Atom.family((planVersion: number) =>
    Atom.make((get) => {
      const previous = Option.getOrNull(
        get.self<AsyncResult.AsyncResult<TeamleadStoredPlan, E | string>>(),
      );
      if (previous && AsyncResult.isSuccess(previous)) return Effect.succeed(previous.value);
      const reader = registration && get(registration.readerAtom);
      if (!reader) return Effect.fail("offline");
      return reader.plan({ scope, planVersion }).pipe(
        Effect.filterOrFail(
          (plan) => plan.version === planVersion,
          () => "wrong-version",
        ),
      );
    }).pipe(Atom.setIdleTTL(ttl)),
  );
  const appliedRevision = Atom.map(state, (value) => value.snapshot?.session?.revision).pipe(
    Atom.setIdleTTL(0),
  );
  const history = Atom.family((beforeRevision: number | undefined) =>
    Atom.make((get) => {
      const reader = registration && get(registration.readerAtom);
      if (!reader) return Effect.fail("offline");
      if (
        beforeRevision !== undefined &&
        (!Number.isSafeInteger(beforeRevision) || beforeRevision < 1)
      )
        return Effect.fail("invalid-cursor");
      if (beforeRevision === undefined) get(appliedRevision);
      const input = {
        scope,
        limit: TEAMLEAD_HISTORY_MAX_ROWS,
        ...(beforeRevision === undefined ? {} : { beforeRevision }),
      };
      return reader.history(input).pipe(
        Effect.filterOrFail(
          (page) =>
            matches(scope, page.scope) &&
            (beforeRevision === undefined ||
              (page.entries.every((entry) => entry.revision < beforeRevision) &&
                (page.nextBeforeRevision === null || page.nextBeforeRevision < beforeRevision))),
          () => "wrong-page",
        ),
      );
    }).pipe(Atom.setIdleTTL(0)),
  );
  return { cache, live, state, plans, history };
}

export function createTeamleadAtoms<E>(boundary: TeamleadBoundary<E>) {
  const leads = Atom.family((key: string) => {
    const { environmentId, threadId: leadThreadId } = parseThreadKey(key);
    const registration = boundary.registrationAtom(environmentId);
    return Atom.make((get) => leadAtoms({ environmentId, leadThreadId }, get(registration))).pipe(
      Atom.setIdleTTL(ttl),
    );
  });
  const states = Atom.family((key: string) =>
    Atom.make((get) => get(get(leads(key)).state)).pipe(Atom.setIdleTTL(0)),
  );
  const stateAtom = (scope: TeamleadScope) => states(scopeKey(scope));
  const command = {
    label: boundary.command.label,
    permissionAtom: (input: TeamleadCommand) =>
      boundary.command.permissionAtom(input.scope.environmentId, input),
    run: Effect.fn("Teamlead.command")(function* (
      registry: AtomRegistry.AtomRegistry,
      input: TeamleadCommand,
    ) {
      const { scope, expectedRevision } = input;
      const lead = registry.get(leads(scopeKey(scope)));
      const state = registry.get(lead.state);
      if (state.status !== "live" || state.pending || state.requiredRevision !== expectedRevision)
        return yield* Effect.fail("unavailable");
      if (!registry.get(command.permissionAtom(input))) return yield* Effect.fail("forbidden");
      if (!state.snapshot?.session && input.action._tag !== "propose")
        return yield* Effect.fail("missing-session");
      // Only a receipt or an owner-reported revision can invalidate the projection.
      const invalidate = (revision: number) => {
        if (registry.get(leads(scopeKey(scope))) === lead)
          registry.get(lead.live).invalidate(revision);
      };
      registry.set(lead.cache, { ...state, pending: true });
      return yield* boundary.command
        .run(registry, { environmentId: scope.environmentId, input })
        .pipe(
          Effect.filterOrFail(
            (receipt) => matches(receipt.scope, scope) && receipt.commandId === input.commandId,
            () => "wrong-receipt",
          ),
          Effect.tap((receipt) => Effect.sync(() => invalidate(receipt.revision))),
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (isTeamleadError(error) && error.currentRevision !== undefined)
                invalidate(error.currentRevision);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() =>
              registry.set(lead.cache, { ...registry.get(lead.cache), pending: false }),
            ),
          ),
        );
    }),
  };
  const planAtoms = Atom.family((key: string) =>
    Atom.family((version: number) =>
      Atom.make((get) => get(get(leads(key)).plans(version))).pipe(Atom.setIdleTTL(0)),
    ),
  );
  const historyAtoms = Atom.family((key: string) =>
    Atom.family((cursor: number | undefined) =>
      Atom.make((get) => get(get(leads(key)).history(cursor))).pipe(Atom.setIdleTTL(0)),
    ),
  );
  const sessions = Atom.family((key: string) =>
    Atom.map(states(key), (s) => s.snapshot?.session ?? null).pipe(Atom.setIdleTTL(0)),
  );
  const attention = Atom.family((key: string) =>
    Atom.make((get) => {
      const session = get(sessions(key));
      if (!session) return [];
      const plan = session.tasks.some(
        (task) =>
          task.failureCount ||
          task.rejectionCount ||
          (task.currentAttempt?.status === "completed" && !task.acceptedResult),
      )
        ? AsyncResult.getOrElse(get(planAtoms(key)(session.planVersion)), () => undefined)
        : undefined;
      return selectTeamlead(session, plan).needsYou;
    }).pipe(Atom.setIdleTTL(0)),
  );
  const teams = Atom.family((key: string) =>
    Atom.make((get) => {
      const { snapshot, status, pending } = get(states(key));
      const session = snapshot?.session;
      if (!session) return null;
      const plan = AsyncResult.getOrElse(get(planAtoms(key)(session.planVersion)), () => undefined);
      return {
        ...selectTeamlead(session, plan),
        owed: snapshot.owed ?? [],
        decisions: snapshot.decisions ?? [],
        status,
        pending,
      };
    }).pipe(Atom.setIdleTTL(0)),
  );
  return {
    stateAtom,
    needsYouAtom: (scope: TeamleadScope) => attention(scopeKey(scope)),
    teamAtom: (scope: TeamleadScope) => teams(scopeKey(scope)),
    command,
    planAtom: ({ scope, planVersion }: TeamleadPlanInput) =>
      planAtoms(scopeKey(scope))(planVersion),
    historyAtom: (scope: TeamleadScope, beforeRevision?: number) =>
      historyAtoms(scopeKey(scope))(beforeRevision),
    refresh: (registry: AtomRegistry.AtomRegistry, scope: TeamleadScope) =>
      registry.refresh(registry.get(leads(scopeKey(scope))).live),
  };
}

/** Share one instance per client runtime across the queue, team and history views. */
export function createTeamleadEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const registrationAtom = Atom.family((environmentId: EnvironmentId) => {
    const registrations = runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.fromEffect(EnvironmentSupervisor).pipe(
          Stream.map((supervisor) => ({
            readerAtom: Atom.map(
              runtime.atom(teamleadReaders(supervisor), { initialValue: null }),
              (result) => AsyncResult.getOrElse(result, () => null),
            ),
          })),
        ),
        { onRemoved: Stream.make(null) },
      ),
      { initialValue: null },
    );
    return Atom.map(registrations, (result) => AsyncResult.getOrElse(result, () => null));
  });
  return createTeamleadAtoms({
    registrationAtom,
    command: createEnvironmentRpcCommand(runtime, {
      label: "teamlead:command",
      tag: ORCHESTRATION_V2_WS_METHODS.teamleadCommand,
    }),
  });
}
