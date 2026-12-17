import { type TeamleadCommand, TeamleadError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import * as TeamleadExecution from "./TeamleadExecution.ts";

export const handler = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  startup: ServerRuntimeStartup["Service"],
  execution: TeamleadExecution.TeamleadExecution["Service"],
) =>
  Effect.fn("TeamleadExecution.approve")(function* (input: TeamleadCommand) {
    if (!EnvironmentAuth.canApproveTeamlead(currentSession)) {
      return yield* TeamleadExecution.denied("Approve from an authenticated T3 client.");
    }
    return yield* startup
      .enqueueCommand(execution.command(input, { kind: "user", id: currentSession.sessionId }))
      .pipe(
        Effect.tapError(Effect.logWarning),
        Effect.catchTags({
          ServerRuntimeStartupError: () =>
            Effect.fail(
              new TeamleadError({
                code: "invalid-transition",
                message: "Server is starting.",
              }),
            ),
        }),
      );
  });
