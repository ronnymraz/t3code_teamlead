import { ORCHESTRATION_V2_WS_METHODS as methods } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { TeamleadReader } from "../state/teamlead.ts";
import { requestInSession, type EnvironmentRpcFailure } from "./client.ts";

export const teamleadReaders = (supervisor: EnvironmentSupervisor["Service"]) =>
  SubscriptionRef.changes(supervisor.session).pipe(
    Stream.map(
      (current): TeamleadReader<EnvironmentRpcFailure<typeof methods.teamleadSnapshot>> | null => {
        if (current._tag === "None") return null;
        const session = current.value;
        const provide = Effect.provideService(EnvironmentSupervisor, supervisor);
        return {
          subscribe: (scope) => session.client[methods.subscribeTeamlead](scope),
          snapshot: (scope) =>
            requestInSession(session, methods.teamleadSnapshot, scope).pipe(provide),
          plan: (input) => requestInSession(session, methods.teamleadPlan, input).pipe(provide),
          history: (input) =>
            requestInSession(session, methods.teamleadHistory, input).pipe(provide),
        };
      },
    ),
  );
