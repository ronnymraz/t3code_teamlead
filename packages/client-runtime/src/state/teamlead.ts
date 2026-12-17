import {
  TEAMLEAD_HISTORY_MAX_ROWS,
  type EnvironmentId,
  TeamleadError,
  type TeamleadCommand,
  type TeamleadHistoryInput,
  type TeamleadHistoryPage,
  type TeamleadPlan,
  type TeamleadPlanInput,
  type TeamleadReceipt,
  type TeamleadScope,
  type TeamleadSnapshot,
  type TeamleadUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { AtomCommand } from "./runtime.ts";
import { selectTeamlead } from "./teamleadView.ts";
export * from "./teamleadView.ts";

// One adapter per connected session. A dropped socket keeps its registration, removal drops it.
export interface TeamleadReader<E> {
  readonly subscribe: (scope: TeamleadScope) => Stream.Stream<TeamleadUpdate, E>;
  readonly snapshot: (scope: TeamleadScope) => Effect.Effect<TeamleadSnapshot, E>;
  readonly plan: (input: TeamleadPlanInput) => Effect.Effect<TeamleadPlan, E>;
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
const scopeKey = (scope: TeamleadScope) =>
  threadKey({ environmentId: scope.environmentId, threadId: scope.leadThreadId });

function leadAtoms<E>(scope: TeamleadScope, registration: TeamleadRegistration<E> | null) {
  const cache = Atom.make(initial).pipe(Atom.setIdleTTL(ttl));
  const live = Atom.make((get) => {
    const reader = registration && get(registration.readerAtom);
    const registry = get.registry;
    const read = () => registry.get(cache);
    const patch = (change: Partial<TeamleadState>) => registry.set(cache, { ...read(), ...change });
    get.mount(cache);
    patch({ status: reader ? "syncing" : "offline", error: undefined });
    if (!reader)
      return (revision: number) => {
        if (revision > read().requiredRevision) patch({ requiredRevision: revision });
      };
    let active = true;
    let refreshing: Fiber.Fiber<void> | undefined;
    const fail = (error: unknown) => {
      if (active) patch({ status: "failed", error });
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
      if (previous && (previous.session?.revision ?? 0) === revision && state.status === "live")
        return;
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
      refreshing = Effect.runFork(
        reader.snapshot(scope).pipe(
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
      reader.subscribe(scope).pipe(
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
      subscription.interruptUnsafe();
      refreshing?.interruptUnsafe();
    });
    return invalidate;
  }).pipe(Atom.setIdleTTL(0));
  const state = Atom.make((get) => {
    get(live);
    return get(cache);
  }).pipe(Atom.setIdleTTL(0));
  const plans = Atom.family((planVersion: number) =>
    Atom.make((get) => {
      const previous = Option.getOrNull(
        get.self<AsyncResult.AsyncResult<TeamleadPlan, E | string>>(),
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
        if (registry.get(leads(scopeKey(scope))) === lead) registry.get(lead.live)(revision);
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
      return session ? selectTeamlead(session).needsYou : [];
    }).pipe(Atom.setIdleTTL(0)),
  );
  const teams = Atom.family((key: string) =>
    Atom.make((get) => {
      const { snapshot, status, pending } = get(states(key));
      const session = snapshot?.session;
      if (!session) return null;
      const plan = AsyncResult.getOrElse(get(planAtoms(key)(session.planVersion)), () => undefined);
      return { ...selectTeamlead(session, plan), status, pending };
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
